import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { contexts, missedBeats } from "./context.ts";
import { tideglass } from "./tideglass.ts";
import { manuscripts } from "./manuscript.ts";
import { knowledge } from "./knowledge.ts";
import { blobs, sha } from "./blobs.ts";
import { importFile } from "./imports.ts";

test("DIN-79 scoped context", async (t) => {
	const {
		run,
		scopes,
		s,
		root,
		shot,
		reference,
		image,
		file,
		revision,
		portrait,
		ref,
		later,
		statement,
		entity,
	} = await tideglass(t);
	const id = uuid(),
		other = uuid(),
		independent = { ...shot, id: uuid(), needs: shot.needs.slice(2) };
	const check = (attempt = id) =>
		run(s, async (tx) => (await contexts(tx, s, root)).recheck(attempt));
	const preview = (input = shot) =>
		run(s, async (tx) => (await contexts(tx, s, root)).resolve(input));
	await t.test(
		"T07 budget, exact evidence, missed beats independent of selection",
		async () => {
			const result = await preview();
			assert.deepEqual(result.reasons, []);
			assert.deepEqual(result.omitted, ["note budget"]);
			assert.equal(result.manifest?.inputs[0].digest, reference.digest);
			assert.deepEqual(missedBeats(["arrival", "departure"], [shot]), [
				"departure",
			]);
			assert.match(
				(await preview({ ...shot, budget: 20 })).reasons.join(),
				/mandatory/,
			);
			assert.equal(
				(await preview({ ...shot, spans: [uuid()] })).manifest,
				null,
			);
			assert.equal((await preview({ ...shot, moment: uuid() })).manifest, null);
			const missing = {
				entity,
				predicate: "hat",
				kind: "reference" as const,
				required: true,
			};
			assert.deepEqual((await preview({ ...shot, needs: [missing] })).reasons, [
				"hat unknown",
			]);
			assert.ok(
				(await preview({ ...shot, needs: [{ ...missing, required: false }] }))
					.manifest,
			);
		},
	);
	await t.test(
		"immutable concurrent attempt and foreign project denial",
		async () => {
			const queue = () =>
				run(s, async (tx) => (await contexts(tx, s, root)).queue(id, shot));
			assert.equal(
				(await Promise.allSettled([queue(), queue()])).filter(
					(x) => x.status === "fulfilled",
				).length,
				1,
			);
			await run(s, async (tx) => {
				await (await contexts(tx, s, root)).queue(other, independent);
			});
			await assert.rejects(
				run(scopes[1], async (tx) =>
					(await contexts(tx, scopes[1], root)).history(id),
				),
				/Unavailable/,
			);
			assert.equal((await check()).interrupt, false);
		},
	);
	await t.test("corruption interrupts only dependent attempt", async () => {
		await writeFile(join(root, s.tenant, s.project, reference.digest), "bad");
		assert.deepEqual((await check()).reasons, ["reference bytes unavailable"]);
		assert.equal((await check(other)).interrupt, false);
		await run(s, async (tx) =>
			(await blobs(tx, s, root)).put(image, reference.digest, true),
		);
	});
	await t.test(
		"later event and draft preserve flashback, correction interrupts with stable notice",
		async () => {
			const next = await run(s, async (tx) => {
				const k = await knowledge(tx, s, shot.continuity),
					repo = await manuscripts(tx, s);
				const late = uuid();
				await k.identify(late, {
					subject: { entity },
					predicate: "reference",
					object: null,
					unit: null,
				});
				const claim = await k.propose(
					late,
					{
						...statement,
						start: { kind: "anchor", anchor: later },
						value: { ...reference, mime: "image/jpeg" },
					},
					null,
				);
				await repo.recordDecision(claim.id, "approve", null, "later", "claim");
				const bytes = Buffer.from("Revised\nThe pier, years before.");
				await importFile(tx, s, root, {
					...file,
					bytes,
					sha256: sha(bytes),
					command: uuid(),
					version: "2",
					expected: revision,
				});
				return k.propose(portrait, { ...statement, value: reference }, ref);
			});
			assert.equal((await check()).interrupt, false);
			assert.deepEqual((await preview({ ...shot, moment: later })).reasons, [
				"reference conflict",
			]);
			await run(s, async (tx) =>
				(await manuscripts(tx, s)).recordDecision(
					next.id,
					"approve",
					null,
					"correction",
					"claim",
				),
			);
			const notice = await check();
			assert.equal(notice.notify, true);
			assert.deepEqual(notice.reasons, ["reference version changed"]);
			assert.deepEqual(await check(), notice);
			assert.equal((await check(other)).interrupt, false);
			const old = await run(s, async (tx) =>
				(await contexts(tx, s, root)).history(id),
			);
			assert.equal(
				(old.inputs[0].evidence[0] as { revision: string }).revision,
				ref.id,
			);
		},
	);

	await t.test(
		"canon opt-in, scoped exception and exact manuscript correction",
		async () => {
			const predicate = "weather";
			const weather = {
				...shot,
				needs: [{ entity, predicate, kind: "fact" as const, required: true }],
			};
			const origin = {
				account: "tide",
				object: "atlas",
				version: "1",
				sha256: sha(image),
			};
			async function decide(exception: boolean) {
				await run(s, async (tx) => {
					const k = await knowledge(tx, s, shot.continuity),
						repo = await manuscripts(tx, s),
						claim = uuid();
					await k.identify(claim, {
						subject: { entity },
						predicate,
						unit: exception ? shot.unit : null,
						object: null,
					});
					const d = await k.propose(
						claim,
						{
							...statement,
							authority: exception ? "exception" : "canon",
							value: exception ? "fog" : "sun",
						},
						null,
						exception ? undefined : origin,
					);
					await repo.recordDecision(d.id, "approve", null, "weather", "claim");
				});
			}
			await decide(false);
			assert.deepEqual((await preview(weather)).reasons, ["weather unknown"]);
			await run(s, async (tx) =>
				(await knowledge(tx, s, shot.continuity)).canon(
					origin.account,
					origin.object,
					true,
				),
			);
			assert.ok((await preview(weather)).manifest);
			await decide(true);
			const result = await preview(weather);
			assert.match(JSON.stringify(result.manifest?.inputs), /fog/);
			await run(s, async (tx) => {
				const [head] =
					await tx`select id from revision where artifact_id=${file.artifact} and revision_no=2`;
				await (await manuscripts(tx, s)).recordDecision(
					head.id,
					"approve",
					null,
					"changed source",
				);
			});
			assert.deepEqual((await check(other)).reasons, ["source span changed"]);
		},
	);
});
