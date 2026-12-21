// DIN-85 disposable fixture only. No production tables, jobs or provider access.
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const scope = { project: "tideglass", chapter: 3, revision: 3 } as const;
const target = {
	project: z.string().max(32),
	chapter: z.number().int(),
	revision: z.number().int(),
};
export function fixture(file: string, confirm: () => Promise<boolean>) {
	const db = new DatabaseSync(file);
	db.exec(`PRAGMA busy_timeout=3000;
 CREATE TABLE IF NOT EXISTS events (
 kind TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );`);
	const read = db.prepare("SELECT id, created FROM events WHERE kind=?");
	const add = db.prepare(
		"INSERT INTO events(kind,id) VALUES (?,?) ON CONFLICT(kind) DO NOTHING",
	);
	const server = new McpServer({ name: "studio-d-f0b", version: "0.1.0" });
	const ro = { readOnlyHint: true, openWorldHint: false };
	const write = {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	};
	function reply(data: object, isError = false) {
		const payload = { synthetic: true, ...data };
		return {
			isError,
			content: [{ type: "text" as const, text: JSON.stringify(payload) }],
			structuredContent: payload,
		};
	}
	const deny = (error: string) => reply({ error }, true);
	function check(input: {
		project: string;
		chapter: number;
		revision: number;
	}) {
		if (input.project !== scope.project || input.chapter !== scope.chapter)
			return deny("out_of_scope");
		if (input.revision !== scope.revision) return deny("stale_revision");
	}
	function status() {
		const run = read.get("approval_and_plan");
		return reply({
			...scope,
			proposal: read.get("proposal") ?? null,
			run: run ? { ...run, state: "simulated_queued" } : null,
		});
	}
	server.registerTool(
		"list_projects",
		{
			description: "List only Studio-D synthetic F0b projects.",
			inputSchema: {},
			annotations: ro,
		},
		async () =>
			reply({
				projects: [{ id: scope.project, title: "Tideglass Observatory" }],
			}),
	);
	server.registerTool(
		"get_chapter",
		{
			description:
				"Read a synthetic chapter and its latest revision, proposal and run.",
			inputSchema: { project: target.project, chapter: target.chapter },
			annotations: ro,
		},
		async (input) => {
			if (input.project !== scope.project || input.chapter !== scope.chapter)
				return deny("out_of_scope");
			return status();
		},
	);
	server.registerTool(
		"propose_illustration",
		{
			description:
				"Record one synthetic illustration proposal for the exact revision. No approval or rendering.",
			inputSchema: target,
			annotations: write,
		},
		async (input) => {
			const error = check(input);
			if (error) return error;
			add.run("proposal", randomUUID());
			return status();
		},
	);
	server.registerTool(
		"approve_and_plan",
		{
			description:
				"Ask the Mac user to confirm this exact synthetic manuscript revision and create one simulated planning run. Use only on explicit request. No render.",
			inputSchema: target,
			annotations: write,
		},
		async (input) => {
			const error = check(input);
			if (error) return error;
			if (read.get("approval_and_plan")) return status();
			if (!(await confirm()))
				return deny("confirmation_declined_or_unavailable");
			// One immutable row represents both the approval and the simulated run.
			add.run("approval_and_plan", randomUUID());
			return status();
		},
	);
	server.registerTool(
		"get_run",
		{
			description: "Read a synthetic planning run by its exact ID.",
			inputSchema: { project: target.project, id: z.string().uuid() },
			annotations: ro,
		},
		async (input) => {
			if (input.project !== scope.project) return deny("out_of_scope");
			if (read.get("approval_and_plan")?.id !== input.id)
				return deny("run_not_found");
			return status();
		},
	);
	return { server, close: () => db.close() };
}
