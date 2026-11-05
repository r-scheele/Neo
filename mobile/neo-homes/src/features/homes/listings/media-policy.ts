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
