import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import { blobs, seal } from "./blobs.ts";
import { decodePng } from "./media.ts";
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
	format: z.enum(["png", "jpeg"]),
});

class EvidenceError extends Error {}

// A missing or corrupt local blob is recoverable evidence failure. Let
// unexpected SQL and programming failures reach the transaction boundary.
async function verified(
	store: Awaited<ReturnType<typeof blobs>>,
	digest: string,
) {
	try {
		const bytes = await store.read(digest);
		if (!(await decodePng(bytes, digest)))
			throw new EvidenceError("Invalid PNG");
		return bytes;
	} catch (error) {
		if (
			error instanceof Error &&
			(error.message === "Unknown blob" ||
				error.message === "Corrupt blob" ||
				("code" in error && error.code === "ENOENT"))
		)
			throw new EvidenceError("Unavailable bytes", { cause: error });
		throw error;
	}
}

async function materialize(
	m: Manifest,
	store: Awaited<ReturnType<typeof blobs>>,
	work: Assignment["work"],
	omit: string[],
): Promise<Material> {
	const { revision, event, hash } = m.source;
	const sources = m.source.spans.map((row) => {
		const { id, quote } = span.parse(row);
		return { revision, event, hash, span: id, quote };
	});
	const references: Material["references"] = [];
	const constraints: Material["constraints"] = [];
	let size: Material["output"] | undefined;
	for (const { need, evidence: pins, digest, size: bytes } of m.inputs) {
		if (!pins.length) throw new EvidenceError("Empty evidence");
		for (const row of pins) {
			const { body, ...pin } = evidence.parse(row);
			if (need.kind === "reference") {
				const value = z
					.strictObject({
						type: z.literal("reference"),
						mime: z.enum(["image/png", "image/jpeg"]),
						digest: z.string(),
					})
					.parse(body.value);
				if (!digest || value.digest !== digest)
					throw new EvidenceError("Reference mismatch");
				const data =
					!need.required && omit.includes(pin.revision)
						? undefined
						: await verified(store, digest);
				if (data && data.length !== bytes)
					throw new EvidenceError("Reference length mismatch");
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
			} else {
				constraints.push({
					pin,
					entity: need.entity,
					predicate: need.predicate,
					kind: need.kind,
					value: body.value,
				});
				if (need.kind === "output") {
					const { width, height, format } = output.parse(body.value);
					if (
						size &&
						(size.width !== width ||
							size.height !== height ||
							size.format !== format)
					)
						throw new EvidenceError("Ambiguous output");
					size = { width, height, format };
				}
			}
		}
	}
	if (!size) throw new EvidenceError("Output unavailable");
	return {
		sources,
		references,
		preserve: m.shot.beats,
		constraints,
		output: size,
		intent: m.shot.intent,
		omitted: m.omitted ?? [],
		...(work.role === "reviewer"
			? { candidateBytes: await verified(store, work.candidate.digest) }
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
		const checked = await inspectMaterial(
			transaction,
			owner,
			root,
			live,
			context,
			expected.manifest,
			expected.work,
			expected.selection,
		);
		if (checked.status === "blocked") return checked;
		const input = checked.input;
		return simulate(expected, input, injection, fake);
	}
	return { assignment: structuredClone(expected), execute };
}

export async function inspectMaterial(
	transaction: TransactionSql,
	owner: Scope,
	root: string,
	live: Context,
	context: string,
	manifestHash: string,
	work: Assignment["work"],
	selection: Assignment["selection"],
) {
	const saved = await live.history(context);
	// Resolve only the sealed inputs we will use. A missing explicitly
	// omitted optional image cannot invalidate unrelated evidence. Never
	// fill freed budget with a different optional claim.
	const omit = selection.omit;
	const retained = saved.inputs.filter(
		({ need, evidence: pins }) =>
			need.required ||
			need.kind !== "reference" ||
			!pins.length ||
			!pins.every((row) => omit.includes(evidence.parse(row).revision)),
	);
	const shot = { ...saved.shot, needs: retained.map((i) => i.need) };
	const fresh = await live.resolve(shot);
	if (
		fresh.reasons.some(
			(reason) =>
				reason.endsWith("bytes unavailable") ||
				reason === "source hash changed",
		) ||
		fresh.omitted.some((reason) => reason.endsWith("bytes unavailable"))
	)
		return { status: "blocked", error: "evidence", calls: 0 } as const;
	if (
		seal(saved) !== manifestHash ||
		!fresh.manifest ||
		seal(fresh.manifest) !==
			seal({ ...saved, shot, inputs: retained, omitted: [] })
	)
		return { status: "blocked", error: "stale", calls: 0 } as const;
	const store = await blobs(transaction, owner, root);
	let input: Material;
	try {
		input = await materialize(saved, store, work, omit);
	} catch (error) {
		if (!(error instanceof EvidenceError || error instanceof z.ZodError))
			throw error;
		return { status: "blocked", error: "evidence", calls: 0 } as const;
	}
	return { status: "ready", input } as const;
}
