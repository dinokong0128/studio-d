import { z } from "zod";
export const health = z.object({ status: z.enum(["ready", "unavailable"]) });

const id = z.uuid(),
	num = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);
export const axis = z.enum(["chronology", "publication", "work"]);
const target = { project: id, axis };
const token = { epoch: num, version: num };
const cursor = z.strictObject({
	version: num,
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
export const inspect = z.strictObject({ project: id, unit: id });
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
const title = z.string().trim().min(1).max(180);
const text = z
	.string()
	.min(1)
	.max(150000)
	.refine((x) => !!x.trim() && !x.includes("\0"));
const content = { title, synopsis: z.string().max(4000), text };
const instant = { day: z.int().min(-1000000).max(1000000) };
// The chapter state an edit was based on, as returned in its sheet.
const base = z.string().regex(/^[a-f0-9]{64}$/);
const chapter = { unit: id, base };
export const authorCommand = z.strictObject({
	project: id,
	// Names this write, so a client that loses the response can settle it.
	command: id.optional(),
	change: z.discriminatedUnion("kind", [
		z.strictObject({
			kind: z.literal("create"),
			unit: id,
			...content,
			...instant,
		}),
		z.strictObject({
			kind: z.literal("edit"),
			...chapter,
			...content,
			correction: z.strictObject({ ...instant, reason: title }).optional(),
		}),
		z.strictObject({
			kind: z.literal("approve"),
			...chapter,
			plan: id,
			manuscript: id,
		}),
		z.strictObject({
			kind: z.literal("time"),
			...chapter,
			...instant,
			reason: title,
		}),
		z.strictObject({
			kind: z.literal("requires"),
			...chapter,
			target: id,
			active: z.boolean(),
			reason: title,
		}),
		z.strictObject({
			kind: z.literal("line"),
			...chapter,
			line: id,
			name: title,
		}),
		z.strictObject({
			kind: z.literal("membership"),
			...chapter,
			line: id,
			active: z.boolean(),
			reason: title,
		}),
		z.strictObject({
			kind: z.literal("work"),
			...chapter,
			state: z.enum(["open", "completed", "blocked"]),
			reason: title,
		}),
		z.strictObject({
			kind: z.literal("shot"),
			...chapter,
			attempt: id,
			manuscript: id,
			paragraph: z.int().nonnegative(),
			intent: title,
			style: title,
		}),
	]),
});
export type AuthorCommand = z.infer<typeof authorCommand>;
export const sheetQuery = z.strictObject({
	project: id,
	unit: id.optional(),
});
export const backupQuery = z.strictObject({ project: id });
// Share of the backup size limit in use. Backups are refused above one.
export const backupUse = z.object({ used: z.number().nonnegative() });
// Answers once an earlier write has ended, whether it was saved or not.
export const settleQuery = z.strictObject({ project: id, command: id });
export const settled = z.object({ settled: z.literal(true) });
export const authorSheet = z.object({
	studio: z.boolean().optional(),
	units: z.array(z.object({ id, title, required: z.boolean() })),
	lines: z.array(z.object({ id, name: title, member: z.boolean() })),
	draft: z
		.object({
			unit: id,
			base,
			plan: id,
			manuscript: id,
			text_event: id.nullable().optional(),
			title,
			synopsis: z.string(),
			text: z.string(),
			day: z.number().nullable(),
			approved: z.boolean(),
		})
		.nullable(),
	attempts: z.array(
		z.object({
			id,
			intent: z.string(),
			source: id,
			review: z.boolean(),
			match: z.boolean(),
			reasons: z.array(z.string()),
		}),
	),
});
export type AuthorSheet = z.infer<typeof authorSheet>;
export const written = z.object({ unit: id, attempt: id.optional() });
