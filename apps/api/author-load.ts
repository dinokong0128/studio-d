import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	authorize,
	client,
	planner,
	PlannerConflict,
} from "@studio/infrastructure";
import { createProject } from "../../packages/infrastructure/local-project.ts";
import { planning, type Grant } from "./planning.ts";

const elapsed = async (work: () => Promise<unknown>) => {
	const start = performance.now();
	await work();
	return performance.now() - start;
};
const median = (xs: number[]) => xs.sort((a, b) => a - b)[xs.length >> 1];

// Runs alone after the parallel suite, because it measures time.
test("Authoring stays available beside background work at 1,000 chapters", async (t) => {
	const temp = await mkdtemp(join(tmpdir(), "studio-load-"));
	const root = join(temp, "project");
	const store = await createProject(root, { name: "Scale" });
	t.after(async () => {
		try {
			assert.match(store.schema, /^domain_[a-f0-9]{32}$/);
			await client`drop schema ${client(store.schema)} cascade`;
			await client`drop role ${client(store.schema)}`;
		} finally {
			await client.end();
			await rm(temp, { recursive: true, force: true });
		}
	});
	const { tenant, project, actor } = store.scope;
	const c = store.continuity;
	// Approved chapters with ten approved facts each. Triggers are off for bulk load only.
	await client.begin(async (tx) => {
		await tx`set local search_path to ${tx(store.schema)}`;
		await tx`set local session_replication_role=replica`;
		await tx`create temp table g on commit drop as select n,gen_random_uuid() unit,gen_random_uuid() plan from generate_series(1,1000) n`;
		await tx`create temp table k on commit drop as select 'claim' kind,gen_random_uuid() art,gen_random_uuid() rev,unit,'fact/'||x predicate,
 jsonb_build_object('continuity',${c}::text,'subject',unit,'predicate','fact/'||x,'object',null,'unit',null,'value','v','authority','owner','evidence',null,'status','asserted','start',jsonb_build_object('kind','unbounded'),'end',jsonb_build_object('kind','unbounded')) body
 from g cross join generate_series(1,10) x
 union all select 'story_plan',plan,gen_random_uuid(),unit,null,jsonb_build_object('title','Chapter '||n,'synopsis','','intent','i','completion','c') from g`;
		await tx`insert into artifact(tenant_id,project_id,id,kind,created_by) select ${tenant},${project},art,kind,${actor} from k`;
		await tx`insert into revision(tenant_id,project_id,id,artifact_id,revision_no,kind,body,content_hash,created_by)
 select ${tenant},${project},rev,art,1,kind,body,sha256(convert_to(body::text,'UTF8')),${actor} from k`;
		await tx`insert into approval_event(tenant_id,project_id,id,revision_id,gate,decision,actor_id,reason)
 select ${tenant},${project},gen_random_uuid(),rev,kind,'approve',${actor},'r' from k`;
		await tx`insert into knowledge_claim(tenant_id,project_id,continuity_id,artifact_id,subject_unit,predicate)
 select ${tenant},${project},${c},art,unit,predicate from k where kind='claim'`;
		await tx`insert into story_unit(tenant_id,project_id,continuity_id,id,kind,plan_id) select ${tenant},${project},${c},unit,'chapter',plan from g`;
		await tx`insert into order_entry(tenant_id,project_id,continuity_id,list_id,unit_id,rank)
 select ${tenant},${project},${c},l.id,unit,n*1024 from g cross join order_list l`;
		for (const table of [
			"artifact",
			"revision",
			"approval_event",
			"knowledge_claim",
			"story_unit",
			"order_entry",
		])
			await tx`analyze ${tx(table)}`;
	});
	const grant: Grant = {
		scope: store.scope,
		continuity: c,
		board: "main",
		source: "local",
		setup: store.setup,
		authorRoot: root,
		active: () => true,
	};
	const p = planning(grant, project);
	const q = { project, axis: "publication" as const, limit: 5 };
	const unit = uuid();
	const create = {
		kind: "create" as const,
		unit,
		title: "Tide",
		synopsis: "",
		text: Array.from({ length: 10 }, (_, i) => `Paragraph ${i}`).join("\n"),
		day: 1,
	};
	await p.edit({ project, change: create });
	const draft = async () => {
		const { draft: d } = await p.sheet(unit);
		assert.ok(d);
		return d;
	};
	const d = await draft();
	await p.edit({
		project,
		change: {
			kind: "approve",
			unit,
			base: d.base,
			plan: d.plan,
			manuscript: d.manuscript,
		},
	});
	const { base } = await draft();
	for (let paragraph = 0; paragraph < 10; paragraph++)
		await p.edit({
			project,
			change: {
				kind: "shot",
				unit,
				base,
				attempt: uuid(),
				manuscript: d.manuscript,
				paragraph,
				intent: "Study",
				style: "Ink",
			},
		});
	const other = (await p.read(q)).items[2].id;
	const work = () =>
		client.begin(async (tx) => {
			await store.setup(tx);
			await authorize(tx, store.scope);
			await (await planner(tx, store.scope, c)).observe(other, {
				axis: "art",
				state: "planning",
				evidence: "Worker",
			});
		});

	await t.test("ten shots open quickly without blocking a writer", async () => {
		assert.equal((await p.sheet(unit)).attempts.length, 10);
		const opens: number[] = [],
			waits: number[] = [];
		for (let i = 0; i < 5; i++) {
			const open = elapsed(() => p.sheet(unit));
			await sleep(20);
			waits.push(await elapsed(work));
			opens.push(await open);
		}
		t.diagnostic(
			`open ${opens.map(Math.round)} ms, write ${waits.map(Math.round)} ms`,
		);
		assert.ok(median(opens) < 500, `open ${opens}`);
		assert.ok(median(waits) < 100, `write ${waits}`);
		// Reading needs no project lock, so it finishes while a writer holds one.
		await client.begin(async (tx) => {
			await tx`select id from ${tx(store.schema)}.project for update`;
			assert.equal((await p.sheet(unit)).attempts.length, 10);
		});
	});

	await t.test("unrelated writes never refuse the author", async () => {
		let writing = true,
			writes = 0;
		const writer = (async () => {
			while (writing) {
				await Promise.all([work(), sleep(100)]);
				writes++;
			}
		})();
		try {
			let page = await p.read(q);
			for (let i = 0; i < 5; i++) {
				const opened = await draft();
				await p.inspect(other);
				await sleep(150);
				await p.edit({
					project,
					change: {
						kind: "edit",
						unit,
						base: opened.base,
						title: "Tide",
						synopsis: "",
						text: `Version ${i}`,
					},
				});
				const last = page.items.at(-1);
				await sleep(150);
				page = await p.read({ ...q, cursor: page.cursor });
				assert.ok(BigInt(page.items[0].rank ?? 0) > BigInt(last?.rank ?? 0));
			}
		} finally {
			writing = false;
			await writer;
		}
		assert.ok(writes >= 10, `${writes} writes`);
	});

	await t.test("a real conflict or repeated command is refused", async () => {
		const opened = await draft();
		const save = (text: string) =>
			p.edit({
				project,
				change: {
					kind: "edit",
					unit,
					base: opened.base,
					title: "Tide",
					synopsis: "",
					text,
				},
			});
		const results = await Promise.allSettled([save("Mine"), save("Theirs")]);
		const refused = results.filter((r) => r.status === "rejected");
		assert.equal(refused.length, 1);
		assert.ok(refused[0].reason instanceof PlannerConflict);
		const kept = await draft();
		assert.equal(kept.text, results[0] === refused[0] ? "Theirs" : "Mine");
		await assert.rejects(p.edit({ project, change: create }), PlannerConflict);
		const line = {
			kind: "line" as const,
			unit,
			base: kept.base,
			line: uuid(),
			name: "Coast",
		};
		await p.edit({ project, change: line });
		await assert.rejects(p.edit({ project, change: line }), PlannerConflict);
		assert.equal((await p.sheet(unit)).lines.length, 1);
	});
});
