// Run after the web build, from scripts/smoke.sh.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { config } from "@studio/config";
import { client } from "@studio/infrastructure";
import { board, workspace } from "@studio/contracts";

test("DIN-90 · restart web and API with a persistent synthetic project", async () => {
	const root = await mkdtemp(join(tmpdir(), "studio-restart-"));
	const path = join(root, "project");
	const origin = `http://127.0.0.1:${process.env.WEB_PORT ?? 3000}`;
	const api = `http://127.0.0.1:${config.API_PORT}`;
	async function post(action: string, payload: object) {
		const r = await fetch(`${origin}/planner`, {
			method: "POST",
			headers: { origin, "Content-Type": "application/json" },
			body: JSON.stringify({ action, payload }),
			signal: AbortSignal.timeout(12000),
		});
		assert.equal(r.status, 200);
		return r.json();
	}
	async function launch<T>(verify: (session: string) => Promise<T>) {
		const child = spawn(
			process.execPath,
			["apps/api/planner-demo.ts", "--workspace", path],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		const ended = once(child, "exit");
		let log = "";
		child.stdout.on("data", (chunk) => {
			log += chunk;
		});
		try {
			for (let attempt = 0; attempt < 90; attempt++) {
				if (child.exitCode !== null)
					throw Error("Planner stopped during startup");
				const file = log.match(/MCP session file (.*stdio-0.json)/)?.[1];
				if (file && log.includes("Server listening")) {
					const html = await fetch(origin, {
						signal: AbortSignal.timeout(4000),
					})
						.then((r) => r.text())
						.catch(() => "");
					if (html.includes("Salt Atlas")) return await verify(file);
				}
				await delay(500);
			}
			throw Error("Planner startup timed out");
		} finally {
			child.kill("SIGTERM");
			const [code] = await ended;
			assert.equal(code, 0);
		}
	}
	try {
		const prior = await launch(async (file) => {
			const { project, token } = JSON.parse(await readFile(file, "utf8"));
			const q = { project, axis: "publication", limit: "all" };
			const first = board.parse(await post("read", q));
			const cmd = {
				project,
				axis: first.axis,
				list: first.list,
				epoch: first.epoch,
				version: first.version,
				unit: first.items[1].id,
				before: first.items[0].id,
				command: randomUUID(),
			};
			const receipt = await post("move", cmd);
			const saved = board.parse(await post("read", q));
			assert.equal(saved.items[0].id, cmd.unit);
			const target = { project, unit: cmd.before, epoch: saved.epoch };
			const detail = workspace.parse(await post("unit", target));
			assert.ok(detail.revisions.some((r) => r.effective && r.spans.length));
			return { q, cmd, receipt, saved, target, detail, token, file };
		});
		await assert.rejects(readFile(prior.file), { code: "ENOENT" });
		await launch(async () => {
			const old = await fetch(`${api}/planner/read`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${prior.token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(prior.q),
			});
			assert.equal(old.status, 403);
			assert.deepEqual(await post("read", prior.q), prior.saved);
			assert.deepEqual(await post("unit", prior.target), prior.detail);
			assert.deepEqual(await post("move", prior.cmd), prior.receipt);
			assert.deepEqual(await post("read", prior.q), prior.saved);
		});
	} finally {
		try {
			const saved = await readFile(join(path, "workspace.json"), "utf8").catch(
				() => null,
			);
			if (saved) {
				const { schema } = JSON.parse(saved);
				assert.match(schema, /^domain_[a-f0-9]{32}$/);
				await client.begin(async (tx) => {
					await tx`drop schema ${tx(schema)} cascade`;
					await tx`drop role ${tx(schema)}`;
				});
			}
		} finally {
			await client.end();
			await rm(root, { recursive: true, force: true });
		}
	}
});
