import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planner } from "@studio/infrastructure";
import { board, workspace, type Board } from "@studio/contracts";
import { fixture } from "../../packages/infrastructure/creative-fixture.ts";
import { seed } from "../../packages/infrastructure/planner-seed.ts";
import { locate } from "../../packages/infrastructure/imports.ts";
import { manuscripts } from "../../packages/infrastructure/manuscript.ts";
import { server } from "./server.ts";
import type { Grant } from "./planning.ts";

test("DIN-88 scoped planner", async (t) => {
	const f = await fixture(t);
	const root = await mkdtemp(join(tmpdir(), "board-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const grants = new Map<string, Grant>();
	const app = await server(async () => {}, grants);
	t.after(() => app.close());
	assert.ok((await app.inject("/openapi.json")).json().paths["/planner/read"]);
	for (const [index, s] of f.scopes.slice(0, 2).entries()) {
		const data = await f.run(s, (tx) => seed(tx, s, root, index));
		const { units: u, plans, continuity } = data;
		const key = uuid(),
			project = s.project;
		const grant: Grant = {
			...data,
			source: "local",
			active: () => true,
			setup: f.setup,
			confirm: async () => true,
		};
		grants.set(key, grant);
		const post = (path: string, payload: object, token: string = key) =>
			app.inject({
				method: "POST",
				url: `/planner/${path}`,
				headers: { authorization: `Bearer ${token}` },
				payload,
			});
		const q = { project, axis: "publication", limit: 5 };
		const read = async (args: object = {}) => {
			const r = await post("read", { ...q, ...args });
			assert.equal(r.statusCode, 200, r.body);
			return board.parse(r.json());
		};
		const ids = (b: Board) => b.items.map((i) => i.id);
		const first = await read();
		const unit = { project, unit: u[0], epoch: first.epoch };
		await t.test(
			`${data.name} · S05/07/08 approvals, exact spans and gaps`,
			async () => {
				assert.deepEqual(ids(first), u.slice(0, 5));
				assert.deepEqual(first.excluded.tentative, [u[11]]);
				assert.equal(first.items[0].plan, plans[0]);
				assert.notEqual(first.items[0].latest, plans[0]);
				assert.equal(first.items[1].manuscript, "absent");
				assert.equal(first.items[1].art, "planning");
				assert.deepEqual(
					ids(await read({ filters: { within: u[0], storyline: data.line } })),
					u.slice(0, 3),
				);
				assert.deepEqual(ids(await read({ filters: { unpublished: true } })), [
					u[0],
				]);
				assert.deepEqual(
					ids(await read({ filters: { search: first.items[1].title } })),
					[u[1]],
				);
				assert.equal(
					(await read({ filters: { search: first.gaps[0].title } })).gaps[0]
						.latest,
					plans[11],
				);
				const w = workspace.parse((await post("unit", unit)).json());
				assert.equal(w.time[0].id, data.moment);
				assert.equal(
					w.revisions.find((r) => r.id === data.revision && r.effective)
						?.spans[0].id,
					data.span,
				);
				assert.ok(
					w.revisions.some((r) => r.id === data.latest && !r.effective),
				);
				assert.ok(
					w.revisions.some(
						(r) => r.id === plans[0] && r.event_id === first.items[0].approval,
					),
				);
			},
		);
		const m = {
			...unit,
			axis: q.axis,
			list: first.list,
			version: first.version,
			command: uuid(),
			before: u[3],
		};
		await t.test(
			`${data.name} · deny foreign, injected, expired and read-only commands`,
			async () => {
				for (const [path, body] of [
					["read", q],
					["move", m],
					["unit", unit],
				] as const) {
					assert.equal(
						(
							await post(path, {
								...body,
								project: f.scopes[1 - index].project,
							})
						).statusCode,
						403,
					);
					assert.equal((await post(path, body, "missing")).statusCode, 403);
					assert.equal(
						(await post(path, { ...body, actor: s.actor })).statusCode,
						400,
					);
				}
				assert.equal(
					(await post("move", { ...m, unit: uuid() })).statusCode,
					403,
				);
				grants.set(key, { ...grant, confirm: undefined });
				assert.equal((await post("move", m)).statusCode, 403);
				let active = true;
				grants.set(key, {
					...grant,
					active: () => active,
					confirm: async () => {
						active = false;
						return true;
					},
				});
				assert.equal((await post("move", m)).statusCode, 403);
				assert.equal((await post("read", q)).statusCode, 403);
				grants.set(key, grant);
				assert.deepEqual(await read(), first);
			},
		);
		await t.test(
			`${data.name} · replay, conflict, independent axes and archive`,
			async () => {
				const before = await read({ axis: "chronology", limit: "all" });
				const results = await Promise.all([post("move", m), post("move", m)]);
				assert.deepEqual(
					results.map((r) => r.statusCode),
					[200, 200],
				);
				assert.deepEqual(results[0].json(), results[1].json());
				assert.equal(
					(await post("move", { ...m, before: null })).statusCode,
					409,
				);
				assert.equal(
					(await post("move", { ...m, command: uuid() })).statusCode,
					409,
				);
				assert.equal(
					(await post("read", { ...q, cursor: first.cursor })).statusCode,
					409,
				);
				assert.equal((await post("unit", unit)).statusCode, 409);
				const after = await read();
				assert.equal(after.version, "2");
				assert.deepEqual(ids(after), [u[1], u[2], u[0], u[3], u[4]]);
				assert.deepEqual(
					after.items.map((x) => x.rank),
					["2048", "3072", "3584", "4096", "5120"],
				);
				assert.deepEqual(
					(await read({ axis: "chronology", limit: "all" })).items,
					before.items,
				);
				assert.deepEqual((await read({ axis: "work" })).excluded.blocked, [
					u[8],
				]);
			},
		);
		await t.test(
			`${data.name} · evidence updates invalidate snapshots and revoked plans retain their event`,
			async () => {
				const old = await read();
				const span = await f.run(s, (tx) =>
					locate(tx, s, data.revision, 1, 0, "The"),
				);
				assert.equal(
					(await post("unit", { ...unit, epoch: old.epoch })).statusCode,
					409,
				);
				assert.equal(
					(await post("read", { ...q, cursor: old.cursor })).statusCode,
					409,
				);
				const current = await read();
				assert.ok(
					workspace
						.parse(
							(await post("unit", { ...unit, epoch: current.epoch })).json(),
						)
						.revisions.some((r) => r.spans.some((x) => x.id === span)),
				);
				const target = current.items.find((r) => r.id === u[3]);
				assert.ok(target?.approval && target.plan);
				const revoked = await f.run(s, async (tx) =>
					(await manuscripts(tx, s)).recordDecision(
						plans[3],
						"revoke",
						target.approval,
						"withdraw",
						"story_plan",
					),
				);
				const withdrawn = (await read()).gaps.find((r) => r.id === u[3]);
				assert.equal(withdrawn?.reason, "revoked");
				assert.equal(withdrawn?.plan, null);
				assert.equal(withdrawn?.plan_event, revoked);
				assert.equal(withdrawn?.decided_plan, plans[3]);
				assert.equal(withdrawn?.plan_decision, "revoke");
			},
		);
		await t.test(
			`${data.name} · prerequisites remain visible until deliberately resolved`,
			async () => {
				const work = () => read({ axis: "work", limit: "all" });
				const blockers = async () =>
					(await work()).gaps.find((x) => x.id === u[8])?.blocked_by;
				assert.deepEqual(await blockers(), [
					{ id: u[1], title: first.items[1].title, archived: false },
				]);
				await assert.rejects(
					f.run(s, async (tx) =>
						(await planner(tx, s, continuity)).archive(u[1]),
					),
					/prerequisite/,
				);
				// Simulate a legacy archived target from an older project.
				await f.run(s, async (tx) => {
					await tx`update story_unit set archived_at=now() where id=${u[1]}`;
				});
				assert.equal((await blockers())?.[0].archived, true);
				await f.run(s, async (tx) => {
					const p = await planner(tx, s, continuity);
					await p.reactivate(u[1]);
					await p.observe(u[1], {
						axis: "work",
						state: "completed",
						evidence: "reviewed",
					});
					await p.archive(u[1]);
				});
				assert.ok(ids(await work()).includes(u[8]));
				await assert.rejects(
					f.run(s, async (tx) =>
						(await planner(tx, s, continuity)).observe(u[1], {
							axis: "work",
							state: "open",
							evidence: "retry",
						}),
					),
					/Reactivate/,
				);
				await f.run(s, async (tx) =>
					(await planner(tx, s, continuity)).archive(u[0]),
				);
				assert.ok(!ids(await read({ limit: "all" })).includes(u[0]));
				assert.equal((await post("unit", unit)).statusCode, 403);
			},
		);
		await t.test(
			`${data.name} · archived slots survive moves and reactivation`,
			async () => {
				const lifecycle = (action: "archive" | "reactivate") =>
					f.run(s, async (tx) =>
						(await planner(tx, s, continuity))[action](u[5]),
					);
				await lifecycle("archive");
				const snapshot = await read();
				const move = {
					...m,
					unit: u[7],
					before: u[4],
					epoch: snapshot.epoch,
					version: snapshot.version,
					command: uuid(),
				};
				assert.equal((await post("move", move)).statusCode, 200);
				await lifecycle("reactivate");
				const restored = await read({ limit: "all" });
				assert.deepEqual(ids(restored).slice(0, 5), [
					u[2],
					u[7],
					u[5],
					u[4],
					u[6],
				]);
				assert.equal((await post("move", move)).statusCode, 200);
				assert.deepEqual(await read({ limit: "all" }), restored);
			},
		);
		await t.test(
			`${data.name} · only live dependents prevent archival`,
			async () => {
				const change = (action: "archive" | "reactivate", i: number) =>
					f.run(s, async (tx) =>
						(await planner(tx, s, continuity))[action](u[i]),
					);
				await f.run(s, async (tx) => {
					const p = await planner(tx, s, continuity);
					await p.link(u[7], u[6], "requires");
					await p.link(u[9], u[6], "requires");
				});
				await change("archive", 7);
				await assert.rejects(change("archive", 6), /prerequisite/);
				await change("archive", 9);
				await change("archive", 6);
				await assert.rejects(change("reactivate", 7), /prerequisite/);
				await change("reactivate", 6);
				await change("reactivate", 7);
				assert.ok(
					(
						await read({ axis: "work", limit: "all" })
					).excluded.blocked.includes(u[7]),
				);
			},
		);
		await t.test(
			`${data.name} · unrelated work leaves consent valid, list visibility changes invalidate it`,
			async () => {
				const snapshot = await read();
				const cmd = {
					...m,
					unit: u[6],
					before: u[2],
					version: snapshot.version,
					epoch: snapshot.epoch,
					command: uuid(),
				};
				await f.run(s, async (tx) =>
					(await planner(tx, s, continuity)).observe(u[5], {
						axis: "art",
						state: "planning",
						evidence: "parallel work",
					}),
				);
				assert.equal((await post("move", cmd)).statusCode, 200);
				const after = await read();
				assert.equal(after.items[0].id, u[6]);
				await f.run(s, async (tx) => {
					const p = await planner(tx, s, continuity);
					await p.archive(u[5]);
					await p.reactivate(u[5]);
				});
				assert.equal(
					(
						await post("move", {
							...cmd,
							unit: u[2],
							before: u[6],
							version: after.version,
							epoch: after.epoch,
							command: uuid(),
						})
					).statusCode,
					409,
				);
			},
		);
	}
});
