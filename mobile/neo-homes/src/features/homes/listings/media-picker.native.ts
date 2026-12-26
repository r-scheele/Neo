import { File } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { Platform } from "react-native";

import { listingMediaError, type ListingMediaSource, type MediaPickerResult } from "./media-policy";
import { quietly, shrinkListingPhoto } from "./shrink-photo";

export { mediaClientId, type ListingMediaSource, type MediaPickerResult, type PickedListingMedia } from "./media-policy";

export async function pickListingMedia(source: ListingMediaSource = "library"): Promise<MediaPickerResult> {
  let smaller: File | undefined;
  try {
    const options = {
      mediaTypes: ["images", "videos"] as ImagePicker.MediaType[],
      allowsEditing: false,
      quality: 1,
      exif: true,
      preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
    };
    let result: ImagePicker.ImagePickerResult;
    if (source === "camera") {
      const permission = await ImagePicker.requestCameraPermissionsAsync();
      if (!permission.granted) {
        return { ok: false, reason: "Allow camera access in Settings to capture a photo or video. Your draft is saved." };
      }
      result = await ImagePicker.launchCameraAsync(options);
    } else {
      // iOS needs library access for original videos, before the selection dialog.
      if (Platform.OS === "ios") {
        const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!permission.granted) {
          return { ok: false, reason: "Allow photo library access in Settings to choose a photo or video. Your draft is saved." };
        }
      }
      result = await ImagePicker.launchImageLibraryAsync(options);
    }
    if (result.canceled || !result.assets[0]) return { ok: false, reason: "No photo or video was chosen." };
    const asset = result.assets[0];
    const original = new File(asset.uri);
    const originalType = asset.mimeType ?? original.type;
    smaller = await shrinkListingPhoto(asset, originalType, original.size);
    const file = smaller ?? original;
    const contentType = smaller ? "image/jpeg" : originalType;
    const byteSize = file.size;
    const failure = listingMediaError(contentType, byteSize);
    if (failure) return { ok: false, reason: failure };
    const dataBase64 = await file.base64();
    if (!dataBase64) return { ok: false, reason: "That photo or video could not be read." };
    const extensions: Record<string, string> = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm" };
    const name = (asset.fileName ?? "listing-media").replace(/\.[^.]*$/, "");
    return { ok: true, media: { fileName: `${name}${extensions[contentType]}`, contentType, byteSize, dataBase64 } };
  } catch {
    return { ok: false, reason: "That photo or video could not be opened. Your saved draft is unchanged." };
  } finally {
    quietly(() => smaller?.delete());
  }
}
