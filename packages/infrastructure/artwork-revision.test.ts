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
	mode?: "capacity" | "damage" | "three" | "dependent",
) {
	// Close the queue even if a later schema cleanup hook fails.
	let close: (() => Promise<void>) | undefined;
	t.after(async () => {
		await close?.();
	});
	const f = await tideglass(t, true);
	const { s, root, setup, revision, run, shot, independent } = f;
	const specs = [shot, independent];
	if (mode === "three" || mode === "capacity") {
		const third = { ...independent, id: uuid() };
		if (mode === "capacity") {
			Object.assign(third, {
				...shot,
				id: third.id,
				needs: [...shot.needs],
				budget: 20000,
			});
			specs[0] = third;
		} else specs.push(third);
		await run(s, async (tx) => {
			const k = await knowledge(tx, s, shot.continuity),
				repo = await manuscripts(tx, s),
				claim = uuid();
			if (mode === "capacity")
				for (let i = 1; i < 5; i++) {
					const id = uuid(),
						predicate = "prop" + i;
					await k.identify(id, {
						subject: { entity: f.entity },
						predicate,
						object: null,
						unit: null,
					});
					const prop = await k.propose(
						id,
						{ ...f.statement, value: f.reference },
						null,
					);
					await repo.recordDecision(prop.id, "approve", null, "prop", "claim");
					third.needs.push({
						entity: f.entity,
						predicate,
						kind: "reference",
						required: true,
					});
				}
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
	close = api.close;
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
		assert.equal(
			r.state.steps[0].status,
			kind === "edit" ? "ready" : "waiting",
		);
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
	await assert.rejects(f.act({ ...close, decision: "chargeMaximum" }));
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
test("only one correction and exact original reselection", async (t) => {
	const f = await setupRun(t, { fault: () => "defect" });
	await f.grant();
	await f.drain();
	await f.correct();
	await f.drain();
	await assert.rejects(f.correct(1), /Conflict/);
	const select = (c: unknown) => f.act({ kind: "select", choices: [c] });
	await select(await f.choice(0, 1));
	const old = await f.choice();
	await assert.rejects(select({ ...old, waiver: seal([]) }));
	await select(old);
	await f.act({ kind: "select", choices: [{ context: f.b, exclude: true }] });
	await f.act({ kind: "archive" });
	assert.equal(f.calls.length, 2);
	assert.deepEqual((await f.step()).selected, old);
});
test("selected revoked reference can be excluded without losing independent work", async (t) => {
	const f = await setupRun(t);
	await f.grant([f.a, f.b]);
	await f.drain();
	await f.act({
		kind: "select",
		choices: [await f.choice(), await f.choice(1)],
	});
	await f.revoke();
	await assert.rejects(f.act({ kind: "archive" }), /Stale selection/);
	await f.act({ kind: "select", choices: [{ context: f.a, exclude: true }] });
	await f.act({ kind: "archive" });
	assert.equal((await f.read()).state.control, "completed");
	assert.equal(f.calls.length, 2);
	await assert.rejects(f.act({ kind: "reopen" }));
});
test("changing prerequisite invalidates dependent selection and prevents reuse", async (t) => {
	const f = await setupRun(
		t,
		{ fault: (_, n) => (n === 1 ? "defect" : undefined) },
		"dependent",
	);
	await f.grant([f.a, f.b]);
	await f.drain();
	await f.correct();
	await f.drain();
	const select = (...choices: unknown[]) => f.act({ kind: "select", choices });
	await select(await f.choice(0, 1));
	await f.drain();
	const parent = await f.choice(1);
	await select(parent);
	await select(await f.choice());
	await assert.rejects(f.act({ kind: "archive" }));
	await assert.rejects(select(parent));
	await f.retry(f.b);
	await f.grant([f.a, f.b]);
	await f.drain();
	assert.equal(f.calls.length, 4);
});
test("replan repaired missing proposal preserves independent result", async (t) => {
	const f = await setupRun(t, {}, "damage");
	assert.equal((await f.step()).status, "blocked");
	await f.grant([f.b]);
	await f.drain();
	const done = await f.step(1);
	await writeFile(f.path, f.image);
	await assert.rejects(f.grant([f.a, f.b]), /Incomplete scope/);
	await f.retry();
	assert.deepEqual(await f.step(1), done);
	await f.grant([f.a, f.b]);
	await f.drain();
	assert.deepEqual(f.calls, [f.b, f.a]);
});
test("newly prepared reference replaces stale context under fresh plan", async (t) => {
	const f = await setupRun(t);
	await (await f.revoke())();
	await f.grant();
	await f.drain();
	assert.equal(f.calls.length, 0);
	const next = uuid();
	await f.prepare(next);
	await f.retry(f.a, next);
	assert.equal(f.calls.length, 0);
	await f.grant([next]);
	await f.drain();
	assert.deepEqual(f.calls, [next]);
});
for (const fault of ["refusal", "lost"] as const)
	test(`plain grant never revives ${fault}, explicit retry preserves totals`, async (t) => {
		let first = true;
		const f = await setupRun(t, { fault: () => (first ? fault : undefined) });
		await f.grant();
		await f.drain();
		first = false;
		const old = await f.read(),
			a = old.state.steps[0].attempts[0];
		if (fault === "lost") {
			await assert.rejects(f.retry());
			await assert.rejects(
				f.act({
					kind: "reconcile",
					attempt: a.id,
					context: f.a,
					decision: "chargeRecorded",
					reason: "no receipt",
				}),
			);
			await f.act({
				kind: "reconcile",
				attempt: a.id,
				context: f.a,
				decision: "chargeMaximum",
				reason: "unknown",
			});
		}
		await f.grant();
		await f.drain();
		assert.equal(f.calls.length, 1);
		await f.retry();
		const r = await f.read();
		assert.ok(r.state.plan);
		assert.notEqual(r.state.plan, old.state.plan);
		assert.equal(r.state.grant, undefined);
		await assert.rejects(f.grant([f.a], { plan: old.state.plan }));
		await f.grant([f.a], { attempts: 1 });
		await f.drain();
		assert.equal(f.calls.length, 1);
		if (fault === "lost") {
			await f.grant([f.a], { cap: 19 });
			await f.drain();
			assert.equal(f.calls.length, 1);
		}
		await f.grant();
		await f.drain();
		assert.equal(f.calls.length, 2);
		assert.equal((await f.read()).budget.spent, fault === "lost" ? 17 : 7);
	});
test("cancel restart is inert until explicit reopen and grant", async (t) => {
	const f = await setupRun(t);
	await f.grant();
	const old = await f.read();
	await f.act({ kind: "cancel" });
	assert.equal((await f.start(uuid(), f.revision, f.steps)).run, f.key);
	await assert.rejects(f.act({ kind: "resume" }));
	await f.act({ kind: "reopen" });
	await f.drain();
	const r = await f.read();
	assert.equal(r.state.control, "active");
	assert.ok(r.state.plan);
	assert.notEqual(r.state.plan, old.state.plan);
	assert.equal(r.state.grant, undefined);
	assert.equal(f.calls.length, 0);
	await f.grant();
	await f.drain();
	assert.equal(f.calls.length, 1);
});
test("reopen requires current approval and binds its new event", async (t) => {
	const f = await setupRun(t);
	const restore = await f.revoke(true);
	await assert.rejects(f.act({ kind: "reopen" }));
	const event = await restore();
	assert.equal((await f.start(uuid(), f.revision, f.steps)).run, f.key);
	await f.act({ kind: "reopen" });
	await f.drain();
	const r = await f.read();
	assert.equal(r.state.source?.event, event);
	assert.ok(r.state.plan);
	assert.equal(r.state.grant, undefined);
	assert.equal(f.calls.length, 0);
	// Reapproval does not silently rebind the old shot policy.
	await assert.rejects(f.grant(), /Incomplete/);
	await f.run(f.s, async (tx) => {
		const repo = await manuscripts(tx, f.s),
			k = await knowledge(tx, f.s, f.shot.continuity);
		const pin = f.decisions[0];
		const [claim] =
			await tx`select artifact_id from revision where id=${pin.revision}`;
		const proposal = await k.propose(
			claim.artifact_id,
			{
				...f.statement,
				evidence: f.revision,
				value: shotRequirements(f.shot, event),
			},
			{ id: pin.revision, number: 1 },
		);
		await repo.recordDecision(proposal.id, "approve", null, "rebind", "claim");
	});
	const next = uuid();
	await f.prepare(next);
	await f.retry(f.a, next);
	await f.grant([next]);
	await f.drain();
	assert.deepEqual(f.calls, [next]);
});
test("late result after supersession cannot populate replacement", async (t) => {
	const f = await setupRun(t, {
		async checkpoint(p) {
			if (p !== "accepted") return;
			await f.act({ kind: "cancel" });
			const a = (await f.step()).attempts[0];
			await f.act({
				kind: "reconcile",
				context: f.a,
				attempt: a.id,
				decision: "chargeMaximum",
				reason: "no receipt",
			});
			await f.act({ kind: "reopen" });
		},
	});
	await f.grant();
	await f.drain();
	const r = await f.read();
	assert.equal(r.budget.spent, 10);
	assert.equal(r.state.steps[0].attempts.length, 0);
	assert.ok(
		r.history.some((h) => h.kind === "late" && h.evidence.actual === 7),
	);
	assert.equal(f.calls.length, 1);
});
test("quick pause and resume before send cannot transfer admission", async (t) => {
	const f = await setupRun(t, {
		async checkpoint(p) {
			if (p === "admission") {
				await f.act({ kind: "pause" });
				await f.act({ kind: "resume" });
			}
		},
	});
	await f.grant();
	await f.next();
	assert.equal(f.calls.length, 0);
	assert.equal((await f.read()).budget.held, 0);
});
test("simultaneous prerequisite and parent changes cannot bypass invalidation", async (t) => {
	const f = await setupRun(t, { fault: () => "defect" }, "dependent");
	await f.grant([f.a, f.b]);
	await f.drain();
	await f.correct();
	await f.drain();
	const select = (...choices: unknown[]) => f.act({ kind: "select", choices });
	await select(await f.choice());
	await f.drain();
	const c = await f.choice(1);
	await f.act({
		kind: "correct",
		context: f.b,
		candidate: c.candidate,
		findings: c.waiver,
	});
	await f.drain();
	await select(c);
	await assert.rejects(select(await f.choice(0, 1), await f.choice(1, 1)));
});
test("new plan preserves an unrelated unresolved hold", async (t) => {
	let lost = "";
	const f = await setupRun(t, {
		fault: (c) => (c === lost ? "lost" : "refusal"),
	});
	lost = f.a;
	await f.grant([f.a, f.b]);
	await f.drain();
	await f.retry(f.b);
	await assert.rejects(f.grant([f.b], { cap: 9 }));
	await f.grant([f.b], { cap: 19 });
	await f.drain();
	assert.equal(f.calls.length, 2);
	assert.equal((await f.read()).budget.held, 10);
});
for (const cost of [7, 12])
	test(`retired late charge replaces maximum once at ${cost}`, async (t) => {
		let once = true;
		const f = await setupRun(t, {
			fault: () => (cost === 12 ? "overrun" : undefined),
			async checkpoint(p) {
				if (p !== "accepted" || !once) return;
				once = false;
				await f.act({ kind: "cancel" });
				await f.act({
					kind: "reconcile",
					context: f.a,
					attempt: (await f.step()).attempts[0].id,
					decision: "chargeMaximum",
					reason: "pending",
				});
				await f.act({ kind: "reopen" });
			},
		});
		await f.grant();
		await f.drain();
		const r = await f.read(),
			id = r.history.find((h) => h.kind === "late")?.cause;
		assert.equal(r.budget.spent, Math.max(10, cost));
		assert.equal(r.budget.frozen, cost === 12);
		const command = {
			kind: "reconcile",
			context: f.a,
			attempt: id,
			decision: "chargeRecorded",
			reason: "receipt",
		};
		await assert.rejects(f.act({ ...command, context: f.b }));
		await assert.rejects(f.act({ ...command, actual: 0 }));
		if (cost === 12)
			await assert.rejects(f.grant([f.b], { acknowledge: [id] }));
		await f.act(command);
		await assert.rejects(f.act(command));
		assert.deepEqual((await f.read()).budget, {
			held: 0,
			spent: cost,
			frozen: cost === 12,
		});
		assert.equal((await f.step()).attempts.length, 0);
		if (cost === 12) await assert.rejects(f.grant([f.b]));
		await f.grant([f.b], { acknowledge: cost === 12 ? [id] : [] });
		await f.drain();
		assert.equal((await f.step(1)).status, "review");
		assert.deepEqual(f.calls, [f.a, f.b]);
	});
test("old worker cannot release a replacement hold and its unsent proof is explicit", async (t) => {
	let once = true,
		release!: () => void,
		accepted!: () => void,
		other!: Promise<boolean>;
	const held = new Promise<void>((resolve) => {
			release = resolve;
		}),
		ready = new Promise<void>((resolve) => {
			accepted = resolve;
		});
	const f = await setupRun(t, {
		async checkpoint(p) {
			if (p === "accepted") {
				accepted();
				await held;
			}
			if (p !== "admission" || !once) return;
			once = false;
			await f.act({ kind: "cancel" });
			await f.act({
				kind: "reconcile",
				context: f.a,
				attempt: (await f.step()).attempts[0].id,
				decision: "chargeMaximum",
				reason: "pending",
			});
			await f.act({ kind: "reopen" });
			await f.grant();
			other = f.next();
			await Promise.race([ready, other]);
		},
	});
	await f.grant();
	try {
		await f.next();
		const r = await f.read();
		assert.equal(r.state.steps[0].status, "admitted");
		assert.deepEqual(r.budget, { held: 10, spent: 10, frozen: false });
		const proof = r.history.at(-1);
		assert.equal(proof?.kind, "late");
		assert.equal(proof?.evidence.unsent, true);
		const cmd = {
			kind: "reconcile",
			context: f.a,
			attempt: proof?.cause,
			decision: "releaseUnsent",
			reason: "worker proof",
		};
		await assert.rejects(
			f.act({ ...cmd, attempt: r.state.steps[0].attempts[0].id }),
		);
		await f.act(cmd);
		await assert.rejects(f.act(cmd));
		assert.deepEqual((await f.read()).budget, {
			held: 10,
			spent: 0,
			frozen: false,
		});
	} finally {
		release();
		await other;
	}
	await f.drain();
	assert.equal((await f.step()).status, "review");
	assert.equal(f.calls.length, 1);
});
for (const change of ["edit", "pause", "stale"] as const)
	test(`unsent recovery revalidates ${change} without another grant`, async (t) => {
		let first = true;
		const f = await setupRun(t, {
			async checkpoint(p) {
				if (p !== "admission" || !first) return;
				first = false;
				if (change === "pause") {
					await f.act({ kind: "pause" });
					await f.act({ kind: "resume" });
				} else if (change === "stale") await f.revoke();
				else
					await f.run(f.s, async (tx) => {
						await tx`update project set planner_epoch=planner_epoch+1`;
					});
			},
		});
		await f.grant([f.a], { attempts: 1 });
		await f.drain();
		if (change === "stale") {
			const x = await f.step();
			assert.equal(x.status, "blocked");
			assert.ok(x.reason);
			assert.equal(f.calls.length, 0);
			return;
		}
		assert.equal((await f.step()).status, "review");
		assert.equal(f.calls.length, 1);
		await f.act({
			kind: "select",
			choices: [await f.choice(0, 1), { context: f.b, exclude: true }],
		});
		await f.act({ kind: "archive" });
	});
test("recover missing dispatch exactly once", async (t) => {
	const f = await setupRun(t);
	await f.grant();
	await f.run(f.s, async (tx) => {
		await tx`update artwork_run set state=jsonb_set(state,'{steps,0,status}','"waiting"') where id=${f.key}`;
	});
	await Promise.all([f.recover(f.key), f.recover(f.key)]);
	await f.drain();
	assert.equal((await f.step()).status, "review");
	assert.equal(f.calls.length, 1);
});
test("persistent edits stop automatic retries and a fresh grant restores an unsent shot", async (t) => {
	let edits = true;
	const f = await setupRun(t, {
		async checkpoint(p) {
			if (p === "admission" && edits)
				await f.run(f.s, async (tx) => {
					await tx`update project set planner_epoch=planner_epoch+1`;
				});
		},
	});
	await f.grant([f.a], { attempts: 1 });
	for (let i = 0; i < 10; i++) {
		await f.drain();
		const x = await f.step();
		if (x.status === "blocked") break;
		await wait(Math.max(150, x.after - Date.now() + 150));
	}
	assert.equal((await f.step()).status, "blocked");
	assert.equal(f.calls.length, 0);
	assert.equal((await f.step()).attempts.length, 6);
	edits = false;
	await f.grant([f.a], { attempts: 1 });
	await f.drain();
	assert.equal((await f.step()).status, "review");
	assert.equal(f.calls.length, 1);
});
test("unknown blocks reopen and cancelled commands", async (t) => {
	const f = await setupRun(t, { fault: () => "lost" });
	await f.grant();
	await f.drain();
	await f.act({ kind: "cancel" });
	await assert.rejects(f.act({ kind: "pause" }));
	await assert.rejects(f.act({ kind: "reopen" }));
	assert.equal((await f.read()).budget.held, 10);
});
test("completed run stays closed across manuscript reapproval", async (t) => {
	const f = await setupRun(t);
	await f.grant();
	await f.drain();
	await f.act({
		kind: "select",
		choices: [await f.choice(), { context: f.b, exclude: true }],
	});
	await f.act({ kind: "archive" });
	await (await f.revoke(true))();
	await assert.rejects(f.act({ kind: "reopen" }));
	assert.equal((await f.read()).state.control, "completed");
});
test("finished work cannot be replanned and a replacement must match the shot", async (t) => {
	const f = await setupRun(t);
	await f.act({ kind: "scope", steps: [f.steps[0]] });
	await f.drain();
	await f.grant();
	await f.drain();
	await assert.rejects(f.retry());
	await f.act({ kind: "select", choices: [await f.choice()] });
	await assert.rejects(f.retry());
	await f.act({ kind: "select", choices: [{ context: f.a, exclude: true }] });
	const other = uuid();
	await f.prepare(other, f.independent);
	await assert.rejects(f.retry(f.a, other), /Different shot/);
});
test("correction counts survive replacing an excluded shot", async (t) => {
	const f = await setupRun(t, { fault: () => "defect" });
	await f.grant();
	await f.drain();
	await f.correct();
	await f.drain();
	await f.act({ kind: "select", choices: [{ context: f.a, exclude: true }] });
	await f.retry();
	await f.grant();
	await f.drain();
	await assert.rejects(f.correct());
	assert.equal(f.calls.length, 3);
});
test("replacing a prerequisite on reopen invalidates every descendant", async (t) => {
	const f = await setupRun(t, {}, "three");
	const steps = f.steps;
	steps[1].requires = [f.a];
	steps[2].requires = [f.b];
	await f.act({ kind: "scope", steps });
	await f.drain();
	await f.grant(steps.map((x) => x.context));
	for (let i = 0; i < 3; i++) {
		await f.drain();
		await f.act({ kind: "select", choices: [await f.choice(i)] });
	}
	const next = uuid();
	await f.prepare(next);
	await f.act({ kind: "cancel" });
	await f.act({ kind: "reopen", replacements: [{ context: f.a, next }] });
	assert.deepEqual(
		(await f.read()).state.steps.map((x) => x.status),
		["planned", "blocked", "blocked"],
	);
	assert.equal(f.calls.length, 3);
});
test("grant cannot revive cleared correction", async (t) => {
	const f = await setupRun(t, { fault: () => "defect" }, "dependent");
	await f.grant([f.a, f.b]);
	await f.drain();
	await f.correct();
	await f.drain();
	await f.act({ kind: "select", choices: [await f.choice(0, 1)] });
	await f.drain();
	const base = await f.choice(1);
	await f.act({
		kind: "correct",
		context: f.b,
		candidate: base.candidate,
		findings: base.waiver,
	});
	await f.drain();
	await f.act({ kind: "select", choices: [await f.choice()] });
	await f.grant([f.a, f.b]);
	await f.drain();
	assert.equal((await f.step(1)).status, "blocked");
	await assert.rejects(
		f.act({ kind: "select", choices: [await f.choice(1, 1)] }),
	);
	assert.equal(f.calls.length, 4);
});
for (const phase of ["stored", "quarantined", "requested", "refused"])
	test(`paid image survives cancel and reopen when ${phase}`, async (t) => {
		const f = await setupRun(t, {
			fault: (_, n) =>
				phase === "stored"
					? "storage"
					: phase === "quarantined"
						? undefined
						: n === 1
							? "defect"
							: "refusal",
			async checkpoint(p) {
				if (p === "accepted" && phase === "quarantined")
					await f.act({ kind: "pause" });
			},
		});
		await f.grant();
		await f.next();
		if (phase === "quarantined") await f.act({ kind: "resume" });
		if (phase === "requested" || phase === "refused") await f.correct();
		if (phase === "refused") await f.drain();
		const original = (await f.step()).attempts[0];
		assert.ok(original.candidate);
		const calls = f.calls.length;
		await f.act({ kind: "cancel" });
		if (phase !== "stored") await f.drain();
		await f.act({ kind: "reopen" });
		if (phase === "stored")
			assert.equal((await f.step()).attempts[0].status, "quarantined");
		if (phase === "requested")
			assert.equal((await f.step()).correction, undefined);
		await f.drain();
		await f.grant([f.a], { cap: 7 });
		if (phase === "requested") assert.equal((await f.step()).status, "blocked");
		await f.drain();
		const paid = (await f.step()).attempts[0];
		assert.equal(paid?.candidate?.id, original.candidate.id);
		if (paid.status === "quarantined") {
			await f.act({ kind: "recheck", context: f.a, attempt: paid.id });
			await f.drain();
		}
		await f.grant();
		await f.drain();
		await f.act({
			kind: "select",
			choices: [await f.choice(), { context: f.b, exclude: true }],
		});
		await f.act({ kind: "archive" });
		assert.equal(f.calls.length, calls);
		assert.equal((await f.read()).budget.spent, 7);
	});
for (const problem of ["missing", "duplicate", "forgotten"])
	test(`repair ${problem} list after cancel and reopen`, async (t) => {
		const f = await setupRun(t);
		const id = uuid();
		if (problem === "duplicate") await f.prepare(id);
		const scope = (steps: unknown) => f.act({ kind: "scope", steps });
		await scope(
			problem === "forgotten"
				? [f.steps[0]]
				: [f.steps[0], { ...f.steps[1], context: id }],
		);
		if (problem === "forgotten") await f.drain();
		else await assert.rejects(f.next());
		await f.act({ kind: "cancel" });
		await f.act({ kind: "reopen" });
		await f.drain();
		assert.equal(f.calls.length, 0);
		if (problem !== "forgotten")
			assert.equal((await f.step(1)).status, "blocked");
		await scope(f.steps);
		await f.drain();
		await f.grant([f.a, f.b]);
		await f.drain();
		await assert.rejects(scope(f.steps));
		await f.act({
			kind: "select",
			choices: [await f.choice(), await f.choice(1)],
		});
		await f.act({ kind: "archive" });
		assert.equal(f.calls.length, 2);
	});
test("scope replacement revokes unspent authority and fences old jobs", async (t) => {
	const f = await setupRun(t);
	await f.grant();
	const approved = await f.read();
	await assert.rejects(f.act({ kind: "scope", steps: f.steps }));
	assert.deepEqual((await f.read()).state.grant, approved.state.grant);
	await f.act({ kind: "scope", steps: [f.steps[1]] });
	await f.drain();
	assert.equal(f.calls.length, 0);
	assert.equal((await f.read()).state.grant, undefined);
	await f.grant([f.b]);
	await f.drain();
	assert.deepEqual(f.calls, [f.b]);
	await f.act({ kind: "select", choices: [{ context: f.b, exclude: true }] });
	await f.retry(f.b);
	await assert.rejects(f.act({ kind: "scope", steps: f.steps }));
});
test("duplicate choices cannot replace one another inside a command", async (t) => {
	const f = await setupRun(t);
	await f.grant();
	await f.drain();
	await assert.rejects(
		f.act({
			kind: "select",
			choices: [await f.choice(), { context: f.a, exclude: true }],
		}),
	);
});
test("cancel during recheck prevents promotion", async (t) => {
	const f = await setupRun(t, {
		async checkpoint(p) {
			if (p === "accepted") await f.act({ kind: "pause" });
		},
	});
	await f.grant();
	await f.drain();
	await f.act({ kind: "resume" });
	await f.act({
		kind: "recheck",
		context: f.a,
		attempt: (await f.step()).attempts[0].id,
	});
	await f.act({ kind: "cancel" });
	await f.drain();
	assert.equal((await f.step()).status, "blocked");
	assert.equal(f.calls.length, 1);
});
test("changed prerequisite quarantines the arriving parent before review", async (t) => {
	let change = false;
	const f = await setupRun(
		t,
		{
			fault: () => "defect",
			async checkpoint(p) {
				if (change && p === "accepted")
					await f.act({ kind: "select", choices: [await f.choice()] });
			},
		},
		"dependent",
	);
	await f.grant([f.a, f.b]);
	await f.drain();
	await f.correct();
	await f.drain();
	await f.act({ kind: "select", choices: [await f.choice(0, 1)] });
	change = true;
	await f.drain();
	const a = (await f.step(1)).attempts[0];
	assert.equal(a.status, "quarantined");
	assert.equal(
		(await f.read()).history.find(
			(h) => h.cause === a.id && h.kind === "outcome",
		)?.evidence.status,
		"blocked",
	);
	await assert.rejects(f.act({ kind: "recheck", context: f.b, attempt: a.id }));
});
test("unrelated queued work waits for the replacement grant", async (t) => {
	let once = true;
	const f = await setupRun(t, { fault: () => (once ? "refusal" : undefined) });
	await f.grant([f.a, f.b]);
	await f.next();
	once = false;
	const i = (await f.step()).status === "blocked" ? 0 : 1;
	const retry = i === 0 ? f.a : f.b;
	await f.act({
		kind: "replan",
		replacements: [{ context: retry, next: retry }],
	});
	// Inspect the fence before draining. A later authority check could mask a stale job.
	const queued = await f.step(1 - i);
	assert.equal(queued.status, "waiting");
	assert.equal(queued.delivery, undefined);
	await f.drain();
	assert.equal(f.calls.length, 1);
	await f.grant([f.a, f.b]);
	await f.drain();
	assert.equal(f.calls.length, 3);
	assert.equal((await f.step()).status, "review");
	assert.equal((await f.step(1)).status, "review");
});
test("full reference capacity blocks only that shot on reopen", async (t) => {
	const f = await setupRun(t, {}, "capacity");
	await f.act({ kind: "cancel" });
	await f.act({ kind: "reopen" });
	await f.drain();
	assert.equal((await f.step()).status, "blocked");
	await f.grant([f.b]);
	await f.drain();
	await f.act({
		kind: "select",
		choices: [{ context: f.a, exclude: true }, await f.choice(1)],
	});
	await f.act({ kind: "archive" });
	assert.deepEqual(f.calls, [f.b]);
});

test("live prepared worker cannot use the replacement claim", async (t) => {
	let old = true,
		release!: () => void,
		claimed!: () => void,
		other!: Promise<boolean>;
	const gate = new Promise<void>((r) => {
			release = r;
		}),
		ready = new Promise<void>((r) => {
			claimed = r;
		});
	const f = await setupRun(t, {
		async checkpoint(p) {
			if (p === "claim" && !old) {
				claimed();
				await gate;
			}
			if (p !== "prepared" || !old) return;
			old = false;
			await f.act({ kind: "scope", steps: [{ ...f.steps[0], route: "wide" }] });
			await f.drain();
			await f.grant();
			other = f.next();
			await Promise.race([ready, other]);
		},
	});
	await f.grant();
	try {
		await f.next();
		assert.equal((await f.step()).status, "claimed");
		assert.equal(f.calls.length, 0);
	} finally {
		release();
		await other;
	}
	await f.drain();
	assert.deepEqual(f.calls, [f.a]);
	assert.equal((await f.step()).status, "review");
	assert.deepEqual(
		(await f.read()).history
			.filter((h) => h.kind === "admitted")
			.map((h) => h.evidence.request.route ?? h.evidence.request.model),
		["wide/1"],
	);
});

test("second reopen preserves paid shot and isolates its duplicate through archive", async (t) => {
	const f = await setupRun(t),
		dup = uuid();
	await f.prepare(dup);
	await f.act({
		kind: "scope",
		steps: [f.steps[0], { ...f.steps[0], context: dup }, f.steps[1]],
	});
	await assert.rejects(f.next(), /Duplicate shot/);
	const reopen = async () => {
		await f.act({ kind: "cancel" });
		await f.act({ kind: "reopen" });
		await f.drain();
	};
	await reopen();
	await f.grant();
	await f.drain();
	const paid = await f.choice();
	await reopen();
	assert.deepEqual(await f.choice(), paid);
	assert.equal((await f.read()).budget.spent, 7);
	assert.equal((await f.step(1)).reason, "Duplicate shot");
	await f.grant([f.b]);
	await f.drain();
	await f.act({
		kind: "select",
		choices: [paid, { context: dup, exclude: true }, await f.choice(2)],
	});
	await f.act({ kind: "archive" });
	assert.deepEqual(f.calls, [f.a, f.b]);
});

test("rechecked paid shot permits a technical retry of its owner correction", async (t) => {
	let pause = true;
	const f = await setupRun(t, {
		fault: (_, n) => (n === 1 ? "defect" : n === 2 ? "technical" : undefined),
		async checkpoint(p) {
			if (p === "accepted" && pause) {
				pause = false;
				await f.act({ kind: "pause" });
			}
		},
	});
	await f.grant([f.a], { attempts: 2 });
	await f.drain();
	await f.act({ kind: "resume" });
	await f.act({ kind: "cancel" });
	await f.act({ kind: "reopen" });
	await f.grant([f.a], { attempts: 2 });
	await f.act({
		kind: "recheck",
		context: f.a,
		attempt: (await f.step()).attempts[0].id,
	});
	await f.drain();
	await f.correct();
	await f.drain();
	assert.equal((await f.step()).reason, "exhausted");
	await f.grant();
	await f.drain();
	assert.equal((await f.step()).status, "review");
	assert.equal(f.calls.length, 3);
	await f.act({
		kind: "select",
		choices: [await f.choice(0, 2), { context: f.b, exclude: true }],
	});
	await f.act({ kind: "archive" });
});

test("three unrelated saves recover without renewing approval", async (t) => {
	let edits = 0;
	const f = await setupRun(t, {
		async checkpoint(p) {
			if (p === "prepared" && edits < 3) {
				edits++;
				await f.run(f.s, async (tx) => {
					await tx`update project set planner_epoch=planner_epoch+1`;
				});
			}
		},
	});
	await f.grant([f.a], { attempts: 1 });
	for (let n = 0; n < 6; n++) {
		await f.drain();
		const x = await f.step();
		if (x.status !== "ready") break;
		await wait(Math.max(100, x.after - Date.now() + 100));
	}
	assert.equal(edits, 3);
	assert.equal((await f.step()).status, "review");
	assert.deepEqual(f.calls, [f.a]);
});

test("late unsent release follows the same shot across context changes", async (t) => {
	let once = true;
	const f = await setupRun(t, {
		async checkpoint(p) {
			if (p !== "admission" || !once) return;
			once = false;
			await f.act({ kind: "cancel" });
			const id = (await f.step()).attempts[0].id;
			await f.act({
				kind: "reconcile",
				context: f.a,
				attempt: id,
				decision: "chargeMaximum",
				reason: "pending",
			});
			await assert.rejects(
				f.act({
					kind: "reconcile",
					context: f.a,
					attempt: id,
					decision: "releaseUnsent",
					reason: "no proof",
				}),
			);
			const next = uuid();
			await f.prepare(next);
			await f.act({ kind: "reopen", replacements: [{ context: f.a, next }] });
			await f.act({ kind: "cancel" });
			await f.act({ kind: "reopen" });
		},
	});
	await f.grant([f.a], { attempts: 1 });
	await f.drain();
	const r = await f.read();
	const proof = r.history.find((h) => h.kind === "late");
	assert.ok(proof?.evidence.unsent);
	assert.equal((await f.step()).prior, 1);
	const cmd = {
		kind: "reconcile",
		context: f.a,
		attempt: proof.cause,
		decision: "releaseUnsent",
		reason: "verified",
	};
	await f.act(cmd);
	await assert.rejects(f.act(cmd));
	const step = await f.step();
	assert.equal(step.prior, 0);
	await f.grant([step.context as typeof f.a], { attempts: 1 });
	await f.drain();
	assert.equal((await f.step()).status, "review");
	assert.deepEqual(f.calls, [step.context]);
});

test("late overrun freezes a second worker between admission and send", async (t) => {
	let once = true,
		resume!: () => void,
		reached!: () => void,
		second!: Promise<boolean>;
	const hold = new Promise<void>((r) => {
			resume = r;
		}),
		ready = new Promise<void>((r) => {
			reached = r;
		});
	const f = await setupRun(t, {
		fault: (id) => (id === f.a ? "overrun" : undefined),
		async checkpoint(p, id) {
			if (p === "admission" && id === f.b) {
				reached();
				await hold;
			}
			if (p !== "accepted" || id !== f.a || !once) return;
			once = false;
			await f.act({ kind: "cancel" });
			await f.act({
				kind: "reconcile",
				context: f.a,
				attempt: (await f.step()).attempts[0].id,
				decision: "chargeMaximum",
				reason: "pending",
			});
			await f.act({ kind: "reopen" });
			await f.grant([f.b]);
			second = f.next();
			await Promise.race([ready, second]);
		},
	});
	await f.grant();
	try {
		await f.next();
		assert.equal((await f.step(1)).status, "admitted");
		assert.equal((await f.read()).budget.frozen, true);
	} finally {
		resume();
		await second;
	}
	assert.deepEqual(f.calls, [f.a]);
	await f.drain();
	const id = (await f.read()).history.find((h) => h.kind === "late")?.cause;
	await assert.rejects(f.grant([f.b]), /Settle late overrun/);
	await f.act({
		kind: "reconcile",
		context: f.a,
		attempt: id,
		decision: "chargeRecorded",
		reason: "receipt",
	});
	await f.grant([f.b], { acknowledge: [id] });
	await f.drain();
	assert.deepEqual(f.calls, [f.a, f.b]);
	assert.equal((await f.read()).budget.spent, 19);
});

test("invalidated unsent dependent stops at the changed prerequisite", async (t) => {
	const f = await setupRun(
		t,
		{
			fault: () => "defect",
			async checkpoint(p, id) {
				if (p === "admission" && id === f.b)
					await f.act({ kind: "select", choices: [await f.choice()] });
			},
		},
		"dependent",
	);
	await f.grant([f.a, f.b]);
	await f.drain();
	await f.correct();
	await f.drain();
	await f.act({ kind: "select", choices: [await f.choice(0, 1)] });
	await f.drain();
	const b = await f.step(1);
	assert.equal(b.reason, "prerequisite changed");
	assert.equal(b.attempts[0].status, "unsent");
	assert.deepEqual(f.calls, [f.a, f.a]);
	assert.equal((await f.read()).budget.held, 0);
});
