import type { TransactionSql } from "postgres";
export function scopedSetup(name: string) {
	if (!/^domain_[a-f0-9]{32}$/.test(name))
		throw Error("Invalid synthetic schema");
	return async (tx: TransactionSql) => {
		await tx`set local search_path to ${tx(name)}`;
		await tx`set local role ${tx(name)}`;
	};
}
