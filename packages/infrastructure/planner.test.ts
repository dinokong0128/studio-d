import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture } from "./creative-fixture.ts";
import { manuscripts } from "./manuscript.ts";
import { type Axis, planner, PlannerConflict } from "./planner.ts";

const id = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const orders: Record<Axis, number[]> = {
	chronology: [4, 2, 6, 1, 3, 7, 8, 11, 10, 5, 9],
	publication: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
	work: [7, 5, 2, 3, 4, 1, 10, 9, 8, 6, 11, 12],
};
const golden: Record<Axis, number[]> = {
	chronology: [4, 2, 6, 1, 3, 7, 8, 11, 10, 5],
	publication: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
	work: [7, 5, 2, 3, 4, 1, 10, 9, 8, 6],
};
const lists = { chronology: id(100), publication: id(101), work: id(102) };
const axes = Object.keys(lists) as Axis[];
const ids = (result: { items: { id: string }[] }) =>
	result.items.map((x) => x.id);

test("DIN-87 synthetic boards and graph transactions", async (t) => {
	const { scopes, run } = await fixture(t);
	const c = id(500);
	for (const [index, scope] of scopes.entries()) {
		await t.test(
			`universe ${index + 1} · exact next 5/10 and pagination on three axes`,
			async () => {
				await run(scope, async (tx) => {
					const p = await planner(tx, scope, c);
					const repo = await manuscripts(tx, scope);
					const name = ["Silt", "Wind", "Amber", "Ice"][index];
					await p.namespace(randomUUID(), name, true);
					const kind = index % 2 ? "dispatch" : "movement";
					await p.kind(kind, kind);
					for (let n = 1; n <= 12; n++) {
						const plan = id(200 + n);
						await repo.create(plan, "story_plan");
						const r = await repo.propose(
							plan,
							"story_plan",
							{
								title: `${name} ${n}`,
								synopsis: "",
								intent: "explore",
								completion: "review",
							},
							null,
						);
						if (n !== 12)
							await repo.recordDecision(
								r.id,
								"approve",
								null,
								"review",
								"story_plan",
							);
						await repo.create(id(300 + n));
						await p.unit(id(n), kind, plan, id(300 + n), n > 3 ? id(1) : null);
					}
					await p.storyline(
						id(401),
						"Path",
						"main",
						orders.publication.map(id),
					);
					await p.storyline(id(402), "Rain", "subplot", [id(1), id(2)], id(1));
					await p.storyline(id(403), "Dust", "subplot", [id(1), id(3)], id(2));
					for (const axis of axes) {
						await p.list(lists[axis], "primary", axis);
						await p.reorder(
							lists[axis],
							await p.next(lists[axis], axis, 1),
							orders[axis].map(id),
						);
					}
					for (const axis of axes) {
						const five = await p.next(lists[axis], axis, 5);
						assert.deepEqual(ids(five), golden[axis].slice(0, 5).map(id));
						assert.deepEqual(
							ids(await p.next(lists[axis], axis, 10)),
							golden[axis].map(id),
						);
						assert.deepEqual(
							ids(await p.next(lists[axis], axis, 5, {}, five.cursor)),
							golden[axis].slice(5).map(id),
						);
						assert.deepEqual(five.excluded.tentative, [id(12)]);
					}
					assert.deepEqual(
						ids(
							await p.next(lists.work, "work", 10, {
								storyline: id(402),
								search: name,
							}),
						),
						[id(2), id(1)],
					);
				});
			},
		);
	}
	const a = scopes[0];
	type Board = Awaited<ReturnType<typeof planner>>;
	const act = <T>(fn: (p: Board) => Promise<T>) =>
		run(a, async (tx) => fn(await planner(tx, a, c)));
	const next = (axis: Axis) => act((p) => p.next(lists[axis], axis, 5));
	await t.test(
		"uncommitted observations cannot leak into a board snapshot",
		async () => {
			const before = await next("work");
			await act(async (p) => {
				await p.observe(id(7), {
					axis: "art",
					state: "planning",
					evidence: "sketch",
				});
				assert.deepEqual(await next("work"), before);
			});
			const after = await next("work");
			assert.notEqual(after.epoch, before.epoch);
			assert.equal(after.items[0].art, "planning");
		},
	);
	await t.test(
		"project foreign keys reject existing foreign plans and links",
		async () => {
			const foreign = randomUUID();
			await run(scopes[1], async (tx) => {
				const repo = await manuscripts(tx, scopes[1]);
				await repo.create(foreign, "story_plan");
				await (await planner(tx, scopes[1], c)).unit(
					foreign,
					"dispatch",
					foreign,
					null,
					null,
				);
			});
			await assert.rejects(
				act((p) => p.unit(foreign, "movement", foreign, null, null)),
				{ code: "23503" },
			);
			await assert.rejects(
				act((p) => p.link(id(1), foreign, "related")),
				{ code: "23503" },
			);
		},
	);
	await t.test(
		"all remaining uses the cursor boundary and retains exclusions",
		async () => {
			const page = await next("publication");
			assert.ok(page.cursor);
			const rest = await act((p) =>
				p.next(lists.publication, "publication", "all", {}, page.cursor),
			);
			assert.deepEqual(
				ids(rest),
				orders.publication.slice(page.items.length, -1).map(id),
			);
			assert.equal(rest.cursor, undefined);
			assert.deepEqual(rest.excluded, page.excluded);
			assert.deepEqual(rest.gaps, page.gaps);
			await assert.rejects(
				act((p) => p.next(lists.publication, "publication", 101)),
				/100/,
			);
		},
	);
	await t.test(
		"single moves preserve numeric order across gap exhaustion",
		async () => {
			await act(async (p) => {
				const order = orders.publication.map(id);
				for (let i = 0; i < 13; i++) {
					const token = await p.next(lists.publication, "publication", 5);
					const moved = order.pop();
					assert.ok(moved);
					order.unshift(moved);
					await p.reorder(lists.publication, token, order);
					const all = await p.next(lists.publication, "publication", "all");
					assert.deepEqual(
						ids(all),
						order.filter((x) => x !== id(12)),
					);
				}
				await p.reorder(
					lists.publication,
					await p.next(lists.publication, "publication", 1),
					orders.publication.map(id),
				);
			});
		},
	);
	await t.test(
		"stale reorder and cursor, axis independence and unplaced gaps",
		async () => {
			const old = await next("work");
			const before = await next("chronology");
			const results = await Promise.allSettled(
				[
					[3, 1],
					[2, 3],
				].map((order) => act((p) => p.reorder(lists.work, old, order.map(id)))),
			);
			assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
			assert.ok(
				results.find((r) => r.status === "rejected")?.reason instanceof
					PlannerConflict,
			);
			const current = await next("work");
			assert.equal(current.items.length, 2);
			assert.equal(current.excluded.unplaced.length, 9);
			assert.deepEqual((await next("chronology")).items, before.items);
			assert.deepEqual(
				ids(await next("publication")),
				golden.publication.slice(0, 5).map(id),
			);
			await assert.rejects(
				act((p) => p.next(lists.work, "work", 5, {}, old.cursor)),
				PlannerConflict,
			);
			await assert.rejects(
				act((p) => p.reorder(lists.work, { ...current, version: "0" }, [])),
				PlannerConflict,
			);
			await act((p) => p.reorder(lists.work, current, orders.work.map(id)));
		},
	);
	await t.test(
		"opposing concurrent parent and required links cannot form cycles",
		async () => {
			for (const op of ["parent", "requires"]) {
				const race = await Promise.allSettled(
					[
						[2, 3],
						[3, 2],
					].map(([x, y]) =>
						act((p) =>
							op === "parent"
								? p.reparent(id(x), id(y))
								: p.link(id(x), id(y), "requires"),
						),
					),
				);
				assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
				assert.equal(
					race.find((r) => r.status === "rejected")?.reason.code,
					"23514",
				);
			}
			await act((p) => p.link(id(7), id(5), "optional"));
			const result = await next("work");
			assert.equal(result.items[0].id, id(7));
			assert.equal(result.excluded.blocked.length, 1);
		},
	);
	await t.test(
		"evidence is independent, rollback and archive preserve identity",
		async () => {
			const before = await next("work");
			await assert.rejects(
				act(async (p) => {
					await p.archive(id(7));
					throw new Error("rollback");
				}),
				/rollback/,
			);
			assert.deepEqual(await next("work"), before);
			await act((p) =>
				p.observe(id(7), {
					axis: "publication",
					state: "published",
					evidence: "manual test",
				}),
			);
			const unit = (await next("work")).items[0];
			assert.equal(unit.publication, "published");
			assert.equal(unit.art, "planning");
			assert.equal(unit.manuscript, "absent");
			await assert.rejects(
				act((p) => p.reorder(lists.work, before, [])),
				PlannerConflict,
			);
			await act((p) => p.archive(id(7)));
			assert.ok(!ids(await next("work")).includes(id(7)));
			await assert.rejects(
				act((p) => p.link(id(1), randomUUID(), "related")),
				{ code: "23503" },
			);
		},
	);
});
