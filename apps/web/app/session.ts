export function sessions(): { name: string; project: string; token: string }[] {
	return JSON.parse(process.env.STUDIO_BOARDS ?? "[]");
}
