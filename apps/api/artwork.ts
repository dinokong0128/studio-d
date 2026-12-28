import { seal, sha } from "@studio/infrastructure";
import Fastify from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { artwork } from "../../packages/infrastructure/artwork.ts";

type Service = Awaited<ReturnType<typeof artwork>>;
const id = z.uuid();
const begin = z.strictObject({ key: id, revision: id, project: id });
const inspect = z.strictObject({ project: id, run: id });
const change = inspect.extend({
	key: id,
	version: z.int().positive(),
	command: z.record(z.string(), z.json()),
});

// One trusted local session per transport. MCP can request planning only
// with a separate, out-of-band human confirmation. No remote result tool.
export function artworkGateway(
	service: Service,
	session: {
		project: string;
		token: string;
		active: () => boolean;
		confirm: (request: z.infer<typeof begin>) => Promise<boolean>;
	},
) {
	id.parse(session.token);
	const app = Fastify({ logger: false, bodyLimit: 65536 });
	const mcp = new McpServer({ name: "studio-artwork", version: "1.0.0" });
	function check(project: string) {
		if (project !== session.project || !session.active()) throw Error("Denied");
	}
	async function start(req: z.infer<typeof begin>) {
		check(req.project);
		if (!(await session.confirm({ ...req }))) throw Error("Denied");
		check(req.project);
		return service.start(req.key, req.revision);
	}
	async function status(req: z.infer<typeof inspect>) {
		check(req.project);
		const r = await service.inspect(req.run);
		return {
			run: r.id,
			version: r.version,
			control: r.state.control,
			plan: r.state.plan,
			source: r.state.source,
			archive: r.state.archive,
			budget: r.budget,
			grant: r.state.grant,
			grantKey: r.state.grantKey,
			unacknowledgedOverruns: [
				...(r.state.retired ?? []),
				...r.state.steps.flatMap((x) => x.attempts),
			]
				.filter((a) => !a.acknowledged && (a.actual ?? 0) > 10)
				.map((a) => ({ attempt: a.id, actual: a.actual })),
			unsentProofs: r.history
				.filter(
					(h) =>
						h.kind === "not sent" || (h.kind === "late" && h.evidence.unsent),
				)
				.map((h) => ({ attempt: h.cause, context: h.evidence.context })),
			lateReceipts: r.history
				.filter((h) => h.kind === "late" && h.evidence.receipt)
				.map((h) => ({
					attempt: h.cause,
					context: h.evidence.context,
					receipt: h.evidence.receipt,
					actual: h.evidence.actual,
				})),
			steps: r.state.steps.map((x) => ({
				context: x.context,
				proposal: x.proposal,
				priorAttempts: x.prior ?? 0,
				manifest: x.manifest,
				requires: x.requires,
				route: x.route,
				omit: x.omit,
				status: x.status,
				reason: x.reason,
				attempts: x.attempts.map((a) => ({
					id: a.id,
					held: a.held,
					actual: a.actual,
					accounted: a.accounted,
					grantKey: a.grantKey,
					findings: a.qa ? seal(a.qa) : undefined,
					status: a.status,
					candidate: a.candidate,
					qa: a.qa,
				})),
			})),
		};
	}
	app.addHook("onRequest", async (req, reply) => {
		if (
			!session.active() ||
			req.headers.authorization !== `Bearer ${session.token}`
		)
			return reply.code(403).send({ error: "Denied" });
	});
	app.setErrorHandler((error, _, reply) => {
		const message = error instanceof Error ? error.message : "";
		const code =
			message === "Denied" || message === "Project unavailable"
				? 403
				: message === "Conflict"
					? 409
					: 422;
		reply.code(code).send({ error: code === 409 ? "Conflict" : "Rejected" });
	});
	app.post("/artwork/image", async (req, reply) => {
		const body = imageRequest.parse(req.body);
		check(body.project);
		const bytes = await readImage(service, body);
		check(body.project);
		return reply.headers(imageHeaders).send(bytes);
	});
	app.post("/artwork/start", async (req, reply) =>
		reply.code(202).send(await start(begin.parse(req.body))),
	);
	app.post("/artwork/status", async (req) => status(inspect.parse(req.body)));
	app.post("/artwork/decision", async (req, reply) => {
		const body = change.parse(req.body);
		check(body.project);
		return reply
			.code(202)
			.send(
				await service.control(body.key, body.run, body.version, body.command),
			);
	});
	async function result(fn: () => Promise<unknown>) {
		try {
			return {
				content: [{ type: "text" as const, text: JSON.stringify(await fn()) }],
			};
		} catch {
			return {
				isError: true,
				content: [{ type: "text" as const, text: "Rejected" }],
			};
		}
	}
	mcp.registerTool("request_artwork_plan", { inputSchema: begin }, (req) =>
		result(() => start(req)),
	);
	mcp.registerTool("artwork_status", { inputSchema: inspect }, (req) =>
		result(() => status(req)),
	);
	return { app, mcp };
}

export const imageHeaders = {
	"content-type": "image/png",
	"cache-control": "private, no-store",
	"x-content-type-options": "nosniff",
	"cross-origin-resource-policy": "same-origin",
	"content-security-policy": "default-src 'none'; sandbox",
};
export const imageRequest = z.strictObject({
	project: id,
	context: id,
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	target: z.discriminatedUnion("kind", [
		z.strictObject({ kind: z.literal("profile"), revision: id }),
		z.strictObject({ kind: z.literal("reference"), revision: id }),
		z.strictObject({ kind: z.literal("candidate"), run: id, candidate: id }),
	]),
});
export async function readImage(
	service: Service,
	{ context, target, digest }: z.infer<typeof imageRequest>,
) {
	if (target.kind === "profile")
		return service.profileBytes(context, target.revision, digest);
	if (target.kind === "reference")
		return service.referenceBytes(context, target.revision, digest);
	const bytes = await service.candidateBytes(
		target.run,
		context,
		target.candidate,
	);
	if (sha(bytes) !== digest) throw Error("Conflict");
	return bytes;
}
