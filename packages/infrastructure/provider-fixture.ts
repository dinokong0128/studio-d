// Offline wire contract only. No base URL, credentials, HTTP client or live grant.
import { z } from "zod";
import { canonical, seal, sha } from "./blobs.ts";
import { decodePng } from "./media.ts";
import {
	prepare,
	responseSchema,
	validate,
	type Material,
	type Assignment,
} from "./offline-provider.ts";

const png = z.strictObject({
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	bytes: z.instanceof(Buffer),
});
const edit = z.strictObject({ base: png, mask: png.optional() });
type Edit = z.infer<typeof edit>;
const route = {
	image: "gpt-image-2.5-sunburst",
	structured: "gpt-6.3-astra",
	account: "offline-fixture",
	price: "fixture-only/1",
	currency: "SIM",
	max: 10,
} as const;
const imageReply = z.object({
	data: z.array(z.object({ b64_json: z.string().max(1398104) })).length(1),
});
const structuredReply = z.object({
	status: z.literal("completed"),
	output: z
		.array(
			z.object({
				type: z.literal("message"),
				content: z
					.array(
						z.object({
							type: z.literal("output_text"),
							text: z.string().max(65536),
						}),
					)
					.length(1),
			}),
		)
		.length(1),
});
const usage = z.object({
	usage: z.object({
		input_tokens: z.int().nonnegative(),
		output_tokens: z.int().nonnegative(),
	}),
});
export async function providerFixture(
	task: Assignment,
	material: Material,
	correction?: Edit,
) {
	const checkedInput = prepare(structuredClone(task), material);
	if (checkedInput.status !== "ready") throw Error(checkedInput.error);
	const prepared = {
		...checkedInput,
		request: structuredClone(checkedInput.request),
	};
	const { request, digest, images } = prepared;
	const role = request.task.work.role;
	const render = role === "renderer";
	const target = request.context.output;
	if (render && target.width !== 1024) throw Error("Unsupported fixture size");
	if (!render && correction) throw Error("Unexpected edit");
	const parts: {
		role: string;
		digest: string;
		bytes: Buffer;
		field: string;
	}[] = images.map((bytes, i) => ({
		role: request.references[i]?.role ?? "candidate",
		digest:
			request.references[i]?.digest ??
			(task.work.role === "reviewer" ? task.work.candidate.digest : ""),
		bytes,
		field: "image[]",
	}));
	if (correction) {
		const { base, mask } = edit.parse(correction);
		parts.unshift({
			...base,
			bytes: Buffer.from(base.bytes),
			role: "edit-base",
			field: "image[]",
		});
		if (mask)
			parts.push({
				...mask,
				bytes: Buffer.from(mask.bytes),
				role: "mask",
				field: "mask",
			});
	}
	if (
		parts.length > 8 ||
		parts.reduce((n, p) => n + p.bytes.length, 0) > 4194304
	)
		throw Error("Fixture capacity");
	for (const p of parts) {
		const raster = await decodePng(p.bytes, p.digest);
		if (!raster) throw Error("Invalid evidence");
		if (
			["edit-base", "mask"].includes(p.role) &&
			(raster.width !== target.width ||
				raster.height !== target.height ||
				raster.orientation !== 1)
		)
			throw Error("Edit dimensions");
		if (p.role === "mask") {
			let clear = false,
				solid = false;
			for (let i = 3; i < raster.rgba.length; i += 4) {
				const a = raster.rgba[i];
				if (a === 0) clear = true;
				else if (a === 255) solid = true;
				else throw Error("Nonbinary mask");
			}
			if (!clear || !solid) throw Error("Empty mask boundary");
		}
	}
	const bindings = parts.map(({ role, digest, field }) => ({
		role,
		digest,
		field,
	}));
	const prompt = canonical({
		instruction: render
			? "Illustrate the shot. Respect the supplied roles and preserve constraints."
			: role === "planner"
				? "Propose a shot plan citing the supplied sources and reference pins."
				: "Inspect the last candidate against the sources and references. Report uncertain or conflicting details.",
		context: request.context,
		references: request.references,
		work: request.task.work,
		bindings,
	});
	const path = render
		? parts.length
			? "/v1/images/edits"
			: "/v1/images/generations"
		: "/v1/responses";
	const fields = render
		? {
				model: route.image,
				size: "1024x1024",
				n: 1,
				output_format: "png",
				prompt,
			}
		: {
				model: route.structured,
				store: false,
				input: [
					{
						role: "user",
						content: [
							{ type: "input_text", text: prompt },
							...parts.map((p) => ({
								type: "input_image",
								image_url:
									"data:image/png;base64," + p.bytes.toString("base64"),
							})),
						],
					},
				],
				text: {
					format: {
						type: "json_schema",
						name: role,
						strict: true,
						schema: responseSchema(role),
					},
				},
			};
	const fingerprint = seal({ route, digest, path, fields, bindings });
	// Serialize out of sealed private copies. Callers can inspect, never send, the body.
	function body() {
		if (!render || !parts.length) return JSON.stringify(fields);
		const form = new FormData();
		for (const [key, value] of Object.entries(fields))
			form.append(key, String(value));
		for (const [index, p] of parts.entries())
			form.append(
				p.field,
				new Blob([Uint8Array.from(p.bytes)], { type: "image/png" }),
				String(index) + ".png",
			);
		return form;
	}
	async function read(receipt: { request: string; reply: unknown }) {
		if (receipt.request !== fingerprint || seal(request) !== digest)
			throw Error("Request changed");
		const raw = receipt.reply;
		const tokens = usage.safeParse(raw);
		if (!tokens.success) return { status: "unknown", held: route.max } as const;
		const evidence = {
			request: fingerprint,
			usage: tokens.data.usage,
			held: route.max,
		};
		if (render) {
			const result = imageReply.safeParse(raw);
			if (result.success) {
				const text = result.data.data[0].b64_json,
					bytes = Buffer.from(text, "base64");
				const raster = await decodePng(bytes, sha(bytes));
				if (
					text === bytes.toString("base64") &&
					raster?.width === target.width &&
					raster.height === target.height
				)
					return {
						...evidence,
						status: "needs-review",
						digest: sha(bytes),
						bytes,
					} as const;
			}
		} else {
			const result = structuredReply.safeParse(raw);
			if (result.success) {
				try {
					const output = JSON.parse(result.data.output[0].content[0].text);
					const checked = validate(
						JSON.stringify({ request: digest, output }),
						prepared,
					);
					if (checked)
						return {
							...evidence,
							status: "proposal",
							output: checked,
						} as const;
				} catch {
					/* Refuse malformed or truncated JSON without another attempt. */
				}
			}
		}
		return { ...evidence, status: "blocked" } as const;
	}
	return { path, fingerprint, body, read, live: false } as const;
}
