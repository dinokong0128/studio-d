import { randomBytes } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { sha, seal } from "./blobs.ts";
import { contexts } from "./context.ts";
import { inspectMaterial } from "./offline-context.ts";
import { prepare, simulate, type Assignment } from "./offline-provider.ts";
import type { Session, Tx } from "./artwork-store.ts";

// Deterministic RGB synthetic PNG. Include the request fingerprint in
// the colour so distinct attempts produce distinct immutable candidates.
function word(n: number) {
	const b = Buffer.alloc(4);
	b.writeUInt32BE(n);
	return b;
}
function chunk(kind: string, data: Buffer) {
	const body = Buffer.concat([Buffer.from(kind), data]);
	return Buffer.concat([word(data.length), body, word(crc32(body))]);
}
export function sample(size: number, digest: string, large = false) {
	const line = Buffer.concat([
		Buffer.of(0),
		Buffer.alloc(3 * size, Buffer.from(digest.slice(0, 6), "hex")),
	]);
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		chunk(
			"IHDR",
			Buffer.concat([word(size), word(size), Buffer.of(8, 2, 0, 0, 0)]),
		),
		// Incompressible ancillary data only for the backup scale probe.
		...(large ? [chunk("stUd", randomBytes(900000))] : []),
		chunk("IDAT", deflateSync(Buffer.concat(Array(size).fill(line)))),
		chunk("IEND", Buffer.alloc(0)),
	]);
}
export type Selection = {
	context: string;
	route: "compact" | "wide";
	omit: string[];
};
export async function preview(
	tx: Tx,
	{ scope, root }: Session,
	selection: Selection,
	task: string,
	attempt: string,
) {
	const ctx = await contexts(tx, scope, root, false);
	const { context, route, omit } = selection;
	const m = await ctx.history(context);
	const [pin] = await tx`select actor_id from shot_attempt where id=${context}`;
	if (pin?.actor_id !== scope.actor || !m.requirements || m.policy !== "shot/3")
		throw Error("Unavailable context");
	const assignment: Assignment = {
		...scope,
		context,
		attempt,
		task,
		manifest: seal(m),
		continuity: m.shot.continuity,
		requirements: m.requirements,
		version: "offline/1",
		authority: "propose-only",
		work: { role: "renderer", operation: "renderImage", schema: "preview/1" },
		selection: { route, omit, mask: false, account: "synthetic" },
	};
	const checked = await inspectMaterial(
		tx,
		scope,
		root,
		ctx,
		context,
		assignment.manifest,
		assignment.work,
		assignment.selection,
	);
	if (checked.status === "blocked") return checked;
	const prepared = prepare(assignment, checked.input);
	if (prepared.status === "blocked") return prepared;
	return {
		status: "ready",
		prepared,
		input: checked.input,
		assignment,
		source: m.source,
		shot: m.shot.id,
	} as const;
}
export type Preview = Extract<
	Awaited<ReturnType<typeof preview>>,
	{ status: "ready" }
>;
export function propose(p: Preview) {
	const result = simulate(
		{
			...p.assignment,
			work: {
				role: "planner",
				operation: "generateStructured",
				schema: "plan/1",
			},
		},
		p.input,
	);
	if (result.status !== "proposal" || result.output.schema !== "plan/1")
		throw Error("Invalid proposal");
	return result.output.shots[0];
}
export type Candidate = { id: string; revision: string; digest: string };
export function review(
	p: Preview,
	candidate: Candidate,
	bytes: Buffer,
	defect: boolean,
) {
	const task: Assignment = {
		...p.assignment,
		work: {
			role: "reviewer",
			operation: "inspectImage",
			schema: "vision/1",
			candidate,
		},
	};
	const input = { ...p.input, candidateBytes: bytes };
	const ready = prepare(task, input);
	if (ready.status !== "ready" || sha(bytes) !== candidate.digest)
		throw Error("Review evidence invalid");
	const { quote, ...source } = input.sources[0];
	const result = simulate(
		task,
		input,
		defect
			? {
					json: JSON.stringify({
						request: ready.digest,
						output: {
							schema: "vision/1",
							source,
							candidate,
							findings: [
								{
									severity: "concern",
									detail: "Correct colour while preserving composition",
									reference: input.constraints[0].pin,
								},
							],
						},
					}),
				}
			: undefined,
	);
	if (result.status !== "proposal" || result.output.schema !== "vision/1")
		throw Error("Review failed");
	return result.output;
}
