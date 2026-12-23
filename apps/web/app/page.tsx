import { sessions } from "./session.ts";
import Planner from "./board.tsx";
import { health } from "@studio/contracts";
export const dynamic = "force-dynamic";
async function ready() {
	try {
		const response = await fetch(
			`http://127.0.0.1:${process.env.API_PORT ?? 4100}/health`,
			{ cache: "no-store", signal: AbortSignal.timeout(5000) },
		);
		return (
			response.ok && health.parse(await response.json()).status === "ready"
		);
	} catch {
		return false;
	}
}
export default async function Home() {
	const projects = sessions().map(({ project, name, author }) => ({
		project,
		name,
		author,
	}));
	if (projects.length) return <Planner projects={projects} />;
	const online = await ready();
	return (
		<main>
			<small>LOCAL DEVELOPMENT</small>
			<h1>Studio-D</h1>
			<p role="status">
				{online ? "API and PostgreSQL ready" : "API or database unavailable"}
			</p>
			<a href="/">Check again</a>
		</main>
	);
}
