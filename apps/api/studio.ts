import { randomUUID as uuid } from "node:crypto";
import { z } from "zod";
import {
	productionAction,
	contexts,
	knowledge,
	manuscripts,
	locate,
	parseText,
	shotRequirements,
	sha,
	seal,
	PlannerConflict,
	type Shot,
	type Scope,
	type TransactionSql,
} from "@studio/infrastructure";
import { blobs } from "@studio/infrastructure";
import { decodePng, supportsReview } from "@studio/infrastructure";

const id = z.uuid();
const label = z.string().trim().min(1).max(100);
const kind = z.enum(["style", "output", "reference"]);
const value = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("style"),
		direction: z.string().trim().min(1).max(1200),
	}),
	z.strictObject({
		type: z.literal("output"),
		size: z.union([z.literal(512), z.literal(1024)]),
	}),
	z.strictObject({
		type: z.literal("reference"),
		png: z.base64().max(120000).optional(),
	}),
]);
const base = { project: id, unit: id, revision: id, event: id };
const step = z.strictObject({
	context: id,
	route: z.enum(["compact", "wide"]),
	requires: z.array(id).max(31),
	omit: z.array(id).max(0),
});
const steps = z.array(step).min(1).max(32);
const run = { run: id, version: z.int().positive(), key: id };
export const studioQuery = z.strictObject({
	...base,
	command: id.optional(),
	action: z.discriminatedUnion("kind", [
		z.strictObject({ kind: z.literal("read") }),
		z.strictObject({
			kind: z.literal("profile"),
			entity: id,
			name: label,
			parent: id.nullable(),
			value,
		}),
		z.strictObject({
			kind: z.literal("retire"),
			entity: id,
			expected: z.string().length(64),
		}),
		z.strictObject({
			kind: z.literal("replaceReference"),
			shot: id,
			decision: id,
			retired: id,
			replacement: id,
			approval: id,
		}),
		z.strictObject({
			kind: z.literal("shot"),
			shot: id,
			paragraph: z.int().nonnegative(),
			moment: id,
			intent: z.string().trim().min(1).max(500),
			style: id,
			output: id,
			references: z.array(id).max(7),
			pins: z.array(id.nullable()).max(9),
		}),
		z.strictObject({
			kind: z.literal("pin"),
			shot: id,
			previous: id.nullable(),
			expected: z.string().length(64),
		}),
		z.strictObject({ kind: z.literal("start"), key: id, steps }),
		z.strictObject({ kind: z.literal("scope"), ...run, steps }),
		z.strictObject({
			kind: z.literal("replan"),
			...run,
			replacements: z
				.array(z.strictObject({ context: id, next: id }))
				.min(1)
				.max(32),
		}),
		z.strictObject({
			kind: z.literal("approvePlan"),
			...run,
			plan: z.string().length(64),
			contexts: z.array(id).min(1).max(32),
		}),
		z.strictObject({
			kind: z.literal("production"),
			...run,
			input: productionAction,
		}),
		z.strictObject({
			kind: z.literal("select"),
			...run,
			choices: z
				.array(
					z.union([
						z.strictObject({
							context: id,
							exclude: z.literal(true),
							reason: z.string().trim().min(1).max(300),
						}),
						z.strictObject({
							context: id,
							candidate: id,
							digest: z.string().length(64),
							waiver: z.string().length(64).optional(),
						}),
					]),
				)
				.min(1)
				.max(32),
		}),
		z.strictObject({
			kind: z.literal("simulate"),
			pilot: id.optional(),
			lock: id.optional(),
			...run,
			plan: z.string().length(64),
			contexts: z.array(id).min(1).max(32),
			expires: z.int().positive(),
		}),
	]),
});
export type Query = z.infer<typeof studioQuery>;
function check(b: unknown): asserts b {
	if (!b) throw new PlannerConflict();
}
const open = { kind: "unbounded" } as const;
const statement = {
	start: open,
	end: open,
	authority: "owner",
	status: "asserted",
	evidence: null,
} as const;
const pin = z.object({
	revision: id,
	event: id,
	body: z.object({ value: z.json() }),
});

export async function studio(
	tx: TransactionSql,
	s: Scope,
	c: string,
	root: string,
	q: Query,
) {
	const { unit, revision, event, action: a } = q;
	const write = a.kind !== "read";
	const ctx = await contexts(tx, s, root, write),
		repo = await manuscripts(tx, s),
		k = await knowledge(tx, s, c);
	const [source] =
		await tx`select e.manuscript_text as text,d.start_id moment,t.ordinal::int as day from story_unit u join effective_revision e on e.artifact_id=u.manuscript_id join current_unit_time d on d.unit_id=u.id join story_time t on t.id=d.start_id where u.id=${unit} and u.archived_at is null and u.continuity_id=${c} and e.revision_id=${revision} and e.event_id=${event} and e.decision='approve'`;
	check(source);
	if (a.kind === "shot")
		check(
			!(
				await tx`select from knowledge_claim where predicate=${`shot/${a.shot}`} and subject_unit=${unit}`
			).length,
		);
	const rows = await tx<
		{
			entity: string;
			name: string;
			type: z.infer<typeof kind>;
			claim: string;
			profile: string;
			retired: boolean;
			empty: boolean;
			approval: string | null;
			revision: string | null;
			number: number | null;
			value: Record<string, string | number> | null;
		}[]
	>`
 select e.id entity,e.profile_id profile,r.event_id approval,
 coalesce(p.body#>>'{traits,studioStatus}'='retired',false) retired,
 not exists(select from revision h where h.artifact_id=k.artifact_id) as empty,
 substring(e.stable_key from 9) name,k.predicate as type,k.artifact_id claim,r.revision_id revision,r.revision_no number,r.body->'value' as value
 from creative_entity e join knowledge_claim k on k.subject_entity=e.id and k.scope_unit is null and e.kind='studio/'||k.predicate
 left join effective_revision p on p.artifact_id=e.profile_id and p.decision='approve'
 left join effective_revision r on r.artifact_id=k.artifact_id and r.decision='approve'
 where e.continuity_id=${c} and e.stable_key like 'studio/%' and k.predicate in ('style','output','reference') order by e.stable_key`;
	if (a.kind === "profile") {
		const { entity, name, parent, value: v } = a;
		const old = rows.find((x) => x.entity === entity);
		let claim = old?.claim;
		if (old)
			check(
				!old.retired &&
					old.revision === parent &&
					old.name === name &&
					old.type === v.type,
			);
		else {
			check(!parent);
			const profile = uuid();
			claim = uuid();
			await repo.create(profile, "entity_profile");
			await k.entity(
				entity,
				`studio/${v.type}`,
				`studio/${v.type[0]}${name}`,
				profile,
			);
			await k.identify(claim, {
				subject: { entity },
				unit: null,
				object: null,
				predicate: v.type,
			});
		}
		check(claim);
		let data: Record<string, string | number>;
		if (v.type === "reference") {
			if (!v.png) {
				check(!old);
				return;
			}
			const bytes = Buffer.from(v.png, "base64"),
				digest = sha(bytes);
			check(await decodePng(bytes, digest));
			const store = await blobs(tx, s, root);
			const exists =
				(await tx`select from stored_blob where digest=${digest}`).length > 0;
			if (exists) {
				try {
					await store.read(digest);
				} catch {
					await store.put(bytes, digest, true);
				}
			} else await store.put(bytes, digest);
			data = { type: v.type, mime: "image/png", digest };
		} else if (v.type === "output")
			data = { type: v.type, width: v.size, height: v.size, format: "png" };
		else data = v;
		const draft = await k.propose(
			claim,
			{ ...statement, value: data },
			parent && old?.number ? { id: parent, number: old.number } : null,
		);
		await repo.recordDecision(
			draft.id,
			"approve",
			null,
			`Owner approved ${name}`,
			"claim",
		);
		return;
	}
	if (a.kind === "shot") {
		check(source.moment === a.moment);
		const ids = [a.style, a.output, ...a.references];
		check(new Set(ids).size === ids.length && ids.length === a.pins.length);
		const needs = ids.map((entity, i) => {
			const type = i === 0 ? "style" : i === 1 ? "output" : "reference";
			const row = rows.find((r) => r.entity === entity && r.type === type);
			check(row && !row.retired && row.revision === a.pins[i]);
			return {
				entity,
				kind: kind.parse(type),
				predicate: type,
				required: true,
			};
		});
		const paragraph = parseText(Buffer.from(source.text)).paragraphs[
			a.paragraph
		]?.text;
		check(paragraph?.trim());
		const span = await locate(tx, s, revision, a.paragraph, 0, paragraph);
		const shot: Shot = {
			id: a.shot,
			continuity: c,
			unit,
			moment: a.moment,
			spans: [span],
			intent: a.intent,
			beats: [a.intent],
			participants: a.references,
			location: null,
			needs,
			budget: 1048576,
		};
		const claim = uuid();
		await k.identify(claim, {
			subject: { unit },
			unit,
			object: null,
			predicate: `shot/${a.shot}`,
		});
		const draft = await k.propose(
			claim,
			{
				...statement,
				evidence: revision,
				value: shotRequirements(shot, event),
			},
			null,
		);
		await repo.recordDecision(
			draft.id,
			"approve",
			null,
			"Owner approved shot requirements",
			"claim",
		);
		const result = await ctx.queue(uuid(), shot);
		check(
			result.manifest ||
				needs.some((n) =>
					rows.some((r) => r.entity === n.entity && !r.revision),
				),
		);
		return;
	}
	const impacts = await tx<
		{
			entity: string;
			intent: string;
			title: string | null;
			shot: string;
			decision: string;
		}[]
	>`
 select distinct n->>'entity' entity,r.artifact_id shot,r.event_id decision,r.body#>>'{value,intent}' intent,t.body->>'title' title
 from effective_revision r join story_unit u on u.id=(r.body->>'unit')::uuid
 join effective_revision m on m.artifact_id=u.manuscript_id and m.decision='approve' and m.revision_id::text=r.body->>'evidence' and m.event_id::text=r.body#>>'{value,sourceEvent}'
 left join effective_revision t on t.artifact_id=u.plan_id
 cross join lateral jsonb_array_elements(r.body#>'{value,mandatory}') n
 where r.kind='claim' and r.decision='approve' and r.body->>'predicate' like 'shot/%' and u.continuity_id=${c} and u.archived_at is null order by shot,entity`;
	// A missing approval can also mean a revoked image. Only a placeholder
	// with no reference revisions at all can be retired here.
	const profiles = rows.map((row) => ({
		...row,
		retirement:
			row.type === "reference" && row.empty && !row.retired
				? seal({
						entity: row.entity,
						claim: row.claim,
						impacts: impacts.filter((i) => i.entity === row.entity),
					})
				: null,
	}));
	if (a.kind === "retire") {
		const target = profiles.find((p) => p.entity === a.entity);
		check(target && target.retirement === a.expected);
		const decision = await repo.propose(
			target.profile,
			"entity_profile",
			{
				name: target.name,
				aliases: [],
				traits: { studioStatus: "retired", impact: a.expected },
			},
			null,
		);
		await repo.recordDecision(
			decision.id,
			"approve",
			null,
			"Retire unfilled Studio reference",
			"entity_profile",
		);
		return;
	}
	const [run] =
		await tx`select id, state->>'studio'='true' as studio from artwork_run where revision_id=${revision}`;
	const shots = [];
	for (const row of await tx`select substring(k.predicate from 6) id,e.body->'value' v,e.event_id decision,e.artifact_id claim,e.revision_id parent,e.revision_no number from knowledge_claim k join effective_revision e on e.artifact_id=k.artifact_id where k.subject_unit=${unit} and k.predicate like 'shot/%' and e.decision='approve' and e.body->>'evidence'=${revision} and e.body#>>'{value,sourceEvent}'=${event} order by k.predicate`) {
		const last = await ctx.latest(unit, revision, row.id);
		const old = last ? await ctx.history(last) : null;
		const v = row.v;
		const shot: Shot = old?.shot ?? {
			id: row.id,
			unit,
			continuity: c,
			moment: v.moment,
			spans: v.spans,
			intent: v.intent,
			beats: v.beats,
			participants: v.participants,
			location: v.location,
			needs: v.mandatory,
			budget: 1048576,
		};
		if (a.kind === "replaceReference" && a.shot === shot.id) {
			const next = rows.find((p) => p.entity === a.replacement);
			check(
				!last &&
					row.decision === a.decision &&
					rows.some((p) => p.entity === a.retired && p.retired) &&
					next?.type === "reference" &&
					!next.retired &&
					next.approval === a.approval &&
					shot.participants.includes(a.retired) &&
					shot.needs.some(
						(n) => n.kind === "reference" && n.entity === a.retired,
					) &&
					!shot.needs.some((n) => n.entity === a.replacement),
			);
			const repaired = {
				...shot,
				participants: shot.participants.map((e) =>
					e === a.retired ? a.replacement : e,
				),
				needs: shot.needs.map((n) =>
					n.entity === a.retired ? { ...n, entity: a.replacement } : n,
				),
			};
			const draft = await k.propose(
				row.claim,
				{
					...statement,
					evidence: revision,
					value: shotRequirements(repaired, event),
				},
				{ id: row.parent, number: row.number },
			);
			await repo.recordDecision(
				draft.id,
				"approve",
				null,
				"Replace retired Studio reference",
				"claim",
			);
			// Pinning remains a separate review of all current evidence.
			return;
		}
		const { manifest, reasons } = await ctx.resolve(shot);
		const expected = manifest ? seal(manifest) : null;
		const stale = old && expected !== seal(old);
		if (a.kind === "pin" && a.shot === row.id) {
			check(a.previous === last && a.expected === expected && (!old || stale));
			check((await ctx.queue(uuid(), shot)).manifest);
			return;
		}
		const [span] =
			await tx`select quote,paragraph from source_span where revision_id=${revision} and id=${shot.spans[0]}`;
		const inputs = (old?.inputs ?? []).flatMap((i) =>
			i.evidence.map((x) => ({
				...pin.parse(x),
				entity: i.need.entity,
				kind: i.need.kind,
				digest: i.digest,
			})),
		);
		const changes = old && stale ? (await ctx.recheck(last)).reasons : reasons;
		shots.push({
			id: String(shot.id),
			decision: String(row.decision),
			moment: shot.moment,
			intent: shot.intent,
			quote: String(span?.quote ?? ""),
			paragraph: Number(span?.paragraph),
			context: last,
			expected,
			needs: shot.needs,
			inputs,
			changes,
			ready: !!old && !stale,
			compact: supportsReview("compact", shot.participants.length),
		});
	}
	check(a.kind === "read");
	return {
		profiles,
		impacts: Array.from(impacts),
		shots,
		day: Number(source.day),
		moment: String(source.moment),
		run: run ? String(run.id) : null,
		studioRun: run?.studio === true,
	};
}
