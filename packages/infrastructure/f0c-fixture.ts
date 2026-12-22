// Disposable DIN-86 test fixture. Never imported by the application.
import assert from "node:assert/strict";
import { config } from "@studio/config";
import { PgBoss, fromDrizzle } from "pg-boss";
import { sql } from "drizzle-orm";
import { db } from "./index.ts";

export function fixture(schema: string, supervise = false) {
	assert.match(schema, /^f0c_[a-f0-9]{24}$/);
	assert.ok(["localhost", "127.0.0.1"].includes(config.PGHOST));
	const boss = new PgBoss({
		schema,
		host: config.PGHOST,
		port: config.PGPORT,
		database: config.PGDATABASE,
		user: config.PGUSER,
		password: config.POSTGRES_PASSWORD,
		supervise,
		superviseIntervalSeconds: 1,
		schedule: false,
		monitorIntervalSeconds: 1,
	});
	const steps = sql.identifier(schema);
	const step = sql`${steps}.step`;
	const receipts = sql`${steps}.receipt`;
	const dispatch = (id: string, generation = 1) => ({
		project: "synthetic",
		run: "test",
		step: id,
		generation,
		version: 1,
		correlation: id,
	});
	async function claim(id: string, generation: number) {
		const [row] =
			await db.execute(sql`update ${step} set epoch=epoch+1, lease=clock_timestamp()+interval '1 second'
 where id=${id} and generation=${generation} and state='prepared'
 and (lease is null or lease<=clock_timestamp()) returning epoch`);
		return row?.epoch as number | undefined;
	}
	async function admit(id: string, epoch: number, generation: number) {
		const rows =
			await db.execute(sql`update ${step} set state='admitted',held=true
 where id=${id} and generation=${generation} and state='prepared' and epoch=${epoch} and lease>clock_timestamp() returning id`);
		return rows.length === 1;
	}
	async function finish(id: string, epoch: number, generation: number) {
		return db.transaction(async (tx) => {
			const rows =
				await tx.execute(sql`update ${step} set state='result',held=false
 where id=${id} and generation=${generation} and epoch=${epoch} and state='admitted' and lease>clock_timestamp() returning id`);
			if (!rows.length) return false;
			assert.ok(
				await boss.send("review", dispatch(id, generation), {
					db: fromDrizzle(tx, sql),
				}),
			);
			return true;
		});
	}
	return { boss, step, receipts, dispatch, claim, admit, finish };
}
