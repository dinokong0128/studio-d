import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tideglass } from "../../packages/infrastructure/tideglass.ts";
import { artwork } from "../../packages/infrastructure/artwork.ts";
import { contexts, knowledge, manuscripts } from "@studio/infrastructure";
import { artworkGateway } from "./artwork.ts";

test("private evidence, distinct decisions and dependency-complete approval", async (t) => {
	const {
		s,
		setup,
		root,
		run,
		revision,
		shot,
		independent,
		reference,
		image,
		portrait,
		statement,
		ref,
	} = await tideglass(t);
	const a = uuid(),
		b = uuid();
	const event = await run(s, async (tx) => {
		const ctx = await contexts(tx, s, root);
		await ctx.queue(b, independent);
		const { manifest } = await ctx.queue(a, shot);
		assert.ok(manifest);
		return manifest.source.event;
	});
	let active = true;
	const calls: string[] = [];
	const service = await artwork(
		{ scope: s, setup, root },
		{
			async checkpoint(phase, id) {
				if (phase === "submit") calls.push(id);
			},
		},
	);
	const token = uuid(),
		project = s.project;
	const reads = t.mock.method(service, "referenceBytes");
	const { app } = artworkGateway(service, {
		project,
		token,
		active: () => active,
		confirm: async () => false,
	});
	try {
		const payload = {
			context: a,
			project,
			digest: reference.digest,
			target: { kind: "reference", revision: ref.id },
		};
		const fetch = (body = payload, auth = token) =>
			app.inject({
				method: "POST",
				url: "/artwork/image",
				payload: body,
				headers: { authorization: `Bearer ${auth}` },
			});
		assert.equal((await fetch(payload, uuid())).statusCode, 403);
		assert.equal(
			(await fetch({ ...payload, project: uuid() })).statusCode,
			403,
		);
		assert.equal(reads.mock.callCount(), 0);
		assert.equal((await fetch({ ...payload, context: b })).statusCode, 409);
		const res = await fetch();
		assert.equal(res.headers["content-type"], "image/png");
		assert.match(String(res.headers["cache-control"]), /no-store/);
		assert.deepEqual(res.rawPayload, image);
		active = false;
		assert.equal((await fetch()).statusCode, 403);
		active = true;
		const steps = [a, b].map((context) => ({
			context,
			omit: [],
			route: "compact",
			requires: context === a ? [b] : [],
		}));
		await assert.rejects(service.startStudio(uuid(), revision, uuid(), steps));
		const { run: key } = await service.startStudio(
			uuid(),
			revision,
			event,
			steps,
		);
		await service.next();
		const {
			version,
			state: { plan },
		} = await service.inspect(key);
		const approval = { kind: "approvePlan", plan, contexts: [a, b] };
		const grant = {
			kind: "grant",
			grant: {
				plan,
				contexts: [a, b],
				currency: "SIM",
				cap: 20,
				corrections: 0,
				attempts: 1,
				expires: Date.now() + 60000,
			},
		};
		const act = (input: unknown, v = version, id = uuid()) =>
			service.control(id, key, v, input);
		await assert.rejects(act(grant));
		await assert.rejects(act({ ...approval, contexts: [a] }));
		const cmd = uuid();
		const approved = await act(approval, version, cmd);
		assert.deepEqual(await act(approval, version, cmd), approved);
		await assert.rejects(act(approval));
		assert.equal(await service.next(), false);
		const file = join(root, s.tenant, s.project, reference.digest);
		await writeFile(file, "corrupt");
		assert.equal((await fetch()).statusCode, 409);
		await assert.rejects(act(grant, approved.version));
		await writeFile(file, image);
		await run(s, async (tx) => {
			const k = await knowledge(tx, s, shot.continuity);
			const updated = await k.propose(
				portrait,
				{ ...statement, value: reference },
				ref,
			);
			await (await manuscripts(tx, s)).recordDecision(
				updated.id,
				"approve",
				null,
				"correction",
				"claim",
			);
		});
		assert.equal((await fetch()).statusCode, 409);
		await assert.rejects(act(approval, approved.version));
		await assert.rejects(act(grant, approved.version));
		assert.equal((await service.inspect(key)).version, approved.version);
		assert.deepEqual(calls, []);
	} finally {
		await app.close();
		await service.close();
	}
});
