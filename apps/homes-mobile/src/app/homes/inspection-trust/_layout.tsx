import { Redirect, Stack } from "expo-router";

import { InspectionTrustProvider } from "@/features/homes/inspection-trust/provider";
import { useLocalAuth } from "@/lib/auth/local-session";

// The inspection and listing trust screens. The provider gives them the one
// shared client, so no screen holds its own session or base URL.
export default function InspectionTrustLayout() {
  const { isLoaded, session } = useLocalAuth();
  if (!isLoaded) return null;
  if (!session) return <Redirect href="/sign-in" />;
  return (
    <InspectionTrustProvider key={session.sessionId}>
      <Stack screenOptions={{ headerShown: false }} />
    </InspectionTrustProvider>
  );
}
