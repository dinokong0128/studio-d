import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { fromDrizzle } from "pg-boss";
import { client, db } from "./index.ts";
import { fixture } from "./f0c-fixture.ts";

const {
	boss,
	claim,
	admit,
	finish,
	step: table,
	dispatch,
	receipts,
} = fixture(process.argv[2]);
await boss.start();
if (process.argv[3] === "drain") {
	process.once("SIGTERM", async () => {
		await boss.stop({ graceful: true, timeout: 10000 });
		await client.end();
		process.exit(0);
	});
	await boss.work("drain", async () => {
		process.send?.("active");
		await new Promise((resolve) => process.once("SIGTERM", resolve));
	});
	await new Promise(() => {});
}
const jobs = await boss.fetch<{ step: string; generation: number }>("render", {
	batchSize: 4,
});
assert.equal(jobs.length, 4);
for (const {
	data: { step, generation },
} of jobs) {
	const epoch = await claim(step, generation);
	assert.equal(epoch, 1);
	if (step === "claimed") continue;
	assert.ok(await admit(step, epoch, generation));
	if (step === "admitted") continue;
	// A separate commit models a remote effect. No uniqueness constraint hides duplicates.
	await db.execute(sql`insert into ${receipts} values (${step})`);
	if (step === "committed") assert.ok(await finish(step, epoch, generation));
}
// Lose all four unacknowledged deliveries and a fifth, uncommitted enqueue.
await db.transaction(async (tx) => {
	await tx.execute(sql`insert into ${table}(id) values ('uncommitted')`);
	assert.ok(
		await boss.send("render", dispatch("uncommitted"), {
			db: fromDrizzle(tx, sql),
		}),
	);
	process.kill(process.pid, "SIGKILL");
});
