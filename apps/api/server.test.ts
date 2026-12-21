import test from "node:test";
import assert from "node:assert/strict";
import { server } from "./server.ts";
import { client, probe } from "@studio/infrastructure";
test("readiness requires the migrated database and matches OpenAPI", async (t) => {
	const app = await server(probe);
	t.after(async () => {
		await app.close();
		await client.end();
	});
	const response = await app.inject("/health");
	assert.equal(response.statusCode, 200);
	assert.deepEqual(response.json(), { status: "ready" });
	const spec = (await app.inject("/openapi.json")).json();
	assert.ok(spec.paths["/health"].get.responses["503"]);
});
test("failed probe returns 503 without internal details", async (t) => {
	const app = await server(async () => {
		throw new Error("internal");
	});
	t.after(async () => {
		await app.close();
	});
	const response = await app.inject("/health");
	assert.equal(response.statusCode, 503);
	assert.deepEqual(response.json(), { status: "unavailable" });
});
