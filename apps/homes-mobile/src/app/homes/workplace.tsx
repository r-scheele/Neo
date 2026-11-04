import { useFocusEffect, useRouter } from "expo-router";
import * as Location from "expo-location";
import { useCallback, useRef, useState } from "react";
import { RefreshControl, ScrollView, View } from "react-native";

import { Alert, Button, EmptyState, IconButton, Skeleton, Text, TextField } from "@/components/ui";
import { HomesAreaPicker, HomesMapView, useHomesAreaCatalog } from "@/features/homes/maps-details";
import { deleteHomesWorkplace, findHomesWorkplaces, loadHomesWorkplace, newHomesRequestKey, saveHomesWorkplace } from "@/features/homes/distance-reward/client";
import type { HomesWorkplace } from "@/features/homes/distance-reward/contracts";
import { useLocalAuth } from "@/lib/auth/local-session";

export default function HomesWorkplaceScreen() {
  const { session } = useLocalAuth();
  return <HomesWorkplaceContent key={session?.sessionId ?? "guest"} />;
}
function HomesWorkplaceContent() {
  const router = useRouter();
  const catalog = useHomesAreaCatalog();
  const [saved, setSaved] = useState<HomesWorkplace | null>(null);
  const [draft, setDraft] = useState<HomesWorkplace | null>(null);
  const [query, setQuery] = useState("");
  const [places, setPlaces] = useState<Awaited<ReturnType<typeof findHomesWorkplaces>>["places"]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const request = useRef<{ fingerprint: string; key: string } | null>(null);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++generation.current;
    setLoading(true);
    try {
      const result = await loadHomesWorkplace();
      if (current !== generation.current) return;
      setSaved(result.workplace);
      setDraft((previous) => previous ?? result.workplace);
      setFailure(null);
    } catch (error) { if (current === generation.current) setFailure((error as Error).message); }
    finally { if (current === generation.current) setLoading(false); }
  }, []);
  useFocusEffect(useCallback(() => { void refresh(); return () => { generation.current++; }; }, [refresh]));
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setFailure(null); setNotice(null);
    try { await action(); } catch (error) { setFailure((error as Error).message); }
    finally { setBusy(false); }
  };
  const save = () => run(async () => {
    if (!saved || !draft?.label?.trim()) throw new Error("Give your workplace or destination a label first.");
    if (draft.version !== saved.version) throw new Error("Your workplace changed in another session. Load the latest workplace before saving.");
    const body = { label: draft.label.trim(), source: draft.source ?? "manual", ...(draft.point ? { point: draft.point } : {}), expectedVersion: draft.version };
    const fingerprint = JSON.stringify(body);
    if (request.current?.fingerprint !== fingerprint) request.current = { fingerprint, key: newHomesRequestKey() };
    const result = await saveHomesWorkplace({ ...body, sourceEventId: request.current.key });
    setSaved(result.workplace); setDraft(result.workplace); request.current = null;
    setNotice(result.workplace.point ? "Your private workplace is saved." : "Your label is saved. Choose a place or map pin to compare distance.");
  });
  const selectDeviceLocation = () => run(async () => {
    const permission = await Location.requestForegroundPermissionsAsync();
    if (permission.status !== "granted") { setNotice("Location permission was not granted. Search for a place or enter it manually below."); return; }
    const location = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
    setDraft((previous) => ({ label: previous?.label ?? "", version: previous?.version ?? 0, source: "device", point: { latitude: location.coords.latitude, longitude: location.coords.longitude } }));
    setNotice("Device location selected. Give it a label and save when you are ready.");
  });

  return <ScrollView className="flex-1 bg-surface" contentContainerClassName="gap-4 px-5 pt-14 pb-10" refreshControl={<RefreshControl refreshing={loading && !!saved} onRefresh={() => void refresh()} />}>
    <View className="flex-row items-center justify-between"><Text variant="title" accessibilityRole="header">Your workplace</Text><IconButton icon="close" accessibilityLabel="Close workplace" onPress={() => router.back()} /></View>
    <Text tone="muted">Save a private workplace or important destination. Neo will not show it to listers, inspectors, other seekers or public analytics.</Text>
    {failure && <Alert message={failure} tone="danger" />}
    {notice && <Alert message={notice} />}
    {!saved ? loading ? <Skeleton className="h-48 rounded-3xl" /> : <Button title="Try again" onPress={() => void refresh()} /> : <>
      {draft && draft.version !== saved.version && <View className="gap-2"><Alert tone="danger" message="Your workplace changed in another session. Your draft has been kept. Load the latest workplace before saving." /><Button title="Load latest workplace" variant="secondary" onPress={() => { setDraft(saved); request.current = null; }} /></View>}
      <TextField label="Your workplace label" value={draft?.label ?? ""} onChangeText={(label) => setDraft((previous) => ({ ...(previous ?? saved), label }))} />
      <TextField label="Place, area or landmark" value={query} onChangeText={(value) => { setQuery(value); setPlaces([]); }} />
      <Button title="Search places" variant="secondary" loading={busy} disabled={query.trim().length < 2 || busy} onPress={() => void run(async () => {
        const result = await findHomesWorkplaces(query.trim()); setPlaces(result.places);
        if (!result.places.length) setNotice("No place was found. Enter your label and choose a map pin manually.");
      })} />
      {places.map((place) => <View key={place.id} className="gap-1"><Button title={place.label} variant="secondary" onPress={() => { setDraft({ label: place.label, point: place.point, source: "place_search", version: draft?.version ?? saved.version }); setPlaces([]); }} /><Text variant="footnote" tone="muted">{place.attribution}</Text></View>)}
      <Button title="Use my device location" variant="secondary" loading={busy} disabled={busy} onPress={() => void selectDeviceLocation()} />
      {!!catalog.data?.areas.length && <HomesAreaPicker areas={catalog.data.areas} onSelect={(area) => setDraft({ label: draft?.label || area.label, point: area.approximateCenter, source: "manual", version: draft?.version ?? saved.version })} />}
      {draft?.point || catalog.data?.areas[0] ? <HomesMapView center={draft?.point ?? catalog.data!.areas[0].approximateCenter} marker={draft?.point} onPress={(point) => setDraft((previous) => ({ ...(previous ?? saved), point, source: "manual" }))} className="h-64" accessibilityLabel="Private workplace location. Tap to select or change the pin." />
        : <EmptyState icon="map" title="No location selected" message="Search for a place without location permission. You can also save a label now and add its location later." />}
      <Button title="Save workplace" loading={busy} disabled={busy || !draft?.label?.trim() || draft.version !== saved.version} onPress={() => void save()} />
      <Button title="Compare apartments" variant="secondary" disabled={!saved.label} onPress={() => router.push("/homes/workplace-comparison" as never)} />
      {saved.label && !confirmDelete && <Button title="Delete workplace" variant="secondary" disabled={busy} onPress={() => setConfirmDelete(true)} />}
      {confirmDelete && <View className="gap-2"><Text>Delete this workplace label and location?</Text><Button title="Confirm delete workplace" loading={busy} disabled={busy} onPress={() => void run(async () => {
        const fingerprint = `delete:${saved.version}`;
        if (request.current?.fingerprint !== fingerprint) request.current = { fingerprint, key: newHomesRequestKey() };
        const result = await deleteHomesWorkplace(saved.version, request.current.key); setSaved(result.workplace); setDraft(result.workplace); request.current = null; setConfirmDelete(false); setNotice("Your workplace label and location were deleted.");
      })} /><Button title="Keep workplace" variant="secondary" onPress={() => setConfirmDelete(false)} /></View>}
    </>}
  </ScrollView>;
}
