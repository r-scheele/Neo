import { Redirect, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { Linking, Pressable, View } from "react-native";

import { Button, Text } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";
import { AuthLink, AuthScaffold, FieldError } from "@/features/homes/entry-flow/auth-scaffold";
import { resendFailure, verifyFailure } from "@/features/homes/entry-flow/auth-errors";
import { OtpInput } from "@/features/homes/entry-flow/otp-input";

const RESEND_SECONDS = 30;

/**
 * The six-digit code step.
 *
 * Every state lives here: empty, partial, resend cooldown, resending,
 * verifying, wrong code and expired code. The challenge id travels in the
 * route params; resending replaces it in place. The root guard moves the
 * guest on once the session exists, so this screen never navigates after a
 * successful verify.
 */
export default function Verify() {
  const router = useRouter();
  const { challengeId: initialChallengeId, phone, maskedPhone, preview } = useLocalSearchParams<{
    challengeId?: string;
    phone?: string;
    maskedPhone?: string;
    preview?: string;
  }>();
  const { verifyWhatsAppChallenge, requestWhatsAppChallenge } = useLocalAuth();

  const [challengeId, setChallengeId] = useState(initialChallengeId);
  const [masked, setMasked] = useState(maskedPhone);
  const [code, setCode] = useState(() => (initialChallengeId ? preview ?? "" : ""));
  const [hasCodePreview, setHasCodePreview] = useState(Boolean(preview));
  const [invalid, setInvalid] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string>();
  const [notice, setNotice] = useState<{ tone: "info" | "danger"; message: string }>();
  const [verifying, setVerifying] = useState(false);
  const [resending, setResending] = useState(false);
  const [cooldown, setCooldown] = useState(() => (initialChallengeId ? RESEND_SECONDS : 0));

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((seconds) => seconds - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  if (!initialChallengeId && !phone) return <Redirect href="/sign-in" />;

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/sign-in" as never);
  };

  const useAnotherNumber = () => router.replace("/sign-in" as never);

  const verify = async () => {
    setNotice(undefined);
    setErrorMessage(undefined);
    setInvalid(false);
    if (!challengeId) {
      setNotice({ tone: "danger", message: "Request a verification code first." });
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      setInvalid(true);
      setErrorMessage("Enter the 6-digit code from WhatsApp.");
      return;
    }
    setVerifying(true);
    try {
      await verifyWhatsAppChallenge({ challengeId, code });
    } catch (caught) {
      const failure = verifyFailure(caught);
      if (failure.notice) setNotice(failure.notice);
      if (failure.invalid) {
        setInvalid(true);
        setErrorMessage("That code isn't right. Check the message and try again.");
      }
      if (failure.expired) {
        setInvalid(true);
        setErrorMessage("That code expired. Request a new one.");
        setCooldown(0);
      }
    } finally {
      setVerifying(false);
    }
  };

  const resend = async () => {
    if (cooldown > 0 || resending || verifying || !phone) return;
    setResending(true);
    setNotice(undefined);
    setErrorMessage(undefined);
    setInvalid(false);
    try {
      const challenge = await requestWhatsAppChallenge(phone);
      setChallengeId(challenge.challengeId);
      setMasked(challenge.maskedPhone);
      setCode(challenge.verificationCodePreview ?? "");
      setHasCodePreview(Boolean(challenge.verificationCodePreview));
      setCooldown(RESEND_SECONDS);
    } catch (caught) {
      const failure = resendFailure(caught);
      if (failure.notice) setNotice(failure.notice);
      if (failure.expired) setCooldown(0);
    } finally {
      setResending(false);
    }
  };

  const canVerify = challengeId !== undefined && code.length === 6 && !verifying && !resending;

  return (
    <AuthScaffold
      onBack={back}
      title={"Enter your\ncode"}
      body={hasCodePreview
        ? "Your local test code is filled in below. No WhatsApp message was sent. Verify it to open your Neo account."
        : `Enter the 6-digit code from WhatsApp for ${masked ?? "your number"} to open your Neo account. Delivery may take a moment.`}
      notice={notice?.message}
      noticeTone={notice?.tone}
      onDismissNotice={() => setNotice(undefined)}
      footer={
        <>
          <Button title="Verify and continue" loading={verifying} disabled={!canVerify} onPress={() => void verify()} />
          <Button title="Open WhatsApp" variant="secondary" disabled={verifying || resending} onPress={() => {
            setNotice(undefined);
            void Linking.openURL("whatsapp://").catch(() => {
              setNotice({ tone: "danger", message: "WhatsApp couldn’t open. Open it on your phone, then return here with the code." });
            });
          }} />
          <AuthLink prompt="Wrong number?" action="Use another number" disabled={verifying} onPress={useAnotherNumber} />
        </>
      }
    >
      <View className="gap-3">
        <Text variant="label">Verification code</Text>
        <OtpInput
          value={code}
          onChange={(next) => {
            setCode(next);
            setInvalid(false);
            setErrorMessage(undefined);
            setNotice(undefined);
          }}
          invalid={invalid}
          editable={!verifying && !resending}
        />
        <FieldError message={errorMessage} />
        <View className="min-h-11 flex-row items-center gap-1.5">
          <Text variant="caption" tone="muted">
            Didn’t get it?
          </Text>
          {resending || verifying || cooldown > 0 ? (
            <Text variant="caption" tone="muted" className="tabular-nums">
              {resending || verifying ? "Resend code" : `Resend in ${cooldown}s`}
            </Text>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Resend code"
              hitSlop={12}
              onPress={() => void resend()}
              className="active:opacity-70"
            >
              <Text variant="caption" tone="accent" className="font-jakarta-semibold">
                Resend code
              </Text>
            </Pressable>
          )}
        </View>
      </View>
    </AuthScaffold>
  );
}
