import { artwork } from "../../packages/infrastructure/artwork.ts";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { config } from "@studio/config";
import { client, probe } from "@studio/infrastructure";
import {
	openProject,
	createProject,
	backupProject,
} from "../../packages/infrastructure/local-project.ts";
import { server } from "./server.ts";
import type { Grant } from "./planning.ts";
if (config.PGHOST !== "127.0.0.1") throw Error("Loopback database required");
process.umask(0o077);
const [op, root, arg, digest, ...extra] = process.argv.slice(2);
async function run() {
	if (!root || extra.length)
		throw Error("Expected a workspace command and absolute path");
	if (op === "backup" && arg && !digest) {
		console.log("Keep this digest separately", await backupProject(root, arg));
		return;
	}
	const d =
		op === "create" && arg && !digest
			? await createProject(root, { name: arg })
			: op === "open" && !arg
				? await openProject(root)
				: op === "recover" && arg && digest
					? await createProject(root, { file: arg, digest })
					: undefined;
	if (!d) throw Error("Expected create, open, backup or recover");
	const token = randomUUID(),
		grants = new Map<string, Grant>();
	const grant: Grant = {
		scope: d.scope,
		board: "main",
		continuity: d.continuity,
		source: "local",
		active: () => grants.has(token),
		setup: d.setup,
		confirm: async () => true,
		authorRoot: root,
	};
	grants.set(token, grant);
	const service =
		process.env.STUDIO_ARTWORK === "synthetic"
			? await artwork({
					scope: d.scope,
					root,
					setup: d.setup,
					active: () => grants.has(token),
				})
			: undefined;
	grant.service = service;
	const app = await server(probe, grants);
	const port = process.env.WEB_PORT ?? "3000";
	try {
		await service?.work();
		await app.listen({ host: "127.0.0.1", port: config.API_PORT });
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
					STUDIO_BOARDS: JSON.stringify([
						{ project: d.scope.project, name: d.name, author: true, token },
					]),
				},
			},
		);
		let stopping = false;
		const stop = () => {
			stopping = true;
			grants.clear();
			web.kill();
		};
		for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, stop);
		const [code] = await once(web, "exit");
		if (!stopping && code !== 0) throw Error("Web server stopped");
	} finally {
		grants.clear();
		await app.close();
		await service?.close();
	}
}
try {
	await run();
} finally {
	await client.end();
}
