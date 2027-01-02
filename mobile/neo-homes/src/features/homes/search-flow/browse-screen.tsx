import { useFocusEffect, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useCallback, useRef, useState } from "react";
import { Keyboard, RefreshControl, ScrollView, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Alert, Button, IconButton, Skeleton, Text, TextField } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";
import { apiJson } from "@/lib/local-api";
import { formatNairaMinorUnits } from "@/lib/homes/format";
import { keepBrowse, lastBrowse, recentEnough, type KeptBrowse } from "@/lib/homes/last-browse";
import type { BrowseBudgetReplies } from "@/features/homes/search-agent/api";

type Listing = { id: string; apartmentType?: string; areaLabel?: string; rentMinorUnits?: number; rentPeriod?: "monthly" | "annual"; availabilityDate?: string;
  rentalCosts?: { complete: boolean; totalPackageMinorUnits?: number; charges: { feeTypeId: string; label: string; amountMinorUnits?: number; inclusion: string }[] } };
type Results = { listings: Listing[]; clarification?: string; budgetStep?: "confirm" | "meaning" | "replace"; budgetApplied?: boolean };

type BrowseQuery = { text: string; sort: string } & BrowseBudgetReplies;

// After this long without an answer the screen stops saying it is checking. The request goes on.
const LATE_MS = 15_000;

export default function BrowseScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { fontScale } = useWindowDimensions();
  const { isSignedIn, user } = useLocalAuth();
  const account = user ? `${user.tenantId}:${user.id}` : undefined;
  const [text, setText] = useState("");
  const [query, setQuery] = useState<BrowseQuery>({ text: "", sort: "newest" });
  const [answer, setAnswer] = useState("");
  const [response, setResponse] = useState<KeptBrowse<Results> & { query: BrowseQuery } | undefined>(() => {
    const kept = lastBrowse<Results>();
    return kept?.data.listings.length ? { query, ...kept } : undefined;
  });
  const results = response?.query === query && response.account === account ? response.data : undefined;
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pulled, setPulled] = useState(false);
  const [openId, setOpenId] = useState<string>();
  const pending = useRef<AbortController | undefined>(undefined);
  const load = useCallback(() => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setFailed(false);
    setResponse(current => current && recentEnough(current.at) ? current : undefined);
    const late = setTimeout(() => { if (!controller.signal.aborted) { setFailed(true); setPulled(false); } }, LATE_MS);
    const params = new URLSearchParams({ text: query.text, sort: query.sort });
    if (query.budgetConfirmation) params.set("budgetConfirmation", query.budgetConfirmation);
    if (query.budgetAnswer) params.set("budgetAnswer", query.budgetAnswer);
    if (query.budgetMeaning) params.set("budgetMeaning", query.budgetMeaning);
    apiJson<Results>(`/api/homes/listings/browse?${params}`, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        const received = { account, data, at: Date.now() };
        // Only the list a new Search screen asks for is kept, so it always matches the empty box and "newest".
        if (!query.text && query.sort === "newest") keepBrowse(received);
        setResponse({ query, ...received });
        setFailed(false);
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); })
      .finally(() => {
        clearTimeout(late);
        if (!controller.signal.aborted) { setLoading(false); setPulled(false); }
      });
    return () => pending.current?.abort();
  }, [query, account]);
  useFocusEffect(load);
  const search = () => {
    Keyboard.dismiss();
    const next = text.trim();
    setText(next);
    setAnswer("");
    if (next === query.text && !query.budgetConfirmation && !query.budgetAnswer) load();
    else setQuery({ text: next, sort: query.sort });
  };
  const submitBudget = () => {
    const reply = answer.trim();
    if (!reply || !results?.budgetStep) return;
    Keyboard.dismiss();
    setAnswer("");
    if (results.budgetStep === "replace") {
      setQuery({ text: query.text, sort: query.sort, budgetConfirmation: "no", budgetAnswer: reply });
    } else if (query.budgetConfirmation && query.budgetAnswer) {
      setQuery({ ...query, budgetMeaning: reply });
    } else if (results.budgetStep === "confirm" || !query.budgetConfirmation) {
      setQuery({ text: query.text, sort: query.sort, budgetConfirmation: reply });
    } else {
      setQuery({ ...query, budgetAnswer: reply });
    }
  };
  return <View className="flex-1 bg-surface" style={{ paddingTop: insets.top + 8 }}><ScrollView className="flex-1" contentContainerClassName="gap-5 px-5 pb-28"
    keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" refreshControl={<RefreshControl refreshing={pulled && !!results} onRefresh={() => { setPulled(true); load(); }} />}>
    <StatusBar style="dark" />
    <View className="items-start">
      <IconButton icon="chevronLeft" variant="outline" size="nav" accessibilityLabel="Back" onPress={() => router.canGoBack() ? router.back() : router.replace(isSignedIn ? "/home" : "/onboarding")} />
    </View>
    <Text variant="heading" accessibilityRole="header">Find an apartment</Text>
    <Text tone="muted">Browse available apartments. WhatsApp alerts start only after you save a request and agree to alerts.</Text>
    <View className="gap-2">
      <Text variant="label">Area, apartment type and budget</Text>
      <TextField accessibilityLabel="Area, apartment type and budget" value={text} onChangeText={setText} placeholder="2 bedroom in Gwarinpa" returnKeyType="search" onSubmitEditing={search} style={{ height: 56 * Math.max(1, fontScale) }} />
    </View>
    <Button title="Search apartments" onPress={search} style={{ height: "auto", minHeight: 56, paddingVertical: 12 }} />
    <Text variant="caption" tone="muted">Say “rent” and the period for rent only, or “Total package” for all included charges.</Text>
    <Button title={query.sort === "newest" ? "Sort: newest" : "Sort: lowest annual rent"} variant="secondary" size="sm" style={{ height: "auto", minHeight: 44, paddingVertical: 12 }} onPress={() => setQuery(current => ({ ...current, sort: current.sort === "newest" ? "rent_asc" : "newest" }))} />
    {failed && (results || !loading) ? <Alert tone="danger" message={results ? "Could not refresh this list. Prices and availability may have changed. Press Search apartments to try again." : "Could not load available apartments. Please try again."} /> : null}
    {results?.clarification ? <Alert message={results.clarification} /> : null}
    {results?.budgetStep ? <View className="gap-2">
      <TextField accessibilityLabel="Budget reply" value={answer} onChangeText={setAnswer} maxLength={600} returnKeyType="go" onSubmitEditing={submitBudget} />
      <Button title="Apply budget reply" variant="secondary" onPress={submitBudget} />
    </View> : null}
    {loading && !results ? <Skeleton className="h-40 rounded-lg" /> : !failed && !results?.clarification && results?.listings.length === 0 ? <Text>No suitable available apartments found. Try another area or budget.</Text> : null}
    {results?.listings.map(listing => <View key={listing.id} className="gap-2 rounded-lg border border-border p-4">
      <Text variant="title">{listing.apartmentType ?? "Apartment"}</Text>
      <Text>{listing.areaLabel ?? "Area not provided"}</Text>
      <Text>Rent: {formatNairaMinorUnits(listing.rentMinorUnits)} {listing.rentPeriod === "monthly" ? "a month" : "a year"}</Text>
      <Text>{listing.rentalCosts?.complete ? `Total package: ${formatNairaMinorUnits(listing.rentalCosts.totalPackageMinorUnits)}` : "Total package not confirmed"}</Text>
      <Text variant="caption" tone="muted">{failed ? "Price and availability not confirmed" : loading ? "Checking price and availability…" : `Available: ${listing.availabilityDate}`}</Text>
      <Button title={openId === listing.id ? "Hide costs" : "View costs"} variant="secondary" size="sm" onPress={() => setOpenId(value => value === listing.id ? undefined : listing.id)} />
      {openId === listing.id ? <View className="gap-2">{listing.rentalCosts?.charges.map((charge, index) => <Text key={`${charge.feeTypeId}:${index}`} variant="caption">{charge.label}: {charge.amountMinorUnits === undefined ? "Not confirmed" : formatNairaMinorUnits(charge.amountMinorUnits)}, {charge.inclusion === "included" ? "included in Total package" : charge.inclusion === "separate" ? "paid separately" : "inclusion not confirmed"}</Text>)}<Text variant="caption" tone="muted">Supplier-reported terms. Confirm all charges before paying. Addresses and contacts stay private.</Text></View> : null}
    </View>)}
    <Button title="Save a request and enable matching alerts" variant="secondary" style={{ height: "auto", minHeight: 56, paddingVertical: 12 }} onPress={() => router.push(isSignedIn ? { pathname: "/homes/search-agent/create", params: { description: query.text,
      ...(results?.budgetApplied ? { budgetConfirmation: query.budgetConfirmation, budgetAnswer: query.budgetAnswer,
        ...(query.budgetMeaning ? { budgetMeaning: query.budgetMeaning } : {}) } : {}) } } : "/sign-in")} />
    {isSignedIn ? <View className="gap-3"><Button title="My searches" variant="secondary" size="sm" onPress={() => router.push("/homes/search-agent/searches")} /><Button title="My matches" variant="secondary" size="sm" onPress={() => router.push("/homes/search-agent/matches")} /></View> : null}
  </ScrollView></View>;
}
