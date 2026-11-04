import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { RefreshControl, ScrollView, View } from "react-native";

import { Alert, Button, EmptyState, IconButton, Text, Toggle } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";
import { formatNaira } from "@/features/homes/listings/format";
import { loadHomesMoverDeclarations, loadHomesMoverLedger, loadHomesMoverOperations, newHomesRequestKey, reviewHomesMoverDeclaration } from "@/features/homes/distance-reward/client";

export default function HomesMoverReviewScreen() {
  const { session } = useLocalAuth();
  return <HomesMoverReviewContent key={session?.sessionId ?? "guest"} />;
}
function HomesMoverReviewContent() {
  const router = useRouter();
  const { user } = useLocalAuth();
  const operations = user?.staffRole === "ops_admin" || user?.staffRole === "super_admin";
  const [declarations, setDeclarations] = useState<Awaited<ReturnType<typeof loadHomesMoverDeclarations>>["declarations"]>([]);
  const [rewards, setRewards] = useState<Awaited<ReturnType<typeof loadHomesMoverOperations>>["items"]>([]);
  const [ledger, setLedger] = useState<Awaited<ReturnType<typeof loadHomesMoverLedger>> | null>(null);
  const [selection, setSelection] = useState<{listingId:string;matchId:string;decision:"verify"|"reject"|"revoke";sourceEventId:string} | null>(null);
  const [occupancyConfirmed, setOccupancyConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<string | null>(null);
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++sequence.current; setLoading(true);
    try { const [people, money] = await Promise.all([loadHomesMoverDeclarations(), loadHomesMoverOperations()]); if (current === sequence.current) { setDeclarations(people.declarations);setRewards(money.items);setFailure(null); } }
    catch (error) { if (current === sequence.current) setFailure((error as Error).message); }
    finally { if (current === sequence.current) setLoading(false); }
  },[]);
  useFocusEffect(useCallback(() => { void refresh(); return () => {sequence.current++;}; },[refresh]));
  const run = async (action:()=>Promise<void>) => {setBusy(true);setFailure(null);try {await action();await refresh();}catch(error){setFailure((error as Error).message);}finally{setBusy(false);}};
  return <ScrollView className="flex-1 bg-surface" contentContainerClassName="gap-4 px-5 pt-14 pb-10" refreshControl={<RefreshControl refreshing={loading} onRefresh={()=>void refresh()} />}>
    <View className="flex-row items-center justify-between"><Text variant="title">Mover review</Text><IconButton icon="close" accessibilityLabel="Close mover review" onPress={()=>router.back()} /></View>
    {!failure && <Button title="Refresh reviews" variant="secondary" disabled={loading || busy} onPress={()=>void refresh()} />}
    {failure && <><Alert message={failure} tone="danger"/><Button title="Try again" onPress={()=>void refresh()}/></>}
    <Text>Support can read the review queue. Operations staff verify occupancy and inspect the payment ledger.</Text>
    {!loading && !failure && <>
    {declarations.map((item)=><View key={`${item.listing_id}:${item.match_id}`} className="gap-2 rounded-2xl border border-border p-4">
      <Text variant="subtitle">{item.apartment_type ?? "Apartment"}, {item.area_label ?? "area not supplied"}</Text><Text>Occupancy declaration: {item.status}</Text>
      <Button title="Open inspection records" variant="secondary" onPress={()=>router.push("/homes/inspection-trust/requests" as never)}/>
      {operations && <View className="gap-2">{(["verify","reject","revoke"] as const).map((decision)=><Button key={decision} title={decision==="verify"?"Review occupancy verification":decision==="reject"?"Review rejection":"Review revocation"} variant="secondary" disabled={busy} onPress={()=>{setSelection({listingId:item.listing_id,matchId:item.match_id,decision,sourceEventId:newHomesRequestKey()});setOccupancyConfirmed(false);}}/>)}</View>}
    </View>)}
    {selection && <View className="gap-3 rounded-2xl border border-border p-4"><Text variant="subtitle">Confirm {selection.decision === "verify" ? "occupancy verification" : selection.decision === "reject" ? "rejection" : "revocation"}</Text>
      {selection.decision === "verify" && <View className="flex-row items-center gap-3"><Text className="flex-1">I independently checked that this person currently lives in this apartment and is moving out. I reviewed the completed inspection.</Text><Toggle accessibilityLabel="Confirm independently verified current occupancy" value={occupancyConfirmed} onValueChange={setOccupancyConfirmed}/></View>}
      <Button title="Confirm review decision" loading={busy} disabled={busy || (selection.decision==="verify"&&!occupancyConfirmed)} onPress={()=>void run(async()=>{
        await reviewHomesMoverDeclaration({...selection,currentOccupancyConfirmed:occupancyConfirmed});setSelection(null);
      })}/><Button title="Cancel review" variant="secondary" onPress={()=>setSelection(null)}/></View>}
    {rewards.map((item)=><View key={item.reward_id} className="gap-2 rounded-2xl border border-border p-4"><Text>Payment: {item.payment_status}. Payout: {item.payout_status}.</Text>{operations && <Button title="Inspect ledger" variant="secondary" onPress={()=>void run(async()=>{setLedger(await loadHomesMoverLedger(item.reward_id));})}/>}</View>)}
    {!loading&&!failure&&!declarations.length&&!rewards.length&&<EmptyState icon="home" title="No mover reviews waiting" message="New eligible declarations and payment reviews will appear here."/>}
    {ledger&&<View className="gap-2 rounded-2xl border border-border p-4"><Text variant="subtitle">Sandbox ledger</Text><Text>Accepted thank-you: {formatNaira(ledger.acceptedMinorUnits)}</Text><Text>Provider-confirmed capture: {formatNaira(ledger.capturedMinorUnits)}</Text><Text>Balance check: {ledger.balanced?"Balanced":"Needs review"}</Text>{ledger.transactions.map((entry)=><View key={entry.id}><Text>Debit {formatNaira(entry.debit_total)}, credit {formatNaira(entry.credit_total)}</Text><Text variant="footnote" tone="muted">{entry.reversal_of_transaction_id?"Reversal of a posted allocation":"Posted allocation"}</Text></View>)}<Text variant="footnote">Production payout remains disabled.</Text></View>}
    </>}
  </ScrollView>;
}
