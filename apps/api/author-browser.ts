// Run after the web build with pnpm test:browser. Needs Playwright's Chromium.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
});
