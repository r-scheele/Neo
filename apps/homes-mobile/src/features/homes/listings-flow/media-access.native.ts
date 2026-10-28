import * as ImagePicker from "expo-image-picker";
import { Linking } from "react-native";

/** Asks for the same library access the picker needs, before a source is chosen. */
export async function requestListingMediaAccess(): Promise<{ granted: boolean; canAskAgain: boolean }> {
  try {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    return { granted: permission.granted, canAskAgain: permission.canAskAgain };
  } catch {
    return { granted: false, canAskAgain: false };
  }
}

/** Sends the lister to the app's Settings page when access was turned off. */
export async function openListingMediaSettings(): Promise<void> {
  try {
    await Linking.openSettings();
  } catch {
    // Opening Settings is best-effort; the sheet keeps its own instructions.
  }
}
