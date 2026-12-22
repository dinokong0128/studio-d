export function sessions(): {
	name: string;
	project: string;
	token: string;
	author?: boolean;
}[] {
	return JSON.parse(process.env.STUDIO_BOARDS ?? "[]");
}
