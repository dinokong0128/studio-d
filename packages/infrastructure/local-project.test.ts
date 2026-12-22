import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { client } from "./index.ts";

const run = promisify(execFile);
// Synthetic project written by the accepted F1 build f546c0a, before backups
// carried a migration fingerprint. Never regenerate it with a newer build.
const file = resolve("packages/infrastructure/fixtures/author-0012.backup");
const digest =
	"9714110cd3072cf4e5e002f2e8112755b841859eacf2c045c363f3afa4e847f5";
const accepted = 13;

test("Every build opens and recovers projects from the accepted F1 build", async (t) => {
	const temp = await mkdtemp(join(tmpdir(), "studio-upgrade-"));
	const schemas = new Set<string>();
	t.after(async () => {
		try {
			for (const name of schemas) {
				assert.match(name, /^domain_[a-f0-9]{32}$/);
				await client`drop schema ${client(name)} cascade`;
				await client`drop role ${client(name)}`;
			}
		} finally {
			await client.end();
			await rm(temp, { recursive: true, force: true });
		}
	});
	// A build is this code with its own migration folder.
	async function build(name: string, change?: "accepted" | "next" | "broken") {
		const cwd = join(temp, name);
		const folder = join(cwd, "packages/infrastructure/migrations");
		await cp("packages/infrastructure/migrations", folder, { recursive: true });
		const path = join(folder, "meta/_journal.json");
		const journal = JSON.parse(await readFile(path, "utf8"));
		if (change === "accepted") journal.entries.splice(accepted);
		else if (change) {
			const last = journal.entries.at(-1);
			journal.entries.push({ ...last, idx: last.idx + 1, tag: "next" });
			await writeFile(
				join(folder, "next.sql"),
				`ALTER TABLE story_unit ADD COLUMN notes text NOT NULL DEFAULT 'none';
CREATE TABLE next_record(id uuid PRIMARY KEY);${change === "broken" ? "SELECT 1/0;" : ""}`,
			);
		}
		await writeFile(path, JSON.stringify(journal));
		return async (op: string, ...args: unknown[]) => {
			const code = `const m=await import(${JSON.stringify(resolve("packages/infrastructure/local-project.ts"))});
const {client}=await import(${JSON.stringify(resolve("packages/infrastructure/index.ts"))});
try{console.log(JSON.stringify(await m[${JSON.stringify(op)}](...${JSON.stringify(args)})))}finally{await client.end()}`;
			const { stdout } = await run(
				process.execPath,
				["--input-type=module", "-e", code],
				{ cwd },
			);
			const result = JSON.parse(stdout);
			if (result.schema) schemas.add(result.schema);
			return result;
		};
	}
	const [old, now, next, broken] = await Promise.all([
		build("old", "accepted"),
		build("now"),
		build("next", "next"),
		build("broken", "broken"),
	]);
	async function content(schema: string) {
		const name = client(schema);
		const revisions =
			await client`select id,body,manuscript_text,encode(content_hash,'hex') hash from ${name}.revision order by id`;
		const times =
			await client`select unit_id,start_id,version from ${name}.unit_time order by unit_id,version`;
		const shots =
			await client`select id,digest from ${name}.shot_attempt order by id`;
		const epoch = await client`select planner_epoch from ${name}.project`;
		return JSON.stringify({ revisions, times, shots, epoch });
	}
	const upgraded = async (schema: string) =>
		(
			await client`select 1 from pg_tables where schemaname=${schema} and tablename='next_record'`
		).length === 1;

	const root = join(temp, "project");
	const source = { file, digest };
	const original = await old("createProject", root, source);
	const before = await content(original.schema);
	assert.match(before, /Rain on glass/);

	await t.test("a failed upgrade changes nothing", async () => {
		await assert.rejects(broken("openProject", root), /division by zero/);
		assert.equal(await upgraded(original.schema), false);
		assert.equal((await old("openProject", root)).upgraded, undefined);
	});
	await t.test("a later build upgrades a stored workspace once", async () => {
		const opened = await next("openProject", root);
		assert.equal(await upgraded(original.schema), true);
		assert.equal(await content(original.schema), before);
		assert.equal((await next("openProject", root)).upgraded, undefined);
		await assert.rejects(old("openProject", root), /newer Studio-D build/);
		// The automatic backup still recovers with the build that made the project.
		const copy = await old(
			"createProject",
			join(temp, "undo"),
			opened.upgraded.backup,
		);
		assert.equal(await content(copy.schema), before);
	});
	await t.test("an interrupted descriptor update is finished", async () => {
		const path = join(root, "project.json");
		const current = await readFile(path, "utf8");
		await writeFile(
			path,
			JSON.stringify({ ...JSON.parse(current), version: original.version }),
		);
		assert.equal((await next("openProject", root)).upgraded, undefined);
		assert.equal(await readFile(path, "utf8"), current);
	});
	for (const [name, current] of [
		["this", now],
		["a later", next],
	] as const)
		await t.test(`${name} build recovers the stored backup`, async () => {
			const at = join(temp, `recovered by ${name}`);
			const recovered = await current("createProject", at, source);
			assert.equal(await content(recovered.schema), before);
			assert.equal(await upgraded(recovered.schema), current === next);
			// New backups carry their own version and recover again.
			const again = `${at}.backup`;
			const copy = await current("createProject", `${at} again`, {
				file: again,
				digest: await current("backupProject", at, again),
			});
			assert.equal(await content(copy.schema), before);
			if (current === next)
				await assert.rejects(
					old("createProject", join(temp, "too old"), {
						file: again,
						digest: copy.recoveredFrom,
					}),
					/newer Studio-D build/,
				);
		});
});
