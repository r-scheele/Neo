import { Stack } from "expo-router";

/**
 * The staff area is a single bounded workspace. The screen itself checks the
 * canonical session before it shows anything, and the backend checks the same
 * role on every request.
 */
export default function StaffOperationsLayout() {
  return <Stack screenOptions={{ headerShown: false }} />;
}
