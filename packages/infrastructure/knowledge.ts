import type { TransactionSql } from "postgres";
import { z } from "zod";
import {
	authorize,
	manuscripts,
	type Scope,
	type Parent,
	type Source,
	type bodies,
} from "./manuscript.ts";

type Subject =
	{ entity: string; unit?: never } | { unit: string; entity?: never };
type Claim = z.input<typeof bodies.claim>;
type Statement = Pick<
	Claim,
	"start" | "end" | "value" | "authority" | "status" | "evidence"
>;
type Identity = {
	subject: Subject;
	predicate: string;
	object: string | null;
	unit: string | null;
};
type Evidence = {
	revision: string;
	event: string;
	hash: string;
	source: Source | null;
	body: Claim;
	pending: boolean;
	priority: number;
};

export async function knowledge(
	tx: TransactionSql,
	scope: Scope,
	continuity: string,
) {
	const { tenant, project, actor } = await authorize(tx, scope);
	const c = z.uuid().parse(continuity);
	const repo = await manuscripts(tx, scope);
	return {
		async entity(id: string, kind: string, key: string, profile: string) {
			await tx`insert into creative_entity(tenant_id,project_id,continuity_id,id,kind,stable_key,profile_id)
 values(${tenant},${project},${c},${id},${kind},${key},${profile})`;
		},
		async anchor(
			id: string,
			key: string,
			label: string,
			ordinal: number | null,
			precision: "exact" | "approximate" | "unknown",
		) {
			await tx`insert into story_time values(${tenant},${project},${c},${id},${key},${label},${ordinal === null ? null : z.int().parse(ordinal)},${precision})`;
		},
		async dateUnit(unit: string, start: string | null, end: string | null) {
			await tx`insert into unit_time values(${tenant},${project},${c},${unit},${start},${end})`;
		},
		async canon(account: string, object: string, enabled: boolean) {
			await tx`insert into canon_choice(tenant_id,project_id,continuity_id,id,account,source_object,enabled,actor_id)
values(${tenant},${project},${c},gen_random_uuid(),${account},${object},${enabled},${actor})`;
		},
		async identify(artifact: string, k: Identity) {
			await repo.create(artifact, "claim");
			await tx`insert into knowledge_claim(tenant_id,project_id,continuity_id,artifact_id,subject_entity,subject_unit,predicate,object_entity,scope_unit)
 values(${tenant},${project},${c},${artifact},${k.subject.entity ?? null},${k.subject.unit ?? null},${k.predicate},${k.object},${k.unit})`;
		},
		async propose(
			artifact: string,
			statement: Statement,
			parent: Parent,
			source?: Source,
		) {
			const [k] =
				await tx`select coalesce(subject_entity,subject_unit) subject,predicate,object_entity as object,scope_unit as unit
from knowledge_claim where tenant_id=${tenant} and project_id=${project} and continuity_id=${c} and artifact_id=${artifact}`;
			if (!k) throw new Error("Missing claim");
			return repo.propose(
				artifact,
				"claim",
				{ ...statement, ...k, continuity: c },
				parent,
				source,
			);
		},
		// Historical review deliberately ignores current effectiveness. The caller pins both IDs.
		async pinned(revision: string, event: string) {
			const [row] =
				await tx`select r.id revision,e.id event,r.body,r.source,encode(r.content_hash,'hex') as hash
 from revision r join approval_event e on e.tenant_id=r.tenant_id and e.project_id=r.project_id and e.revision_id=r.id
 where r.tenant_id=${tenant} and r.project_id=${project} and r.claim_continuity=${c}
 and r.id=${revision} and e.id=${event} and e.decision='approve' and e.gate='claim'`;
			return row ?? null;
		},
		// A single fact lookup for the retrieval boundary, with no ranking by recency.
		// An uncertain boundary can block the fact, never establish applicability.
		async fact(
			subject: Subject,
			predicate: string,
			unit: string | null,
			at: string | null,
		) {
			// Find the claims first. effective_revision is only cheap for known artifacts.
			const claims =
				await tx`select artifact_id from knowledge_claim k where k.tenant_id=${tenant} and k.project_id=${project} and k.continuity_id=${c}
 and k.subject_entity is not distinct from ${subject.entity ?? null}::uuid
 and k.subject_unit is not distinct from ${subject.unit ?? null}::uuid and k.predicate=${predicate}
 and (k.scope_unit is null or k.scope_unit=${unit})`;
			const candidates = await tx<Evidence[]>`
with applicable as (
 select e.revision_id revision,e.event_id event,e.body,e.source,encode(e.content_hash,'hex') hash,
 case e.body->>'authority' when 'exception' then 3 when 'canon' then 1 else 2 end priority,
 case when e.body#>>'{start,kind}'='unbounded' then true
      when lo.precision='exact' and moment.precision='exact' then lo.ordinal<=moment.ordinal end started,
 case when e.body#>>'{end,kind}'='unbounded' then true
      when hi.precision='exact' and moment.precision='exact' then moment.ordinal<hi.ordinal end ongoing,
 (e.body->>'status'<>'asserted' or (r.evidence_id is not null and not exists(
 select from effective_revision input where input.tenant_id=k.tenant_id and input.project_id=k.project_id
 and input.artifact_id=cited.artifact_id and input.revision_id=r.evidence_id and input.decision='approve'))) uncertain
 from knowledge_claim k join effective_revision e on e.tenant_id=k.tenant_id and e.project_id=k.project_id
 and e.artifact_id=k.artifact_id and e.decision='approve'
 join revision r on r.tenant_id=k.tenant_id and r.project_id=k.project_id and r.id=e.revision_id
 left join revision cited on cited.tenant_id=k.tenant_id and cited.project_id=k.project_id and cited.id=r.evidence_id
 left join story_time lo on lo.tenant_id=k.tenant_id and lo.project_id=k.project_id and lo.id=r.claim_start
 left join story_time hi on hi.tenant_id=k.tenant_id and hi.project_id=k.project_id and hi.id=r.claim_end
 left join story_time moment on moment.tenant_id=k.tenant_id and moment.project_id=k.project_id
 and moment.continuity_id=k.continuity_id and moment.id=${at}
 where k.tenant_id=${tenant} and k.project_id=${project}
 and k.artifact_id=any(${claims.map((x) => String(x.artifact_id))}::uuid[]) and e.artifact_id=any(${claims.map((x) => String(x.artifact_id))}::uuid[])
 and (${unit}::uuid is null or exists(select from story_unit u where u.tenant_id=k.tenant_id and u.project_id=k.project_id
 and u.continuity_id=k.continuity_id and u.id=${unit} and u.archived_at is null))
 and (e.body->>'authority'<>'canon' or (select enabled from canon_choice opt where opt.tenant_id=k.tenant_id
 and opt.project_id=k.project_id and opt.continuity_id=k.continuity_id and opt.account=e.source->>'account'
 and opt.source_object=e.source->>'object' order by seq desc limit 1))
)
select *, (uncertain or started is null or ongoing is null) pending from applicable
 where started is not false and ongoing is not false order by priority desc,revision`;
			const evidence = candidates.filter(
				(r) => r.priority === candidates[0].priority,
			);
			const values = new Set(
				evidence
					.filter((r) => !r.pending)
					.map((r) => JSON.stringify([r.body.object, r.body.value])),
			);
			if (values.size > 1 || evidence.some((r) => r.body.status === "disputed"))
				return { state: "conflict", evidence } as const;
			if (!evidence.length || evidence.some((r) => r.pending))
				return { state: "unknown", evidence } as const;
			return {
				state: "resolved",
				value: evidence[0].body.value,
				evidence,
			} as const;
		},
	};
}
