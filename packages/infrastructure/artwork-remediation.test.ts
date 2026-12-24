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
	await scenario(
		"paused paid result is recoverable without resending",
		{
			async checkpoint(p) {
				if (p === "accepted") await pause();
			},
		},
		async (f) => {
			pause = () => f.act({ kind: "pause" });
			await f.grant();
			await f.drain();
			await f.act({ kind: "resume" });
			await f.drain();
			const a = (await f.one()).attempts[0];
			assert.equal(a.status, "quarantined");
			await f.act({ kind: "recheck", context: f.a, attempt: a.id });
			await f.drain();
			assert.equal((await f.one()).status, "review");
			assert.equal(f.calls.length, 1);
		},
	);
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
	await client.end();
});
