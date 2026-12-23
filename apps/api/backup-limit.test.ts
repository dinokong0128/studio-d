import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { archiveLimit, archiveSize, client } from "@studio/infrastructure";
import {
	backupProject,
	createProject,
	openProject,
} from "../../packages/infrastructure/local-project.ts";
import { ArchiveLimit } from "../../packages/infrastructure/portable.ts";
import { planning } from "./planning.ts";

test("The reported backup size is exact at the limit, and the last valid backup recovers", async (t) => {
	const temp = await mkdtemp(join(tmpdir(), "studio-limit-"));
	const root = join(temp, "project");
	const schemas: string[] = [];
	t.after(async () => {
		try {
			for (const schema of schemas) {
				assert.match(schema, /^domain_[a-f0-9]{32}$/);
				await client`drop schema ${client(schema)} cascade`;
				await client`drop role ${client(schema)}`;
			}
		} finally {
			await client.end();
			await rm(temp, { recursive: true, force: true });
		}
	});
	const store = await createProject(root, { name: "Limit" });
	schemas.push(store.schema);
	const project = store.scope.project;
	const author = (d: typeof store, authorRoot: string) =>
		planning(
			{
				scope: d.scope,
				continuity: d.continuity,
				board: "main",
				source: "local",
				setup: d.setup,
				active: () => true,
				authorRoot,
			},
			project,
		);
	const p = author(store, root);
	const unit = uuid();
	const line = '"Café" \\ 雨 🌧\t“wait”\u007f\u2028';
	const text = (n: number) => `${n}\n${`${line}\n`.repeat(5000)}`;
	await p.edit({
		project,
		change: {
			kind: "create",
			unit,
			title: "Tide",
			synopsis: "",
			text: "x",
			day: 0,
		},
	});
	const draft = async () => {
		const { draft } = await p.sheet(unit);
		assert.ok(draft);
		return draft;
	};
	const d = await draft();
	await p.edit({
		project,
		change: {
			kind: "approve",
			unit,
			base: d.base,
			plan: d.plan,
			manuscript: d.manuscript,
		},
	});
	// Real saves up to just under the limit.
	let step = 0;
	for (let n = 0, used = 0; used + step * 1.5 < 1; n++) {
		const { base } = await draft();
		await p.edit({
			project,
			change: {
				kind: "edit",
				unit,
				base,
				title: "Tide",
				synopsis: "",
				text: text(n),
			},
		});
		const next = (await p.backup()).used;
		step = next - used;
		used = next;
	}
	const size = () =>
		client.begin("isolation level repeatable read read only", async (tx) => {
			await store.setup(tx);
			return archiveSize(tx, store.scope);
		});
	// Fill the last bytes exactly. Only the owner can bypass the append-only rule.
	async function fill(target: number) {
		// The archive also stores table sizes, so a longer number needs a second pass.
		for (let pass = 0; pass < 3; pass++) {
			const missing = target - (await size());
			await client.begin(async (tx) => {
				await tx`set local search_path to ${tx(store.schema)}`;
				await tx`set local session_replication_role=replica`;
				await tx`update approval_event set reason=case when ${missing}::int<0 then left(reason,${missing}::int) else reason||repeat('x',${missing}::int) end
 where id=(select min(id::text)::uuid from approval_event)`;
			});
		}
		assert.equal(await size(), target);
		assert.equal((await p.backup()).used, target / archiveLimit);
	}
	await fill(archiveLimit + 1);
	await assert.rejects(backupProject(root, join(temp, "over")), ArchiveLimit);
	await fill(archiveLimit - 1);
	await backupProject(root, join(temp, "under"));
	await fill(archiveLimit);
	const file = join(temp, "last");
	const digest = await backupProject(root, file);
	const copy = join(temp, "copy");
	schemas.push((await createProject(copy, { file, digest })).schema);
	const saved = (await author(await openProject(copy), copy).sheet(unit)).draft;
	assert.equal(saved?.text, (await draft()).text);
});
