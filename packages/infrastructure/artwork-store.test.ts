import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID as uuid } from "node:crypto";
import { tideglass } from "./tideglass.ts";
import { artworkStore } from "./artwork-store.ts";

test("atomic approval, scoped receipts and native dispatch", async (t) => {
	const { s, setup, root, revision, run } = await tideglass(t);
	const store = await artworkStore({ scope: s, setup, root });
	const { boss, queue, start } = store;
	try {
		const key = uuid();
		const issue = () => start(key, revision, { plan: 1 });
		await assert.rejects(
			store.transaction(true, async (tx) => {
				await store.send(tx, {
					project: s.project,
					run: uuid(),
					step: uuid(),
					generation: 1,
					version: 1,
					correlation: key,
				});
				throw Error("rollback");
			}),
			/rollback/,
		);
		assert.equal((await boss.fetch(queue)).length, 0);
		const [a, b, c] = await Promise.all([
			issue(),
			issue(),
			start(uuid(), revision, { plan: 1 }),
		]);
		assert.deepEqual(a, b);
		assert.deepEqual(a, c);
		await assert.rejects(start(key, revision, { plan: 2 }), /Conflict/);
		assert.equal((await boss.fetch(queue, { batchSize: 8 })).length, 1);
		await run(s, async (tx) => {
			assert.equal((await tx`select * from artwork_history`).length, 1);
			await assert.rejects(
				tx`delete from artwork_history`,
				/permission denied/,
			);
		}).catch((e) => {
			if (e.code !== "42501") throw e;
		});
	} finally {
		await boss.stop();
	}
});
