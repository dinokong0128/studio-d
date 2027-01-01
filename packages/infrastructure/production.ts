import { z } from "zod";
import { sha } from "./blobs.ts";
import { decodePng } from "./media.ts";
import sharp from "sharp";

const id = z.uuid(),
	digest = z.string().regex(/^[0-9a-f]{64}$/);
const base = { context: id, candidate: id, digest };
export const lettering = z.strictObject({
	text: z
		.string()
		.trim()
		.min(1)
		.max(36)
		.regex(/^[^\p{C}]+$/u),
	speaker: z.string().trim().min(1).max(80),
	x: z.int().min(10).max(90),
	y: z.int().min(30).max(90),
	italic: z.boolean(),
});
export type Lettering = z.infer<typeof lettering>;
export const productionAction = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("lockStyle"), ...base, plan: digest }),
	z.strictObject({ kind: z.literal("letter"), ...base, layer: lettering }),
	z.strictObject({ kind: z.literal("approveSet"), expected: digest }),
	z.strictObject({ kind: z.literal("reopenSet"), approval: id }),
	z.strictObject({
		kind: z.literal("archiveSet"),
		approval: id,
		expected: digest,
	}),
]);
export type ProductionAction = z.infer<typeof productionAction>;
export type StyleLock = {
	context: string;
	candidate: string;
	digest: string;
	plan: string;
	qa: string;
	decision: string;
};
export type Edition = {
	id: string;
	digest: string;
	supersedes?: string;
	job?: string;
	destination?: string;
	verified: Record<string, string>;
	identities?: Record<string, string>;
	rechecked?: Record<string, string>;
	issue?: string;
	manifest?: string;
};

// Mask is a binary, one-byte-per-pixel permission map. Both rasters are
// normalized independently. A difference in alpha also breaks the lock.
export async function verifyPatch(base: Buffer, child: Buffer, mask: Buffer) {
	const a = await decodePng(base, sha(base)),
		b = await decodePng(child, sha(child));
	if (
		!a ||
		!b ||
		a.width !== b.width ||
		a.height !== b.height ||
		mask.length !== a.width * a.height
	)
		throw Error("Geometry changed");
	let changed = 0;
	for (let i = 0; i < mask.length; i++) {
		if (mask[i] !== 0 && mask[i] !== 255) throw Error("Invalid mask");
		if (a.rgba.readUInt32LE(4 * i) === b.rgba.readUInt32LE(4 * i)) continue;
		if (!mask[i]) throw Error("Protected pixels changed");
		changed++;
	}
	if (!changed) throw Error("No visible edit");
	return changed;
}
export async function applyLettering(base: Buffer, layer: Lettering) {
	const source = await decodePng(base, sha(base));
	if (!source) throw Error("Missing original");
	const { width: w, height: h } = source;
	const safe = layer.text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
	const font = Math.min(
		32,
		Math.floor((w * 0.8) / Array.from(layer.text).length),
	);
	const svg =
		Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
 <path d="M${w * 0.43} ${h * 0.18} L${(w * layer.x) / 100} ${(h * layer.y) / 100} L${w * 0.53} ${h * 0.18}" fill="white" stroke="#182e28" stroke-width="3"/>
 <rect x="4%" y="4%" width="92%" height="17%" rx="18" fill="white" stroke="#182e28" stroke-width="3"/>
 <text x="50%" y="14%" text-anchor="middle" font-family="sans-serif" font-size="${font}" font-style="${layer.italic ? "italic" : "normal"}" fill="#182e28">${safe}</text></svg>`);
	const overlay = await sharp(svg).ensureAlpha().raw().toBuffer();
	const mask = Buffer.alloc(w * h);
	for (let i = 0; i < mask.length; i++) if (overlay[i * 4 + 3]) mask[i] = 255;
	const raw = { width: w, height: h, channels: 4 as const };
	const bytes = await sharp(source.rgba, { raw })
		.composite([{ input: overlay, raw }])
		.png()
		.toBuffer();
	const changed = await verifyPatch(base, bytes, mask);
	const stencil = await sharp(mask, {
		raw: { width: w, height: h, channels: 1 },
	})
		.png()
		.toBuffer();
	return { bytes, stencil, changed };
}
