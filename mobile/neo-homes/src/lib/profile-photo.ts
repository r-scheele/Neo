import * as ImagePicker from "expo-image-picker";

export type ProfilePhoto = { contentType: string; dataBase64: string };

export async function pickProfilePhoto(): Promise<ProfilePhoto | null> {
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"], base64: true, exif: false, quality: 1,
    preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
  });
  if (result.canceled || !result.assets[0]) return null;
  const asset = result.assets[0];
  // Native selection may encode JPEG bytes while retaining the original MIME type.
  const data = asset.base64 ?? "";
  const contentType = data.startsWith("/9j/") ? "image/jpeg" : data.startsWith("iVBORw0KGgo") ? "image/png" : data.startsWith("UklGR") ? "image/webp" : "";
  if (!contentType || !data) {
    throw new Error("Choose a JPG, PNG or WebP photo.");
  }
  const byteSize = Math.floor(data.length * 3 / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
  if (byteSize > 5_000_000) {
    throw new Error("Choose a photo up to 5 MB.");
  }
  return { contentType, dataBase64: data };
}
