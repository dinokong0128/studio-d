import { randomUUID as uuid } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fixture } from "./creative-fixture.ts";
import { manuscripts } from "./manuscript.ts";
import { planner } from "./planner.ts";
import { knowledge } from "./knowledge.ts";
import { importFile, locate } from "./imports.ts";
import { blobs, sha } from "./blobs.ts";
import { shotRequirements, type Shot } from "./context.ts";

export async function tideglass(t: TestContext, keepOpen = false) {
	const f = await fixture(t, undefined, keepOpen);
	const {
		scopes: [s],
		run,
	} = f;
	const root = await mkdtemp(join(tmpdir(), "tide-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const artifact = uuid(),
		unit = uuid(),
		continuity = uuid(),
		moment = uuid(),
		later = uuid(),
		entity = uuid(),
		portrait = uuid(),
		plot = uuid();
	const bytes = Buffer.from("At the lighthouse\nThe pier, years before.");
	const file = {
		command: uuid(),
		name: "light.txt",
		provider: "local-file" as const,
		account: "author",
		object: "light",
		version: "1",
		artifact,
		expected: null,
		bytes,
		sha256: sha(bytes),
		attachments: [
			{ label: "note", mime: "text/plain", bytes, digest: sha(bytes) },
		],
	};
	const image = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
		"base64",
	);
	const open = { kind: "unbounded" } as const;
	const statement = {
		authority: "owner",
		status: "asserted",
		start: open,
		end: open,
		evidence: null,
	} as const;
	const reference = {
		type: "reference",
		mime: "image/png",
		digest: sha(image),
	};
	const { span, revision, ref } = await run(s, async (tx) => {
		const p = await planner(tx, s, continuity),
			k = await knowledge(tx, s, continuity),
			repo = await manuscripts(tx, s);
		const revision = await importFile(tx, s, root, file);
		await repo.recordDecision(revision, "approve", null, "original");
		const span = await locate(tx, s, revision, 1, 4, "pier");
		await p.namespace(uuid(), "Tideglass", true);
		await p.kind("scene", "Scene");
		for (const id of [unit, plot]) {
			const plan = uuid();
			await repo.create(plan, "story_plan");
			const body = {
				title: id === unit ? "Pier" : "Return",
				synopsis: "A light",
				intent: "meeting",
				completion: "arrival",
			};
			const draft = await repo.propose(plan, "story_plan", body, null);
			await repo.recordDecision(
				draft.id,
				"approve",
				null,
				"outline",
				"story_plan",
			);
			await repo.propose(
				plan,
				"story_plan",
				{ ...body, synopsis: "Changed" },
				draft,
			);
			await p.unit(id, "scene", plan, id === plot ? null : artifact, null);
		}
		for (const axis of ["publication", "chronology", "work"] as const) {
			const list = uuid();
			await p.list(list, "main", axis);
			const [row] = await tx`select planner_epoch::text epoch from project`;
			await p.reorder(
				list,
				{ epoch: row.epoch, version: "0" },
				axis === "publication" ? [unit, plot] : [plot, unit],
			);
		}
		await k.anchor(moment, "early", "Before", 1, "exact");
		await k.anchor(later, "late", "After", 2, "exact");
		await k.dateUnit(unit, moment, later);
		const profile = uuid();
		await repo.create(profile, "entity_profile");
		await k.entity(entity, "person", "keeper", profile);
		await (await blobs(tx, s, root)).put(image, reference.digest);
		const values: (Record<string, string | number> & { type: string })[] = [
			reference,
			{ type: "style", direction: "ink" },
			{ type: "output", width: 512, height: 512, format: "png" },
			{ type: "note", text: "x".repeat(8000) },
		];
		const drafts = [];
		for (const value of values) {
			const id = value === reference ? portrait : uuid();
			await k.identify(id, {
				subject: { entity },
				predicate: value.type,
				object: null,
				unit: null,
			});
			const draft = await k.propose(id, { ...statement, value }, null);
			await repo.recordDecision(draft.id, "approve", null, "review", "claim");
			drafts.push(draft);
		}
		return { span, revision, ref: drafts[0] };
	});
	const shot: Shot = {
		id: uuid(),
		unit,
		continuity,
		moment,
		participants: [entity],
		location: null,
		intent: "keeper at pier",
		beats: ["arrival"],
		spans: [span],
		budget: 7000,
		needs: [
			{ entity, predicate: "note", kind: "fact", required: false },
			...(["reference", "style", "output"] as const).map((kind) => ({
				entity,
				predicate: kind,
				kind,
				required: true,
			})),
		],
	};
	const independent = {
		...shot,
		id: uuid(),
		participants: [],
		intent: "empty pier",
		needs: shot.needs.slice(2),
	};
	const decisions = await run(s, async (tx) => {
		const k = await knowledge(tx, s, continuity),
			repo = await manuscripts(tx, s);
		const approved = await repo.effective(artifact, "manuscript");
		const events = [];
		for (const spec of [shot, independent]) {
			const claim = uuid();
			await k.identify(claim, {
				subject: { unit },
				unit,
				predicate: `shot/${spec.id}`,
				object: null,
			});
			const policy = await k.propose(
				claim,
				{
					...statement,
					evidence: revision,
					value: shotRequirements(spec, approved?.event_id),
				},
				null,
			);
			const event = await repo.recordDecision(
				policy.id,
				"approve",
				null,
				"synthetic shot requirements",
				"claim",
			);
			events.push({ revision: policy.id, event });
		}
		return events;
	});
	return {
		...f,
		independent,
		decisions,
		s,
		root,
		shot,
		file,
		revision,
		image,
		reference,
		portrait,
		ref,
		later,
		statement,
		entity,
		plot,
	};
}
