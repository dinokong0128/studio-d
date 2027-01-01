import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { tideglass } from "../../packages/infrastructure/tideglass.ts";
import { sample } from "../../packages/infrastructure/artwork-simulation.ts";
import { contexts, sha } from "@studio/infrastructure";
import { artwork } from "../../packages/infrastructure/artwork.ts";
import { server } from "./server.ts";

test("repair an identity, isolate stale style, and submit only the exact grant", async (t) => {
	const { s, setup, root, run, shot, revision, image } = await tideglass(t);
	const { unit, continuity, moment } = shot;
	const [row] = await run(
		s,
		(tx) =>
			tx`select event_id from effective_revision where revision_id=${revision}`,
	);
	let active = true;
	const calls: string[] = [];
	let intervene: (() => Promise<void>) | undefined;
	const service = await artwork(
		{
			scope: s,
			async setup(tx) {
				await setup(tx);
				if (
					intervene &&
					(await tx`show transaction_read_only`)[0].transaction_read_only ===
						"off"
				) {
					const runOnce = intervene;
					intervene = undefined;
					await runOnce();
				}
			},
			root,
			active: () => active,
		},
		{
			async checkpoint(phase, id) {
				if (phase === "submit") calls.push(id);
			},
		},
	);
	const token = uuid();
	const app = await server(
		async () => {},
		new Map([
			[
				token,
				{
					service,
					scope: s,
					setup,
					board: "main",
					continuity,
					source: "local",
					authorRoot: root,
					active: () => active,
				},
			],
		]),
	);
	try {
		function submit(action: object) {
			return app.inject({
				method: "POST",
				url: "/planner/studio",
				headers: { authorization: `Bearer ${token}` },
				payload: {
					action,
					project: s.project,
					unit,
					revision,
					event: row.event_id,
				},
			});
		}
		async function send(action: object, status = 200) {
			const r = await submit(action);
			assert.equal(r.statusCode, status, JSON.stringify([action, r.body]));
			return r.json();
		}
		const read = () => send({ kind: "read" });
		const style = uuid(),
			output = uuid(),
			identity = uuid();
		const profile = (
			entity: string,
			name: string,
			value: object,
			parent: string | null = null,
		) => ({ kind: "profile", entity, name, value, parent });
		await send(
			profile(style, "Ink", { type: "style", direction: "black ink" }),
		);
		await send(profile(output, "Tile", { type: "output", size: 512 }));
		// Header-only uploads must not fill a placeholder or create a revision.
		await send(profile(identity, "Keeper", { type: "reference" }));
		await send(
			profile(identity, "Keeper", {
				type: "reference",
				png: image.subarray(0, 33).toString("base64"),
			}),
			409,
		);
		const pilot = uuid(),
			badge = sample(32, "deac34");
		await send(
			profile(pilot, "Pilot", {
				type: "reference",
				png: badge.toString("base64"),
			}),
		);
		const key = uuid();
		const before = await read();
		const pins = [style, output, identity, pilot].map(
			(id) =>
				before.profiles.find((p: { entity: string }) => p.entity === id)
					.revision,
		);
		const spec = {
			kind: "shot",
			shot: key,
			paragraph: 0,
			moment,
			intent: "The keeper",
			style,
			output,
			references: [identity, pilot],
			pins,
		};
		const creates = await Promise.all([submit(spec), submit(spec)]);
		assert.deepEqual(creates.map((r) => r.statusCode).sort(), [200, 409]);
		await send({ ...spec, intent: "Changed retry" }, 409);
		const recorded = (await read()).shots.filter(
			(x: { id: string }) => x.id === key,
		);
		assert.equal(recorded.length, 1);
		assert.equal(recorded[0].intent, spec.intent);
		const current = async () =>
			(await read()).shots.find((x: { id: string }) => x.id === key);
		assert.equal((await current()).ready, false);
		await send(
			profile(identity, "Keeper", {
				type: "reference",
				png: image.toString("base64"),
			}),
		);
		async function pin() {
			const x = await current();
			await send({
				kind: "pin",
				previous: x.context,
				shot: key,
				expected: x.expected,
			});
			return current();
		}
		const saved = await pin();
		assert.equal(saved.ready, true);
		const edit = profile(
			style,
			"Ink",
			{ type: "style", direction: "sepia" },
			pins[0],
		);
		// Change only the bytes after the API snapshot (and any replan preview),
		// just before the workflow acquires its write lock. No epoch changes.
		async function drift(action: object) {
			const path = join(root, s.tenant, s.project, sha(badge));
			const prior = (await read()).workflow;
			intervene = () => writeFile(path, image);
			try {
				await send(action, 409);
				assert.equal(intervene, undefined);
			} finally {
				intervene = undefined;
				await writeFile(path, badge);
			}
			assert.deepEqual((await read()).workflow, prior);
			assert.deepEqual(calls, []);
			if (prior) assert.equal(prior.budget.held + prior.budget.spent, 0);
		}
		const begin = {
			kind: "start",
			key: uuid(),
			steps: [
				{ context: saved.context, route: "compact", requires: [], omit: [] },
			],
		};
		await drift(begin);
		// A competing tab can pin the same bytes under a different context
		// without changing the project epoch. Only the newest pin may start.
		const newest = uuid();
		intervene = () =>
			run(s, async (tx) => {
				const ctx = await contexts(tx, s, root);
				assert.ok(
					(await ctx.queue(newest, (await ctx.history(saved.context)).shot))
						.manifest,
				);
			});
		await send(begin, 409);
		assert.equal(intervene, undefined);
		assert.equal((await read()).workflow, null);
		assert.deepEqual(calls, []);
		begin.steps[0].context = newest;
		const start = await send(begin);
		assert.deepEqual(await send(begin), start);
		await service.next();
		const first = (await read()).workflow;
		const approve = (w: typeof first) => ({
			kind: "approvePlan",
			key: uuid(),
			run: start.run,
			version: w.version,
			plan: w.plan,
			contexts: [w.steps[0].context],
		});
		await send(edit);
		await send(edit, 409);
		await send(approve(first), 409);
		const changed = await current();
		assert.ok(changed.changes.includes("style version changed"));
		assert.equal(changed.inputs[0].revision, pins[0]);
		let updated = await pin();
		const scopeChange = {
			kind: "scope",
			key: uuid(),
			run: start.run,
			version: first.version,
			steps: [
				{ context: updated.context, route: "compact", requires: [], omit: [] },
			],
		};
		await drift(scopeChange);
		await send(scopeChange);
		await service.next();
		const second = (await read()).workflow;
		const approval = approve(second);
		const result = await send(approval);
		await send({ ...approval, key: uuid() }, 409);
		for (const expires of [Date.now() - 1000, Date.now() + 720000]) {
			await send(
				{
					...approval,
					kind: "simulate",
					version: result.version,
					key: uuid(),
					expires,
				},
				409,
			);
		}
		const rejected = (await read()).workflow;
		assert.equal(rejected.version, result.version);
		assert.equal(rejected.grant, undefined);
		assert.equal(rejected.budget.spent + rejected.budget.held, 0);
		assert.deepEqual(calls, []);
		await send({
			...approval,
			kind: "simulate",
			version: result.version,
			key: uuid(),
			expires: Date.now() + 60000,
		});
		// A correction after the grant must stop the old delivery. Even the
		// same bytes with a new claim revision require another human decision.
		const earlier = updated.context;
		const identityPin = updated.inputs.find(
			(x: { entity: string }) => x.entity === identity,
		).revision;
		await send(
			profile(
				identity,
				"Keeper",
				{ type: "reference", png: image.toString("base64") },
				identityPin,
			),
		);
		await service.next();
		const blocked = (await read()).workflow;
		assert.equal(blocked.steps[0].status, "blocked");
		assert.deepEqual(calls, []);
		assert.equal(blocked.budget.spent + blocked.budget.held, 0);
		updated = await pin();
		const replan = {
			kind: "replan",
			key: uuid(),
			run: start.run,
			version: blocked.version,
			replacements: [{ context: earlier, next: updated.context }],
		};
		await drift(replan);
		const competing = [replan, { ...replan, key: uuid() }];
		const contenders = await Promise.all(competing.map(submit));
		assert.deepEqual(contenders.map((r) => r.statusCode).sort(), [200, 409]);
		const winner = contenders.findIndex((r) => r.statusCode === 200);
		// Retrying after a lost response returns the first receipt even though
		// that step is no longer blocked.
		assert.deepEqual(await send(competing[winner]), contenders[winner].json());
		const fresh = (await read()).workflow;
		assert.equal(fresh.version, blocked.version + 1);
		assert.equal(fresh.steps[0].context, updated.context);
		assert.deepEqual(calls, []);
		assert.equal(fresh.approval, undefined);
		assert.equal(fresh.grant, undefined);
		await send({ ...approval, key: uuid(), version: fresh.version }, 409);
		const replacement = approve(fresh);
		const next = await send(replacement);
		await send({
			...replacement,
			kind: "simulate",
			key: uuid(),
			version: next.version,
			expires: Date.now() + 60000,
		});
		for (let i = 0; i < 6 && (await service.next()); i++) {}
		assert.equal(calls.length, 1);
		const done = (await read()).workflow;
		assert.equal(done.steps[0].status, "review");
		assert.equal(done.budget.spent, 7);
		const { history } = await service.inspect(start.run);
		const admitted = history.filter((x) => x.kind === "admitted");
		assert.equal(admitted.length, 1);
		const request = admitted[0].evidence.request;
		assert.equal(request.model, "compact/1");
		assert.equal(request.task.context, updated.context);
		assert.equal(request.context.output.width, 512);
		assert.equal(request.context.sources[0].quote, "At the lighthouse");
		assert.deepEqual(
			request.references.map((r: { entity: string; digest: string }) => [
				r.entity,
				r.digest,
			]),
			[
				[identity, sha(image)],
				[pilot, sha(badge)],
			],
		);
		assert.equal(
			request.references[0].pin.revision,
			updated.inputs.find((x: { entity: string }) => x.entity === identity)
				.revision,
		);
		assert.equal(
			request.context.constraints[0].pin.revision,
			updated.inputs[0].revision,
		);
		const candidate = done.steps[0].candidate;
		async function view(digest: string, project = s.project) {
			return app.inject({
				method: "POST",
				url: "/planner/image",
				headers: { authorization: `Bearer ${token}` },
				payload: {
					project,
					context: updated.context,
					digest,
					target: {
						kind: "candidate",
						candidate: candidate.id,
						run: start.run,
					},
				},
			});
		}
		assert.equal(
			sha((await view(candidate.digest)).rawPayload),
			candidate.digest,
		);
		assert.equal((await view(sha(image))).statusCode, 409);
		assert.equal((await view(candidate.digest, uuid())).statusCode, 403);
		active = false;
		assert.equal((await view(candidate.digest)).statusCode, 403);
		await send({ kind: "read" }, 403);
	} finally {
		await app.close();
		await service.close();
	}
});
