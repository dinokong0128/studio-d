import { studio, type Query as StudioQuery } from "./studio.ts";
import { readImage } from "./artwork.ts";
import type { artwork } from "@studio/infrastructure";
import { author } from "./author.ts";
import type { AuthorCommand } from "@studio/contracts";
import {
	archiveLimit,
	archiveSize,
	client,
	authorize,
	planner,
	PlannerConflict,
	type Scope,
	type TransactionSql,
} from "@studio/infrastructure";
import {
	board,
	workspace,
	receipt,
	type Move,
	type Query,
} from "@studio/contracts";

export class Denied extends Error {}
export type Grant = {
	service?: Awaited<ReturnType<typeof artwork>>;
	scope: Scope;
	continuity: string;
	board: string;
	source: "local" | "stdio";
	authorRoot?: string;
	setup: (tx: TransactionSql) => Promise<void>;
	active: () => boolean;
	confirm?: (m: Readonly<Move>) => Promise<boolean>;
};

export function planning(g: Grant, project: string) {
	const { scope, continuity: c } = g;
	function check() {
		if (!g.active() || scope.project !== project) throw new Denied();
	}
	check();
	function run<T>(write: boolean, fn: (tx: TransactionSql) => Promise<T>) {
		return client.begin(
			write ? "read write" : "isolation level repeatable read read only",
			async (tx) => {
				await g.setup(tx);
				await authorize(tx, scope).catch(() => {
					throw new Denied();
				});
				check();
				const result = await fn(tx);
				check();
				return result;
			},
		);
	}
	async function list(tx: TransactionSql, axis: string) {
		const [l] =
			await tx`select l.id,l.version::text version,c.name from order_list l join continuity c on c.id=l.continuity_id
 where l.project_id=${project} and l.continuity_id=${c} and l.board=${g.board} and l.axis=${axis}`;
		if (!l) throw new Denied();
		return l;
	}
	return {
		async image(body: Parameters<typeof readImage>[1]) {
			if (g.source !== "local" || !g.authorRoot || !g.service)
				throw new Denied();
			const bytes = await readImage(g.service, body).catch(() => {
				throw new PlannerConflict();
			});
			check();
			return bytes;
		},
		async studio(q: StudioQuery) {
			const { service, authorRoot: root } = g;
			if (g.source !== "local" || !service || !root) throw new Denied();
			const a = q.action;
			try {
				if (a.kind === "profile" || a.kind === "shot" || a.kind === "pin") {
					// studio() locks the project through contexts(..., true) before
					// checking shot identity and the parent revision of a profile.
					await run(true, (tx) => studio(tx, scope, c, root, q));
					return { saved: true };
				}
				const data = await run(false, (tx) =>
					studio(tx, scope, c, root, { ...q, action: { kind: "read" } }),
				);
				if (!data) throw new PlannerConflict();
				if (a.kind === "read")
					return {
						...data,
						workflow: data.run ? await summary(service, data.run) : null,
					};
				// This snapshot filters proposal inputs only. It cannot authorize
				// dispatch. Approval and grant each check fresh previews, and
				// replan checks both workflow version and project epoch on write.
				if (a.kind === "scope" || a.kind === "start") {
					const seen = new Set<string>();
					for (const x of a.steps) {
						const shot = data.shots.find((y) => y.context === x.context);
						if (
							!shot?.ready ||
							seen.has(shot.id) ||
							(!shot.compact && x.route === "compact")
						)
							throw new PlannerConflict();
						seen.add(shot.id);
					}
				}
				if (a.kind === "start")
					return await service.startStudio(a.key, q.revision, q.event, a.steps);
				if (a.run !== data.run) throw new PlannerConflict();
				if (a.kind === "replan") {
					// The Studio may refresh blocked, unsubmitted work only. Paid outcomes
					// and uncertain receipts remain with the existing recovery workflow.
					const current = await service.inspect(a.run);
					for (const { context, next } of a.replacements) {
						const x = current.state.steps.find(
							(step) => step.context === context,
						);
						if (
							x?.status !== "blocked" ||
							x.attempts.length ||
							!data.shots.some((y) => y.ready && y.context === next)
						)
							throw new PlannerConflict();
					}
				}
				const { key, run: target, version, ...command } = a;
				if (a.kind === "simulate" && a.expires > Date.now() + 610000)
					throw new PlannerConflict();
				return await service.control(
					key,
					target,
					version,
					a.kind === "simulate"
						? {
								kind: "grant",
								grant: {
									plan: a.plan,
									contexts: a.contexts,
									expires: a.expires,
									currency: "SIM",
									cap: a.contexts.length * 10,
									attempts: 1,
									corrections: 0,
								},
							}
						: command,
				);
			} catch (e) {
				check();
				if (e instanceof Denied) throw e;
				throw new PlannerConflict();
			}
		},
		sheet(unit?: string) {
			const root = g.authorRoot;
			if (g.source !== "local" || !root) throw new Denied();
			return run(false, async (tx) => ({
				...(await (await author(tx, scope, c, root, false)).read(unit)),
				...(g.service ? { studio: true } : {}),
			}));
		},
		backup() {
			if (g.source !== "local" || !g.authorRoot) throw new Denied();
			return run(false, async (tx) => ({
				used: (await archiveSize(tx, scope)) / archiveLimit,
			}));
		},
		// Every write locks the project row before it can commit. Taking that lock
		// after the write has left this process proves that PostgreSQL ended it too,
		// even if the connection was lost during its commit.
		async settle(finished: () => Promise<void>) {
			if (g.source !== "local" || !g.authorRoot) throw new Denied();
			await finished();
			return run(true, async (tx) => {
				await tx`select id from project where id=${project} for update`;
				return { settled: true as const };
			});
		},
		edit(input: AuthorCommand) {
			const root = g.authorRoot;
			if (g.source !== "local" || !root) throw new Denied();
			return run(true, async (tx) =>
				(await author(tx, scope, c, root, true)).save(input.change),
			).catch((e) => {
				// The client names what it creates, so a repeated command is refused.
				if (e.code === "23505") throw new PlannerConflict();
				throw e;
			});
		},
		read(q: Query) {
			return run(false, async (tx) => {
				const l = await list(tx, q.axis);
				const p = await planner(tx, scope, c);
				const page = await p.next(l.id, q.axis, q.limit, q.filters, q.cursor);
				const lines =
					await tx`select id,name,role from storyline where continuity_id=${c} order by name,id`;
				const parents = await tx`with parents as materialized (
 select distinct parent_id from story_unit where continuity_id=${c} and archived_at is null and parent_id is not null
), approved as materialized (
 select artifact_id,body from effective_revision where kind='story_plan' and decision='approve'
)
 select u.id,coalesce(e.body,d.body)->>'title' title from story_unit u
 join parents on parents.parent_id=u.id left join approved e on e.artifact_id=u.plan_id
 left join lateral(select body from revision where artifact_id=u.plan_id order by revision_no desc limit 1)d on true
 where u.continuity_id=${c} and u.archived_at is null order by title,u.id`;
				return board.parse({
					...page,
					project,
					axis: q.axis,
					list: l.id,
					name: l.name,
					lines,
					parents,
				});
			});
		},
		inspect(unit: string) {
			if (g.source !== "local") throw new Denied();
			return run(false, async (tx) => {
				const [u] = await tx`select plan_id,manuscript_id from story_unit u
 where u.id=${unit} and u.continuity_id=${c} and u.archived_at is null`;
				if (!u) throw new Denied();
				const time =
					await tx`select t.id,t.label,x.edge from current_unit_time d cross join lateral(values(d.start_id,'Start'),(d.end_id,'End')) x(id,edge) join story_time t on t.id=x.id where d.unit_id=${unit} order by x.edge desc`;
				const revisions =
					await tx`select r.id,r.artifact_id,r.kind,r.revision_no,r.body,r.manuscript_text,r.source->>'version' source_version,
 a.id event_id,a.decision,exists(select from effective_revision where revision_id=r.id and decision='approve') effective,
 coalesce((select jsonb_agg(jsonb_build_object('id',id,'paragraph',paragraph,'start_point',start_point,'end_point',end_point,'quote',quote) order by paragraph,start_point,id) from source_span where revision_id=r.id),'[]') spans
 from revision r left join approval_event a on a.revision_id=r.id and not exists(select from approval_event where prior_event_id=a.id)
 where r.artifact_id in (${u.plan_id},${u.manuscript_id}) order by r.kind desc,r.revision_no desc`;
				return workspace.parse({ unit, time, revisions });
			});
		},
		async move(m: Move) {
			const confirm = g.confirm;
			if (!confirm) throw new Denied();
			const body = JSON.stringify({ ...m, source: g.source });
			// Preflight before asking the owner. Recheck under the project lock after consent.
			const attempt = (write: boolean) =>
				run(write, async (tx) => {
					const [current] = write
						? await tx`select planner_epoch::text epoch from project where id=${project} for update`
						: await tx`select planner_epoch::text epoch from project where id=${project}`;
					check();
					const l = await list(tx, m.axis);
					if (l.id !== m.list) throw new Denied();
					if ((await tx`select 1 from restore_receipt`).length)
						throw new Denied();
					const [prior] =
						await tx`select version::text version,actor_id,command_body=${body}::text::jsonb matches from order_change where command_id=${m.command}`;
					const result = (version: string) =>
						receipt.parse({ command: m.command, list: m.list, version });
					if (prior) {
						if (!prior.matches || prior.actor_id !== scope.actor)
							throw new PlannerConflict();
						return result(prior.version);
					}
					if (
						BigInt(m.epoch) > BigInt(current.epoch) ||
						l.version !== m.version
					)
						throw new PlannerConflict();
					const rows =
						await tx`select e.unit_id, u.archived_at is not null as hidden from order_entry e join story_unit u on u.tenant_id=e.tenant_id and u.project_id=e.project_id and u.id=e.unit_id where e.list_id=${m.list} and rank is not null order by rank`;
					const ids = rows
						.filter((r) => !r.hidden)
						.map((r) => String(r.unit_id));
					const next = ids.filter((x) => x !== m.unit);
					const pos = m.before === null ? next.length : next.indexOf(m.before);
					if (ids.length === next.length || pos < 0) throw new Denied();
					if (ids[pos] === m.unit) throw new PlannerConflict();
					next.splice(pos, 0, m.unit);
					if (!write) return null;
					const p = await planner(tx, scope, c);
					// Move among active entries only. Archived slots retain their position.
					let active = 0;
					const placement = rows.map((r) =>
						r.hidden ? String(r.unit_id) : next[active++],
					);
					// Rebase only this bounded move on the locked, freshly read list.
					await p.reorder(
						m.list,
						{ version: m.version, epoch: current.epoch },
						placement,
						{ id: m.command, body },
					);
					return result(String(BigInt(m.version) + 1n));
				});
			const prior = await attempt(false);
			if (prior) return prior;
			if (!(await confirm(Object.freeze(m)))) throw new Denied();
			check();
			const saved = await attempt(true);
			if (!saved) throw new PlannerConflict();
			return saved;
		},
	};
}

async function summary(service: NonNullable<Grant["service"]>, id: string) {
	const { version, state, budget } = await service.inspect(id);
	return {
		id,
		version,
		budget,
		plan: state.plan,
		control: state.control,
		approval: state.approval,
		grant: state.grant,
		steps: state.steps.map((x) => ({
			context: x.context,
			shot: x.shot,
			attempts: x.attempts.length,
			requires: x.requires,
			status: x.status,
			reason: x.reason,
			route: x.route,
			manifest: x.manifest,
			proposal: x.proposal,
			candidate: x.attempts.find((a) => a.status === "verified")?.candidate,
		})),
	};
}
export type Workflow = Awaited<ReturnType<typeof summary>>;
