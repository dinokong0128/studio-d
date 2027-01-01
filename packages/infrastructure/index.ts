import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import { config } from "@studio/config";
export const client = postgres({
	host: config.PGHOST,
	port: config.PGPORT,
	database: config.PGDATABASE,
	username: config.PGUSER,
	password: config.POSTGRES_PASSWORD,
	connect_timeout: 3,
	// JIT compilation costs seconds per planner query and never pays off here.
	connection: { statement_timeout: 3000, jit: "off" },
	onnotice: () => {},
});
export const db = drizzle(client);
export async function probe() {
	const rows = await db.execute(sql`select id from foundation where id=1`);
	if (rows.length !== 1) throw new Error("Missing foundation marker");
}
export { planner, PlannerConflict } from "./planner.ts";
export { authorize, type Scope } from "./manuscript.ts";
export type { TransactionSql } from "postgres";
export { runtimeSetup } from "./runtime.ts";
export { manuscripts } from "./manuscript.ts";
export { knowledge } from "./knowledge.ts";
export { contexts, shotRequirements, type Shot } from "./context.ts";
export { importFile, locate, parseText } from "./imports.ts";
export type { artwork } from "./artwork.ts";
export { decodePng } from "./media.ts";
export { image, supportsReview } from "./offline-provider.ts";
export { blobs, seal, sha } from "./blobs.ts";
export { archiveLimit, archiveSize } from "./portable.ts";
export {productionAction} from "./production.ts";
