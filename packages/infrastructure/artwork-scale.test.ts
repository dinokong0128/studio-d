import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import test from "node:test";
import { join } from "node:path";
import { tideglass } from "./tideglass.ts";
import { fixture } from "./creative-fixture.ts";
import { manuscripts } from "./manuscript.ts";
import { knowledge } from "./knowledge.ts";
import { contexts, shotRequirements } from "./context.ts";
import { client } from "./index.ts";
import { exportProject, restoreProject } from "./portable.ts";
import { artwork } from "./artwork.ts";
import { sha, seal } from "./blobs.ts";

test("a twelve-shot archive stores each full-size synthetic PNG once and restores exact bytes", async (t) => {
	const f = await tideglass(t, true);
	const { s, root, setup, run, revision, independent } = f;
	const specs = Array.from({ length: 12 }, () => ({
		...independent,
		id: uuid(),
	}));
	const steps = specs.map(() => ({
		context: uuid(),
		route: "compact",
		requires: [],
		omit: [],
	}));
	for (const [i, spec] of specs.entries()) {
		await run(s, async (tx) => {
			const k = await knowledge(tx, s, spec.continuity),
				repo = await manuscripts(tx, s);
			const claim = uuid();
			await k.identify(claim, {
				subject: { unit: spec.unit },
				unit: spec.unit,
				predicate: `shot/${spec.id}`,
				object: null,
			});
			const source = await repo.effective(f.file.artifact, "manuscript");
			const policy = await k.propose(
				claim,
				{
					...f.statement,
					evidence: revision,
					value: shotRequirements(spec, source?.event_id),
				},
				null,
			);
			await repo.recordDecision(policy.id, "approve", null, "scale", "claim");
			const ctx = await contexts(tx, s, root);
			assert.ok((await ctx.queue(steps[i].context, spec)).manifest);
		});
	}
	const api = await artwork({ scope: s, root, setup }, { largeImage: true });
	t.after(() => api.close());
	const target = await fixture(t, s);
	t.after(async () => {
		await client.end();
	});
	const { run: key } = await api.start(uuid(), revision, steps);
	const read = () => api.inspect(key);
	const act = async (command: unknown) =>
		api.control(uuid(), key, (await read()).version, command);
	await api.next();
	await act({
		kind: "grant",
		grant: {
			plan: (await read()).state.plan,
			contexts: steps.map((x) => x.context),
			cap: 120,
			currency: "SIM",
			attempts: 1,
			corrections: 0,
			expires: Date.now() + 600000,
		},
	});
	for (let n = 0; n < 40 && (await api.next()); n++) {}
	const r = await read();
	const choices = r.state.steps.map((x) => {
		assert.equal(x.status, "review");
		const c = x.attempts[0].candidate;
		assert.ok(c);
		return { context: x.context, candidate: c.id, digest: c.digest };
	});
	assert.ok(JSON.stringify(r.history).length < 512 * 1024);
	await assert.rejects(
		api.candidateBytes(key, choices[1].context, choices[0].candidate),
	);
	for (const c of choices)
		assert.equal(
			sha(await api.candidateBytes(key, c.context, c.candidate)),
			c.digest,
		);
	await act({ kind: "select", choices });
	await act({ kind: "archive" });
	const done = await read();
	assert.equal(done.state.archive, seal(done.state.package));
	assert.ok(JSON.stringify(done.state).length < 256 * 1024);
	const { archive, digest } = await client.begin(
		"isolation level repeatable read",
		async (tx) => {
			await setup(tx);
			return exportProject(tx, s, root);
		},
	);
	t.diagnostic(`Twelve PNGs, backup ${archive.length} bytes`);
	assert.ok(archive.length > 12 * 900000 && archive.length < 32 * 1024 * 1024);
	await client.begin(async (tx) => {
		await target.setup(tx);
		await restoreProject(tx, s, join(root, "restored"), archive, digest);
	});
	await target.run(s, async (tx) => {
		const rows =
			await tx`select evidence from artwork_history where run=${key} and kind='outcome'`;
		assert.equal(rows.length, 12);
		for (const { evidence } of rows) {
			const bytes = Buffer.from(evidence.attempt.bytes, "base64");
			assert.ok(bytes.length >= 900000);
			assert.equal(
				sha(bytes),
				choices.find((c) => c.context === evidence.context)?.digest,
			);
		}
		assert.equal((await tx`select from artwork_run`).length, 0);
	});
});
