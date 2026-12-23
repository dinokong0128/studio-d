import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import test from "node:test";
import { sha } from "./blobs.ts";
import {
	FakeAdapter,
	simulate,
	type Assignment,
	type Material,
} from "./offline-provider.ts";

const bytes = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const digest = sha(bytes);
const pin = () => ({ revision: uuid(), event: uuid(), hash: sha(uuid()) });
function fixture(count = 1) {
	const task: Assignment = {
		version: "offline/1",
		authority: "propose-only",
		tenant: uuid(),
		project: uuid(),
		actor: uuid(),
		continuity: uuid(),
		task: uuid(),
		context: uuid(),
		attempt: uuid(),
		manifest: sha(uuid()),
		requirements: pin(),
		work: {
			role: "planner",
			operation: "generateStructured",
			schema: "plan/1",
		},
		selection: {
			route: "compact",
			account: "synthetic",
			mask: false,
			omit: [],
		},
	};
	const input: Material = {
		intent: "Pier",
		sources: [{ ...pin(), span: uuid(), quote: "pier" }],
		preserve: ["ink"],
		constraints: [],
		omitted: [],
		output: { width: 512, height: 512, format: "png" },
		references: Array.from({ length: count }, () => ({
			entity: uuid(),
			pin: pin(),
			role: "participant",
			predicate: "portrait",
			required: true,
			digest,
			mime: "image/png",
			bytes,
		})),
	};
	return { task, input };
}
test("offline capability checks fail closed, explicit optional omission and independent route compilation", () => {
	const { task, input } = fixture(6);
	task.work = {
		role: "renderer",
		operation: "renderImage",
		schema: "preview/1",
	};
	const sixth = input.references[5];
	assert.deepEqual(simulate(task, input), {
		status: "blocked",
		calls: 0,
		error: "capacity",
	});
	task.selection.omit = [sixth.pin.revision];
	assert.equal(simulate(task, input).status, "blocked");
	sixth.required = false;
	const compact = simulate(task, input);
	assert.equal(compact.status, "preview");
	assert.equal(compact.calls, 0);
	assert.equal(compact.images.length, 5);
	assert.deepEqual(compact.request.omitted[0].binding.pin, sixth.pin);
	compact.images[0].fill(0);
	sixth.required = true;
	task.selection = { ...task.selection, route: "wide", omit: [] };
	const wide = simulate(task, input);
	assert.equal(wide.status, "preview");
	assert.equal(wide.request.model, "wide/1");
	assert.deepEqual(
		wide.request.references.map((r) => r.pin),
		input.references.map((r) => r.pin),
	);
	assert.deepEqual(wide.images.map(sha), Array(6).fill(digest));
	assert.notEqual(wide.digest, compact.digest);
	assert.equal(simulate(task, input).status, "preview");
});
test("offline denial never calls the adapter", () => {
	const { task, input } = fixture();
	for (const patch of [
		{ account: "unknown" },
		{ route: "unknown" },
		{ mask: true },
		{ omit: [uuid()] },
	]) {
		const result = simulate(
			{ ...task, selection: { ...task.selection, ...patch } },
			input,
		);
		assert.equal(result.status, "blocked");
		assert.equal(result.calls, 0);
	}
	for (const patch of [{ width: 123, height: 123 }, { height: 1024 }]) {
		assert.equal(
			simulate(task, { ...input, output: { ...input.output, ...patch } }).calls,
			0,
		);
	}
	for (const patch of [
		{ operation: "editImage" },
		{ schema: "vision/1" },
		{ role: "owner" },
		{ grant: true },
	]) {
		assert.equal(
			simulate(
				{ ...task, work: { ...task.work, ...patch } } as Assignment,
				input,
			).calls,
			0,
		);
	}
	const r = input.references[0];
	r.bytes = Buffer.from("wrong");
	assert.equal(simulate(task, input).calls, 0);
	r.bytes = Buffer.concat([bytes, Buffer.alloc(1048576)]);
	r.digest = sha(r.bytes);
	assert.equal(simulate(task, input).calls, 0);
});
test("offline strict planning and normalized one-call failures", () => {
	const { task, input } = fixture();
	const good = simulate(task, input);
	assert.equal(good.status, "proposal");
	assert.equal(good.output.schema, "plan/1");
	const shot = good.output.shots[0];
	const request = good.digest;
	for (const patch of [
		{ approve: true },
		{ references: [] },
		{ references: [pin()] },
		{ source: { ...shot.source, span: uuid() } },
		{ source: { ...shot.source, event: uuid() } },
	]) {
		const json: string = JSON.stringify({
			request,
			output: { ...good.output, shots: [{ ...shot, ...patch }] },
		});
		assert.equal(simulate(task, input, { json }).status, "blocked");
	}
	for (const json of [
		"{",
		"null",
		JSON.stringify({ request, output: good.output, extra: 1 }),
		JSON.stringify({ request: sha("different"), output: good.output }),
	]) {
		assert.equal(simulate(task, input, { json }).status, "blocked");
	}
	for (const failure of [
		"refusal",
		"truncated",
		"technical",
		"unknown",
	] as const) {
		const result = simulate(task, input, { failure });
		assert.equal(result.status, "blocked");
		assert.equal(result.error, failure);
		assert.equal(result.calls, 1);
	}
});
test("offline vision binds candidate, evidence and attempt exactly", () => {
	const { task, input } = fixture();
	task.work = {
		role: "reviewer",
		operation: "inspectImage",
		schema: "vision/1",
		candidate: { id: uuid(), revision: uuid(), digest },
	};
	assert.equal(simulate(task, input).calls, 0);
	input.candidateBytes = bytes;
	const good = simulate(task, input);
	assert.equal(good.status, "proposal");
	assert.equal(good.output.schema, "vision/1");
	const finding = {
		severity: "concern",
		detail: "Check silhouette",
		reference: input.references[0].pin,
	};
	const submit = (patch: object) =>
		simulate(task, input, {
			json: JSON.stringify({
				request: good.digest,
				output: { ...good.output, ...patch },
			}),
		});
	assert.equal(submit({ findings: [finding] }).status, "proposal");
	for (const patch of [
		{ candidate: { ...good.output.candidate, revision: uuid() } },
		{ findings: [{ ...finding, reference: pin() }] },
		{ findings: [{ ...finding, approved: true }] },
		{ approved: true },
		{ source: { ...good.output.source, hash: sha("wrong") } },
	]) {
		assert.equal(submit(patch).status, "blocked");
	}
	task.attempt = uuid();
	assert.equal(submit({}).status, "blocked");
});

test("offline alternate requires explicit selection and counts the candidate separately", () => {
	const { task, input } = fixture(6);
	const fake = new FakeAdapter();
	const invoke = () => simulate(task, input, undefined, fake);
	assert.equal(invoke().status, "blocked");
	assert.deepEqual(fake.calls, []);
	task.selection.route = "wide";
	task.attempt = uuid();
	const proposal = invoke();
	assert.equal(proposal.status, "proposal");
	assert.equal(proposal.request.references.length, 6);
	assert.deepEqual(fake.calls, [proposal.digest]);
	task.work = {
		role: "reviewer",
		operation: "inspectImage",
		schema: "vision/1",
		candidate: { id: uuid(), revision: uuid(), digest },
	};
	task.attempt = uuid();
	task.selection.route = "compact";
	input.references.pop();
	input.candidateBytes = bytes;
	assert.equal(invoke().status, "blocked");
	const last = input.references[4];
	last.required = false;
	task.selection.omit = [last.pin.revision];
	input.candidateBytes = Buffer.alloc(bytes.length);
	assert.equal(invoke().status, "blocked");
	assert.deepEqual(fake.calls, [proposal.digest]);
	input.candidateBytes = bytes;
	const review = invoke();
	assert.equal(review.status, "proposal");
	assert.equal(review.request.references.length, 4);
	assert.deepEqual(fake.calls, [proposal.digest, review.digest]);
});

test("sealed text is preserved exactly while request and response bytes are bounded", () => {
	const { task, input } = fixture();
	input.intent = "長".repeat(2500);
	input.preserve = ["  beat  ", "a".repeat(4096)];
	input.sources[0].quote = " pier ";
	input.sources.push({ ...input.sources[0], span: uuid(), quote: " " });
	const result = simulate(task, input);
	assert.equal(result.status, "proposal");
	assert.deepEqual(result.request.context.sources, input.sources);
	assert.equal(result.request.context.intent, input.intent);
	assert.deepEqual(result.request.context.preserve, input.preserve);
	const response = JSON.stringify({
		request: result.digest,
		output: result.output,
	});
	const exact = response + " ".repeat(65536 - Buffer.byteLength(response));
	assert.equal(simulate(task, input, { json: exact }).status, "proposal");
	assert.equal(simulate(task, input, { json: exact + " " }).status, "blocked");
	input.sources[0].quote = "長".repeat(22000);
	assert.deepEqual(simulate(task, input), {
		status: "blocked",
		calls: 0,
		error: "capacity",
	});
});
test("aggregate bytes, dimensions and unsupported output are distinct gates", () => {
	const { task, input } = fixture(5);
	input.output.format = "jpeg";
	assert.deepEqual(simulate(task, input), {
		status: "blocked",
		calls: 0,
		error: "unsupported",
	});
	input.output.format = "png";
	const first = input.references[0];
	first.bytes = Buffer.from(bytes);
	first.bytes.writeUInt32BE(2049, 16);
	first.digest = sha(first.bytes);
	assert.deepEqual(simulate(task, input), {
		status: "blocked",
		calls: 0,
		error: "bytes",
	});
	const padded = Buffer.alloc(1048576);
	bytes.copy(padded);
	for (const ref of input.references) {
		ref.bytes = padded;
		ref.digest = sha(padded);
	}
	assert.deepEqual(simulate(task, input), {
		status: "blocked",
		calls: 0,
		error: "bytes",
	});
	input.references.pop();
	assert.equal(simulate(task, input).status, "proposal");
});
