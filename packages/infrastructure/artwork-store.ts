import { randomUUID as uuid } from "node:crypto";
import { config } from "@studio/config";
import { PgBoss } from "pg-boss";
import type { TransactionSql } from "postgres";
import { client } from "./index.ts";
import { authorize, manuscripts, type Scope } from "./manuscript.ts";
import { seal } from "./blobs.ts";

export type Session = {
	scope: Scope;
	setup: (tx: TransactionSql) => Promise<void>;
	root: string;
	active?: () => boolean;
};
export type Ticket = {
	project: string;
	run: string;
	step: string;
	generation: number;
	version: 1;
	correlation: string;
};
export type Run<T> = {
	id: string;
	version: number;
	sequence?: number;
	revision_id: string;
	event_id: string;
	state: T;
};
export type Tx = TransactionSql;

export async function artworkStore<T>(session: Session) {
	const { scope: s, setup } = session;
	const { tenant, project, actor } = s;
	if (!["127.0.0.1", "localhost"].includes(config.PGHOST))
		throw Error("Local simulation only");
	const boss = new PgBoss({
		schema: "artwork_jobs",
		host: config.PGHOST,
		port: config.PGPORT,
		database: config.PGDATABASE,
		user: config.PGUSER,
		password: config.POSTGRES_PASSWORD,
		schedule: false,
	});
	boss.on("error", () => console.error("Artwork queue unavailable"));
	function transaction<R>(write: boolean, fn: (tx: Tx) => Promise<R>) {
		return client.begin(
			write ? "read write" : "isolation level repeatable read read only",
			async (tx) => {
				await setup(tx);
				await authorize(tx, s);
				if (write) {
					const [row] =
						await tx`select id from project where id=${project} and tenant_id=${tenant} and archived_at is null for update`;
					if (!row || (await tx`select from restore_receipt`).length)
						throw Error("Inactive workspace");
					await authorize(tx, s);
				}
				const result = await fn(tx);
				if (session.active && !session.active()) throw Error("Denied");
				return result;
			},
		);
	}
	const namespace = await transaction(
		false,
		async (tx) => (await tx`select current_schema() ns`)[0].ns,
	);
	const queue = `art_${seal([namespace, s]).slice(0, 32)}`;
	await boss.start();
	await boss.createQueue(queue, {
		retryLimit: 4,
		retryDelay: 2,
		retryBackoff: true,
		expireInSeconds: 30,
	});
	async function send(tx: Tx, ticket: Ticket, delay: number | Date = 0) {
		// pg-boss owns a separate schema. Restore the restricted role before
		// returning. No caller SQL or job-controlled identifiers in this window.
		const deadline =
			typeof delay === "number" && delay > 0
				? new Date(
						Number(
							(
								await tx`select floor(extract(epoch from clock_timestamp())*1000)::bigint ms`
							)[0].ms,
						) +
							delay * 1000,
					)
				: delay;
		await tx`reset role`;
		const job = await boss.send(queue, ticket, {
			db: {
				async executeSql(text, values) {
					if (values?.length !== 1 || typeof values[0] !== "string")
						throw Error("Unexpected pg-boss insert");
					return { rows: await tx.unsafe(text, [values[0]]) };
				},
			},
			// A numeric pg-boss offset is measured from transaction start.
			// Calculate relative delays from the live DB clock after lock waits.
			startAfter: deadline,
			heartbeatSeconds: 30,
			expireInSeconds: 300,
		});
		if (!job) throw Error("Dispatch failed");
		await setup(tx);
	}
	async function load(tx: Tx, id: string) {
		const [r] = await tx<
			Run<T>[]
		>`select id,version as sequence,revision_id,event_id,state,
 (select max(version) from artwork_history where run=${id} and kind<>'renew') as version
 from artwork_run where id=${id}`;
		if (!r) throw Error("Unavailable run");
		return r;
	}
	async function save(
		tx: Tx,
		r: Run<T>,
		cause: string,
		kind: string,
		evidence: unknown,
	) {
		const state = JSON.stringify(r.state);
		if (!r.version) {
			await tx`insert into artwork_run(tenant_id,project_id,id,actor_id,revision_id,event_id,version,state) values(${tenant},${project},${r.id},${actor},${r.revision_id},${r.event_id},1,${state}::text::jsonb)`;
		} else {
			const rows =
				await tx`update artwork_run set version=version+1,state=${state}::text::jsonb where id=${r.id} and version=${r.sequence ?? r.version} returning version`;
			if (!rows.length) throw Error("Conflict");
		}
		// Heartbeats advance the audit sequence and CAS fence only.
		r.sequence = (r.sequence ?? r.version) + 1;
		if (kind !== "renew") r.version = r.sequence;
		await tx`insert into artwork_history(tenant_id,project_id,actor_id,run,version,cause,kind,evidence) values(${tenant},${project},${actor},${r.id},${r.sequence},${cause},${kind},${JSON.stringify(evidence)}::text::jsonb)`;
	}
	async function command(
		key: string,
		input: unknown,
		apply: (tx: Tx) => Promise<Run<T>>,
	) {
		const fingerprint = seal(input);
		return transaction(true, async (tx) => {
			const [old] =
				await tx`select run,version,fingerprint from artwork_receipt where command=${key}`;
			if (old) {
				if (old.fingerprint !== fingerprint) throw Error("Conflict");
				return { run: String(old.run), version: Number(old.version) };
			}
			const r = await apply(tx);
			await tx`insert into artwork_receipt values(${tenant},${project},${actor},${key},${fingerprint},${r.id},${r.version})`;
			return { run: r.id, version: r.version };
		});
	}
	async function start(
		key: string,
		revision: string,
		initial: T,
		event?: string,
		validate?: (tx: Tx) => Promise<void>,
	) {
		return command(
			key,
			event ? { revision, initial, event } : { revision, initial },
			async (tx) => {
				await validate?.(tx);
				const [existing] =
					await tx`select id from artwork_run where revision_id=${revision}`;
				if (
					event &&
					!(
						await tx`select from effective_revision where revision_id=${revision} and event_id=${event} and decision='approve' and kind='manuscript'`
					).length
				)
					throw Error("Conflict");
				if (existing) {
					if (event) throw Error("Conflict");
					return load(tx, existing.id);
				}
				const [source] =
					await tx`select artifact_id from source_snapshot where revision_id=${revision}`;
				if (!source) throw Error("Missing manuscript");
				const repo = await manuscripts(tx, s);
				let active = await repo.effective(source.artifact_id, "manuscript");
				if (event && active?.event_id !== event) throw Error("Conflict");
				if (active?.revision_id !== revision) {
					await repo.recordDecision(
						revision,
						"approve",
						null,
						"Start synthetic artwork",
					);
					active = await repo.effective(source.artifact_id, "manuscript");
				}
				if (active?.revision_id !== revision) throw Error("Stale manuscript");
				const r = {
					id: uuid(),
					version: 0,
					revision_id: revision,
					event_id: String(active.event_id),
					state: initial,
				};
				await save(tx, r, key, "approved", { revision, event: r.event_id });
				await send(tx, {
					project,
					run: r.id,
					step: r.id,
					generation: 1,
					version: 1,
					correlation: key,
				});
				return r;
			},
		);
	}
	return { transaction, send, load, save, command, start, boss, queue };
}
