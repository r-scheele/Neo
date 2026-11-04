import { Redirect, Stack } from "expo-router";

import { useLocalAuth } from "@/lib/auth/local-session";

export default function HomesConnectionsLayout() {
  const { isLoaded, isSignedIn, session } = useLocalAuth();
  if (!isLoaded) return null;
  if (!isSignedIn || !session) return <Redirect href="/sign-in" />;
  return (
    <Stack key={`${session.tenantId}:${session.participantId}`} screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" />
      <Stack.Screen name="interest/[matchId]" />
      <Stack.Screen name="request/[interestId]" />
    </Stack>
  );
}
