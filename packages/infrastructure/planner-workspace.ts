import { mkdir, readFile, writeFile, rename, lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { z } from "zod";
import { client } from "./index.ts";
import { blobs, seal } from "./blobs.ts";
import { createSyntheticSchema, scopedSetup } from "./creative-fixture.ts";
import { seed } from "./planner-seed.ts";

const project = z.strictObject({
	scope: z.strictObject({
		tenant: z.uuid(),
		project: z.uuid(),
		actor: z.uuid(),
	}),
	name: z.string().min(1),
	continuity: z.uuid(),
	board: z.literal("main"),
});
const descriptor = z.strictObject({
	format: z.literal("synthetic/1"),
	schema: z.string().regex(/^domain_[a-f0-9]{32}$/),
	migrations: z.string(),
	projects: z.array(project).length(2),
});
const version = () =>
	seal(
		readMigrationFiles({
			migrationsFolder: "packages/infrastructure/migrations",
		}).map((m) => m.hash),
	);

// The private directory stores blob bytes and stable IDs only. Each launch
// creates new credentials in a separate temporary directory.
export async function openWorkspace(temporary: string, persistent?: string) {
	const root = persistent ?? temporary;
	if (!isAbsolute(root)) throw Error("Use an absolute workspace path");
	const file = join(root, "workspace.json");
	if (persistent) {
		try {
			await mkdir(root, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const stat = await lstat(root);
			if (
				!stat.isDirectory() ||
				(stat.mode & 0o077) !== 0 ||
				stat.uid !== process.getuid?.()
			)
				throw Error("Workspace must be a private user-owned directory");
			const saved = descriptor.parse(JSON.parse(await readFile(file, "utf8")));
			if (saved.migrations !== version())
				throw Error(
					"Workspace migration mismatch. Reopen using its original build.",
				);
			const setup = scopedSetup(saved.schema);
			for (const { scope, continuity, board, name } of saved.projects) {
				await client.begin(
					"isolation level repeatable read read only",
					async (tx) => {
						await setup(tx);
						const store = await blobs(tx, scope, root);
						const [row] =
							await tx`select count(*)::int n from continuity c join order_list l on l.continuity_id=c.id where c.id=${continuity} and c.name=${name} and l.board=${board}`;
						if (row.n !== 3) throw Error("Incomplete workspace");
						for (const blob of await tx`select digest from stored_blob`)
							await store.read(blob.digest);
					},
				);
			}
			return { projects: saved.projects, setup, close: async () => {} };
		}
	}
	const f = await createSyntheticSchema();
	try {
		const projects = [];
		for (const [i, scope] of f.scopes.slice(0, 2).entries()) {
			const { continuity, name, board } = await f.run(scope, (tx) =>
				seed(tx, scope, root, i),
			);
			projects.push(project.parse({ scope, continuity, name, board }));
		}
		if (persistent) {
			const saved = descriptor.parse({
				format: "synthetic/1",
				schema: f.name,
				migrations: version(),
				projects,
			});
			await writeFile(`${file}.part`, JSON.stringify(saved), {
				mode: 0o600,
				flag: "wx",
				flush: true,
			});
			await rename(`${file}.part`, file);
		}
		return {
			projects,
			setup: f.setup,
			close: persistent ? async () => {} : f.drop,
		};
	} catch (error) {
		await f.drop();
		throw error;
	}
}
