import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	archiveLimit,
	client,
	manuscripts,
	PlannerConflict,
} from "@studio/infrastructure";
import {
	createProject,
	backupProject,
	openProject,
} from "../../packages/infrastructure/local-project.ts";
import { planning, Denied, type Grant } from "./planning.ts";
import { server } from "./server.ts";
import type { AuthorCommand } from "@studio/contracts";
import { randomUUID as uuid } from "node:crypto";

type Change = AuthorCommand["change"];
// Tests act on the latest chapter unless they pass an earlier base.
type Draft<T> = T extends { base: string } ? Omit<T, "base"> : T;

test("DIN-90 · author, correct, prepare, recover and continue independently", async (t) => {
	const temp = await mkdtemp(join(tmpdir(), "studio-author-")),
		root = join(temp, "original");
	const stores: string[] = [];
	t.after(async () => {
		try {
			for (const schema of stores)
				await client.begin(async (tx) => {
					assert.match(schema, /^domain_[a-f0-9]{32}$/);
					await tx`drop schema ${tx(schema)} cascade`;
					await tx`drop role ${tx(schema)}`;
				});
		} finally {
			await client.end();
			await rm(temp, { recursive: true, force: true });
		}
	});
	const store = await createProject(root, { name: "North Window" });
	stores.push(store.schema);
	const project = store.scope.project;
	const grant: Grant = {
		scope: store.scope,
		continuity: store.continuity,
		board: "main",
		source: "local",
		setup: store.setup,
		authorRoot: root,
		active: () => true,
		confirm: async () => true,
	};
	const p = planning(grant, project);
	const q = { project, axis: "publication" as const, limit: "all" as const };
	const sheet = async (unit: string) => p.sheet(unit);
	const edit = async (change: Draft<Change>) => {
		const base =
			change.kind === "create" || (await sheet(change.unit)).draft?.base;
		return p.edit({ project, change: { base, ...change } as Change });
	};
	const create = {
		kind: "create" as const,
		title: "Tide",
		text: "Dawn\nRain on glass",
		synopsis: "Arrival",
		day: 2,
	};
	const first = { project, change: { ...create, unit: uuid() } };
	const app = await server(
		async () => {},
		new Map([
			["owner", grant],
			["external", { ...grant, source: "stdio" as const }],
		]),
	);
	t.after(() => app.close());
	const post = (token: string) =>
		app.inject({
			method: "POST",
			url: "/planner/edit",
			payload: first,
			headers: { authorization: `Bearer ${token}` },
		});
	assert.equal((await post("external")).statusCode, 403);
	const added = await post("owner");
	assert.equal(added.statusCode, 200, added.body);
	const unit = added.json().unit;
	assert.equal((await post("owner")).statusCode, 409);
	assert.throws(
		() => planning({ ...grant, authorRoot: undefined }, project).edit(first),
		Denied,
	);
	// A rejected correction must also roll back the proposed text and outline.
	const before = (await sheet(unit)).draft;
	assert.ok(before);
	await assert.rejects(
		edit({
			kind: "edit",
			unit,
			title: "Changed",
			synopsis: "Changed outline",
			text: "Changed manuscript",
			correction: { day: create.day, reason: "Already on this day" },
		}),
		PlannerConflict,
	);
	assert.deepEqual((await sheet(unit)).draft, before);
	// So must a failure after the new story day has been written.
	const schema = client(store.schema);
	const moments = async () =>
		(await client`select id from ${schema}.story_time order by id`).map(
			(x) => x.id,
		);
	const dated = await moments();
	const correct = {
		kind: "edit" as const,
		unit,
		title: "Tide",
		synopsis: "Corrected outline",
		text: "Corrected manuscript",
		correction: { day: 3, reason: "Storm moved" },
	};
	await client`alter table ${schema}.unit_time add constraint reject_correction check(version=1)`;
	await assert.rejects(edit(correct), /reject_correction/);
	await client`alter table ${schema}.unit_time drop constraint reject_correction`;
	assert.deepEqual((await sheet(unit)).draft, before);
	assert.deepEqual(await moments(), dated);
	// An accepted correction commits the text, outline and day together.
	await edit(correct);
	const after = (await sheet(unit)).draft;
	assert.ok(after);
	assert.deepEqual(
		[after.text, after.synopsis, after.day],
		[correct.text, correct.synopsis, 3],
	);
	// Correcting only the day adds no manuscript or outline revision.
	await edit({ ...correct, correction: { day: 2, reason: "Storm passed" } });
	const redated = (await sheet(unit)).draft;
	assert.deepEqual(
		[redated?.manuscript, redated?.plan, redated?.day],
		[after.manuscript, after.plan, 2],
	);
	// Restore the text that the shot steps below refer to.
	await edit({
		kind: "edit",
		unit,
		title: create.title,
		synopsis: create.synopsis,
		text: create.text,
	});
	const target = (await edit({ ...create, unit: uuid(), title: "Harbor" }))
		.unit;
	await edit({ kind: "line", unit, line: uuid(), name: "The coast" });
	const [line] = (await sheet(unit)).lines;
	await edit({
		kind: "membership",
		unit,
		line: line.id,
		active: false,
		reason: "Separate thread",
	});
	assert.equal((await sheet(unit)).lines[0].member, false);
	for (const active of [true, false]) {
		await edit({
			kind: "requires",
			unit,
			target,
			active,
			reason: "Plot changed",
		});
		assert.equal(
			(await sheet(unit)).units.find((u) => u.id === target)?.required,
			active,
		);
	}
	const approve = async () => {
		const d = (await sheet(unit)).draft;
		assert.ok(d);
		await edit({
			kind: "approve",
			unit,
			plan: d.plan,
			manuscript: d.manuscript,
		});
		return d.manuscript;
	};
	await approve();
	// A withdrawn approval can be given again.
	await client.begin(async (tx) => {
		await store.setup(tx);
		const repo = await manuscripts(tx, store.scope);
		for (const r of await tx`select e.revision_id,e.event_id,e.kind from effective_revision e
 join story_unit u on e.artifact_id in (u.plan_id,u.manuscript_id) where u.id=${unit}`)
			await repo.recordDecision(
				r.revision_id,
				"revoke",
				r.event_id,
				"Second thoughts",
				r.kind,
			);
	});
	assert.equal((await sheet(unit)).draft?.approved, false);
	const manuscript = await approve();
	assert.equal((await sheet(unit)).draft?.approved, true);
	const shot = {
		kind: "shot" as const,
		unit,
		manuscript,
		paragraph: 1,
		intent: "Rainy window",
		style: "Graphite",
	};
	const { attempt } = await edit({ ...shot, attempt: uuid() });
	assert.ok(attempt);
	assert.equal((await sheet(unit)).attempts[0].review, false);
	await edit({
		kind: "edit",
		unit,
		title: "Tide",
		synopsis: "Arrival",
		text: "Dawn!\nRain on glass",
	});
	const again = () => edit({ ...shot, attempt: uuid() });
	await assert.rejects(again(), PlannerConflict);
	const revision = await approve();
	await assert.rejects(again(), PlannerConflict);
	const old = (await sheet(unit)).attempts[0];
	assert.ok(old.review && old.match);
	await edit({ ...shot, attempt: uuid(), manuscript: revision });
	assert.equal((await sheet(unit)).attempts[0].review, false);
	await edit({ kind: "time", unit, day: 4, reason: "Storm moved" });
	assert.equal((await sheet(unit)).attempts[0].review, true);
	await edit({ kind: "work", unit, state: "completed", reason: "Reviewed" });
	const backup = join(temp, "backup"),
		copy = join(temp, "copy");
	const { used } = await p.backup();
	const digest = await backupProject(root, backup);
	const bytes = await readFile(backup);
	const payload = bytes.length - bytes.indexOf(10) - 1;
	assert.equal(used * archiveLimit, payload);
	assert.throws(
		() => planning({ ...grant, source: "stdio" }, project).backup(),
		Denied,
	);
	await writeFile(backup, Buffer.concat([bytes, Buffer.from("!")]));
	await assert.rejects(
		createProject(copy, { file: backup, digest }),
		/Untrusted/,
	);
	await writeFile(backup, bytes);
	await assert.rejects(createProject(root, { file: backup, digest }), /EEXIST/);
	const recovered = await createProject(copy, { file: backup, digest });
	stores.push(recovered.schema);
	const opened = await openProject(copy);
	const other = planning(
		{ ...grant, setup: opened.setup, authorRoot: copy },
		project,
	);
	assert.deepEqual(await other.read(q), await p.read(q));
	const copied = await other.sheet(unit);
	assert.deepEqual(copied, await sheet(unit));
	assert.ok(copied.draft);
	await other.edit({
		project,
		change: {
			kind: "time",
			unit,
			base: copied.draft.base,
			day: 9,
			reason: "Independent edit",
		},
	});
	assert.equal((await other.sheet(unit)).draft?.day, 9);
	assert.equal((await sheet(unit)).draft?.day, 4);
	await client.begin(async (tx) => {
		await opened.setup(tx);
		const [r] =
			await tx`select has_table_privilege('restore_receipt','insert') can_restore,has_sequence_privilege('unit_observation_seq_seq','update') can_reset`;
		assert.deepEqual(r, { can_restore: false, can_reset: false });
	});
});
