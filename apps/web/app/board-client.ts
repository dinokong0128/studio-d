import {
	board,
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
		if (!r.ok)
			throw Error(
				r.status === 409
					? "This snapshot changed. Refresh before trying again."
					: r.status === 403
						? "Access or destination unavailable."
						: "Request failed. Refresh to check the latest order.",
			);
		return r.json();
	}
	return {
		read: async (q: Query) => board.parse(await request("read", q)),
		inspect: async (project: string, unit: string, epoch: string) =>
			workspace.parse(await request("unit", { project, unit, epoch })),
		move: async (m: Move) => receipt.parse(await request("move", m)),
	};
}
