import type { TransactionSql } from "postgres";

// The role is selected by the database, never by an API request.
export async function runtimeSetup(tx: TransactionSql) {
	await tx`set local search_path to public, pg_temp`;
	const [role] =
		await tx`select r.rolname from pg_catalog.pg_roles r join pg_catalog.pg_database d
 on r.rolname='studio_app_'||d.oid::text where d.datname=current_database()
 and not (r.rolsuper or r.rolbypassrls or r.rolcanlogin or r.rolcreaterole or r.rolcreatedb)`;
	if (!role) throw Error("Missing Studio-D runtime role");
	await tx`set local role ${tx(role.rolname)}`;
}
