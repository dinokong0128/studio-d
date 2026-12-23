import { randomUUID as uuid } from "node:crypto";
import { supportsReview } from "./offline-provider.ts";
import { z } from "zod";
import { sha, seal } from "./blobs.ts";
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
	plan: z.string().length(64),
	contexts: ids.min(1),
	currency: z.literal("SIM"),
	cap: z.int().positive().max(10000),
	attempts: z.int().min(1).max(5),
	corrections: z.int().min(0).max(2),
	expires: z.int().positive(),
});
const choice = z.union([
	z.strictObject({ context: id, exclude: z.literal(true) }),
	z.strictObject({
		context: id,
		candidate: id,
		digest: z.string().length(64),
		waiver: z.string().length(64).optional(),
	}),
]);
const command = z.discriminatedUnion("kind", [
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
	id: string;
	payload: string;
	intent: string;
	held: number;
	actual?: number;
	receipt?: string;
	status:
		| "admitted"
		| "unknown"
		| "refused"
		| "rejected"
		| "quarantined"
		| "stored"
		| "verified";
	candidate?: Candidate;
	bytes?: string;
	qa?: ReturnType<typeof review>;
};
type Step = Intent & {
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
	selected?: z.infer<typeof choice>;
};
type State = {
	control: "active" | "paused" | "cancelled" | "completed";
	steps: Step[];
	plan?: string;
	source?: { revision: string; event: string; hash: string; spans: string[] };
	package?: unknown;
	grant?: z.infer<typeof grant>;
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
	fault?: (id: string, n: number) => Fault | undefined;
	checkpoint?: (
		phase:
			| "claim"
			| "prepared"
			| "admission"
			| "submit"
			| "accepted"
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
function total(state: State) {
	const all = state.steps.flatMap((x) => x.attempts);
	return {
		held: all.reduce((n, x) => n + x.held, 0),
		spent: all.reduce((n, x) => n + (x.actual ?? 0), 0),
		frozen: all.some((x) => (x.actual ?? 0) > 10),
	};
}
const last = (step: Step) => step.attempts.at(-1);
function find(r: Art, context: string) {
	const step = r.state.steps.find((x) => x.context === context);
	requireThat(step);
	return step;
}
function block(step: Step, reason: string) {
	step.status = "blocked";
	step.reason = reason;
}
function verifyBytes(a: Attempt) {
	requireThat(a.bytes && a.candidate, "Missing bytes");
	const bytes = Buffer.from(a.bytes, "base64");
	requireThat(sha(bytes) === a.candidate.digest, "Corrupt candidate");
	return bytes;
}
function authorized(r: Art, x: Step, now: number) {
	const g = r.state.grant;
	return (
		r.state.control === "active" &&
		g &&
		g.plan === r.state.plan &&
		g.contexts.includes(x.context) &&
		g.expires > now &&
		x.requires.every((k) => find(r, k).status === "selected")
	);
}
function exact(r: Art, x: Step, p: Awaited<ReturnType<typeof preview>>) {
	return (
		p.status === "ready" &&
		p.source.revision === r.revision_id &&
		p.source.event === r.event_id &&
		p.assignment.manifest === x.manifest &&
		p.shot === x.shot
	);
}

export async function artwork(session: Session, lab: Laboratory = {}) {
	const store = await artworkStore<State>(session);
	const { transaction, load, save, send, boss, queue } = store;
	const { project } = session.scope;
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
	async function inspect(run: string) {
		return transaction(false, async (tx) => {
			const r = await load(tx, run);
			return {
				...r,
				budget: total(r.state),
				history: Array.from(
					await tx`select * from artwork_history where run=${run} order by version`,
				),
			};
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
			delay + 61,
		);
	}
	async function propagate(tx: Tx, r: Art) {
		const g = r.state.grant;
		if (!g || r.state.control !== "active") return;
		for (const x of r.state.steps) {
			if (x.status !== "waiting" || !g.contexts.includes(x.context)) continue;
			if (x.requires.some((k) => find(r, k).status === "excluded"))
				block(x, "excluded prerequisite");
			else if (x.requires.every((k) => find(r, k).status === "selected"))
				await dispatch(
					tx,
					r,
					x,
					Math.max(0, Math.ceil((x.after - (await clock(tx)).now) / 1000)),
				);
		}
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
				await tx`select encode(content_hash,'hex') hash from effective_revision where revision_id=${r.revision_id} and event_id=${r.event_id} and decision='approve'`;
			requireThat(source, "Stale manuscript");
			const spans =
				await tx`select id from source_span where revision_id=${r.revision_id} order by paragraph,start_point,id limit 32`;
			r.state.source = {
				revision: r.revision_id,
				event: r.event_id,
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
					p.source.revision === r.revision_id && p.source.event === r.event_id,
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
	async function control(
		key: string,
		run: string,
		version: number,
		raw: unknown,
	) {
		const input = command.parse(raw);
		const validation =
			input.kind === "select" || input.kind === "archive"
				? await transaction(false, async (tx) => {
						if (
							(await tx`select from artwork_receipt where command=${key}`)
								.length
						)
							return;
						const r = await load(tx, run);
						const contexts =
							input.kind === "select"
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
				(!validation || validation.epoch === (await clock(tx)).epoch) &&
					version === r.version &&
					s.control !== "completed" &&
					s.control !== "cancelled",
			);
			const { now } = await clock(tx);
			if (input.kind === "pause" || input.kind === "cancel") {
				s.control = input.kind === "pause" ? "paused" : "cancelled";
				for (const x of s.steps) {
					if (x.status === "admitted") {
						const a = last(x);
						requireThat(a);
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
					requireThat(!s.grant);
					s.steps = scopeSteps(input.steps);
					delete s.plan;
					await send(tx, {
						project,
						run,
						step: run,
						generation: 1,
						version: 1,
						correlation: key,
					});
				} else if (input.kind === "grant") {
					const g = input.grant;
					requireThat(
						!s.grant &&
							s.plan === g.plan &&
							g.expires > now &&
							new Set(g.contexts).size === g.contexts.length,
					);
					for (const c of g.contexts) {
						const x = find(r, c);
						requireThat(
							x.proposal && x.requires.every((k) => g.contexts.includes(k)),
							"Incomplete scope",
						);
						x.status = "waiting";
					}
					s.grant = g;
				} else if (input.kind === "select") {
					requireThat(s.grant);
					for (const c of input.choices) {
						const x = find(r, c.context);
						requireThat(
							!x.selected &&
								!["admitted", "unknown", "stored"].includes(x.status),
						);
						if ("exclude" in c) x.status = "excluded";
						else {
							const a = x.attempts.find((a) => a.candidate?.id === c.candidate);
							requireThat(
								// A later correction can exhaust its budget or retries. Its
								// failure does not revoke earlier, independently reviewed bytes.
								(x.status === "review" ||
									(x.status === "blocked" &&
										x.corrections > 0 &&
										(x.reason === "limit" || x.reason === "exhausted"))) &&
									a?.status === "verified" &&
									a.qa &&
									a.candidate?.digest === c.digest,
							);
							verifyBytes(a);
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
					const ordered = s.steps.map((x) => {
						if (x.status === "excluded") return x.selected;
						const a = x.attempts.find(
							(a) =>
								x.selected &&
								"candidate" in x.selected &&
								a.candidate?.id === x.selected.candidate,
						);
						requireThat(a);
						verifyBytes(a);
						if (lab.fault?.(x.context, 0) === "archive")
							throw Error("Archive unavailable");
						return { choice: x.selected, bytes: a.bytes };
					});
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
			verifyBytes(a);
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
	async function finish(run: string, context: string, delivery?: Ticket) {
		const snapshot = await transaction(false, async (tx) => {
			const r = await load(tx, run),
				x = find(r, context),
				a = last(x);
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
							verifyBytes(a),
							lab.fault?.(context, x.attempts.length) === "defect",
						)
					: null;
			return { qa, epoch, attempt: a.id };
		});
		if (!snapshot) return;
		await transaction(true, async (tx) => {
			const r = await load(tx, run),
				x = find(r, context),
				a = last(x);
			if (!a || x.status !== "stored" || a.id !== snapshot.attempt) return;
			const { epoch, now } = await clock(tx);
			requireThat(epoch === snapshot.epoch, "Refresh review");
			if (!snapshot.qa || !authorized(r, x, now)) {
				a.status = "quarantined";
				block(x, "stale result");
			} else {
				a.status = "verified";
				a.qa = snapshot.qa;
				x.status = "review";
				const g = r.state.grant;
				if (
					a.qa.findings.length &&
					g &&
					x.corrections < g.corrections &&
					x.attempts.length < g.attempts
				) {
					x.corrections++;
					await dispatch(tx, r, x);
				}
			}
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
				x = find(r, context);
			const { now } = await clock(tx);
			if (
				x.generation !== generation ||
				x.delivery !== correlation ||
				r.state.control !== "active" ||
				x.status !== "ready" ||
				x.after > now
			)
				return;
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
			await send(tx, { ...job, generation: 0, correlation: attempt }, 31);
			return { attempt, fence: x.epoch };
		});
		if (!claim) return;
		const { attempt, fence } = claim;
		await lab.checkpoint?.("claim", context);
		const { p, epoch, children } = await material(run, context, attempt);
		await lab.checkpoint?.("prepared", context);
		const admission = await transaction(true, async (tx) => {
			const r = await load(tx, run),
				x = find(r, context),
				g = r.state.grant;
			const time = await clock(tx);
			if (
				x.epoch !== fence ||
				x.status !== "claimed" ||
				x.generation !== generation ||
				x.until <= time.now
			)
				return;
			if (time.epoch !== epoch) {
				await dispatch(tx, r, x);
				await save(tx, r, attempt, "refresh", { context });
				return;
			}
			const budget = total(r.state);
			if (!g || !children || !authorized(r, x, time.now)) block(x, "authority");
			else if (p.status !== "ready" || !exact(r, x, p))
				block(x, p.status === "blocked" ? p.error : "stale");
			else if (
				x.attempts.length >= g.attempts ||
				budget.frozen ||
				budget.held + budget.spent + 10 > g.cap
			)
				block(x, "limit");
			else {
				const base = x.attempts
					.slice()
					.reverse()
					.find((a) => a.qa);
				const correction = base
					? { base: base.candidate, qa: base.qa, preserve: p.input.preserve }
					: null;
				if (base) verifyBytes(base);
				const intent = seal([g.plan, x.context, correction]);
				const payload = seal([p.prepared.digest, intent]);
				const a: Attempt = {
					id: attempt,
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
					correction,
					fence,
				});
				return { payload, n: x.attempts.length, prepared: p.prepared };
			}
			await save(tx, r, attempt, "denied", { context, reason: x.reason });
		});
		if (!admission) return;
		await lab.checkpoint?.("admission", context);
		// Nothing persisted is a reusable send token. Only this continuation
		// may cross the synthetic transport boundary, once.
		const current = await transaction(false, async (tx) => {
			const r = await load(tx, run),
				x = find(r, context),
				time = await clock(tx);
			return (
				time.epoch === epoch &&
				x.epoch === fence &&
				x.until > time.now &&
				x.status === "admitted" &&
				last(x)?.id === attempt &&
				authorized(r, x, time.now)
			);
		});
		const { prepared, payload, n } = admission;
		if (!current) return;
		requireThat(
			seal(prepared.images.map(sha)) ===
				seal(prepared.request.references.map((i) => i.digest)),
		);
		await lab.checkpoint?.("submit", context);
		const fault = lab.fault?.(context, n);
		const accepted = fault !== "technical" && fault !== "refusal";
		if (accepted) await lab.checkpoint?.("accepted", context);
		const bytes =
			accepted && fault !== "lost"
				? sample(prepared.request.context.output.width, payload)
				: null;
		const outcome = await material(run, context, attempt);
		await transaction(true, async (tx) => {
			const r = await load(tx, run),
				x = find(r, context),
				a = last(x);
			const time = await clock(tx);
			if (
				!a ||
				a.id !== attempt ||
				a.status !== "admitted" ||
				x.status !== "admitted" ||
				x.epoch !== fence ||
				time.now >= x.until
			) {
				await save(tx, r, attempt, "late", {
					context,
					fault,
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
					a.bytes = bytes.toString("base64");
					a.candidate = { id: uuid(), revision: uuid(), digest: sha(bytes) };
					verifyBytes(a);
				}
				if (
					time.epoch !== outcome.epoch ||
					!exact(r, x, outcome.p) ||
					!outcome.children ||
					!authorized(r, x, time.now)
				) {
					a.status = "quarantined";
					block(x, "stale result");
				} else if (fault === "technical") {
					a.status = "rejected";
					if (x.attempts.length < (r.state.grant?.attempts ?? 0))
						await dispatch(tx, r, x, 2);
					else block(x, "exhausted");
				} else if (fault === "refusal") {
					a.status = "refused";
					block(x, "refusal");
				} else {
					a.status = "stored";
					x.status = "stored";
					await send(tx, {
						project,
						run,
						step: context,
						version: 1,
						generation,
						correlation: attempt,
					});
				}
			}
			await save(tx, r, attempt, "outcome", {
				context,
				attempt: a,
				status: x.status,
			});
		});
		await lab.checkpoint?.("commit", context);
		if (fault !== "storage") await finish(run, context);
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
				if (x.until > now) continue;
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
					await dispatch(tx, r, x);
					await save(tx, r, uuid(), "reclaimed", {
						context: x.context,
						epoch: x.epoch,
					});
				}
			}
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
		try {
			await handle(job.data);
			await boss.complete(queue, job.id);
		} catch (e) {
			await boss.fail(queue, job.id, { reason: "workflow failed" });
			throw e;
		}
		return true;
	}
	return {
		start,
		inspect,
		control,
		next,
		recover,
		work: () => boss.work<Ticket>(queue, async ([job]) => handle(job.data)),
		close: () => boss.stop(),
	};
}
