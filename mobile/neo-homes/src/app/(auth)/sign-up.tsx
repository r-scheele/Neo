import { Redirect } from "expo-router";

/**
 * Verification creates or opens the same canonical WhatsApp participant.
 */
export default function SignUp() {
  return <Redirect href="/sign-in" />;
}
