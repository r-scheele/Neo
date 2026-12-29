/** Where a new listing medium comes from. */
export type ListingMediaSource = "library" | "camera";

export const LISTING_PHOTO_MAX_BYTES = 5_000_000;
export const LISTING_VIDEO_MAX_BYTES = 20_000_000;
export const LISTING_MEDIA_ACCEPT = "image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm";

export function listingMediaError(contentType: string, byteSize: number): string | undefined {
  if (!LISTING_MEDIA_ACCEPT.split(",").includes(contentType)) return "Choose a JPG, PNG or WebP photo, or an MP4, MOV or WebM video.";
  if (!Number.isSafeInteger(byteSize) || byteSize <= 0) return "That file is empty or could not be read.";
  const video = contentType.startsWith("video/");
  if (byteSize > (video ? LISTING_VIDEO_MAX_BYTES : LISTING_PHOTO_MAX_BYTES)) {
    return video ? "Choose a video under 20 MB." : "Choose a photo under 5 MB.";
  }
}

export type PickedListingMedia = {
  fileName: string;
  contentType: string;
  dataBase64: string;
  byteSize: number;
};

export type MediaPickerResult =
  | { ok: true; media: PickedListingMedia }
  | { ok: false; reason: string };

/** A short reference the service uses to keep a retried upload idempotent. */
export function mediaClientId(fileName: string, byteSize: number): string {
  const stamp = Date.now().toString(36);
  const name = fileName.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40) || "media";
  return `${name}-${byteSize}-${stamp}`;
}

/**
 * The first picture in a JPEG file. Android saves the light map of an HDR photo as a second JPEG behind
 * the first, and a server can refuse such a file. Answers undefined when the first picture is not complete.
 */
export function firstPicture(jpeg: Uint8Array): Uint8Array | undefined {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return undefined;
  let scanned = false;
  for (let at = 2; jpeg[at] === 0xff; ) {
    const marker = jpeg[at + 1];
    if (marker === 0xff) { // padding
      at += 1;
      continue;
    }
    if (marker === 0xd9) {
      if (!scanned) return undefined;
      return at + 2 === jpeg.length ? jpeg : jpeg.slice(0, at + 2);
    }
    // Every other part says how long it is. Its content can hold any bytes, so it is stepped over.
    const length = jpeg[at + 2] * 256 + jpeg[at + 3];
    if (!(length >= (marker === 0xda ? 8 : 2))) return undefined;
    at += 2 + length;
    if (marker !== 0xda) continue;
    // Picture data follows. In it, 0xff comes before 0, padding or a restart marker; anything else ends the data.
    if (jpeg[at] !== 0xff || jpeg[at + 1] === 0) scanned = true;
    while (at !== -1 && (jpeg[at] !== 0xff || jpeg[at + 1] === 0 || jpeg[at + 1] === 0xff || (jpeg[at + 1] >= 0xd0 && jpeg[at + 1] <= 0xd7))) at = jpeg.indexOf(0xff, at + 1);
  }
  return undefined;
}

/**
 * Adds the date a photo was taken, and nothing else, to a JPEG as EXIF DateTimeOriginal.
 * Answers undefined when there is no usable date or the bytes are not a JPEG.
 */
export function withCaptureDate(jpeg: Uint8Array, taken: unknown): Uint8Array | undefined {
  if (typeof taken !== "string" || !/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/.test(taken)) return undefined;
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return undefined;
  const segment = [
    0xff, 0xe1, 0, 72, // APP1 and its length
    0x45, 0x78, 0x69, 0x66, 0, 0, // "Exif"
    0x4d, 0x4d, 0, 42, 0, 0, 0, 8, // big-endian TIFF, first directory at 8
    0, 1, 0x87, 0x69, 0, 4, 0, 0, 0, 1, 0, 0, 0, 26, 0, 0, 0, 0, // one entry: the EXIF directory is at 26
    0, 1, 0x90, 0x03, 0, 2, 0, 0, 0, 20, 0, 0, 0, 44, 0, 0, 0, 0, // one entry: DateTimeOriginal, 20 bytes at 44
    ...Array.from(taken, (character) => character.charCodeAt(0)), 0,
  ];
  const dated = new Uint8Array(jpeg.length + segment.length);
  dated.set(jpeg.subarray(0, 2));
  dated.set(segment, 2);
  dated.set(jpeg.subarray(2), 2 + segment.length);
  return dated;
}
