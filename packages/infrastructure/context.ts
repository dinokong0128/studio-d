import type { TransactionSql } from "postgres";
import { z } from "zod";
import { blobs, canonical, seal, sha } from "./blobs.ts";
import { reconcile } from "./imports.ts";
import { knowledge } from "./knowledge.ts";
import { authorize, manuscripts, type Scope } from "./manuscript.ts";

const label = z.string().trim().min(1);
const requirement = z.strictObject({
	entity: z.uuid(),
	predicate: label,
	kind: z.enum(["fact", "reference", "style", "output"]),
	required: z.boolean(),
});
const contracts = {
	reference: z.strictObject({
		type: z.literal("reference"),
		mime: z.enum(["image/png", "image/jpeg"]),
		digest: z.string().regex(/^[a-f0-9]{64}$/),
	}),
	style: z.strictObject({ type: z.literal("style"), direction: label }),
	output: z.strictObject({
		type: z.literal("output"),
		width: z.int().positive(),
		height: z.int().positive(),
		format: z.enum(["png", "jpeg"]),
	}),
};
const schema = z.strictObject({
	id: z.uuid(),
	continuity: z.uuid(),
	unit: z.uuid(),
	moment: z.uuid(),
	spans: z.array(z.uuid()).min(1),
	participants: z.array(z.uuid()),
	location: z.uuid().nullable(),
	intent: label,
	beats: z.array(label),
	needs: z.array(requirement),
	budget: z.int().positive(),
});
export type Shot = z.input<typeof schema>;
// A unit-scoped owner decision uses the existing claim gate. Scope and source
// revision are also checked against the claim identity and its evidence FK.
export function shotRequirements(shot: Shot, sourceEvent: string) {
	return {
		sourceEvent,
		participants: shot.participants,
		location: shot.location,
		moment: shot.moment,
		spans: shot.spans,
		intent: shot.intent,
		beats: shot.beats,
		mandatory: shot.needs.filter((n) => n.required),
	};
}
export function missedBeats(expected: string[], shots: Shot[]) {
	const covered = new Set(shots.flatMap((x) => x.beats));
	return expected.filter((x) => !covered.has(x));
}
type Input = {
	need: Shot["needs"][number];
	evidence: unknown[];
	digest: string | null;
	size: number;
};
type Manifest = {
	policy: "shot/1" | "shot/2" | "shot/3";
	omitted?: string[];
	interval?: { version: number; start: string; end: string };
	requirements?: { revision: string; event: string; hash: string };
	shot: Shot;
	source: {
		revision: string;
		event: string;
		hash: string;
		origin: unknown;
		binding: unknown;
		seal: string;
		spans: unknown[];
	};
	inputs: Input[];
};

// Revision, decision and canon writers advance the project row before publishing.
// Hold its lock through the local authorization boundary and never call a provider here.
// A caller that only reads can use its own repeatable read snapshot instead.
export async function contexts(
	tx: TransactionSql,
	s: Scope,
	root: string,
	lock = true,
) {
	const { tenant, project, actor } = await authorize(tx, s);
	const [active] =
		await tx`select planner_epoch from project where tenant_id=${tenant} and id=${project} and archived_at is null ${lock ? tx`for update` : tx``}`;
	if (!active) throw Error("Inactive project");
	const [paused] =
		await tx`select paused from restore_receipt where tenant_id=${tenant} and project_id=${project}`;
	if (paused) throw Error("Restored project paused");
	const repo = await manuscripts(tx, s);
	const store = await blobs(tx, s, root);
	async function resolve(input: Shot) {
		const shot = schema.parse(input);
		const { continuity, unit, moment } = shot;
		const reasons: string[] = [],
			omitted: string[] = [];
		const [scene] =
			await tx`select u.manuscript_id,d.version,d.start_id,d.end_id, (m.precision='exact' and lo.precision='exact' and hi.precision='exact'
 and m.ordinal between lo.ordinal and hi.ordinal) valid_time
 from story_unit u join story_time m using(tenant_id,project_id,continuity_id)
 left join current_unit_time d on d.tenant_id=u.tenant_id and d.project_id=u.project_id and d.unit_id=u.id
 left join story_time lo on lo.tenant_id=u.tenant_id and lo.project_id=u.project_id and lo.id=d.start_id
 left join story_time hi on hi.tenant_id=u.tenant_id and hi.project_id=u.project_id and hi.id=d.end_id
 where u.tenant_id=${tenant} and u.project_id=${project} and u.continuity_id=${continuity} and u.id=${unit}
 and m.id=${moment} and u.archived_at is null`;
		if (!scene?.valid_time)
			return {
				manifest: null,
				reasons: ["unverified or out-of-range story moment"],
				omitted,
			};
		const approved =
			scene?.manuscript_id &&
			(await repo.effective(scene.manuscript_id, "manuscript"));
		if (!approved?.source)
			return {
				reasons: ["approved source unavailable"],
				omitted,
				manifest: null,
			};
		const [snap] =
			await tx`select seal,provider,account,object_id from source_snapshot join source_binding using(tenant_id,project_id,artifact_id)
 where tenant_id=${tenant} and project_id=${project} and revision_id=${approved.revision_id}`;
		if (!snap)
			return { reasons: ["missing snapshot"], omitted, manifest: null };
		const entities = new Set([
			...shot.participants,
			...(shot.location ? [shot.location] : []),
		]);
		for (const id of entities) {
			const [entity] =
				await tx`select id from creative_entity where tenant_id=${tenant} and project_id=${project} and continuity_id=${continuity} and id=${id}`;
			if (!entity) reasons.push("unknown participant or location");
		}
		const spans = [];
		for (const id of shot.spans) {
			const [span] =
				await tx`select id,paragraph,start_point,end_point,quote from source_span where tenant_id=${tenant} and project_id=${project} and revision_id=${approved.revision_id} and id=${id}`;
			if (!span) reasons.push("source span changed");
			else spans.push({ ...span, encoding: "unicode-code-points" });
		}
		try {
			if (sha(await store.read(approved.source.sha256)) !== approved.hash)
				reasons.push("source hash changed");
		} catch {
			reasons.push("source bytes unavailable");
		}
		const source = {
			revision: approved.revision_id,
			event: approved.event_id,
			hash: approved.hash,
			origin: approved.source,
			binding: {
				provider: snap.provider,
				account: snap.account,
				object: snap.object_id,
			},
			seal: snap.seal,
			spans,
		};
		if (reasons.length) return { manifest: null, reasons, omitted };
		const k = await knowledge(tx, s, continuity);
		const policy = await k.fact({ unit }, `shot/${shot.id}`, unit, moment);
		const pin = policy.evidence[0];
		if (
			policy.state !== "resolved" ||
			policy.evidence.length !== 1 ||
			pin.body.authority !== "owner" ||
			pin.body.unit !== unit ||
			pin.body.evidence !== approved.revision_id
		)
			return {
				manifest: null,
				reasons: ["approved shot requirements unavailable"],
				omitted,
			};
		const parsed = z
			.object({ mandatory: z.array(requirement) })
			.safeParse(policy.value);
		if (!parsed.success)
			return {
				manifest: null,
				reasons: ["invalid shot requirements"],
				omitted,
			};
		const mandatory = parsed.data.mandatory;
		const expected = shotRequirements(shot, approved.event_id);
		if (
			canonical(policy.value) !== canonical({ ...expected, mandatory }) ||
			mandatory.some(
				(n) =>
					!n.required ||
					!expected.mandatory.some((x) => canonical(x) === canonical(n)),
			) ||
			!mandatory.some((n) => n.kind === "style") ||
			!mandatory.some((n) => n.kind === "output") ||
			[...entities].some(
				(id) =>
					!mandatory.some((n) => n.entity === id && n.kind === "reference"),
			)
		)
			return {
				manifest: null,
				reasons: ["shot differs from mandatory requirements"],
				omitted,
			};
		const manifest: Manifest = {
			policy: "shot/3",
			omitted,
			interval: {
				version: scene.version,
				start: scene.start_id,
				end: scene.end_id,
			},
			shot,
			source,
			requirements: {
				revision: pin.revision,
				event: pin.event,
				hash: pin.hash,
			},
			inputs: [],
		};
		const cost = () =>
			Buffer.byteLength(canonical(manifest)) +
			manifest.inputs.reduce((n, i) => n + i.size, 0);
		for (const need of [...shot.needs].sort(
			(a, b) => Number(b.required) - Number(a.required),
		)) {
			const problem = (why: string) =>
				(need.required ? reasons : omitted).push(`${need.predicate} ${why}`);
			const fact = await k.fact(
				{ entity: need.entity },
				need.predicate,
				unit,
				moment,
			);
			if (fact.state !== "resolved") {
				problem(fact.state);
				continue;
			}
			let digest: string | null = null,
				size = 0;
			if (need.kind !== "fact") {
				const contract = contracts[need.kind].safeParse(fact.value);
				if (!contract.success) {
					problem("invalid contract");
					continue;
				}
				if (contract.data.type === "reference") {
					digest = contract.data.digest;
					try {
						size = (await store.read(digest)).length;
					} catch {
						problem("bytes unavailable");
						continue;
					}
				}
			}
			const evidence = [];
			for (const pin of fact.evidence) {
				const exact = await k.pinned(pin.revision, pin.event);
				if (!exact) throw Error("Missing evidence");
				let dependency = null;
				if (pin.body.evidence) {
					const [r] =
						await tx`select revision_id,event_id,source,encode(content_hash,'hex') hash from effective_revision
 where tenant_id=${tenant} and project_id=${project} and revision_id=${pin.body.evidence} and decision='approve'`;
					if (!r) throw Error("Missing dependency");
					dependency = r;
				}
				evidence.push({ ...exact, dependency });
			}
			manifest.inputs.push({ need, evidence, digest, size });
			if (!need.required && cost() > shot.budget) {
				manifest.inputs.pop();
				problem("budget");
			}
		}
		if (cost() > shot.budget) reasons.push("mandatory byte budget exceeded");
		return { manifest: reasons.length ? null : manifest, reasons, omitted };
	}
	async function queue(id: string, shot: Shot) {
		const result = await resolve(shot);
		const m = result.manifest;
		if (m)
			await tx`insert into shot_attempt(tenant_id,project_id,id,actor_id,continuity_id,unit_id,moment_id,revision_id,event_id,manifest,digest)
 values(${tenant},${project},${id},${actor},${m.shot.continuity},${m.shot.unit},${m.shot.moment},${m.source.revision},${m.source.event},${JSON.stringify(m)}::text::jsonb,${seal({ tenant, project, id, actor, manifest: m })})`;
		return result;
	}
	async function latest(unit: string, revision: string, shot: string) {
		const [row] = await tx<{ id: string }[]>`select id from shot_attempt
 where tenant_id=${tenant} and project_id=${project} and actor_id=${actor}
 and unit_id=${unit} and revision_id=${revision} and manifest#>>'{shot,id}'=${shot}
 order by created_at desc,id limit 1`;
		return row?.id ?? null;
	}
	async function history(id: string): Promise<Manifest> {
		const [row] =
			await tx`select actor_id,manifest,digest from shot_attempt where tenant_id=${tenant} and project_id=${project} and id=${id}`;
		if (
			!row ||
			row.digest !==
				seal({
					tenant,
					project,
					id,
					actor: row.actor_id,
					manifest: row.manifest,
				})
		)
			throw Error("Unavailable attempt");
		return row.manifest;
	}
	async function recheck(id: string) {
		const old = await history(id);
		const { manifest, reasons } = await resolve(old.shot);
		const omitOptional: string[] = [];
		if (manifest) {
			if (
				!old.requirements ||
				seal(old.requirements) !== seal(manifest.requirements)
			)
				reasons.push("shot requirements changed");
			if (!old.interval || seal(old.interval) !== seal(manifest.interval))
				reasons.push("story interval changed");
			if (seal(manifest.source) !== seal(old.source))
				reasons.push("approved source version changed");
			for (const input of old.inputs)
				if (!manifest.inputs.some((x) => seal(x) === seal(input)))
					(input.need.required ? reasons : omitOptional).push(
						`${input.need.predicate} version changed`,
					);
		}
		const interrupt = reasons.length > 0;
		return {
			attempt: id,
			shot: old.shot.id,
			interrupt,
			notify: interrupt,
			omitOptional,
			reasons,
			noticeKey: interrupt ? seal({ id, reasons }) : null,
		};
	}
	// Suggest unique exact-paragraph matches for human review. Never write spans,
	// approve requirements, or grant generation authority from a text match.
	async function reviewSource(id: string) {
		const old = await history(id);
		const [unit] =
			await tx`select manuscript_id from story_unit where id=${old.shot.unit} and archived_at is null`;
		const current =
			unit?.manuscript_id &&
			(await repo.effective(unit.manuscript_id, "manuscript"));
		if (!current?.source) throw Error("Approved source unavailable");
		const candidates = [];
		for (const span of old.shot.spans) {
			const { candidate } = await reconcile(tx, s, span, current.revision_id);
			candidates.push({ span, candidate });
		}
		return {
			attempt: id,
			from: old.source.revision,
			to: current.revision_id,
			event: current.event_id,
			requiresApproval: true as const,
			candidates,
		};
	}
	async function affected(revision: string) {
		const pin = z.uuid().parse(revision);
		const rows =
			await tx`select id from shot_attempt where tenant_id=${tenant} and project_id=${project} and
   (revision_id=${pin} or manifest @> ${JSON.stringify({ requirements: { revision: pin } })}::text::jsonb
    or manifest @> ${JSON.stringify({ inputs: [{ evidence: [{ revision: pin }] }] })}::text::jsonb) order by id`;
		return rows.map((x) => String(x.id));
	}
	return { resolve, queue, latest, history, recheck, reviewSource, affected };
}
