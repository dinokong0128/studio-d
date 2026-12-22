import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fixture } from "./creative-fixture.ts";
import { client } from "./index.ts";
import { manuscripts } from "./manuscript.ts";

test("DIN-87 pooled isolation, racing authors and effective authority", async (t) => {
	const {
		scopes: [a, b, c],
		run,
		setup,
	} = await fixture(t);
	const id = randomUUID();
	const first = await run(a, async (tx) => {
		const store = await manuscripts(tx, a);
		await store.create(id);
		const r = await store.draft(id, "first", null, {
			account: "fixture",
			object: "text",
			version: "v1",
			sha256: "a".repeat(64),
		});
		await store.recordDecision(r.id, "approve", null, "review");
		return r;
	});
	await assert.rejects(
		run({ ...c, actor: a.actor }, async () => {}),
		/unavailable/,
	);
	const pooled = await client.reserve();
	try {
		for (const rollback of [false, true]) {
			await pooled`begin`;
			try {
				await setup(pooled as unknown as import("postgres").TransactionSql);
				assert.equal((await pooled`select * from revision`).length, 0);
				const store = await manuscripts(
					pooled as unknown as import("postgres").TransactionSql,
					a,
				);
				assert.equal(
					(await store.effective(id, "manuscript"))?.source.version,
					"v1",
				);
			} finally {
				if (rollback) await pooled`rollback`;
				else await pooled`commit`;
			}
		}
		assert.equal(
			(
				await pooled`select nullif(current_setting('studio.project',true),'') scope`
			)[0].scope,
			null,
		);
	} finally {
		pooled.release();
	}
	await run(b, async (tx) =>
		assert.equal(
			await (await manuscripts(tx, b)).effective(id, "manuscript"),
			null,
		),
	);
	const race = await Promise.allSettled(
		["day", "night"].map((text) =>
			run(a, async (tx) => (await manuscripts(tx, a)).draft(id, text, first)),
		),
	);
	const winner = race.find((r) => r.status === "fulfilled");
	assert.ok(winner);
	assert.equal(race.find((r) => r.status === "rejected")?.reason.code, "23505");
	const read = () =>
		run(a, async (tx) =>
			(await manuscripts(tx, a)).effective(id, "manuscript"),
		);
	assert.equal((await read())?.revision_id, first.id);
	const approve = () =>
		run(a, async (tx) =>
			(await manuscripts(tx, a)).recordDecision(
				winner.value.id,
				"approve",
				null,
				"correction",
			),
		);
	const results = await Promise.allSettled([approve(), approve()]);
	assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
	const effective = await read();
	assert.equal(effective?.revision_id, winner.value.id);
	await run(a, async (tx) =>
		(await manuscripts(tx, a)).recordDecision(
			winner.value.id,
			"revoke",
			effective?.event_id,
			"withdraw",
		),
	);
	assert.equal(await read(), null);
});
