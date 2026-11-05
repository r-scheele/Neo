import { Stack } from "expo-router";

import { useLocalAuth } from "@/lib/auth/local-session";

// The Neo Homes screens live outside the shared tab group, so this layout
// guards them itself: a signed-in participant only, never a demo account.
export default function HomesSearchAgentLayout() {
  const auth = useLocalAuth();
  const { isLoaded, isSignedIn } = auth;
  const session = auth.session;
  const signedIn = !!(isSignedIn && session?.participantId && session.tenantId);

  if (!isLoaded) return null;

  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Protected guard={signedIn}>
        <Stack.Screen name="index" />
        <Stack.Screen name="create" />
        <Stack.Screen name="searches" />
        <Stack.Screen name="matches" />
      </Stack.Protected>
      <Stack.Protected guard={!signedIn}>
        <Stack.Screen name="sign-in-required" />
      </Stack.Protected>
    </Stack>
  );
}
