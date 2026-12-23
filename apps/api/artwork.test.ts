import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { tideglass } from "../../packages/infrastructure/tideglass.ts";
import { artwork } from "../../packages/infrastructure/artwork.ts";
import { artworkGateway } from "./artwork.ts";

test("native, MCP and REST share authorization and one manuscript run", async (t) => {
	const { s, root, setup, revision } = await tideglass(t);
	const service = await artwork({ scope: s, root, setup });
	const token = uuid(),
		project = s.project;
	let active = true,
		allowed = false;
	const { app, mcp } = artworkGateway(service, {
		project,
		token,
		active: () => active,
		confirm: async () => allowed,
	});
	const client = new Client({ name: "fixture", version: "1" });
	const [a, b] = InMemoryTransport.createLinkedPair();
	try {
		await mcp.connect(a);
		await client.connect(b);
		const payload = { key: uuid(), project, revision };
		const request = (auth = token, body = payload) =>
			app.inject({
				method: "POST",
				url: "/artwork/start",
				headers: { authorization: `Bearer ${auth}` },
				payload: body,
			});
		const call = () =>
			client.callTool({ name: "request_artwork_plan", arguments: payload });
		assert.equal((await call()).isError, true);
		assert.equal((await request(uuid())).statusCode, 403);
		allowed = true;
		const [r, c, n] = await Promise.all([
			request(),
			call(),
			service.start(uuid(), revision),
		]);
		assert.equal(r.statusCode, 202);
		assert.deepEqual(r.json(), n);
		assert.deepEqual(c.content, [{ type: "text", text: JSON.stringify(n) }]);
		assert.equal(
			(await request(token, { ...payload, revision: uuid() })).statusCode,
			409,
		);
		assert.equal(
			(await request(token, { ...payload, project: uuid() })).statusCode,
			403,
		);
		assert.equal(await service.next(), true);
		assert.equal(await service.next(), false);
		assert.ok((await service.inspect(n.run)).state.source);
		active = false;
		assert.equal((await request()).statusCode, 403);
		assert.equal((await call()).isError, true);
	} finally {
		await client.close();
		await mcp.close();
		await app.close();
		await service.close();
	}
});
