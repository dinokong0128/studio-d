import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { TransactionSql } from "postgres";
import { client } from "./index.ts";
import { authorize, type Scope } from "./manuscript.ts";

export async function fixture(
	t: Pick<TestContext, "after">,
	destination?: Scope,
) {
	const pool = await createSyntheticSchema(destination);
	t.after(async () => {
		try {
			await pool.drop();
		} finally {
			if (!destination) await client.end();
		}
	});
	return pool;
}

export function scopedSetup(name: string) {
	if (!/^domain_[a-f0-9]{32}$/.test(name))
		throw Error("Invalid synthetic schema");
	return async (tx: TransactionSql) => {
		await tx`set local search_path to ${tx(name)}`;
		await tx`set local role ${tx(name)}`;
	};
}

export async function createSyntheticSchema(destination?: Scope) {
	const name = `domain_${randomUUID().replaceAll("-", "")}`;
	const a = destination ?? {
		tenant: randomUUID(),
		actor: randomUUID(),
		project: randomUUID(),
	};
	const c = {
		tenant: randomUUID(),
		actor: randomUUID(),
		project: randomUUID(),
	};
	const scopes = [
		a,
		{ ...a, project: randomUUID() },
		c,
		{ ...c, project: randomUUID() },
	];
	await client.begin(async (tx) => {
		await tx`create schema ${tx(name)}`;
		await tx`set local search_path to ${tx(name)}`;
		for (const migration of readMigrationFiles({
			migrationsFolder: "packages/infrastructure/migrations",
		})) {
			for (const statement of migration.sql) await tx.unsafe(statement);
		}
		for (const { tenant, actor } of [a, c]) {
			await tx`insert into tenant values (${tenant},'Synthetic')`;
			await tx`insert into principal values (${actor},'synthetic',${actor},'human')`;
			await tx`insert into tenant_membership values (${tenant},${actor},'owner')`;
		}
		for (const { tenant, project, actor } of destination ? [] : scopes)
			await tx`insert into project(tenant_id,id,name,created_by) values(${tenant},${project},'Test',${actor})`;
		await tx`create role ${tx(name)} nologin nobypassrls`;
		await tx`grant usage on schema ${tx(name)} to ${tx(name)}`;
		await tx`grant select on all tables in schema ${tx(name)} to ${tx(name)}`;
		await tx`revoke select on tenant from ${tx(name)}`;
		await tx`grant update(planner_epoch) on project to ${tx(name)}`;
		await tx`grant insert on shot_attempt,stored_blob,blob_repair,source_binding,source_snapshot,source_observation,source_attachment,source_span to ${tx(name)}`;
		if (destination) {
			await tx`grant select,update on sequence unit_observation_seq_seq,canon_choice_seq_seq to ${tx(name)}`;
			await tx`grant insert on project,restore_receipt to ${tx(name)}`;
		}
		await tx`grant insert on artifact,revision,approval_event to ${tx(name)}`;
		await tx`grant insert on creative_entity,story_time,unit_time,knowledge_claim,canon_choice,universe,continuity,unit_kind,story_unit,storyline,storyline_member,unit_link,order_list,order_entry,order_change,unit_observation to ${tx(name)}`;
		await tx`grant update(parent_id,archived_at) on story_unit to ${tx(name)}`;
		await tx`grant update(version) on order_list to ${tx(name)}`;
		await tx`grant update(rank) on order_entry to ${tx(name)}`;
		await tx`grant update(id) on artifact to ${tx(name)}`;
	});
	async function drop() {
		await client.begin(async (tx) => {
			await tx`drop schema ${tx(name)} cascade`;
			await tx`drop role ${tx(name)}`;
		});
	}
	const setup = scopedSetup(name);
	function run<T>(scope: Scope, fn: (tx: TransactionSql) => Promise<T>) {
		return client.begin(async (tx) => {
			await setup(tx);
			await authorize(tx, scope);
			return fn(tx);
		});
	}
	return { scopes, run, setup, name, drop };
}
