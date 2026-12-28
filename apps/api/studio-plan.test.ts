import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { tideglass } from "../../packages/infrastructure/tideglass.ts";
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
	const service = await artwork(
		{ scope: s, setup, root, active: () => active },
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
		async function send(action: object, status = 200) {
			const r = await app.inject({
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
		await send(profile(identity, "Keeper", { type: "reference" }));
		const key = uuid();
		const before = await read();
		const pins = [style, output, identity].map(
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
			references: [identity],
			pins,
		};
		await send(spec);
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
		const start = await send({
			kind: "start",
			key: uuid(),
			steps: [
				{ context: saved.context, route: "compact", requires: [], omit: [] },
			],
		});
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
		const updated = await pin();
		await send({
			kind: "scope",
			key: uuid(),
			run: start.run,
			version: first.version,
			steps: [
				{ context: updated.context, route: "compact", requires: [], omit: [] },
			],
		});
		await service.next();
		const second = (await read()).workflow;
		const approval = approve(second);
		const result = await send(approval);
		await send({ ...approval, key: uuid() }, 409);
		assert.deepEqual(calls, []);
		await send({
			...approval,
			kind: "simulate",
			version: result.version,
			key: uuid(),
			expires: Date.now() + 60000,
		});
		for (let i = 0; i < 6 && (await service.next()); i++) {}
		assert.equal(calls.length, 1);
		const done = (await read()).workflow;
		assert.equal(done.steps[0].status, "review");
		assert.equal(done.budget.spent, 7);
		active = false;
		await send({ kind: "read" }, 403);
	} finally {
		await app.close();
		await service.close();
	}
});
