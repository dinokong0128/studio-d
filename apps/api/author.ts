import { randomUUID as uuid } from "node:crypto";
import type { TransactionSql, Scope } from "@studio/infrastructure";
import { planner, PlannerConflict } from "@studio/infrastructure";
import { authorSheet, type AuthorCommand } from "@studio/contracts";
import {
	manuscripts,
	knowledge,
	contexts,
	shotRequirements,
	type Shot,
	importFile,
	locate,
	parseText,
	seal,
	sha,
} from "@studio/infrastructure";

export async function author(
	tx: TransactionSql,
	s: Scope,
	c: string,
	root: string,
	write: boolean,
) {
	// Saves serialize on the project row. Reads rely on the caller's snapshot.
	const [stamp] =
		await tx`select planner_epoch::text epoch from project where id=${s.project} ${write ? tx`for update` : tx``}`;
	if (!stamp) throw new PlannerConflict();
	const { epoch } = stamp;
	const p = await planner(tx, s, c),
		repo = await manuscripts(tx, s),
		k = await knowledge(tx, s, c);
	async function draft(unit: string) {
		const [d] = await tx<
			{
				unit: string;
				plan_id: string;
				manuscript_id: string;
				plan: string;
				revision_no: number;
				title: string;
				synopsis: string;
				manuscript: string;
				text: string;
				day: number | null;
				moment: string | null;
				plan_ok: boolean;
				text_ok: boolean;
				plan_event: string | null;
				text_event: string | null;
				time_version: number | null;
			}[]
		>`select u.id as unit,u.plan_id,u.manuscript_id,r.id as plan,r.revision_no,r.body,r.body->>'title' as title,r.body->>'synopsis' as synopsis,m.id as manuscript,m.manuscript_text as text,
 t.ordinal::int as day,t.id as moment,d.version as time_version,
 exists(select from effective_revision where artifact_id=u.plan_id and revision_id=r.id and decision='approve') plan_ok,
 exists(select from effective_revision where artifact_id=u.manuscript_id and revision_id=m.id and decision='approve') text_ok,
 (select event_id from effective_revision where artifact_id=u.plan_id and revision_id=r.id) plan_event,
 (select event_id from effective_revision where artifact_id=u.manuscript_id and revision_id=m.id) text_event
 from story_unit u
 join lateral(select * from revision where artifact_id=u.plan_id order by revision_no desc limit 1) r on true
 join lateral(select * from revision where artifact_id=u.manuscript_id order by revision_no desc limit 1) m on true
 left join current_unit_time d on d.unit_id=u.id left join story_time t on t.id=d.start_id and t.precision='exact'
 where u.id=${unit} and u.archived_at is null and u.continuity_id=${c}`;
		if (!d) throw new PlannerConflict("Unit unavailable");
		// Conflicts are judged against this chapter, never against unrelated work.
		const { plan, manuscript, plan_ok, text_ok, time_version } = d;
		const base = seal({ plan, manuscript, plan_ok, text_ok, time_version });
		return { ...d, base, approved: plan_ok && text_ok };
	}
	async function read(unit?: string) {
		const units =
			await tx`select u.id,r.body->>'title' title,exists(select from current_unit_link where unit_id=${unit ?? null} and target_id=u.id and kind='requires') required
 from story_unit u join lateral(select body from revision where artifact_id=u.plan_id order by revision_no desc limit 1) r on true
 where u.continuity_id=${c} and u.archived_at is null order by title,u.id`;
		const lines =
			await tx`select id,name,exists(select from current_storyline_member where unit_id=${unit ?? null} and storyline_id=l.id) member from storyline l where continuity_id=${c} order by name,id`;
		const selected = unit ? await draft(unit) : null;
		const attempts = [];
		if (unit) {
			const ctx = await contexts(tx, s, root, false);
			for (const a of await tx`select id,manifest#>>'{shot,intent}' intent,revision_id as source from shot_attempt where unit_id=${unit} order by created_at desc limit 10`) {
				const check = await ctx.recheck(a.id);
				const review =
					check.interrupt &&
					selected?.approved &&
					a.source !== selected.manuscript
						? await ctx.reviewSource(a.id)
						: null;
				attempts.push({
					...a,
					review: check.interrupt,
					match: !!review?.candidates.every((x) => x.candidate),
					reasons: check.reasons,
				});
			}
		}
		return authorSheet.parse({ units, lines, draft: selected, attempts });
	}
	async function correctDay(
		unit: string,
		current: number | null,
		{ day, reason }: { day: number; reason: string },
	) {
		if (day === current) throw new PlannerConflict("Unchanged day");
		// Correct the interval against the stamp after inserting its immutable anchor.
		const moment = uuid();
		await k.anchor(moment, moment, `Day ${day}`, day, "exact");
		const [next] =
			await tx`select planner_epoch::text epoch from project where id=${s.project}`;
		await p.correct(unit, next.epoch, reason, {
			kind: "time",
			start: moment,
			end: moment,
		});
	}
	async function save(change: AuthorCommand["change"]) {
		if (!write) throw new PlannerConflict();
		const { unit } = change;
		const d = change.kind === "create" ? null : await draft(unit);
		if (change.kind !== "create" && change.base !== d?.base)
			throw new PlannerConflict();
		if (change.kind === "create" || change.kind === "edit") {
			const plan = d?.plan_id ?? uuid(),
				artifact = d?.manuscript_id ?? uuid();
			if (!d) await repo.create(plan, "story_plan");
			if (!d || change.title !== d.title || change.synopsis !== d.synopsis)
				await repo.propose(
					plan,
					"story_plan",
					{
						title: change.title,
						synopsis: change.synopsis,
						intent: "Chapter",
						completion: "Owner review",
					},
					d ? { id: d.plan, number: d.revision_no } : null,
				);
			if (d?.text !== change.text) {
				const bytes = Buffer.from(change.text);
				await importFile(tx, s, root, {
					command: uuid(),
					artifact,
					expected: d?.manuscript ?? null,
					provider: "local-file",
					account: "synthetic-author",
					object: artifact,
					version: uuid(),
					name: "chapter.txt",
					attachments: [],
					bytes,
					sha256: sha(bytes),
				});
			}
			if (change.kind === "create") {
				await p.unit(unit, "chapter", plan, artifact, null);
				const moment = uuid();
				await k.anchor(
					moment,
					moment,
					`Day ${change.day}`,
					change.day,
					"exact",
				);
				await k.dateUnit(unit, moment, moment);
				for (const l of await tx`select id,version::text version from order_list where continuity_id=${c} and board='main' order by id`) {
					const entries =
						await tx`select unit_id from order_entry where list_id=${l.id} and rank is not null order by rank`;
					const [token] =
						await tx`select planner_epoch::text epoch from project where id=${s.project}`;
					await p.reorder(l.id, { epoch: token.epoch, version: l.version }, [
						...entries.map((x) => String(x.unit_id)),
						unit,
					]);
				}
			} else if (change.correction && d) {
				await correctDay(unit, d.day, change.correction);
			}
			return { unit };
		}
		if (!d) throw new PlannerConflict();
		switch (change.kind) {
			case "approve":
				if (
					change.plan !== d.plan ||
					change.manuscript !== d.manuscript ||
					d.approved
				)
					throw new PlannerConflict();
				if (!d.plan_ok)
					await repo.recordDecision(
						d.plan,
						"approve",
						d.plan_event,
						"Owner reviewed outline",
						"story_plan",
					);
				if (!d.text_ok)
					await repo.recordDecision(
						d.manuscript,
						"approve",
						d.text_event,
						"Owner reviewed text",
					);
				break;
			case "time":
				await correctDay(unit, d.day, change);
				break;
			case "work":
				await p.observe(unit, {
					axis: "work",
					state: change.state,
					evidence: change.reason,
				});
				break;
			case "line":
				await p.storyline(change.line, change.name, "subplot", [unit]);
				break;
			case "membership":
				if (
					change.active &&
					!(
						await tx`select 1 from storyline_member where unit_id=${unit} and storyline_id=${change.line}`
					).length
				) {
					await tx`insert into storyline_member values(${s.tenant},${s.project},${c},${change.line},${unit})`;
				} else await p.correct(unit, epoch, change.reason, change);
				break;
			case "requires":
				if (change.target === unit) throw new PlannerConflict();
				if (
					change.active &&
					!(
						await tx`select 1 from unit_link where unit_id=${unit} and target_id=${change.target} and kind='requires'`
					).length
				)
					await p.link(unit, change.target, "requires");
				else await p.correct(unit, epoch, change.reason, change);
				break;
			case "shot": {
				if (!d.approved || change.manuscript !== d.manuscript || !d.moment)
					throw new PlannerConflict();
				const paragraph = parseText(Buffer.from(d.text)).paragraphs[
					change.paragraph
				];
				if (!paragraph?.text.trim()) throw new PlannerConflict();
				const span = await locate(
					tx,
					s,
					d.manuscript,
					change.paragraph,
					0,
					paragraph.text,
				);
				const entity = uuid(),
					profile = uuid(),
					shotId = uuid();
				await repo.create(profile, "entity_profile");
				await k.entity(entity, "illustration_profile", entity, profile);
				const shot: Shot = {
					id: shotId,
					unit,
					continuity: c,
					moment: d.moment,
					participants: [],
					location: null,
					spans: [span],
					intent: change.intent,
					beats: [change.intent],
					budget: 65536,
					needs: (["style", "output"] as const).map((kind) => ({
						entity,
						predicate: kind,
						kind,
						required: true,
					})),
				};
				const source = await repo.effective(d.manuscript_id, "manuscript");
				if (!source) throw new PlannerConflict();
				const bound = { kind: "unbounded" } as const;
				for (const field of ["style", "output", "requirements"] as const) {
					const policy = field === "requirements";
					const id = uuid();
					await k.identify(id, {
						subject: policy ? { unit } : { entity },
						unit,
						object: null,
						predicate: policy ? `shot/${shotId}` : field,
					});
					const value:
						| ReturnType<typeof shotRequirements>
						| Record<string, string | number> = policy
						? shotRequirements(shot, source.event_id)
						: field === "style"
							? { type: "style", direction: change.style }
							: { type: "output", width: 1024, height: 1024, format: "png" };
					const pin = await k.propose(
						id,
						{
							authority: "owner",
							status: "asserted",
							start: bound,
							end: bound,
							evidence: policy ? d.manuscript : null,
							value,
						},
						null,
					);
					await repo.recordDecision(
						pin.id,
						"approve",
						null,
						"Owner approved local shot inputs",
						"claim",
					);
				}
				const { attempt } = change;
				const result = await (await contexts(tx, s, root)).queue(attempt, shot);
				if (!result.manifest)
					throw new PlannerConflict("Shot inputs incomplete");
				return { unit, attempt };
			}
		}
		return { unit };
	}
	return { read, save };
}
