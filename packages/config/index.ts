import { z } from "zod";
import { existsSync } from "node:fs";
if (existsSync(".env")) process.loadEnvFile();
const port = z.coerce.number().int().min(1).max(65535);
export const config = z
	.object({
		API_PORT: port.default(4100),
		WORKER_PORT: port.default(4101),
		POSTGRES_PASSWORD: z.string().min(1),
		PGHOST: z.string().default("127.0.0.1"),
		PGPORT: port.default(55432),
		PGDATABASE: z.string().default("studio"),
		PGUSER: z.string().default("studio"),
	})
	.parse(process.env);
