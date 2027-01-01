import { randomUUID } from "node:crypto";
import {
	mkdir,
	link,
	readFile,
	writeFile,
	unlink,
	lstat,
} from "node:fs/promises";
import { join } from "node:path";
import { sha } from "./blobs.ts";

export type Entry = {
	name: string;
	mime: "image/png" | "application/json";
	digest: string;
	size: number;
};
export interface Destination {
	readonly id: string;
	read(key: string): Promise<{ id: string; bytes: Buffer } | null>;
	create(key: string, bytes: Buffer, mime: Entry["mime"]): Promise<void>;
}
// The destination comes only from server configuration. Each adapter must
// implement create-only writes and reject ambiguous lookups.
export function localDestination(root: string, project: string): Destination {
	const folder = join(root, "studio-editions", project);
	async function path(key: string) {
		if (!/^[a-z0-9.-]+$/i.test(key) || key.startsWith("."))
			throw Error("Invalid key");
		for (const path of [join(root, "studio-editions"), folder]) {
			await mkdir(path, { mode: 0o700 }).catch((e) => {
				if (e.code !== "EEXIST") throw e;
			});
			if (!(await lstat(path)).isDirectory()) throw Error("Invalid folder");
		}
		return join(folder, key);
	}
	return {
		id: `offline/${project}`,
		async read(key) {
			const file = await path(key);
			try {
				const stat = await lstat(file);
				if (!stat.isFile() || stat.size > 16 * 1024 * 1024)
					throw Error("Invalid destination file");
				return { id: key, bytes: await readFile(file) };
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw e;
			}
		},
		async create(key, bytes) {
			const file = await path(key),
				tmp = join(folder, `${randomUUID()}.part`);
			await writeFile(tmp, bytes, { flag: "wx", flush: true, mode: 0o600 });
			try {
				await link(tmp, file);
			} finally {
				await unlink(tmp);
			}
		},
	};
}
export async function putVerified(
	store: Destination,
	entry: Entry,
	bytes: Buffer,
	previous?: string,
) {
	if (bytes.length !== entry.size || sha(bytes) !== entry.digest)
		throw Error("Source changed");
	let found = await store.read(entry.name);
	if (!found) {
		if (previous) throw Error("Previously verified file missing");
		await store.create(entry.name, bytes, entry.mime);
		found = await store.read(entry.name);
	}
	if (
		!found?.id ||
		(previous && previous !== found.id) ||
		found.bytes.length !== entry.size ||
		sha(found.bytes) !== entry.digest
	)
		throw Error("Archive verification failed");
	return found.id;
}

// The host supplies a scoped Drive client. The application has no live client
// or folder configured. A file name alone is never proof of ownership.
type DriveFile = {
	id: string;
	name: string;
	parents: string[];
	trashed: boolean;
	appProperties: { project: string; sha256: string };
};
interface PrivateFolder {
	readonly id: string;
	// Exhaust all result pages, fail on partial access or incomplete search.
	list(name: string): Promise<DriveFile[]>;
	download(id: string): Promise<Buffer>;
	// Reserve one stable ID per object before attempting creation.
	reserve(name: string): Promise<string>;
	create(file: DriveFile, mime: Entry["mime"], bytes: Buffer): Promise<void>;
}
export function driveDestination(
	project: string,
	folder: PrivateFolder,
): Destination {
	const parent = folder.id;
	function check(name: string) {
		if (
			!parent ||
			folder.id !== parent ||
			!name.startsWith(project + "-") ||
			!/^[a-z0-9.-]+$/i.test(name)
		)
			throw Error("Outside archive folder");
	}
	return {
		id: "drive/" + project + "/" + parent,
		async read(name) {
			check(name);
			const matches = await folder.list(name);
			if (!matches.length) return null;
			const [file] = matches;
			if (
				matches.length !== 1 ||
				!file.id ||
				file.trashed ||
				file.name !== name ||
				file.parents.length !== 1 ||
				file.parents[0] !== parent ||
				file.appProperties.project !== project
			)
				throw Error("Ambiguous Drive identity");
			const bytes = await folder.download(file.id);
			if (sha(bytes) !== file.appProperties.sha256)
				throw Error("Drive file changed");
			return { id: file.id, bytes };
		},
		async create(name, bytes, mime) {
			check(name);
			const id = await folder.reserve(name);
			if (!id) throw Error("Missing Drive identity");
			check(name);
			await folder.create(
				{
					id,
					name,
					parents: [parent],
					trashed: false,
					appProperties: { project, sha256: sha(bytes) },
				},
				mime,
				bytes,
			);
		},
	};
}
