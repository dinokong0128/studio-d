import type { TransactionSql } from "postgres";
import { z } from "zod";
import { authorize, type Scope } from "./manuscript.ts";

export type Axis = "chronology" | "publication" | "work";
type Token = { epoch: string; version: string };
type Cursor = Token & { query: string; rank: string; id: string };
export class PlannerConflict extends Error {}
const labels = z.string().trim().min(1);
type Observation = {
	axis: "work" | "publication" | "art";
	state: string;
	evidence: string;
};
type Unit = {
	id: string;
	title: string;
	rank: string;
	manuscript: string;
	art: string;
	publication: string;
	work: string;
	plan: string;
};

export async function planner(
	tx: TransactionSql,
	scope: Scope,
	continuity: string,
) {
	const { tenant, project, actor } = await authorize(tx, scope);
	const c = z.uuid().parse(continuity);
	return {
		async namespace(universe: string, name: string, primary: boolean) {
			await tx`insert into universe values(${tenant},${project},${universe},${labels.parse(name)})`;
			await tx`insert into continuity values(${tenant},${project},${c},${universe},${name},${primary})`;
		},
		async kind(key: string, label: string) {
			await tx`insert into unit_kind values(${tenant},${project},${c},${key},${labels.parse(label)})`;
		},
		async unit(
			id: string,
			kind: string,
			plan: string,
			manuscript: string | null,
			parent: string | null,
		) {
			await tx`insert into story_unit(tenant_id,project_id,continuity_id,id,kind,plan_id,manuscript_id,parent_id)
values(${tenant},${project},${c},${id},${kind},${plan},${manuscript},${parent})`;
		},
		async reparent(id: string, parent: string | null) {
			const rows =
				await tx`update story_unit set parent_id=${parent} where tenant_id=${tenant} and project_id=${project}
and continuity_id=${c} and id=${id} and archived_at is null returning id`;
			if (!rows.length) throw new Error("Inactive unit");
		},
		async archive(id: string) {
			const rows =
				await tx`update story_unit set archived_at=clock_timestamp() where tenant_id=${tenant} and project_id=${project}
and continuity_id=${c} and id=${id} and archived_at is null returning id`;
			if (!rows.length) throw new Error("Inactive unit");
		},
		async storyline(
			id: string,
			name: string,
			role: "main" | "subplot",
			units: string[],
			anchor: string | null = null,
		) {
			await tx`insert into storyline values(${tenant},${project},${c},${id},${name},${role},${anchor})`;
			for (const unit of units)
				await tx`insert into storyline_member values(${tenant},${project},${c},${id},${unit})`;
		},
		async link(
			unit: string,
			target: string,
			kind: "requires" | "optional" | "related",
		) {
			await tx`insert into unit_link values(${tenant},${project},${c},${unit},${target},${kind})`;
		},
		async observe(unit: string, o: Observation) {
			await tx`insert into unit_observation(tenant_id,project_id,continuity_id,id,unit_id,actor_id,axis,state,evidence)
values(${tenant},${project},${c},gen_random_uuid(),${unit},${actor},${o.axis},${o.state},${o.evidence})`;
		},
		async list(id: string, board: string, axis: Axis) {
			await tx`insert into order_list(tenant_id,project_id,continuity_id,id,board,axis)
values(${tenant},${project},${c},${id},${board},${axis})`;
		},
		// Replace one board axis atomically. Omitted units are explicitly unplaced.
		// Small MVP boards always renumber, keeping integer gaps without midpoint drift.
		async reorder(
			list: string,
			expected: Token,
			placement: string[],
			receipt?: { id: string; body: string },
		) {
			const ids = z
				.array(z.uuid())
				.parse(placement)
				.map((x) => x.toLowerCase());
			if (new Set(ids).size !== ids.length)
				throw new Error("Duplicate placement");
			const [p] =
				await tx`select planner_epoch::text epoch from project where tenant_id=${tenant} and id=${project} for update`;
			if (p?.epoch !== expected.epoch)
				throw new PlannerConflict("Stale project");
			const [row] =
				await tx`update order_list set version=version+1 where tenant_id=${tenant} and project_id=${project}
 and id=${list} and continuity_id=${c} and version=${expected.version} returning version`;
			if (!row) throw new PlannerConflict("Stale list");
			const previous =
				await tx`select unit_id from order_entry where tenant_id=${tenant} and project_id=${project}
 and list_id=${list} and rank is not null order by rank`;
			await tx`insert into order_change(tenant_id,project_id,continuity_id,list_id,version,actor_id,previous,placement,command_id,command_body)
values(${tenant},${project},${c},${list},${row.version},${actor},
${JSON.stringify(previous.map((r) => r.unit_id))}::text::jsonb,${JSON.stringify(ids)}::text::jsonb,${receipt?.id ?? null},${receipt?.body ?? null}::text::jsonb)`;
			await tx`update order_entry set rank=null where tenant_id=${tenant} and project_id=${project} and list_id=${list}`;
			await tx`insert into order_entry(tenant_id,project_id,continuity_id,list_id,unit_id,rank)
select ${tenant},${project},${c},${list},id::uuid,n*1024 from jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb) with ordinality e(id,n)
on conflict(tenant_id,project_id,list_id,unit_id) do update set rank=excluded.rank`;
		},
		// One statement pins the token, projections, exclusions and results to the same MVCC snapshot.
		async next(
			list: string,
			axis: Axis,
			limit: number,
			filters: {
				storyline?: string;
				within?: string;
				search?: string;
				unpublished?: boolean;
			} = {},
			cursor?: Cursor,
		) {
			z.int().min(1).max(100).parse(limit);
			const query = JSON.stringify([
				tenant,
				project,
				c,
				list,
				axis,
				filters.storyline,
				filters.within,
				filters.search,
				filters.unpublished,
			]);
			const [row] = await tx`
with recursive subtree(id) as (
 select id from story_unit where id=${filters.within ?? null}::uuid and continuity_id=${c} and archived_at is null
 union all select child.id from story_unit child join subtree on child.parent_id=subtree.id where child.archived_at is null
), board as (
 select l.id,l.version::text version,p.planner_epoch::text epoch from order_list l join project p
 on p.tenant_id=l.tenant_id and p.id=l.project_id where l.tenant_id=${tenant} and l.project_id=${project}
 and l.id=${list} and l.continuity_id=${c} and l.axis=${axis}
), decisions as materialized (
 select tenant_id,project_id,artifact_id,revision_id,event_id,decision,body->>'title' title
 from effective_revision where tenant_id=${tenant} and project_id=${project} and kind in ('story_plan','manuscript')
), heads as materialized (
 select distinct on (artifact_id) artifact_id,id,body->>'title' title from revision
 where tenant_id=${tenant} and project_id=${project} and kind='story_plan' order by artifact_id,revision_no desc
), placements as materialized (
 select unit_id,rank from order_entry where tenant_id=${tenant} and project_id=${project} and list_id=${list}
), units as (
 select u.id,e.rank,coalesce(r.title,d.title) title,r.revision_id plan,d.id latest,u.kind,u.parent_id,m.revision_id manuscript_revision,
 r.event_id approval,
 case when m.decision='approve' then 'approved' when m.decision='revoke' then 'stale'
 when exists(select from revision d where d.tenant_id=u.tenant_id and d.project_id=u.project_id and d.artifact_id=u.manuscript_id) then 'draft' else 'absent' end manuscript,
 coalesce(s.art,'unknown') art,coalesce(s.publication,'unknown') publication,coalesce(s.work,'open') work,
 exists(select from unit_link l where l.tenant_id=u.tenant_id and l.project_id=u.project_id and l.unit_id=u.id and l.kind='requires'
 and not exists(select from current_status done where done.tenant_id=u.tenant_id and done.project_id=u.project_id and done.unit_id=l.target_id and done.axis='work' and done.state='completed')) blocked
 from story_unit u cross join board
 left join placements e on e.unit_id=u.id
 left join decisions r on r.tenant_id=u.tenant_id and r.project_id=u.project_id and r.artifact_id=u.plan_id and r.decision='approve'
 left join heads d on d.artifact_id=u.plan_id
 left join decisions m on m.tenant_id=u.tenant_id and m.project_id=u.project_id and m.artifact_id=u.manuscript_id
 left join lateral (select max(state) filter(where axis='art') art,max(state) filter(where axis='publication') publication,
 max(state) filter(where axis='work') work from current_status where tenant_id=u.tenant_id and project_id=u.project_id and unit_id=u.id) s on true
 where u.tenant_id=${tenant} and u.project_id=${project} and u.continuity_id=${c} and u.archived_at is null
 and (${filters.within ?? null}::uuid is null or u.id in (select id from subtree))
 and (${filters.storyline ?? null}::uuid is null or exists(select from storyline_member sm where sm.tenant_id=u.tenant_id and sm.project_id=u.project_id and sm.unit_id=u.id and sm.storyline_id=${filters.storyline ?? null}))
 and (${filters.search ?? ""}::text='' or strpos(lower(coalesce(r.title,d.title)),lower(${filters.search ?? ""}))>0)
), classified as (
 select *,case when plan is null then 'tentative' when rank is null then 'unplaced'
 when ${axis}::text='work' and work='completed' then 'completed'
 when ${axis}::text='work' and (blocked or work='blocked') then 'blocked'
 when ${filters.unpublished ?? false} and publication<>'unpublished' then 'publication' end reason from units
), page as (
 select id,rank::text rank,title,plan,latest,kind,parent_id,approval,manuscript_revision,manuscript,art,publication,work from classified
 where reason is null and (${cursor?.rank ?? null}::bigint is null or (rank,id)>(${cursor?.rank ?? null}::bigint,${cursor?.id ?? null}::uuid))
 order by classified.rank,id limit ${limit + 1}
)
select board.*, (select jsonb_agg(to_jsonb(g) order by g.rank::bigint,g.id) from
 (select id,rank::text,title,plan,latest,kind,parent_id,approval,manuscript_revision,manuscript,art,publication,work,reason from classified where reason is not null) g) gaps, (select jsonb_agg(page order by rank::bigint,id) from page) items,
 (select jsonb_object_agg(reason,ids) from (select reason,jsonb_agg(id order by id) ids from classified where reason is not null group by reason) x) excluded from board`;
			if (!row) throw new PlannerConflict("Unknown board axis");
			const token = { version: String(row.version), epoch: String(row.epoch) };
			if (
				cursor &&
				(cursor.query !== query ||
					cursor.epoch !== token.epoch ||
					cursor.version !== token.version)
			)
				throw new PlannerConflict("Refresh board");
			const items: Unit[] = row.items ?? [];
			const last = items[limit - 1];
			return {
				...token,
				gaps: row.gaps ?? [],
				items: items.slice(0, limit),
				excluded: (row.excluded ?? {}) as Record<string, string[]>,
				cursor:
					items.length > limit
						? { ...token, query, id: last.id, rank: last.rank }
						: undefined,
			};
		},
	};
}
