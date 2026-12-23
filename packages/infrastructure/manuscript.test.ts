import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { client } from "./index.ts";
import { manuscripts } from "./manuscript.ts";

test("DIN-87 scoped manuscript history", async (t) => {
	t.after(async () => {
		await client.end();
	});
	const rollback = new Error("discard synthetic fixture");
	const a = {
		tenant: randomUUID(),
		project: randomUUID(),
		actor: randomUUID(),
	};
	const b = { ...a, project: randomUUID() };
	const c = {
		tenant: randomUUID(),
		project: randomUUID(),
		actor: randomUUID(),
	};
	const d = { ...c, project: randomUUID() };
	const artifact = randomUUID();
	const role = `f1a_${randomUUID().replaceAll("-", "")}`;
	await assert.rejects(
		client.begin(async (tx) => {
			for (const { tenant, actor } of [a, c]) {
				await tx`insert into tenant values (${tenant},'Synthetic')`;
				await tx`insert into principal values (${actor},'fixture',${actor},'human')`;
				await tx`insert into tenant_membership values (${tenant},${actor},'owner')`;
			}
			for (const { tenant, actor, project } of [a, b, c, d]) {
				await tx`insert into project(tenant_id,id,name,created_by) values (${tenant},${project},'Fixture',${actor})`;
			}
			await tx`create role ${tx(role)} nologin nobypassrls`;
			await tx`grant update(planner_epoch) on project to ${tx(role)}`;
			await tx`grant select on principal,tenant_membership,project,restore_receipt to ${tx(role)}`;
			await tx`grant select,insert,update,delete on revision,approval_event to ${tx(role)}`;
			await tx`grant select,insert,update(id) on artifact to ${tx(role)}`;
			await tx`set local role ${tx(role)}`;
			assert.equal((await tx`select * from project`).length, 0);
			await t.test(
				"two tenants, two projects each, no inherited access",
				async () => {
					for (const scope of [b, c, d, a]) {
						const store = await manuscripts(tx, scope);
						assert.deepEqual(
							(await tx`select id from project`).map((row) => row.id),
							[scope.project],
						);
						await store.create(artifact);
					}
					await assert.rejects(
						manuscripts(tx, { ...c, actor: a.actor }),
						/Project unavailable/,
					);
					assert.equal((await tx`select * from artifact`).length, 0);
					await manuscripts(tx, a);
					await assert.rejects(
						tx.savepoint(async (s) => {
							await s`insert into artifact(tenant_id,project_id,id,kind,created_by)
         values (${a.tenant},${b.project},gen_random_uuid(),'manuscript',${a.actor})`;
						}),
						{ code: "42501" },
					);
				},
			);
			const store = await manuscripts(tx, a);
			const original = "Tideglass — dawn";
			const first = await store.draft(artifact, original, null);
			assert.equal(
				first.hash,
				createHash("sha256").update(original).digest("hex"),
			);
			await t.test("gate, actor and revocation target must match", async () => {
				await assert.rejects(
					tx.savepoint(async (s) =>
						(await manuscripts(s, a)).recordDecision(
							first.id,
							"revoke",
							null,
							"unapproved",
						),
					),
					{ code: "23514" },
				);
				for (const [gate, actor, code] of [
					["art", a.actor, "23503"],
					["manuscript", c.actor, "42501"],
				] as const) {
					await assert.rejects(
						tx.savepoint(async (s) => {
							await s`insert into approval_event(tenant_id,project_id,id,revision_id,gate,decision,actor_id,reason)
        values (${a.tenant},${a.project},gen_random_uuid(),${first.id},${gate},'approve',${actor},'invalid')`;
						}),
						{ code },
					);
				}
			});
			const approval = await store.recordDecision(
				first.id,
				"approve",
				null,
				"Reviewed",
			);
			const second = await store.draft(artifact, "Tideglass — dusk", first);
			await t.test(
				"new drafts preserve history and reject stale decisions",
				async () => {
					assert.equal(
						(
							await tx`select * from approval_event where revision_id=${second.id}`
						).length,
						0,
					);
					await assert.rejects(
						tx.savepoint(async (s) =>
							(await manuscripts(s, a)).draft(artifact, "stale", first),
						),
						{ code: "23505" },
					);
					const revoke = await store.recordDecision(
						first.id,
						"revoke",
						approval,
						"Correction",
					);
					await assert.rejects(
						tx.savepoint(async (s) =>
							(await manuscripts(s, a)).recordDecision(
								first.id,
								"approve",
								revoke,
								"stale",
							),
						),
						{ code: "23514" },
					);
					await assert.rejects(
						tx.savepoint(async (s) => {
							await s`update revision set manuscript_text='edit'`;
						}),
						{ code: "23514" },
					);
					await assert.rejects(
						tx.savepoint(async (s) => {
							await s`delete from approval_event`;
						}),
						{ code: "23514" },
					);
					assert.equal((await tx`select * from approval_event`).length, 2);
					assert.equal(
						(
							await tx`select manuscript_text from revision where id=${first.id}`
						)[0].manuscript_text,
						original,
					);
				},
			);
			await t.test(
				"same artifact ID in another project cannot link a foreign revision",
				async () => {
					await manuscripts(tx, b);
					assert.equal((await tx`select * from revision`).length, 0);
					await assert.rejects(
						tx.savepoint(async (s) =>
							(await manuscripts(s, b)).draft(artifact, "foreign", first),
						),
						{ code: "23503" },
					);
				},
			);
			throw rollback;
		}),
		(err) => err === rollback,
	);
});
