import { MAX_IMAGE_BYTES, type PersonalImageProcessor } from "./owner-publication";

// Local decoder for personal item photos (sharp 0.35.6). Only the local or test composition builds
// it. Every other libvips loader is blocked for the whole process. sharp loads on first use, so a
// machine without its native library refuses photos instead of failing to start.

const MAX_PIXELS = 16_000_000;
const FORMATS = { "image/jpeg": "jpeg", "image/png": "png", "image/webp": "webp" } as const;

/** An animated PNG declares itself in an acTL chunk ahead of its pixels; libvips reads only one frame. */
function animatedPng(data: Buffer) {
  for (let at = 8; at + 8 <= data.length; at += 12 + data.readUInt32BE(at)) {
    const type = data.toString("latin1", at + 4, at + 8);
    if (type === "acTL") return true;
    if (type === "IDAT") return false;
  }
  return false;
}

async function loadSharp() {
  const { default: sharp } = await import("sharp");
  sharp.block({ operation: ["VipsForeignLoad"] });
  sharp.unblock({ operation: ["VipsForeignLoadJpegBuffer", "VipsForeignLoadPngBuffer", "VipsForeignLoadWebpBuffer"] });
  return sharp;
}

export function createPersonalImageProcessor(load = loadSharp): PersonalImageProcessor {
  let loaded: ReturnType<typeof loadSharp> | undefined;
  return {
    async process({ data, contentType }) {
      const format = FORMATS[contentType as keyof typeof FORMATS];
      if (!format || data.length > MAX_IMAGE_BYTES) throw new Error("Unsupported image.");
      const sharp = await (loaded ??= load());
      const options = { limitInputPixels: MAX_PIXELS, failOn: "warning" } as const;
      const metadata = await sharp(data, options).metadata();
      if (metadata.format !== format || (metadata.pages ?? 1) > 1 || (format === "png" && animatedPng(data))) {
        throw new Error("Unsupported image.");
      }
      // Orientation is applied to the pixels; the copy carries no EXIF, XMP, IPTC or colour profile.
      const copy = await sharp(data, options).autoOrient().toFormat(format).toBuffer();
      if (copy.length > MAX_IMAGE_BYTES) throw new Error("Processed image is too large.");
      return { data: copy, contentType: contentType as keyof typeof FORMATS };
    },
  };
}
