import { sessions } from "../session.ts";
export async function POST(request: Request) {
	const host = `127.0.0.1:${process.env.WEB_PORT ?? "3000"}`;
	const deny = () => new Response(null, { status: 403 });
	if (
		request.headers.get("host") !== host ||
		request.headers.get("origin") !== `http://${host}` ||
		request.headers.get("content-type") !== "application/json"
	)
		return deny();
	const { action, payload } = await request.json();
	if (
		![
			"read",
			"unit",
			"move",
			"sheet",
			"edit",
			"backup",
			"settle",
			"studio",
			"image",
		].includes(action)
	)
		return deny();
	const session = sessions().find((x) => x.project === payload?.project);
	if (!session) return deny();
	const api = await fetch(
		`http://127.0.0.1:${process.env.API_PORT}/planner/${action}`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${session.token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(payload),
			cache: "no-store",
			redirect: "error",
			signal: AbortSignal.timeout(10000),
		},
	);
	if (
		action === "image" &&
		api.ok &&
		api.headers.get("content-type") === "image/png"
	)
		return new Response(api.body, {
			headers: {
				"Content-Type": "image/png",
				"Cache-Control": "private, no-store",
				"X-Content-Type-Options": "nosniff",
				"Cross-Origin-Resource-Policy": "same-origin",
				"Content-Security-Policy": "default-src 'none'; sandbox",
			},
		});
	return new Response(api.body, {
		status: api.status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
		},
	});
}
