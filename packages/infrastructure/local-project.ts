import { randomUUID as uuid } from "node:crypto";
import { mkdir, lstat, readFile, writeFile, rename } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { z } from "zod";
import { client, planner } from "./index.ts";
import { scopedSetup } from "./scoped-role.ts";
import { blobs, sha, seal } from "./blobs.ts";
import { exportProject, recoverLocal } from "./portable.ts";
const descriptor = z.strictObject({
	format: z.literal("author/1"),
	schema: z.string().regex(/^domain_[a-f0-9]{32}$/),
	version: z.string(),
	scope: z.strictObject({
		tenant: z.uuid(),
		project: z.uuid(),
		actor: z.uuid(),
	}),
	continuity: z.uuid(),
	name: z.string().trim().min(1).max(120),
	recoveredFrom: z.string().optional(),
});
const migrations = readMigrationFiles({
	migrationsFolder: "packages/infrastructure/migrations",
});
const version = seal(migrations.map((m) => m.hash));
const privateDir = (root: string) => {
	if (!isAbsolute(root)) throw Error("Use an absolute workspace path");
};

export async function openProject(root: string) {
	privateDir(root);
	const st = await lstat(root);
	if (
		!st.isDirectory() ||
		st.uid !== process.getuid?.() ||
		(st.mode & 0o077) !== 0
	)
		throw Error("Private user-owned directory required");
	const d = descriptor.parse(
		JSON.parse(await readFile(join(root, "project.json"), "utf8")),
	);
	if (d.version !== version)
		throw Error("Workspace needs its original migration set");
	const setup = scopedSetup(d.schema);
	await client.begin(
		"isolation level repeatable read read only",
		async (tx) => {
			await setup(tx);
			const store = await blobs(tx, d.scope, root);
			const [r] =
				await tx`select count(*)::int n from order_list l join continuity c on c.id=l.continuity_id where c.id=${d.continuity} and c.name=${d.name} and l.board='main'`;
			if (r.n !== 3 || (await tx`select 1 from restore_receipt`).length)
				throw Error("Unavailable authoring workspace");
			for (const row of await tx`select digest from stored_blob`)
				await store.read(row.digest);
		},
	);
	return { ...d, setup };
}

export async function backupProject(root: string, file: string) {
	const d = await openProject(root);
	const { archive } = await client.begin(
		"isolation level repeatable read read only",
		async (tx) => {
			await d.setup(tx);
			return exportProject(tx, d.scope, root);
		},
	);
	const data = Buffer.concat([Buffer.from("studio-local-backup/1\n"), archive]);
	await writeFile(file, data, { mode: 0o600, flag: "wx", flush: true });
	return sha(data);
}

export async function createProject(
	root: string,
	source: { name: string } | { file: string; digest: string },
) {
	privateDir(root);
	const schema = `domain_${uuid().replaceAll("-", "")}`;
	let scope = { tenant: uuid(), project: uuid(), actor: uuid() },
		continuity = uuid(),
		name = "",
		backup: Buffer | undefined;
	if ("file" in source) {
		if ((await lstat(source.file)).size > 34 * 1024 * 1024)
			throw Error("Backup too large");
		backup = await readFile(source.file);
		if (sha(backup) !== source.digest) throw Error("Untrusted backup");
		const data = JSON.parse(backup.subarray(backup.indexOf(10) + 1).toString());
		const project = JSON.parse(data.records.project[0]),
			c = JSON.parse(data.records.continuity[0]);
		scope = {
			tenant: data.tenant,
			project: data.project,
			actor: project.created_by,
		};
		continuity = c.id;
		name = c.name;
	} else name = source.name.trim();
	const d = descriptor.parse({
		format: "author/1",
		schema,
		version,
		scope,
		continuity,
		name,
		recoveredFrom: "file" in source ? source.digest : undefined,
	});
	await mkdir(root, { mode: 0o700 });
	const tmp = join(root, "project.pending");
	await client.begin(async (tx) => {
		await tx`create schema ${tx(schema)}`;
		await tx`set local search_path to ${tx(schema)}`;
		for (const m of migrations) for (const sql of m.sql) await tx.unsafe(sql);
		const { tenant, project, actor } = scope;
		await tx`insert into tenant values(${tenant},'Synthetic')`;
		await tx`insert into principal values(${actor},'synthetic',${actor},'human')`;
		await tx`insert into tenant_membership values(${tenant},${actor},'owner')`;
		if (backup && "digest" in source) {
			await tx`grant select,update on sequence unit_observation_seq_seq,canon_choice_seq_seq to ${tx(schema)}`;
			await tx`grant insert on project,restore_receipt to ${tx(schema)}`;
			await scopedSetup(schema)(tx);
			await recoverLocal(tx, scope, root, backup, source.digest);
			await tx`reset role`;
			await tx`revoke select,update on sequence unit_observation_seq_seq,canon_choice_seq_seq from ${tx(schema)}`;
			await tx`revoke insert on project,restore_receipt from ${tx(schema)}`;
		} else {
			await tx`insert into project(tenant_id,id,name,created_by) values(${tenant},${project},${name},${actor})`;
			await scopedSetup(schema)(tx);
			const p = await planner(tx, scope, continuity);
			await p.namespace(uuid(), name, true);
			await p.kind("chapter", "Chapter");
			for (const axis of ["publication", "chronology", "work"] as const)
				await p.list(uuid(), "main", axis);
		}
		await writeFile(tmp, JSON.stringify(d), {
			mode: 0o600,
			flag: "wx",
			flush: true,
		});
	});
	await rename(tmp, join(root, "project.json"));
	return openProject(root);
}
