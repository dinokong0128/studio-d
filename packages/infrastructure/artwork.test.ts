import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID as uuid } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { artworkStore, type Ticket } from "./artwork-store.ts";
import { client } from "./index.ts";
import { tideglass } from "./tideglass.ts";
import { artwork, type Laboratory } from "./artwork.ts";
import { contexts } from "./context.ts";
import { seal } from "./blobs.ts";
import { manuscripts } from "./manuscript.ts";

test("synthetic durable artwork", async (t) => {
	async function scenario(sub: typeof t, lab: Laboratory = {}, count = 1) {
		const f = await tideglass(sub, true);
		const { setup, s, root, revision, run, shot, independent } = f;
		const steps = [shot, independent].slice(0, Math.abs(count)).map(() => ({
			context: uuid(),
			route: "compact",
			omit: [],
			requires: [] as string[],
		}));
		await run(s, async (tx) => {
			const ctx = await contexts(tx, s, root);
			for (const [i, x] of steps.entries())
				assert.ok(
					(await ctx.queue(x.context, i ? independent : shot)).manifest,
				);
		});
		const calls: string[] = [],
			charged: string[] = [];
		const service = await artwork(
			{ setup, scope: s, root },
			{
				fault: lab.fault,
				async checkpoint(phase, id) {
					if (phase === "submit") calls.push(id);
					if (phase === "accepted") charged.push(id);
					await lab.checkpoint?.(phase, id);
				},
			},
		);
		sub.after(() => service.close());
		const { start, next, inspect, control, recover } = service;
		if (count === -2) steps[1].requires.push(steps[0].context);
		const cycle = steps.map((x) => ({ ...x, requires: [x.context] }));
		assert.throws(() => start(uuid(), revision, cycle), /dependency/);
		const { run: key } = await start(uuid(), revision, steps);
		const read = () => inspect(key);
		const act = async (input: unknown) =>
			control(uuid(), key, (await read()).version, input);
		assert.ok(await next());
		const proposal = await read();
		assert.ok(proposal.state.plan);
		assert.deepEqual(calls, []);
		const approve = (
			cap = 100,
			corrections = 0,
			contexts = steps.map((x) => x.context),
		) =>
			act({
				kind: "grant",
				grant: {
					plan: proposal.state.plan,
					contexts,
					cap,
					currency: "SIM",
					attempts: 3,
					corrections,
					expires: Date.now() + 600000,
				},
			});
		const drain = async () => {
			for (let n = 0; n < 12; n++) if (!(await next())) return;
			assert.fail("queue loop");
		};
		const expire = async () => {
			await run(s, async (tx) => {
				await tx`update artwork_run set state=jsonb_set(state,'{steps,0,until}','0') where id=${key}`;
			});
			await recover(key);
		};
		const revoke = () =>
			run(s, async (tx) => {
				const repo = await manuscripts(tx, s);
				const pin = await repo.effective(f.portrait, "claim");
				await repo.recordDecision(
					f.ref.id,
					"revoke",
					pin?.event_id,
					"test",
					"claim",
				);
			});
		return {
			...f,
			...service,
			steps,
			key,
			calls,
			charged,
			read,
			act,
			approve,
			drain,
			expire,
			revoke,
		};
	}
	type Fixture = Awaited<ReturnType<typeof scenario>>;
	async function check(
		name: string,
		fn: (f: Fixture) => Promise<void>,
		lab: Laboratory = {},
		count = 1,
	) {
		await t.test(name, async (sub) => {
			await fn(await scenario(sub, lab, count));
		});
	}
	let archive = true;
	await check(
		"exact review waiver, correction and archive retry",
		async (f) => {
			await f.approve(100, 1);
			await f.drain();
			assert.equal(f.calls.length, 1);
			const original = (await f.read()).state.steps[0];
			const base = original.attempts[0];
			await f.act({
				kind: "correct",
				context: original.context,
				candidate: base.candidate?.id,
				findings: seal(base.qa),
			});
			await f.drain();
			const r = await f.read(),
				x = r.state.steps[0];
			assert.equal(x.status, "review");
			assert.equal(r.state.control, "active");
			assert.equal(f.calls.length, 2);
			assert.equal(x.attempts.length, 2);
			const [a, b] = x.attempts;
			assert.ok(a.candidate && b.candidate);
			assert.notEqual(a.intent, b.intent);
			const select = (waiver: string) =>
				f.act({
					kind: "select",
					choices: [
						{
							context: x.context,
							candidate: a.candidate?.id,
							digest: a.candidate?.digest,
							waiver,
						},
					],
				});
			await assert.rejects(select(seal(b.qa)), /waiver/);
			await select(seal(a.qa));
			await assert.rejects(f.act({ kind: "archive" }), /Archive/);
			archive = false;
			await f.act({ kind: "archive" });
			assert.equal((await f.read()).state.control, "completed");
			assert.equal(f.calls.length, 2);
		},
		{ fault: (_, n) => (n ? "defect" : archive ? "archive" : undefined) },
	);
	await check(
		"two concurrent claims compete for last reservation",
		async (f) => {
			await f.approve(10);
			await Promise.all([f.next(), f.next()]);
			await f.drain();
			assert.equal(f.calls.length, 1);
			assert.equal(f.charged.length, 1);
			assert.equal((await f.read()).budget.spent, 7);
		},
		{},
		2,
	);
	await check(
		"lost charged response holds across recovery",
		async (f) => {
			await f.approve();
			await f.drain();
			await f.expire();
			await f.drain();
			assert.equal(f.charged.length, 1);
			assert.equal((await f.read()).budget.held, 10);
			assert.equal((await f.read()).state.steps[0].status, "unknown");
		},
		{ fault: () => "lost" },
	);
	for (const phase of ["prepared", "accepted"]) {
		let revoke: Fixture["revoke"];
		let injected = false;
		await check(
			`supersession at ${phase}`,
			async (f) => {
				revoke = f.revoke;
				await f.approve();
				await f.drain();
				const r = await f.read();
				assert.equal(f.calls.length, phase === "prepared" ? 0 : 1);
				assert.equal(r.state.steps[0].status, "blocked");
				if (phase === "accepted")
					assert.equal(r.state.steps[0].attempts[0].status, "quarantined");
			},
			{
				async checkpoint(p) {
					if (p === phase && !injected) {
						injected = true;
						await revoke();
					}
				},
			},
		);
	}
	await check(
		"confirmed rejection retries once after delay",
		async (f) => {
			await f.approve();
			await f.next();
			assert.equal((await f.read()).budget.held, 0);
			await wait(2200);
			await f.drain();
			assert.equal(f.calls.length, 2);
			assert.equal(f.charged.length, 1);
		},
		{ fault: (_, n) => (n === 1 ? "technical" : undefined) },
	);

	await check(
		"incomplete grant rejected, exact child selection releases parent",
		async (f) => {
			const [child, parent] = f.steps;
			await assert.rejects(f.approve(100, 0, [parent.context]), /Incomplete/);
			await f.approve();
			await f.drain();
			assert.deepEqual(f.calls, [child.context]);
			const a = (await f.read()).state.steps[0].attempts[0].candidate;
			assert.ok(a);
			await f.act({
				kind: "select",
				choices: [
					{ context: child.context, candidate: a.id, digest: a.digest },
				],
			});
			await f.drain();
			assert.deepEqual(f.calls, [child.context, parent.context]);
		},
		{},
		-2,
	);
	await check("pause, resume and cancel fence delivery", async (f) => {
		await f.approve();
		await f.act({ kind: "pause" });
		await f.drain();
		assert.equal(f.calls.length, 0);
		await f.act({ kind: "resume" });
		await f.act({ kind: "cancel" });
		await f.drain();
		await assert.rejects(f.act({ kind: "resume" }));
		assert.equal(f.calls.length, 0);
	});
	await check(
		"partial grant, refusal stops, rest excluded",
		async (f) => {
			await f.approve(100, 0, [f.steps[0].context]);
			await f.drain();
			assert.equal(f.calls.length, 1);
			assert.equal(f.charged.length, 0);
			assert.equal((await f.read()).state.steps[0].reason, "refusal");
		},
		{ fault: () => "refusal" },
		2,
	);
	await check(
		"overrun freezes remaining grant",
		async (f) => {
			await f.approve();
			await f.drain();
			assert.equal(f.calls.length, 1);
			assert.equal((await f.read()).budget.frozen, true);
		},
		{ fault: () => "overrun" },
		2,
	);
	await check(
		"local ingest recovery never resends",
		async (f) => {
			await f.approve();
			await f.next();
			assert.equal((await f.read()).state.steps[0].status, "stored");
			await f.drain();
			assert.equal(f.calls.length, 1);
			assert.equal((await f.read()).state.steps[0].status, "review");
		},
		{ fault: () => "storage" },
	);
	let expire: Fixture["expire"];
	let onceOnly = true;
	await check(
		"expired claimant cannot write after reissue",
		async (f) => {
			expire = f.expire;
			await f.approve();
			await f.drain();
			assert.equal(f.calls.length, 1);
			assert.equal((await f.read()).state.steps[0].attempts.length, 1);
		},
		{
			async checkpoint(p) {
				if (p === "prepared" && onceOnly) {
					onceOnly = false;
					await expire();
				}
			},
		},
	);
	await check(
		"pg-boss forged, out-of-order and duplicated tickets cannot create effects",
		async (f) => {
			const store = await artworkStore({
				scope: f.s,
				setup: f.setup,
				root: f.root,
			});
			const { boss, queue } = store;
			try {
				await f.approve();
				const [job] = await boss.fetch<Ticket>(queue);
				assert.ok(job);
				await boss.complete(queue, job.id);
				const before = (await f.read()).version;
				for (const ticket of [
					{ ...job.data, correlation: uuid() },
					{ ...job.data, generation: 2 },
					{ ...job.data, project: uuid() },
				]) {
					await boss.send(queue, ticket);
					await f.next();
				}
				assert.equal((await f.read()).version, before);
				assert.equal(f.calls.length, 0);
				await boss.send(queue, job.data);
				await boss.send(queue, job.data);
				await Promise.all([f.next(), f.next()]);
				await f.drain();
				assert.equal(f.calls.length, 1);
				assert.equal(f.charged.length, 1);
				assert.equal((await f.read()).state.steps[0].attempts.length, 1);
			} finally {
				await boss.stop();
			}
		},
	);
	let interrupt: () => Promise<unknown>;
	await check(
		"cancellation after acceptance holds cost and keeps late evidence",
		async (f) => {
			interrupt = () => f.act({ kind: "cancel" });
			await f.approve();
			await f.drain();
			const r = await f.read();
			assert.equal(f.charged.length, 1);
			assert.equal(r.budget.held, 10);
			assert.equal(r.state.control, "cancelled");
			assert.equal(r.state.steps[0].status, "unknown");
			assert.equal(r.history.at(-1)?.kind, "late");
		},
		{
			async checkpoint(p) {
				if (p === "accepted") await interrupt();
			},
		},
	);
	await check(
		"revocation between QA and selection denies promotion",
		async (f) => {
			await f.approve();
			await f.drain();
			const x = (await f.read()).state.steps[0],
				a = x.attempts[0].candidate;
			assert.ok(a);
			await f.revoke();
			await assert.rejects(
				f.act({
					kind: "select",
					choices: [{ context: x.context, candidate: a.id, digest: a.digest }],
				}),
				/Stale selection/,
			);
			assert.equal((await f.read()).state.steps[0].selected, undefined);
		},
	);
	for (const stop of ["claim", "admission", "commit"]) {
		await check(`SIGKILL at ${stop}`, async (f) => {
			await f.approve();
			const child = fork(
				new URL("./artwork-crash.ts", import.meta.url),
				[JSON.stringify({ schema: f.name, scope: f.s, root: f.root, stop })],
				{ execArgv: [] },
			);
			const [, signal] = await once(child, "exit");
			assert.equal(signal, "SIGKILL");
			await f.expire();
			await f.drain();
			const r = await f.read();
			assert.equal(f.calls.length, stop === "claim" ? 1 : 0);
			assert.equal(r.state.steps[0].attempts.length, 1);
			assert.equal(
				r.state.steps[0].status,
				stop === "admission" ? "unknown" : "review",
			);
			assert.equal(r.budget.held, stop === "admission" ? 10 : 0);
		});
	}

	t.after(async () => {
		await client.end();
	});
});
