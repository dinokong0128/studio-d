import { randomUUID } from "node:crypto";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import { blobs, fence, seal, sha } from "./blobs.ts";
import { authorize, manuscripts, type Scope } from "./manuscript.ts";

const label = z
	.string()
	.min(1)
	.refine((x) => x.trim() === x);
const input = z.strictObject({
	command: z.uuid(),
	artifact: z.uuid(),
	expected: z.uuid().nullable(),
	provider: z.literal("local-file"),
	account: label,
	object: label,
	version: label,
	name: label,
	bytes: z.instanceof(Buffer),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	attachments: z.array(
		z.strictObject({
			label,
			mime: label,
			bytes: z.instanceof(Buffer),
			digest: z.string(),
		}),
	),
});
export type ImportFile = z.input<typeof input>;
export function parseText(bytes: Buffer) {
	const text = new TextDecoder("utf-8", {
		fatal: true,
		ignoreBOM: true,
	}).decode(bytes);
	if (!text.trim() || text.includes("\0")) throw Error("Invalid text");
	return {
		text,
		paragraphs: text
			.split(/\r\n|\n|\r/)
			.map((text, id) => ({
				id,
				text,
				kind: /^#{1,6} /.test(text)
					? "heading"
					: /^[-*] /.test(text)
						? "item"
						: "paragraph",
			})),
	};
}
export async function importFile(
	tx: TransactionSql,
	s: Scope,
	root: string,
	file: ImportFile,
) {
	const { bytes: raw, attachments: files, ...request } = input.parse(file);
	const bytes = Buffer.from(raw);
	const attachments = files.map((a) => ({ ...a, bytes: Buffer.from(a.bytes) }));
	const {
		artifact,
		command,
		expected,
		account,
		object,
		version,
		name,
		provider,
		sha256,
	} = request;
	if (
		sha(bytes) !== sha256 ||
		attachments.some((a) => sha(a.bytes) !== a.digest)
	)
		throw Error("Byte mismatch");
	const { text, paragraphs } = parseText(bytes);
	const material = {
		schema: 1,
		paragraphs,
		attachments: attachments.map(({ label, mime, digest }) => ({
			label,
			mime,
			digest,
		})),
	};
	const content = seal(material);
	const { tenant, project, actor } = await authorize(tx, s);
	const payload = seal({ request, actor, content });
	await fence(tx, s);
	const repo = await manuscripts(tx, s);
	const [retry] =
		await tx`select revision_id,payload from source_observation where tenant_id=${tenant} and project_id=${project} and command_id=${command}`;
	if (retry) {
		if (retry.payload !== payload) throw Error("Command conflict");
		return retry.revision_id as string;
	}
	const [binding] =
		await tx`select * from source_binding where tenant_id=${tenant} and project_id=${project}
 and (artifact_id=${artifact} or (provider=${provider} and account=${account} and object_id=${object}))`;
	if (
		binding &&
		(binding.artifact_id !== artifact ||
			binding.account !== account ||
			binding.object_id !== object ||
			binding.provider !== provider)
	)
		throw Error("Binding conflict");
	const [head] =
		await tx`select r.id,r.revision_no as number,s.content_digest from revision r left join source_snapshot s on
 s.tenant_id=r.tenant_id and s.project_id=r.project_id and s.revision_id=r.id
 where r.tenant_id=${tenant} and r.project_id=${project} and r.artifact_id=${artifact} order by r.revision_no desc limit 1`;
	const [seen] =
		await tx`select o.digest,s.content_digest from source_observation o join source_snapshot s using(tenant_id,project_id,revision_id)
 where o.tenant_id=${tenant} and o.project_id=${project} and o.artifact_id=${artifact} and o.version=${version} limit 1`;
	if (seen && (seen.digest !== sha256 || seen.content_digest !== content))
		throw Error("Version conflict");
	if (
		head?.content_digest !== content &&
		((head?.id ?? null) !== expected || (head && !head.content_digest))
	)
		throw Error("Refresh required");
	if (!binding) {
		await repo.create(artifact);
		await tx`insert into source_binding(tenant_id,project_id,artifact_id,provider,account,object_id) values(${tenant},${project},${artifact},${provider},${account},${object})`;
	}
	const store = await blobs(tx, s, root);
	await store.put(bytes, sha256);
	for (const a of attachments) await store.put(a.bytes, a.digest);
	let id: string = head?.id;
	if (head?.content_digest !== content) {
		const source = { account, object, version, sha256 };
		const revision = await repo.draft(
			artifact,
			text,
			head ? { id: head.id, number: head.number } : null,
			source,
		);
		id = revision.id;
		const signature = seal({
			provider,
			artifact,
			id,
			parent: head?.id ?? null,
			source,
			content,
			hash: revision.hash,
		});
		await tx`insert into source_snapshot values(${tenant},${project},${id},${artifact},${revision.number},${JSON.stringify(material)}::text::jsonb,${content},${signature})`;
		for (const [index, a] of attachments.entries())
			await tx`insert into source_attachment values(${tenant},${project},${id},${index},${a.digest},${a.mime},${a.label})`;
	}
	await tx`insert into source_observation(tenant_id,project_id,command_id,artifact_id,revision_id,version,display_name,digest,payload,actor_id)
 values(${tenant},${project},${command},${artifact},${id},${version},${name},${sha256},${payload},${actor})`;
	return id;
}

export async function locate(
	tx: TransactionSql,
	s: Scope,
	revision: string,
	paragraph: number,
	start: number,
	quote: string,
) {
	const { tenant, project } = await authorize(tx, s);
	const id = randomUUID();
	await tx`insert into source_span(tenant_id,project_id,id,revision_id,paragraph,start_point,quote)
 values(${tenant},${project},${id},${revision},${paragraph},${start},${quote})`;
	return id;
}

export async function reconcile(
	tx: TransactionSql,
	s: Scope,
	span: string,
	target: string,
) {
	const { tenant, project } = await authorize(tx, s);
	const [r] =
		await tx`select old.material->'paragraphs'->p.paragraph as origin,n.material->'paragraphs' as candidates,p.start_point,p.quote
 from source_span p join source_snapshot old using(tenant_id,project_id,revision_id)
 join source_snapshot n using(tenant_id,project_id,artifact_id)
 where p.tenant_id=${tenant} and p.project_id=${project} and p.id=${span} and n.revision_id=${target}`;
	if (!r) throw Error("Incompatible source");
	const hits = r.candidates.filter(
		(x: { text: string }) => x.text === r.origin.text,
	);
	return {
		review: true,
		candidate:
			hits.length === 1
				? { paragraph: hits[0].id, start: r.start_point, quote: r.quote }
				: null,
	};
}
