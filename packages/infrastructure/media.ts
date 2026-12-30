import { crc32 } from "node:zlib";
import sharp from "sharp";
import { image } from "./offline-provider.ts";

// The Studio preview accepts one bounded, still PNG. Some decoders tolerate
// truncated files or trailing data. Check framing before native decoding.
function complete(bytes: Buffer) {
	for (let offset = 8; offset + 12 <= bytes.length; ) {
		const length = bytes.readUInt32BE(offset);
		const end = offset + 8 + length;
		if (
			end + 4 > bytes.length ||
			crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)
		)
			return false;
		const type = bytes.toString("latin1", offset + 4, offset + 8);
		if (type === "IEND") return length === 0 && end + 4 === bytes.length;
		if (type === "acTL" || type === "fcTL" || type === "fdAT") return false;
		offset = end + 4;
	}
	return false;
}

// Preserve original bytes for pins and delivery. Only the comparison surface
// is oriented and converted to sRGB. Its alpha channel is never flattened.
export async function decodePng(bytes: Buffer, digest: string) {
	if (!image(bytes, digest) || !complete(bytes)) return null;
	try {
		const decoder = sharp(bytes, {
			limitInputPixels: 2048 * 2048,
			failOn: "warning",
		});
		const metadata = await decoder.metadata();
		if (metadata.format !== "png" || (metadata.pages ?? 1) !== 1) return null;
		const { data, info } = await decoder
			.autoOrient()
			.toColourspace("srgb")
			.ensureAlpha()
			.raw({ depth: "uchar" })
			.toBuffer({ resolveWithObject: true });
		if (info.channels !== 4 || data.length !== info.width * info.height * 4)
			return null;
		return {
			width: info.width,
			height: info.height,
			rgba: data,
			orientation: metadata.orientation ?? 1,
			profile: metadata.hasProfile,
		};
	} catch {
		return null;
	}
}
