import Fastify from "fastify";
import swagger from "@fastify/swagger";
import {
	jsonSchemaTransform,
	serializerCompiler,
	validatorCompiler,
	type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { planning, Denied, type Grant } from "./planning.ts";
import { PlannerConflict } from "@studio/infrastructure";
import {
	health,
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
		app.setErrorHandler((error, _, reply) => {
			const status =
				error instanceof Denied
					? 403
					: error instanceof PlannerConflict
						? 409
						: error instanceof Error && "validation" in error
							? 400
							: 500;
			reply
				.code(status)
				.send({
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
					req.body.epoch,
				),
		);
		app.post(
			"/planner/move",
			{ schema: { body: move, response: { 200: receipt } } },
			(req) =>
				access(req.headers.authorization, req.body.project).move(req.body),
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
