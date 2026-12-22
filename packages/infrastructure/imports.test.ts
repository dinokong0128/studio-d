import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { mkdtemp, rm, writeFile, utimes, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fixture } from "./creative-fixture.ts";
import { manuscripts } from "./manuscript.ts";
import { blobs, sha } from "./blobs.ts";
import { importFile, locate, reconcile, type ImportFile } from "./imports.ts";

test("DIN-80 Tideglass file intake", async (t) => {
	const {
		scopes: [s, b],
		run,
	} = await fixture(t);
	const root = await mkdtemp(join(tmpdir(), "intake-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const artifact = uuid(),
		attachment = Buffer.from("map");
	const original = "# Tideglass\n🌊 Old pier\n- Return";
	function file(text: string, expected: string | null = null): ImportFile {
		const bytes = Buffer.from(text);
		return {
			artifact,
			provider: "local-file",
			account: "author",
			object: "draft-1",
			command: uuid(),
			name: "draft.txt",
			version: uuid(),
			bytes,
			expected,
			sha256: sha(bytes),
			attachments: [
				{
					label: "map",
					bytes: attachment,
					digest: sha(attachment),
					mime: "text/plain",
				},
			],
		};
	}
	const submit = (f: ImportFile) => run(s, (tx) => importFile(tx, s, root, f));
	const first = file(original);
	const a = await submit(first);
	assert.equal(await submit(first), a);
	const span = await run(s, (tx) => locate(tx, s, a, 1, 2, "Old pier"));
	await t.test(
		"T08-01 concurrent duplicate, rename, copy and payload integrity",
		async () => {
			assert.deepEqual(
				await Promise.all([
					submit(first),
					submit(file(original)),
					submit({ ...first, name: "renamed", command: uuid() }),
				]),
				[a, a, a],
			);
			await assert.rejects(submit({ ...first, name: "x" }), /Command/);
			await assert.rejects(
				submit({ ...first, bytes: Buffer.from("bad") }),
				/Byte/,
			);
			await assert.rejects(
				submit({ ...file("changed", a), version: first.version }),
				/Version/,
			);
			await assert.rejects(
				submit({ ...file(original), object: "copy" }),
				/Binding/,
			);
			assert.notEqual(
				await submit({ ...file(original), object: "copy", artifact: uuid() }),
				a,
			);
			assert.notEqual(await run(b, (tx) => importFile(tx, b, root, first)), a);
			await assert.rejects(run(b, (tx) => locate(tx, b, a, 1, 2, "Old pier")));
			assert.equal(await submit(file(original.replaceAll("\n", "\r\n"))), a);
			await run(s, async (tx) => {
				const repo = await manuscripts(tx, s);
				assert.equal(await repo.effective(artifact, "manuscript"), null);
				await repo.recordDecision(a, "approve", null, "exact");
			});
		},
	);
	await t.test(
		"T08-02/03 moved, duplicate, edited, split and absent flashback, A B A",
		async () => {
			await assert.rejects(
				run(s, (tx) => locate(tx, s, a, 1, 1, "Old pier")),
				/quote/,
			);
			const moved = file("Today\nThen\n🌊 Old pier", a);
			const [m, n] = await Promise.all([
				submit(moved),
				submit({ ...moved, command: uuid() }),
			]);
			assert.equal(m, n);
			await assert.rejects(submit(file("stale", a)), /Refresh/);
			const check = (id: string) => run(s, (tx) => reconcile(tx, s, span, id));
			assert.deepEqual(await check(m), {
				review: true,
				candidate: { paragraph: 2, start: 2, quote: "Old pier" },
			});
			let head = m;
			for (const text of [
				"🌊 Old pier\n🌊 Old pier",
				"🌊 Old pier!",
				"🌊 Old\npier",
				"Gone",
			]) {
				head = await submit(file(text, head));
				assert.equal((await check(head)).candidate, null);
			}
			const again = await submit(file(original, head));
			assert.notEqual(again, a);
			assert.equal(await submit(first), a);
			await run(s, async (tx) => {
				const repo = await manuscripts(tx, s);
				assert.equal(
					(await repo.effective(artifact, "manuscript"))?.revision_id,
					a,
				);
				assert.equal(
					(await tx`select quote from source_span where id=${span}`)[0].quote,
					"Old pier",
				);
			});
		},
	);
	await t.test(
		"T08-04 verified storage, missing, corrupt, rollback and orphan grace",
		async () => {
			const dir = join(root, s.tenant, s.project),
				digest = sha(attachment),
				path = join(dir, digest);
			const read = () =>
				run(s, async (tx) => (await blobs(tx, s, root)).read(digest));
			const repair = (data: Buffer) =>
				run(s, async (tx) =>
					(await blobs(tx, s, root)).put(data, digest, true),
				);
			await unlink(path);
			await assert.rejects(read(), /ENOENT/);
			await assert.rejects(repair(Buffer.from("new")), /mismatch/);
			await repair(attachment);
			await writeFile(path, "bad");
			await assert.rejects(read(), /Corrupt/);
			await repair(attachment);
			assert.deepEqual(await read(), attachment);
			const data = Buffer.from("orphan"),
				hash = sha(data);
			await assert.rejects(
				run(s, async (tx) => {
					await (await blobs(tx, s, root)).put(data, hash);
					throw Error("rollback");
				}),
				/rollback/,
			);
			const part = `${uuid()}.part`;
			await writeFile(join(dir, part), "partial");
			const collect = () =>
				run(s, async (tx) => (await blobs(tx, s, root)).collect());
			assert.deepEqual(await collect(), []);
			for (const f of [digest, hash, part]) await utimes(join(dir, f), 1, 1);
			assert.deepEqual((await collect()).sort(), [hash, part].sort());
			assert.deepEqual(await read(), attachment);
		},
	);
});
