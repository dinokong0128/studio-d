import { createHash, randomUUID } from "node:crypto";
import {
	mkdir,
	readFile,
	writeFile,
	rename,
	link,
	unlink,
	readdir,
	lstat,
} from "node:fs/promises";
import { join } from "node:path";
import type { TransactionSql } from "postgres";
import { authorize, type Scope } from "./manuscript.ts";

export const sha = (data: string | Buffer) =>
	createHash("sha256").update(data).digest("hex");
export function canonical(x: unknown): string {
	if (Array.isArray(x)) return "[" + x.map(canonical).join(",") + "]";
	if (x && typeof x === "object")
		return (
			"{" +
			Object.entries(x)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([k, v]) => JSON.stringify(k) + ":" + canonical(v))
				.join(",") +
			"}"
		);
	if (x === undefined) throw Error("Missing field");
	return JSON.stringify(x);
}
export const seal = (value: unknown) => sha(canonical(value));

// All publishers and garbage collection serialize on the same project row.
export async function fence(tx: TransactionSql, s: Scope) {
	const { tenant, project } = await authorize(tx, s);
	await tx`update project set planner_epoch=planner_epoch+1 where tenant_id=${tenant} and id=${project}`;
}

// Trusted private root, never a client-provided path. Small local fixture adapter.
export async function blobs(tx: TransactionSql, s: Scope, root: string) {
	const { tenant, project, actor } = await authorize(tx, s);
	const dir = join(root, tenant, project);
	async function metadata(hash: string) {
		const [row] =
			await tx`select size from stored_blob where tenant_id=${tenant} and project_id=${project} and digest=${hash}`;
		return row;
	}
	async function read(hash: string) {
		const row = await metadata(hash);
		if (!row) throw Error("Unknown blob");
		const data = await readFile(join(dir, hash));
		if (data.length !== row.size || sha(data) !== hash)
			throw Error("Corrupt blob");
		return data;
	}
	async function put(input: Buffer, expected: string, repair = false) {
		const data = Buffer.from(input);
		if (!data.length || sha(data) !== expected) throw Error("Byte mismatch");
		await fence(tx, s);
		const prior = await metadata(expected);
		if (prior && !repair) {
			await read(expected);
			return expected;
		}
		if (repair && (!prior || prior.size !== data.length))
			throw Error("Invalid repair");
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const temp = join(dir, randomUUID() + ".part"),
			path = join(dir, expected);
		try {
			await writeFile(temp, data, { flag: "wx", mode: 0o600, flush: true });
			if (sha(await readFile(temp)) !== expected) throw Error("Partial write");
			if (repair) {
				await rename(temp, path);
				await tx`insert into blob_repair(tenant_id,project_id,id,digest,actor_id) values(${tenant},${project},gen_random_uuid(),${expected},${actor})`;
			} else {
				try {
					await link(temp, path);
				} catch (e) {
					if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
				}
				await tx`insert into stored_blob(tenant_id,project_id,digest,size) values(${tenant},${project},${expected},${data.length})`;
			}
			await read(expected);
			return expected;
		} finally {
			await unlink(temp).catch(() => {});
		}
	}
	async function collect() {
		await fence(tx, s);
		const removed = [];
		for (const file of await readdir(dir)) {
			if (!/^([a-f0-9]{64}|[a-f0-9-]{36}\.part)$/.test(file)) continue;
			const path = join(dir, file);
			if (
				Date.now() - (await lstat(path)).mtimeMs < 3600000 ||
				(await metadata(file))
			)
				continue;
			await unlink(path);
			removed.push(file);
		}
		return removed;
	}
	return { put, read, collect };
}
