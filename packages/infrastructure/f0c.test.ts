import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { fromDrizzle } from "pg-boss";
import { client, db } from "./index.ts";
import { fixture } from "./f0c-fixture.ts";

const schema = `f0c_${randomBytes(12).toString("hex")}`;
const { boss, step, receipts, dispatch, claim, admit, finish } =
	fixture(schema);
async function waitFor(check: () => Promise<boolean>) {
	for (let i = 0; i < 100; i++) {
		if (await check()) return;
		await delay(100);
	}
	assert.fail("Timed out waiting for queue transition");
}

test("DIN-86: isolated PostgreSQL delivery probe", {
	timeout: 90000,
}, async (t) => {
	const errors: Error[] = [];
	boss.on("error", (e) => errors.push(e));
	t.after(async () => {
		try {
			await boss.stop();
			await db.execute(
				sql`drop schema if exists ${sql.identifier(schema)} cascade`,
			);
		} finally {
			await client.end();
		}
		assert.deepEqual(errors, []);
	});
	await boss.start();
	await db.execute(sql`create table ${step} (id text primary key, state text not null default 'prepared',
 epoch int not null default 0, generation int not null default 1, lease timestamptz, held boolean not null default false)`);
	await db.execute(sql`create table ${receipts} (id text not null)`);
	for (const q of ["render", "review", "approval", "ack", "pulse", "drain"])
		await boss.createQueue(q);

	await t.test(
		"approval and job share visibility, rollback and dependency resume",
		async () => {
			async function approve(rollback: boolean) {
				return db.transaction(async (tx) => {
					await tx.execute(
						sql`insert into ${step}(id,state) values ('scene','blocked')`,
					);
					assert.ok(
						await boss.send("approval", dispatch("scene"), {
							db: fromDrizzle(tx, sql),
						}),
					);
					assert.deepEqual(await boss.fetch("approval"), []);
					assert.equal(
						(await db.execute(sql`select * from ${step}`)).length,
						0,
					);
					if (rollback) throw Error("abort approval");
				});
			}
			await assert.rejects(approve(true), /abort approval/);
			assert.deepEqual(await boss.fetch("approval"), []);
			assert.equal((await db.execute(sql`select * from ${step}`)).length, 0);
			await approve(false);
			const [job] = await boss.fetch("approval");
			assert.deepEqual(job.data, dispatch("scene"));
			assert.equal(await claim("scene", 1), undefined);
			assert.equal((await boss.complete("approval", job)).affected, 1);
			await db.transaction(async (tx) => {
				await tx.execute(
					sql`update ${step} set state='prepared', generation=2 where id='scene' and state='blocked'`,
				);
				assert.ok(
					await boss.send("approval", dispatch("scene", 2), {
						db: fromDrizzle(tx, sql),
					}),
				);
			});
			assert.equal(await claim("scene", 1), undefined);
			const [resume] = await boss.fetch("approval");
			assert.deepEqual(resume.data, dispatch("scene", 2));
			const claims = await Promise.all([claim("scene", 2), claim("scene", 2)]);
			assert.equal(claims.filter(Boolean).length, 1);
			const epoch = claims.find(Boolean);
			assert.equal(epoch, 1);
			assert.equal(await admit("scene", epoch, 1), false);
			assert.ok(await admit("scene", epoch, 2));
			assert.equal(await finish("scene", epoch, 1), false);
			assert.ok(await finish("scene", epoch, 2));
			assert.equal((await boss.complete("approval", resume)).affected, 1);
			const [review] = await boss.fetch("review");
			assert.deepEqual(review.data, dispatch("scene", 2));
			assert.equal(
				(
					await db.execute(
						sql`update ${step} set state='approved' where id='scene' and state='result' returning id`,
					)
				).length,
				1,
			);
			assert.equal((await boss.complete("review", review)).affected, 1);
		},
	);

	await t.test(
		"worker dies at four checkpoints: expiry, fencing, reconciliation and replay",
		async () => {
			const cases = ["claimed", "admitted", "accepted", "committed"];
			for (const id of cases) {
				await db.execute(sql`insert into ${step}(id) values (${id})`);
				assert.ok(
					await boss.send("render", dispatch(id), {
						expireInSeconds: 2,
						retryLimit: 1,
						retryDelay: 0,
					}),
				);
			}
			const child = spawn(
				process.execPath,
				[fileURLToPath(new URL("./f0c-crash.ts", import.meta.url)), schema],
				{ stdio: "inherit", timeout: 30000 },
			);
			const [code, signal] = await once(child, "exit");
			assert.equal(code, null);
			assert.equal(signal, "SIGKILL");
			assert.deepEqual(await boss.fetch("render"), []);
			assert.equal(
				(await db.execute(sql`select id from ${step} where id='uncommitted'`))
					.length,
				0,
			);
			await delay(2150);
			await boss.supervise("render");
			const jobs = await boss.fetch<{ step: string }>("render", {
				batchSize: 4,
			});
			assert.equal(jobs.length, 4);
			for (const job of jobs) {
				assert.equal(job.retryCount, 1);
				assert.equal(
					(await boss.complete("render", { id: job.id, retryCount: 0 }))
						.affected,
					0,
				);
				const id = job.data.step;
				const next = await claim(id, 1);
				if (next !== undefined) {
					assert.equal(next, 2);
					assert.equal(await admit(id, 1, 1), false);
					assert.ok(await admit(id, next, 1));
					await db.execute(sql`insert into ${receipts} values (${id})`);
					assert.equal(await finish(id, 1, 1), false);
					assert.ok(await finish(id, next, 1));
				} else {
					assert.equal(next, undefined);
					await db.execute(sql`update ${step} set state='reconciling',epoch=epoch+1
 where id=${id} and state='admitted' and lease<=clock_timestamp()`);
				}
				assert.equal(await finish(id, 1, 1), false);
				assert.equal((await boss.complete("render", job)).affected, 1);
			}
			const snapshot = await db.execute(
				sql`select id,state,held from ${step} where id!='scene' order by id`,
			);
			assert.deepEqual(
				[...snapshot],
				[
					{ id: "accepted", state: "reconciling", held: true },
					{ id: "admitted", state: "reconciling", held: true },
					{ id: "claimed", state: "result", held: false },
					{ id: "committed", state: "result", held: false },
				],
			);
			const calls = await db.execute(
				sql`select id from ${receipts} order by id`,
			);
			assert.deepEqual(
				calls.map((r) => r.id),
				["accepted", "claimed", "committed"],
			);
			const reviews = await boss.fetch<{ step: string }>("review", {
				batchSize: 10,
			});
			assert.deepEqual(reviews.map((r) => r.data.step).sort(), [
				"claimed",
				"committed",
			]);
			for (const j of reviews) await boss.complete("review", j);
			// A second queue ID for the same completed step cannot authorize a new effect.
			await boss.send("render", dispatch("committed"));
			const [dup] = await boss.fetch<{ step: string }>("render");
			assert.equal(await claim(dup.data.step, 1), undefined);
			await boss.complete("render", dup);
		},
	);

	await t.test(
		"work retries exceptions and acknowledges only after successful return",
		async () => {
			const attempts: number[] = [];
			let release = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const id = await boss.send("ack", dispatch("ack"), {
				retryLimit: 1,
				retryDelay: 0,
			});
			assert.ok(id);
			await boss.work("ack", { pollingIntervalSeconds: 0.5 }, async ([job]) => {
				attempts.push(job.retryCount);
				if (!job.retryCount) throw Error("synthetic rejection");
				await gate;
			});
			try {
				await waitFor(async () => attempts.length === 2);
				assert.equal((await boss.getJobById("ack", id))?.state, "active");
			} finally {
				release();
			}
			await waitFor(
				async () => (await boss.getJobById("ack", id))?.state === "completed",
			);
			assert.deepEqual(attempts, [0, 1]);
			await boss.offWork("ack");
		},
	);

	await t.test("SIGTERM drains the active handler before exiting", async () => {
		const id = await boss.send("drain", dispatch("drain"));
		assert.ok(id);
		const child = spawn(
			process.execPath,
			[
				fileURLToPath(new URL("./f0c-crash.ts", import.meta.url)),
				schema,
				"drain",
			],
			{
				stdio: ["ignore", "inherit", "inherit", "ipc"],
				timeout: 30000,
				killSignal: "SIGKILL",
			},
		);
		const exit = once(child, "exit");
		try {
			const [msg] = await Promise.race([once(child, "message"), exit]);
			assert.equal(msg, "active");
			assert.equal((await boss.getJobById("drain", id))?.state, "active");
			child.kill("SIGTERM");
			assert.deepEqual(await exit, [0, null]);
			assert.equal((await boss.getJobById("drain", id))?.state, "completed");
		} finally {
			if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
		}
	});
	await t.test(
		"heartbeat extends liveness while an untouched peer expires",
		async () => {
			const options = {
				heartbeatSeconds: 10,
				expireInSeconds: 60,
				retryLimit: 0,
			};
			const live = await boss.send("pulse", dispatch("live"), options);
			const dead = await boss.send("pulse", dispatch("dead"), options);
			assert.ok(live && dead);
			const jobs = await boss.fetch("pulse", { batchSize: 2 });
			assert.equal(jobs.length, 2);
			await delay(5500);
			assert.equal((await boss.touch("pulse", live)).affected, 1);
			await delay(5100);
			await boss.supervise("pulse");
			assert.equal((await boss.getJobById("pulse", dead))?.state, "failed");
			assert.equal((await boss.getJobById("pulse", live))?.state, "active");
			await boss.complete("pulse", live);
		},
	);

	await t.test(
		"automatic supervision redelivers an abandoned claim",
		async (t) => {
			const supervisor = fixture(schema, true).boss;
			supervisor.on("error", (error) => errors.push(error));
			t.after(async () => {
				await supervisor.stop();
			});
			await boss.createQueue("abandoned");
			const id = await boss.send("abandoned", dispatch("abandoned"), {
				expireInSeconds: 2,
				retryDelay: 0,
				retryLimit: 1,
			});
			assert.ok(id);
			await supervisor.start();
			const [first] = await boss.fetch("abandoned");
			assert.equal(first.id, id);
			assert.equal(first.retryCount, 0);
			const started = performance.now();
			await waitFor(async () => {
				const [job] = await boss.fetch("abandoned");
				if (!job) return false;
				const elapsed = Math.round(performance.now() - started);
				t.diagnostic(
					`Redelivery observed after ${elapsed} ms (2s expiry, 1s supervision, 100ms polling)`,
				);
				assert.equal(job.id, id);
				assert.equal(job.retryCount, 1);
				assert.equal((await boss.complete("abandoned", first)).affected, 0);
				assert.equal((await boss.complete("abandoned", job)).affected, 1);
				return true;
			});
		},
	);
});
