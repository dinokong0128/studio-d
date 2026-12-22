import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import test from "node:test";
import { fixture } from "./creative-fixture.ts";
import { manuscripts } from "./manuscript.ts";
import { planner } from "./planner.ts";
import { knowledge } from "./knowledge.ts";

test("DIN-87 temporal evidence and supersession", async (t) => {
	const {
		scopes: [a, b],
		run,
	} = await fixture(t);
	const c = uuid(),
		other = uuid(),
		profile = uuid(),
		entity = uuid(),
		unit = uuid(),
		text = uuid(),
		plan = uuid();
	const subject = { entity };
	const before = uuid(),
		at = uuid(),
		after = uuid(),
		unknown = uuid(),
		foreign = uuid();
	const open = { kind: "unbounded" } as const;
	const boundary = { kind: "anchor", anchor: at } as const;
	const owner = {
		start: open,
		end: open,
		authority: "owner",
		status: "asserted",
		value: "brass",
		evidence: null,
	} as const;
	const source = {
		account: "fixture",
		object: "atlas",
		version: "one",
		sha256: "b".repeat(64),
	};
	await run(a, async (tx) => {
		const p = await planner(tx, a, c),
			repo = await manuscripts(tx, a),
			k = await knowledge(tx, a, c);
		await p.namespace(uuid(), "Reed", true);
		await (await planner(tx, a, other)).namespace(uuid(), "Divergent", false);
		await (await knowledge(tx, a, other)).anchor(
			foreign,
			"foreign",
			"foreign",
			1,
			"exact",
		);
		await p.kind("beat", "Beat");
		await repo.create(plan, "story_plan");
		await repo.create(text);
		await p.unit(unit, "beat", plan, text, null);
		await repo.create(profile, "entity_profile");
		const pr = await repo.propose(
			profile,
			"entity_profile",
			{ name: "Vela", aliases: [], traits: {} },
			null,
		);
		await repo.recordDecision(
			pr.id,
			"approve",
			null,
			"identity",
			"entity_profile",
		);
		await k.entity(entity, "traveller", "vela", profile);
		await k.anchor(before, "first", "Early", -1, "exact");
		await k.anchor(at, "change", "Change", 0, "exact");
		await k.anchor(after, "last", "Late", 1, "exact");
		await k.anchor(unknown, "fog", "Fog", null, "unknown");
		await k.dateUnit(unit, before, after);
	});
	const identity = { subject, predicate: "badge", object: null, unit: null };
	const fact = (
		moment: string | null,
		scene: string | null = null,
		predicate = "badge",
	) =>
		run(a, async (tx) =>
			(await knowledge(tx, a, c)).fact(subject, predicate, scene, moment),
		);
	await t.test(
		"raw SQL cannot mint an invalid plan or attach foreign evidence",
		async () => {
			await assert.rejects(
				run(a, async (tx) => {
					const body = JSON.stringify({
						title: null,
						intent: "test",
						completion: "review",
						synopsis: "",
					});
					await tx`insert into revision(tenant_id,project_id,id,artifact_id,revision_no,kind,body,content_hash,created_by)
values(${a.tenant},${a.project},gen_random_uuid(),${plan},1,'story_plan',${body}::text::jsonb,
sha256(convert_to(${body}::text::jsonb::text,'UTF8')),${a.actor})`;
				}),
				{ code: "23514" },
			);
			await assert.rejects(
				run(a, async (tx) => {
					const repo = await manuscripts(tx, a),
						k = await knowledge(tx, a, c),
						id = uuid(),
						foreignProfile = uuid();
					await repo.create(foreignProfile, "entity_profile");
					await (await knowledge(tx, a, other)).entity(
						uuid(),
						"person",
						"another",
						foreignProfile,
					);
					const r = await repo.propose(
						foreignProfile,
						"entity_profile",
						{ name: "Other", aliases: [], traits: {} },
						null,
					);
					await k.identify(id, identity);
					await k.propose(id, { ...owner, evidence: r.id }, null);
				}),
				{ code: "23514" },
			);
		},
	);
	const early = uuid(),
		late = uuid();
	await run(a, async (tx) => {
		const k = await knowledge(tx, a, c),
			repo = await manuscripts(tx, a);
		for (const [id, body] of [
			[early, { ...owner, end: boundary }],
			[late, { ...owner, start: boundary, value: "glass" }],
		] as const) {
			await k.identify(id, identity);
			const r = await k.propose(id, body, null);
			await repo.recordDecision(r.id, "approve", null, "observed", "claim");
		}
	});
	await t.test(
		"half-open transition and missing or unsortable story time",
		async () => {
			assert.equal((await fact(before)).value, "brass");
			for (const moment of [at, after])
				assert.equal((await fact(moment)).value, "glass");
			for (const moment of [null, unknown, foreign])
				assert.equal((await fact(moment)).state, "unknown");
			await run(b, async (tx) =>
				assert.equal(
					(await (await knowledge(tx, b, c)).fact(subject, "badge", null, at))
						.evidence.length,
					0,
				),
			);
			for (const [anchor, code] of [
				[foreign, "23503"],
				[after, "23514"],
			] as const) {
				await assert.rejects(
					run(a, async (tx) => {
						const k = await knowledge(tx, a, c),
							id = uuid();
						await k.identify(id, identity);
						await k.propose(
							id,
							{ ...owner, start: { kind: "anchor", anchor }, end: boundary },
							null,
						);
					}),
					{ code },
				);
			}
		},
	);
	await t.test(
		"unapproved drafts, overlapping approvals, exact exception and frozen evidence",
		async () => {
			const pinned = (await fact(after)).evidence[0];
			const competing = uuid();
			const proposal = await run(a, async (tx) => {
				const k = await knowledge(tx, a, c);
				await k.identify(competing, identity);
				return k.propose(competing, owner, null);
			});
			assert.equal((await fact(after)).value, "glass");
			const event = await run(a, async (tx) =>
				(await manuscripts(tx, a)).recordDecision(
					proposal.id,
					"approve",
					null,
					"competing",
					"claim",
				),
			);
			assert.equal((await fact(after)).state, "conflict");
			await run(a, async (tx) => {
				const k = await knowledge(tx, a, c),
					repo = await manuscripts(tx, a),
					id = uuid();
				await k.identify(id, { ...identity, unit });
				const r = await k.propose(
					id,
					{ ...owner, authority: "exception", value: "ribbon" },
					null,
				);
				await repo.recordDecision(r.id, "approve", null, "scene", "claim");
			});
			assert.equal((await fact(null, unit)).value, "ribbon");
			assert.equal((await fact(after)).state, "conflict");
			await run(a, async (tx) => {
				const k = await knowledge(tx, a, c),
					repo = await manuscripts(tx, a);
				await repo.recordDecision(
					proposal.id,
					"revoke",
					event,
					"withdraw",
					"claim",
				);
				const r = await k.propose(
					late,
					{ ...owner, start: boundary, value: "stone" },
					{ id: pinned.revision, number: 1 },
				);
				await repo.recordDecision(r.id, "approve", null, "correct", "claim");
				assert.equal(
					(await k.pinned(pinned.revision, pinned.event))?.body.value,
					"glass",
				);
				assert.equal(
					(await k.pinned(pinned.revision, pinned.event))?.hash,
					pinned.hash,
				);
				assert.equal(await k.pinned(pinned.revision, event), null);
			});
			assert.equal((await fact(after)).value, "stone");
		},
	);
	await t.test(
		"canon needs opt-in and cannot override an applicable decision or unknown",
		async () => {
			await run(a, async (tx) => {
				const k = await knowledge(tx, a, c),
					repo = await manuscripts(tx, a);
				for (const predicate of ["badge", "coat"]) {
					const id = uuid();
					await k.identify(id, { ...identity, predicate });
					const r = await k.propose(
						id,
						{ ...owner, authority: "canon", value: "blue" },
						null,
						source,
					);
					await repo.recordDecision(r.id, "approve", null, "source", "claim");
				}
			});
			assert.equal((await fact(at, null, "coat")).state, "unknown");
			await run(a, async (tx) =>
				(await knowledge(tx, a, c)).canon(source.account, source.object, true),
			);
			assert.equal((await fact(at, null, "coat")).value, "blue");
			assert.equal((await fact(at)).value, "stone");
			await run(a, async (tx) => {
				const k = await knowledge(tx, a, c),
					id = uuid();
				await k.identify(id, { ...identity, predicate: "coat" });
				const r = await k.propose(
					id,
					{
						...owner,
						status: "unknown",
						value: null,
						start: { kind: "unknown" },
					},
					null,
				);
				await (await manuscripts(tx, a)).recordDecision(
					r.id,
					"approve",
					null,
					"gap",
					"claim",
				);
			});
			assert.equal((await fact(at, null, "coat")).state, "unknown");
		},
	);
	await t.test(
		"scene manuscript evidence requires both gates and rechecks withdrawal",
		async () => {
			const r = await run(a, async (tx) => {
				const repo = await manuscripts(tx, a),
					k = await knowledge(tx, a, c),
					id = uuid();
				const manuscript = await repo.draft(text, "Vela takes a ferry.", null);
				await k.identify(id, { ...identity, predicate: "vehicle", unit });
				const claim = await k.propose(
					id,
					{
						...owner,
						value: "ferry",
						authority: "manuscript",
						evidence: manuscript.id,
					},
					null,
				);
				await repo.recordDecision(claim.id, "approve", null, "check", "claim");
				return manuscript;
			});
			assert.equal((await fact(null, unit, "vehicle")).state, "unknown");
			const event = await run(a, async (tx) =>
				(await manuscripts(tx, a)).recordDecision(
					r.id,
					"approve",
					null,
					"scene",
				),
			);
			assert.equal((await fact(null, unit, "vehicle")).value, "ferry");
			assert.equal((await fact(null, null, "vehicle")).state, "unknown");
			await run(a, async (tx) =>
				(await manuscripts(tx, a)).recordDecision(
					r.id,
					"revoke",
					event,
					"correction",
				),
			);
			assert.equal((await fact(null, unit, "vehicle")).state, "unknown");
		},
	);
});
