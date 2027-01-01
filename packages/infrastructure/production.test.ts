import test, { after } from "node:test";
import { client } from "./index.ts";
import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { artwork } from "./artwork.ts";
import { tideglass } from "./tideglass.ts";
import { knowledge } from "./knowledge.ts";
import { manuscripts } from "./manuscript.ts";
import { contexts, shotRequirements } from "./context.ts";
import { sha } from "./blobs.ts";
import { verifyPatch } from "./production.ts";
import { sample } from "./artwork-simulation.ts";
import {
	driveDestination,
	putVerified,
	type Destination,
} from "./edition-store.ts";

after(() => client.end());

test("ten-shot studio: separate pilot, locked batch, exact repair, selection, resumable approval and archive", async (t) => {
	const f = await tideglass(t, true);
	const { s, root, setup, run, revision, independent } = f;
	const list = Array.from({ length: 10 }, () => uuid());
	const steps = list.map((context, i) => ({
		context,
		route: "compact",
		omit: [],
		requires: i === 9 ? [list[0]] : [],
	}));
	const event = await run(s, async (tx) => {
		const k = await knowledge(tx, s, independent.continuity),
			repo = await manuscripts(tx, s);
		const event = (await repo.effective(f.file.artifact, "manuscript"))
			?.event_id;
		const ctx = await contexts(tx, s, root);
		for (const [i, context] of list.entries()) {
			const spec = {
				...(i === 0 ? f.shot : independent),
				id: uuid(),
				intent: `scene ${i}`,
			};
			const claim = uuid();
			await k.identify(claim, {
				subject: { unit: spec.unit },
				unit: spec.unit,
				predicate: `shot/${spec.id}`,
				object: null,
			});
			const policy = await k.propose(
				claim,
				{
					...f.statement,
					evidence: revision,
					value: shotRequirements(spec, event),
				},
				null,
			);
			await repo.recordDecision(
				policy.id,
				"approve",
				null,
				"synthetic shot",
				"claim",
			);
			assert.ok((await ctx.queue(context, spec)).manifest);
		}
		return event;
	});
	const calls: string[] = [];
	const files = new Map<string, Buffer>();
	const replacementIds = new Map<string, string>();
	let fail = true,
		active = true;
	const destination: Destination = {
		id: "private fixture",
		async read(key) {
			const bytes = files.get(key);
			return bytes ? { id: replacementIds.get(key) ?? key, bytes } : null;
		},
		async create(key, bytes) {
			assert.ok(!files.has(key));
			files.set(key, Buffer.from(bytes));
			if (fail && files.size === 7) throw Error("lost acknowledgement");
		},
	};
	const session = { scope: s, root, setup, active: () => active };
	const deliveries: string[][] = [];
	const lab = {
		inspectSubmission(
			id: string,
			parts: ReadonlyArray<{ role: string; digest: string; bytes: Buffer }>,
		) {
			assert.equal(id, list[deliveries.length]);
			for (const part of parts) assert.equal(sha(part.bytes), part.digest);
			deliveries.push(parts.map((p) => `${p.role}/${p.digest}`));
		},
		destination,
		async checkpoint(phase: string, id: string) {
			if (phase === "submit") calls.push(id);
		},
	};
	let api = await artwork(session, lab);
	t.after(() => api.close());
	const { run: key } = await api.startStudio(uuid(), revision, event, steps);
	const read = () => api.inspect(key);
	const control = async (input: unknown) =>
		api.control(uuid(), key, (await read()).version, input);
	const act = async (input: unknown) =>
		api.production(uuid(), key, (await read()).version, input);
	const drain = async () => {
		for (let n = 0; n < 40 && (await api.next()); n++) {}
	};
	await drain();
	const plan = (await read()).state.plan;
	await control({ kind: "approvePlan", plan, contexts: list });
	const grant = {
		plan,
		contexts: list,
		currency: "SIM",
		attempts: 1,
		corrections: 0,
		cap: 100,
		expires: Date.now() + 590000,
	};
	await assert.rejects(control({ kind: "grant", grant }));
	await assert.rejects(
		control({ kind: "grant", grant: { ...grant, pilot: list[9], cap: 10 } }),
	);
	await control({
		kind: "grant",
		grant: { ...grant, pilot: list[0], cap: 10 },
	});
	await drain();
	assert.deepEqual(calls, [list[0]]);
	const choose = async (i: number, n = 0) => {
		const a = (await read()).state.steps[i].attempts[n];
		assert.ok(a?.candidate && a.qa);
		return {
			context: list[i],
			candidate: a.candidate.id,
			digest: a.candidate.digest,
		};
	};
	const pilot = await choose(0);
	await assert.rejects(
		act({ kind: "lockStyle", ...pilot, plan, digest: sha("wrong") }),
	);
	await act({ kind: "lockStyle", ...pilot, plan });
	const locked = await read();
	assert.equal(locked.state.steps[0].selected, undefined);
	await assert.rejects(
		act({ kind: "approveSet", expected: locked.reviewDigest }),
	);
	await assert.rejects(
		control({ kind: "grant", grant: { ...grant, lock: uuid() } }),
	);
	await control({
		kind: "grant",
		grant: { ...grant, lock: locked.state.style?.decision },
	});
	await drain();
	assert.equal(calls.length, 9);
	assert.equal((await read()).state.steps[9].status, "waiting");
	await control({ kind: "select", choices: [pilot] });
	await drain();
	assert.deepEqual(calls, list);
	assert.equal(deliveries.length, 10);
	for (const parts of deliveries.slice(1))
		assert.equal(parts[0], `pilot-style/${pilot.digest}`);
	const base = await choose(6);
	const letter = {
		kind: "letter",
		...base,
		layer: {
			text: "Héllo & <Rain>",
			speaker: "Keeper",
			italic: true,
			x: 50,
			y: 65,
		},
	};
	const cmd = uuid(),
		version = (await read()).version;
	const receipt = await api.production(cmd, key, version, letter);
	await api.close();
	api = await artwork(session, lab);
	assert.deepEqual(await api.production(cmd, key, version, letter), receipt);
	const child = await choose(6, 1);
	assert.notEqual(child.digest, base.digest);
	assert.equal((await read()).state.steps[6].attempts.length, 2);
	await control({ kind: "select", choices: [base] });
	const old = await read();
	await control({ kind: "select", choices: [child] });
	await assert.rejects(
		api.production(uuid(), key, old.version, {
			kind: "approveSet",
			expected: old.reviewDigest,
		}),
	);
	const others = await Promise.all([1, 2, 3, 4, 5, 7, 9].map((i) => choose(i)));
	await assert.rejects(
		control({ kind: "select", choices: [{ context: list[8], exclude: true }] }),
	);
	await control({
		kind: "select",
		choices: [
			...others,
			{ context: list[8], exclude: true, reason: "Repeated scene" },
		],
	});
	const final = await read();
	assert.equal(final.budget.spent, 70);
	assert.equal(final.budget.held, 0);
	assert.equal(calls.length, 10);
	const approval = uuid(),
		approve = { kind: "approveSet", expected: final.reviewDigest };
	await assert.rejects(act({ ...approve, expected: old.reviewDigest }));
	const approved = await api.production(approval, key, final.version, approve);
	assert.deepEqual(
		await api.production(approval, key, final.version, approve),
		approved,
	);
	assert.equal(files.size, 0);
	await assert.rejects(control({ kind: "archive" }));
	const archive = {
		kind: "archiveSet",
		approval,
		expected: final.reviewDigest,
	};
	active = false;
	await assert.rejects(api.production(uuid(), key, approved.version, archive));
	active = true;
	await act(archive);
	const partial = (await read()).state.edition;
	assert.ok(partial?.issue);
	assert.equal(Object.keys(partial.verified).length, 6);
	assert.equal(files.size, 7);
	fail = false;
	const second = [...files.keys()][1];
	const savedSecond = files.get(second);
	assert.ok(savedSecond);
	const original = Buffer.from(savedSecond);
	files.set(second, Buffer.from("corrupt"));
	await act(archive);
	const tampered = (await read()).state.edition;
	assert.ok(tampered?.issue && tampered.identities && tampered.rechecked);
	assert.equal(tampered.manifest, undefined);
	assert.equal(Object.keys(tampered.identities).length, 6);
	assert.equal(Object.keys(tampered.verified).length, 5);
	assert.equal(Object.keys(tampered.rechecked).length, 1);
	assert.equal(tampered.verified[second], undefined);
	assert.equal(files.size, 7);
	files.delete(second);
	await act(archive);
	const missing = (await read()).state.edition;
	assert.ok(missing?.identities);
	assert.equal(missing.verified[second], undefined);
	assert.equal(missing.identities[second], second);
	assert.equal(files.has(second), false);
	files.set(second, original);
	replacementIds.set(second, "different-destination-identity");
	await act(archive);
	const replaced = (await read()).state.edition;
	assert.ok(replaced?.issue && replaced.identities);
	assert.equal(replaced.verified[second], undefined);
	assert.equal(replaced.identities[second], second);
	assert.equal(files.size, 7);
	replacementIds.delete(second);
	await act(archive);
	const completed = await read();
	assert.ok(completed.state.edition?.manifest);
	const last = [...files.keys()].at(-1) ?? "";
	assert.ok(last.endsWith("-manifest.json"));
	const manifest = files.get(last);
	assert.ok(manifest);
	assert.equal(sha(manifest), completed.state.archive);
	assert.equal(
		[...files.keys()].filter((k) => k.includes("-final-")).length,
		9,
	);
	const first = [...files.keys()][0];
	files.set(first, Buffer.from("corrupt"));
	await act(archive);
	assert.equal((await read()).state.archive, undefined);
	assert.equal(files.get(first)?.toString(), "corrupt");
	files.delete(first);
	await act(archive);
	assert.equal(
		files.has(first),
		false,
		"a lost verified object cannot be silently replaced",
	);
	await act({ kind: "reopenSet", approval });
	assert.equal((await read()).state.priorEdition?.id, approval);
	assert.equal(calls.length, 10);
});
test("hard lock compares normalized pixels, including alpha, outside the edit", async () => {
	const a = sample(16, "112233"),
		b = sample(16, "223344");
	await assert.rejects(verifyPatch(a, b, Buffer.alloc(256)), /Protected/);
	assert.equal(await verifyPatch(a, b, Buffer.alloc(256, 255)), 256);
});

test("Drive contract checks private parent, unique identity and downloaded bytes", async () => {
	const project = uuid(),
		name = project + "-manifest.json",
		bytes = Buffer.from("{}");
	const entry = {
		name,
		mime: "application/json" as const,
		digest: sha(bytes),
		size: bytes.length,
	};
	let saved:
		| Parameters<Parameters<typeof driveDestination>[1]["create"]>[0]
		| undefined;
	let duplicate = false,
		creates = 0;
	const store = driveDestination(project, {
		id: "private",
		async list() {
			return saved ? (duplicate ? [saved, saved] : [saved]) : [];
		},
		async reserve() {
			return "reserved";
		},
		async create(file) {
			saved = file;
			creates++;
			throw Error("response lost");
		},
		async download() {
			return bytes;
		},
	});
	await assert.rejects(putVerified(store, entry, bytes), /response lost/);
	assert.equal(await putVerified(store, entry, bytes), "reserved");
	assert.equal(creates, 1);
	await assert.rejects(putVerified(store, entry, bytes, "other"));
	await assert.rejects(store.read("other-manifest.json"));
	duplicate = true;
	await assert.rejects(store.read(name));
	duplicate = false;
	assert.ok(saved);
	saved.parents = ["different"];
	await assert.rejects(store.read(name));
	saved.parents = ["private"];
	bytes[0] = 0;
	await assert.rejects(store.read(name), /changed/);
});

test("workspace access ends after acceptance: preserve uncertainty and never resubmit", async (t) => {
	const f = await tideglass(t, true);
	const { s, root, revision, setup, run, shot } = f,
		context = uuid();
	await run(s, async (tx) =>
		assert.ok(
			(await (await contexts(tx, s, root)).queue(context, shot)).manifest,
		),
	);
	let active = true,
		calls = 0;
	const api = await artwork(
		{ scope: s, setup, root, active: () => active },
		{
			async checkpoint(phase) {
				if (phase === "submit") calls++;
				if (phase === "accepted") active = false;
			},
		},
	);
	t.after(() => api.close());
	const { run: key } = await api.start(uuid(), revision, [
		{ context, route: "compact", omit: [], requires: [] },
	]);
	const read = () => api.inspect(key);
	await api.next();
	const r = await read();
	await api.control(uuid(), key, r.version, {
		kind: "grant",
		grant: {
			plan: r.state.plan,
			contexts: [context],
			currency: "SIM",
			cap: 20,
			attempts: 2,
			corrections: 0,
			expires: Date.now() + 600000,
		},
	});
	await assert.rejects(api.next(), /Denied/);
	await assert.rejects(read(), /Denied/);
	assert.equal(calls, 1);
	active = true;
	const held = await read();
	assert.equal(held.budget.held, 10);
	assert.equal(held.state.steps[0].attempts[0].candidate, undefined);
	await run(s, async (tx) => {
		await tx`update artwork_run set state=jsonb_set(state,'{steps,0,until}','0') where id=${key}`;
	});
	await api.recover(key);
	await api.recover(key);
	for (let n = 0; n < 5 && (await api.next()); n++) {}
	const latest = await read();
	assert.equal(latest.state.steps[0].status, "unknown");
	assert.equal(latest.budget.held, 10);
	assert.equal(latest.budget.spent, 0);
	assert.equal(calls, 1);
});
