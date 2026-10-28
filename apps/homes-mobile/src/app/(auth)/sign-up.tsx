import { useRouter } from "expo-router";

import { AuthFooter } from "@/components/auth/auth-footer";
import { AuthScreen } from "@/components/auth/auth-screen";
import { Button } from "@/components/ui";

/**
 * Neo accounts are the WhatsApp participants themselves. There is no
 * separate sign-up here, and no second identity store behind it.
 */
export default function SignUp() {
  const router = useRouter();

  return (
    <AuthScreen
      title={"Start on\nWhatsApp"}
      body="Message Neo on WhatsApp to create your Neo account. It uses the same number you will sign in with here, so your searches, listings and matches are already waiting for you."
      footer={
        <AuthFooter
          prompt="Already have an account?"
          action="Sign in"
          onPress={() => router.replace("/sign-in")}
        />
      }
    >
      <Button title="Back to sign in" trailingIcon="arrowRight" onPress={() => router.replace("/sign-in")} className="mt-2" />
    </AuthScreen>
  );
}
