// Run after the web build with pnpm test:browser. Needs Playwright's Chromium.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { chromium, type Page } from "playwright";
import { archiveLimit, archiveSize, client } from "@studio/infrastructure";
import { openProject } from "../../packages/infrastructure/local-project.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

const origin = `http://127.0.0.1:${process.env.WEB_PORT ?? 3000}`;

test("The chapter editor keeps typed text and never duplicates saved work", async (t) => {
	// Closed first, because the web server waits for open pages before it stops.
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const temp = await mkdtemp(join(tmpdir(), "studio-browser-"));
	const root = join(temp, "project");
	const app = spawn(
		process.execPath,
		["apps/api/author-workspace.ts", "create", root, "Rain Atlas"],
		{ stdio: ["ignore", "ignore", "inherit"] },
	);
	const ended = once(app, "exit");
	t.after(async () => {
		try {
			app.kill("SIGTERM");
			await ended;
			const { schema } = JSON.parse(
				await readFile(join(root, "project.json"), "utf8"),
			);
			assert.match(schema, /^domain_[a-f0-9]{32}$/);
			await client`drop schema ${client(schema)} cascade`;
			await client`drop role ${client(schema)}`;
		} finally {
			await client.end();
			await rm(temp, { recursive: true, force: true });
		}
	});
	for (let attempt = 0; ; attempt++) {
		if (await fetch(origin).catch(() => null)) break;
		assert.ok(app.exitCode === null && attempt < 90, "Startup failed");
		await delay(500);
	}

	async function open() {
		const page = await browser.newPage();
		page.setDefaultTimeout(10000);
		page.on("dialog", (d) => d.accept());
		await page.goto(origin);
		return page;
	}
	const text = (page: Page) => page.locator("textarea[name=text]");
	const saved = (page: Page) => page.getByText("Saved.", { exact: true });
	const save = (page: Page) =>
		page.getByRole("button", { name: "Save draft" }).click();
	const chapter = (page: Page, title: string) =>
		page.locator("article[data-unit]").filter({ hasText: title });
	async function edit(page: Page, title: string) {
		await chapter(page, title)
			.getByRole("button", { name: "Edit chapter" })
			.click();
		await text(page).waitFor();
	}
	async function fill(page: Page, title: string, body: string) {
		await page.getByRole("button", { name: "New chapter" }).click();
		await page.locator("input[name=title]").fill(title);
		await text(page).fill(body);
	}
	async function approve(page: Page) {
		await page.getByRole("button", { name: "Approve saved version" }).click();
		await page.getByText("Plan and manuscript approved.").waitFor();
		await page.getByRole("button", { name: "Close" }).click();
	}
	// Fail the next request of one kind, before or after the server handles it.
	async function lose(page: Page, action: string, handled: boolean) {
		let armed = true;
		await page.route("**/planner", async (route) => {
			if (!armed || route.request().postDataJSON().action !== action)
				return route.fallback();
			armed = false;
			if (handled) await route.fetch();
			await route.abort();
		});
	}

	const advice = (page: Page) => page.locator("main").getByRole("alert");
	const near = /uses 9\d% of the backup size limit/;
	const over = "too large to back up";
	const unconfirmed = "backup size is not confirmed";
	// Typing this much through the keyboard path is too slow.
	const long = '"Rain" \\\n'.repeat(15000);
	const paste = (page: Page, value = long) =>
		text(page).evaluate((area, value) => {
			// The page's own property hides the change from React.
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)?.set?.call(area, value);
			area.dispatchEvent(new Event("input", { bubbles: true }));
		}, value);

	await t.test(
		"a conflict keeps typed text beside the newer version",
		async () => {
			const mine = await open();
			await fill(mine, "Tide", "Dawn");
			await save(mine);
			await saved(mine).waitFor();
			const theirs = await open();
			await edit(theirs, "Tide");
			await text(mine).fill("My version");
			await text(theirs).fill("Their version");
			await save(theirs);
			await saved(theirs).waitFor();
			await save(mine);
			await mine.getByText("Newer saved version").waitFor();
			assert.equal(await text(mine).inputValue(), "My version");
			assert.equal(await mine.locator(".newer").innerText(), "Their version");
			// Nothing is replaced until the author saves again.
			const check = await open();
			await edit(check, "Tide");
			assert.equal(await text(check).inputValue(), "Their version");
			await save(mine);
			await saved(mine).waitFor();
			assert.equal(await text(mine).inputValue(), "My version");
		},
	);

	await t.test(
		"a failed reload preserves text and corrected day on one chapter",
		async () => {
			const page = await open();
			await fill(page, "Harbor", "Boats");
			await lose(page, "sheet", false);
			await save(page);
			await page.getByText("Close and reopen this chapter").waitFor();
			await text(page).fill("Boats return");
			await page.locator("input[name=day]").fill("7");
			await save(page);
			await page.getByText("Newer saved version").waitFor();
			assert.equal(await page.locator("input[name=day]").inputValue(), "7");
			const reason = page.getByLabel("Reason for story day correction");
			await save(page);
			assert.equal(
				await reason.evaluate(
					(el: HTMLInputElement) => el.validity.valueMissing,
				),
				true,
			);
			await reason.fill("Storm moved");
			await save(page);
			await saved(page).waitFor();
			const check = await open();
			await chapter(check, "Harbor").first().waitFor();
			assert.equal(await chapter(check, "Harbor").count(), 1);
			await edit(check, "Harbor");
			assert.equal(await text(check).inputValue(), "Boats return");
			assert.equal(await check.locator("input[name=day]").inputValue(), "7");
		},
	);

	await t.test(
		"a lost create response keeps an unchanged day without a correction",
		async () => {
			const page = await open();
			await fill(page, "Reef", "Wind");
			await page.locator("input[name=day]").fill("0");
			await lose(page, "edit", true);
			await save(page);
			await page.getByRole("alert").getByText("Failed to fetch").waitFor();
			await text(page).fill("Wind rises");
			await save(page);
			await page.getByText("Newer saved version").waitFor();
			assert.equal(await page.locator("input[name=dayReason]").count(), 0);
			await save(page);
			await saved(page).waitFor();
			const check = await open();
			await edit(check, "Reef");
			assert.equal(await text(check).inputValue(), "Wind rises");
			assert.equal(await check.locator("input[name=day]").inputValue(), "0");
		},
	);

	await t.test(
		"a retry keeps another author's day unless this author changed it",
		async () => {
			const page = await open();
			await fill(page, "Cliff", "Gulls");
			await lose(page, "sheet", false);
			await save(page);
			await page.getByText("Close and reopen this chapter").waitFor();
			const theirs = await open();
			await edit(theirs, "Cliff");
			await theirs.getByText("Dependencies and storylines").click();
			await theirs.getByLabel("Reason for this change").fill("Tide turned");
			await theirs.locator("input[name=day]").fill("5");
			await theirs.getByRole("button", { name: "Correct day" }).click();
			await saved(theirs).waitFor();
			await text(page).fill("Gulls return");
			await save(page);
			await page.getByText("Saved story day 5").waitFor();
			assert.equal(await page.locator("input[name=day]").inputValue(), "5");
			assert.equal(await page.locator("input[name=dayReason]").count(), 0);
			await save(page);
			await saved(page).waitFor();
			const check = await open();
			await edit(check, "Cliff");
			assert.equal(await text(check).inputValue(), "Gulls return");
			assert.equal(await check.locator("input[name=day]").inputValue(), "5");
		},
	);

	await t.test(
		"a correction keeps its reason while typing and hides a replaced version",
		async () => {
			const page = await open();
			await fill(page, "Dune", "Sand");
			await lose(page, "sheet", false);
			await save(page);
			await page.getByText("Close and reopen this chapter").waitFor();
			const day = page.locator("input[name=day]");
			const reason = page.getByLabel("Reason for story day correction");
			await day.fill("2");
			await save(page);
			await page.getByText("Saved story day 1").waitFor();
			await reason.fill("Wind rose");
			// Typing 12 passes through the saved day 1.
			await day.fill("");
			assert.equal(await reason.count(), 0);
			await day.pressSequentially("12");
			assert.equal(await reason.inputValue(), "Wind rose");
			await page.unroute("**/planner");
			await lose(page, "sheet", false);
			await save(page);
			await page.getByText("Close and reopen this chapter").waitFor();
			assert.equal(await page.getByText("Newer saved version").count(), 0);
			// The next save still finds the same chapter and its corrected day.
			await text(page).fill("Sand shifts");
			await save(page);
			await page.getByText("Saved story day 12").waitFor();
			assert.equal(await reason.count(), 0);
			await save(page);
			await saved(page).waitFor();
			const check = await open();
			await chapter(check, "Dune").first().waitFor();
			assert.equal(await chapter(check, "Dune").count(), 1);
			await edit(check, "Dune");
			assert.equal(await text(check).inputValue(), "Sand shifts");
			assert.equal(await check.locator("input[name=day]").inputValue(), "12");
		},
	);

	await t.test("the author is warned before backups stop", async () => {
		const page = await open();
		const alert = page.locator("main").getByRole("alert");
		await chapter(page, "Tide").waitFor();
		assert.equal(await alert.count(), 0);
		// Stand in for a large project. The size itself is tested in author.test.ts.
		let used = 0.745;
		await page.route("**/planner", (route) =>
			route.request().postDataJSON().action === "backup"
				? route.fulfill({ json: { used } })
				: route.continue(),
		);
		await page.reload();
		await alert.getByText("uses 74% of the backup size limit").waitFor();
		used = 1.01;
		await edit(page, "Tide");
		await text(page).fill("One save too many");
		await save(page);
		await saved(page).waitFor();
		// The open editor covers the board, so the warning must be inside it.
		const editor = page.getByRole("dialog");
		await editor.getByText("too large to back up").waitFor();
		await approve(page);
		await alert.getByText("too large to back up").waitFor();
		// Only approved chapters can be moved.
		await edit(page, "Harbor");
		await approve(page);
		used = 0.8;
		await page.getByRole("button", { name: "Move Harbor up" }).click();
		await alert.getByText("uses 80% of the backup size limit").waitFor();
	});

	await t.test("a lost response does not block later storylines", async () => {
		const page = await open();
		await edit(page, "Tide");
		const add = async (name: string) => {
			const input = page.locator("input[name=line]");
			if (!(await input.isVisible()))
				await page.getByText("Dependencies and storylines").click();
			await input.fill(name);
			await page.getByRole("button", { name: "Create and join" }).click();
		};
		await lose(page, "edit", true);
		await add("Coast");
		await page.getByRole("alert").getByText("Failed to fetch").waitFor();
		await add("Coast");
		await page.getByText("This chapter changed.").waitFor();
		await add("Storm");
		await saved(page).waitFor();
		assert.deepEqual(
			await page
				.getByRole("button", { name: /^Leave ·/, includeHidden: true })
				.allTextContents(),
			["Leave · Coast", "Leave · Storm"],
		);
	});

	// The tests below control when real writes commit, by holding the project row.
	const { schema, scope, setup: session } = await openProject(root);
	// Waits for an observed condition. The pause only spaces out the looks.
	async function until(what: string, met: () => unknown) {
		const end = Date.now() + 10000;
		while (!(await met())) {
			assert.ok(Date.now() < end, `Timed out: ${what}`);
			await delay(5);
		}
	}
	// Padding makes room, so each test can start just under the limit and cross it
	// with a real save. Only the owner can bypass the append-only rule for it.
	const pad = (length: number) =>
		client.begin(async (tx) => {
			await tx`set local search_path to ${tx(schema)}`;
			await tx`set local session_replication_role=replica`;
			await tx`update approval_event set reason=repeat('x',${length}::int) where id=(select min(id::text)::uuid from approval_event)`;
		});
	async function nearLimit() {
		await pad(1);
		const size = await client.begin("read only", async (tx) => {
			await session(tx);
			return archiveSize(tx, scope);
		});
		const room = Math.floor(archiveLimit * 0.995) - size;
		assert.ok(room > 0, "The padding is used up");
		await pad(room);
	}
	const count = async (table: string) => {
		const [row] =
			await client`select count(*)::int n from ${client(schema)}.${client(table)}`;
		return Number(row.n);
	};
	const focus = (page: Page) =>
		page.evaluate(() => window.dispatchEvent(new Event("focus")));
	async function holdProject(t: TestContext) {
		const held = deferred<number>();
		const gate = deferred<void>();
		const ended = client.begin(async (tx) => {
			const [{ pid }] = await tx`select pg_backend_pid() pid`;
			await tx`select id from ${tx(schema)}.project for update`;
			held.resolve(pid);
			await gate.promise;
		});
		ended.catch(held.reject);
		const holder = await held.promise;
		async function release() {
			gate.resolve();
			await ended;
		}
		t.after(release);
		return {
			async writer() {
				let pid = 0;
				await until("a writer waits for the project row", async () => {
					const [row] =
						await client`select pid from pg_stat_activity where ${holder}::int=any(pg_blocking_pids(pid))`;
					pid = row?.pid ?? 0;
					return pid;
				});
				return pid;
			},
			release,
		};
	}
	// Drops the browser's response once PostgreSQL shows the write waiting to run.
	// The server keeps working on it. Records what the page does from then on.
	async function loseBeforeCommit(
		page: Page,
		action: string,
		hold: Awaited<ReturnType<typeof holdProject>>,
	) {
		const lost = deferred<{
			pid: number;
			status: Promise<number>;
		}>();
		const asked: string[] = [];
		const answered: string[] = [];
		let state = "armed";
		page.on("request", (r) => {
			if (state === "lost" && r.url().endsWith("/planner"))
				asked.push(r.postDataJSON().action);
		});
		page.on("response", (r) => {
			if (state === "lost" && r.url().endsWith("/planner"))
				answered.push(r.request().postDataJSON().action);
		});
		await page.route("**/planner", async (route) => {
			if (state !== "armed" || route.request().postDataJSON().action !== action)
				return route.fallback();
			state = "waiting";
			try {
				const status = route.fetch().then((r) => r.status());
				const pid = await hold.writer();
				state = "lost";
				await route.abort();
				lost.resolve({ pid, status });
			} catch (e) {
				lost.reject(e);
			}
		});
		return {
			asked,
			lost: lost.promise,
			// The page asks for the outcome or, wrongly, trusts a size read too early.
			reacted: () =>
				until(
					"the page reacts",
					() => asked.includes("settle") || answered.includes("backup"),
				),
		};
	}
	async function openNear(title: string) {
		await nearLimit();
		const page = await open();
		await advice(page).getByText(near).waitFor();
		await edit(page, title);
		await paste(page);
		return { page, editor: page.getByRole("dialog") };
	}

	await t.test("backup advice stays current near the real limit", async () => {
		const setup = await open();
		const target = {
			project: await setup.getByLabel("Universe").inputValue(),
			unit: await setup
				.locator("[data-unit]")
				.first()
				.getAttribute("data-unit"),
		};
		await pad(6 * 1024 * 1024);
		// Real saves until the next one crosses the limit.
		await setup.evaluate(async ({ project, unit }) => {
			const call = async (action: string, payload: object) => {
				const r = await fetch("/planner", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ action, payload }),
				});
				if (!r.ok) throw Error(`${action} ${r.status}`);
				return r.json();
			};
			for (let n = 0, step = 0, used = 0; used + step < 1; n++) {
				const { draft } = await call("sheet", { project, unit });
				const { base, title, synopsis } = draft;
				const text = `${n}\n${'"Rain" \\\n'.repeat(14000)}`;
				const change = { kind: "edit", unit, base, title, synopsis, text };
				await call("edit", { project, change });
				const next = (await call("backup", { project })).used;
				step = next - used;
				used = next;
			}
		}, target);
		const mine = await open();
		const theirs = await open();
		const idle = await open();
		for (const page of [mine, theirs, idle])
			await advice(page).getByText(near).waitFor();
		// The save commits, but its response never arrives.
		await mine.getByRole("button", { name: "New chapter" }).click();
		await mine.locator("input[name=title]").fill("Squall");
		// Longer than the saves above, so it must cross the limit.
		await paste(mine);
		await lose(mine, "edit", true);
		await save(mine);
		const editor = mine.getByRole("dialog");
		await editor.getByText("Failed to fetch").waitFor();
		await editor.getByText(over).waitFor();
		assert.equal(await editor.getByText(near).count(), 0);
		const refresh = theirs.getByRole("button", { name: "Refresh" });
		await refresh.click();
		await advice(theirs).getByText(over).waitFor();
		await idle.evaluate(() => window.dispatchEvent(new Event("focus")));
		await advice(idle).getByText(over).waitFor();
		// A failed check replaces the old advice, and the next one recovers.
		await lose(theirs, "backup", false);
		await refresh.click();
		await advice(theirs).getByText("could not be checked").waitFor();
		assert.equal(await advice(theirs).getByText(over).count(), 0);
		await refresh.click();
		await advice(theirs).getByText(over).waitFor();
	});

	await t.test("a save commits after its response is lost", async (t) => {
		const { page, editor } = await openNear("Harbor");
		const revisions = await count("revision");
		const hold = await holdProject(t);
		const watch = await loseBeforeCommit(page, "edit", hold);
		await save(page);
		const { status } = await watch.lost;
		await editor.getByText("Failed to fetch").waitFor();
		await watch.reacted();
		const early = await editor.getByText(near).count();
		const shown = await editor.getByText(unconfirmed).count();
		const asked = [...watch.asked];
		await hold.release();
		assert.equal(await status, 200);
		// No refresh and no focus from here on.
		await editor.getByText(over).waitFor();
		assert.deepEqual({ early, shown }, { early: 0, shown: 1 });
		assert.ok(!asked.includes("backup"));
		assert.equal(await editor.getByText(unconfirmed).count(), 0);
		assert.equal(await text(page).inputValue(), long);
		assert.equal(await count("revision"), revisions + 1);
		assert.ok(!watch.asked.includes("edit"));
		// Saving again compares with the committed text instead of repeating it.
		await save(page);
		await editor.getByText("Newer saved version").waitFor();
		assert.equal(await text(page).inputValue(), long);
		assert.equal(await count("revision"), revisions + 1);
	});

	await t.test("a save rolls back after its response is lost", async (t) => {
		const { page, editor } = await openNear("Harbor");
		const typed = `Again\n${long}`;
		await paste(page, typed);
		const revisions = await count("revision");
		const hold = await holdProject(t);
		const watch = await loseBeforeCommit(page, "edit", hold);
		await save(page);
		const { pid, status } = await watch.lost;
		await editor.getByText(unconfirmed).waitFor();
		// Repeated events share the open question and prove nothing.
		await watch.reacted();
		for (let i = 0; i < 5; i++) await focus(page);
		assert.deepEqual(
			watch.asked.filter((x) => x === "settle" || x === "backup"),
			["settle"],
		);
		assert.equal(await editor.getByText(unconfirmed).count(), 1);
		await client`select pg_cancel_backend(${pid}::int)`;
		assert.equal(await status, 500);
		await hold.release();
		// The earlier advice is right after all, and the text can still be saved.
		await editor.getByText(near).waitFor();
		assert.equal(await editor.getByText(unconfirmed).count(), 0);
		assert.equal(await text(page).inputValue(), typed);
		assert.equal(await count("revision"), revisions);
		await save(page);
		await saved(page).waitFor();
		assert.equal(await count("revision"), revisions + 1);
	});

	await t.test("failed requests leave the size unconfirmed", async (t) => {
		const { page, editor } = await openNear("Tide");
		const hold = await holdProject(t);
		let offline = true;
		await page.route("**/planner", (route) =>
			offline && route.request().postDataJSON().action === "settle"
				? route.abort()
				: route.fallback(),
		);
		const watch = await loseBeforeCommit(page, "edit", hold);
		await save(page);
		const { status } = await watch.lost;
		await watch.reacted();
		await hold.release();
		assert.equal(await status, 200);
		// The save has ended, but this page has no proof of it. A reload keeps that.
		await editor.getByText(unconfirmed).waitFor();
		await page.reload();
		await page.getByText(unconfirmed).waitFor();
		assert.equal(await page.getByText(near).count(), 0);
		assert.ok(!watch.asked.includes("backup"));
		// The outcome is known on the next try, but reading the size fails.
		offline = false;
		await lose(page, "backup", false);
		const again = page.getByRole("button", { name: "Check again" });
		await again.click();
		await page.getByText("could not be checked").waitFor();
		assert.equal(await page.getByText(unconfirmed).count(), 0);
		await again.click();
		await advice(page).getByText(over).waitFor();
	});

	await t.test("a move commits after its response is lost", async (t) => {
		await nearLimit();
		const page = await open();
		await advice(page).getByText(near).waitFor();
		const moves = await count("order_change");
		const hold = await holdProject(t);
		const watch = await loseBeforeCommit(page, "move", hold);
		await page
			.getByRole("button", { name: /^Move .* up$/ })
			.nth(1)
			.click();
		const { status } = await watch.lost;
		await page.getByText("Failed to fetch").waitFor();
		await watch.reacted();
		await page.getByText(unconfirmed).waitFor();
		assert.equal(await advice(page).getByText(near).count(), 0);
		await hold.release();
		assert.equal(await status, 200);
		await advice(page).getByText(near).waitFor();
		assert.equal(await page.getByText(unconfirmed).count(), 0);
		assert.equal(await count("order_change"), moves + 1);
		assert.ok(!watch.asked.includes("move"));
	});

	await t.test("backup advice belongs to the open project", async (t) => {
		// A second web process with two projects. Its API calls are all stubbed.
		const port = String(Number(process.env.WEB_PORT ?? 3000) + 1);
		const [first, second] = [randomUUID(), randomUUID()];
		const web = spawn(
			process.execPath,
			[
				"node_modules/next/dist/bin/next",
				"start",
				"-H",
				"127.0.0.1",
				"-p",
				port,
			],
			{
				cwd: "apps/web",
				stdio: ["ignore", "ignore", "inherit"],
				env: {
					...process.env,
					NODE_ENV: "production",
					STUDIO_BOARDS: JSON.stringify(
						[first, second].map((project) => ({
							project,
							name: project,
							author: true,
							token: randomUUID(),
						})),
					),
				},
			},
		);
		const stopped = once(web, "exit");
		const page = await browser.newPage();
		t.after(async () => {
			await page.close();
			web.kill("SIGTERM");
			await stopped;
		});
		const url = `http://127.0.0.1:${port}`;
		for (let attempt = 0; ; attempt++) {
			if (await fetch(url).catch(() => null)) break;
			assert.ok(web.exitCode === null && attempt < 60, "Startup failed");
			await delay(500);
		}
		page.setDefaultTimeout(10000);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const settling = deferred<void>();
		const outcome = deferred<void>();
		let checks = 0;
		await page.route("**/planner", async (route) => {
			const { action, payload } = route.request().postDataJSON();
			if (action === "edit") return route.abort();
			if (action === "settle") {
				settling.resolve();
				await outcome.promise;
				return route.fulfill({ json: { settled: true } });
			}
			if (action === "sheet")
				return route.fulfill({
					json: { units: [], lines: [], draft: null, attempts: [] },
				});
			if (action === "read")
				return route.fulfill({
					json: {
						project: payload.project,
						axis: payload.axis,
						epoch: "1",
						version: "1",
						list: randomUUID(),
						name: "Main",
						items: [],
						gaps: [],
						excluded: {},
						lines: [],
						parents: [],
					},
				});
			checks++;
			if (payload.project === second) await held;
			await route.fulfill({
				json: { used: payload.project === second ? 0.8 : 0.9 },
			});
		});
		await page.goto(url);
		await page.getByText("uses 90% of the backup").waitFor();
		await page.getByLabel("Universe").selectOption(second);
		await page.getByText("uses 90% of the backup").waitFor({ state: "hidden" });
		// Requests made during a check share one more check.
		const before = checks;
		for (let i = 0; i < 5; i++)
			await page.evaluate(() => window.dispatchEvent(new Event("focus")));
		release();
		await page.getByText("uses 80% of the backup").waitFor();
		assert.ok(checks <= before + 1, `${checks - before} extra checks`);
		// An open question about one project does not hold up or reach the other.
		const project = page.getByLabel("Universe");
		await project.selectOption(first);
		await page.getByText("uses 90% of the backup").waitFor();
		await fill(page, "Gale", "Wind");
		await save(page);
		await settling.promise;
		await page.getByText(unconfirmed).waitFor();
		page.on("dialog", (d) => d.accept());
		await page.getByRole("button", { name: "Close" }).click();
		await project.selectOption(second);
		await page.getByText("uses 80% of the backup").waitFor();
		assert.equal(await page.getByText(unconfirmed).count(), 0);
		await project.selectOption(first);
		await page.getByText(unconfirmed).waitFor();
		assert.equal(await page.getByText("uses 90% of the backup").count(), 0);
		outcome.resolve();
		await page.getByText("uses 90% of the backup").waitFor();
		assert.equal(await page.getByText(unconfirmed).count(), 0);
	});
});
