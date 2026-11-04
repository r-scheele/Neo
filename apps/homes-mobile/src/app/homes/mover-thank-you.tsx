import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { Linking, RefreshControl, ScrollView, View } from "react-native";

import { Alert, Button, EmptyState, IconButton, Skeleton, Text } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";
import { acceptHomesThankYou, confirmHomesHandover, loadHomesRewardBalance, loadHomesThankYous, loadHomesThankYouStatus, newHomesRequestKey, payHomesThankYou, prepareHomesThankYou, reportHomesThankYouProblem, reviewHomesHandover } from "@/features/homes/distance-reward/client";
import type { HomesMoverThankYouStatusV1 } from "@/features/homes/distance-reward/contracts";
import { HomesMoverThankYouDisclosure } from "@/features/homes/distance-reward/thank-you-disclosure";
import { formatNaira } from "@/features/homes/listings/format";

const moverLabels: Record<HomesMoverThankYouStatusV1["moverState"], string> = {
  not_eligible: "Not eligible", potential_thank_you: "Potential thank-you", waiting_for_successful_handover: "Waiting for successful handover",
  waiting_for_seeker_confirmation: "Waiting for the seeker's confirmation", waiting_for_payment: "Waiting for payment", under_review: "Under review",
  earned: "Earned", payout_scheduled: "Payout scheduled", paid: "Paid", rejected_or_reversed: "Rejected or reversed",
};
const seekerLabels: Record<HomesMoverThankYouStatusV1["seekerState"], string> = { not_due_yet: "Not due yet", ready_to_pay: "Ready to pay after confirmed handover",
  secure_payment_pending: "Secure payment pending", payment_confirmed: "Payment confirmed", payment_failed: "Payment failed, retry available", disputed: "Under review", refunded: "Payment reversed" };

export default function HomesThankYouScreen() {
  const { session } = useLocalAuth();
  const params = useLocalSearchParams<{ rewardId?: string; matchId?: string }>();
  return <HomesThankYouContent key={`${session?.sessionId ?? "guest"}:${params.rewardId ?? params.matchId ?? "list"}`} rewardId={params.rewardId} matchId={params.matchId} />;
}
function HomesThankYouContent({ rewardId: initialRewardId, matchId }: { rewardId?: string; matchId?: string }) {
  const router = useRouter();
  const [rewardId, setRewardId] = useState(initialRewardId);
  const [status, setStatus] = useState<HomesMoverThankYouStatusV1 | null>(null);
  const [rewards, setRewards] = useState<Awaited<ReturnType<typeof loadHomesThankYous>>["rewards"]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [handover, setHandover] = useState<{ handoverDigest: string } | null>(null);
  const [problemReview, setProblemReview] = useState(false);
  const [balance, setBalance] = useState<Awaited<ReturnType<typeof loadHomesRewardBalance>> | null>(null);
  const requestKeys = useRef({ review: newHomesRequestKey(), accept: newHomesRequestKey(), handover: newHomesRequestKey(), problem: newHomesRequestKey() });
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++sequence.current;
    setLoading(true);
    try {
      let selected = rewardId;
      if (!selected && matchId) selected = (await prepareHomesThankYou(matchId, requestKeys.current.review)).rewardId;
      if (!selected) { const result = await loadHomesThankYous(); if (current === sequence.current) setRewards(result.rewards); }
      else {
        const next = await loadHomesThankYouStatus(selected);
        const funds = next.viewer === "outgoing_occupant" ? await loadHomesRewardBalance(selected) : null;
        if (current === sequence.current) { setRewardId(selected); setStatus(next); setBalance(funds); }
      }
      if (current === sequence.current) setFailure(null);
    } catch (error) { if (current === sequence.current) setFailure((error as Error).message); }
    finally { if (current === sequence.current) setLoading(false); }
  }, [rewardId, matchId]);
  useFocusEffect(useCallback(() => { void refresh(); return () => { sequence.current++; }; }, [refresh]));
  const run = async (action: () => Promise<void>) => { setBusy(true); setFailure(null); try { await action(); await refresh(); } catch (error) { setFailure((error as Error).message); } finally { setBusy(false); } };
  return <ScrollView className="flex-1 bg-surface" contentContainerClassName="gap-4 px-5 pt-14 pb-10" refreshControl={<RefreshControl refreshing={loading && !!status} onRefresh={() => void refresh()} />}>
    <View className="flex-row items-center justify-between"><Text variant="title">Mover thank-you</Text><IconButton icon="close" accessibilityLabel="Close thank-you" onPress={() => router.back()} /></View>
    {!failure && <Button title="Refresh status" variant="secondary" disabled={loading || busy} onPress={() => void refresh()} />}
    {failure && <><Alert message={failure} tone="danger" /><Button title="Try again" onPress={() => void refresh()} /></>}
    {loading ? <Skeleton className="h-64 rounded-2xl" /> : !failure && status ? <>
      <Text variant="subtitle">{status.viewer === "seeker" ? seekerLabels[status.seekerState] : moverLabels[status.moverState]}</Text>
      <Text>{status.explanation}</Text>
      {balance && <View className="gap-1"><Text>Held balance: {formatNaira(balance.heldMinorUnits)}</Text><Text>Eligible for payout: {formatNaira(balance.eligibleMinorUnits)}</Text><Text variant="footnote" tone="muted">Payout needs verified identity, settled funds and completed payment checks. Production payouts are disabled.</Text></View>}
      <HomesMoverThankYouDisclosure key={status.disclosureDigest} disclosure={status.disclosure} accepted={status.accepted} busy={busy}
        onAccept={status.viewer === "seeker" ? () => void run(async () => { await acceptHomesThankYou(status.rewardId, status.disclosureDigest, requestKeys.current.accept); }) : undefined} />
      <Text variant="caption">Your handover confirmation: {(status.viewer === "seeker" ? status.seekerConfirmedHandover : status.outgoingOccupantConfirmedHandover) ? "Confirmed" : "Not confirmed"}</Text>
      <Text variant="caption">The other person&apos;s confirmation: {(status.viewer === "seeker" ? status.outgoingOccupantConfirmedHandover : status.seekerConfirmedHandover) ? "Confirmed" : "Not confirmed"}</Text>
      {status.canConfirmHandover && !handover && <Button title="Review completed handover" disabled={busy} loading={busy} onPress={() => void run(async () => { setHandover(await reviewHomesHandover(status.rewardId)); })} />}
      {handover && <View className="gap-2"><Text>I confirm that the seeker successfully took this apartment and the handover is complete.</Text><Button title="Confirm successful handover" disabled={busy} loading={busy} onPress={() => void run(async () => { await confirmHomesHandover(status.rewardId, handover.handoverDigest, requestKeys.current.handover); setHandover(null); })} /><Button title="Not completed" variant="secondary" onPress={() => setHandover(null)} /></View>}
      {(status.canPay || (status.viewer === "seeker" && status.seekerState === "secure_payment_pending")) && <Button title={status.seekerState === "payment_failed" ? "Retry sandbox thank-you payment" : status.seekerState === "secure_payment_pending" ? "Resume secure sandbox payment" : "Pay sandbox thank-you"} disabled={busy} loading={busy} onPress={() => void run(async () => {
        const payment = await payHomesThankYou(status.rewardId, status.disclosureDigest);
        if (payment.checkoutUrl) { const url = new URL(payment.checkoutUrl); if (url.protocol !== "https:" || url.hostname !== "checkout.paystack.com") throw new Error("The secure payment address could not be verified."); await Linking.openURL(payment.checkoutUrl); }
      })} />}
      <Button title="Open apartment" variant="secondary" onPress={() => router.push(`/homes/maps-details/apartment/${status.matchId}` as never)} />
      {!problemReview ? <Button title="Report a handover problem" variant="secondary" onPress={() => setProblemReview(true)} /> : <View className="gap-2"><Text>Ask support to review this handover? Payment and payout will be held while it is checked.</Text><Button title="Confirm review request" loading={busy} disabled={busy} onPress={() => void run(async () => { await reportHomesThankYouProblem(status.rewardId, status.disclosureDigest, requestKeys.current.problem); setProblemReview(false); })} /><Button title="Go back" variant="secondary" onPress={() => setProblemReview(false)} /></View>}
    </> : !failure && <>
      {!rewards.length && <EmptyState icon="home" title="No thank-you yet" message="Only an eligible mover-listed apartment can have a thank-you after a successful handover." />}
      {rewards.map((reward) => <Button key={reward.id} title={reward.publicApartmentLabel} variant="secondary" onPress={() => setRewardId(reward.id)} />)}
    </>}
  </ScrollView>;
}
