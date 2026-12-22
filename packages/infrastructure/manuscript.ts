import type { TransactionSql } from "postgres";
import { z } from "zod";

const scopeSchema = z.object({
	tenant: z.uuid(),
	project: z.uuid(),
	actor: z.uuid(),
});

export type Scope = z.input<typeof scopeSchema>;
const sourceSchema = z.strictObject({
	account: z.string().trim().min(1),
	object: z.string().trim().min(1),
	version: z.string().trim().min(1),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type Source = z.input<typeof sourceSchema>;
export type Parent = { id: string; number: number } | null;
export type Gate = "manuscript" | "story_plan" | "entity_profile" | "claim";
const label = z.string().trim().min(1);
const bound = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("anchor"), anchor: z.uuid() }),
	z.strictObject({ kind: z.literal("unbounded") }),
	z.strictObject({ kind: z.literal("unknown") }),
]);
export const bodies = {
	claim: z.strictObject({
		continuity: z.uuid(),
		subject: z.uuid(),
		predicate: label,
		object: z.uuid().nullable(),
		unit: z.uuid().nullable(),
		value: z.union([
			label,
			z.boolean(),
			z.number(),
			z.record(label, z.json()),
			z.null(),
		]),
		authority: z.enum(["owner", "manuscript", "canon", "exception"]),
		evidence: z.uuid().nullable(),
		status: z.enum(["asserted", "unknown", "disputed"]),
		start: bound,
		end: bound,
	}),
	story_plan: z.strictObject({
		title: label,
		synopsis: z.string(),
		intent: label,
		completion: label,
	}),
	entity_profile: z.strictObject({
		name: label,
		aliases: z.array(label),
		traits: z.record(label, z.json()),
	}),
};

// Only trusted server code supplies the authenticated actor and transaction.
// Do not return this handle outside the surrounding transaction.
export async function authorize(
	tx: TransactionSql,
	scope: z.input<typeof scopeSchema>,
) {
	const { tenant, project, actor } = scopeSchema.parse(scope);
	await tx`select set_config('studio.tenant', ${tenant}, true),
    set_config('studio.project', ${project}, true),
    set_config('studio.actor', ${actor}, true)`;
	const [grant] = await tx`select 1 from project p
    join tenant_membership m on m.tenant_id = p.tenant_id
    join principal a on a.id = m.principal_id
    where row_security_active('project') and row_security_active('revision') and p.tenant_id = ${tenant} and p.id = ${project} and p.archived_at is null
      and a.id = ${actor} and a.kind = 'human' and m.role = 'owner'`;
	if (!grant) throw new Error("Project unavailable");
	return { tenant, project, actor };
}

export async function manuscripts(tx: TransactionSql, scope: Scope) {
	const { tenant, project, actor } = await authorize(tx, scope);
	return {
		async effective(artifact: string, gate: Gate) {
			const [row] =
				await tx`select revision_id,event_id,body,manuscript_text,source,encode(content_hash,'hex') as hash
from effective_revision where tenant_id=${tenant} and project_id=${project}
and artifact_id=${artifact} and kind=${gate} and decision='approve'`;
			return row ?? null;
		},
		async create(id: string, kind: Gate = "manuscript") {
			await tx`insert into artifact(tenant_id,project_id,id,kind,created_by)
        values (${tenant},${project},${id},${kind},${actor})`;
		},
		async draft(
			artifact: string,
			text: string,
			parent: Parent,
			source?: Source,
		) {
			const [row] = await tx<{ id: string; number: number; hash: string }[]>`
        insert into revision(tenant_id,project_id,id,artifact_id,revision_no,parent_revision_id,
          manuscript_text,source,content_hash,created_by)
        values (${tenant},${project},gen_random_uuid(),${artifact},${parent ? parent.number + 1 : 1},
          ${parent?.id ?? null},${text},${source ? JSON.stringify(sourceSchema.parse(source)) : null}::text::jsonb,sha256(convert_to(${text},'UTF8')),${actor})
        returning id, revision_no as number, encode(content_hash,'hex') as hash`;
			return row;
		},
		async propose(
			artifact: string,
			kind: keyof typeof bodies,
			input: unknown,
			parent: Parent,
			source?: Source,
		) {
			const body = JSON.stringify(bodies[kind].parse(input));
			const [row] = await tx<{ id: string; number: number; hash: string }[]>`
insert into revision(tenant_id,project_id,id,artifact_id,revision_no,parent_revision_id,
kind,body,source,content_hash,created_by) values
(${tenant},${project},gen_random_uuid(),${artifact},${parent ? parent.number + 1 : 1},${parent?.id ?? null},
${kind},${body}::text::jsonb,${source ? JSON.stringify(sourceSchema.parse(source)) : null}::text::jsonb,
sha256(convert_to(${body}::text::jsonb::text,'UTF8')),${actor})
returning id,revision_no as number,encode(content_hash,'hex') as hash`;
			return row;
		},
		async recordDecision(
			revision: string,
			decision: "approve" | "revoke",
			prior: string | null,
			reason: string,
			gate: Gate = "manuscript",
		) {
			const [row] = await tx<{ id: string }[]>`
        insert into approval_event(tenant_id,project_id,id,revision_id,gate,decision,prior_event_id,actor_id,reason)
        values (${tenant},${project},gen_random_uuid(),${revision},${gate},${decision},${prior},${actor},${reason})
        returning id`;
			return row.id;
		},
	};
}
