import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID as uuid } from "node:crypto";
import { client } from "./index.ts";
import { importFile } from "./imports.ts";
import { tideglass } from "./tideglass.ts";
import { artworkStore } from "./artwork-store.ts";

test("atomic approval, scoped receipts and native dispatch", async (t) => {
	const { s, setup, root, file, name, run } = await tideglass(t);
	const revision = await run(s, (tx) =>
		importFile(tx, s, root, {
			...file,
			command: uuid(),
			artifact: uuid(),
			object: uuid(),
		}),
	);
	const store = await artworkStore({ scope: s, setup, root });
	const { boss, queue, start } = store;
	try {
		const key = uuid();
		const issue = () => start(key, revision, { plan: 1 });
		// A receipt failure occurs after approval, run, audit and native enqueue.
		await client.begin(async (tx) => {
			await tx`set local search_path to ${tx(name)}`;
			await tx`alter table artwork_receipt add constraint fail_receipt check(false)`;
		});
		await assert.rejects(issue(), /fail_receipt/);
		assert.equal((await boss.fetch(queue)).length, 0);
		await run(s, async (tx) => {
			assert.equal(
				(await tx`select from approval_event where revision_id=${revision}`)
					.length,
				0,
			);
			assert.equal((await tx`select from artwork_run`).length, 0);
			assert.equal((await tx`select from artwork_history`).length, 0);
		});
		await client.begin(async (tx) => {
			await tx`set local search_path to ${tx(name)}`;
			await tx`alter table artwork_receipt drop constraint fail_receipt`;
		});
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
			assert.equal(
				(await tx`select from approval_event where revision_id=${revision}`)
					.length,
				1,
			);
			assert.equal((await tx`select from artwork_history`).length, 1);
		});
		await assert.rejects(
			run(s, async (tx) => {
				await tx`delete from artwork_history`;
			}),
			/permission denied/,
		);
		await client.begin(async (tx) => {
			await tx`set local search_path to ${tx(name)}`;
			await tx`update project set archived_at=clock_timestamp() where id=${s.project}`;
		});
		await assert.rejects(issue(), /Project unavailable/);
	} finally {
		await boss.stop();
	}
});
