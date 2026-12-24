import {
	board,
	authorSheet,
	backupUse,
	settled,
	written,
	type AuthorCommand,
	workspace,
	receipt,
	type Query,
	type Move,
} from "@studio/contracts";

export const unconfirmed = (e: unknown) =>
	(e as { unconfirmed?: string }).unconfirmed;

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
	// Only an answer from the server proves how a write ended. Without one, the
	// error names the command, which may still be saved.
	async function write<T>(
		command: string,
		action: string,
		payload: object,
		parse: (x: unknown) => T,
	) {
		try {
			return parse(await request(action, payload));
		} catch (e) {
			const { status } = e as { status?: number };
			if (status && status < 500) throw e;
			throw Object.assign(e as Error, { unconfirmed: command });
		}
	}
	return {
		sheet: async (project: string, unit?: string) =>
			authorSheet.parse(await request("sheet", { project, unit })),
		backup: async (project: string) =>
			backupUse.parse(await request("backup", { project })),
		settle: async (project: string, command: string) =>
			settled.parse(await request("settle", { project, command })),
		edit: (cmd: AuthorCommand) => {
			const command = crypto.randomUUID();
			return write(command, "edit", { ...cmd, command }, written.parse);
		},
		read: async (q: Query) => board.parse(await request("read", q)),
		inspect: async (project: string, unit: string) =>
			workspace.parse(await request("unit", { project, unit })),
		move: (m: Move) => write(m.command, "move", m, receipt.parse),
	};
}
