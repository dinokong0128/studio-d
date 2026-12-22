import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, PlannerConflict } from "@studio/infrastructure";
import {
	createProject,
	backupProject,
	openProject,
} from "../../packages/infrastructure/local-project.ts";
import { planning, Denied, type Grant } from "./planning.ts";
import { server } from "./server.ts";
import type { AuthorCommand } from "@studio/contracts";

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
	const epoch = async () => (await p.read(q)).epoch;
	const edit = async (change: AuthorCommand["change"]) =>
		p.edit({ project, change, epoch: await epoch() });
	const sheet = async (unit: string) => p.sheet(await epoch(), unit);
	const create = {
		kind: "create" as const,
		title: "Tide",
		text: "Dawn\nRain on glass",
		synopsis: "Arrival",
		day: 2,
	};
	const first = { project, epoch: await epoch(), change: create };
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
	const target = (await edit({ ...create, title: "Harbor" })).unit;
	await edit({ kind: "line", unit, name: "The coast" });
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
	const manuscript = await approve();
	const shot = {
		kind: "shot" as const,
		unit,
		manuscript,
		paragraph: 1,
		intent: "Rainy window",
		style: "Graphite",
	};
	const { attempt } = await edit(shot);
	assert.ok(attempt);
	assert.equal((await sheet(unit)).attempts[0].review, false);
	await edit({
		kind: "edit",
		unit,
		title: "Tide",
		synopsis: "Arrival",
		text: "Dawn!\nRain on glass",
	});
	await assert.rejects(edit(shot), PlannerConflict);
	const revision = await approve();
	await assert.rejects(edit(shot), PlannerConflict);
	const old = (await sheet(unit)).attempts[0];
	assert.ok(old.review && old.match);
	await edit({ ...shot, manuscript: revision });
	assert.equal((await sheet(unit)).attempts[0].review, false);
	await edit({ kind: "time", unit, day: 4, reason: "Storm moved" });
	assert.equal((await sheet(unit)).attempts[0].review, true);
	await edit({ kind: "work", unit, state: "completed", reason: "Reviewed" });
	const backup = join(temp, "backup"),
		copy = join(temp, "copy");
	const digest = await backupProject(root, backup);
	const bytes = await readFile(backup);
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
	const token = await epoch();
	assert.deepEqual(await other.sheet(token, unit), await sheet(unit));
	await other.edit({
		project,
		epoch: token,
		change: { kind: "time", unit, day: 9, reason: "Independent edit" },
	});
	assert.equal(
		(await other.sheet((await other.read(q)).epoch, unit)).draft?.day,
		9,
	);
	assert.equal((await sheet(unit)).draft?.day, 4);
	await client.begin(async (tx) => {
		await opened.setup(tx);
		const [r] =
			await tx`select has_table_privilege('restore_receipt','insert') can_restore,has_sequence_privilege('unit_observation_seq_seq','update') can_reset`;
		assert.deepEqual(r, { can_restore: false, can_reset: false });
	});
});
