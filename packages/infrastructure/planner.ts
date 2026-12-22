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
	// Serialize lifecycle decisions with link and observation writers.
	async function lockProject() {
		await tx`select id from project where tenant_id=${tenant} and id=${project} for update`;
	}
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
		async reactivate(id: string) {
			await lockProject();
			const [missing] =
				await tx`select 1 from current_unit_link l join story_unit target
 on target.tenant_id=l.tenant_id and target.project_id=l.project_id and target.id=l.target_id
 where l.unit_id=${id} and l.continuity_id=${c} and l.kind='requires' and target.archived_at is not null
 and not exists(select 1 from current_status s where s.unit_id=l.target_id and s.axis='work' and s.state='completed') limit 1`;
			if (missing)
				throw new PlannerConflict("Reactivate unfinished prerequisite first");
			const rows =
				await tx`update story_unit set archived_at=null where tenant_id=${tenant} and project_id=${project} and continuity_id=${c} and id=${id} and archived_at is not null returning id`;
			if (!rows.length)
				throw new PlannerConflict("Unit already active or unavailable");
		},
		async archive(id: string) {
			await lockProject();
			const [required] =
				await tx`select 1 from current_unit_link l join story_unit dependent
 on dependent.tenant_id=l.tenant_id and dependent.project_id=l.project_id and dependent.id=l.unit_id
 where dependent.archived_at is null and l.target_id=${id} and l.continuity_id=${c}
 and l.kind='requires' and not exists(select from current_status s where s.unit_id=l.target_id and s.axis='work' and s.state='completed') limit 1`;
			if (required)
				throw new PlannerConflict("Unfinished prerequisite is still required");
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
			if (kind === "requires") {
				await lockProject();
				if (
					(
						await tx`select 1 from story_unit where continuity_id=${c} and id in (${unit},${target}) and archived_at is not null`
					).length
				)
					throw new PlannerConflict("Reactivate archived units before linking");
			}
			await tx`insert into unit_link values(${tenant},${project},${c},${unit},${target},${kind})`;
		},

		async correct(
			unit: string,
			expectedEpoch: string,
			reason: string,
			change:
				| { kind: "time"; start: string | null; end: string | null }
				| { kind: "membership"; line: string; active: boolean }
				| { kind: "requires"; target: string; active: boolean },
		) {
			const [stamp] =
				await tx`select planner_epoch::text epoch from project where id=${project} for update`;
			if (stamp?.epoch !== expectedEpoch)
				throw new PlannerConflict("Stale structure");
			const why = labels.max(1000).parse(reason);
			const [live] =
				await tx`select 1 from story_unit where id=${unit} and continuity_id=${c} and archived_at is null`;
			if (!live) throw new PlannerConflict("Inactive unit");
			if (change.kind === "time") {
				const [old] =
					await tx`select version,start_id,end_id from current_unit_time where unit_id=${unit}`;
				if (!old) throw new PlannerConflict("Date the unit first");
				if (old.start_id === change.start && old.end_id === change.end)
					throw new PlannerConflict("Unchanged interval");
				await tx`insert into unit_time values(${tenant},${project},${c},${unit},${change.start},${change.end},${old.version + 1},true,${actor},${why})`;
			} else if (change.kind === "requires") {
				const [old] =
					await tx`select version,active from unit_link where unit_id=${unit} and target_id=${change.target} and kind='requires' order by version desc limit 1`;
				if (!old || old.active === change.active)
					throw new PlannerConflict("No dependency change");
				if (
					change.active &&
					(
						await tx`select 1 from story_unit where id=${change.target} and archived_at is not null`
					).length
				)
					throw new PlannerConflict("Inactive prerequisite");
				await tx`insert into unit_link values(${tenant},${project},${c},${unit},${change.target},'requires',${old.version + 1},${change.active},${actor},${why})`;
			} else {
				const [old] =
					await tx`select version,active from storyline_member where unit_id=${unit} and storyline_id=${change.line} order by version desc limit 1`;
				if (!old || old.active === change.active)
					throw new PlannerConflict("No membership change");
				await tx`insert into storyline_member values(${tenant},${project},${c},${change.line},${unit},${old.version + 1},${change.active},${actor},${why})`;
			}
		},
		async observe(unit: string, o: Observation) {
			await lockProject();
			if (
				(
					await tx`select 1 from story_unit where continuity_id=${c} and id=${unit} and archived_at is not null`
				).length
			)
				throw new PlannerConflict("Reactivate before updating status");
			await tx`insert into unit_observation(tenant_id,project_id,continuity_id,id,unit_id,actor_id,axis,state,evidence)
values(${tenant},${project},${c},gen_random_uuid(),${unit},${actor},${o.axis},${o.state},${o.evidence})`;
		},
		async list(id: string, board: string, axis: Axis) {
			await tx`insert into order_list(tenant_id,project_id,continuity_id,id,board,axis)
values(${tenant},${project},${c},${id},${board},${axis})`;
		},
		// Replace one board axis atomically. Omitted units are explicitly unplaced.
		// Use a free integer between neighbors for a single move. Renumber on gap exhaustion or a multi-unit replacement.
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
			// Replacing a complete order still requires a fresh snapshot.
			if (p?.epoch !== expected.epoch)
				throw new PlannerConflict("Stale project");
			const [row] =
				await tx`update order_list set version=version+1 where tenant_id=${tenant} and project_id=${project}
 and id=${list} and continuity_id=${c} and version=${expected.version} returning version`;
			if (!row) throw new PlannerConflict("Stale list");
			const previous =
				await tx`select unit_id,rank from order_entry where tenant_id=${tenant} and project_id=${project}
 and list_id=${list} and rank is not null order by rank`;
			await tx`insert into order_change(tenant_id,project_id,continuity_id,list_id,version,actor_id,previous,placement,command_id,command_body)
values(${tenant},${project},${c},${list},${row.version},${actor},
${JSON.stringify(previous.map((r) => r.unit_id))}::text::jsonb,${JSON.stringify(ids)}::text::jsonb,${receipt?.id ?? null},${receipt?.body ?? null}::text::jsonb)`;
			const old = previous.map((r) => String(r.unit_id));
			const first = ids.findIndex((x, i) => x !== old[i]);
			if (ids.length === old.length && first >= 0) {
				for (const candidate of [ids[first], old[first]]) {
					const index = ids.indexOf(candidate);
					const retained = previous.filter((r) => r.unit_id !== candidate);
					if (
						index < 0 ||
						retained.length !== ids.length - 1 ||
						!ids
							.filter((x) => x !== candidate)
							.every((x, i) => retained[i].unit_id === x)
					)
						continue;
					const lo = index ? BigInt(retained[index - 1].rank) : 0n;
					const hi =
						index < retained.length ? BigInt(retained[index].rank) : lo + 2048n;
					const rank = (lo + hi) / 2n;
					if (rank > lo && rank < hi && rank > 0n && rank < 10n ** 18n) {
						await tx`update order_entry set rank=${String(rank)}::bigint where tenant_id=${tenant} and project_id=${project} and list_id=${list} and unit_id=${candidate}`;
						return;
					}
				}
			}
			if (ids.length === old.length + 1 && first === old.length) {
				const rank =
					(old.length ? BigInt(previous[old.length - 1].rank) : 0n) + 1024n;
				if (rank > 0n && rank < 10n ** 18n) {
					await tx`insert into order_entry(tenant_id,project_id,continuity_id,list_id,unit_id,rank)
                values(${tenant},${project},${c},${list},${ids[first]},${String(rank)}::bigint)
                on conflict(tenant_id,project_id,list_id,unit_id) do update set rank=excluded.rank`;
					return;
				}
			}
			await tx`update order_entry set rank=null where tenant_id=${tenant} and project_id=${project} and list_id=${list}
 and rank is not null and unit_id not in (select value::uuid from jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb))`;
			await tx`insert into order_entry(tenant_id,project_id,continuity_id,list_id,unit_id,rank)
select ${tenant},${project},${c},${list},id::uuid,n*1024 from jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb) with ordinality e(id,n)
on conflict(tenant_id,project_id,list_id,unit_id) do update set rank=excluded.rank where order_entry.rank is distinct from excluded.rank`;
		},
		// One statement pins the token, projections, exclusions and results to the same MVCC snapshot.
		async next(
			list: string,
			axis: Axis,
			limit: number | "all",
			filters: {
				storyline?: string;
				within?: string;
				search?: string;
				unpublished?: boolean;
			} = {},
			cursor?: Cursor,
		) {
			if (limit !== "all") z.int().min(1).max(100).parse(limit);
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
), statuses as materialized (
 select unit_id, max(state) filter(where axis='art') art,max(state) filter(where axis='publication') publication,
 max(state) filter(where axis='work') work from current_status where tenant_id=${tenant} and project_id=${project}
 and continuity_id=${c} group by unit_id
), blockers as materialized (
 select l.unit_id,jsonb_agg(jsonb_build_object('id',t.id,'title',coalesce(a.title,h.title),'archived',t.archived_at is not null) order by t.id) blocked_by
 from current_unit_link l join story_unit t on t.id=l.target_id and t.continuity_id=l.continuity_id
 left join decisions a on a.artifact_id=t.plan_id and a.decision='approve'
 left join heads h on h.artifact_id=t.plan_id
 where l.tenant_id=${tenant} and l.project_id=${project} and l.continuity_id=${c} and l.kind='requires'
 and not exists(select from statuses done where done.unit_id=t.id and done.work='completed')
 group by l.unit_id
), units as (
 select u.id,e.rank,case when r.decision='approve' then r.title else d.title end title,
 case when r.decision='approve' then r.revision_id end plan,
 case when r.decision='approve' then 'approved' when d.id is null then 'missing'
 when r.decision='revoke' and r.revision_id=d.id then 'revoked' else 'tentative' end plan_state,
 r.event_id plan_event,r.revision_id decided_plan,r.decision plan_decision,d.id latest,u.kind,u.parent_id,m.revision_id manuscript_revision,
 case when r.decision='approve' then r.event_id end approval,
 case when m.decision='approve' then 'approved' when m.decision='revoke' then 'stale'
 when exists(select from revision d where d.tenant_id=u.tenant_id and d.project_id=u.project_id and d.artifact_id=u.manuscript_id) then 'draft' else 'absent' end manuscript,
 coalesce(s.art,'unknown') art,coalesce(s.publication,'unknown') publication,coalesce(s.work,'open') work,
 coalesce(b.blocked_by,'[]'::jsonb) blocked_by
 from story_unit u cross join board
 left join blockers b on b.unit_id=u.id
 left join placements e on e.unit_id=u.id
 left join decisions r on r.tenant_id=u.tenant_id and r.project_id=u.project_id and r.artifact_id=u.plan_id
 left join heads d on d.artifact_id=u.plan_id
 left join decisions m on m.tenant_id=u.tenant_id and m.project_id=u.project_id and m.artifact_id=u.manuscript_id
 left join statuses s on s.unit_id=u.id
 where u.tenant_id=${tenant} and u.project_id=${project} and u.continuity_id=${c} and u.archived_at is null
 and (${filters.within ?? null}::uuid is null or u.id in (select id from subtree))
 and (${filters.storyline ?? null}::uuid is null or exists(select from current_storyline_member sm where sm.tenant_id=u.tenant_id and sm.project_id=u.project_id and sm.unit_id=u.id and sm.storyline_id=${filters.storyline ?? null}))
 and (${filters.search ?? ""}::text='' or strpos(lower(case when r.decision='approve' then r.title else d.title end),lower(${filters.search ?? ""}))>0)
), classified as (
 select *,case when plan is null then plan_state when rank is null then 'unplaced'
 when ${axis}::text='work' and work='completed' then 'completed'
 when ${axis}::text='work' and (jsonb_array_length(blocked_by)>0 or work='blocked') then 'blocked'
 when ${filters.unpublished ?? false} and publication<>'unpublished' then 'publication' end reason from units
), page as (
 select id,rank::text rank,title,plan,plan_state,plan_event,decided_plan,plan_decision,blocked_by,latest,kind,parent_id,approval,manuscript_revision,manuscript,art,publication,work from classified
 where reason is null and (${cursor?.rank ?? null}::bigint is null or (rank,id)>(${cursor?.rank ?? null}::bigint,${cursor?.id ?? null}::uuid))
 order by classified.rank,id limit ${limit === "all" ? null : limit + 1}::bigint
)
select board.*, (select jsonb_agg(to_jsonb(g) order by g.rank::bigint,g.id) from
 (select id,rank::text,title,plan,plan_state,plan_event,decided_plan,plan_decision,blocked_by,latest,kind,parent_id,approval,manuscript_revision,manuscript,art,publication,work,reason from classified where reason is not null) g) gaps, (select jsonb_agg(page order by rank::bigint,id) from page) items,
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
			const take = limit === "all" ? items.length : limit;
			const last = items[take - 1];
			return {
				...token,
				gaps: row.gaps ?? [],
				items: items.slice(0, take),
				excluded: (row.excluded ?? {}) as Record<string, string[]>,
				cursor:
					items.length > take
						? { ...token, query, id: last.id, rank: last.rank }
						: undefined,
			};
		},
	};
}
