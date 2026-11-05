import * as ImagePicker from "expo-image-picker";
import { useState } from "react";
import { Image, View } from "react-native";

import { Alert, Button, Text, TextField } from "@/components/ui";
import { sourceEventId } from "../client";
import { inspectionErrorMessage } from "../hooks";
import { useInspectionTrust } from "../provider";
import type { InspectionBooking } from "../types";

/** Assigned inspectors submit observations, never a verification decision. */
export function InspectorReportForm({ booking, refresh }: { booking: InspectionBooking; refresh: () => Promise<void> }) {
  const client = useInspectionTrust();
  const [photo, setPhoto] = useState<{ base64: string; uri: string; sourceEventId: string }>();
  const [notes, setNotes] = useState("");
  const [summary, setSummary] = useState("");
  const [findings, setFindings] = useState("");
  const [condition, setCondition] = useState("");
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  async function choosePhoto(camera: boolean) {
    setBusy(true); setError(undefined);
    try {
      if (camera && !(await ImagePicker.requestCameraPermissionsAsync()).granted) {
        setError("Camera permission was denied. You can choose an existing inspection photo instead.");
        return;
      }
      const options: ImagePicker.ImagePickerOptions = { mediaTypes: ["images"], base64: true, quality: 0.7, allowsEditing: true, exif: false };
      const result = camera ? await ImagePicker.launchCameraAsync(options) : await ImagePicker.launchImageLibraryAsync(options);
      if (result.canceled) return;
      const asset = result.assets[0];
      if (!asset?.base64 || asset.base64.length > 6_666_668) {
        setError("Choose an inspection photo up to 5 MB."); return;
      }
      // ImagePicker base64 images are JPEG encoded, regardless of the source asset name.
      setPhoto({ base64: asset.base64, sourceEventId: sourceEventId("inspection-photo"), uri: `data:image/jpeg;base64,${asset.base64}` });
    } catch { setError("The camera or photo library could not open. Try choosing an existing photo."); }
    finally { setBusy(false); }
  }

  async function upload() {
    if (!photo) return;
    setBusy(true); setError(undefined); setNotice(undefined);
    try {
      await client.uploadPhoto({ requestId: booking.requestId, bookingId: booking.id, base64: photo.base64, contentType: "image/jpeg", sourceEventId: photo.sourceEventId, ...(notes.trim() ? { notes: notes.trim() } : {}) });
      setPhoto(undefined); setNotes(""); setNotice("Photo saved privately with this inspection. Upload time does not prove when it was taken.");
      await refresh();
    } catch (caught) { setError(inspectionErrorMessage(caught as Error)); }
    finally { setBusy(false); }
  }

  async function submit() {
    setBusy(true); setError(undefined);
    try {
      await client.submitReport({ requestId: booking.requestId, bookingId: booking.id, summary: summary.trim(), findings: findings.trim(), checklist: { "Condition observed": condition.trim() } });
      setNotice("Report submitted for Homes staff review. This does not verify the listing.");
      await refresh();
    } catch (caught) { setError(inspectionErrorMessage(caught as Error)); }
    finally { setBusy(false); }
  }

  return <View className="gap-3 rounded-xl bg-surface p-4 shadow-card">
    <Text variant="subtitle">Inspector observations</Text>
    <Text variant="caption" tone="muted">Share only this apartment’s condition. Avoid faces, documents and personal belongings. Photos stay private to the requester and authorized inspection staff.</Text>
    {error ? <Alert tone="danger" message={error} /> : null}
    {notice ? <Alert tone="success" message={notice} /> : null}
    <Button title="Take inspection photo" variant="secondary" disabled={busy || reviewing} onPress={() => choosePhoto(true)} />
    <Button title="Choose inspection photo" variant="secondary" disabled={busy || reviewing} onPress={() => choosePhoto(false)} />
    {photo ? <View className="gap-3">
      <Image accessibilityLabel="Inspection photo ready to upload" source={{ uri: photo.uri }} resizeMode="contain" className="h-56 w-full rounded-lg" />
      <TextField label="Photo observation (optional)" value={notes} onChangeText={(value) => { setNotes(value); setPhoto((current) => current ? { ...current, sourceEventId: sourceEventId("inspection-photo") } : current); }} maxLength={2000} editable={!busy} />
      <Button title="Save private photo" loading={busy} onPress={upload} />
      <Button title="Discard selected photo" variant="secondary" disabled={busy} onPress={() => setPhoto(undefined)} />
    </View> : null}
    <TextField label="Report summary" value={summary} onChangeText={(value) => { setSummary(value); setReviewing(false); }} maxLength={1000} editable={!busy} />
    <TextField label="Detailed findings" value={findings} onChangeText={(value) => { setFindings(value); setReviewing(false); }} maxLength={4000} editable={!busy} multiline />
    <TextField label="Condition observed" value={condition} onChangeText={(value) => { setCondition(value); setReviewing(false); }} maxLength={2000} editable={!busy} multiline />
    {reviewing ? <View className="gap-3">
      <Text variant="caption">Submitting closes inspection evidence collection and sends these observations for staff review. Confirm that your photos and findings are complete.</Text>
      <Button title="Confirm and submit report" loading={busy} onPress={submit} />
      <Button title="Keep editing" variant="secondary" disabled={busy} onPress={() => setReviewing(false)} />
    </View> : <Button title="Review report" disabled={busy || !!photo || !summary.trim() || !findings.trim() || !condition.trim()} onPress={() => setReviewing(true)} />}
  </View>;
}
