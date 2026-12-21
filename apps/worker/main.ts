import { createServer } from "node:http";
import { config } from "@studio/config";
import { client, probe } from "@studio/infrastructure";
let lastSuccess = 0;
let stopping = false;
let timer: NodeJS.Timeout;
async function heartbeat() {
	try {
		await probe();
		lastSuccess = Date.now();
		console.log(
			JSON.stringify({ event: "worker_heartbeat", time: lastSuccess }),
		);
	} catch {
		lastSuccess = 0;
		console.error(
			JSON.stringify({ event: "worker_probe_failed", time: Date.now() }),
		);
	}
	if (!stopping) timer = setTimeout(heartbeat, 10000);
}
const server = createServer((req, res) => {
	if (req.url !== "/health") {
		res.writeHead(404).end();
		return;
	}
	const ready = Date.now() - lastSuccess < 20000;
	res
		.writeHead(ready ? 200 : 503, { "Content-Type": "application/json" })
		.end(JSON.stringify({ status: ready ? "ready" : "unavailable" }));
});
server.listen(config.WORKER_PORT, "127.0.0.1", heartbeat);
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, async () => {
		stopping = true;
		clearTimeout(timer);
		server.close();
		await client.end();
	});
