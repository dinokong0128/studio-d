import { z } from "zod";
import { runtimeSetup } from "@studio/infrastructure";
import type { Grant } from "./planning.ts";

// One trusted loopback session, supplied by the local launcher. Default off.
export function localSession(raw: string | undefined) {
	if (raw === undefined) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		throw Error("Invalid local planner session");
	}
	const session = z
		.strictObject({
			token: z.uuidv4(),
			tenant: z.uuid(),
			project: z.uuid(),
			actor: z.uuid(),
			continuity: z.uuid(),
			board: z.string().min(1),
			writable: z.boolean().default(false),
		})
		.safeParse(value);
	if (!session.success) throw Error("Invalid local planner session");
	const { token, continuity, board, writable, ...scope } = session.data;
	const grants = new Map<string, Grant>();
	grants.set(token, {
		scope,
		continuity,
		board,
		source: "local",
		setup: runtimeSetup,
		active: () => grants.has(token),
		...(writable ? { confirm: async () => true } : {}),
	});
	return grants;
}
