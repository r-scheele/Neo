import { LISTING_MEDIA_ACCEPT, listingMediaError, type ListingMediaSource, type MediaPickerResult } from "./media-policy";

export { mediaClientId, type ListingMediaSource, type MediaPickerResult, type PickedListingMedia } from "./media-policy";

export async function pickListingMedia(source: ListingMediaSource = "library"): Promise<MediaPickerResult> {
  const documentRef = (globalThis as { document?: Document }).document;
  if (!documentRef) {
    return { ok: false, reason: "This device cannot pick photos. Your draft is saved." };
  }
  return await new Promise<MediaPickerResult>((resolve) => {
    const input = documentRef.createElement("input");
    input.type = "file";
    input.accept = LISTING_MEDIA_ACCEPT;
    // On mobile browsers this asks for the camera; desktop ignores it.
    if (source === "camera") input.setAttribute("capture", "environment");
    input.style.display = "none";
    input.oncancel = () => {
      input.remove();
      resolve({ ok: false, reason: "No photo or video was chosen." });
    };
    input.onchange = () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) {
        resolve({ ok: false, reason: "No photo or video was chosen." });
        return;
      }
      const contentType = file.type || (file.name.toLowerCase().endsWith(".mov") ? "video/quicktime" : "");
      const failure = listingMediaError(contentType, file.size);
      if (failure) {
        resolve({ ok: false, reason: failure });
        return;
      }
      const reader = new FileReader();
      reader.onerror = () => resolve({ ok: false, reason: "That photo or video could not be read." });
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const base64 = result.slice(result.indexOf(",") + 1);
        if (!base64) {
          resolve({ ok: false, reason: "That photo or video could not be read." });
          return;
        }
        resolve({
          ok: true,
          media: {
            fileName: file.name || "listing-photo.jpg",
            contentType,
            dataBase64: base64,
            byteSize: file.size,
          },
        });
      };
      reader.readAsDataURL(file);
    };
    documentRef.body.appendChild(input);
    input.click();
  });
}

