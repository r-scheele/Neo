import { useFocusEffect, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useCallback, useRef, useState } from "react";
import { Keyboard, RefreshControl, ScrollView, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Alert, Button, IconButton, Skeleton, Text, TextField } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";
import { apiJson } from "@/lib/local-api";
import { formatNairaMinorUnits } from "@/lib/homes/format";
import type { BrowseBudgetReplies } from "@/features/homes/search-agent/api";

type Listing = { id: string; apartmentType?: string; areaLabel?: string; rentMinorUnits?: number; rentPeriod?: "monthly" | "annual"; availabilityDate?: string;
  rentalCosts?: { complete: boolean; totalPackageMinorUnits?: number; charges: { feeTypeId: string; label: string; amountMinorUnits?: number; inclusion: string }[] } };
type Results = { listings: Listing[]; clarification?: string; budgetStep?: "confirm" | "meaning" | "replace"; budgetApplied?: boolean };

type BrowseQuery = { text: string; sort: string } & BrowseBudgetReplies;

export default function BrowseScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { fontScale } = useWindowDimensions();
  const { isSignedIn } = useLocalAuth();
  const [text, setText] = useState("");
  const [query, setQuery] = useState<BrowseQuery>({ text: "", sort: "newest" });
  const [answer, setAnswer] = useState("");
  const [response, setResponse] = useState<{ query: BrowseQuery; data: Results }>();
  const results = response?.query === query ? response.data : undefined;
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [openId, setOpenId] = useState<string>();
  const pending = useRef<AbortController | undefined>(undefined);
  const load = useCallback(() => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError(undefined);
    setOpenId(undefined);
    const params = new URLSearchParams({ text: query.text, sort: query.sort });
    if (query.budgetConfirmation) params.set("budgetConfirmation", query.budgetConfirmation);
    if (query.budgetAnswer) params.set("budgetAnswer", query.budgetAnswer);
    if (query.budgetMeaning) params.set("budgetMeaning", query.budgetMeaning);
    apiJson<Results>(`/api/homes/listings/browse?${params}`, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setResponse({ query, data }); })
      .catch(() => { if (!controller.signal.aborted) setError("Could not load available apartments. Please try again."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => pending.current?.abort();
  }, [query]);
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
    keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" refreshControl={<RefreshControl refreshing={loading && !!results} onRefresh={load} />}>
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
    {error ? <Alert tone="danger" message={error} /> : null}
    {results?.clarification ? <Alert message={results.clarification} /> : null}
    {results?.budgetStep ? <View className="gap-2">
      <TextField accessibilityLabel="Budget reply" value={answer} onChangeText={setAnswer} maxLength={600} returnKeyType="go" onSubmitEditing={submitBudget} />
      <Button title="Apply budget reply" variant="secondary" onPress={submitBudget} />
    </View> : null}
    {loading && !results ? <Skeleton className="h-40 rounded-lg" /> : !error && !results?.clarification && results?.listings.length === 0 ? <Text>No suitable available apartments found. Try another area or budget.</Text> : null}
    {!error && !loading && results?.listings.map(listing => <View key={listing.id} className="gap-2 rounded-lg border border-border p-4">
      <Text variant="title">{listing.apartmentType ?? "Apartment"}</Text>
      <Text>{listing.areaLabel ?? "Area not provided"}</Text>
      <Text>Rent: {formatNairaMinorUnits(listing.rentMinorUnits)} {listing.rentPeriod === "monthly" ? "a month" : "a year"}</Text>
      <Text>{listing.rentalCosts?.complete ? `Total package: ${formatNairaMinorUnits(listing.rentalCosts.totalPackageMinorUnits)}` : "Total package not confirmed"}</Text>
      <Text variant="caption" tone="muted">Available: {listing.availabilityDate}</Text>
      <Button title={openId === listing.id ? "Hide costs" : "View costs"} variant="secondary" size="sm" onPress={() => setOpenId(value => value === listing.id ? undefined : listing.id)} />
      {openId === listing.id ? <View className="gap-2">{listing.rentalCosts?.charges.map((charge, index) => <Text key={`${charge.feeTypeId}:${index}`} variant="caption">{charge.label}: {charge.amountMinorUnits === undefined ? "Not confirmed" : formatNairaMinorUnits(charge.amountMinorUnits)}, {charge.inclusion === "included" ? "included in Total package" : charge.inclusion === "separate" ? "paid separately" : "inclusion not confirmed"}</Text>)}<Text variant="caption" tone="muted">Supplier-reported terms. Confirm all charges before paying. Addresses and contacts stay private.</Text></View> : null}
    </View>)}
    <Button title="Save a request and enable matching alerts" variant="secondary" style={{ height: "auto", minHeight: 56, paddingVertical: 12 }} onPress={() => router.push(isSignedIn ? { pathname: "/homes/search-agent/create", params: { description: query.text,
      ...(results?.budgetApplied ? { budgetConfirmation: query.budgetConfirmation, budgetAnswer: query.budgetAnswer,
        ...(query.budgetMeaning ? { budgetMeaning: query.budgetMeaning } : {}) } : {}) } } : "/sign-in")} />
    {isSignedIn ? <View className="gap-3"><Button title="My searches" variant="secondary" size="sm" onPress={() => router.push("/homes/search-agent/searches")} /><Button title="My matches" variant="secondary" size="sm" onPress={() => router.push("/homes/search-agent/matches")} /></View> : null}
  </ScrollView></View>;
}
