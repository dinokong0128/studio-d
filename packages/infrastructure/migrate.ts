import { migrate } from "drizzle-orm/postgres-js/migrator";
import { client, db, probe } from "./index.ts";
try {
	await migrate(db, { migrationsFolder: "packages/infrastructure/migrations" });
	await probe();
	console.log(JSON.stringify({ event: "migration_verified" }));
} finally {
	await client.end();
}
