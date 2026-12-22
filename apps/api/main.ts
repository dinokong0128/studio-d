import { config } from "@studio/config";
import { client, probe } from "@studio/infrastructure";
import { server } from "./server.ts";
import { localSession } from "./local-session.ts";
if (
	process.env.STUDIO_LOCAL_SESSION !== undefined &&
	config.PGHOST !== "127.0.0.1"
)
	throw Error("Loopback database required");
const grants = localSession(process.env.STUDIO_LOCAL_SESSION);
const app = await server(probe, grants);
app.addHook("onClose", async () => {
	grants?.clear();
	await client.end();
});
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => app.close());
await app.listen({ host: "127.0.0.1", port: config.API_PORT });
