import { studioQuery } from "./studio.ts";
import { imageRequest, imageHeaders } from "./artwork.ts";
import Fastify from "fastify";
import swagger from "@fastify/swagger";
import {
	jsonSchemaTransform,
	serializerCompiler,
	validatorCompiler,
	type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { planning, Denied, type Grant } from "./planning.ts";
import { writes } from "./writes.ts";
import { PlannerConflict } from "@studio/infrastructure";
import {
	health,
	authorCommand,
	sheetQuery,
	authorSheet,
	backupQuery,
	backupUse,
	settleQuery,
	settled,
	written,
	board,
	query,
	inspect,
	workspace,
	move,
	receipt,
} from "@studio/contracts";
export async function server(
	check: () => Promise<void>,
	grants?: ReadonlyMap<string, Grant>,
) {
	const app = Fastify({ logger: true }).withTypeProvider<ZodTypeProvider>();
	app.setValidatorCompiler(validatorCompiler);
	app.setSerializerCompiler(serializerCompiler);
	await app.register(swagger, {
		openapi: {
			openapi: "3.1.0",
			info: { title: "Studio-D", version: "0.1.0" },
		},
		transform: jsonSchemaTransform,
	});
	if (grants) {
		const access = (auth: string | undefined, project: string) => {
			const g = auth?.startsWith("Bearer ")
				? grants.get(auth.slice(7))
				: undefined;
			if (!g) throw new Denied();
			return planning(g, project);
		};
		const tracked = writes();
		app.post(
			"/planner/studio",
			{ schema: { body: studioQuery }, bodyLimit: 150000 },
			async (req) => {
				const { project, action } = req.body;
				const plan = access(req.headers.authorization, project);
				return tracked.run(
					req.body.command
						? key(project, req.body.command)
						: "key" in action
							? key(project, action.key)
							: undefined,
					() => plan.studio(req.body),
				);
			},
		);
		app.post(
			"/planner/image",
			{ schema: { body: imageRequest } },
			async (req, reply) => {
				const bytes = await access(
					req.headers.authorization,
					req.body.project,
				).image(req.body);
				return reply.headers(imageHeaders).send(bytes);
			},
		);
		// PostgreSQL ignores the letter case of a UUID, so tracking must too.
		const key = (project: string, command: string) =>
			`${project}/${command}`.toLowerCase();
		app.setErrorHandler((error, _, reply) => {
			if (
				error instanceof Error &&
				"code" in error &&
				error.code === "23514" &&
				error.message === "cycle"
			) {
				reply.code(422).send({ error: "Dependency cycle" });
				return;
			}
			const status =
				error instanceof Denied
					? 403
					: error instanceof PlannerConflict
						? 409
						: error instanceof Error && "validation" in error
							? 400
							: 500;
			reply.code(status).send({
				error:
					status === 409
						? "Refresh board"
						: status === 403
							? "Unavailable"
							: status === 400
								? "Invalid request"
								: "Request failed",
			});
		});
		app.post(
			"/planner/sheet",
			{ schema: { body: sheetQuery, response: { 200: authorSheet } } },
			(req) =>
				access(req.headers.authorization, req.body.project).sheet(
					req.body.unit,
				),
		);
		app.post(
			"/planner/backup",
			{ schema: { body: backupQuery, response: { 200: backupUse } } },
			(req) => access(req.headers.authorization, req.body.project).backup(),
		);
		app.post(
			"/planner/settle",
			{ schema: { body: settleQuery, response: { 200: settled } } },
			(req) => {
				const { project, command } = req.body;
				return access(req.headers.authorization, project).settle(() =>
					tracked.finish(key(project, command)),
				);
			},
		);
		app.post(
			"/planner/edit",
			{ schema: { body: authorCommand, response: { 200: written } } },
			(req) => {
				const { project, command } = req.body;
				const plan = access(req.headers.authorization, project);
				return tracked.run(command && key(project, command), () =>
					plan.edit(req.body),
				);
			},
		);
		app.post(
			"/planner/read",
			{ schema: { body: query, response: { 200: board } } },
			(req) =>
				access(req.headers.authorization, req.body.project).read(req.body),
		);
		app.post(
			"/planner/unit",
			{ schema: { body: inspect, response: { 200: workspace } } },
			(req) =>
				access(req.headers.authorization, req.body.project).inspect(
					req.body.unit,
				),
		);
		app.post(
			"/planner/move",
			{ schema: { body: move, response: { 200: receipt } } },
			(req) => {
				const { project, command } = req.body;
				const plan = access(req.headers.authorization, project);
				return tracked.run(key(project, command), () => plan.move(req.body));
			},
		);
	}
	app.get(
		"/health",
		{ schema: { response: { 200: health, 503: health } } },
		async (_, reply) => {
			try {
				await check();
				return reply.code(200).send({ status: "ready" });
			} catch {
				app.log.warn("Database probe failed");
				return reply.code(503).send({ status: "unavailable" });
			}
		},
	);
	app.get("/openapi.json", { schema: { hide: true } }, async () =>
		app.swagger(),
	);
	return app;
}
