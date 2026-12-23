// Run after the web build with pnpm test:browser. Needs Playwright's Chromium.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { chromium, type Page } from "playwright";
import { client } from "@studio/infrastructure";

const origin = `http://127.0.0.1:${process.env.WEB_PORT ?? 3000}`;

test("The chapter editor keeps typed text and never duplicates saved work", async (t) => {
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
	const browser = await chromium.launch();
	t.after(() => browser.close());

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
				return route.continue();
			armed = false;
			if (handled) await route.fetch();
			await route.abort();
		});
	}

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

	await t.test("a failed reload does not duplicate a new chapter", async () => {
		const page = await open();
		await fill(page, "Harbor", "Boats");
		await lose(page, "sheet", false);
		await save(page);
		await page.getByText("Close and reopen this chapter").waitFor();
		await text(page).fill("Boats return");
		await save(page);
		await page.getByText("Newer saved version").waitFor();
		await save(page);
		await saved(page).waitFor();
		const check = await open();
		await chapter(check, "Harbor").first().waitFor();
		assert.equal(await chapter(check, "Harbor").count(), 1);
		await edit(check, "Harbor");
		assert.equal(await text(check).inputValue(), "Boats return");
	});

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

	await t.test("backup advice stays current near the real limit", async () => {
		const setup = await open();
		const target = {
			project: await setup.getByLabel("Universe").inputValue(),
			unit: await setup
				.locator("[data-unit]")
				.first()
				.getAttribute("data-unit"),
		};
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
		const advice = (page: Page) => page.locator("main").getByRole("alert");
		const near = /uses 9\d% of the backup size limit/;
		const over = "too large to back up";
		const mine = await open();
		const theirs = await open();
		const idle = await open();
		for (const page of [mine, theirs, idle])
			await advice(page).getByText(near).waitFor();
		// The save commits, but its response never arrives.
		await mine.getByRole("button", { name: "New chapter" }).click();
		await mine.locator("input[name=title]").fill("Squall");
		// Longer than the saves above, so it must cross the limit.
		// Typing this much through the keyboard path is too slow.
		await text(mine).evaluate((area: HTMLTextAreaElement) => {
			area.value = '"Rain" \\\n'.repeat(15000);
			area.dispatchEvent(new Event("input", { bubbles: true }));
		});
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
		t.after(async () => {
			web.kill("SIGTERM");
			await stopped;
		});
		const url = `http://127.0.0.1:${port}`;
		for (let attempt = 0; ; attempt++) {
			if (await fetch(url).catch(() => null)) break;
			assert.ok(web.exitCode === null && attempt < 60, "Startup failed");
			await delay(500);
		}
		const page = await browser.newPage();
		page.setDefaultTimeout(10000);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let checks = 0;
		await page.route("**/planner", async (route) => {
			const { action, payload } = route.request().postDataJSON();
			if (action !== "backup") return route.fulfill({ status: 500 });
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
	});
});
