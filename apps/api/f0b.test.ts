import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import Fastify from "fastify";
import { z } from "zod";

// Transport fixtures only. Single-pixel PNGs are deliberately distinct by role.
function pixel(red: number) {
	function word(n: number) {
		const b = Buffer.alloc(4);
		b.writeUInt32BE(n);
		return b;
	}
	function chunk(tag: string, data: Buffer) {
		const body = Buffer.concat([Buffer.from(tag), data]);
		return Buffer.concat([word(data.length), body, word(crc32(body))]);
	}
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		chunk("IHDR", Buffer.from("00000001000000010802000000", "hex")),
		chunk("IDAT", deflateSync(Buffer.from([0, red, 64, 128]))),
		chunk("IEND", Buffer.alloc(0)),
	]).toString("base64");
}
const roles = ["cast-a", "cast-b", "cast-c", "cast-d", "room", "style"];
const sources = roles.map((_, i) => pixel(i * 32));
const digest = (base64: string) =>
	createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");
const approved = sources.map(digest);

function checkPayload(images: string[], limit: number) {
	if (images.length > limit) throw Error("capacity");
	assert.deepEqual(
		images.map(digest),
		approved,
		"missing, altered or reordered source",
	);
}
test("six required sources survive JSON serialization in both edit request shapes", () => {
	const openai = {
		model: "gpt-image-2.6-sunburst",
		prompt: "One scene",
		images: sources.map((s) => ({ image_url: `data:image/png;base64,${s}` })),
	};
	const google = {
		contents: [
			{
				parts: [
					{ text: "One scene" },
					...sources.map((data) => ({
						inlineData: { mimeType: "image/png", data },
					})),
				],
			},
		],
	};
	const roundTrip = <T>(body: T): T => JSON.parse(JSON.stringify(body));
	const urls = roundTrip(openai).images.map(
		(i) =>
			z
				.string()
				.startsWith("data:image/png;base64,")
				.parse(i.image_url)
				.split(",")[1],
	);
	checkPayload(urls, 16);
	const parts = roundTrip(google).contents[0].parts;
	checkPayload(
		parts.flatMap((p) => ("inlineData" in p ? [p.inlineData.data] : [])),
		14,
	);
	assert.throws(() => checkPayload(urls, 5), /capacity/);
	for (const bad of [
		urls.slice(1),
		[...urls].reverse(),
		[pixel(255), ...urls.slice(1)],
		["https://invalid.example", ...urls.slice(1)],
	])
		assert.throws(() => checkPayload(bad, 16), /source/);
});

test("mock responses require image bytes matching the expected synthetic result", () => {
	const png = pixel(240);
	const image = z.base64().refine((value) => digest(value) === digest(png));
	const edits = z.object({ data: z.tuple([z.object({ b64_json: image })]) });
	const part = z.object({
		inlineData: z.object({ mimeType: z.literal("image/png"), data: image }),
	});
	const gemini = z.object({
		candidates: z.tuple([
			z.object({ content: z.object({ parts: z.tuple([part]) }) }),
		]),
	});
	edits.parse({ data: [{ b64_json: png }] });
	gemini.parse({
		candidates: [
			{
				content: {
					parts: [{ inlineData: { mimeType: "image/png", data: png } }],
				},
			},
		],
	});
	assert.equal(
		edits.safeParse({ data: [{ b64_json: "AAAA" }] }).success,
		false,
	);
	assert.equal(
		gemini.safeParse({ candidates: [{ finishReason: "SAFETY" }] }).success,
		false,
	);
});

// A trusted fixture stands in for the authenticated session and a separate
// owner confirmation. Neither can be supplied by the agent's tool arguments.
test("MCP approval and REST replay resolve to one planning run, with revocation", async (t) => {
	const app = Fastify();
	const mcp = new McpServer({ name: "fixture", version: "1" });
	const client = new Client({ name: "probe", version: "1" });
	t.after(async () => {
		await client.close();
		await mcp.close();
		await app.close();
	});
	const input = z.strictObject({
		project: z.string(),
		revision: z.string(),
		key: z.string().min(1),
	});
	const session = {
		project: "reef",
		read: true,
		approve: false,
		confirmed: "",
	};
	const runs = new Map<string, string>();
	function plan(body: unknown) {
		const parsed = input.safeParse(body);
		if (!parsed.success) return { status: 422, error: "invalid" };
		const { project, revision, key } = parsed.data;
		if (!session.approve || project !== session.project)
			return { status: 403, error: "denied" };
		if (revision !== "r3") return { status: 409, error: "stale" };
		if (session.confirmed !== revision)
			return { status: 403, error: "intent_required" };
		if (!runs.has(key)) runs.set(key, `run-${runs.size + 1}`);
		return { status: 202, id: runs.get(key) };
	}
	function read(id: string) {
		if (!session.read) return { status: 403, error: "denied" };
		return [...runs.values()].includes(id)
			? { status: 200, id, state: "queued" }
			: { status: 404, error: "missing" };
	}
	app.post("/plan", async (req, res) => {
		const r = plan(req.body);
		return res.code(r.status).send(r);
	});
	app.get<{ Params: { id: string } }>("/runs/:id", async (req, res) => {
		const r = read(req.params.id);
		return res.code(r.status).send(r);
	});
	function result<T extends { status: number }>(r: T) {
		return {
			isError: r.status >= 400,
			content: [{ type: "text" as const, text: JSON.stringify(r) }],
		};
	}
	mcp.registerTool("approve_and_plan", { inputSchema: input }, async (args) =>
		result(plan(args)),
	);
	mcp.registerTool(
		"get_run",
		{ inputSchema: { id: z.string() } },
		async (args) => result(read(args.id)),
	);
	const [a, b] = InMemoryTransport.createLinkedPair();
	await mcp.connect(a);
	await client.connect(b);
	assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), [
		"approve_and_plan",
		"get_run",
	]);
	const payload = { project: "reef", revision: "r3", key: "approval-1" };
	const call = () =>
		client.callTool({ name: "approve_and_plan", arguments: payload });
	const post = (body: object) =>
		app.inject({ method: "POST", url: "/plan", payload: body });
	assert.equal((await call()).isError, true);
	session.approve = true;
	assert.equal((await post(payload)).json().error, "intent_required");
	session.confirmed = "r3";
	assert.equal((await post({ ...payload, approved: true })).statusCode, 422);
	assert.equal((await post({ ...payload, project: "other" })).statusCode, 403);
	assert.equal((await post({ ...payload, revision: "r2" })).statusCode, 409);
	assert.equal(runs.size, 0);
	const accepted = await call();
	assert.deepEqual(
		accepted.content,
		result({ status: 202, id: "run-1" }).content,
	);
	assert.equal((await post(payload)).json().id, "run-1");
	assert.equal(runs.size, 1);
	assert.deepEqual((await app.inject("/runs/run-1")).json(), {
		status: 200,
		id: "run-1",
		state: "queued",
	});
	const status = () =>
		client.callTool({ name: "get_run", arguments: { id: "run-1" } });
	assert.deepEqual(
		(await status()).content,
		result((await app.inject("/runs/run-1")).json()).content,
	);
	session.read = false;
	assert.equal((await status()).isError, true);
});
