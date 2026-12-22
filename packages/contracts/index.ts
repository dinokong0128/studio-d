import { z } from "zod";
export const health = z.object({ status: z.enum(["ready", "unavailable"]) });

const id = z.uuid(),
	num = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);
export const axis = z.enum(["chronology", "publication", "work"]);
const target = { project: id, axis };
const token = { epoch: num, version: num };
const cursor = z.strictObject({
	...token,
	query: z.string().max(4096),
	rank: num,
	id,
});
export const query = z.strictObject({
	...target,
	limit: z.union([z.int().min(1).max(100), z.literal("all")]),
	filters: z
		.strictObject({
			search: z.string().max(160),
			storyline: id.optional(),
			within: id.optional(),
			unpublished: z.boolean(),
		})
		.partial()
		.optional(),
	cursor: cursor.optional(),
});
export const move = z.strictObject({
	...target,
	...token,
	list: id,
	unit: id,
	before: id.nullable(),
	command: id,
});
export const inspect = z.strictObject({ project: id, unit: id, epoch: num });
const row = z.object({
	id,
	rank: num.nullable(),
	title: z.string().nullable(),
	kind: z.string(),
	parent_id: id.nullable(),
	plan: id.nullable(),
	plan_state: z.enum(["approved", "tentative", "revoked", "missing"]),
	plan_event: id.nullable(),
	decided_plan: id.nullable(),
	plan_decision: z.enum(["approve", "revoke"]).nullable(),
	blocked_by: z.array(
		z.object({ id, title: z.string().nullable(), archived: z.boolean() }),
	),
	latest: id.nullable(),
	approval: id.nullable(),
	manuscript_revision: id.nullable(),
	manuscript: z.string(),
	work: z.string(),
	publication: z.string(),
	art: z.string(),
});
export const board = z.object({
	...target,
	...token,
	list: id,
	name: z.string(),
	items: z.array(row),
	gaps: z.array(row.extend({ reason: z.string() })),
	excluded: z.record(z.string(), z.array(id)),
	cursor: cursor.optional(),
	lines: z.array(z.object({ id, name: z.string(), role: z.string() })),
	parents: z.array(z.object({ id, title: z.string().nullable() })),
});
export const receipt = z.object({ command: id, list: id, version: num });
export const workspace = z.object({
	unit: id,
	time: z.array(z.object({ id, label: z.string(), edge: z.string() })),
	revisions: z.array(
		z.object({
			id,
			artifact_id: id,
			kind: z.string(),
			revision_no: z.number(),
			decision: z.string().nullable(),
			event_id: id.nullable(),
			effective: z.boolean(),
			manuscript_text: z.string().nullable(),
			body: z
				.object({
					title: z.string(),
					synopsis: z.string(),
					intent: z.string(),
					completion: z.string(),
				})
				.nullable(),
			source_version: z.string().nullable(),
			spans: z.array(
				z.object({
					id,
					paragraph: z.number(),
					start_point: z.number(),
					end_point: z.number(),
					quote: z.string(),
				}),
			),
		}),
	),
});
export type Query = z.infer<typeof query>;
export type Board = z.infer<typeof board>;
export type Move = z.infer<typeof move>;
export type Workspace = z.infer<typeof workspace>;
