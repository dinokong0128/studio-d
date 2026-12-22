import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { tideglass } from "./tideglass.ts";
import { fixture } from "./creative-fixture.ts";
import { client } from "./index.ts";
import { contexts } from "./context.ts";
import { canonical, sha } from "./blobs.ts";
import { exportProject, restoreProject } from "./portable.ts";
import { manuscripts } from "./manuscript.ts";
import { knowledge } from "./knowledge.ts";
import { planner } from "./planner.ts";
import { importFile } from "./imports.ts";

test("DIN-80 offline archive", async (t) => {
	const source = await tideglass(t);
	const { run, root, s, shot, revision, file, reference, plot } = source;
	const id = uuid(),
		command = uuid();
	await run(s, async (tx) => {
		const repo = await manuscripts(tx, s);
		const queued = await (await contexts(tx, s, root)).queue(id, shot);
		assert.ok(queued.manifest);
		const p = await planner(tx, s, shot.continuity);
		const [list] = await tx`select id from order_list where axis='publication'`;
		await p.reorder(
			list.id,
			await p.next(list.id, "publication", 1),
			[plot, shot.unit],
			{ id: command, body: JSON.stringify({ source: "stdio" }) },
		);
		await p.storyline(uuid(), "Light", "main", [plot, shot.unit]);
		await p.link(plot, shot.unit, "requires");
		for (const state of ["open", "blocked", "completed"])
			await p.observe(plot, { axis: "work", state, evidence: "human" });
		for (const enabled of [true, false])
			await (await knowledge(tx, s, shot.continuity)).canon(
				"fixture",
				"guide",
				enabled,
			);
		await (await knowledge(tx, s, shot.continuity)).canon(
			"fixture",
			"guide",
			true,
		);
		const bytes = Buffer.from("A corrected ending");
		const next = await importFile(tx, s, root, {
			...file,
			bytes,
			expected: revision,
			sha256: sha(bytes),
			version: "2",
			command: uuid(),
		});
		const approval = await repo.recordDecision(
			next,
			"approve",
			null,
			"corrected",
		);
		const revoke = await repo.recordDecision(
			next,
			"revoke",
			approval,
			"reconsider",
		);
		await repo.recordDecision(next, "approve", revoke, "confirmed");
	});
	function snapshot(
		f: typeof source | Awaited<ReturnType<typeof fixture>>,
		path: string,
	) {
		return client.begin("isolation level repeatable read", async (tx) => {
			await f.setup(tx);
			return exportProject(tx, s, path);
		});
	}
	await assert.rejects(
		run(s, (tx) => exportProject(tx, s, root)),
		/snapshot/,
	);
	const { archive, digest } = await snapshot(source, root);
	const data = JSON.parse(archive.toString());
	assert.equal(data.records.order_list.length, 3);
	assert.equal(data.records.order_entry.length, 6);
	assert.equal(data.records.shot_attempt.length, 1);
	assert.ok(!archive.includes(process.env.POSTGRES_PASSWORD as string));
	assert.doesNotMatch(
		archive.toString(),
		/Bearer |postgres:\/\/|refresh_token|issuer|pgboss/,
	);
	await writeFile(join(root, s.tenant, s.project, reference.digest), "corrupt");
	await assert.rejects(snapshot(source, root), /Corrupt/);
	await t.test(
		"T04-07/T08-05 rejects tamper, wrong scope and missing evidence atomically",
		async (t) => {
			const dest = await fixture(t, s);
			const target = await mkdtemp(join(tmpdir(), "restored-"));
			t.after(() => rm(target, { recursive: true, force: true }));
			const restore = (bytes: Buffer, trust: string) =>
				client.begin(async (tx) => {
					await dest.setup(tx);
					return restoreProject(tx, s, target, bytes, trust);
				});
			await assert.rejects(
				restore(Buffer.concat([archive, Buffer.from("!")]), digest),
				/Untrusted/,
			);
			for (const mutate of [
				() => ({ ...data, project: uuid() }),
				() => ({ ...data, files: data.files.slice(1) }),
				() => ({
					...data,
					files: data.files.map((f: object) => ({ ...f, base64: "YQ==" })),
				}),
				() => ({ ...data, records: { ...data.records, source_span: [] } }),
				() => ({
					...data,
					records: { ...data.records, source_attachment: [] },
				}),
				() => ({
					...data,
					records: {
						...data.records,
						artifact: [...data.records.artifact, ...data.records.artifact],
					},
				}),
				() => ({
					...data,
					records: {
						...data.records,
						order_list: [
							JSON.stringify({ project_id: uuid(), tenant_id: s.tenant }),
						],
					},
				}),
			]) {
				const changed = mutate();
				const bad = Buffer.from(canonical(changed));
				await assert.rejects(restore(bad, sha(bad)));
			}
			// Repacking a damaged archive must still fail relational and historical checks.
			for (const table of [
				"source_span",
				"source_attachment",
				"source_snapshot",
				"approval_event",
			]) {
				const damaged = structuredClone(data);
				damaged.records[table] = [];
				damaged.inventory[table] = { size: 2, count: 0, digest: sha("[]") };
				const bad = Buffer.from(canonical(damaged));
				await client.begin(async (tx) => {
					await dest.setup(tx);
					await assert.rejects(restoreProject(tx, s, target, bad, sha(bad)));
					await tx`select set_config('studio.tenant',${s.tenant},true),set_config('studio.project',${s.project},true),set_config('studio.actor',${s.actor},true)`;
					assert.equal((await tx`select * from project`).length, 0);
				});
			}
			const attempts = await Promise.allSettled([
				restore(archive, digest),
				restore(archive, digest),
			]);
			assert.equal(
				attempts.filter((a) => a.status === "fulfilled").length,
				1,
				attempts
					.map((a) => (a.status === "rejected" ? String(a.reason) : "ok"))
					.join(),
			);
			await t.test(
				"restored identity clocks outrank imported decisions",
				async () => {
					await dest.run(s, async (tx) => {
						for (const table of ["unit_observation", "canon_choice"]) {
							const [clock] =
								await tx`select nextval(pg_get_serial_sequence(${table},'seq')) > max(seq) advanced from ${tx(table)}`;
							assert.equal(clock.advanced, true, table);
						}
					});
				},
			);
			await t.test(
				"paused copies deny observation, canon, planner and import mutations",
				async () => {
					await assert.rejects(
						dest.run(s, async (tx) =>
							(await planner(tx, s, shot.continuity)).observe(plot, {
								axis: "work",
								state: "open",
								evidence: "retry",
							}),
						),
						/paused/,
					);
					await assert.rejects(
						dest.run(s, async (tx) =>
							(await knowledge(tx, s, shot.continuity)).canon(
								"fixture",
								"guide",
								false,
							),
						),
						/paused/,
					);
					await assert.rejects(
						dest.run(s, async (tx) =>
							(await planner(tx, s, shot.continuity)).archive(plot),
						),
						/paused/,
					);
					await assert.rejects(
						dest.run(s, async (tx) => importFile(tx, s, target, file)),
						/paused/,
					);
				},
			);
			const after = await snapshot(dest, target);
			const copy = JSON.parse(after.archive.toString());
			assert.deepEqual(copy.records, data.records);
			assert.deepEqual(copy.files, data.files);
			await dest.run(s, async (tx) => {
				const [receipt] = await tx`select * from restore_receipt`;
				assert.equal(receipt.paused, true);
				assert.equal(
					(
						await tx`select command_body from order_change where command_id=${command}`
					)[0].command_body.source,
					"stdio",
				);
				assert.equal(receipt.digest, digest);
				assert.equal(
					(await tx`select count(*)::int n from shot_attempt`)[0].n,
					1,
				);
				await assert.rejects(contexts(tx, s, target), /paused/);
				const approved = await (await manuscripts(tx, s)).effective(
					file.artifact,
					"manuscript",
				);
				assert.equal(approved?.manuscript_text, "A corrected ending");
			});
		},
	);
});
