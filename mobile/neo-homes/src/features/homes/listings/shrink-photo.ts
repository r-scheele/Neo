import { requireOptionalNativeModule } from "expo";
import { File } from "expo-file-system";
import { Image } from "expo-image";
import type { ImageManipulator } from "expo-image-manipulator";
import type { ImagePickerAsset } from "expo-image-picker";
import { Platform } from "react-native";

import { firstPicture, withCaptureDate } from "./media-policy";

/** Same long side as the server's own copies. */
const LONG_SIDE = 1600;
/** The same picture quality on both: Apple's encoder makes larger, cleaner files at the same number. */
const QUALITY = Platform.OS === "ios" ? 0.6 : 0.8;

/**
 * Makes a smaller, upright JPEG of a camera photo, without its location. Answers undefined when
 * the original should be sent: other formats, a photo that is small and upright already, or any failure.
 * The caller deletes the returned file.
 */
export async function shrinkListingPhoto(asset: ImagePickerAsset, contentType: string, byteSize: number): Promise<File | undefined> {
  const heic = contentType === "image/heic" || contentType === "image/heif";
  if (!heic && contentType !== "image/jpeg") return undefined;
  const longSide = Math.max(asset.width, asset.height);
  // The server drops the tag that says which way is up, so a photo that needs it is turned at any size.
  const turned = Number(asset.exif?.Orientation) > 1;
  if (!heic && !turned && longSide > 0 && longSide <= LONG_SIDE) return undefined;

  // Older builds do not have this module. Importing the package there would crash the app, even inside a try.
  const manipulator = requireOptionalNativeModule<typeof ImageManipulator>("ExpoImageManipulator");
  if (!manipulator) return undefined;

  const held: { release: () => void }[] = [];
  let smaller: File | undefined;
  try {
    // expo-image decodes straight to the small size. The manipulator alone would hold the whole photo in memory.
    const loaded = await Image.loadAsync({ uri: asset.uri }, { maxWidth: LONG_SIDE, maxHeight: LONG_SIDE });
    held.push(loaded);
    const context = manipulator.manipulate(loaded);
    held.push(context);
    const rendered = await context.renderAsync();
    held.push(rendered);
    smaller = new File((await rendered.saveAsync({ compress: QUALITY })).uri);
    const saved = await smaller.bytes();
    // A phone without free space can save half a photo and report no error.
    const picture = firstPicture(saved);
    if (!picture) throw new Error("The small photo is cut off.");
    // Renters are told when a photo was taken, so the date stays. The location does not.
    const ready = withCaptureDate(picture, asset.exif?.DateTimeOriginal) ?? picture;
    if (ready !== saved) smaller.write(ready);
    if (smaller.size === ready.length && (heic || turned || smaller.size < byteSize)) return smaller;
  } catch {
    // The original is sent instead.
  } finally {
    for (const ref of held) quietly(() => ref.release());
  }
  quietly(() => smaller?.delete());
  return undefined;
}

/** Clean-up that fails must not lose the photo. */
export function quietly(cleanUp: () => void): void {
  try {
    cleanUp();
  } catch {
    // The system frees the memory and clears the cache folder.
  }
}
