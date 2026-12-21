import Fastify from "fastify";
import swagger from "@fastify/swagger";
import {
	jsonSchemaTransform,
	serializerCompiler,
	validatorCompiler,
	type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { health } from "@studio/contracts";
export async function server(check: () => Promise<void>) {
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
