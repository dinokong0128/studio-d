import assert from "node:assert/strict";
import test from "node:test";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { sha } from "./blobs.ts";
import { decodePng } from "./media.ts";
import { sample } from "./artwork-simulation.ts";

test("strict still PNG validation requires the complete decoded raster", async () => {
	const png = sample(32, "123456");
	const pixels = await decodePng(png, sha(png));
	assert.ok(pixels);
	assert.deepEqual(
		pixels.rgba.subarray(0, 4),
		Buffer.of(0x12, 0x34, 0x56, 255),
	);
	assert.equal(await decodePng(png, sha("other")), null);
	const broken = Buffer.from(png);
	const offset = broken.indexOf("IDAT");
	broken[offset + 4] = 0;
	// The checksum is correct. Only decompression reveals the invalid stream.
	const end = offset + 4 + broken.readUInt32BE(offset - 4);
	broken.writeUInt32BE(crc32(broken.subarray(offset, end)), end);
	const huge = Buffer.from(png);
	huge.writeUInt32BE(2049, 16);
	huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29);
	const badCRC = Buffer.from(png);
	badCRC[29] ^= 1;
	for (const bytes of [
		broken,
		huge,
		badCRC,
		png.subarray(0, 33),
		png.subarray(0, -12),
		Buffer.concat([png, png]),
		Buffer.alloc(1048577),
		await sharp(png).jpeg().toBuffer(),
	]) {
		assert.equal(await decodePng(bytes, sha(bytes)), null);
	}
});

test("normalize orientation and colour for comparison without changing source bytes", async () => {
	const png = await sharp(Buffer.of(255, 0, 0, 128, 0, 0, 255, 255), {
		raw: { width: 2, height: 1, channels: 4 },
	})
		.withMetadata({ orientation: 6 })
		.png()
		.toBuffer();
	const digest = sha(png);
	const pixels = await decodePng(png, digest);
	assert.ok(pixels);
	assert.equal(pixels.orientation, 6);
	assert.equal(pixels.profile, true);
	assert.deepEqual([pixels.width, pixels.height], [1, 2]);
	assert.deepEqual(pixels.rgba, Buffer.of(255, 0, 0, 128, 0, 0, 255, 255));
	assert.equal(sha(png), digest);
});
