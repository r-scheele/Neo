import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { ScrollView, View } from "react-native";

import { Alert, Button, IconButton, Skeleton, Text, Toggle } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";
import { declareHomesMover, loadHomesListingRelationships, loadHomesMoverEligibility, newHomesRequestKey } from "@/features/homes/distance-reward/client";

export default function HomesMoverEligibilityScreen() {
  const { session } = useLocalAuth();
  const { listingId } = useLocalSearchParams<{ listingId?: string }>();
  return <HomesMoverEligibilityContent key={`${session?.sessionId ?? "guest"}:${listingId ?? "missing"}`} listingId={listingId} />;
}
function HomesMoverEligibilityContent({ listingId }: { listingId?: string }) {
  const router = useRouter();
  const [config, setConfig] = useState<Awaited<ReturnType<typeof loadHomesListingRelationships>> | null>(null);
  const [eligibility, setEligibility] = useState<Awaited<ReturnType<typeof loadHomesMoverEligibility>> | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [declared, setDeclared] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const request = useRef<{ fingerprint: string; key: string } | null>(null);
  useFocusEffect(useCallback(() => {
    let current = true;
    if (attempt > 0) setFailure(null);
    if (!listingId) { setFailure("Open mover eligibility from a listing in your account."); return; }
    void Promise.all([loadHomesListingRelationships(), loadHomesMoverEligibility(listingId)]).then(([choices, state]) => {
      if (current) { setConfig(choices); setEligibility(state); setSelected(state.relationshipCode); setFailure(null); }
    }).catch((error: Error) => { if (current) setFailure(error.message); });
    return () => { current = false; };
  }, [listingId, attempt]));
  const choice = config?.relationships.find((value) => value.code === selected);
  return <ScrollView className="flex-1 bg-surface" contentContainerClassName="gap-4 px-5 pt-14 pb-10">
    <View className="flex-row items-center justify-between"><Text variant="title">Mover eligibility</Text><IconButton icon="close" accessibilityLabel="Close mover eligibility" onPress={() => router.back()} /></View>
    <Text>This question applies only to this listing. You can still seek a home and list another home.</Text>
    {failure && <><Alert message={failure} tone="danger" /><Button title="Try again" onPress={() => setAttempt((value) => value + 1)} /></>}
    {!config || !eligibility ? !failure && <Skeleton className="h-48 rounded-2xl" /> : <>
      <Text variant="subtitle">Your relationship to this apartment</Text>
      {config.relationships.map((relationship) => <Button key={relationship.code} title={`${selected === relationship.code ? "Selected: " : ""}${relationship.label}`} variant="secondary" disabled={busy} onPress={() => { setSelected(relationship.code); setDeclared(false); }} />)}
      {choice?.outgoing_occupant && <View className="flex-row items-center justify-between gap-3"><Text className="flex-1">{config.occupancyDeclaration}</Text><Toggle accessibilityLabel={config.occupancyDeclaration} value={declared} disabled={busy} onValueChange={setDeclared} /></View>}
      <Text tone="muted">{eligibility.explanation}</Text>
      <Text variant="caption">{eligibility.verified ? "Current occupancy has been verified." : "This declaration alone does not verify occupancy or earn a thank-you."}</Text>
      <Button title="Save listing relationship" disabled={!choice || busy || (choice.outgoing_occupant && !declared)} loading={busy} onPress={() => {
        if (!choice || !listingId) return;
        const body = { listingId, expectedVersion: eligibility.listingVersion, relationshipCode: choice.code,
          ...(choice.outgoing_occupant ? { declaration: config.occupancyDeclaration } : {}) };
        const fingerprint = JSON.stringify(body);
        if (request.current?.fingerprint !== fingerprint) request.current = { fingerprint, key: newHomesRequestKey() };
        setBusy(true); setFailure(null);
        void declareHomesMover({ ...body, sourceEventId: request.current.key }).then(async () => {
          setEligibility(await loadHomesMoverEligibility(listingId)); request.current = null;
        }).catch((error: Error) => setFailure(error.message)).finally(() => setBusy(false));
      }} />
    </>}
  </ScrollView>;
}
