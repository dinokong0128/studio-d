import type { TransactionSql } from "postgres";
import { z } from "zod";
import { blobs, canonical, seal, sha } from "./blobs.ts";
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
	policy: string;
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
export async function contexts(tx: TransactionSql, s: Scope, root: string) {
	const { tenant, project, actor } = await authorize(tx, s);
	const [active] =
		await tx`select planner_epoch from project where tenant_id=${tenant} and id=${project} and archived_at is null for update`;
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
			await tx`select u.manuscript_id from story_unit u join story_time m using(tenant_id,project_id,continuity_id)
 where u.tenant_id=${tenant} and u.project_id=${project} and u.continuity_id=${continuity} and u.id=${unit}
 and m.id=${moment} and u.archived_at is null`;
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
		const manifest: Manifest = { policy: "shot/1", shot, source, inputs: [] };
		const k = await knowledge(tx, s, continuity);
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
	return { resolve, queue, history, recheck };
}
