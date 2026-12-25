import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import test from "node:test";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { tideglass } from "./tideglass.ts";
import { fixture } from "./creative-fixture.ts";
import { manuscripts } from "./manuscript.ts";
import { knowledge } from "./knowledge.ts";
import { contexts, shotRequirements } from "./context.ts";
import { client } from "./index.ts";
import { exportProject, restoreProject } from "./portable.ts";
import { artwork } from "./artwork.ts";

test("shared missing bytes isolate two shots, restored uncertainty is evidence only", async (t) => {
	const f = await tideglass(t, true);
	const { s, root, setup, run, shot, independent, revision } = f;
	const third = { ...shot, id: uuid(), intent: "keeper beside the light" };
	const list = [shot, third, independent].map(() => ({
		context: uuid(),
		route: "wide",
		requires: [],
		omit: [],
	}));
	await run(s, async (tx) => {
		const k = await knowledge(tx, s, shot.continuity),
			repo = await manuscripts(tx, s);
		const claim = uuid();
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
		await repo.recordDecision(
			policy.id,
			"approve",
			null,
			"third scope",
			"claim",
		);
		const ctx = await contexts(tx, s, root);
		for (const [i, x] of [shot, third, independent].entries())
			assert.ok((await ctx.queue(list[i].context, x)).manifest);
	});
	const calls: string[] = [];
	const api = await artwork(
		{ scope: s, root, setup },
		{
			fault: () => "lost",
			async checkpoint(p, c) {
				if (p === "submit") calls.push(c);
			},
		},
	);
	const key = uuid();
	const first = await api.start(key, revision);
	await api.next();
	const act = async (command: unknown) =>
		api.control(
			uuid(),
			first.run,
			(await api.inspect(first.run)).version,
			command,
		);
	await act({ kind: "scope", steps: list });
	await api.next();
	const plan = (await api.inspect(first.run)).state.plan;
	await act({
		kind: "grant",
		grant: {
			plan,
			contexts: list.map((x) => x.context),
			cap: 30,
			currency: "SIM",
			attempts: 1,
			corrections: 0,
			expires: Date.now() + 600000,
		},
	});
	await api.close();
	await writeFile(
		join(root, s.tenant, s.project, f.reference.digest),
		"broken",
	);
	const worker = await artwork(
		{ scope: s, root, setup },
		{
			fault: () => "lost",
			async checkpoint(p, c) {
				if (p === "submit") calls.push(c);
			},
		},
	);
	try {
		for (let n = 0; n < 6 && (await worker.next()); n++) {}
		const after = await worker.inspect(first.run);
		assert.deepEqual(calls, [list[2].context]);
		assert.deepEqual(
			after.state.steps.map((x) => x.status),
			["blocked", "blocked", "unknown"],
		);
		assert.equal(after.budget.held, 10);
		await writeFile(
			join(root, s.tenant, s.project, f.reference.digest),
			f.image,
		);
		const backup = await client.begin(
			"isolation level repeatable read",
			async (tx) => {
				await setup(tx);
				return exportProject(tx, s, root);
			},
		);
		const target = await fixture(t, s);
		t.after(async () => {
			await client.end();
		});
		const dir = join(root, "copy");
		await client.begin(async (tx) => {
			await target.setup(tx);
			await restoreProject(tx, s, dir, backup.archive, backup.digest);
		});
		const copy = await artwork({ scope: s, root: dir, setup: target.setup });
		try {
			await assert.rejects(copy.start(key, revision), /Inactive/);
			await target.run(s, async (tx) => {
				assert.equal((await tx`select * from artwork_run`).length, 0);
				assert.equal(
					(
						await tx`select * from artwork_history where evidence->'attempt'->>'status'='unknown'`
					).length,
					1,
				);
			});
		} finally {
			await copy.close();
		}
	} finally {
		await worker.close();
	}
});
