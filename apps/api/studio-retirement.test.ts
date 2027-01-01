import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { tideglass } from "../../packages/infrastructure/tideglass.ts";
import { artwork } from "../../packages/infrastructure/artwork.ts";
import { manuscripts, PlannerConflict } from "@studio/infrastructure";
import { Denied, planning } from "./planning.ts";
import type { Query } from "./studio.ts";

test("retire only empty identities against the reviewed impacts, then replace one requirement", async (t) => {
	const { s, setup, root, run, shot, revision, image } = await tideglass(t);
	const { unit, continuity, moment } = shot;
	const [source] = await run(
		s,
		(tx) =>
			tx`select event_id from effective_revision where revision_id=${revision}`,
	);
	let active = true;
	const service = await artwork({ scope: s, setup, root });
	t.after(() => service.close());
	const g = {
		scope: s,
		service,
		setup,
		board: "main",
		continuity,
		source: "local" as const,
		authorRoot: root,
		active: () => active,
	};
	const plan = planning(g, s.project);
	const send = (action: Query["action"]) =>
		plan.studio({
			action,
			project: s.project,
			unit,
			revision,
			event: source.event_id,
		});
	async function read() {
		const result = await send({ kind: "read" });
		assert.ok("profiles" in result);
		return result;
	}
	const style = uuid(),
		output = uuid(),
		empty = uuid(),
		valid = uuid();
	const reference = (
		entity: string,
		name: string,
		upload = false,
		parent: string | null = null,
	) =>
		send({
			kind: "profile",
			entity,
			name,
			parent,
			value: {
				type: "reference",
				png: upload ? image.toString("base64") : undefined,
			},
		});
	await send({
		kind: "profile",
		entity: style,
		name: "Ink",
		parent: null,
		value: { type: "style", direction: "indigo" },
	});
	await send({
		kind: "profile",
		entity: output,
		name: "Square",
		parent: null,
		value: { type: "output", size: 512 },
	});
	await reference(empty, "Old");
	await reference(valid, "New", true);
	const profile = async (entity: string) => {
		const row = (await read()).profiles.find((p) => p.entity === entity);
		assert.ok(row);
		return row;
	};
	const retire = async (entity: string) => {
		const expected = (await profile(entity)).retirement;
		assert.ok(expected);
		return { kind: "retire" as const, entity, expected };
	};
	const early = await retire(empty);
	const pins = [
		(await profile(style)).revision,
		(await profile(output)).revision,
	];
	const spec = {
		kind: "shot" as const,
		shot: uuid(),
		intent: "At the pier",
		paragraph: 0,
		moment,
		style,
		output,
		references: [empty],
		pins: [...pins, null],
	};
	await send(spec);
	await assert.rejects(send(early), PlannerConflict);
	const old = await retire(empty);
	await send({ ...spec, shot: uuid() });
	await assert.rejects(send(old), PlannerConflict);
	const reviewed = await retire(empty);
	const before = await read();
	assert.equal(before.impacts.filter((i) => i.entity === empty).length, 2);
	const original = before.shots.find((x) => x.id === spec.shot);
	assert.ok(original);
	active = false;
	await assert.rejects(send(reviewed), Denied);
	active = true;
	assert.throws(() => planning(g, uuid()), Denied);
	await assert.rejects(send({ ...reviewed, entity: valid }), PlannerConflict);
	await send(reviewed);
	assert.ok((await profile(empty)).retired);
	await assert.rejects(send(reviewed), PlannerConflict);
	await assert.rejects(reference(empty, "Old", true), PlannerConflict);
	await assert.rejects(send({ ...spec, shot: uuid() }), PlannerConflict);
	const target = await profile(valid);
	assert.ok(target.approval && target.revision);
	const replace = {
		kind: "replaceReference" as const,
		shot: spec.shot,
		retired: empty,
		decision: original.decision,
		replacement: valid,
		approval: target.approval,
	};
	await reference(valid, "New", true, target.revision);
	await assert.rejects(send(replace), PlannerConflict);
	const approval = (await profile(valid)).approval;
	assert.ok(approval);
	await send({ ...replace, approval });
	await assert.rejects(send({ ...replace, approval }), PlannerConflict);
	const after = await read();
	const updated = after.shots.find((x) => x.id === spec.shot);
	assert.ok(updated?.expected);
	assert.equal(updated.context, null);
	assert.deepEqual(
		updated.needs.map((n) => n.entity),
		[style, output, valid],
	);
	assert.deepEqual(
		after.shots.filter((x) => x.id !== spec.shot),
		before.shots.filter((x) => x.id !== spec.shot),
	);
	assert.equal(after.impacts.filter((i) => i.entity === empty).length, 1);
	await send({
		kind: "pin",
		shot: spec.shot,
		previous: null,
		expected: updated.expected,
	});
	assert.ok((await read()).shots.find((x) => x.id === spec.shot)?.ready);
	const [history] = await run(
		s,
		(tx) =>
			tx`select r.body->'value'->'participants' participants from revision r join approval_event e on r.id=e.revision_id where e.id=${original.decision}`,
	);
	assert.deepEqual(history.participants, [empty]);

	// Serialize competing upload and retirement. Only one action may commit.
	const race = uuid();
	await reference(race, "Concurrent");
	const request = await retire(race);
	const results = await Promise.allSettled([
		reference(race, "Concurrent", true),
		send(request),
	]);
	assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
	const winner = await profile(race);
	assert.notEqual(winner.retired, !!winner.revision);
	// A revoked reference is not an unfilled placeholder.
	const revoke = uuid();
	await reference(revoke, "Revoked");
	const stale = await retire(revoke);
	await reference(revoke, "Revoked", true);
	const current = await profile(revoke);
	await run(s, async (tx) => {
		assert.ok(current.revision && current.approval);
		await (await manuscripts(tx, s)).recordDecision(
			current.revision,
			"revoke",
			current.approval,
			"withdrawn",
			"claim",
		);
	});
	assert.equal((await profile(revoke)).retirement, null);
	await assert.rejects(send(stale), PlannerConflict);
	assert.equal((await read()).workflow, null);

	await t.test(
		"Studio commands cannot inherit weaker gates from a legacy run",
		async () => {
			const legacy = await service.start(uuid(), revision);
			await assert.rejects(
				send({
					kind: "scope",
					key: uuid(),
					...legacy,
					steps: [
						{ context: uuid(), route: "compact", requires: [], omit: [] },
					],
				}),
				PlannerConflict,
			);
			assert.equal((await service.inspect(legacy.run)).version, legacy.version);
		},
	);
});
