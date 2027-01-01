// Run after the web build with pnpm test:browser. Needs Playwright's Chromium.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { chromium } from "playwright";
import { client } from "@studio/infrastructure";
const origin = `http://127.0.0.1:${process.env.WEB_PORT ?? 3000}`;

test("Review a blocked artwork plan and recover the synthetic result", async (t) => {
	// Closed first, because the web server waits for open pages before it stops.
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const temp = await mkdtemp(join(tmpdir(), "studio-browser-"));
	const root = join(temp, "project");
	const app = spawn(
		process.execPath,
		["apps/api/author-workspace.ts", "create", root, "Rain Atlas"],
		{
			env: { ...process.env, STUDIO_ARTWORK: "synthetic" },
			stdio: ["ignore", "ignore", "inherit"],
		},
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

	const context = await browser.newContext({
		viewport: { width: 1280, height: 900 },
	});
	const page = await context.newPage();
	page.setDefaultTimeout(20000);
	page.on("dialog", (d) => d.accept());
	page.on("pageerror", (e) => console.error(e.message));
	const button = (name: string) =>
		page.getByRole("button", { name, exact: true });
	const click = async (name: string) => {
		await button(name).click();
	};
	const capture = async (name: string) => {
		if (process.env.STUDIO_EVIDENCE)
			await page.screenshot({
				path: join(process.env.STUDIO_EVIDENCE, `${name}.png`),
			});
	};
	try {
		await page.goto(origin);
		await click("New chapter");
		await page.locator("input[name=title]").fill("A light on the pier");
		await page
			.locator("textarea[name=text]")
			.fill(
				"At dusk the keeper lit the lantern.\nAbove the pier, a heron circled.",
			);
		await click("Save draft");
		await click("Approve saved version");
		await button("Artwork Studio").focus();
		await page.keyboard.press("Enter");
		for (const [kind, name] of [
			["style", "Harbor ink"],
			["output", "Square"],
			["reference", "Keeper"],
		]) {
			await click(`+ New ${kind}`);
			await page.getByLabel("Profile name").fill(name);
			if (kind === "style")
				await page.getByLabel("Art direction").fill("Blue ink on ivory");
			await click("Save profile");
		}
		await click("Add shot");
		const intent = page.getByLabel("Shot intent");
		await intent.fill("Changed while offline");
		await page.getByLabel(/Keeper · missing/).check();
		// A never arrives. B commits but loses its response. Lose both
		// readbacks, then retry A. Only stored B should dismiss the form.
		const submitted: string[] = [];
		let offline = false;
		await page.route("**/planner", async (route) => {
			const body = route.request().postDataJSON();
			if (body.action === "studio") {
				if (body.payload.action.kind === "shot") {
					submitted.push(body.payload.action.shot);
					if (submitted.length === 1) {
						offline = true;
						return route.abort();
					}
					if (submitted.length === 2) {
						const response = await route.fetch();
						assert.equal(response.status(), 200);
						offline = true;
						return route.abort();
					}
				}
				if (offline && body.payload.action.kind === "read")
					return route.abort();
			}
			return route.continue();
		});
		await click("Approve shot requirements");
		const unconfirmed = page.getByText(/Could not verify this save/);
		await unconfirmed.waitFor();
		await intent.fill("Keeper raises the lantern");
		await click("Approve shot requirements");
		await unconfirmed.waitFor();
		assert.equal(await intent.inputValue(), "Keeper raises the lantern");
		offline = false;
		await intent.fill("Changed while offline");
		await click("Approve shot requirements");
		const mismatch = page.getByText(/Your later changes were not applied/);
		await mismatch.waitFor();
		assert.equal(await intent.inputValue(), "Changed while offline");
		await intent.fill("Keeper raises the lantern");
		const paragraph = page.getByLabel("Source paragraph");
		await paragraph.selectOption("1");
		await click("Approve shot requirements");
		await mismatch.waitFor();
		assert.equal(await paragraph.inputValue(), "1");
		await paragraph.selectOption("0");
		const keeper = page.getByLabel(/Keeper · missing/);
		await keeper.uncheck();
		await click("Approve shot requirements");
		await mismatch.waitFor();
		assert.equal(await keeper.isChecked(), false);
		await keeper.check();
		await click("Approve shot requirements");
		await button("Repair Keeper").first().waitFor();
		assert.equal(submitted.length, 6);
		assert.equal(new Set(submitted).size, 1);
		await page.getByText("Shot plan · 0 of 1 current").waitFor();
		await page.unroute("**/planner");
		await capture("blocked");
		await click("Repair Keeper");
		const png = await page.evaluate(() => {
			const c = document.createElement("canvas");
			c.width = c.height = 128;
			const g = c.getContext("2d");
			if (!g) throw Error();
			g.fillStyle = "#174d55";
			g.fillRect(0, 0, 128, 128);
			g.fillStyle = "#ffd377";
			g.beginPath();
			g.arc(64, 64, 37, 0, Math.PI * 2);
			g.fill();
			g.fillStyle = "#174d55";
			g.font = "bold 38px sans-serif";
			g.fillText("K", 50, 77);
			return c.toDataURL().split(",")[1];
		});
		await page.locator("input[type=file]").setInputFiles({
			name: "keeper.png",
			mimeType: "image/png",
			buffer: Buffer.from(png, "base64"),
		});
		await click("Approve new revision");
		await click("Pin reviewed evidence");
		const img = page.getByAltText("Keeper", { exact: true });
		await img.waitFor();
		await img.evaluate((e) => (e as HTMLImageElement).decode());
		assert.equal(
			await img.evaluate((e) => (e as HTMLImageElement).naturalWidth),
			128,
		);
		const other = await page.context().newPage();
		other.setDefaultTimeout(20000);
		await other.goto(origin);
		await other.getByRole("button", { name: "Edit chapter" }).click();
		await other.getByRole("button", { name: "Artwork Studio" }).click();
		await other.getByRole("button", { name: "Inspect Harbor ink" }).click();
		await other.getByLabel("Art direction").fill("Unsaved charcoal");
		await click("Inspect Harbor ink");
		await page
			.getByLabel("Art direction")
			.fill("Deep blue ink, warm amber light");
		await click("Approve new revision");
		await page.getByText("style version changed").waitFor();
		await other.getByRole("button", { name: "Approve new revision" }).click();
		await other
			.getByText(/evidence changed, or this request conflicts/)
			.waitFor();
		assert.equal(
			await other.getByLabel("Art direction").inputValue(),
			"Unsaved charcoal",
		);
		await other.close();
		await click("Pin reviewed evidence");
		await click("Prepare proposal");
		await button("Approve 1 of 1 shots").waitFor();
		await page.locator(".frame").scrollIntoViewIfNeeded();
		await capture("desktop");
		await page.setViewportSize({ width: 390, height: 844 });
		const room = page.locator(".artRoom");
		assert.ok(
			await room.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
		);
		await page
			.locator(".frame")
			.evaluate((el) => el.scrollIntoView({ block: "start" }));
		await capture("narrow");
		await click("Approve 1 of 1 shots");
		await click("Grant 10 SIM and start");
		await page.getByText(/7 SIM spent/).waitFor();
		await page.reload();
		await page.getByText(/7 SIM spent/).waitFor();
		await page
			.getByAltText("Synthetic candidate", { exact: true })
			.waitFor({ timeout: 40000 });
		await page.locator(".review").evaluate((el) => el.scrollIntoView());
		await capture("result");
		await page.getByText("Correct lettering", { exact: true }).click();
		const preview = page.getByLabel(/Chat preview for/);
		await preview.fill("fix it");
		await click("Preview instruction");
		await page.getByText(/Specify one speaker/).waitFor();
		assert.equal(await button("Create lettering revision").isDisabled(), true);
		await preview.fill("Letter Keeper: Light the way!");
		await click("Preview instruction");
		assert.equal(
			await page.getByLabel("Balloon text").inputValue(),
			"Light the way!",
		);
		let letters = 0;
		await page.route("**/planner", async (route) => {
			const body = route.request().postDataJSON();
			if (body.payload?.action?.input?.kind !== "letter")
				return route.continue();
			letters++;
			const response = await route.fetch();
			assert.equal(response.status(), 200);
			return route.abort();
		});
		await click("Create lettering revision");
		await page.getByText(/Could not confirm/).waitFor();
		await page.reload();
		await page.getByText(/protected pixels verified/).waitFor();
		assert.equal(letters, 1);
		await page.unroute("**/planner");
		await page.getByAltText("Revision 2", { exact: true }).waitFor();
		await page.getByAltText("Revision 1", { exact: true }).waitFor();
		await page
			.locator(".pair")
			.evaluate((el) => el.scrollIntoView({ block: "center" }));
		await capture("compare");
		assert.ok(
			await room.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
		);
		await page.getByLabel(/Linked zoom/).focus();
		await page.keyboard.press("ArrowRight");
		await page.getByLabel("Inspect revision").selectOption({ index: 0 });
		await page.reload();
		await page.getByText("Viewing · r1", { exact: true }).waitFor();
		assert.equal(await page.getByLabel(/Linked zoom/).inputValue(), "1.5");
		await page.getByLabel("Inspect revision").selectOption({ index: 1 });
		await click("Select this revision");
		await click("Approve ordered artwork");
		await click("Archive to private local folder");
		await page
			.locator(".production")
			.getByText("Archived · verified")
			.waitFor();
		await page.reload();
		await page.getByText(/1\/1 finals verified/).waitFor();
		await page
			.locator(".production strong")
			.evaluate((el) => el.scrollIntoView({ block: "center" }));
		await capture("archive");

		// A ready shot has immutable pins. Simulate a readback with a different
		// reference revision, then let the real stored evidence confirm the save.
		await click("Add shot");
		await intent.fill("  Keeper at dusk  ");
		await page.getByLabel(/Keeper · v1/).check();
		let pinned = "";
		let altered = false;
		await page.route("**/planner", async (route) => {
			const body = route.request().postDataJSON();
			if (body.action !== "studio") return route.continue();
			const action = body.payload.action;
			if (action.kind === "shot" && !pinned) {
				pinned = action.shot;
				assert.notEqual(pinned, submitted[0]);
				const response = await route.fetch();
				assert.equal(response.status(), 200);
				return route.abort();
			}
			if (action.kind === "read" && pinned && !altered) {
				const response = await route.fetch();
				const json = await response.json();
				const shot = json.shots.find((x: { id: string }) => x.id === pinned);
				const ref = shot.inputs.find(
					(x: { kind: string }) => x.kind === "reference",
				);
				ref.revision = crypto.randomUUID();
				altered = true;
				return route.fulfill({ response, json });
			}
			return route.continue();
		});
		await click("Approve shot requirements");
		await mismatch.waitFor();
		assert.equal(await intent.inputValue(), "  Keeper at dusk  ");
		await click("Approve shot requirements");
		await page.getByText(/Shot already saved/).waitFor();
		await page.getByText("Shot plan · 2 of 2 current").waitFor();
		await page.unroute("**/planner");

		// Retiring an empty identity is a deliberate, separate owner decision.
		await click("+ New reference");
		await page.getByLabel("Profile name").fill("Stand-in");
		await click("Save profile");
		await click("Add shot");
		await intent.fill("At the railing");
		await page.getByLabel(/Stand-in · missing/).check();
		await click("Approve shot requirements");
		await click("Repair Stand-in");
		await page.getByText("Used by 1 active shot").waitFor();
		await page.getByText(/A light on the pier · At the railing/).waitFor();
		const retire = page.getByText("Retire missing identity");
		await retire.focus();
		await retire.press("Enter");
		const confirm = button("Confirm retirement of Stand-in");
		await confirm.focus();
		await page.waitForFunction(
			() =>
				document.activeElement?.textContent?.trim() ===
				"Confirm retirement of Stand-in",
		);
		// Let any deferred heading-focus callback finish before relying on
		// the actual active element, rather than refocusing during keypress.
		await page.evaluate(
			() =>
				new Promise<void>((resolve) =>
					requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
				),
		);
		assert.ok(await confirm.evaluate((el) => el === document.activeElement));
		await page.keyboard.press("Enter");
		await page.getByText("Retired identity · Stand-in").waitFor();
		await page.reload();
		await page.getByText("Retired identity · Stand-in").waitFor();
		assert.equal(await button("Stand-in · missing").count(), 0);
		await click("Add shot");
		await intent.waitFor();
		assert.equal(await page.getByLabel(/Stand-in · missing/).count(), 0);
		await click("← Return to plan");
		const select = page.getByLabel("Replace Stand-in in this shot");
		await select.selectOption({ label: "Keeper · v1" });
		assert.ok(
			await room.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
		);
		await select.evaluate((el) => el.scrollIntoView({ block: "center" }));
		await capture("replacement");
		await click("Approve replacement");
		await click("Pin reviewed evidence");
		await page.getByText("Shot plan · 3 of 3 current").waitFor();
		await page.getByText(/7 SIM spent/).waitFor();
		await page.getByAltText("Synthetic candidate", { exact: true }).waitFor();
	} catch (e) {
		await capture("failure");
		console.error((await page.locator("body").innerText()).slice(-1100));
		throw e;
	}
});
