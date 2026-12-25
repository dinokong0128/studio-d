import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdir, writeFile, rm } from "node:fs/promises";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import { blobs, canonical, sha, seal } from "./blobs.ts";
import { authorize, type Scope } from "./manuscript.ts";
import { parseText } from "./imports.ts";

// Fixed application inventory. Identity provider records, grants and queues never travel.
const inventory = [
	"project",
	"artifact",
	"universe",
	"continuity",
	"unit_kind",
	"story_unit",
	"storyline",
	"storyline_member",
	"unit_link",
	"order_list",
	"order_entry",
	"order_change",
	"unit_observation",
	"creative_entity",
	"story_time",
	"unit_time",
	"knowledge_claim",
	"canon_choice",
	"stored_blob",
	"blob_repair",
	"revision",
	"approval_event",
	"source_binding",
	"source_snapshot",
	"source_observation",
	"source_attachment",
	"source_span",
	"shot_attempt",
	"artwork_history",
] as const;
type Table = (typeof inventory)[number];
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const packet = z.strictObject({
	format: z.enum(["studio-d/1", "studio-d/2"]),
	id: z.uuid(),
	tenant: z.uuid(),
	project: z.uuid(),
	cutoff: z.iso.datetime(),
	exclusions: z.literal("identities,credentials,leases,jobs,grants,logs"),
	inventory: z.partialRecord(
		z.enum(inventory),
		z.strictObject({
			count: z.int().nonnegative(),
			size: z.int().nonnegative(),
			digest: hash,
		}),
	),
	records: z.partialRecord(z.enum(inventory), z.array(z.string())),
	files: z.array(
		z.strictObject({
			digest: hash,
			size: z.int().positive(),
			base64: z.base64(),
		}),
	),
});

// An archive lists the tables that existed at its own migration.
async function present(tx: TransactionSql) {
	const rows =
		await tx`select tablename from pg_tables where schemaname=current_schema()`;
	const names = new Set(rows.map((r) => r.tablename));
	return inventory.filter((table) => names.has(table));
}

// Keep PostgreSQL's exact bigint and microsecond values. Recompute generated columns on load.
const structural = new Set(["unit_time", "storyline_member", "unit_link"]);
const additions = ["version", "active", "changed_by", "reason"];
function encoded(tx: TransactionSql, table: Table, legacy = false) {
	// Keep pre-F1c studio-d/1 history byte-identical when there is no receipt.
	return legacy && structural.has(table)
		? tx`to_jsonb(r)-'version'-'active'-'changed_by'-'reason'`
		: table === "order_change"
			? tx`case when r.command_id is null then to_jsonb(r)-'command_id'-'command_body' else to_jsonb(r) end`
			: tx`to_jsonb(r)`;
}
async function records(tx: TransactionSql, legacy = false) {
	await tx`set local time zone 'UTC'`;
	const result = {} as Record<Table, string[]>;
	for (const table of await present(tx)) {
		const record = encoded(tx, table, legacy);
		const rows =
			await tx`select (${record})::text as data from ${tx(table)} r order by (${record})::text collate "C"`;
		result[table] = rows.map((x) => x.data);
	}
	return result;
}

async function verify(tx: TransactionSql, s: Scope, root: string) {
	const store = await blobs(tx, s, root);
	const files = [];
	const [incomplete] =
		await tx`select 1 from revision r join source_binding b using(tenant_id,project_id,artifact_id)
 left join source_snapshot ss on ss.tenant_id=r.tenant_id and ss.project_id=r.project_id and ss.revision_id=r.id where ss.revision_id is null limit 1`;
	if (incomplete) throw Error("Missing bound snapshot");
	for (const row of await tx`select digest,size from stored_blob order by digest`) {
		const bytes = await store.read(row.digest);
		files.push({
			digest: row.digest,
			size: row.size,
			base64: bytes.toString("base64"),
		});
	}
	for (const row of await tx`select a.*,r.parent_revision_id,r.source,r.manuscript_text,encode(r.content_hash,'hex') hash,b.provider,b.account,b.object_id
 from source_snapshot a join revision r on r.tenant_id=a.tenant_id and r.project_id=a.project_id and r.id=a.revision_id
 join source_binding b on b.tenant_id=a.tenant_id and b.project_id=a.project_id and b.artifact_id=a.artifact_id`) {
		const {
			source,
			revision_id: id,
			artifact_id: artifact,
			hash,
			provider,
		} = row;
		const raw = await store.read(source.sha256);
		const parsed = parseText(raw);
		const attachments =
			await tx`select label,mime,digest from source_attachment where revision_id=${id} order by position`;
		const content = seal({
			schema: 1,
			paragraphs: parsed.paragraphs,
			attachments: [...attachments],
		});
		const [observed] =
			await tx`select 1 from source_observation where revision_id=${id} and digest=${source.sha256} and version=${source.version}`;
		if (
			!observed ||
			parsed.text !== row.manuscript_text ||
			source.account !== row.account ||
			source.object !== row.object_id ||
			content !== row.content_digest ||
			seal(row.material) !== content ||
			row.seal !==
				seal({
					provider,
					artifact,
					id,
					parent: row.parent_revision_id,
					source,
					content,
					hash,
				})
		)
			throw Error("Broken source seal");
	}
	for (const row of await tx`select * from shot_attempt`) {
		const { manifest, id, actor_id: actor } = row;
		if (
			row.digest !==
			seal({ tenant: s.tenant, project: s.project, id, actor, manifest })
		)
			throw Error("Broken attempt seal");
		for (const span of manifest.source.spans) {
			const [match] =
				await tx`select 1 from source_span where id=${span.id} and revision_id=${row.revision_id} and quote=${span.quote}
 and paragraph=${span.paragraph} and start_point=${span.start_point} and end_point=${span.end_point}`;
			if (!match) throw Error("Missing historical span");
		}
		for (const pin of [
			manifest.source,
			...(manifest.requirements ? [manifest.requirements] : []),
			...manifest.inputs.flatMap((x: { evidence: unknown[] }) => x.evidence),
		]) {
			const [match] =
				await tx`select 1 from approval_event e join revision r on e.revision_id=r.id and e.project_id=r.project_id and e.tenant_id=r.tenant_id
 where e.id=${pin.event} and e.decision='approve' and r.id=${pin.revision} and encode(r.content_hash,'hex')=${pin.hash}`;
			if (!match) throw Error("Missing historical approval");
		}
	}
	return files;
}

function summarize(graph: Record<Table, string[]>) {
	return Object.fromEntries(
		Object.entries(graph).map(([table, rows]) => {
			const encoded = canonical(rows);
			return [
				table,
				{
					count: rows.length,
					size: Buffer.byteLength(encoded),
					digest: sha(encoded),
				},
			];
		}),
	);
}

export const archiveLimit = 32 * 1024 * 1024;
export class ArchiveLimit extends Error {}
type Contents = Pick<
	z.infer<typeof packet>,
	"cutoff" | "inventory" | "records" | "files"
>;
function envelope(s: Scope, contents: Contents) {
	return canonical({
		format: "studio-d/2",
		id: randomUUID(),
		tenant: s.tenant,
		project: s.project,
		exclusions: "identities,credentials,leases,jobs,grants,logs",
		...contents,
	});
}
// The exact length of the archive that exportProject would build from this
// snapshot. PostgreSQL measures the rows, and no file is read.
export async function archiveSize(tx: TransactionSql, s: Scope) {
	await authorize(tx, s);
	await tx`set local time zone 'UTC'`;
	const digest = "0".repeat(64);
	const inventory: Contents["inventory"] = {};
	const records: Contents["records"] = {};
	let content = 0;
	for (const table of await present(tx)) {
		const [{ count, size }] =
			await tx`select count(*)::int count,coalesce(sum(octet_length(to_json((${encoded(tx, table)})::text)::text)),0)::float8 size from ${tx(table)} r`;
		const list = size + Math.max(count - 1, 0);
		inventory[table] = { count, size: list + 2, digest };
		records[table] = [];
		content += list;
	}
	const files = [];
	for (const { size } of await tx`select size from stored_blob`) {
		files.push({ digest, size, base64: "" });
		content += 4 * Math.ceil(size / 3);
	}
	const cutoff = "0000-00-00T00:00:00.000000Z";
	return (
		Buffer.byteLength(envelope(s, { cutoff, inventory, records, files })) +
		content
	);
}
export async function exportProject(
	tx: TransactionSql,
	s: Scope,
	root: string,
) {
	await authorize(tx, s);
	const [mode] = await tx`show transaction_isolation`;
	if (!["repeatable read", "serializable"].includes(mode.transaction_isolation))
		throw Error("Consistent snapshot required");
	const graph = await records(tx);
	const [stamp] =
		await tx`select to_char(transaction_timestamp() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cutoff`;
	const archive = Buffer.from(
		envelope(s, {
			cutoff: stamp.cutoff,
			inventory: summarize(graph),
			records: graph,
			files: await verify(tx, s, root),
		}),
	);
	if (archive.length > archiveLimit)
		throw new ArchiveLimit("Local archive limit");
	return { archive, digest: sha(archive) };
}
// Destination is a fresh migrated namespace with only the trusted owner provisioned.
// Trusted digest is supplied separately by the owner, never taken from the archive.
export async function restoreProject(
	tx: TransactionSql,
	s: Scope,
	root: string,
	archive: Buffer,
	trustedDigest: string,
) {
	const copy = Buffer.from(archive);
	return tx.savepoint((inner) =>
		loadArchive(inner, s, root, copy, trustedDigest),
	);
}

// Version 1 predates migration 0013 and carries no fingerprint of its own.
export function wrapBackup(archive: Buffer, version: string) {
	return Buffer.concat([
		Buffer.from(`studio-local-backup/2 ${version}\n`),
		archive,
	]);
}
export function unwrapBackup(backup: Buffer, expected: string) {
	if (backup.length > 34 * 1024 * 1024 || sha(backup) !== expected)
		throw Error("Untrusted backup");
	const end = backup.indexOf(10);
	const header = /^studio-local-backup\/(?:1|2 ([a-f0-9]{64}))$/.exec(
		backup.subarray(0, Math.max(end, 0)).toString(),
	);
	if (!header) throw Error("Not a local backup");
	return { version: header[1], archive: backup.subarray(end + 1) };
}

// A working backup is a separate owner-selected operation. Ordinary archives
// always receive an immutable pause receipt, even after recovery is enabled.
export async function recoverLocal(
	tx: TransactionSql,
	s: Scope,
	root: string,
	backup: Buffer,
	expected: string,
) {
	const { archive: bytes } = unwrapBackup(Buffer.from(backup), expected);
	return tx.savepoint((inner) =>
		loadArchive(inner, s, root, bytes, sha(bytes), true),
	);
}

async function loadArchive(
	tx: TransactionSql,
	s: Scope,
	root: string,
	archive: Buffer,
	trustedDigest: string,
	recovering = false,
) {
	if (archive.length > archiveLimit || sha(archive) !== trustedDigest)
		throw Error("Untrusted archive");
	const data = packet.parse(JSON.parse(archive.toString("utf8")));
	if (
		!archive.equals(Buffer.from(canonical(data))) ||
		data.tenant !== s.tenant ||
		data.project !== s.project
	)
		throw Error("Invalid encoding or scope");
	const legacy = data.format === "studio-d/1";
	const graph = data.records as Record<Table, string[]>;
	const tables = await present(tx);
	if (seal(Object.keys(graph).sort()) !== seal([...tables].sort()))
		throw Error("Archive needs its original migrations");
	if (seal(summarize(graph)) !== seal(data.inventory))
		throw Error("Inventory mismatch");
	if (
		graph.project.length !== 1 ||
		graph.stored_blob.length !== data.files.length
	)
		throw Error("Incomplete archive");
	for (const table of tables) {
		const unique = new Set(graph[table]);
		if (unique.size !== graph[table].length) throw Error("Duplicate records");
		for (const line of unique) {
			const row = JSON.parse(line);
			if (
				row.tenant_id !== s.tenant ||
				(table === "project" ? row.id : row.project_id) !== s.project
			)
				throw Error("Foreign scope");
		}
	}
	const ids = new Set<string>();
	for (const file of data.files) {
		const bytes = Buffer.from(file.base64, "base64");
		if (
			file.size !== bytes.length ||
			sha(bytes) !== file.digest ||
			ids.has(file.digest)
		)
			throw Error("Invalid file");
		ids.add(file.digest);
	}
	await tx`select set_config('studio.tenant',${s.tenant},true),set_config('studio.project',${s.project},true),set_config('studio.actor',${s.actor},true)`;
	const [access] =
		await tx`select row_security_active('project') and row_security_active('revision') and has_table_privilege('restore_receipt','INSERT') as ok`;
	if (!access?.ok) throw Error("Isolated restore role required");
	const cols = new Map<Table, string[]>();
	async function insert(table: Table, lines: string[]) {
		if (!lines.length) return;
		let columns = cols.get(table);
		if (!columns) {
			const fields =
				await tx`select attname from pg_attribute where attrelid=${table}::regclass and attnum>0 and not attisdropped and attgenerated='' order by attnum`;
			columns = fields.map((f) => String(f.attname));
			if (legacy && structural.has(table))
				columns = columns.filter((x) => !additions.includes(x));
			cols.set(table, columns);
		}
		const names = tx(columns);
		await tx`insert into ${tx(table)} (${names}) overriding system value select ${names} from jsonb_populate_recordset(null::${tx(table)},${`[${lines.join(",")}]`}::text::jsonb)`;
	}
	await insert("project", graph.project);
	await authorize(tx, s);
	// A new directory is required even if an older project used the same logical IDs.
	const dir = join(root, s.tenant, s.project);
	await mkdir(join(root, s.tenant), { recursive: true, mode: 0o700 });
	await mkdir(dir, { mode: 0o700 });
	try {
		for (const file of data.files)
			await writeFile(
				join(dir, file.digest),
				Buffer.from(file.base64, "base64"),
				{ mode: 0o600, flag: "wx", flush: true },
			);
		for (const table of tables) {
			if (table === "project" || table === "approval_event") continue;
			if (structural.has(table) && !legacy) {
				if (table === "unit_link")
					await tx`set constraints dependency_cycle deferred`;
				const ordered = [...graph[table]].sort(
					(a, b) => JSON.parse(a).version - JSON.parse(b).version,
				);
				const initial = ordered.filter(
					(line) => JSON.parse(line).version === 1,
				);
				await insert(table, initial);
				for (const line of ordered.slice(initial.length))
					await insert(table, [line]);
				continue;
			}
			if (table === "artwork_history") {
				// Keep PNG-bearing JSON batches small under the normal statement
				// timeout. All batches still share this restore transaction.
				let batch: string[] = [];
				let size = 0;
				for (const line of graph[table]) {
					const bytes = Buffer.byteLength(line);
					if (size + bytes > 2 * 1024 * 1024) {
						await insert(table, batch);
						batch = [];
						size = 0;
					}
					batch.push(line);
					size += bytes;
				}
				await insert(table, batch);
				continue;
			}
			if (table !== "revision") {
				await insert(table, graph[table]);
				continue;
			}
			// Approval guards require the relevant revision to be head during replay.
			const revisions = graph.revision
				.map((line) => ({ line, row: JSON.parse(line) }))
				.sort(
					(a, b) =>
						Number(a.row.kind === "claim") - Number(b.row.kind === "claim") ||
						a.row.revision_no - b.row.revision_no,
				);
			const events = graph.approval_event.map((line) => ({
				line,
				row: JSON.parse(line),
			}));
			for (const { row, line } of revisions) {
				await insert("revision", [line]);
				let prior: string | null = null;
				for (;;) {
					const event = events.find(
						(e) =>
							e.row.revision_id === row.id && e.row.prior_event_id === prior,
					);
					if (!event) break;
					await insert("approval_event", [event.line]);
					prior = event.row.id;
				}
			}
		}
		await tx`update project set planner_epoch=${String(JSON.parse(graph.project[0]).planner_epoch)}::bigint where tenant_id=${s.tenant} and id=${s.project}`;
		await tx`set constraints all immediate`;
		if (
			seal(await records(tx, legacy)) !== seal(graph) ||
			seal(await verify(tx, s, root)) !== seal(data.files)
		)
			throw Error("Restore parity failed");
		// Isolated restore only. OVERRIDING SYSTEM VALUE does not advance identities.
		// Never rewind a sequence (including on rollback or a repeated restore).
		for (const table of ["unit_observation", "canon_choice"] as const) {
			const seq = tx(`${table}_seq_seq`);
			await tx`select setval(pg_get_serial_sequence(${table},'seq'), high, true)
 from (select max(seq) high from ${tx(table)}) imported cross join ${seq}
 where high >= last_value`;
		}
		if (recovering) return { paused: false, id: data.id };
		await tx`insert into restore_receipt(tenant_id,project_id,archive_id,digest,actor_id) values(${s.tenant},${s.project},${data.id},${trustedDigest},${s.actor})`;
		return { paused: true, id: data.id };
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
}
