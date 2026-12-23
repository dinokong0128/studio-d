import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import { blobs, canonical, seal } from "./blobs.ts";
import { contexts } from "./context.ts";
import { authorize, type Scope } from "./manuscript.ts";
import {
	simulate,
	type Assignment,
	type Material,
	type Simulation,
	type FakeAdapter,
} from "./offline-provider.ts";

type Context = Awaited<ReturnType<typeof contexts>>;
type Manifest = Awaited<ReturnType<Context["history"]>>;
const evidence = z.object({
	revision: z.uuid(),
	event: z.uuid(),
	hash: z.string(),
	body: z.object({ value: z.json() }),
});
const span = z.object({ id: z.uuid(), quote: z.string() });
const output = z.strictObject({
	type: z.literal("output"),
	width: z.int(),
	height: z.int(),
	format: z.literal("png"),
});

async function materialize(
	m: Manifest,
	store: Awaited<ReturnType<typeof blobs>>,
	work: Assignment["work"],
): Promise<Material> {
	const { revision, event, hash } = m.source;
	const sources = m.source.spans.map((row) => {
		const { id, quote } = span.parse(row);
		return { revision, event, hash, span: id, quote };
	});
	const references: Material["references"] = [];
	const preserve = [...m.shot.beats];
	let size: Material["output"] | undefined;
	for (const { need, evidence: pins, digest, size: bytes } of m.inputs) {
		if (!pins.length) throw Error("Empty evidence");
		for (const row of pins) {
			const { body, ...pin } = evidence.parse(row);
			if (need.kind === "reference") {
				const value = z
					.strictObject({
						type: z.literal("reference"),
						mime: z.literal("image/png"),
						digest: z.string(),
					})
					.parse(body.value);
				if (!digest || value.digest !== digest)
					throw Error("Reference mismatch");
				const data = await store.read(digest);
				if (data.length !== bytes) throw Error("Reference length mismatch");
				references.push({
					pin,
					entity: need.entity,
					predicate: need.predicate,
					required: need.required,
					digest,
					mime: value.mime,
					bytes: data,
					role:
						need.entity === m.shot.location
							? "location"
							: m.shot.participants.includes(need.entity)
								? "participant"
								: "visual",
				});
			} else if (need.kind === "output") {
				const { width, height, format } = output.parse(body.value);
				if (size && (size.width !== width || size.height !== height))
					throw Error("Ambiguous output");
				size = { width, height, format };
			} else
				preserve.push(
					canonical({
						pin,
						entity: need.entity,
						predicate: need.predicate,
						value: body.value,
					}),
				);
		}
	}
	if (!size) throw Error("Output unavailable");
	return {
		sources,
		references,
		preserve,
		output: size,
		intent: m.shot.intent,
		omitted: m.omitted ?? [],
		...(work.role === "reviewer"
			? { candidateBytes: await store.read(work.candidate.digest) }
			: {}),
	};
}

// Trusted fixture coordinator only. A candidate is a synthetic scoped blob pin
// supplied at assignment, never an identity reference or a human decision.
// Retain the original privately so a returned DTO cannot authorize substitutions.
export async function offlineHandoff(
	tx: TransactionSql,
	scope: Scope,
	root: string,
	context: string,
	work: Assignment["work"],
	selection: Assignment["selection"],
) {
	const owner = await authorize(tx, scope);
	const ctx = await contexts(tx, owner, root);
	const manifest = await ctx.history(context);
	const [row] =
		await tx`select actor_id from shot_attempt where tenant_id=${owner.tenant} and project_id=${owner.project} and id=${context}`;
	if (
		row?.actor_id !== owner.actor ||
		manifest.policy !== "shot/3" ||
		!manifest.requirements
	)
		throw Error("Unavailable assignment");
	const expected: Assignment = {
		...owner,
		version: "offline/1",
		authority: "propose-only",
		continuity: manifest.shot.continuity,
		task: randomUUID(),
		attempt: randomUUID(),
		context,
		manifest: seal(manifest),
		requirements: manifest.requirements,
		work: structuredClone(work),
		selection: structuredClone(selection),
	};
	async function execute(
		transaction: TransactionSql,
		current: Scope,
		submitted: Assignment,
		fake: FakeAdapter,
		injection?: Simulation,
	) {
		if (
			!isDeepStrictEqual(expected, submitted) ||
			!isDeepStrictEqual(current, owner)
		)
			return { status: "blocked", error: "binding", calls: 0 } as const;
		// Re-authorize in this transaction. Hold the F1 project fence through
		// synchronous simulation only. Never perform network I/O under this lock.
		const live = await contexts(transaction, owner, root);
		const saved = await live.history(context);
		const fresh = await live.resolve(saved.shot);
		if (
			seal(saved) !== expected.manifest ||
			!fresh.manifest ||
			seal(fresh.manifest) !== expected.manifest
		)
			return { status: "blocked", error: "stale", calls: 0 } as const;
		const store = await blobs(transaction, owner, root);
		let input: Material;
		try {
			input = await materialize(saved, store, expected.work);
		} catch {
			return { status: "blocked", error: "evidence", calls: 0 } as const;
		}
		return simulate(expected, input, injection, fake);
	}
	return { assignment: structuredClone(expected), execute };
}
