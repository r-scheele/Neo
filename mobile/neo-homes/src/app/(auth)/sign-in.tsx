import { useRouter } from "expo-router";
import { useState } from "react";

import { Button } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";
import { AuthScaffold } from "@/features/homes/entry-flow/auth-scaffold";
import { EntryField } from "@/features/homes/entry-flow/entry-field";
import { signInFailure } from "@/features/homes/entry-flow/auth-errors";

/**
 * Sign in with the WhatsApp number already used with Neo.
 *
 * The phone step is this screen; the code step is the pushed verify screen,
 * so both match their handoff frames. The challenge id and masked number are
 * carried in the route params, and the guard performs the navigation once the
 * session exists.
 */
export default function SignIn() {
  const router = useRouter();
  const { requestWhatsAppChallenge } = useLocalAuth();
  const [phone, setPhone] = useState("");
  const [fieldError, setFieldError] = useState<string>();
  const [notice, setNotice] = useState<{ tone: "info" | "danger"; message: string }>();
  const [busy, setBusy] = useState(false);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/onboarding" as never);
  };

  const sendCode = async () => {
    setNotice(undefined);
    setFieldError(undefined);
    const text = phone.trim();
    if (!text) {
      setFieldError("Enter the WhatsApp number you use with Neo.");
      return;
    }
    const digits = text.replace(/\D/g, "");
    const valid = text.trim().startsWith("+") && !digits.startsWith("234")
      ? /^[1-9]\d{7,14}$/.test(digits)
      : /^0\d{10}$/.test(digits) ||
      /^234\d{10}$/.test(digits) ||
      /^\d{10}$/.test(digits);
    if (!valid) {
      setFieldError("Enter a valid WhatsApp number. Outside Nigeria, start with +.");
      return;
    }
    setBusy(true);
    try {
      const challenge = await requestWhatsAppChallenge(text);
      router.push({
        pathname: "/verify",
        params: {
          challengeId: challenge.challengeId,
          phone: text,
          maskedPhone: challenge.maskedPhone,
          preview: challenge.verificationCodePreview ?? "",
        },
      } as never);
    } catch (caught) {
      const failure = signInFailure(caught);
      if (failure.field) setFieldError(failure.field);
      if (failure.notice) setNotice(failure.notice);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthScaffold
      onBack={back}
      title={"Welcome to\nNeo"}
      body="Enter your WhatsApp number to create or open your Neo account. Your searches, listings and matches stay together."
      notice={notice?.message}
      noticeTone={notice?.tone}
      onDismissNotice={() => setNotice(undefined)}
      footer={
        <>
          <Button
            title="Send code"
            trailingIcon="arrowRight"
            loading={busy}
            disabled={busy || !!fieldError}
            onPress={() => void sendCode()}
          />
        </>
      }
    >
      <EntryField
        label="WhatsApp number"
        value={phone}
        onChangeText={(text) => {
          // Keep only digits and a leading + (another country's code) so number-pad input,
          // paste and iOS autofill all land as one canonical number instead of a partial value.
          const plus = text.trim().startsWith("+") ? "+" : "";
          // "(0)" in a pasted "+44 (0)7700 900123" is not dialled from abroad.
          const dialled = plus ? text.replace("(0)", "") : text;
          setPhone(plus + dialled.replace(/\D/g, "").slice(0, plus ? 15 : 13));
          setFieldError(undefined);
          setNotice(undefined);
        }}
        placeholder="0803 000 0000"
        icon="chat"
        keyboardType="phone-pad"
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        invalid={!!fieldError}
        message={fieldError}
        onSubmitEditing={() => void sendCode()}
      />
    </AuthScaffold>
  );
}
