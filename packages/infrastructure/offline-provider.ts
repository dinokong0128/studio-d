import { z } from "zod";
import { seal, sha } from "./blobs.ts";

// Internal synthetic contracts. No credentials, grant, transport or approval API.
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.uuid();
const label = z.string().trim().min(1).max(2048);
const pin = z.strictObject({ revision: id, event: id, hash });
const citation = pin.extend({ span: id });
const candidate = z.strictObject({ id, revision: id, digest: hash });
const roles = z.discriminatedUnion("role", [
	z.strictObject({
		role: z.literal("planner"),
		operation: z.literal("generateStructured"),
		schema: z.literal("plan/1"),
	}),
	z.strictObject({
		role: z.literal("reviewer"),
		operation: z.literal("inspectImage"),
		schema: z.literal("vision/1"),
		candidate,
	}),
	z.strictObject({
		role: z.literal("renderer"),
		operation: z.literal("renderImage"),
		schema: z.literal("preview/1"),
	}),
]);
const target = z.strictObject({
	route: label,
	account: label,
	mask: z.boolean(),
	omit: z.array(id),
});
const assignment = z.strictObject({
	version: z.literal("offline/1"),
	authority: z.literal("propose-only"),
	tenant: id,
	project: id,
	actor: id,
	continuity: id,
	task: id,
	attempt: id,
	context: id,
	manifest: hash,
	requirements: pin,
	work: roles,
	selection: target,
});
export type Assignment = z.infer<typeof assignment>;
const reference = z.strictObject({
	pin,
	entity: id,
	predicate: z.string(),
	role: z.enum(["participant", "location", "visual"]),
	required: z.boolean(),
	digest: hash,
	mime: z.enum(["image/png", "image/jpeg"]),
	bytes: z.instanceof(Buffer).optional(),
});
const material = z.strictObject({
	sources: z.array(citation.extend({ quote: z.string() })).min(1),
	intent: z.string().min(1),
	preserve: z.array(z.string()),
	constraints: z.array(
		z.strictObject({
			kind: z.enum(["style", "fact", "output"]),
			pin,
			entity: id,
			predicate: z.string(),
			value: z.json(),
		}),
	),
	omitted: z.array(z.string()),
	output: z.strictObject({
		width: z.int().positive(),
		height: z.int().positive(),
		format: z.enum(["png", "jpeg"]),
	}),
	references: z.array(reference),
	candidateBytes: z.instanceof(Buffer).optional(),
});
export type Material = z.infer<typeof material>;
const catalog = [
	{ route: "compact", model: "compact/1", inputs: 5 },
	{ route: "wide", model: "wide/1", inputs: 8 },
] as const;
export function supportsReview(route: string, references: number) {
	return references < (catalog.find((x) => x.route === route)?.inputs ?? 0);
}
const plan = z.strictObject({
	schema: z.literal("plan/1"),
	shots: z
		.array(
			z.strictObject({
				intent: label,
				source: citation,
				references: z.array(pin),
			}),
		)
		.min(1)
		.max(32),
});
const vision = z.strictObject({
	schema: z.literal("vision/1"),
	candidate,
	source: citation,
	findings: z
		.array(
			z.strictObject({
				severity: z.enum(["concern", "blocker"]),
				detail: label,
				reference: pin,
			}),
		)
		.max(32),
});
const response = z.strictObject({
	request: hash,
	output: z.discriminatedUnion("schema", [plan, vision]),
});
export type Reply = z.infer<typeof response>;
type Failure =
	| "invalid"
	| "unsupported"
	| "capacity"
	| "bytes"
	| "refusal"
	| "truncated"
	| "technical"
	| "unknown";
export type Simulation =
	| { json: string }
	| { failure: "refusal" | "truncated" | "technical" | "unknown" };
function denied(error: Failure) {
	return { status: "blocked", error, calls: 0 } as const;
}
export function image(bytes: Buffer, digest: string) {
	// Synthetic PNG header and capability checks only. Decoding is outside this fake.
	return (
		bytes.length >= 33 &&
		bytes.length <= 1048576 &&
		sha(bytes) === digest &&
		bytes.subarray(0, 16).toString("hex") ===
			"89504e470d0a1a0a0000000d49484452" &&
		[bytes.readUInt32BE(16), bytes.readUInt32BE(20)].every(
			(n) => n > 0 && n <= 2048,
		)
	);
}
export function prepare(task: Assignment, input: Material) {
	const { work, selection } = task;
	const route = catalog.find((c) => c.route === selection.route);
	const { width, height } = input.output;
	if (
		!route ||
		selection.account !== "synthetic" ||
		selection.mask ||
		input.output.format !== "png" ||
		width !== height ||
		![512, 1024].includes(width)
	)
		return denied("unsupported");
	const omit = new Set(selection.omit);
	const refs = input.references;
	if (
		omit.size !== selection.omit.length ||
		new Set(refs.map((r) => r.pin.revision)).size !== refs.length ||
		selection.omit.some(
			(id) => !refs.some((r) => r.pin.revision === id && !r.required),
		)
	)
		return denied("invalid");
	const included = refs.filter((r) => !omit.has(r.pin.revision));
	if (included.some((r) => r.mime !== "image/png"))
		return denied("unsupported");
	const reviewing = work.role === "reviewer";
	if (included.length + Number(reviewing) > route.inputs)
		return denied("capacity");
	if (
		reviewing
			? !input.candidateBytes ||
				!image(input.candidateBytes, work.candidate.digest)
			: input.candidateBytes !== undefined
	)
		return denied("bytes");
	// Count role bindings, even when two approved roles use identical bytes.
	const images: Buffer[] = [];
	let total = input.candidateBytes?.length ?? 0;
	for (const r of included) {
		if (!r.bytes || !image(r.bytes, r.digest)) return denied("bytes");
		total += r.bytes.length;
		if (total > 4194304) return denied("bytes");
		images.push(Buffer.from(r.bytes));
	}
	if (input.candidateBytes) images.push(Buffer.from(input.candidateBytes));
	const { references, candidateBytes, ...context } = input;
	const request = {
		task,
		provider: "fake",
		adapter: "offline/1",
		model: route.model,
		context,
		references: included.map(({ bytes, ...binding }) => binding),
		omitted: references
			.filter((r) => omit.has(r.pin.revision))
			.map(({ bytes, ...binding }) => ({
				binding,
				reason: "explicit optional omission",
			})),
		outputs: 1,
	} as const;
	if (Buffer.byteLength(JSON.stringify(request)) > 65536)
		return denied("capacity");
	return {
		status: "ready",
		request,
		digest: seal(request),
		images,
	} as const;
}
export function responseSchema(role: "planner" | "reviewer") {
	return z.toJSONSchema(role === "planner" ? plan : vision, {
		target: "draft-7",
	});
}
export type Prepared = Extract<ReturnType<typeof prepare>, { status: "ready" }>;
export function validate(json: string, { request, digest }: Prepared) {
	if (Buffer.byteLength(json) > 65536) return null;
	const parsed = response.safeParse(JSON.parse(json));
	if (!parsed.success || parsed.data.request !== digest) return null;
	const { output } = parsed.data;
	const { work } = request.task;
	const cites = (c: z.infer<typeof citation>) =>
		request.context.sources.some(({ quote, ...p }) => seal(c) === seal(p));
	const supplied = (p: z.infer<typeof pin>) =>
		request.references.some((r) => seal(p) === seal(r.pin));
	if (output.schema === "vision/1") {
		return work.role === "reviewer" &&
			seal(output.candidate) === seal(work.candidate) &&
			cites(output.source) &&
			output.findings.every(
				({ reference }) =>
					supplied(reference) ||
					request.context.constraints.some(
						(c) => seal(c.pin) === seal(reference),
					),
			)
			? output
			: null;
	}
	return work.role === "planner" &&
		output.shots.every(
			(s) =>
				cites(s.source) &&
				s.references.every(supplied) &&
				new Set(s.references.map((r) => r.revision)).size ===
					s.references.length &&
				request.references.every(
					(r) =>
						!r.required || s.references.some((p) => seal(p) === seal(r.pin)),
				),
		)
		? output
		: null;
}

// Pure test double. A render request can only be inspected, never dispatched.
export function simulate(
	assignmentInput: Assignment,
	materialInput: Material,
	injection?: Simulation,
	fake = new FakeAdapter(),
) {
	const a = assignment.safeParse(assignmentInput),
		m = material.safeParse(materialInput);
	if (!a.success || !m.success) return denied("invalid");
	const prepared = prepare(a.data, m.data);
	if (prepared.status === "blocked") return prepared;
	const { request, digest } = prepared;
	const { work } = request.task;
	if (work.role === "renderer")
		return { ...prepared, status: "preview", calls: 0 } as const;
	const result = fake.respond(prepared, injection);
	const evidence = {
		request,
		digest,
		calls: 1,
		usage: { inputTokens: null, outputTokens: null, cost: 0 },
	} as const;
	if ("failure" in result)
		return {
			...evidence,
			status: "blocked",
			error: result.failure,
		} as const;
	try {
		const output = validate(result.json, prepared);
		if (output) return { ...evidence, status: "proposal", output } as const;
	} catch {
		/* Malformed provider output is untrusted. */
	}
	return { ...evidence, status: "blocked", error: "invalid" } as const;
}

// Count actual invocations independently of the normalized result.
export class FakeAdapter {
	readonly calls: string[] = [];
	respond(
		{ request, digest, images }: Prepared,
		injection?: Simulation,
	): Simulation {
		this.calls.push(digest);
		const { work } = request.task;
		const expected = request.references.map((r) => r.digest);
		if (work.role === "reviewer") expected.push(work.candidate.digest);
		if (work.role === "renderer" || seal(images.map(sha)) !== seal(expected))
			return { failure: "technical" };
		if (injection) return injection;
		const { quote, ...source } = request.context.sources[0];
		const reply: Reply = {
			request: digest,
			output:
				work.role === "planner"
					? {
							schema: "plan/1",
							shots: [
								{
									intent:
										request.context.intent.length <= 2048
											? request.context.intent
											: "Follow the supplied shot intent",
									source,
									references: request.references.map((r) => r.pin),
								},
							],
						}
					: {
							schema: "vision/1",
							candidate: work.candidate,
							source,
							findings: [],
						},
		};

		return { json: JSON.stringify(reply) };
	}
}
