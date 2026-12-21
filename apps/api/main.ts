import { config } from "@studio/config";
import { client, probe } from "@studio/infrastructure";
import { server } from "./server.ts";
const app = await server(probe);
app.addHook("onClose", async () => {
	await client.end();
});
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => app.close());
await app.listen({ host: "127.0.0.1", port: config.API_PORT });
