import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { blobs, sha } from "./blobs.ts";
import { contexts } from "./context.ts";
import { knowledge } from "./knowledge.ts";
import { manuscripts } from "./manuscript.ts";
import { offlineHandoff } from "./offline-context.ts";
import {
	FakeAdapter,
	type Assignment,
	type Simulation,
} from "./offline-provider.ts";
import { tideglass } from "./tideglass.ts";

test("offline sealed context to proposal", async (t) => {
	const {
		run,
		s,
		scopes,
		root,
		shot,
		independent,
		reference,
		ref,
		portrait,
		statement,
		image,
		revision,
	} = await tideglass(t);
	const id = uuid(),
		other = uuid();
	const selection = {
		route: "compact",
		account: "synthetic",
		mask: false,
		omit: [],
	};
	const plan: Assignment["work"] = {
		role: "planner",
		operation: "generateStructured",
		schema: "plan/1",
	};
	const issue = (context: string, work: Assignment["work"] = plan) =>
		run(s, (tx) => offlineHandoff(tx, s, root, context, work, selection));
	const fake = new FakeAdapter();
	await run(s, async (tx) => {
		const ctx = await contexts(tx, s, root);
		assert.ok((await ctx.queue(id, shot)).manifest);
		assert.ok((await ctx.queue(other, independent)).manifest);
	});
	const primary = await issue(id),
		unrelated = await issue(other);
	const execute = (
		job = primary,
		submitted = job.assignment,
		injection?: Simulation,
	) => run(s, (tx) => job.execute(tx, s, submitted, fake, injection));
	const state = () =>
		run(s, async (tx) =>
			Array.from(
				await tx`select (select count(*) from revision) revisions,(select count(*) from approval_event) approvals,(select count(*) from shot_attempt) attempts,(select planner_epoch from project) epoch`,
			),
		);
	const before = await state();
	await t.test(
		"wrong actor, tenant, project, role, task or evidence cannot call",
		async () => {
			for (const patch of [
				{ actor: uuid() },
				{ tenant: uuid() },
				{ project: uuid() },
				{ task: uuid() },
				{ attempt: uuid() },
				{ context: other },
				{ manifest: sha("fake") },
				{ work: { ...plan, schema: "vision/1" } },
				{ work: { ...plan, role: "renderer" } },
				{ authority: "approve" },
				{ selection: { ...selection, route: "wide" } },
			]) {
				const result = await execute(primary, {
					...primary.assignment,
					...patch,
				} as Assignment);
				assert.equal(result.status, "blocked");
			}
			await assert.rejects(
				run(scopes[1], (tx) =>
					offlineHandoff(tx, scopes[1], root, id, plan, selection),
				),
				/Unavailable/,
			);
			assert.equal(fake.calls.length, 0);
		},
	);
	await t.test(
		"exact approved citation, direct bytes and one proposal only",
		async () => {
			const result = await execute();
			assert.equal(result.status, "proposal");
			assert.deepEqual(fake.calls, [result.digest]);
			assert.equal(result.output.schema, "plan/1");
			assert.equal(result.output.shots[0].source.revision, revision);
			assert.equal(result.output.shots[0].source.span, shot.spans[0]);
			assert.equal(result.request.references[0].pin.revision, ref.id);
			assert.equal(result.request.references[0].digest, sha(image));
			assert.deepEqual(result.request.context.omitted, ["note budget"]);
			const preview = await execute(
				await issue(id, {
					role: "renderer",
					operation: "renderImage",
					schema: "preview/1",
				}),
			);
			assert.equal(preview.status, "preview");
			assert.deepEqual(preview.images, [image]);
			assert.equal(fake.calls.length, 1);
			for (const injection of [
				{ json: "{" },
				{ failure: "refusal" },
				{ failure: "truncated" },
				{ failure: "unknown" },
			] as const) {
				const count: number = fake.calls.length;
				assert.equal(
					(await execute(primary, primary.assignment, injection)).status,
					"blocked",
				);
				assert.equal(fake.calls.length, count + 1);
			}
			assert.deepEqual(await state(), before);
		},
	);
	await t.test(
		"review uses exact candidate bytes and grants no approval",
		async () => {
			const candidate = {
				id: uuid(),
				revision: uuid(),
				digest: reference.digest,
			};
			const work = {
				role: "reviewer",
				operation: "inspectImage",
				schema: "vision/1",
				candidate,
			} as const;
			const review = await issue(other, work);
			const count: number = fake.calls.length;
			assert.equal(
				(
					await execute(review, {
						...review.assignment,
						work: { ...work, candidate: { ...candidate, id: uuid() } },
					})
				).status,
				"blocked",
			);
			const missing = await issue(other, {
				...work,
				candidate: { ...candidate, digest: sha("missing") },
			});
			assert.equal((await execute(missing)).status, "blocked");
			assert.equal(fake.calls.length, count);
			const result = await execute(review);
			assert.equal(result.status, "proposal");
			assert.equal(result.output.schema, "vision/1");
			assert.deepEqual(result.output.candidate, candidate);
			assert.deepEqual(result.request.references, []);
			assert.deepEqual(await state(), before);
		},
	);
	await t.test(
		"corruption isolates dependents and verified repair resumes",
		async () => {
			const count: number = fake.calls.length;
			await writeFile(
				join(root, s.tenant, s.project, reference.digest),
				Buffer.alloc(image.length),
			);
			assert.equal((await execute()).status, "blocked");
			assert.equal(fake.calls.length, count);
			assert.equal((await execute(unrelated)).status, "proposal");
			await run(s, async (tx) =>
				(await blobs(tx, s, root)).put(image, reference.digest, true),
			);
			assert.equal((await execute()).status, "proposal");
		},
	);
	await t.test(
		"a concurrent approval fences the reader even for identical bytes",
		async () => {
			const count: number = fake.calls.length;
			let started!: (pid: number) => void;
			const ready = new Promise<number>((resolve) => {
				started = resolve;
			});
			let pending: ReturnType<typeof execute> | undefined;
			await run(s, async (tx) => {
				const k = await knowledge(tx, s, shot.continuity);
				const next = await k.propose(
					portrait,
					{ ...statement, value: reference },
					ref,
				);
				await (await manuscripts(tx, s)).recordDecision(
					next.id,
					"approve",
					null,
					"correction",
					"claim",
				);
				pending = run(s, async (reader) => {
					const [session] = await reader`select pg_backend_pid() pid`;
					started(session.pid);
					return primary.execute(reader, s, primary.assignment, fake);
				});
				const pid = await ready;
				const until = Date.now() + 2000;
				for (;;) {
					const [wait] =
						await tx`select pg_backend_pid()=any(pg_blocking_pids(${pid}::int)) blocked`;
					if (wait.blocked) break;
					assert.ok(
						Date.now() < until,
						"reader did not reach the project fence",
					);
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			});
			const result = await pending;
			assert.equal(result?.status, "blocked");
			assert.equal(result.error, "stale");
			assert.equal(fake.calls.length, count);
			assert.equal((await execute(unrelated)).status, "proposal");
		},
	);
});
