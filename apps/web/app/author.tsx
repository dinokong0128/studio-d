"use client";
import { useEffect, useState, useRef, type ReactNode } from "react";
import type { AuthorSheet, AuthorCommand } from "@studio/contracts";
import { boardClient, unconfirmed } from "./board-client.ts";
import { Studio } from "./studio.tsx";
const api = boardClient();

export function ChapterEditor({
	project,
	unit,
	warning,
	close,
	refresh,
}: {
	project: string;
	unit?: string;
	warning: ReactNode;
	close: () => void;
	refresh: (unconfirmed?: string) => void;
}) {
	const [art, showArt] = useState(false);
	function toggle(on: boolean) {
		showArt(on);
		if (on)
			sessionStorage.setItem(
				`studio/${project}`,
				unit ?? sheet?.draft?.unit ?? "",
			);
		else sessionStorage.removeItem(`studio/${project}`);
		dialog.current?.scrollTo({ top: 0 });
	}
	const dialog = useRef<HTMLDialogElement>(null);
	const [sheet, setSheet] = useState<AuthorSheet>();
	const [dirty, setDirty] = useState(false);
	const [busy, setBusy] = useState(false);
	const [version, setVersion] = useState(0);
	// Names the next created item, so retrying a lost response cannot duplicate it.
	const [fresh, setFresh] = useState(() => crypto.randomUUID());
	// Set when someone else saved this chapter while the form holds typed text.
	const [newer, setNewer] = useState<AuthorSheet["draft"]>(null);
	const [notice, setNotice] = useState("");
	const [error, setError] = useState("");
	const [reason, setReason] = useState("");
	useEffect(() => {
		let active = true;
		dialog.current?.showModal();
		api
			.sheet(project, unit)
			.then((s) => {
				if (active) {
					setSheet(s);
					if (
						s.studio &&
						s.draft?.approved &&
						unit &&
						sessionStorage.getItem(`studio/${project}`) === unit
					)
						showArt(true);
				}
			})
			.catch((e) => {
				if (active) setError(e.message);
			});
		return () => {
			active = false;
		};
	}, [project, unit]);
	useEffect(() => {
		if (!dirty) return;
		const warn = (e: BeforeUnloadEvent) => {
			e.preventDefault();
			e.returnValue = true;
		};
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [dirty]);
	const d = sheet?.draft;
	// After a lost create response the form still owns the proposed day.
	const [day, setDay] = useState("1");
	// Only a day changed since it was sent can correct the saved one.
	const [dayState, setDayState] = useState<"new" | "sent" | "changed">("new");
	const correcting =
		!d &&
		newer &&
		dayState === "changed" &&
		day !== "" &&
		Number(day) !== newer.day;
	const base = newer?.base ?? d?.base;
	function show(next: AuthorSheet) {
		setSheet(next);
		setNewer(null);
		// Only a loaded result proves the last ID is used and safe to replace.
		setFresh(crypto.randomUUID());
		setDirty(false);
		setVersion((v) => v + 1);
	}
	async function conflict(change: AuthorCommand["change"]) {
		const latest = await api.sheet(project, change.unit);
		if (change.kind === "create" || change.kind === "edit") {
			setNewer(latest.draft);
			if (dayState === "sent" && latest.draft?.day != null)
				setDay(String(latest.draft.day));
			setError(
				"A newer version of this chapter exists. Your text is still here and is not saved. Compare it with the newer version below, then save again to replace it.",
			);
			dialog.current?.scrollTo({ top: 0 });
		} else {
			show(latest);
			setError(
				"This chapter changed. Review the latest version and try again.",
			);
		}
	}
	const dismiss = () => {
		if (
			!busy &&
			(!dirty || window.confirm("Discard unsaved chapter changes?"))
		) {
			toggle(false);
			close();
		}
	};
	async function submit(change: AuthorCommand["change"]) {
		setBusy(true);
		setError("");
		setNotice("");
		let saved = false;
		// A lost response may hide a saved day, so later changes count from here.
		if (change.kind === "create" && dayState === "new") setDayState("sent");
		try {
			const r = await api.edit({ project, change });
			saved = true;
			setDirty(false);
			setNewer(null);
			setDayState("sent");
			setReason("");
			refresh();
			show(await api.sheet(project, r.unit));
			setNotice(
				r.attempt
					? "Shot evidence saved. No generation was requested."
					: change.kind === "approve"
						? "Plan and manuscript approved."
						: "Saved.",
			);
			dialog.current?.scrollTo({ top: 0 });
		} catch (e) {
			if (!saved) refresh(unconfirmed(e));
			if (!saved && (e as { status?: number }).status === 409)
				return await conflict(change).catch(() =>
					setError(
						"This chapter changed and its latest version could not be loaded. Your text is still here. Copy it before closing.",
					),
				);
			setError(
				saved
					? "Saved. Close and reopen this chapter to see the latest version."
					: e instanceof Error
						? e.message
						: "Unable to save.",
			);
		} finally {
			setBusy(false);
		}
	}
	const note = reason.trim();
	return (
		<dialog
			className={art ? "chapter artRoom" : "chapter"}
			ref={dialog}
			aria-label={art ? "Artwork Studio" : "Chapter editor"}
			onCancel={(e) => {
				e.preventDefault();
				dismiss();
			}}
		>
			<div className="bar">
				<strong>
					{art ? "Artwork Studio" : d ? "Edit chapter" : "New chapter"}
				</strong>
				{art ? (
					<button
						type="button"
						onClick={() => {
							toggle(false);
							void api
								.sheet(project, d?.unit)
								.then(show)
								.catch((e) => setError(e.message));
						}}
					>
						Chapter
					</button>
				) : (
					sheet?.studio &&
					d?.approved && (
						<button
							type="button"
							disabled={busy || dirty}
							onClick={() => toggle(true)}
						>
							Artwork Studio
						</button>
					)
				)}
				<button type="button" disabled={busy} onClick={dismiss}>
					Close
				</button>
			</div>
			{!art && (
				<small>
					SYNTHETIC WORKSPACE　 /　 {d?.approved ? "APPROVED" : "DRAFT"}
				</small>
			)}
			{warning}
			{!art && notice && <p role="status">{notice}</p>}
			{error && <p role="alert">{error}</p>}
			{art && d?.approved && sheet?.studio ? (
				<Studio project={project} d={d} refresh={refresh} />
			) : sheet ? (
				<fieldset disabled={busy} key={version}>
					{newer && (
						<details open>
							<summary>Newer saved version</summary>
							<p>Saved story day {newer.day ?? "unknown"}</p>
							<h3>{newer.title}</h3>
							<p>{newer.synopsis}</p>
							<p className="newer">{newer.text}</p>
						</details>
					)}
					<form
						onChange={() => {
							setDirty(true);
							setNotice("");
						}}
						onSubmit={(e) => {
							e.preventDefault();
							const f = new FormData(e.currentTarget);
							const content = {
								title: String(f.get("title")),
								synopsis: String(f.get("synopsis")),
								text: String(f.get("text")),
							};
							void submit(
								base
									? {
											kind: "edit",
											unit: d?.unit ?? fresh,
											base,
											...content,
											correction: correcting
												? {
														day: Number(day),
														reason: note,
													}
												: undefined,
										}
									: {
											kind: "create",
											unit: fresh,
											day: Number(day),
											...content,
										},
							);
						}}
					>
						<label>
							Chapter title
							<input
								required
								maxLength={180}
								name="title"
								defaultValue={d?.title}
							/>
						</label>
						<label>
							Outline
							<textarea
								name="synopsis"
								rows={2}
								maxLength={4000}
								defaultValue={d?.synopsis}
							/>
						</label>
						{!d && (
							<label>
								Story day
								<input
									name="day"
									type="number"
									min={-1000000}
									max={1000000}
									value={day}
									onChange={(e) => {
										setDay(e.target.value);
										if (dayState === "sent") setDayState("changed");
									}}
									required
								/>
							</label>
						)}
						{correcting && (
							<label>
								Reason for story day correction
								<input
									name="dayReason"
									required
									pattern=".*\S.*"
									maxLength={180}
									value={reason}
									onChange={(e) => setReason(e.target.value)}
								/>
							</label>
						)}
						<label>
							Manuscript
							<textarea
								required
								maxLength={150000}
								rows={8}
								name="text"
								defaultValue={d?.text}
							/>
						</label>
						<div className="links">
							<button type="submit" disabled={!dirty} className="primary">
								Save draft
							</button>
							{d && !d.approved && (
								<button
									type="button"
									disabled={dirty}
									onClick={() => {
										if (
											window.confirm(
												"Approve the saved outline and exact manuscript for this chapter?",
											)
										)
											void submit({
												kind: "approve",
												unit: d.unit,
												base: d.base,
												plan: d.plan,
												manuscript: d.manuscript,
											});
									}}
								>
									Approve saved version
								</button>
							)}
						</div>
					</form>
					{d && (
						<fieldset disabled={dirty}>
							{dirty && <p>Save your draft before making other changes.</p>}
							<details>
								<summary>
									Story day {d.day ?? "unknown"} · Dependencies and storylines
								</summary>
								<label>
									Reason for this change
									<input
										maxLength={180}
										value={reason}
										onChange={(e) => setReason(e.target.value)}
									/>
								</label>
								<form
									onSubmit={(e) => {
										e.preventDefault();
										void submit({
											unit: d.unit,
											base: d.base,
											kind: "time",
											day: Number(new FormData(e.currentTarget).get("day")),
											reason: note,
										});
									}}
								>
									<label>
										Story day
										<input
											name="day"
											type="number"
											required
											min={-1000000}
											max={1000000}
											defaultValue={d.day ?? 1}
										/>
									</label>
									<button disabled={!note} type="submit">
										Correct day
									</button>
								</form>
								<h3>Prerequisites</h3>
								{sheet.units.length === 1 && (
									<small>Add another chapter to link a prerequisite.</small>
								)}
								{sheet.units
									.filter((x) => x.id !== d.unit)
									.map((x) => (
										<div key={x.id}>
											<button
												type="button"
												disabled={!note}
												onClick={() =>
													submit({
														kind: "requires",
														unit: d.unit,
														base: d.base,
														target: x.id,
														active: !x.required,
														reason: note,
													})
												}
											>
												{x.required ? "Remove prerequisite" : "Require"} ·{" "}
												{x.title}
											</button>
										</div>
									))}
								<h3>Storylines</h3>
								{sheet.lines.map((x) => (
									<div key={x.id}>
										<button
											disabled={!note}
											type="button"
											onClick={() =>
												submit({
													kind: "membership",
													unit: d.unit,
													base: d.base,
													line: x.id,
													active: !x.member,
													reason: note,
												})
											}
										>
											{x.member ? "Leave" : "Join"} · {x.name}
										</button>
									</div>
								))}
								<form
									onSubmit={(e) => {
										e.preventDefault();
										void submit({
											kind: "line",
											unit: d.unit,
											base: d.base,
											line: fresh,
											name: String(new FormData(e.currentTarget).get("line")),
										});
									}}
								>
									<label>
										New storyline
										<input name="line" required maxLength={180} />
									</label>
									<button type="submit">Create and join</button>
								</form>
								<h3>Work status</h3>
								{(["open", "blocked", "completed"] as const).map((state) => (
									<button
										key={state}
										type="button"
										disabled={!note}
										onClick={() =>
											submit({
												kind: "work",
												unit: d.unit,
												base: d.base,
												state,
												reason: note,
											})
										}
									>
										Mark {state}
									</button>
								))}
							</details>
							<details>
								<summary>
									Illustration preparation · {sheet.attempts.length} recent{" "}
									{sheet.attempts.length === 1 ? "shot" : "shots"}
								</summary>
								{d.approved ? (
									<form
										onSubmit={(e) => {
											e.preventDefault();
											const f = new FormData(e.currentTarget);
											if (
												window.confirm(
													"Approve this paragraph, composition, style and 1024 × 1024 PNG output for local preparation only?",
												)
											)
												void submit({
													kind: "shot",
													unit: d.unit,
													base: d.base,
													attempt: fresh,
													manuscript: d.manuscript,
													paragraph: Number(f.get("paragraph")),
													intent: String(f.get("intent")),
													style: String(f.get("style")),
												});
										}}
									>
										<p>
											Prepare a setting study without named characters or
											locations. No provider is connected.
										</p>
										<label>
											Approved paragraph
											<select name="paragraph">
												{d.text.split(/\r\n|\n|\r/).map((line, i) =>
													line.trim() ? (
														<option value={i} key={String(i) + line}>
															{i + 1} · {line}
														</option>
													) : null,
												)}
											</select>
										</label>
										<label>
											Composition
											<input name="intent" required maxLength={180} />
										</label>
										<label>
											Style direction
											<input name="style" required maxLength={180} />
										</label>
										<button type="submit">Approve and prepare shot</button>
									</form>
								) : (
									<p>Approve the saved version to prepare a shot.</p>
								)}
								{sheet.attempts.map((x) => (
									<section key={x.id}>
										<h3>{x.intent}</h3>
										<p>
											{x.review
												? `Review required · ${x.reasons.join(", ")}`
												: "Evidence current for its approved source."}{" "}
											{x.match &&
												"Exact paragraph match found. Review the new context before approving a replacement."}
										</p>
										<small>Source {x.source}</small>
									</section>
								))}
							</details>
						</fieldset>
					)}
				</fieldset>
			) : (
				!error && <p>Loading chapter…</p>
			)}
		</dialog>
	);
}
