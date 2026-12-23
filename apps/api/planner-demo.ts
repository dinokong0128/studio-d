// Synthetic sessions only. No changes to the normal health server or host settings.
import { execFile, spawn } from "node:child_process";
import { randomUUID as uuid } from "node:crypto";
import { statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { config } from "@studio/config";
import { client, probe } from "@studio/infrastructure";
import type { Move } from "@studio/contracts";
import { openWorkspace } from "../../packages/infrastructure/planner-workspace.ts";
import type { Grant } from "./planning.ts";
import { server } from "./server.ts";

async function confirm(m: Move) {
	if (process.platform !== "darwin") return false;
	// Only validated UUIDs, decimal tokens and an enum enter this native prompt.
	const message = `Synthetic project ${m.project}\nMove ${m.unit}\nbefore ${m.before ?? "end of list"}\n${m.axis} · ${m.list}\nEpoch ${m.epoch} / version ${m.version}?`;
	try {
		const r = await promisify(execFile)(
			"/usr/bin/osascript",
			[
				"-e",
				`display dialog "${message}" with title "Studio-D · External request" buttons {"Cancel", "Move"} default button "Cancel" cancel button "Cancel" giving up after 40`,
				"-e",
				"return button returned of result",
			],
			{ timeout: 45000 },
		);
		return r.stdout.trim() === "Move";
	} catch {
		return false;
	}
}
if (config.PGHOST !== "127.0.0.1") throw Error("Loopback database required");
process.umask(0o077);
const dir = await mkdtemp(join(tmpdir(), "studio-planner-"));
let closeWorkspace: (() => Promise<void>) | undefined;
const grants = new Map<string, Grant>();
const projects = [];
const app = await server(probe, grants);
try {
	const args = process.argv.slice(2);
	if (args.length && (args.length !== 2 || args[0] !== "--workspace"))
		throw Error("Expected --workspace /absolute/new-or-existing-directory");
	const f = await openWorkspace(dir, args[1]);
	closeWorkspace = f.close;
	for (const [i, data] of f.projects.entries()) {
		const s = data.scope;
		const token = uuid(),
			external = uuid();
		const file = join(dir, `stdio-${i}.json`);
		const common = {
			scope: s,
			continuity: data.continuity,
			board: data.board,
			setup: f.setup,
		};
		grants.set(token, {
			...common,
			source: "local",
			active: () => true,
			confirm: async () => true,
		});
		const fileId = () => statSync(file, { throwIfNoEntry: false })?.ino;
		let original: number | undefined;
		grants.set(external, {
			...common,
			source: "stdio",
			active: () => {
				if (!original || fileId() !== original) {
					original = undefined;
					return false;
				}
				return true;
			},
			confirm,
		});
		await writeFile(
			file,
			JSON.stringify({
				project: s.project,
				token: external,
				port: config.API_PORT,
			}),
			{ mode: 0o600 },
		);
		original = fileId();
		projects.push({ project: s.project, name: data.name, token });
		console.log(data.name, s.project, "· MCP session file", file);
	}
	await app.listen({ host: "127.0.0.1", port: config.API_PORT });
	const port = process.env.WEB_PORT ?? "3000";
	const web = spawn(
		process.execPath,
		[
			"apps/web/node_modules/next/dist/bin/next",
			"start",
			"apps/web",
			"-H",
			"127.0.0.1",
			"-p",
			port,
		],
		{
			stdio: "inherit",
			env: {
				PATH: process.env.PATH,
				NODE_ENV: "production",
				WEB_PORT: port,
				API_PORT: String(config.API_PORT),
				STUDIO_BOARDS: JSON.stringify(projects),
			},
		},
	);
	let stopping = false;
	for (const signal of ["SIGINT", "SIGTERM"] as const)
		process.once(signal, () => {
			stopping = true;
			grants.clear();
			web.kill();
		});
	await new Promise<void>((resolve, reject) => {
		web.on("error", reject);
		web.on("exit", (code) =>
			code && !stopping ? reject(Error("Web process stopped")) : resolve(),
		);
	});
} finally {
	grants.clear();
	await app.close();
	try {
		await closeWorkspace?.();
	} finally {
		await client.end();
		await rm(dir, { recursive: true, force: true });
	}
}
