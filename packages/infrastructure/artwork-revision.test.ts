import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { artwork, type Laboratory } from "./artwork.ts";
import { tideglass } from "./tideglass.ts";
import { contexts, shotRequirements } from "./context.ts";
import { manuscripts } from "./manuscript.ts";
import { knowledge } from "./knowledge.ts";
import { seal } from "./blobs.ts";
import { artworkStore } from "./artwork-store.ts";
import { client } from "./index.ts";
after(async () => {
	await client.end();
});
async function setupRun(
	t: TestContext,
	lab: Laboratory = {},
	mode?: "damage" | "three" | "dependent",
) {
	const f = await tideglass(t, true);
	const { s, root, setup, revision, run, shot, independent } = f;
	const specs = [shot, independent];
	if (mode === "three") {
		const third = { ...independent, id: uuid() };
		specs.push(third);
		await run(s, async (tx) => {
			const k = await knowledge(tx, s, shot.continuity),
				repo = await manuscripts(tx, s),
				claim = uuid();
			await k.identify(claim, {
				subject: { unit: shot.unit },
				unit: shot.unit,
				predicate: `shot/${third.id}`,
				object: null,
			});
			const source = await repo.effective(f.file.artifact, "manuscript");
			const policy = await k.propose(
				claim,
				{
					...f.statement,
					evidence: revision,
					value: shotRequirements(third, source?.event_id),
				},
				null,
			);
			await repo.recordDecision(policy.id, "approve", null, "third", "claim");
		});
	}
	const steps = specs.map(() => ({
		context: uuid(),
		route: "compact",
		requires: [] as string[],
		omit: [],
	}));
	const [a, b] = steps.map((x) => x.context);
	if (mode === "dependent") steps[1].requires.push(a);
	async function prepare(context: string, spec = shot) {
		await run(s, async (tx) => {
			const ctx = await contexts(tx, s, root);
			assert.ok((await ctx.queue(context, spec)).manifest);
		});
	}
	for (const [i, x] of steps.entries()) await prepare(x.context, specs[i]);
	const file = join(root, s.tenant, s.project, f.reference.digest);
	if (mode === "damage") await writeFile(file, "bad");
	const calls: string[] = [];
	const api = await artwork(
		{ scope: s, root, setup },
		{
			...lab,
			async checkpoint(p, c) {
				if (p === "submit") calls.push(c);
				await lab.checkpoint?.(p, c);
			},
		},
	);
	t.after(() => api.close());
	const { run: key } = await api.start(uuid(), revision, steps);
	const read = () => api.inspect(key);
	const act = async (input: unknown) =>
		api.control(uuid(), key, (await read()).version, input);
	await api.next();
	const grant = async (contexts = [a], extra = {}) =>
		act({
			kind: "grant",
			grant: {
				plan: (await read()).state.plan,
				contexts,
				cap: 100,
				currency: "SIM",
				attempts: 4,
				corrections: 1,
				expires: Date.now() + 600000,
				...extra,
			},
		});
	async function drain() {
		for (let i = 0; i < 15; i++) if (!(await api.next())) return;
		assert.fail("loop");
	}
	const step = async (i = 0) => (await read()).state.steps[i];
	async function choice(i = 0, n = 0) {
		const x = await step(i),
			v = x.attempts[n];
		assert.ok(v.qa && v.candidate);
		return {
			context: x.context,
			candidate: v.candidate.id,
			digest: v.candidate.digest,
			...(v.qa.findings.length ? { waiver: seal(v.qa) } : {}),
		};
	}
	async function correct(n = 0) {
		const c = await choice(0, n);
		return act({
			kind: "correct",
			context: a,
			candidate: c.candidate,
			findings: c.waiver,
		});
	}
	const revoke = async (manuscript = false) =>
		run(s, async (tx) => {
			const repo = await manuscripts(tx, s),
				gate = manuscript ? "manuscript" : "claim",
				id = manuscript ? revision : f.ref.id;
			const pin = await repo.effective(
				manuscript ? f.file.artifact : f.portrait,
				gate,
			);
			const prior = await repo.recordDecision(
				id,
				"revoke",
				pin?.event_id,
				"withdraw",
				gate,
			);
			return () =>
				run(s, async (tx) =>
					(await manuscripts(tx, s)).recordDecision(
						id,
						"approve",
						prior,
						"restore",
						gate,
					),
				);
		});
	const retry = async (context = a, next = context) => {
		await act({ kind: "replan", replacements: [{ context, next }] });
		await drain();
	};
	return {
		...f,
		...api,
		read,
		act,
		grant,
		drain,
		step,
		choice,
		correct,
		calls,
		key,
		a,
		b,
		steps,
		revoke,
		retry,
		prepare,
		path: file,
	};
}
test("owner version survives three staggered workers renewing during an eight second pause decision", async (t) => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const f = await setupRun(
		t,
		{
			async checkpoint(p) {
				if (p === "accepted") await gate;
			},
		},
		"three",
	);
	await f.grant(f.steps.map((x) => x.context));
	const jobs: Promise<boolean>[] = [];
	try {
		for (let i = 0; i < 3; i++) {
			if (i) await wait(3000);
			jobs.push(f.next());
			const deadline = Date.now() + 15000;
			while (f.calls.length <= i && Date.now() < deadline) await wait(50);
			assert.equal(f.calls.length, i + 1);
		}
		const before = await f.read();
		await wait(8000);
		assert.ok(
			(await f.read()).history.some(
				(h) => h.kind === "renew" && h.version > before.version,
			),
		);
		await f.control(uuid(), f.key, before.version, { kind: "pause" });
	} finally {
		release();
		await Promise.all(jobs);
	}
	assert.equal((await f.read()).state.control, "paused");
	assert.equal(f.calls.length, 3);
});
test("owner version rejects real changes", async (t) => {
	const f = await setupRun(t),
		v = (await f.read()).version;
	await f.grant();
	await assert.rejects(
		f.control(uuid(), f.key, v, { kind: "pause" }),
		/Conflict/,
	);
});
test("enqueue restores scoped role", async (t) => {
	const f = await setupRun(t),
		store = await artworkStore({ scope: f.s, setup: f.setup, root: f.root });
	try {
		await store.transaction(true, async (tx) => {
			const role = async () =>
				(
					await tx`select current_user as role, row_security_active('project') as active`
				)[0];
			const before = await role();
			assert.ok(before.active);
			await store.send(tx, {
				version: 1,
				project: f.s.project,
				run: f.key,
				step: f.a,
				generation: 1,
				correlation: uuid(),
			});
			assert.deepEqual(await role(), before);
		});
	} finally {
		await store.boss.stop();
	}
});
test("corrupt outcome bytes cannot be read", async (t) => {
	const f = await setupRun(t);
	await f.grant();
	await f.drain();
	const c = await f.choice();
	await client.begin(async (tx) => {
		await tx`set local search_path to ${tx(f.name)}`;
		await tx`alter table artwork_history disable trigger sealed`;
		await tx`update artwork_history set evidence=jsonb_set(evidence,'{attempt,bytes}','"YWJj"') where kind='outcome'`;
		await tx`alter table artwork_history enable trigger sealed`;
	});
	await assert.rejects(f.candidateBytes(f.key, f.a, c.candidate), /Corrupt/);
});
for (const kind of ["pause", "cancel", "edit"])
	test(`pre-send ${kind} releases a definitely unsent hold`, async (t) => {
		const f = await setupRun(t, {
			async checkpoint(p) {
				if (p === "admission") {
					if (kind === "edit")
						await f.run(f.s, async (tx) => {
							await tx`update project set planner_epoch=planner_epoch+1`;
						});
					else await f.act({ kind });
				}
			},
		});
		await f.grant();
		await f.next();
		assert.equal(f.calls.length, 0);
		const r = await f.read();
		assert.equal(r.budget.held, 0);
		assert.equal(r.budget.spent, 0);
		assert.equal(r.state.steps[0].status, "waiting");
		assert.equal(r.history.at(-1)?.kind, "not sent");
	});
test("cancelled late receipt settles only its recorded cost", async (t) => {
	const f = await setupRun(t, {
		async checkpoint(p) {
			if (p === "accepted") await f.act({ kind: "cancel" });
		},
	});
	await f.grant();
	await f.drain();
	const r = await f.read(),
		a = r.state.steps[0].attempts[0];
	assert.equal(r.history.at(-1)?.evidence.actual, 7);
	assert.ok(r.history.at(-1)?.evidence.receipt);
	const close = {
		kind: "reconcile",
		context: f.a,
		attempt: a.id,
		decision: "chargeRecorded",
		reason: "verified",
	};
	await assert.rejects(f.act({ ...close, actual: 0 }));
	await f.act(close);
	await assert.rejects(f.act(close));
	assert.deepEqual((await f.read()).budget, {
		held: 0,
		spent: 7,
		frozen: false,
	});
	assert.equal((await f.step()).status, "blocked");
	assert.equal(f.calls.length, 1);
});
test("overrun acknowledgment and expired grant paid review", async (t) => {
	const f = await setupRun(t, {
		fault: () => "overrun",
		async checkpoint(p) {
			if (p === "accepted") await wait(1600);
		},
	});
	await f.grant([f.a], { expires: Date.now() + 1300 });
	await f.drain();
	const a = (await f.step()).attempts[0];
	assert.equal(a.status, "quarantined");
	assert.ok((await f.read()).budget.frozen);
	await f.act({ kind: "recheck", context: f.a, attempt: a.id });
	await f.drain();
	assert.equal((await f.step()).status, "review");
	assert.equal(f.calls.length, 1);
	await assert.rejects(f.grant());
	await assert.rejects(f.grant([f.a], { acknowledge: [uuid()] }));
	await f.grant([f.a], { acknowledge: [a.id], cap: 12 });
	assert.deepEqual((await f.read()).budget, {
		held: 0,
		spent: 12,
		frozen: false,
	});
});
for (const stale of [false, true])
	test(
		stale
			? "recheck requires current evidence"
			: "recheck requires active owner control",
		async (t) => {
			const f = await setupRun(t, {
				async checkpoint(p) {
					if (p === "accepted") await f.act({ kind: "pause" });
				},
			});
			await f.grant();
			await f.drain();
			const a = (await f.step()).attempts[0];
			assert.equal(a.status, "quarantined");
			if (stale) {
				await f.act({ kind: "resume" });
				await f.revoke();
			}
			await assert.rejects(
				f.act({ kind: "recheck", context: f.a, attempt: a.id }),
				stale ? /Stale selection/ : /Conflict/,
			);
		},
	);
test("correction needs allowance", async (t) => {
	const f = await setupRun(t, { fault: () => "defect" });
	await f.grant([f.a], { corrections: 0 });
	await f.drain();
	await assert.rejects(f.correct(), /Conflict/);
});
