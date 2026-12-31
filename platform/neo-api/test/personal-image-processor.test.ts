import assert from "node:assert/strict";
import test from "node:test";
import { crc32 } from "node:zlib";

import sharp from "sharp";

import { createPersonalImageProcessor } from "../src/commerce/personal-image-processor";

const processor = createPersonalImageProcessor();
const canvas = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: "#336699" } });
const run = (data: Buffer, contentType: string) => processor.process({ data, contentType });

test("location and other metadata are removed and orientation is applied", async () => {
  for (const format of ["jpeg", "png", "webp"] as const) {
    const original = await canvas(40, 20).withExif({ IFD0: { Copyright: "Ada at 5 Private Road" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "8/1 29/1 0/1" } })
      .withMetadata({ orientation: 6 }).toFormat(format).toBuffer();
    assert.ok((await sharp(original).metadata()).exif, `${format} fixture carries EXIF`);
    const copy = await run(original, `image/${format}`);
    const metadata = await sharp(copy.data).metadata();
    assert.equal(metadata.exif, undefined);
    assert.equal(metadata.xmp, undefined);
    assert.equal(metadata.icc, undefined);
    assert.equal(metadata.orientation, undefined);
    assert.deepEqual([metadata.format, metadata.width, metadata.height], [format, 20, 40]);
    assert.ok(!copy.data.includes("Private Road"));
  }
});

test("oversized, mismatched, animated, damaged and other formats are refused", async () => {
  const jpeg = await canvas(32, 32).jpeg().toBuffer();
  await assert.rejects(run(await canvas(4001, 4000).png().toBuffer(), "image/png"), /pixel limit/);
  await assert.rejects(run(Buffer.alloc(5_000_001), "image/jpeg"), /Unsupported/);
  await assert.rejects(run(jpeg, "image/png"), /Unsupported/);
  await assert.rejects(run(jpeg, "image/gif"), /Unsupported/);
  await assert.rejects(run(jpeg.subarray(0, jpeg.length / 2), "image/jpeg"));
  await assert.rejects(run(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' width='9' height='9'/>"), "image/png"));
  await assert.rejects(run(await canvas(8, 8).tiff().toBuffer(), "image/png"));
  await assert.rejects(run(await canvas(8, 8).gif().toBuffer(), "image/webp"));

  const frames = Buffer.concat([Buffer.alloc(8 * 8 * 3, 0), Buffer.alloc(8 * 8 * 3, 255)]);
  const animated = await sharp(frames, { raw: { width: 8, height: 16, channels: 3, pageHeight: 8 } }).webp({ loop: 0 }).toBuffer();
  assert.equal((await sharp(animated).metadata()).pages, 2);
  await assert.rejects(run(animated, "image/webp"), /Unsupported/);

  const png = await canvas(8, 8).png().toBuffer();
  const chunk = Buffer.from("acTL\0\0\0\x02\0\0\0\0", "latin1");
  const length = Buffer.from([0, 0, 0, 8]);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(chunk));
  const apng = Buffer.concat([png.subarray(0, 33), length, chunk, check, png.subarray(33)]);
  await assert.rejects(run(apng, "image/png"), /Unsupported/);
});

test("without the native library every photo is refused", async () => {
  const absent = createPersonalImageProcessor(async () => { throw new Error("Could not load the sharp module"); });
  const data = await canvas(8, 8).png().toBuffer();
  for (let i = 0; i < 2; i++) await assert.rejects(absent.process({ data, contentType: "image/png" }), /sharp module/);
});
