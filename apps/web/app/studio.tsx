"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AuthorSheet } from "@studio/contracts";
import type { Query, studio } from "../../api/studio.ts";
import type { Workflow } from "../../api/planning.ts";
import "./studio.css";

class AccessEnded extends Error {}

type Snapshot = NonNullable<Awaited<ReturnType<typeof studio>>> & {
	workflow: Workflow | null;
};
type Profile = Snapshot["profiles"][number];
type Action = Query["action"];
type Chapter = NonNullable<AuthorSheet["draft"]>;
const paragraphKey = (manuscript: string, paragraph: number) =>
	[manuscript, paragraph].join("/");
const uid = () => crypto.randomUUID();
const short = (id?: string | null) => id?.slice(0, 8) ?? "missing";
function matchesShot(
	action: Extract<Action, { kind: "shot" }>,
	saved: Snapshot["shots"][number],
	profiles: Snapshot["profiles"],
) {
	const entities = [action.style, action.output, ...action.references];
	return (
		saved.intent === action.intent.trim() &&
		saved.paragraph === action.paragraph &&
		saved.moment === action.moment &&
		saved.needs.length === entities.length &&
		saved.needs.every((need, index) => {
			const kind = index === 0 ? "style" : index === 1 ? "output" : "reference";
			if (need.entity !== entities[index] || need.kind !== kind) return false;
			// Blocked shots have requirements but no pinned manifest. Check
			// that the selected profiles still match before returning to review.
			const revision = saved.context
				? saved.inputs.find((i) => i.entity === need.entity && i.kind === kind)
						?.revision
				: profiles.find(
						(p) => !p.retired && p.entity === need.entity && p.type === kind,
					)?.revision;
			return revision !== undefined && revision === action.pins[index];
		})
	);
}
function describe(value: unknown) {
	const v = value as Profile["value"];
	if (!v) return "Waiting for image";
	return String(
		v.direction ??
			(v.width
				? `${v.width} × ${v.height} PNG`
				: v.digest
					? short(String(v.digest))
					: JSON.stringify(v)),
	);
}
function Evidence({
	project,
	context,
	digest,
	revision,
	candidate,
	run,
	name,
}: {
	project: string;
	context: string;
	digest: string;
	revision?: string;
	candidate?: string;
	run?: string;
	name: string;
}) {
	const [url, set] = useState("");
	useEffect(() => {
		let current = true,
			object = "";
		set("");
		const target = candidate
			? { kind: "candidate", candidate, run }
			: { kind: run ? "reference" : "profile", revision };
		fetch("/planner", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				action: "image",
				payload: { project, context, digest, target },
			}),
		})
			.then(async (r) => {
				if (!r.ok || r.headers.get("content-type") !== "image/png")
					throw Error();
				const blob = await r.blob();
				if (current) {
					object = URL.createObjectURL(blob);
					set(object);
				}
			})
			.catch(() => {
				if (current) set("failed");
			});
		return () => {
			current = false;
			if (object) URL.revokeObjectURL(object);
		};
	}, [project, context, digest, revision, candidate, run]);
	return url === "failed" ? (
		<strong role="alert">
			Image unavailable. Refresh and check the revision or restore its bytes.
		</strong>
	) : url ? (
		<details className="proof">
			<summary>
				{/* biome-ignore lint/performance/noImgElement: Private object URLs must stay in this tab. */}
				<img src={url} alt={name} onError={() => set("failed")} />
				Enlarge {name}
			</summary>
			{/* biome-ignore lint/performance/noImgElement: Inspect original bytes without proxy transformation. */}
			<img src={url} alt={`${name} enlarged`} />
			<small>SHA-256 {digest}</small>
		</details>
	) : (
		<small>Checking image…</small>
	);
}
function Replacement({
	retired,
	shot,
	profiles,
	save,
}: {
	retired: Profile;
	shot: Snapshot["shots"][number];
	profiles: Profile[];
	save: (action: Action, message: string) => Promise<void>;
}) {
	const choices = profiles.filter(
		(p) =>
			p.type === "reference" &&
			p.approval &&
			!shot.needs.some((n) => n.entity === p.entity),
	);
	const [approval, choose] = useState("");
	const next = choices.find((p) => p.approval === approval);
	return (
		<div>
			<strong>Retired identity · {retired.name}</strong>
			{choices.length ? (
				<>
					<label>
						Replace {retired.name} in this shot
						<select value={approval} onChange={(e) => choose(e.target.value)}>
							<option value="">Choose an approved identity</option>
							{choices.map((p) => (
								<option key={p.entity} value={p.approval ?? ""}>
									{p.name} · v{p.number}
								</option>
							))}
						</select>
					</label>
					<button
						type="button"
						disabled={!next}
						onClick={() =>
							next &&
							save(
								{
									kind: "replaceReference",
									shot: shot.id,
									decision: shot.decision,
									retired: retired.entity,
									replacement: next.entity,
									approval,
								},
								"Requirements updated. Review and pin current evidence.",
							)
						}
					>
						Approve replacement
					</button>
				</>
			) : (
				<p>
					Add a new reference with an image in the project library, then return
					here.
				</p>
			)}
		</div>
	);
}

export function Studio({
	project,
	d,
	refresh,
}: {
	project: string;
	d: Chapter;
	refresh: (command?: string) => void;
}) {
	const [data, set] = useState<Snapshot>();
	const [error, fail] = useState(""),
		[busy, wait] = useState(false);
	const [panel, focus] = useState<
		{ type: Profile["type"]; entity?: string } | ReturnType<typeof uid>
	>();
	const [selected, pick] = useState<string[]>();
	const [deps, link] = useState<Record<string, string[]>>({});
	const [notice, tell] = useState("");
	const current = useRef(0);
	const heading = useRef<HTMLHeadingElement>(null);
	const trigger = useRef<HTMLElement | null>(null);
	const request = useCallback(
		async (action: Action, command?: string) => {
			const r = await fetch("/planner", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					action: "studio",
					payload: {
						project,
						unit: d.unit,
						revision: d.manuscript,
						event: d.text_event,
						action,
						command,
					},
				}),
			});
			if (!r.ok) {
				if (r.status === 403) {
					set(undefined);
					focus(undefined);
					throw new AccessEnded(
						"Access ended. Reopen your authorized workspace.",
					);
				}
				throw Error(
					r.status === 409
						? "The chapter, plan or evidence changed, or this request conflicts. Refresh and compare before retrying. Check for duplicate names or circular links."
						: r.status === 400
							? "Check the fields, reference count and file size."
							: "Could not confirm the request. Refresh before retrying.",
				);
			}
			return r.json();
		},
		[project, d.unit, d.manuscript, d.text_event],
	);
	const load = useCallback(async () => {
		const seq = ++current.current;
		try {
			const next: Snapshot = await request({ kind: "read" });
			if (seq === current.current) {
				set(next);
				fail("");
			}
		} catch (e) {
			if (seq === current.current) fail((e as Error).message);
		}
	}, [request]);
	useEffect(() => {
		void load();
		return () => {
			current.current++;
		};
	}, [load]);
	const w = data?.workflow;
	const polling =
		w?.control === "active" &&
		(!w.plan ||
			w.steps.some((x) =>
				["ready", "admitted", "claimed", "stored"].includes(x.status),
			));
	useEffect(() => {
		if (!data || !polling || busy || panel || error) return;
		const timer = setTimeout(load, 1800);
		return () => clearTimeout(timer);
	}, [load, polling, busy, panel, error, data]);
	function open(p: typeof panel) {
		if (p) trigger.current = document.activeElement as HTMLElement;
		focus(p);
		fail("");
		tell("");
		requestAnimationFrame(() => {
			if (!p && trigger.current?.isConnected) trigger.current.focus();
			else heading.current?.focus();
		});
	}
	async function save(action: Action, message: string) {
		if (busy) return;
		const command = uid();
		current.current++;
		wait(true);
		fail("");
		tell("");
		try {
			await request(action, command);
			if (panel) open(undefined);
			if (action.kind === "scope" || action.kind === "start") {
				pick(undefined);
				link({});
			}
			tell(message);
			refresh();
			await load();
		} catch (e) {
			refresh(command);
			if (action.kind !== "shot" || e instanceof AccessEnded) {
				fail((e as Error).message);
				return;
			}
			try {
				const latest: Snapshot = await request({ kind: "read" });
				const saved = latest.shots.find((shot) => shot.id === action.shot);
				if (saved) {
					// Keep the form and its original profile revisions together on conflict.
					if (!matchesShot(action, saved, latest.profiles)) {
						fail(
							"The earlier shot was saved. Your later changes were not applied. Copy any edits before returning to the plan.",
						);
						return;
					}
					set(latest);
					open(undefined);
					tell("Shot already saved. Review its requirements in the plan.");
					return;
				}
				fail((e as Error).message);
			} catch (readError) {
				if (readError instanceof AccessEnded) {
					fail(readError.message);
					return;
				}
				fail(
					"Could not verify this save. Retry this form when connected or refresh the plan before adding another shot.",
				);
			}
		} finally {
			wait(false);
		}
	}
	const refreshButton = (
		<button type="button" disabled={busy} onClick={() => void load()}>
			Refresh studio
		</button>
	);
	if (!data)
		return (
			<section>
				{error ? (
					<p role="alert">{error}</p>
				) : (
					<p role="status">Loading approved evidence…</p>
				)}
				{refreshButton}
			</section>
		);
	const { shots } = data;
	const profiles = data.profiles.filter((p) => !p.retired);
	const entry = (entity: string) =>
		data.profiles.find((p) => p.entity === entity);
	const who = (id: string) =>
		shots.find((x) => x.context === id)?.intent ??
		w?.steps.find((x) => x.context === id)?.proposal?.intent ??
		`Previous evidence ${short(id)}`;
	const editing =
		typeof panel === "object" ? entry(panel.entity ?? "") : undefined;
	const affected = data.impacts.filter((i) => i.entity === editing?.entity);
	const ready = shots.filter((x) => x.ready);
	const ids = ready.flatMap((x) => (x.context ? [x.context] : []));
	const scope =
		w?.grant?.contexts ??
		(
			selected ??
			w?.approval?.contexts ??
			w?.steps.map((x) => x.context) ??
			ids
		).filter((id) => ids.includes(id));
	const replacement = (context: string) => {
		const prior = w?.steps.find((y) => y.context === context);
		return shots.find((y) => y.id === prior?.shot)?.context ?? context;
	};
	const steps = ready.flatMap((x) => {
		const context = x.context;
		if (!context) return [];
		const prior = w?.steps.find(
			(y) => y.context === context || y.shot === x.id,
		);
		return [
			{
				context,
				route: x.compact ? ("compact" as const) : ("wide" as const),
				requires: (deps[x.id] ?? prior?.requires ?? []).map(replacement),
				omit: [],
			},
		];
	});
	const replacements =
		w?.steps.flatMap((step) => {
			const next = replacement(step.context);
			return step.status === "blocked" && !step.attempts && ids.includes(next)
				? [{ context: step.context, next }]
				: [];
		}) ?? [];
	const chosenSteps = steps.filter((x) => scope.includes(x.context));
	const match =
		w &&
		chosenSteps.every((x) =>
			w.steps.some(
				(y) =>
					x.context === y.context &&
					x.route === y.route &&
					JSON.stringify(y.requires) === JSON.stringify(x.requires),
			),
		);
	const complete =
		scope.length > 0 &&
		scope.length <= 32 &&
		scope.every((id) =>
			steps
				.find((x) => x.context === id)
				?.requires.every((dep) => scope.includes(dep)),
		);
	const exact =
		w?.approval &&
		w.approval.plan === w.plan &&
		JSON.stringify(scope) === JSON.stringify(w.approval.contexts);
	const change = !!w?.grant;
	const common = { key: uid(), run: w?.id ?? "", version: w?.version ?? 0 };
	const approved = { ...common, plan: w?.plan ?? "", contexts: scope };
	const omitted = shots.filter(
		(x) =>
			!scope.some(
				(id) =>
					id === x.context ||
					w?.steps.some((step) => step.context === id && step.shot === x.id),
			),
	);
	const unresolved = scope.some((id) => !ids.includes(id));
	const approvedScopeChanged = w?.approval?.contexts.some(
		(id) => !ids.includes(id),
	);
	const types = ["style", "output", "reference"] as const;
	return (
		<section className="studio">
			<div className="studioHead">
				<div>
					<small>
						SYNTHETIC · APPROVED MANUSCRIPT · DAY {data.day} ·{" "}
						{short(d.manuscript)}
					</small>
					<h2 ref={heading} tabIndex={-1}>
						{d.title}
					</h2>
				</div>
				{!panel && refreshButton}
			</div>
			<details>
				<summary>
					Read manuscript · {d.text.split(/\r\n?|\n/).length} paragraphs
				</summary>
				<p className="newer">{d.text}</p>
				<small>
					{d.manuscript} · approval {d.text_event}
				</small>
			</details>
			{busy && <p role="status">Saving and checking evidence…</p>}
			{notice && <p role="status">{notice}</p>}
			{error && (
				<p role="alert">
					{error} {panel && "Your form is still here."}
				</p>
			)}
			<fieldset disabled={busy}>
				{panel && (
					<button
						type="button"
						onClick={() => {
							open(undefined);
							if (typeof panel === "string") void load();
						}}
					>
						← Return to plan
					</button>
				)}
				{typeof panel === "object" ? (
					<form
						key={panel.entity ?? panel.type}
						onSubmit={async (e) => {
							e.preventDefault();
							const f = new FormData(e.currentTarget);
							const name = String(f.get("name")).trim(),
								file = f.get("png") as File | null;
							let png: string | undefined;
							if (file?.size) {
								if (file.size > 90000) {
									fail("Choose a synthetic PNG under 90 KB.");
									return;
								}
								try {
									const decoded = await createImageBitmap(file);
									decoded.close();
									const bytes = new Uint8Array(await file.arrayBuffer());
									let raw = "";
									for (const byte of bytes) raw += String.fromCharCode(byte);
									png = btoa(raw);
								} catch {
									fail("Choose a readable PNG.");
									return;
								}
							}
							await save(
								{
									kind: "profile",
									name,
									entity: editing?.entity ?? uid(),
									parent: editing?.revision ?? null,
									value:
										panel.type === "style"
											? { type: "style", direction: String(f.get("direction")) }
											: panel.type === "output"
												? {
														type: "output",
														size: Number(f.get("size")) as 512 | 1024,
													}
												: { type: "reference", png },
								},
								`${name} saved. Review affected shots before approval.`,
							);
						}}
					>
						<h3>
							{editing ? "Revise" : "New"} {panel.type}
						</h3>
						{editing && (
							<>
								<p>
									Current · {describe(editing.value)} ·{" "}
									{short(editing.revision)}
								</p>
								<strong>
									Used by {affected.length} active{" "}
									{affected.length === 1 ? "shot" : "shots"}
								</strong>
								<ul>
									{affected.map((x) => (
										<li key={x.shot}>
											{x.title ?? "Untitled chapter"} · {x.intent} ·{" "}
											{short(x.shot)}
										</li>
									))}
								</ul>
								{editing.retirement && (
									<details>
										<summary>Retire missing identity</summary>
										<p>
											Remove {editing.name} from new shots and keep its history.
											The name stays reserved. Each affected shot will wait for
											you to choose a replacement.
										</p>
										<button
											type="button"
											onClick={() =>
												editing.retirement &&
												save(
													{
														kind: "retire",
														entity: editing.entity,
														expected: editing.retirement,
													},
													"Identity retired. Review each affected shot to choose a replacement.",
												)
											}
										>
											Confirm retirement of {editing.name}
										</button>
									</details>
								)}
								{editing.revision && (
									<p>
										This correction replaces current evidence. Previous pins
										stay in history. For a later story event, create a separate
										reference and use it only on later shots.
									</p>
								)}
							</>
						)}
						<label>
							Profile name
							<input
								name="name"
								required
								maxLength={100}
								defaultValue={editing?.name}
								readOnly={!!editing}
							/>
						</label>
						{panel.type === "style" ? (
							<label>
								Art direction
								<textarea
									name="direction"
									required
									maxLength={1200}
									placeholder="Ink lines, cool shadows, amber window light"
									defaultValue={editing?.value?.direction}
								/>
							</label>
						) : panel.type === "output" ? (
							<label>
								Square PNG · supported by both routes
								<select name="size" defaultValue={editing?.value?.width ?? 512}>
									<option>512</option>
									<option>1024</option>
								</select>
							</label>
						) : (
							<>
								{editing?.revision && (
									<Evidence
										project={project}
										name={editing.name}
										context={editing.entity}
										revision={editing.revision}
										digest={String(editing.value?.digest)}
									/>
								)}
								<label>
									Synthetic PNG · up to 90 KB
									<input
										name="png"
										type="file"
										accept="image/png"
										required={!!editing}
									/>
								</label>
								{!editing && (
									<p>
										Leave empty to record a missing identity. Its shots will
										wait for a reference.
									</p>
								)}
							</>
						)}
						<button className="primary" type="submit">
							{editing ? "Approve new revision" : "Save profile"}
						</button>
					</form>
				) : panel ? (
					<form
						onSubmit={(e) => {
							e.preventDefault();
							const f = new FormData(e.currentTarget),
								style = String(f.get("style")),
								output = String(f.get("output")),
								references = f.getAll("reference").map(String);
							void save(
								{
									kind: "shot",
									shot: panel,
									paragraph: Number(f.get("paragraph")),
									moment: data.moment,
									intent: String(f.get("intent")),
									style,
									output,
									references,
									pins: [style, output, ...references].map(
										(id) => entry(id)?.revision ?? null,
									),
								},
								"Shot requirements saved. No simulation started.",
							);
						}}
					>
						<h3>Define a shot</h3>
						<label>
							Source paragraph
							<select name="paragraph">
								{d.text.split(/\r\n?|\n/).map(
									(p, i) =>
										p.trim() && (
											<option key={paragraphKey(d.manuscript, i)} value={i}>
												{i + 1} · {p}
											</option>
										),
								)}
							</select>
						</label>
						<label>
							Shot intent
							<textarea
								name="intent"
								required
								maxLength={500}
								placeholder="What should the reader see?"
							/>
						</label>
						{types.slice(0, 2).map((type) => (
							<label key={type}>
								{type === "style" ? "Style" : "Output"}
								<select name={type} required>
									{profiles
										.filter((x) => x.type === type)
										.map((x) => (
											<option key={x.entity} value={x.entity}>
												{x.name} · v{x.number} · {describe(x.value)}
											</option>
										))}
								</select>
							</label>
						))}
						<h4>Required identities · up to seven</h4>
						<p>
							Choose every participant. Leave empty for an unoccupied setting.
						</p>
						{profiles
							.filter((x) => x.type === "reference")
							.map((x) => (
								<label key={x.entity} className="tick">
									<input type="checkbox" name="reference" value={x.entity} />
									{x.name} · {x.number ? `v${x.number}` : "missing"}
								</label>
							))}
						<button className="primary" type="submit">
							Approve shot requirements
						</button>
					</form>
				) : (
					<>
						<section className="library">
							<h3>Project library</h3>
							<div className="shelves">
								{types.map((type) => (
									<div key={type}>
										<strong>
											{type === "style"
												? "Styles"
												: type === "output"
													? "Outputs"
													: "Identities"}
										</strong>
										{profiles
											.filter((x) => x.type === type)
											.map((x) => (
												<button
													key={x.entity}
													type="button"
													onClick={() => open({ type, entity: x.entity })}
												>
													{x.name} · {x.number ? `v${x.number}` : "missing"}
												</button>
											))}
										<button type="button" onClick={() => open({ type })}>
											+ New {type}
										</button>
									</div>
								))}
							</div>
						</section>
						<div className="studioHead">
							<h3>
								Shot plan · {ready.length} of {shots.length} current
							</h3>
							<button
								type="button"
								disabled={
									!profiles.some((x) => x.type === "style") ||
									!profiles.some((x) => x.type === "output")
								}
								onClick={() => open(uid())}
							>
								Add shot
							</button>
						</div>
						{!shots.length && (
							<p>
								Create a style and output, then add a shot from an approved
								paragraph. Add an identity for each participant.
							</p>
						)}
						{shots.map((x) => {
							const id = x.context ?? "",
								step = w?.steps.find((y) => y.context === id),
								depends = steps.find((y) => y.context === id)?.requires ?? [];
							return (
								<section
									className={`frame ${x.ready ? "" : "needs"}`}
									key={x.id}
								>
									<small>
										¶ {x.paragraph + 1}　·　
										{x.ready ? (step?.status ?? "Ready") : "Review needed"}　·　
										{x.compact
											? "Compact · up to 4 references"
											: "Wide · up to 7 references"}{" "}
										+ review
									</small>
									<h3>{x.intent}</h3>
									<blockquote>{x.quote}</blockquote>
									{!x.ready && (
										<p className="reason">
											{x.changes.join(" · ") ||
												"New evidence available. Check it before pinning."}
										</p>
									)}
									{x.needs.map((n) => {
										const p = entry(n.entity),
											input = x.inputs.find(
												(i) => i.entity === n.entity && i.kind === n.kind,
											);
										return (
											<div
												key={n.kind + n.entity + n.predicate}
												className="pin"
											>
												<div>
													<strong>{p?.name ?? n.kind}</strong> ·{" "}
													{input ? describe(input.body.value) : "No pin"}{" "}
													{input && <small>· {short(input.revision)}</small>}
													{p &&
														!p.retired &&
														p.revision !== input?.revision && (
															<p>
																Current · {describe(p.value)} ·{" "}
																{short(p.revision)}
															</p>
														)}
													{input?.digest && x.ready && (
														<Evidence
															project={project}
															context={id}
															revision={input.revision}
															name={p?.name ?? "Reference"}
															digest={input.digest}
															run="pin"
														/>
													)}
													{!x.ready &&
														p?.type === "reference" &&
														p.revision && (
															<Evidence
																project={project}
																context={p.entity}
																revision={p.revision}
																name={p.name}
																digest={String(p.value?.digest)}
															/>
														)}
												</div>
												{p?.retired ? (
													<Replacement
														key={x.decision}
														retired={p}
														shot={x}
														profiles={profiles}
														save={save}
													/>
												) : (
													p && (
														<button
															type="button"
															onClick={() =>
																open({ type: p.type, entity: p.entity })
															}
														>
															{p.revision ? "Inspect" : "Repair"} {p.name}
														</button>
													)
												)}
											</div>
										);
									})}
									{x.expected && !x.ready && (!w?.grant || !step?.attempts) && (
										<button
											type="button"
											className="primary"
											onClick={() =>
												save(
													{
														kind: "pin",
														shot: x.id,
														previous: x.context,
														expected: x.expected ?? "",
													},
													"Current evidence pinned. Prepare a new plan.",
												)
											}
										>
											Pin reviewed evidence
										</button>
									)}
									{x.ready && (
										<>
											<label className="tick">
												<input
													type="checkbox"
													disabled={change}
													checked={scope.includes(id)}
													onChange={(e) =>
														pick(
															e.target.checked
																? [...scope, id]
																: scope.filter((c) => c !== id),
														)
													}
												/>
												Include in approval
											</label>
											{ready.length > 1 && (
												<details>
													<summary>
														Requires final artwork from ·{" "}
														{depends.map(who).join(", ") || "none"}
													</summary>
													{ready
														.filter((y) => y.context !== id)
														.map((y) => (
															<label key={y.id} className="tick">
																<input
																	type="checkbox"
																	disabled={change}
																	checked={depends.includes(y.context ?? "")}
																	onChange={(e) =>
																		link({
																			...deps,
																			[x.id]: e.target.checked
																				? [...depends, y.context ?? ""]
																				: depends.filter(
																						(d) => d !== y.context,
																					),
																		})
																	}
																/>
																{y.intent}
															</label>
														))}
												</details>
											)}
										</>
									)}
									{step?.reason && <p>{step.reason}</p>}
									{step?.candidate && w && (
										<Evidence
											project={project}
											run={w.id}
											context={id}
											candidate={step.candidate.id}
											digest={step.candidate.digest}
											name="Synthetic candidate"
										/>
									)}
									<details>
										<summary>Revision evidence</summary>
										<p>Context {id || "pending"}</p>
										{x.inputs.map((i) => (
											<p key={i.revision}>
												{i.kind} · {i.revision} · approval {i.event}
											</p>
										))}
										{step && (
											<p>
												{step.proposal?.intent} · {step.manifest}
											</p>
										)}
									</details>
								</section>
							);
						})}
						{!!shots.length && (
							<section className="review">
								<h3>
									{w?.grant
										? "Synthetic workflow"
										: exact && match
											? "Plan approved"
											: "Review scope"}
								</h3>
								<p>Included · {scope.map(who).join(", ") || "none"}</p>
								<p>
									Omitted · {omitted.map((x) => x.intent).join(", ") || "none"}
								</p>
								<p>
									Maximum {w?.grant?.cap ?? scope.length * 10} SIM · one attempt
									each · 10 minutes · no real charges
								</p>
								{w && (
									<details>
										<summary>
											Plan {short(w.plan)} · version {w.version}
										</summary>
										<p>{w.plan}</p>
										{w.steps.map((x) => (
											<p key={x.context}>
												{who(x.context)} · {x.route} · {x.status} · requires{" "}
												{x.requires.map(who).join(", ") || "none"}
											</p>
										))}
									</details>
								)}
								{approvedScopeChanged && (
									<p className="reason">
										Evidence has changed since approval. Review the affected
										shots. Past decisions stay attached to their original
										revisions.
									</p>
								)}
								{scope.length > 32 && (
									<p>Choose up to 32 shots for one proposal.</p>
								)}
								{polling && <p role="status">Checking workflow progress…</p>}
								{w?.grant ? (
									<>
										<strong>
											{w.budget.spent} SIM spent · {w.budget.held} held
										</strong>
										{!!replacements.length && (
											<p>
												<button
													type="button"
													onClick={() =>
														save(
															{ kind: "replan", ...common, replacements },
															"Blocked shots updated. Review and approve the revised plan before another grant.",
														)
													}
												>
													Replan {replacements.length} unsent shots and clear
													grant
												</button>
											</p>
										)}
										{unresolved && (
											<p>
												Only blocked, unsent work can be replanned here.
												Verified images and charges are retained.
											</p>
										)}
										<p>
											Review is a stopping point. No final selection or creative
											correction is automatic.
										</p>
									</>
								) : (
									<>
										{!complete && (
											<p>
												Include at least one current shot and all of its
												prerequisites.
											</p>
										)}
										{!match ? (
											<button
												type="button"
												className="primary"
												disabled={!complete}
												onClick={() =>
													save(
														w
															? { kind: "scope", ...common, steps: chosenSteps }
															: {
																	kind: "start",
																	key: uid(),
																	steps: chosenSteps,
																},
														"Preparing current shots. Review the proposal before approving.",
													)
												}
											>
												{w
													? "Replace proposal and clear approval"
													: "Prepare proposal"}
											</button>
										) : (
											w?.plan &&
											(!exact ? (
												<button
													type="button"
													className="primary"
													disabled={
														!complete ||
														scope.some(
															(id) =>
																!w.steps.find((y) => y.context === id)
																	?.proposal,
														)
													}
													onClick={() =>
														save(
															{ kind: "approvePlan", ...approved },
															"Plan approved. No spending authorized.",
														)
													}
												>
													Approve {scope.length} of {shots.length} shots
												</button>
											) : (
												<button
													type="button"
													className="primary"
													disabled={!complete}
													onClick={() =>
														save(
															{
																kind: "simulate",
																...approved,
																expires: Date.now() + 600000,
															},
															"Synthetic grant recorded.",
														)
													}
												>
													Grant {scope.length * 10} SIM and start
												</button>
											))
										)}
									</>
								)}
							</section>
						)}
					</>
				)}
			</fieldset>
		</section>
	);
}
