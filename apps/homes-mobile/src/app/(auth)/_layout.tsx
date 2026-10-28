import { Stack } from "expo-router";

/**
 * The signed-out identity flow from the handoff. The phone step (sign-in) and
 * the code step (verify) are separate pushed screens, matching their frames;
 * sign-up only explains that the WhatsApp number is the account.
 */
export default function AuthLayout() {
  return (
    <Stack screenOptions={{ headerShown: false, animation: "slide_from_right" }}>
      <Stack.Screen name="sign-in" />
      <Stack.Screen name="verify" />
      <Stack.Screen name="sign-up" />
    </Stack>
  );
}
