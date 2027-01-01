"use client";
import { useCallback, useEffect, useState, useRef } from "react";
import {
	query,
	type Board,
	type Query,
	type Workspace,
} from "@studio/contracts";
import { boardClient, unconfirmed } from "./board-client.ts";
import { ChapterEditor } from "./author.tsx";
import "./board.css";

type Plot = Board["items"][number];
const axes = ["chronology", "publication", "work"] as const;
const api = boardClient();
function message(error: unknown) {
	return error instanceof Error ? error.message : "Unable to load board.";
}

const unchecked = "The backup size could not be checked.";
function backupNotice(used: number) {
	if (used > 1)
		return "This project is too large to back up. You can keep editing, but new work is not protected. Keep your own copy of new text.";
	if (used >= 0.7)
		return `This project uses ${Math.floor(used * 100)}% of the backup size limit. Every save or move adds to it, and backups stop working above 100%. Stop the app and back up now.`;
	return "";
}

// One per project. A write stays pending until the server confirms that it ended.
function checks(project: string) {
	const key = `unconfirmed/${project}`;
	const pending = new Set<string>(
		JSON.parse(sessionStorage.getItem(key) ?? "[]"),
	);
	const store = () => sessionStorage.setItem(key, JSON.stringify([...pending]));
	return { pending, store, wanted: false, running: false };
}

// The backup size is checked apart from the board. An empty project is not checked.
function useBackupNotice(project: string) {
	const [notice, setNotice] = useState({ project: "", text: "", role: "" });
	const shown = useRef("");
	const jobs = useRef(new Map<string, ReturnType<typeof checks>>());
	const check = useCallback(async (project: string, command?: string) => {
		if (!project) return;
		const show = (text: string, role = "alert") => {
			if (shown.current === project) setNotice({ project, text, role });
		};
		const job = jobs.current.get(project) ?? checks(project);
		jobs.current.set(project, job);
		if (command) {
			job.pending.add(command);
			job.store();
		}
		// A size read now could miss a write that has not ended.
		if (job.pending.size)
			show(
				"An earlier change may still be processing, so the backup size is not confirmed.",
				"status",
			);
		job.wanted = true;
		// One check runs at a time. A request made meanwhile starts one more after it.
		if (job.running) return;
		job.running = true;
		while (job.wanted) {
			job.wanted = false;
			try {
				for (const command of job.pending) {
					await api.settle(project, command);
					job.pending.delete(command);
					job.store();
				}
			} catch {
				continue;
			}
			const text = await api
				.backup(project)
				.then(({ used }) => backupNotice(used))
				.catch(() => unchecked);
			if (!job.wanted) show(text);
		}
		job.running = false;
	}, []);
	useEffect(() => {
		shown.current = project;
		check(project);
		// Another window may have saved meanwhile.
		const focus = () => check(project);
		window.addEventListener("focus", focus);
		return () => window.removeEventListener("focus", focus);
	}, [project, check]);
	const { text, role } = notice;
	return [
		notice.project === project && text && (
			<p role={role}>
				{text}{" "}
				{(role === "status" || text === unchecked) && (
					<button type="button" onClick={() => check(project)}>
						Check again
					</button>
				)}
			</p>
		),
		(command?: string) => check(project, command),
	] as const;
}

export default function Planner({
	projects,
}: {
	projects: { project: string; name: string; author?: boolean }[];
}) {
	const [q, setQ] = useState<Query>({
		project: projects[0].project,
		axis: "publication",
		limit: 5,
	});
	const [editing, setEditing] = useState<{ unit?: string }>();
	// Only restore presentation state for an authorized project with an open Studio.
	const restored = useRef(false);
	useEffect(() => {
		if (restored.current) return;
		restored.current = true;
		try {
			const saved = query.safeParse(
				JSON.parse(sessionStorage.getItem("studio-board") ?? "null"),
			);
			if (
				saved.success &&
				projects.some((p) => p.author && p.project === saved.data.project) &&
				sessionStorage.getItem("studio/" + saved.data.project)
			)
				setQ(saved.data);
		} catch {
			sessionStorage.removeItem("studio-board");
		}
	}, [projects]);
	useEffect(() => {
		if (editing?.unit)
			sessionStorage.setItem(
				"studio-board",
				JSON.stringify({
					project: q.project,
					axis: q.axis,
					limit: q.limit,
					filters: q.filters,
				}),
			);
	}, [editing, q]);
	useEffect(() => {
		const unit = sessionStorage.getItem(`studio/${q.project}`);
		if (unit) setEditing({ unit });
	}, [q.project]);
	const canEdit = projects.find((x) => x.project === q.project)?.author;
	const [data, setData] = useState<Board>();
	const [detail, setDetail] = useState<Workspace>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [loading, setLoading] = useState(true);
	const dialog = useRef<HTMLDialogElement>(null);
	const [focus, setFocus] = useState("");
	const filters = q.filters ?? {};
	function change(patch: Partial<Query>) {
		setLoading(true);
		setError("");
		setDetail(undefined);
		setQ({ ...q, cursor: undefined, ...patch });
	}
	useEffect(() => {
		let current = true;
		api
			.read(q)
			.then((b) => {
				if (current) setData(b);
			})
			.catch((e) => {
				if (current) {
					setData(undefined);
					setError(message(e));
				}
			})
			.finally(() => {
				if (current) setLoading(false);
			});
		return () => {
			current = false;
		};
	}, [q]);
	useEffect(() => {
		if (detail) {
			dialog.current?.showModal();
			document.getElementById(focus)?.scrollIntoView({ block: "start" });
		}
	}, [detail, focus]);
	const [backup, checkBackup] = useBackupNotice(canEdit ? q.project : "");
	const b = loading ? undefined : data;
	async function inspect(row: Plot, target: string) {
		if (!b) return;
		setBusy(true);
		setError("");
		try {
			setFocus(target);
			setDetail(await api.inspect(b.project, row.id));
		} catch (e) {
			setError(message(e));
		} finally {
			setBusy(false);
		}
	}
	async function move(row: Plot, before: Plot | null) {
		if (
			!b ||
			!window.confirm(
				`Move “${row.title}” ${before ? `before “${before.title}”` : "to the end"} in ${b.axis} order? Other axes stay unchanged.`,
			)
		)
			return;
		setBusy(true);
		setError("");
		try {
			await api.move({
				project: b.project,
				unit: row.id,
				before: before?.id ?? null,
				axis: b.axis,
				list: b.list,
				epoch: b.epoch,
				version: b.version,
				command: crypto.randomUUID(),
			});
			change({});
			checkBackup();
		} catch (e) {
			checkBackup(unconfirmed(e));
			setError(message(e));
		} finally {
			setBusy(false);
		}
	}
	function card(row: Plot, i: number, reason?: string) {
		const title = row.title ?? "Untitled plan";
		return (
			<article
				key={row.id}
				data-unit={row.id}
				data-rank={row.rank}
				data-reason={reason}
			>
				<small className="rank">{row.rank ?? "—"}</small>
				<div className="name">
					<button
						type="button"
						className="title"
						onClick={() => inspect(row, row.plan ?? row.latest ?? "overview")}
					>
						{title}
					</button>
					<div className="tags">
						<span className={row.plan ? "ok" : "pending"}>
							{
								{
									approved: "Approved",
									tentative: "Tentative",
									revoked: "Revoked",
									missing: "Missing plan",
								}[row.plan_state]
							}
						</span>
						{row.plan && row.latest !== row.plan && <span>Newer draft</span>}
						{reason && reason !== row.plan_state && <strong>{reason}</strong>}
					</div>
				</div>
				<div className="states">
					<span>
						Work{" "}
						<b>
							{row.blocked_by.length && row.work === "open"
								? "blocked"
								: row.work}
						</b>
						{row.blocked_by.map((dep) => (
							<small key={dep.id} title={dep.id}>
								Requires {dep.title ?? dep.id}
								{dep.archived ? " (archived · reactivate first)" : ""}
							</small>
						))}
					</span>
					<span>
						Art <b>{row.art}</b>
					</span>
					<span>
						Publication <b>{row.publication}</b>
					</span>
				</div>
				<div className="links">
					{canEdit && b && row.manuscript_revision && (
						<button
							type="button"
							onClick={() => {
								sessionStorage.setItem(`studio/${q.project}`, row.id);
								setEditing({ unit: row.id });
							}}
						>
							Review artwork
						</button>
					)}
					{canEdit && b && (
						<button type="button" onClick={() => setEditing({ unit: row.id })}>
							Edit chapter
						</button>
					)}
					<button
						type="button"
						onClick={() =>
							inspect(row, row.manuscript_revision ?? "manuscript")
						}
					>
						{row.manuscript === "absent"
							? "Plot only"
							: `Text · ${row.manuscript}`}
					</button>
					{row.manuscript !== "absent" && (
						<button type="button" onClick={() => inspect(row, "sources")}>
							Sources
						</button>
					)}
				</div>
				<div className="moves">
					{!reason && b && (
						<>
							<button
								type="button"
								title="Move before previous visible unit"
								aria-label={`Move ${title} up`}
								disabled={i === 0}
								onClick={() => move(row, b.items[i - 1])}
							>
								↑
							</button>
							<button
								type="button"
								title="Move next visible unit before this one"
								aria-label={`Move ${title} down`}
								disabled={i === b.items.length - 1}
								onClick={() => move(b.items[i + 1], row)}
							>
								↓
							</button>
						</>
					)}
				</div>
			</article>
		);
	}
	return (
		<main className="planner">
			<header>
				<div>
					<small>STUDIO–D　 /　 LOCAL PREVIEW</small>
					<h1>Story Planner</h1>
				</div>
				<select
					aria-label="Universe"
					disabled={busy}
					value={q.project}
					onChange={(e) => change({ project: e.target.value, filters: {} })}
				>
					{projects.map((p) => (
						<option key={p.project} value={p.project}>
							{p.name}
						</option>
					))}
				</select>
				{canEdit && b && (
					<button
						type="button"
						className="primary"
						disabled={busy}
						onClick={() => setEditing({})}
					>
						New chapter
					</button>
				)}
			</header>
			{!editing && backup}
			{editing && (
				<ChapterEditor
					key={editing.unit ?? "new"}
					project={q.project}
					{...editing}
					warning={backup}
					close={() => setEditing(undefined)}
					refresh={(command) => {
						change({});
						checkBackup(command);
					}}
				/>
			)}
			<fieldset disabled={busy}>
				<section className="toolbar">
					<nav>
						{axes.map((axis) => (
							<button
								type="button"
								key={axis}
								aria-pressed={q.axis === axis}
								onClick={() => change({ axis })}
							>
								{axis === "work" ? "Work priority" : axis}
							</button>
						))}
					</nav>
					<select
						aria-label="Result count"
						value={q.limit}
						onChange={(e) =>
							change({
								limit:
									e.target.value === "all" ? "all" : Number(e.target.value),
							})
						}
					>
						<option value="5">Next 5</option>
						<option value="10">Next 10</option>
						<option value="all">All remaining</option>
						<optgroup label="Choose N">
							{Array.from({ length: 100 }, (_, i) => i + 1)
								.filter((n) => n !== 5 && n !== 10)
								.map((n) => (
									<option key={n} value={n}>
										Next {n}
									</option>
								))}
						</optgroup>
					</select>
					<button
						type="button"
						onClick={() => {
							change({});
							checkBackup();
						}}
					>
						Refresh
					</button>
				</section>
				<section className="filters">
					<input
						type="search"
						aria-label="Search titles"
						placeholder="Search titles…"
						value={filters.search ?? ""}
						onChange={(e) =>
							change({ filters: { ...filters, search: e.target.value } })
						}
					/>
					<select
						aria-label="Storyline"
						value={filters.storyline ?? ""}
						onChange={(e) =>
							change({
								filters: { ...filters, storyline: e.target.value || undefined },
							})
						}
					>
						<option value="">All storylines</option>
						{data?.project === q.project &&
							data.lines.map((l) => (
								<option key={l.id} value={l.id}>
									{l.name} · {l.role}
								</option>
							))}
					</select>
					<select
						aria-label="Story group"
						value={filters.within ?? ""}
						onChange={(e) =>
							change({
								filters: { ...filters, within: e.target.value || undefined },
							})
						}
					>
						<option value="">All groups</option>
						{data?.project === q.project &&
							data.parents.map((p) => (
								<option key={p.id} value={p.id}>
									{p.title} + children
								</option>
							))}
					</select>
					<label>
						<input
							type="checkbox"
							checked={filters.unpublished ?? false}
							onChange={(e) =>
								change({
									filters: { ...filters, unpublished: e.target.checked },
								})
							}
						/>{" "}
						Unpublished only
					</label>
					<button type="button" onClick={() => change({ filters: {} })}>
						Clear
					</button>
				</section>
				{error && <p role="alert">{error}</p>}
				{loading && <p role="status">Loading…</p>}
				{b && (
					<section
						data-epoch={b.epoch}
						data-version={b.version}
						data-list={b.list}
					>
						<div className="summary">
							<h2>Up next · {b.items.length}</h2>
							<small>
								Epoch {b.epoch}　/　List v{b.version}
							</small>
						</div>
						{!b.items.length && <p>No eligible plots on this page.</p>}
						{b.items.map((r, i) => card(r, i))}
						<div className="pages">
							{q.cursor && (
								<button type="button" onClick={() => change({})}>
									First page
								</button>
							)}
							{b.cursor && (
								<button
									type="button"
									onClick={() => change({ cursor: b.cursor })}
								>
									Next page →
								</button>
							)}
						</div>
						<h2>Outside this order · {b.gaps.length}</h2>
						{b.gaps.map((r, i) => card(r, i, r.reason))}
					</section>
				)}
			</fieldset>
			<dialog
				ref={dialog}
				onClose={() => setDetail(undefined)}
				aria-label="Unit workspace"
			>
				{detail && (
					<>
						<div className="bar">
							<strong>Unit workspace</strong>
							<button type="button" onClick={() => dialog.current?.close()}>
								Close
							</button>
						</div>
						<small id="overview">Unit {detail.unit}</small>
						<p>
							{detail.time.map((x) => (
								<span key={x.edge}>
									{x.edge} · {x.label} <small>{x.id}</small>{" "}
								</span>
							))}
							{!detail.time.length && "Fictional time unknown"}
						</p>
						<nav>
							<a href="#story_plan">Plan</a>
							<a href="#manuscript">Manuscript</a>
							<a href="#sources">Sources</a>
						</nav>
						{["story_plan", "manuscript"].map((k) => (
							<section key={k}>
								<h2 id={k}>
									{k === "story_plan" ? "Story plan" : "Manuscript"}
								</h2>
								{!detail.revisions.some((r) => r.kind === k) && (
									<p>No revision available.</p>
								)}
								{detail.revisions
									.filter((r) => r.kind === k)
									.map((r) => (
										<div className="revision" key={r.id} id={r.id}>
											<b>
												r{r.revision_no} ·{" "}
												{r.effective
													? "Approved"
													: r.decision === "revoke"
														? "Revoked"
														: r.decision
															? "Superseded"
															: "Draft"}
											</b>
											<small>
												Revision {r.id}
												<br />
												Artifact {r.artifact_id}
												{r.event_id && (
													<>
														<br />
														Decision {r.event_id}
													</>
												)}
											</small>
											{r.body ? (
												<>
													<h3>{r.body.title}</h3>
													<p>{r.body.synopsis}</p>
													<p>
														Intent · {r.body.intent}
														<br />
														Completion · {r.body.completion}
													</p>
												</>
											) : (
												<p>{r.manuscript_text}</p>
											)}
										</div>
									))}
							</section>
						))}
						<h2 id="sources">Source spans</h2>
						{!detail.revisions.some((r) => r.spans.length > 0) && (
							<p>No linked spans.</p>
						)}
						{detail.revisions.flatMap((r) =>
							r.spans.map((s) => (
								<div className="revision" key={s.id} id={s.id}>
									<a href={`#${r.id}`}>
										Manuscript r{r.revision_no} · source {r.source_version}
									</a>
									<p>“{s.quote}”</p>
									<small>
										Span {s.id} · paragraph {s.paragraph} · [{s.start_point},{" "}
										{s.end_point})
									</small>
								</div>
							)),
						)}
						<p>
							Artwork and publication workspaces unavailable in this preview.
						</p>
					</>
				)}
			</dialog>
		</main>
	);
}
