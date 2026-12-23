import {
	board,
	authorSheet,
	backupUse,
	written,
	type AuthorCommand,
	workspace,
	receipt,
	type Query,
	type Move,
} from "@studio/contracts";

export function boardClient(send: typeof fetch = fetch) {
	async function request(action: string, payload: object) {
		const r = await send("/planner", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action, payload }),
		});
		if (!r.ok) {
			const error = Error(
				r.status === 422
					? "This link would create a dependency cycle. Remove another link first."
					: r.status === 400
						? "Check the required fields and text length."
						: r.status === 409
							? "This snapshot changed. Refresh before trying again."
							: r.status === 403
								? "Access or destination unavailable."
								: "Request failed. Refresh to check the latest order.",
			);
			throw Object.assign(error, { status: r.status });
		}
		return r.json();
	}
	return {
		sheet: async (project: string, unit?: string) =>
			authorSheet.parse(await request("sheet", { project, unit })),
		backup: async (project: string) =>
			backupUse.parse(await request("backup", { project })),
		edit: async (cmd: AuthorCommand) =>
			written.parse(await request("edit", cmd)),
		read: async (q: Query) => board.parse(await request("read", q)),
		inspect: async (project: string, unit: string) =>
			workspace.parse(await request("unit", { project, unit })),
		move: async (m: Move) => receipt.parse(await request("move", m)),
	};
}
