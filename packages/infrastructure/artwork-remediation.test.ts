import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { artwork, type Laboratory } from "./artwork.ts";
import { tideglass } from "./tideglass.ts";
import { contexts } from "./context.ts";
import { seal } from "./blobs.ts";
import { artworkStore, type Ticket } from "./artwork-store.ts";
import { client } from "./index.ts";

test("owner-directed recovery", async (t) => {
	async function scenario(
		name: string,
		lab: Laboratory,
		check: (f: Awaited<ReturnType<typeof setupRun>>) => Promise<void>,
	) {
		await t.test(name, async (sub) => check(await setupRun(sub, lab)));
	}
	async function setupRun(sub: typeof t, lab: Laboratory) {
		const f = await tideglass(sub, true);
		const { s, setup, root, revision, run, shot, independent } = f;
		const steps = [shot, independent].map(() => ({
			context: uuid(),
			route: "compact",
			omit: [],
			requires: [],
		}));
		await run(s, async (tx) => {
			const ctx = await contexts(tx, s, root);
			assert.ok((await ctx.queue(steps[0].context, shot)).manifest);
			assert.ok((await ctx.queue(steps[1].context, independent)).manifest);
		});
		const calls: string[] = [];
		const api = await artwork(
			{ scope: s, setup, root },
			{
				...lab,
				async checkpoint(p, c) {
					if (p === "submit") calls.push(c);
					await lab.checkpoint?.(p, c);
				},
			},
		);
		sub.after(() => api.close());
		const { run: key } = await api.start(uuid(), revision, steps);
		await api.next();
		const read = () => api.inspect(key);
		const act = async (input: unknown) =>
			api.control(uuid(), key, (await read()).version, input);
		const plan = (await read()).state.plan;
		const [a, b] = steps.map((x) => x.context);
		const grant = (contexts = [a], cap = 100, expires = Date.now() + 600000) =>
			act({
				kind: "grant",
				grant: {
					contexts,
					plan,
					currency: "SIM",
					attempts: 4,
					corrections: 1,
					cap,
					expires,
				},
			});
		const drain = async () => {
			for (let i = 0; i < 12; i++) if (!(await api.next())) return;
			assert.fail("unbounded delivery");
		};
		const one = async () => (await read()).state.steps[0];
		const repair = async () => {
			const x = (await one()).attempts[0];
			return act({
				kind: "correct",
				context: a,
				candidate: x.candidate?.id,
				findings: seal(x.qa),
			});
		};
		return {
			...f,
			...api,
			read,
			act,
			grant,
			drain,
			one,
			repair,
			calls,
			a,
			b,
			key,
		};
	}
	await scenario(
		"a finding cannot initiate a correction, even with allowance",
		{ fault: (_, n) => (n === 1 ? "defect" : "refusal") },
		async (f) => {
			await f.grant();
			await f.drain();
			assert.equal(f.calls.length, 1);
			const a = (await f.one()).attempts[0];
			assert.ok(a.qa && a.candidate);
			await assert.rejects(
				f.act({
					kind: "correct",
					context: f.a,
					candidate: uuid(),
					findings: seal(a.qa),
				}),
			);
			await assert.rejects(
				f.act({
					kind: "correct",
					context: f.a,
					candidate: a.candidate.id,
					findings: seal({}),
				}),
			);
			await f.repair();
			await f.drain();
			assert.equal(f.calls.length, 2);
			assert.equal((await f.one()).reason, "refusal");
			await f.act({
				kind: "select",
				choices: [
					{
						context: f.a,
						candidate: a.candidate.id,
						digest: a.candidate.digest,
						waiver: seal(a.qa),
					},
				],
			});
			assert.equal((await f.one()).status, "selected");
		},
	);
	let lost = "";
	await scenario(
		"charge the full hold once and archive unrelated work",
		{ fault: (c) => (c === lost ? "lost" : undefined) },
		async (f) => {
			lost = f.a;
			await f.grant([f.a, f.b]);
			await f.drain();
			const r = await f.read(),
				[x, y] = r.state.steps;
			const input = {
				kind: "reconcile",
				context: f.a,
				attempt: x.attempts[0].id,
				decision: "chargeMaximum",
				reason: "receipt unavailable",
			};
			await assert.rejects(f.act({ ...input, attempt: uuid() }));
			await assert.rejects(f.act({ ...input, actual: 0 }));
			await f.act(input);
			await assert.rejects(f.act(input));
			assert.deepEqual((await f.read()).budget, {
				held: 0,
				spent: 17,
				frozen: false,
			});
			const c = y.attempts[0].candidate;
			assert.ok(c);
			await f.act({
				kind: "select",
				choices: [
					{ context: f.a, exclude: true },
					{ context: f.b, candidate: c.id, digest: c.digest },
				],
			});
			await f.act({ kind: "archive" });
			assert.equal(f.calls.length, 2);
		},
	);
	await scenario(
		"renew and expand without resetting spend or replaying successful shots",
		{},
		async (f) => {
			await f.grant([f.a], 10);
			await f.drain();
			await assert.rejects(f.grant([f.b], 100));
			await assert.rejects(f.grant([f.a], 6));
			await f.grant([f.a, f.b], 10);
			await f.drain();
			assert.equal(f.calls.length, 1);
			await f.grant([f.a, f.b], 17);
			await f.drain();
			assert.deepEqual(f.calls, [f.a, f.b]);
			assert.equal((await f.read()).budget.spent, 14);
		},
	);
	await scenario(
		"repair exact bytes and renew expired authority",
		{},
		async (f) => {
			await f.grant([f.a], 10, Date.now() + 500);
			await wait(550);
			await f.drain();
			assert.equal(f.calls.length, 0);
			const file = join(f.root, f.s.tenant, f.s.project, f.reference.digest);
			await writeFile(file, "broken");
			await f.grant();
			await f.drain();
			assert.equal(f.calls.length, 0);
			await writeFile(file, f.image);
			await f.grant();
			await f.drain();
			assert.equal(f.calls.length, 1);
		},
	);
	let pause: () => Promise<unknown>;
	for (const early of [false, true]) {
		await scenario(
			`paused paid result is recoverable when resumed ${early ? "before" : "after"} receipt`,
			{
				async checkpoint(p) {
					if (p === "accepted") await pause();
				},
			},
			async (f) => {
				pause = async () => {
					await f.act({ kind: "pause" });
					if (early) await f.act({ kind: "resume" });
				};
				await f.grant();
				await f.drain();
				if (!early) await f.act({ kind: "resume" });
				await f.drain();
				const a = (await f.one()).attempts[0];
				assert.equal(a.status, "quarantined");
				assert.ok(a.candidate);
				await assert.rejects(f.candidateBytes(f.key, f.a, a.candidate.id));
				await assert.rejects(
					f.act({ kind: "recheck", context: f.a, attempt: uuid() }),
				);
				await f.act({ kind: "recheck", context: f.a, attempt: a.id });
				await f.drain();
				assert.equal((await f.one()).status, "review");
				assert.equal(f.calls.length, 1);
			},
		);
	}
	await scenario(
		"pause after storage never destroys review work",
		{ fault: () => "storage" },
		async (f) => {
			await f.grant();
			await f.next();
			await f.act({ kind: "pause" });
			await f.drain();
			await f.act({ kind: "resume" });
			await f.drain();
			assert.equal((await f.one()).status, "review");
			assert.equal(f.calls.length, 1);
		},
	);

	let first = true;
	await scenario(
		"early maintenance after lost claim schedules its own successor",
		{
			async checkpoint(p) {
				if (p === "claim" && first) {
					first = false;
					throw Error("crash");
				}
			},
		},
		async (f) => {
			await f.grant();
			const store = await artworkStore({
				scope: f.s,
				setup: f.setup,
				root: f.root,
			});
			const { boss, queue } = store;
			try {
				// Hold the project fence longer than the original one-second slack.
				let locked!: () => void;
				const ready = new Promise<void>((resolve) => {
					locked = resolve;
				});
				const lock = f.run(f.s, async (tx) => {
					await tx`select id from project for update`;
					locked();
					await wait(1500);
				});
				await ready;
				await assert.rejects(f.next(), /crash/);
				await lock;
				const x = await f.one();
				const scheduled = await boss.fetch<Ticket>(queue, {
					ignoreStartAfter: true,
					batchSize: 10,
					includeMetadata: true,
				});
				const wake = scheduled.find((j) => j.data.correlation === x.claim);
				assert.ok(wake);
				assert.ok(new Date(wake.startAfter).getTime() >= x.until);
				// Exhaust the other wakeups, then inject a premature maintenance job.
				for (const job of scheduled) await boss.complete(queue, job.id);
				await f.run(f.s, async (tx) => {
					await tx`update artwork_run set state=jsonb_set(state,'{steps,0,until}',to_jsonb(floor(extract(epoch from clock_timestamp())*1000)::bigint+2500)) where id=${f.key}`;
				});
				await boss.send(queue, wake.data);
				await f.next();
				assert.equal((await f.one()).status, "claimed");
				await f.work();
				const deadline = Date.now() + 20000;
				while (Date.now() < deadline && (await f.one()).status !== "review")
					await wait(300);
				assert.equal((await f.one()).status, "review");
				assert.equal(f.calls.length, 1);
			} finally {
				await boss.stop();
			}
		},
	);
	let bump: () => Promise<unknown>;
	let reviews = 0;
	await scenario(
		"review retries unrelated epoch change without quarantining paid bytes",
		{
			async checkpoint(p) {
				if (p === "reviewed" && ++reviews === 1) {
					await bump();
				}
			},
		},
		async (f) => {
			bump = () =>
				f.run(f.s, async (tx) => {
					await tx`update project set planner_epoch=planner_epoch+1`;
				});
			await f.grant();
			await f.drain();
			assert.equal(reviews, 2);
			assert.equal((await f.one()).status, "review");
			assert.equal(f.calls.length, 1);
		},
	);
	await scenario(
		"real worker renews during a 32 second simulated call",
		{
			async checkpoint(p) {
				if (p === "accepted") await wait(32000);
			},
		},
		async (f) => {
			await f.grant();
			await f.work();
			const deadline = Date.now() + 55000;
			while (Date.now() < deadline && (await f.one()).status !== "review")
				await wait(500);
			const r = await f.read();
			assert.ok(r.history.some((h) => h.kind === "renew"));
			assert.equal(r.state.steps[0].status, "review");
			assert.equal(r.budget.spent, 7);
			assert.equal(f.calls.length, 1);
		},
	);
	await client.end();
});
