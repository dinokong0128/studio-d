import { randomUUID as uuid } from "node:crypto";
import { contexts } from "./context.ts";
import { archiveLimit, archiveSize } from "./portable.ts";
import { decodePng } from "./media.ts";
import { supportsReview } from "./offline-provider.ts";
import { z } from "zod";
import {
	applyLettering,
	productionAction,
	type Lettering,
	type Edition,
	type StyleLock,
} from "./production.ts";
import {
	localDestination,
	putVerified,
	type Entry,
	type Destination,
} from "./edition-store.ts";
import { blobs, canonical, sha, seal } from "./blobs.ts";
import {
	artworkStore,
	type Run,
	type Session,
	type Ticket,
	type Tx,
} from "./artwork-store.ts";
import {
	preview,
	propose,
	review,
	sample,
	type Candidate,
} from "./artwork-simulation.ts";

const id = z.uuid(),
	ids = z.array(id).max(32);
const ticket = z.strictObject({
	project: id,
	run: id,
	step: id,
	correlation: id,
	generation: z.int().nonnegative(),
	version: z.literal(1),
});
const spec = z.strictObject({
	context: id,
	route: z.enum(["compact", "wide"]),
	omit: ids,
	requires: ids,
});
const plan = z.array(spec).min(1).max(32);
const grant = z.strictObject({
	pilot: id.optional(),
	lock: id.optional(),
	acknowledge: z.array(id).max(160).optional(),
	plan: z.string().length(64),
	contexts: ids.min(1),
	currency: z.literal("SIM"),
	cap: z.int().positive().max(10000),
	attempts: z.int().min(1).max(5),
	corrections: z.int().min(0).max(1),
	expires: z.int().positive(),
});
const choice = z.union([
	z.strictObject({
		context: id,
		exclude: z.literal(true),
		reason: z.string().trim().min(1).max(300).optional(),
	}),
	z.strictObject({
		context: id,
		candidate: id,
		digest: z.string().length(64),
		waiver: z.string().length(64).optional(),
	}),
]);
const replacements = z
	.array(z.strictObject({ context: id, next: id }))
	.min(1)
	.max(32);
const approval = z.strictObject({
	kind: z.literal("approvePlan"),
	plan: z.string().length(64),
	contexts: ids.min(1),
});
const command = z.discriminatedUnion("kind", [
	approval,
	z.strictObject({
		kind: z.literal("correct"),
		context: id,
		candidate: id,
		findings: z.string().regex(/^[0-9a-f]{64}$/),
	}),
	z.strictObject({
		kind: z.literal("reconcile"),
		context: id,
		attempt: id,
		decision: z.enum(["chargeMaximum", "chargeRecorded", "releaseUnsent"]),
		reason: z.string().trim().min(1).max(512),
	}),
	z.strictObject({ kind: z.literal("recheck"), context: id, attempt: id }),
	z.strictObject({ kind: z.literal("replan"), replacements }),
	z.strictObject({
		kind: z.literal("reopen"),
		replacements: replacements.optional(),
	}),
	z.strictObject({ kind: z.literal("scope"), steps: plan }),
	z.strictObject({ kind: z.literal("grant"), grant }),
	z.strictObject({
		kind: z.literal("select"),
		choices: z.array(choice).min(1).max(32),
	}),
	z.strictObject({ kind: z.enum(["pause", "resume", "cancel", "archive"]) }),
]);
type Intent = z.infer<typeof spec>;
type Attempt = {
	derivative?: {
		parent: string;
		original: string;
		layer: Lettering;
		mask: string;
		changed: number;
	};
	id: string;
	payload: string;
	intent: string;
	held: number;
	actual?: number;
	receipt?: string;
	interrupted?: boolean;
	invalidated?: boolean;
	rechecking?: boolean;
	acknowledged?: string;
	accounted?: number;
	releasedUnsent?: boolean;
	pendingOverrun?: number;
	grantKey?: string;
	status:
		| "unsent"
		| "admitted"
		| "unknown"
		| "refused"
		| "closed"
		| "rejected"
		| "quarantined"
		| "stored"
		| "verified";
	candidate?: Candidate;

	qa?: ReturnType<typeof review>;
};
type Step = Intent & {
	prior?: number;
	priorPending?: string[];
	refreshes?: number;
	retained?: boolean;
	shot?: string;
	manifest?: string;
	proposal?: ReturnType<typeof propose>;
	status:
		| "planned"
		| "waiting"
		| "ready"
		| "claimed"
		| "admitted"
		| "unknown"
		| "stored"
		| "review"
		| "selected"
		| "excluded"
		| "blocked";
	reason?: string;
	generation: number;
	delivery?: string;
	claim?: string;
	epoch: number;
	until: number;
	after: number;
	attempts: Attempt[];
	corrections: number;
	correction?: { key: string; candidate: string; findings: string };
	selected?: z.infer<typeof choice>;
};
type State = {
	control: "active" | "paused" | "cancelled" | "completed";
	steps: Step[];
	retired?: Attempt[];
	plan?: string;
	studio?: true;
	style?: StyleLock;
	edition?: Edition;
	priorEdition?: Edition;
	approval?: z.infer<typeof approval>;
	source?: { revision: string; event: string; hash: string; spans: string[] };
	package?: unknown;
	grant?: z.infer<typeof grant>;
	grantKey?: string;
	archive?: string;
};
type Art = Run<State>;
type Fault =
	| "lost"
	| "refusal"
	| "technical"
	| "overrun"
	| "defect"
	| "storage"
	| "archive";
export type Laboratory = {
	destination?: Destination;
	inspectSubmission?: (
		id: string,
		parts: ReadonlyArray<{ role: string; digest: string; bytes: Buffer }>,
	) => void;
	largeImage?: boolean;
	fault?: (id: string, n: number) => Fault | undefined;
	checkpoint?: (
		phase:
			| "claim"
			| "prepared"
			| "admission"
			| "submit"
			| "accepted"
			| "reviewed"
			| "commit",
		context: string,
	) => Promise<void>;
};
function requireThat(ok: unknown, reason = "Conflict"): asserts ok {
	if (!ok) throw Error(reason);
}
function graph(inputs: Intent[]) {
	const map = new Map(inputs.map((x) => [x.context, x]));
	requireThat(map.size === inputs.length);
	const done = new Set(),
		stack = new Set();
	function visit(key: string) {
		if (done.has(key)) return;
		const node = map.get(key);
		requireThat(node && !stack.has(key), "Invalid dependency");
		stack.add(key);
		for (const dep of node.requires) visit(dep);
		stack.delete(key);
		done.add(key);
	}
	for (const key of map.keys()) visit(key);
}
async function clock(tx: Tx) {
	const [row] =
		await tx`select planner_epoch, floor(extract(epoch from clock_timestamp())*1000)::bigint now from project`;
	return { now: Number(row.now), epoch: String(row.planner_epoch) };
}
function attempts(state: State) {
	return [...(state.retired ?? []), ...state.steps.flatMap((x) => x.attempts)];
}
function used(x: Step) {
	return (
		(x.prior ?? 0) +
		x.attempts.filter(
			(a) => !a.derivative && a.status !== "unsent" && !a.releasedUnsent,
		).length
	);
}
function total(state: State) {
	const all = attempts(state);
	return {
		held: all.reduce((n, x) => n + x.held, 0),
		// Do not count a reservation twice or refund a provisional maximum
		// before explicit settlement. Cover any known excess immediately.
		spent: all.reduce(
			(n, x) =>
				n +
				Math.max(
					x.actual ?? x.accounted ?? 0,
					(x.pendingOverrun ?? 0) - x.held,
				),
			0,
		),
		frozen: all.some(
			(x) =>
				!x.acknowledged &&
				(x.pendingOverrun ?? x.actual ?? x.accounted ?? 0) > 10,
		),
	};
}
const last = (step: Step) => step.attempts.at(-1);
function find(r: Art, context: string) {
	const step = r.state.steps.find((x) => x.context === context);
	requireThat(step);
	return step;
}
// A parent rendered against a different prerequisite cannot be reused.
// Clear the transitive selections, but keep the exact attempts as evidence.
function invalidateDependents(s: State, roots: string[]) {
	const affected = new Set(roots);
	const invalidated = new Set<string>();
	for (const key of affected) {
		for (const x of s.steps) {
			if (!x.requires.includes(key) || invalidated.has(x.context)) continue;
			affected.add(x.context);
			invalidated.add(x.context);
			if (!x.correction && (x.status === "claimed" || x.status === "ready")) {
				x.epoch++;
				x.generation++;
				x.status = "waiting";
				delete x.delivery;
				delete x.claim;
			}
			for (const a of x.attempts) a.invalidated = true;
			if (
				x.status === "selected" ||
				x.status === "review" ||
				x.status === "blocked" ||
				(x.correction && ["waiting", "ready", "claimed"].includes(x.status))
			) {
				delete x.selected;
				block(x, "prerequisite changed");
			}
		}
	}
}
function block(step: Step, reason: string) {
	step.status = "blocked";
	step.reason = reason;
}
// The immutable outcome is the only copy of the PNG. All later
// checkpoints (including the archive) refer to its exact identity.
async function verifyBytes(tx: Tx, r: Art, a: Attempt) {
	requireThat(a.candidate, "Missing candidate");
	const rows = await tx`select evidence->'attempt' as saved from artwork_history
 where run=${r.id} and kind='outcome' and cause=${a.id}`;
	const saved = rows[0]?.saved;
	requireThat(
		rows.length === 1 &&
			saved?.id === a.id &&
			saved.payload === a.payload &&
			saved.candidate &&
			seal(saved.candidate) === seal(a.candidate) &&
			typeof saved.bytes === "string",
		"Missing bytes",
	);
	const bytes = Buffer.from(saved.bytes, "base64");
	requireThat(await decodePng(bytes, a.candidate.digest), "Corrupt candidate");
	return bytes;
}
function ordered(r: Art) {
	const s = r.state;
	return JSON.parse(
		JSON.stringify({
			run: r.id,
			revision: r.revision_id,
			source: s.source,
			plan: s.plan,
			approval: s.approval,
			style: s.style,
			budget: total(s),
			slots: s.steps.map((x) => {
				const choice = x.selected;
				const a =
					choice && "candidate" in choice
						? x.attempts.find((a) => a.candidate?.id === choice.candidate)
						: undefined;
				return {
					context: x.context,
					shot: x.shot,
					manifest: x.manifest,
					route: x.route,
					requires: x.requires,
					choice,
					attempt: a?.id,
					candidate: a?.candidate,
					derivative: a?.derivative,
					qa: a?.qa,
				};
			}),
		}),
	);
}
function authorized(r: Art, x: Step, now: number) {
	const g = r.state.grant;
	return (
		r.state.control === "active" &&
		g &&
		g.plan === r.state.plan &&
		(!r.state.studio ||
			(r.state.approval?.plan === g.plan &&
				seal(g.contexts) === seal(r.state.approval.contexts))) &&
		(!g.pilot || g.pilot === x.context) &&
		(!g.lock || r.state.style?.decision === g.lock) &&
		g.contexts.includes(x.context) &&
		g.expires > now &&
		x.requires.every((k) => find(r, k).status === "selected")
	);
}
function exact(r: Art, x: Step, p: Awaited<ReturnType<typeof preview>>) {
	return (
		p.status === "ready" &&
		p.source.revision === r.revision_id &&
		p.source.event === (r.state.source?.event ?? r.event_id) &&
		p.assignment.manifest === x.manifest &&
		p.shot === x.shot
	);
}

export async function artwork(session: Session, lab: Laboratory = {}) {
	const store = await artworkStore<State>(session);
	const { transaction, load, save, send, boss, queue } = store;
	const { project } = session.scope;
	const destination =
		lab.destination ?? localDestination(session.root, project);
	function scopeSteps(input: unknown): Step[] {
		const list = plan.parse(input);
		graph(list);
		return list.map((x) => ({
			...x,
			status: "planned",
			generation: 0,
			epoch: 0,
			until: 0,
			after: 0,
			attempts: [],
			corrections: 0,
		}));
	}
	function start(key: string, revision: string, input?: unknown) {
		return store.start(id.parse(key), id.parse(revision), {
			control: "active",
			steps: input === undefined ? [] : scopeSteps(input),
		});
	}
	// Only the submitted shots matter. A newer pin or damaged file need
	// not advance planner_epoch. Re-resolve under the command's project lock.
	async function readyStudio(tx: Tx, revision: string, steps: Step[]) {
		const ctx = await contexts(tx, session.scope, session.root, false);
		const seen = new Set<string>();
		for (const { context, route } of steps) {
			const prior = await ctx.history(context);
			const { shot } = prior;
			requireThat(
				prior.source.revision === revision &&
					!seen.has(shot.id) &&
					supportsReview(route, shot.participants.length) &&
					(await ctx.latest(shot.unit, revision, shot.id)) === context,
				"Stale shot",
			);
			const fresh = await ctx.resolve(shot);
			requireThat(
				fresh.manifest && seal(fresh.manifest) === seal(prior),
				"Stale evidence",
			);
			seen.add(shot.id);
		}
	}
	function startStudio(
		key: string,
		revision: string,
		event: string,
		steps: unknown,
	) {
		const selected = scopeSteps(steps);
		return store.start(
			id.parse(key),
			id.parse(revision),
			{ control: "active", studio: true, steps: selected },
			id.parse(event),
			(tx) => readyStudio(tx, revision, selected),
		);
	}
	async function inspect(run: string) {
		return transaction(false, async (tx) => {
			const r = await load(tx, run);
			return {
				...r,
				budget: total(r.state),
				reviewDigest: seal(ordered(r)),
				history: Array.from(
					await tx`select id,actor_id,run,version,cause,kind,occurred_at,
 (evidence #- '{attempt,bytes}') - 'bytes' - 'maskBytes' as evidence
 from artwork_history where run=${run} order by version`,
				),
			};
		});
	}
	async function profileBytes(
		entity: string,
		revision: string,
		digest: string,
	) {
		return transaction(false, async (tx) => {
			const [row] =
				await tx`select from effective_revision r join knowledge_claim k on k.artifact_id=r.artifact_id join creative_entity e on e.id=k.subject_entity
 where e.id=${entity} and e.kind='studio/reference' and k.predicate='reference' and r.revision_id=${revision} and r.decision='approve'
 and r.body#>>'{value,type}'='reference' and r.body#>>'{value,mime}'='image/png' and r.body#>>'{value,digest}'=${digest}`;
			requireThat(row);
			const bytes = await (await blobs(tx, session.scope, session.root)).read(
				digest,
			);
			requireThat(await decodePng(bytes, digest));
			return bytes;
		});
	}
	async function referenceBytes(
		context: string,
		revision: string,
		digest: string,
	) {
		return transaction(false, async (tx) => {
			const ctx = await contexts(tx, session.scope, session.root, false);
			const saved = await ctx.history(context);
			requireThat(
				(
					await tx`select from shot_attempt where id=${context} and actor_id=${session.scope.actor}`
				).length,
			);
			const input = saved.inputs.find(
				(i) =>
					i.need.kind === "reference" &&
					i.digest === digest &&
					i.evidence.some(
						(pin) =>
							z.object({ revision: id }).parse(pin).revision === revision,
					),
			);
			requireThat(input && !(await ctx.recheck(context)).interrupt);
			const bytes = await (await blobs(tx, session.scope, session.root)).read(
				digest,
			);
			requireThat(
				(await decodePng(bytes, digest)) &&
					(await ctx.resolve(saved.shot)).manifest?.inputs.some(
						(i) => seal(i) === seal(input),
					),
			);
			return bytes;
		});
	}
	async function candidateBytes(
		run: string,
		context: string,
		candidate: string,
	) {
		return transaction(false, async (tx) => {
			const r = await load(tx, run),
				x = find(r, context);
			const a = x.attempts.find(
				(item) =>
					item.candidate?.id === candidate && item.status === "verified",
			);
			requireThat(a, "Unavailable candidate");
			return verifyBytes(tx, r, a);
		});
	}
	async function dispatch(tx: Tx, r: Art, x: Step, delay = 0) {
		x.generation++;
		x.delivery = uuid();
		x.status = "ready";
		delete x.reason;
		const { now } = await clock(tx);
		x.after = now + delay * 1000;
		x.until = x.after + 60000;
		await send(
			tx,
			{
				version: 1,
				project,
				run: r.id,
				step: x.context,
				generation: x.generation,
				correlation: x.delivery,
			},
			delay,
		);
		await send(
			tx,
			{
				version: 1,
				project,
				run: r.id,
				step: x.context,
				generation: 0,
				correlation: x.delivery,
			},
			new Date(x.until + 1000),
		);
	}
	// An edit race may retry only while there is proof of no submission.
	// Re-enter through full material verification and a new admission.
	async function refresh(tx: Tx, r: Art, x: Step) {
		if (r.state.control !== "active") {
			x.status = "waiting";
			return;
		}
		x.refreshes = (x.refreshes ?? 0) + 1;
		// Allow a short burst of unrelated edits, but bound repeated preparation work.
		const delay = [0, 1, 3, 7, 15][x.refreshes - 1];
		if (delay === undefined) block(x, "inputs keep changing");
		else await dispatch(tx, r, x, delay);
	}
	async function propagate(tx: Tx, r: Art) {
		let changed = false;
		const g = r.state.grant;
		if (!g || r.state.control !== "active") return;
		for (const x of r.state.steps) {
			if (g.pilot && x.context !== g.pilot) continue;
			if (
				r.state.studio &&
				r.state.steps.some((item) =>
					["ready", "claimed", "admitted", "stored"].includes(item.status),
				)
			)
				break;
			if (x.status !== "waiting" || !g.contexts.includes(x.context)) continue;
			const before = x.status;
			if (x.requires.some((k) => find(r, k).status === "excluded"))
				block(x, "excluded prerequisite");
			else if (x.requires.every((k) => find(r, k).status === "selected"))
				await dispatch(
					tx,
					r,
					x,
					Math.max(0, Math.ceil((x.after - (await clock(tx)).now) / 1000)),
				);
			if (x.status !== before) changed = true;
		}
		return changed;
	}
	// Refresh only explicitly replaced steps. The original approval remains
	// the immutable run identity. The current plan pins its own approval.
	async function prepareRevision(
		tx: Tx,
		r: Art,
		key: string,
		input: Extract<z.infer<typeof command>, { kind: "reopen" | "replan" }>,
	) {
		const s = r.state;
		const [active] =
			await tx`select event_id,encode(content_hash,'hex') hash from effective_revision where revision_id=${r.revision_id} and decision='approve'`;
		requireThat(active, "Stale manuscript");
		const changed = active.event_id !== (s.source?.event ?? r.event_id);
		const reopen = input.kind === "reopen";
		requireThat(
			reopen
				? s.control === "cancelled" || changed
				: !changed && s.control === "active" && s.plan,
		);
		const mapping = new Map(
			input.replacements?.map((c) => [c.context, c.next]),
		);
		requireThat(mapping.size === (input.replacements?.length ?? 0));
		for (const context of mapping.keys()) find(r, context);
		const updates = new Map<string, Step>();
		// Reserve retained identities before previewing any replacements, regardless of list order.
		const keep = (x: Step) =>
			!mapping.has(x.context) &&
			(!reopen ||
				(!changed &&
					(["selected", "review", "excluded"].includes(x.status) ||
						x.attempts.some((a) => a.candidate && !a.invalidated))));
		const plannedShots = new Set(
			s.steps.flatMap((x) => (keep(x) && x.shot ? [x.shot] : [])),
		);
		for (const x of s.steps) {
			if (!reopen && !mapping.has(x.context)) continue;
			requireThat(!["unknown", "admitted"].includes(x.status));
			if (keep(x)) continue;
			if (!reopen)
				requireThat(x.status === "blocked" || x.status === "excluded");
			const next = mapping.get(x.context) ?? x.context;
			if (next !== x.context) {
				const [old] =
					await tx`select manifest->'shot'->>'id' shot from shot_attempt where id=${x.context}`;
				const [pin] =
					await tx`select manifest->'shot'->>'id' shot from shot_attempt where id=${next}`;
				requireThat(old?.shot && old.shot === pin?.shot, "Different shot");
			}
			const fresh: Step = {
				context: next,
				route: x.route,
				omit: x.omit,
				requires: x.requires,
				status: "planned",
				epoch: x.epoch + 1,
				generation: x.generation + 1,
				after: 0,
				until: 0,
				attempts: [],
				prior: used(x),
				// Follow provisional charges across context changes without guessing by shot or route.
				priorPending: [
					...(x.priorPending ?? []),
					...x.attempts
						.filter((a) => a.accounted !== undefined)
						.map((a) => a.id),
				],
				corrections: x.corrections,
			};
			const p = await preview(tx, session, fresh, r.id, key).catch(
				(error: unknown) => {
					// Only a known missing pin is a shot-level failure. Database and
					// authorization failures still abort the command.
					if (
						reopen &&
						error instanceof Error &&
						["Unavailable attempt", "Unavailable context"].includes(
							error.message,
						)
					)
						return { status: "blocked" as const, error: "Unavailable context" };
					throw error;
				},
			);
			if (p.status === "blocked") {
				requireThat(reopen, p.error);
				block(fresh, p.error);
			} else if (
				p.source.revision !== r.revision_id ||
				p.source.event !== active.event_id
			) {
				requireThat(reopen, "Foreign manuscript");
				block(fresh, "Foreign manuscript");
			} else if (!supportsReview(x.route, p.prepared.images.length)) {
				requireThat(reopen, "review capacity");
				block(fresh, "review capacity");
			} else if (plannedShots.has(p.shot)) {
				requireThat(reopen, "Duplicate shot");
				block(fresh, "Duplicate shot");
			} else {
				plannedShots.add(p.shot);
				fresh.shot = p.shot;
				fresh.manifest = p.assignment.manifest;
				fresh.proposal = propose(p);
			}
			updates.set(x.context, fresh);
		}
		const spans =
			await tx`select id from source_span where revision_id=${r.revision_id} order by paragraph,start_point,id limit 32`;
		const source = {
			revision: r.revision_id,
			event: String(active.event_id),
			hash: String(active.hash),
			spans: spans.map((x) => String(x.id)),
		};
		return { updates, mapping, source, epoch: (await clock(tx)).epoch };
	}
	async function proposePlan(run: string, cause: string) {
		const snapshot = await transaction(false, async (tx) => {
			const r = await load(tx, run);
			if (r.state.plan || r.state.control !== "active") return;
			const [trigger] =
				await tx`select cause from artwork_history where run=${run} and kind in ('approved','scope','resume') order by version desc limit 1`;
			if (trigger?.cause !== cause) return;
			const { epoch } = await clock(tx);
			const [source] =
				await tx`select encode(content_hash,'hex') hash from effective_revision where revision_id=${r.revision_id} and event_id=${r.state.source?.event ?? r.event_id} and decision='approve'`;
			requireThat(source, "Stale manuscript");
			const spans =
				await tx`select id from source_span where revision_id=${r.revision_id} order by paragraph,start_point,id limit 32`;
			r.state.source = {
				revision: r.revision_id,
				event: r.state.source?.event ?? r.event_id,
				hash: source.hash,
				spans: spans.map((x) => x.id),
			};
			for (const x of r.state.steps) {
				const p = await preview(tx, session, x, run, uuid());
				if (p.status === "blocked") {
					block(x, p.error);
					continue;
				}
				requireThat(
					p.source.revision === r.revision_id &&
						p.source.event === (r.state.source?.event ?? r.event_id),
					"Foreign manuscript",
				);
				requireThat(
					!r.state.steps.some((y) => y.shot === p.shot),
					"Duplicate shot",
				);
				if (!supportsReview(x.route, p.prepared.images.length)) {
					block(x, "review capacity");
					continue;
				}
				x.manifest = p.assignment.manifest;
				x.shot = p.shot;
				x.proposal = propose(p);
			}
			r.state.plan = seal([r.id, r.state.source, r.state.steps]);
			return { r, epoch };
		});
		if (!snapshot) return;
		await transaction(true, async (tx) => {
			const { r, epoch } = snapshot;
			if ((await load(tx, run)).version !== r.version) return;
			requireThat((await clock(tx)).epoch === epoch, "Replan");
			await save(tx, r, cause, "proposal", r.state);
		});
	}
	// The portable format also contains base64 outcomes and JSON history.
	// Reserve room for a full bounded raster plus command and settlement evidence.
	async function roomForOutcome(tx: Tx) {
		return (
			(await archiveSize(tx, session.scope)) + 2 * 1024 * 1024 <= archiveLimit
		);
	}
	async function checkedCandidate(
		tx: Tx,
		r: Art,
		c: { context: string; candidate: string; digest: string },
	) {
		const x = find(r, c.context);
		const a = x.attempts.find((item) => item.candidate?.id === c.candidate);
		requireThat(
			a?.status === "verified" &&
				!a.invalidated &&
				a.qa &&
				a.candidate?.digest === c.digest,
		);
		requireThat(!a.qa.findings.some((f) => f.severity === "blocker"));
		const p = await preview(tx, session, x, r.id, a.id);
		requireThat(
			p.status === "ready" &&
				exact(r, x, p) &&
				(await verifyChildren(tx, r, x)),
			"Stale candidate",
		);
		await readyStudio(tx, r.revision_id, [x]);
		const bytes = await verifyBytes(tx, r, a);
		return { x, a, p, bytes, qa: a.qa };
	}
	async function checkStyle(tx: Tx, r: Art) {
		const lock = r.state.style;
		requireThat(lock && lock.plan === r.state.plan);
		const { qa, bytes } = await checkedCandidate(tx, r, lock);
		requireThat(!qa.findings.length && seal(qa) === lock.qa);
		return bytes;
	}
	async function validateSet(tx: Tx, r: Art, expected: string) {
		const s = r.state;
		requireThat(
			s.plan &&
				s.approval &&
				s.grant &&
				!s.grant.pilot &&
				!total(s).held &&
				!total(s).frozen,
		);
		requireThat(
			seal(ordered(r)) === expected &&
				s.steps.some((x) => x.status === "selected"),
		);
		if (s.grant.lock) await checkStyle(tx, r);
		for (const x of s.steps) {
			const choice = x.selected;
			requireThat(choice);
			if ("exclude" in choice)
				requireThat(choice.reason && x.status === "excluded");
			else {
				requireThat(
					x.status === "selected" && s.approval.contexts.includes(x.context),
				);
				const { qa } = await checkedCandidate(tx, r, choice);
				requireThat(
					choice.waiver === (qa.findings.length ? seal(qa) : undefined),
				);
			}
		}
	}
	async function production(
		key: string,
		run: string,
		version: number,
		raw: unknown,
	) {
		const input = productionAction.parse(raw);
		const result = await store.command(
			id.parse(key),
			{ run, version, production: input },
			async (tx) => {
				const r = await load(tx, id.parse(run)),
					s = r.state;
				requireThat(
					r.version === version &&
						s.studio &&
						s.control === "active" &&
						s.approval &&
						s.grant,
				);
				if (input.kind === "reopenSet") {
					requireThat(s.edition?.id === input.approval);
					s.priorEdition = s.edition;
					delete s.edition;
					delete s.archive;
				} else if (input.kind === "archiveSet") {
					const e = s.edition;
					requireThat(
						e && e.id === input.approval && e.digest === input.expected,
					);
					requireThat(!e.destination || e.destination === destination.id);
					await validateSet(tx, r, input.expected);
					e.destination = destination.id;
					e.job = key;
					e.rechecked = {};
					delete e.issue;
					delete e.manifest;
					delete s.archive;
				} else {
					requireThat(!s.edition);
					if (input.kind === "approveSet") {
						await validateSet(tx, r, input.expected);
						s.edition = {
							id: key,
							digest: input.expected,
							verified: {},
							supersedes: s.priorEdition?.id,
						};
					} else {
						const { x, a, bytes, p, qa } = await checkedCandidate(tx, r, input);
						requireThat(["review", "selected"].includes(x.status));
						if (input.kind === "lockStyle") {
							requireThat(
								!s.style &&
									input.plan === s.plan &&
									s.grant.pilot === x.context &&
									!qa.findings.length,
							);
							s.style = {
								context: input.context,
								candidate: input.candidate,
								digest: input.digest,
								plan: input.plan,
								qa: seal(qa),
								decision: key,
							};
						} else {
							// Re-edit against clean pixels so text never accumulates on the raster.
							const original = a.derivative?.original ?? input.candidate;
							const clean = x.attempts.find(
								(item) => item.candidate?.id === original,
							);
							requireThat(
								clean && !clean.invalidated && clean.status === "verified",
							);
							requireThat(await roomForOutcome(tx), "Backup capacity");
							const edited = await applyLettering(
								clean === a ? bytes : await verifyBytes(tx, r, clean),
								input.layer,
							);
							const candidate = {
								id: uuid(),
								revision: uuid(),
								digest: sha(edited.bytes),
							};
							const derivative = {
								parent: input.candidate,
								original,
								layer: input.layer,
								mask: sha(edited.stencil),
								changed: edited.changed,
							};
							const attempt: Attempt = {
								id: uuid(),
								payload: seal(derivative),
								intent: key,
								held: 0,
								actual: 0,
								status: "verified",
								candidate,
								derivative,
								qa: review(p, candidate, edited.bytes, false),
							};
							x.attempts.push(attempt);
							await save(tx, r, attempt.id, "outcome", {
								context: x.context,
								attempt: { ...attempt, bytes: edited.bytes.toString("base64") },
								maskBytes: edited.stencil.toString("base64"),
							});
						}
					}
				}
				await save(tx, r, key, input.kind, {
					input,
					edition: s.edition,
					ordered: input.kind === "approveSet" ? ordered(r) : undefined,
					style: s.style,
				});
				return r;
			},
		);
		if (input.kind === "archiveSet") await archiveEdition(run, key);
		return result;
	}

	async function archiveEdition(run: string, job: string) {
		// The committed owner intent precedes I/O. No connection or row lock
		// is held while the private destination is being contacted.
		const pending = await transaction(false, async (tx) => {
			const r = await load(tx, run),
				e = r.state.edition;
			if (!e || e.job !== job || e.manifest) return;
			const objects = new Map<string, { entry: Entry; bytes: Buffer }>();
			const prefix = `${project}-${r.revision_id}-${e.id}`;
			const add = (name: string, mime: Entry["mime"], bytes: Buffer) => {
				const digest = sha(bytes);
				const entry = {
					name:
						prefix +
						"-" +
						name +
						"-" +
						digest +
						(mime === "image/png" ? ".png" : ".json"),
					size: bytes.length,
					digest,
					mime,
				};
				objects.set(entry.name, { entry, bytes });
			};
			const records = [];
			for (const [i, x] of r.state.steps.entries()) {
				const pick = x.selected;
				if (!pick || !("candidate" in pick)) continue;
				const a = x.attempts.find((v) => v.candidate?.id === pick.candidate);
				requireThat(a);
				add(
					`final-${i + 1}-${pick.candidate}`,
					"image/png",
					await verifyBytes(tx, r, a),
				);
				const ctx = await contexts(tx, session.scope, session.root, false);
				const inputs = await ctx.history(x.context);
				const lineage = [];
				let current: Attempt | undefined = a;
				while (current) {
					const { candidate, derivative }: Attempt = current;
					requireThat(candidate);
					if (current !== a)
						add(
							`original-${candidate.id}`,
							"image/png",
							await verifyBytes(tx, r, current),
						);
					lineage.push({
						candidate,
						derivative,
						qa: current.qa,
						attempt: current.id,
						payload: current.payload,
					});
					if (!derivative) break;
					const [mask] =
						await tx`select evidence->>'maskBytes' bytes from artwork_history where run=${run} and cause=${current.id} and kind='outcome'`;
					const bytes = Buffer.from(mask.bytes, "base64");
					requireThat(sha(bytes) === derivative.mask);
					add(`mask-${candidate.id}`, "image/png", bytes);
					current = x.attempts.find(
						(v) => v.candidate?.id === derivative.parent,
					);
					requireThat(current && lineage.length <= x.attempts.length);
				}
				records.push({ context: x.context, inputs, lineage });
			}
			for (const record of records)
				for (const pin of record.inputs.inputs)
					if (pin.digest)
						add(
							"reference",
							"image/png",
							await (await blobs(tx, session.scope, session.root)).read(
								pin.digest,
							),
						);
			if (r.state.style) add("style", "image/png", await checkStyle(tx, r));
			const provenance =
				await tx`select kind,cause,actor_id,evidence from artwork_history where run=${run} and kind in ('approvePlan','grant','admitted','lockStyle','select','approveSet') and version <= (select version from artwork_history where run=${run} and cause=${e.id} and kind='approveSet') order by version`;
			add(
				"evidence",
				"application/json",
				Buffer.from(
					JSON.stringify({ records, provenance, ordered: ordered(r) }),
				),
			);
			return {
				objects: [...objects.values()].sort(
					(a, b) =>
						Number(b.entry.name.includes("-final-")) -
						Number(a.entry.name.includes("-final-")),
				),
				prefix,
				approval: e.id,
				expected: e.digest,
				prior: e.identities ?? e.verified,
				verified: e.verified,
			};
		});
		if (!pending) return;
		const receipts: Record<string, string> = {};
		let checking: string | undefined;
		async function checkpoint(issue?: string, manifest?: string) {
			return transaction(true, async (tx) => {
				const r = await load(tx, run),
					e = r.state.edition;
				if (!e || e.job !== job || e.manifest) return false;
				if (manifest) await validateSet(tx, r, e.digest);
				e.identities = { ...pending?.prior, ...receipts };
				// Keep last successful receipts for unvisited objects, separately
				// from the immutable identity bindings. A failed check invalidates
				// that object's receipt until it passes readback again.
				e.verified = { ...pending?.verified, ...receipts };
				if (issue && checking) delete e.verified[checking];
				e.rechecked = { ...receipts };
				e.issue = issue;
				e.manifest = manifest;
				r.state.archive = manifest;
				await save(
					tx,
					r,
					job,
					manifest ? "verified" : issue ? "incomplete" : "progress",
					{
						approval: e.id,
						receipts,
						failed: issue ? checking : undefined,
						issue,
						manifest,
					},
				);
				return true;
			});
		}
		const active = () =>
			transaction(false, async (tx) => {
				const e = (await load(tx, run)).state.edition;
				return e?.job === job && !e.manifest;
			});
		try {
			for (const { entry, bytes } of pending.objects) {
				if (!(await active())) return;
				checking = entry.name;
				receipts[entry.name] = await putVerified(
					destination,
					entry,
					bytes,
					pending.prior[entry.name],
				);
				checking = undefined;
				if (!(await checkpoint())) return;
			}
			const manifest = Buffer.from(
				canonical({
					format: "studio-art/1",
					project,
					run,
					approval: pending.approval,
					expected: pending.expected,
					objects: pending.objects.map(({ entry }) => ({
						...entry,
						id: receipts[entry.name],
					})),
				}),
			);
			const entry: Entry = {
				name: `${pending.prefix}-manifest.json`,
				mime: "application/json",
				size: manifest.length,
				digest: sha(manifest),
			};
			if (!(await active())) return;
			checking = entry.name;
			receipts[entry.name] = await putVerified(
				destination,
				entry,
				manifest,
				pending.prior[entry.name],
			);
			checking = undefined;
			await checkpoint(undefined, entry.digest);
		} catch {
			await checkpoint(
				"Archive incomplete. Check destination access, file integrity and current evidence before retrying.",
			);
		}
	}

	async function control(
		key: string,
		run: string,
		version: number,
		raw: unknown,
	) {
		const input = command.parse(raw);
		const revision =
			input.kind === "replan" || input.kind === "reopen"
				? await transaction(false, async (tx) => {
						if (
							(await tx`select from artwork_receipt where command=${key}`)
								.length
						)
							return;
						return prepareRevision(tx, await load(tx, run), key, input);
					})
				: undefined;
		const validation =
			input.kind === "correct" ||
			input.kind === "recheck" ||
			input.kind === "select" ||
			input.kind === "archive"
				? await transaction(false, async (tx) => {
						if (
							(await tx`select from artwork_receipt where command=${key}`)
								.length
						)
							return;
						const r = await load(tx, run);
						const contexts =
							input.kind === "correct" || input.kind === "recheck"
								? [input.context]
								: input.kind === "select"
									? input.choices
											.filter((x) => "candidate" in x)
											.map((x) => x.context)
									: r.state.steps
											.filter((x) => x.status === "selected")
											.map((x) => x.context);
						for (const c of contexts) {
							const x = find(r, c);
							requireThat(
								exact(r, x, await preview(tx, session, x, c, key)) &&
									(await verifyChildren(tx, r, x)),
								"Stale selection",
							);
						}
						return clock(tx);
					})
				: undefined;
		return store.command(id.parse(key), { run, version, input }, async (tx) => {
			const r = await load(tx, id.parse(run)),
				s = r.state;
			requireThat(
				!s.edition &&
					(!s.studio || input.kind !== "archive") &&
					(!validation || validation.epoch === (await clock(tx)).epoch) &&
					version === r.version &&
					(s.control !== "completed" || input.kind === "reconcile") &&
					(s.control !== "cancelled" ||
						input.kind === "reconcile" ||
						input.kind === "reopen"),
			);
			const { now } = await clock(tx);
			if (input.kind === "reopen" || input.kind === "replan") {
				requireThat(
					revision && revision.epoch === (await clock(tx)).epoch,
					"Replan",
				);
				const { updates, mapping, source } = revision;
				if (s.studio && input.kind === "replan") {
					// Uncertain or paid outcomes need the recovery workflow.
					for (const context of mapping.keys()) {
						const x = find(r, context);
						requireThat(x.status === "blocked" && !x.attempts.length);
					}
					await readyStudio(tx, r.revision_id, [...updates.values()]);
				}
				const superseded = structuredClone(
					s.steps.filter((x) => updates.has(x.context)),
				);
				invalidateDependents(s, [...updates.keys()]);
				s.retired = [
					...(s.retired ?? []),
					...superseded.flatMap((x) => x.attempts),
				];
				s.steps = s.steps.map((old) => {
					const x = updates.get(old.context) ?? old;
					// Reopening must not revive a pending edit or spend again to
					// recover a paid image. Require a fresh review or explicit replan.
					if (
						input.kind === "reopen" &&
						!updates.has(old.context) &&
						!["selected", "review", "excluded"].includes(x.status) &&
						x.attempts.some((a) => a.candidate && !a.invalidated)
					) {
						const paid = last(x);
						if (paid?.status === "stored") paid.status = "quarantined";
						x.retained = true;
						delete x.correction;
						x.epoch++;
						x.generation++;
						delete x.claim;
						delete x.delivery;
						block(x, "paid image retained");
					}
					if (
						!updates.has(old.context) &&
						["ready", "claimed"].includes(x.status)
					) {
						x.epoch++;
						x.generation++;
						x.status = "waiting";
						delete x.delivery;
						delete x.claim;
					}
					x.requires = x.requires.map((c) => mapping.get(c) ?? c);
					return x;
				});
				graph(s.steps);
				const shots = s.steps.flatMap((x) => (x.shot ? [x.shot] : []));
				requireThat(new Set(shots).size === shots.length, "Duplicate shot");
				s.source = source;
				s.control = "active";
				delete s.grant;
				delete s.grantKey;
				delete s.approval;
				delete s.style;
				s.plan = seal([r.id, key, source, s.steps]);
				await save(tx, r, key, input.kind, {
					input,
					superseded,
					plan: s.plan,
					source,
					steps: s.steps,
				});
				return r;
			} else if (input.kind === "reconcile") {
				// A caller cannot supply a cost. Use the sealed late receipt or
				// conservatively account the whole reservation.
				const x = s.steps.find((step) => step.context === input.context);
				const a = attempts(s).find((item) => item.id === input.attempt);
				requireThat(a);
				const open =
					x &&
					last(x) === a &&
					x.status === "unknown" &&
					a.status === "unknown" &&
					a.held > 0;
				const closed =
					a.status === "closed" &&
					a.accounted !== undefined &&
					a.actual === undefined;
				requireThat(open || closed);
				const [late] =
					await tx`select evidence from artwork_history where run=${run} and cause=${a.id} and kind='late' and evidence->>'context'=${input.context}`;
				if (input.decision === "chargeRecorded") {
					requireThat(
						late?.evidence.receipt &&
							Number.isSafeInteger(late.evidence.actual) &&
							late.evidence.actual >= 0,
					);
					a.actual = late.evidence.actual;
					a.receipt = late.evidence.receipt;
					delete a.accounted;
					delete a.pendingOverrun;
				} else if (input.decision === "releaseUnsent") {
					requireThat(
						closed && late?.evidence.unsent === true && !late.evidence.receipt,
					);
					delete a.accounted;
					a.releasedUnsent = true;
					a.actual = 0;
				} else {
					requireThat(open);
					requireThat(!late?.evidence.receipt, "Use recorded charge");
					a.accounted = a.held;
				}
				const successor = s.steps.find((step) =>
					step.priorPending?.includes(a.id),
				);
				if (successor) {
					if (a.releasedUnsent) {
						requireThat(successor.prior && successor.prior > 0);
						successor.prior--;
					}
					successor.priorPending = successor.priorPending?.filter(
						(id) => id !== a.id,
					);
				}
				a.held = 0;
				a.status = "closed";
				if (open)
					block(
						x,
						a.receipt
							? "recorded cost; no resend"
							: "charged maximum; no resend",
					);
			} else if (input.kind === "pause" || input.kind === "cancel") {
				s.control = input.kind === "pause" ? "paused" : "cancelled";
				for (const x of s.steps) {
					if (x.status === "admitted") {
						const a = last(x);
						requireThat(a);
						if (input.kind === "pause") {
							a.interrupted = true;
							continue;
						}
						a.status = "unknown";
						x.status = "unknown";
						x.reason =
							"Verify provider receipt and cost manually. Reservation held.";
					} else if (x.status === "claimed" || x.status === "ready") {
						x.epoch++;
						x.status = "waiting";
					}
				}
			} else if (input.kind === "resume") {
				requireThat(s.control === "paused");
				s.control = "active";
				for (const x of s.steps)
					if (x.status === "stored") {
						const a = last(x);
						requireThat(a);
						await queueReview(tx, r, x, a);
					}
				if (!s.plan)
					await send(tx, {
						project,
						run,
						step: run,
						generation: 1,
						version: 1,
						correlation: key,
					});
			} else {
				// An invalid proposal must not strand the manuscript's unique run.
				requireThat(
					s.control === "active" && (input.kind === "scope" || s.plan),
				);
				if (input.kind === "scope") {
					requireThat(attempts(s).length === 0);
					// A no-op scope command must not silently revoke an approved plan.
					if (s.grant) {
						const current = s.steps.map(
							({ context, route, omit, requires }) => ({
								context,
								route,
								omit,
								requires,
							}),
						);
						requireThat(seal(input.steps) !== seal(current), "Unchanged scope");
					}
					delete s.grant;
					delete s.grantKey;
					s.steps = scopeSteps(input.steps);
					if (s.studio) await readyStudio(tx, r.revision_id, s.steps);
					delete s.style;
					delete s.plan;
					delete s.approval;
					await send(tx, {
						project,
						run,
						step: run,
						generation: 1,
						version: 1,
						correlation: key,
					});
				} else if (input.kind === "approvePlan") {
					requireThat(
						s.studio &&
							!s.grant &&
							input.plan === s.plan &&
							new Set(input.contexts).size === input.contexts.length,
					);
					for (const c of input.contexts) {
						const x = find(r, c);
						requireThat(
							x.proposal &&
								x.requires.every((k) => input.contexts.includes(k)) &&
								exact(r, x, await preview(tx, session, x, c, key)),
						);
					}
					s.approval = input;
				} else if (input.kind === "grant") {
					const g = input.grant;
					if (s.studio) {
						requireThat(
							s.approval?.plan === g.plan &&
								seal(g.contexts) === seal(s.approval.contexts),
						);
						requireThat(
							g.expires <= now + 610000 && g.attempts === 1 && !g.corrections,
						);
						if (g.contexts.length > 1) {
							if (g.pilot) {
								requireThat(
									!s.style &&
										!g.lock &&
										g.cap === 10 &&
										g.contexts.includes(g.pilot) &&
										!find(r, g.pilot).requires.length &&
										(!s.grant || s.grant.pilot === g.pilot),
								);
							} else {
								requireThat(
									s.style &&
										s.style.plan === s.plan &&
										g.lock === s.style.decision &&
										g.cap === g.contexts.length * 10,
								);
								await checkStyle(tx, r);
							}
						} else requireThat(!g.pilot && !g.lock && g.cap === 10);
						for (const c of g.contexts) {
							const x = find(r, c);
							requireThat(exact(r, x, await preview(tx, session, x, c, key)));
						}
					}
					// An owner-approved successor explicitly covers the cumulative scope.
					// Never replenish spend, holds, attempt counts or correction allowances.
					const budget = total(s);
					requireThat(
						!attempts(s).some((a) => a.pendingOverrun),
						"Settle late overrun",
					);
					const overruns = attempts(s).filter(
						(a) => !a.acknowledged && (a.actual ?? 0) > 10,
					);
					const ack = g.acknowledge ?? [];
					requireThat(
						ack.length === overruns.length &&
							overruns.every((a) => ack.includes(a.id)),
					);
					for (const a of overruns) a.acknowledged = key;
					requireThat(
						s.plan === g.plan &&
							g.expires > now &&
							new Set(g.contexts).size === g.contexts.length &&
							g.cap >= budget.spent + budget.held &&
							(!s.grant ||
								s.grant.contexts.every((c) => g.contexts.includes(c))),
					);
					for (const c of g.contexts) {
						const x = find(r, c);
						requireThat(
							x.proposal && x.requires.every((k) => g.contexts.includes(k)),
							"Incomplete scope",
						);
						requireThat(x.status !== "claimed" && x.status !== "admitted");
						if (g.pilot && c !== g.pilot) continue;
						// An already accepted effect, refusal or ambiguous attempt is never
						// reopened by a grant. Retry only unsent work or confirmed rejection.
						const previous = last(x);
						delete x.refreshes;
						if (
							x.status === "planned" ||
							(x.status === "blocked" &&
								!x.retained &&
								!previous?.invalidated &&
								(!previous ||
									previous.status === "rejected" ||
									previous.status === "unsent" ||
									(previous.status === "verified" && x.corrections > 0)) &&
								used(x) < g.attempts &&
								x.corrections <= g.corrections)
						) {
							x.status = "waiting";
							delete x.reason;
						}
					}
					s.grant = g;
					s.grantKey = key;
				} else if (input.kind === "correct") {
					const x = find(r, input.context),
						base = last(x);
					requireThat(
						x.status === "review" &&
							base?.status === "verified" &&
							!base.invalidated &&
							base.candidate?.id === input.candidate &&
							base.qa?.findings.length &&
							seal(base.qa) === input.findings &&
							authorized(r, x, now) &&
							s.grant &&
							x.corrections === 0 &&
							s.grant.corrections === 1 &&
							used(x) < s.grant.attempts,
					);
					await verifyBytes(tx, r, base);
					x.corrections = 1;
					x.correction = {
						key,
						candidate: input.candidate,
						findings: input.findings,
					};
					await dispatch(tx, r, x);
				} else if (input.kind === "recheck") {
					const x = find(r, input.context),
						a = last(x);
					requireThat(
						x.status === "blocked" &&
							a?.id === input.attempt &&
							a.status === "quarantined" &&
							!a.invalidated &&
							a.receipt &&
							a.candidate,
					);
					await verifyBytes(tx, r, a);
					delete x.retained;
					a.rechecking = true;
					a.status = "stored";
					x.status = "stored";
					delete x.reason;
					await queueReview(tx, r, x, a);
				} else if (input.kind === "select") {
					requireThat(s.grant);
					requireThat(
						new Set(input.choices.map((c) => c.context)).size ===
							input.choices.length,
					);
					const changed = input.choices.filter((c) => {
						const old = find(r, c.context).selected;
						return old && seal(old) !== seal(c);
					});
					invalidateDependents(
						s,
						changed.map((c) => c.context),
					);
					for (const c of input.choices) {
						const x = find(r, c.context);
						requireThat(!["admitted", "unknown", "stored"].includes(x.status));
						if ("exclude" in c) {
							requireThat(!s.studio || c.reason);
							x.status = "excluded";
						} else {
							const a = x.attempts.find((a) => a.candidate?.id === c.candidate);
							requireThat(
								// A failed correction does not revoke an earlier verified candidate.
								(x.status === "review" ||
									x.status === "selected" ||
									x.status === "excluded" ||
									(x.status === "blocked" && x.corrections > 0)) &&
									a?.status === "verified" &&
									!a.invalidated &&
									a.qa &&
									a.candidate?.digest === c.digest,
							);
							if (s.studio) {
								await readyStudio(tx, r.revision_id, [x]);
								requireThat(
									!a.qa.findings.some((f) => f.severity === "blocker"),
								);
							}
							await verifyBytes(tx, r, a);
							requireThat(
								c.waiver === (a.qa.findings.length ? seal(a.qa) : undefined),
								"Exact waiver required",
							);
							x.status = "selected";
						}
						delete x.reason;
						x.selected = c;
					}
				} else {
					requireThat(
						s.grant &&
							s.steps.some((x) => x.status === "selected") &&
							s.steps.every((x) => x.selected),
					);
					const ordered = [];
					for (const x of s.steps) {
						if (x.status === "excluded") {
							ordered.push(x.selected);
							continue;
						}
						const a = x.attempts.find(
							(a) =>
								x.selected &&
								"candidate" in x.selected &&
								a.candidate?.id === x.selected.candidate,
						);
						requireThat(a);
						await verifyBytes(tx, r, a);
						if (lab.fault?.(x.context, 0) === "archive")
							throw Error("Archive unavailable");
						ordered.push({
							choice: x.selected,
							attempt: a.id,
							candidate: a.candidate,
						});
					}
					s.package = ordered;
					s.archive = seal(ordered);
					s.control = "completed";
				}
			}
			await propagate(tx, r);
			await save(tx, r, key, input.kind, {
				input,
				archive: s.archive ?? null,
				package: s.package ?? null,
			});
			return r;
		});
	}
	async function verifyChildren(
		tx: Tx,
		r: Art,
		x: Step,
		seen = new Set<string>(),
	): Promise<boolean> {
		for (const key of x.requires) {
			if (seen.has(key)) continue;
			seen.add(key);
			const child = find(r, key),
				choice = child.selected;
			if (!choice || !("candidate" in choice)) return false;
			const a = child.attempts.find(
				(a) => a.candidate?.id === choice.candidate,
			);
			if (a?.status !== "verified" || a.candidate?.digest !== choice.digest)
				return false;
			await verifyBytes(tx, r, a);
			if (
				!exact(r, child, await preview(tx, session, child, key, a.id)) ||
				!(await verifyChildren(tx, r, child, seen))
			)
				return false;
		}
		return true;
	}
	async function material(run: string, context: string, attempt: string) {
		return transaction(false, async (tx) => {
			const r = await load(tx, run),
				x = find(r, context);
			const { epoch } = await clock(tx);
			const p = await preview(tx, session, x, context, attempt);
			return { p, epoch, children: await verifyChildren(tx, r, x) };
		});
	}
	async function queueReview(tx: Tx, r: Art, x: Step, a: Attempt) {
		await send(tx, {
			project,
			run: r.id,
			step: x.context,
			version: 1,
			generation: x.generation,
			correlation: a.id,
		});
	}
	async function finish(run: string, context: string, delivery?: Ticket) {
		for (let pass = 0; pass < 3; pass++) {
			const retry = await reviewOnce(run, context, delivery);
			if (!retry) return;
		}
		// Preserve stored bytes and let the durable review job retry.
		throw Error("Refresh review");
	}
	async function reviewOnce(run: string, context: string, delivery?: Ticket) {
		const snapshot = await transaction(false, async (tx) => {
			const r = await load(tx, run),
				x = r.state.steps.find((step) => step.context === context);
			if (!x) return;
			const a = last(x);
			if (r.state.control === "paused") return;
			if (!a || x.status !== "stored" || a.status !== "stored" || !a.candidate)
				return;
			if (
				delivery &&
				(delivery.generation !== x.generation || delivery.correlation !== a.id)
			)
				return;
			const { epoch } = await clock(tx);
			const p = await preview(tx, session, x, context, a.id);
			const qa =
				p.status === "ready" &&
				exact(r, x, p) &&
				(await verifyChildren(tx, r, x))
					? review(
							p,
							a.candidate,
							await verifyBytes(tx, r, a),
							lab.fault?.(context, used(x)) === "defect",
						)
					: null;
			return { qa, epoch, attempt: a.id };
		});
		if (!snapshot) return;
		await lab.checkpoint?.("reviewed", context);
		return transaction(true, async (tx) => {
			const r = await load(tx, run),
				x = r.state.steps.find((step) => step.context === context);
			if (!x) return;
			const a = last(x);
			if (r.state.control === "paused") return;
			if (!a || x.status !== "stored" || a.id !== snapshot.attempt) return;
			const { epoch, now } = await clock(tx);
			if (epoch !== snapshot.epoch) return true;
			if (
				a.invalidated ||
				!snapshot.qa ||
				r.state.control !== "active" ||
				(!a.rechecking && !authorized(r, x, now))
			) {
				a.status = "quarantined";
				block(x, "stale result");
			} else {
				a.status = "verified";
				a.qa = snapshot.qa;
				x.status = "review";
			}

			if (r.state.studio) await propagate(tx, r);
			await save(tx, r, a.id, "review", {
				context,
				attempt: a,
				status: x.status,
			});
		});
	}
	async function deliver(job: Ticket) {
		if (job.version !== 1 || job.project !== project) return;
		const { run, step: context, generation, correlation } = job;
		if (context === run) {
			if (generation === 1) await proposePlan(run, correlation);
			return;
		}
		const claim = await transaction(true, async (tx) => {
			const r = await load(tx, run),
				x = r.state.steps.find((step) => step.context === context);
			if (!x) return;
			const { now } = await clock(tx);
			if (
				x.generation !== generation ||
				x.delivery !== correlation ||
				r.state.control !== "active" ||
				x.status !== "ready"
			)
				return;
			if (x.after > now) {
				await send(tx, job, new Date(x.after));
				return;
			}
			x.status = "claimed";
			x.epoch++;
			x.until = now + 30000;
			const attempt = uuid();
			x.claim = attempt;
			await save(tx, r, correlation, "claim", {
				context,
				attempt,
				generation,
				epoch: x.epoch,
			});
			await send(
				tx,
				{ ...job, generation: 0, correlation: attempt },
				new Date(x.until + 1000),
			);
			return { attempt, fence: x.epoch };
		});
		if (!claim) return;
		const { attempt, fence } = claim;
		// PG-boss maintains the worker job heartbeat. The domain fence is
		// independent, renewable only by this exact live attempt, and bounded.
		const started = performance.now();
		let pending: Promise<void> | undefined;
		const pulse = setInterval(() => {
			if (pending || performance.now() - started >= 240000) return;
			pending = transaction(true, async (tx) => {
				const r = await load(tx, run),
					x = find(r, context);
				const { now } = await clock(tx);
				if (
					x.epoch !== fence ||
					x.generation !== generation ||
					x.claim !== attempt ||
					(x.status !== "claimed" && x.status !== "admitted") ||
					now >= x.until
				)
					return;
				x.until = now + 30000;
				await save(tx, r, attempt, "renew", { context, fence, until: x.until });
			})
				.then(
					() => {},
					() => {
						console.error("Artwork lease extension failed");
					},
				)
				.finally(() => {
					pending = undefined;
				});
		}, 10000);
		try {
			await lab.checkpoint?.("claim", context);
			const { p, epoch, children } = await material(run, context, attempt);
			await lab.checkpoint?.("prepared", context);
			const admission = await transaction(true, async (tx) => {
				const r = await load(tx, run),
					x = r.state.steps.find((step) => step.context === context),
					g = r.state.grant;
				const time = await clock(tx);
				if (
					// Scope replacement can reuse both counters. Only the live claim owns admission.
					!x ||
					x.claim !== attempt ||
					x.epoch !== fence ||
					x.status !== "claimed" ||
					x.generation !== generation ||
					x.until <= time.now
				)
					return;
				if (time.epoch !== epoch) {
					await refresh(tx, r, x);
					await save(tx, r, attempt, "refresh", { context });
					return;
				}
				const budget = total(r.state);
				const pilot = g?.lock
					? await checkStyle(tx, r).catch(() => null)
					: undefined;
				if (pilot === null) {
					block(x, "pilot evidence changed");
					await save(tx, r, attempt, "denied", { context, reason: x.reason });
					return;
				}
				const base = x.attempts
					.slice()
					.reverse()
					.find((a) => a.qa);
				// Reject legacy queued automatic corrections and mismatched bases.
				if (
					base &&
					(!x.correction ||
						x.corrections !== 1 ||
						x.correction.candidate !== base.candidate?.id ||
						x.correction.findings !== seal(base.qa))
				) {
					x.status = "review";
					delete x.reason;
					await save(tx, r, attempt, "owner correction required", { context });
					return;
				}
				if (
					!g ||
					x.corrections > g.corrections ||
					!children ||
					!authorized(r, x, time.now)
				)
					block(x, "authority");
				else if (p.status !== "ready" || !exact(r, x, p))
					block(x, p.status === "blocked" ? p.error : "stale");
				else if (
					used(x) >= g.attempts ||
					budget.frozen ||
					budget.held + budget.spent + 10 > g.cap
				)
					block(x, "limit");
				else if (r.state.studio && !(await roomForOutcome(tx)))
					block(x, "backup capacity");
				else if (
					pilot &&
					(!supportsReview(x.route, p.prepared.images.length + 1) ||
						p.prepared.images.reduce((n, b) => n + b.length, pilot.length) >
							4194304)
				)
					block(x, "pilot capacity");
				else {
					const correction = base
						? {
								owner: x.correction?.key,
								base: base.candidate,
								qa: base.qa,
								preserve: p.input.preserve,
							}
						: null;
					if (base) await verifyBytes(tx, r, base);
					const intent = seal([
						g.plan,
						x.context,
						correction,
						r.state.style ?? null,
					]);
					const parts = p.prepared.request.references.map((ref, index) => ({
						role: String(ref.role),
						digest: ref.digest,
						bytes: p.prepared.images[index],
					}));
					if (pilot && r.state.style)
						parts.unshift({
							role: "pilot-style",
							digest: r.state.style.digest,
							bytes: pilot,
						});
					const delivery = parts.map(({ role, digest }) => ({ role, digest }));
					const payload = seal([p.prepared.digest, intent, delivery]);
					const a: Attempt = {
						id: attempt,
						grantKey: r.state.grantKey,
						payload,
						intent,
						held: 10,
						status: "admitted",
					};
					x.attempts.push(a);
					x.status = "admitted";
					await save(tx, r, attempt, "admitted", {
						context,
						attempt: a,
						request: p.prepared.request,
						delivery,
						style: r.state.style,
						correction,
						fence,
					});
					return { payload, n: used(x), prepared: p.prepared, parts };
				}
				if (r.state.studio) await propagate(tx, r);
				await save(tx, r, attempt, "denied", { context, reason: x.reason });
			});
			if (!admission) return;
			await lab.checkpoint?.("admission", context);
			// Nothing persisted is a reusable send token. Only this continuation
			// may cross the synthetic transport boundary, once.
			const current = await transaction(false, async (tx) => {
				const r = await load(tx, run),
					x = r.state.steps.find((step) => step.context === context),
					time = await clock(tx);
				return (
					x &&
					!total(r.state).frozen &&
					time.epoch === epoch &&
					x.epoch === fence &&
					x.until > time.now &&
					x.status === "admitted" &&
					last(x)?.id === attempt &&
					!last(x)?.invalidated &&
					!last(x)?.interrupted &&
					authorized(r, x, time.now)
				);
			});
			const { prepared, payload, n, parts } = admission;
			if (!current) {
				// Only the live continuation that still owns the unsent request can
				// release it. Recovery after process death has no such proof.
				await transaction(true, async (tx) => {
					const r = await load(tx, run),
						x = r.state.steps.find((step) => step.context === context),
						a = x && last(x);
					if (
						!x ||
						!a ||
						a.id !== attempt ||
						x.epoch !== fence ||
						!(a.status === "admitted" || a.status === "unknown")
					) {
						// Never mutate the replacement. Preserve the proof against the original attempt.
						await save(tx, r, attempt, "late", { context, unsent: true });
						return;
					}
					a.status = "unsent";
					a.held = 0;
					a.actual = 0;
					delete x.reason;
					if (a.invalidated) block(x, "prerequisite changed");
					else await refresh(tx, r, x);
					await save(tx, r, attempt, "not sent", { context, attempt: a });
				});
				return;
			}
			requireThat(
				seal(prepared.images.map(sha)) ===
					seal(prepared.request.references.map((i) => i.digest)),
			);
			requireThat(parts.every((part) => sha(part.bytes) === part.digest));
			lab.inspectSubmission?.(
				context,
				parts.map((part) => ({ ...part, bytes: Buffer.from(part.bytes) })),
			);
			await lab.checkpoint?.("submit", context);
			const fault = lab.fault?.(context, n);
			const accepted = fault !== "technical" && fault !== "refusal";
			if (accepted) await lab.checkpoint?.("accepted", context);
			const bytes =
				accepted && fault !== "lost"
					? sample(
							prepared.request.context.output.width,
							payload,
							lab.largeImage,
						)
					: null;
			// Persist the known outcome before doing fresh I/O. Only the
			// separately fenced review may promote it after exact re-resolution.
			const reviewable = await transaction(true, async (tx) => {
				const r = await load(tx, run),
					x = r.state.steps.find((step) => step.context === context),
					a = x && last(x);
				const time = await clock(tx);
				if (
					!x ||
					!a ||
					a.id !== attempt ||
					a.status !== "admitted" ||
					x.status !== "admitted" ||
					x.epoch !== fence ||
					time.now >= x.until
				) {
					const original = attempts(r.state).find(
						(item) => item.id === attempt,
					);
					if (original && fault === "overrun") original.pendingOverrun = 12;
					await save(tx, r, attempt, "late", {
						context,
						fault,
						...(fault === "lost"
							? {}
							: {
									receipt: uuid(),
									actual: accepted ? (fault === "overrun" ? 12 : 7) : 0,
								}),
						digest: bytes ? sha(bytes) : null,
						bytes: bytes?.toString("base64"),
					});
					return;
				}
				if (fault === "lost") {
					x.status = "unknown";
					x.reason =
						"Verify provider receipt and cost manually. Reservation held.";
					a.status = "unknown";
				} else {
					a.receipt = uuid();
					a.actual = accepted ? (fault === "overrun" ? 12 : 7) : 0;
					a.held = 0;
					if (bytes) {
						a.candidate = { id: uuid(), revision: uuid(), digest: sha(bytes) };
					}
					if (
						bytes &&
						(a.invalidated || a.interrupted || !authorized(r, x, time.now))
					) {
						a.status = "quarantined";
						block(x, "stale result");
					} else if (fault === "technical") {
						a.status = "rejected";
						if (a.interrupted || !authorized(r, x, time.now))
							block(x, "authority");
						else if (used(x) < (r.state.grant?.attempts ?? 0))
							await dispatch(tx, r, x, 2);
						else block(x, "exhausted");
					} else if (fault === "refusal") {
						a.status = "refused";
						block(x, "refusal");
					} else {
						a.status = "stored";
						x.status = "stored";
						await queueReview(tx, r, x, a);
					}
				}
				if (r.state.studio) await propagate(tx, r);
				await save(tx, r, attempt, "outcome", {
					context,
					attempt: bytes ? { ...a, bytes: bytes.toString("base64") } : a,
					status: x.status,
				});
				if (bytes) await verifyBytes(tx, r, a);
				return x.status === "stored";
			});
			await lab.checkpoint?.("commit", context);
			if (reviewable && fault !== "storage") await finish(run, context);
		} finally {
			clearInterval(pulse);
			await pending;
		}
	}
	async function recover(run: string, delivery?: Ticket) {
		const pending = await transaction(true, async (tx) => {
			const r = await load(tx, run);
			if (
				delivery &&
				!r.state.steps.some(
					(x) =>
						x.context === delivery.step &&
						(x.claim === delivery.correlation ||
							x.delivery === delivery.correlation),
				)
			)
				return [];
			const { now } = await clock(tx);
			const pending: string[] = [];
			for (const x of r.state.steps) {
				if (x.status === "stored") pending.push(x.context);
				if (x.until > now) {
					// An early or pre-renewal wake must never be the last one.
					if (
						delivery?.step === x.context &&
						((x.status === "ready" && delivery.correlation === x.delivery) ||
							(["claimed", "admitted"].includes(x.status) &&
								delivery.correlation === x.claim))
					) {
						await send(tx, delivery, new Date(x.until + 1000));
					}
					continue;
				}
				if (x.status === "admitted") {
					const a = last(x);
					requireThat(a);
					a.status = "unknown";
					x.status = "unknown";
					x.reason =
						"Verify provider receipt and cost manually. Reservation held.";
					await save(tx, r, a.id, "manual reconciliation", {
						context: x.context,
						held: a.held,
					});
				} else if (
					(x.status === "claimed" || x.status === "ready") &&
					r.state.control === "active"
				) {
					x.epoch++;
					if (r.state.studio) await refresh(tx, r, x);
					else await dispatch(tx, r, x);
					await save(tx, r, uuid(), "reclaimed", {
						context: x.context,
						epoch: x.epoch,
					});
				}
			}
			if (await propagate(tx, r))
				await save(tx, r, uuid(), "restored dispatch", {});
			return pending;
		});
		for (const context of pending) await finish(run, context);
	}
	async function handle(job: Ticket) {
		if (!ticket.safeParse(job).success || job.project !== project) return;
		if (job.generation === 0) {
			await recover(job.run, job);
			return;
		}
		if (job.step !== job.run) await finish(job.run, job.step, job);
		await deliver(job);
	}
	async function next() {
		const [job] = await boss.fetch<Ticket>(queue);
		if (!job) return false;
		// fetch() lacks the automatic heartbeat of work().
		const pulse = setInterval(() => {
			void boss
				.touch(queue, job.id)
				.catch(() => console.error("Artwork queue heartbeat failed"));
		}, 10000);
		try {
			await handle(job.data);
			await boss.complete(queue, job.id);
		} catch (e) {
			await boss.fail(queue, job.id, { reason: "workflow failed" });
			throw e;
		} finally {
			clearInterval(pulse);
		}
		return true;
	}
	return {
		start,
		startStudio,
		production,
		inspect,
		candidateBytes,
		referenceBytes,
		profileBytes,
		control,
		next,
		recover,
		work: () => boss.work<Ticket>(queue, async ([job]) => handle(job.data)),
		close: () => boss.stop(),
	};
}
