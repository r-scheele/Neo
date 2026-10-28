import { useLocalAuth } from "@/lib/auth/local-session";
import { Redirect, type Href } from "expo-router";
import { useEffect, useState } from "react";
import { Linking } from "react-native";

// Routes that belong to a signed-in participant. A cold-start deep link to one
// of these is why onboarding exists; show the handoff's protected-route card
// instead of the first-run slides.
const PROTECTED_PATH = /^(home|profile|visits|homes|account)(\/|$)/;

// The anchor route: the root layout only renders once the session has loaded,
// and the native splash (expo-splash-screen, ink background) covers the wait.
export default function Index() {
  const { isSignedIn } = useLocalAuth();
  const [signedOutHref, setSignedOutHref] = useState<Href | null>(null);

  useEffect(() => {
    if (isSignedIn) return;
    let active = true;
    Linking.getInitialURL()
      .then((url) => {
        if (!active) return;
        const path = url?.split("/--/")[1]?.split("?")[0] ?? "";
        setSignedOutHref(PROTECTED_PATH.test(path) ? "/onboarding?protected=1" : "/onboarding");
      })
      .catch(() => {
        if (active) setSignedOutHref("/onboarding");
      });
    return () => {
      active = false;
    };
  }, [isSignedIn]);

  if (isSignedIn) return <Redirect href="/home" />;
  if (signedOutHref) return <Redirect href={signedOutHref} />;
  return null;
}
