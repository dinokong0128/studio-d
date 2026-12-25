import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import test from "node:test";
import { artwork } from "./artwork.ts";
import { tideglass } from "./tideglass.ts";
import { contexts } from "./context.ts";
import { seal } from "./blobs.ts";
import { client } from "./index.ts";

test("owner recovery without a new run or grant", async (t) => {
	async function fixture(sub: typeof t) {
		const { s, root, revision, setup, run, shot } = await tideglass(sub, true);
		const context = uuid();
		await run(s, async (tx) =>
			assert.ok(
				(await (await contexts(tx, s, root)).queue(context, shot)).manifest,
			),
		);
		let calls = 0;
		const service = await artwork(
			{ scope: s, setup, root },
			{
				fault: () => "defect",
				async checkpoint(p) {
					if (p === "submit") calls++;
				},
			},
		);
		sub.after(() => service.close());
		const spec = { context, route: "compact", omit: [], requires: [] };
		const r = await service.start(uuid(), revision, [spec]);
		const read = () => service.inspect(r.run);
		const act = async (input: unknown) =>
			service.control(uuid(), r.run, (await read()).version, input);
		await service.next();
		return { read, act, spec, next: service.next, calls: () => calls };
	}
	await t.test(
		"replace a failed scope while old proposal retries are outstanding",
		async (sub) => {
			const f = await fixture(sub);
			await f.act({ kind: "scope", steps: [{ ...f.spec, context: uuid() }] });
			await assert.rejects(f.next(), /Unavailable attempt/);
			assert.equal((await f.read()).state.plan, undefined);
			await f.act({ kind: "scope", steps: [f.spec] });
			assert.ok(await f.next());
			assert.ok((await f.read()).state.steps[0].proposal);
			assert.equal(f.calls(), 0);
		},
	);
	await t.test(
		"unfunded correction preserves exact waived selection",
		async (sub) => {
			const f = await fixture(sub);
			const { context } = f.spec;
			await f.act({
				kind: "grant",
				grant: {
					plan: (await f.read()).state.plan,
					contexts: [context],
					cap: 10,
					currency: "SIM",
					attempts: 2,
					corrections: 1,
					expires: Date.now() + 600000,
				},
			});
			for (let i = 0; i < 6 && (await f.next()); i++) {}
			const r = await f.read(),
				a = r.state.steps[0].attempts[0];
			assert.equal(r.budget.spent, 7);
			assert.ok(a.qa?.findings.length && a.candidate);
			await f.act({
				kind: "correct",
				context,
				candidate: a.candidate.id,
				findings: seal(a.qa),
			});
			await f.next();
			assert.equal((await f.read()).state.steps[0].reason, "limit");
			const choice = {
				context,
				candidate: a.candidate.id,
				digest: a.candidate.digest,
			};
			await assert.rejects(f.act({ kind: "select", choices: [choice] }));
			await f.act({
				kind: "select",
				choices: [{ ...choice, waiver: seal(a.qa) }],
			});
			assert.equal((await f.read()).state.steps[0].status, "selected");
			assert.equal(f.calls(), 1);
			await assert.rejects(f.act({ kind: "scope", steps: [f.spec] }));
		},
	);
	await client.end();
});
