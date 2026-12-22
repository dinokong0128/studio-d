import type { TransactionSql } from "postgres";
import { z } from "zod";

const scopeSchema = z.object({
	tenant: z.uuid(),
	project: z.uuid(),
	actor: z.uuid(),
});

// Only trusted server code supplies the authenticated actor and transaction.
// Do not return this handle outside the surrounding transaction.
export async function manuscripts(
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
    where p.tenant_id = ${tenant} and p.id = ${project} and p.archived_at is null
      and a.id = ${actor} and a.kind = 'human' and m.role = 'owner'`;
	if (!grant) throw new Error("Project unavailable");
	return {
		async create(id: string) {
			await tx`insert into artifact(tenant_id,project_id,id,kind,created_by)
        values (${tenant},${project},${id},'manuscript',${actor})`;
		},
		async draft(
			artifact: string,
			text: string,
			parent: { id: string; number: number } | null,
		) {
			const [row] = await tx<{ id: string; number: number; hash: string }[]>`
        insert into revision(tenant_id,project_id,id,artifact_id,revision_no,parent_revision_id,
          manuscript_text,content_hash,created_by)
        values (${tenant},${project},gen_random_uuid(),${artifact},${parent ? parent.number + 1 : 1},
          ${parent?.id ?? null},${text},sha256(convert_to(${text},'UTF8')),${actor})
        returning id, revision_no as number, encode(content_hash,'hex') as hash`;
			return row;
		},
		async recordDecision(
			revision: string,
			decision: "approve" | "revoke",
			prior: string | null,
			reason: string,
		) {
			const [row] = await tx<{ id: string }[]>`
        insert into approval_event(tenant_id,project_id,id,revision_id,gate,decision,prior_event_id,actor_id,reason)
        values (${tenant},${project},gen_random_uuid(),${revision},'manuscript',${decision},${prior},${actor},${reason})
        returning id`;
			return row.id;
		},
	};
}
