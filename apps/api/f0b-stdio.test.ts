import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fixture } from "./f0b-store.ts";

const target = { project: "tideglass", chapter: 3, revision: 3 };
function client() {
	return new Client({ name: "f0b-test", version: "1" });
}
async function call(c: Client, name: string, args: Record<string, unknown>) {
	const r = await c.callTool({ name, arguments: args });
	assert.ok(r.structuredContent);
	return r.structuredContent as {
		error?: string;
		proposal?: { id: string };
		run?: { id: string; state: string };
		revision?: number;
	};
}
test("F0b stdio isolates projects, blocks stale approval and persists across process restart", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "studio-d fixture "));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, "test.sqlite");
	async function open() {
		const c = client();
		await c.connect(
			new StdioClientTransport({
				command: process.execPath,
				args: [fileURLToPath(new URL("./f0b-stdio.ts", import.meta.url)), file],
			}),
		);
		return c;
	}
	const c = await open();
	let id: string | undefined;
	try {
		assert.equal((await c.listTools()).tools.length, 5);
		assert.equal(
			(await call(c, "get_chapter", { ...target, project: "other" })).error,
			"out_of_scope",
		);
		assert.equal(
			(await call(c, "approve_and_plan", { ...target, revision: 2 })).error,
			"stale_revision",
		);
		const saved = await call(c, "propose_illustration", target);
		id = saved.proposal?.id;
		assert.ok(id);
		assert.equal(saved.run, null);
	} finally {
		await c.close();
	}
	const next = await open();
	try {
		const again = await call(next, "get_chapter", {
			project: "tideglass",
			chapter: 3,
		});
		assert.equal(again.revision, 3);
		assert.equal(again.proposal?.id, id);
		assert.equal(
			(await call(next, "propose_illustration", target)).proposal?.id,
			id,
		);
	} finally {
		await next.close();
	}
});
test("F0b explicit confirmation cannot be forged and concurrent approvals return one ID", async () => {
	let allowed = false;
	const { server, close } = fixture(":memory:", async () => allowed);
	const [a, b] = InMemoryTransport.createLinkedPair();
	const c = client();
	await server.connect(a);
	await c.connect(b);
	try {
		const denied = await c.callTool({
			name: "approve_and_plan",
			arguments: { ...target, approved: true },
		});
		assert.equal(denied.isError, true);
		assert.equal((await call(c, "get_chapter", target)).run, null);
		allowed = true;
		const approve = () => call(c, "approve_and_plan", target);
		const [one, two] = await Promise.all([approve(), approve()]);
		assert.ok(one.run);
		assert.equal(one.run.id, two.run?.id);
		const run = await call(c, "get_run", {
			project: "tideglass",
			id: one.run.id,
		});
		assert.equal(run.run?.state, "simulated_queued");
	} finally {
		await c.close();
		await server.close();
		close();
	}
});
