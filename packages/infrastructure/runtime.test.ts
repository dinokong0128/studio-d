import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize, client, planner, runtimeSetup } from "./index.ts";
import { seed } from "./planner-seed.ts";

test("DIN-90 migrated public schema · scoped import, read and reorder with no fixture grants", async (t) => {
	t.after(() => client.end());
	const root = await mkdtemp(join(tmpdir(), "runtime-test-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const s = { tenant: uuid(), project: uuid(), actor: uuid() },
		other = uuid();
	const rollback = new Error("rollback synthetic seed");
	await assert.rejects(
		client.begin(async (tx) => {
			await tx`insert into tenant values(${s.tenant},'Synthetic')`;
			await tx`insert into principal values(${s.actor},'synthetic',${s.actor},'human')`;
			await tx`insert into tenant_membership values(${s.tenant},${s.actor},'owner')`;
			for (const id of [s.project, other])
				await tx`insert into project(tenant_id,id,name,created_by) values(${s.tenant},${id},'Synthetic',${s.actor})`;
			await runtimeSetup(tx);
			await authorize(tx, s);
			const [permissions] =
				await tx`select row_security_active('project') scoped,
  has_table_privilege('restore_receipt','insert') can_restore,
  has_column_privilege('project','name','update') can_rename,
  has_table_privilege('tenant','select') can_list,
  to_regclass('observation_latest') is not null indexed`;
			assert.deepEqual(permissions, {
				scoped: true,
				can_restore: false,
				can_rename: false,
				can_list: false,
				indexed: true,
			});
			assert.equal(
				(await tx`select id from project where id=${other}`).length,
				0,
			);
			const data = await seed(tx, s, root, 0);
			const p = await planner(tx, s, data.continuity);
			const [l] = await tx`select id from order_list where axis='publication'`;
			const before = await p.next(l.id, "publication", 5);
			await p.reorder(l.id, before, [...data.units].reverse());
			const after = await p.next(l.id, "publication", 5);
			assert.equal(after.items[0].id, data.units[10]);
			await authorize(tx, { ...s, project: other });
			assert.equal((await tx`select id from story_unit`).length, 0);
			await assert.rejects(
				authorize(tx, { ...s, actor: uuid() }),
				/unavailable/,
			);
			throw rollback;
		}),
		(err) => err === rollback,
	);
});
