import { useState } from "react";
import { View } from "react-native";

import { Alert, Button, Chip, Text, TextField } from "@/components/ui";
import { Card, Field } from "@/features/homes/search-flow/ui";
import { parseRentToMinorUnits } from "@/features/homes/listings/format";
import { formatNaira, serviceLabel } from "@/features/homes/inspection-trust/state";
import { inspectionWATDate, inspectionWATDisplay, inspectionWATTimestamp } from "@/features/homes/inspection-trust/time";
import type { InspectionService } from "@/features/homes/inspection-trust/types";

import { staffApi } from "./api";
import type { StaffActionType, StaffInspectionAgent, StaffOverview } from "./types";

type Action = { type: StaffActionType; subjectId: string; label: string; options?: Record<string, string> };
const emptyProfile = {
  displayName: "", city: "", serviceArea: "", languages: "", fee: "", cancellationFee: "", cancellationHours: "",
  scopeSummary: "", approvalReference: "", approvedAt: "", approvalExpiresAt: "", status: "active", feeCadence: "per_inspection",
};

export function InspectionOperations({ data, busy, onAction }: { data: StaffOverview; busy: boolean; onAction: (action: Action) => void }) {
  const [form, setForm] = useState<"approval" | "availability" | null>(null);
  const [phone, setPhone] = useState("");
  const [person, setPerson] = useState<{ participantId: string; phoneMasked: string } | null>(null);
  const [profile, setProfile] = useState<Record<string, string>>(emptyProfile);
  const [profileVersion, setProfileVersion] = useState(0);
  const [services, setServices] = useState<InspectionService[]>([]);
  const [looking, setLooking] = useState(false);
  const [error, setError] = useState<string>();
  const [agent, setAgent] = useState<StaffInspectionAgent | null>(null);
  const [day, setDay] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const disabled = busy || looking;
  const fail = (cause: unknown) => setError(cause instanceof Error ? cause.message : "The inspector details could not be read. Try again.");
  const field = (key: string, value: string) => setProfile(current => ({ ...current, [key]: value }));

  const loadProfile = (existing?: StaffInspectionAgent) => {
    setProfileVersion(existing?.version ?? 0);
    setServices(existing?.services ?? []);
    setProfile(existing ? {
      displayName: existing.displayName, city: existing.city, serviceArea: existing.serviceArea, languages: existing.languages.join(", "),
      fee: String(existing.inspectionFeeMinorUnits / 100), cancellationFee: String(existing.cancellationFeeMinorUnits / 100),
      cancellationHours: String(existing.cancellationWindowHours), scopeSummary: existing.scopeSummary,
      approvalReference: existing.approvalReference, approvedAt: inspectionWATDate(existing.approvedAt),
      approvalExpiresAt: inspectionWATDate(existing.approvalExpiresAt), status: existing.status === "active" ? "active" : "paused", feeCadence: existing.feeCadence,
    } : emptyProfile);
  };
  const find = async () => {
    setLooking(true); setError(undefined);
    try {
      const found = await staffApi.participant(phone);
      setPerson(found);
      loadProfile(data.inspectionAgents.find(item => item.participantId === found.participantId));
    } catch (cause) { fail(cause); } finally { setLooking(false); }
  };
  const reviewApproval = () => {
    if (!person) return;
    setError(undefined);
    try {
      const details = {
        ...profile, services, languages: profile.languages.split(",").map(value => value.trim()).filter(Boolean),
        inspectionFeeMinorUnits: inspectionAmount(profile.fee), cancellationFeeMinorUnits: inspectionAmount(profile.cancellationFee),
        cancellationWindowHours: /^\d+$/.test(profile.cancellationHours) ? Number(profile.cancellationHours) : NaN,
        approvedAt: inspectionWATTimestamp(profile.approvedAt), approvalExpiresAt: inspectionWATTimestamp(profile.approvalExpiresAt, "23:59"),
      };
      onAction({ type: "register_inspection_agent", subjectId: person.participantId, label: `Review ${profile.displayName || "inspector"}'s approval`, options: { profile: JSON.stringify(details), expectedVersion: String(profileVersion) } });
    } catch (cause) { fail(cause); }
  };
  const reviewTime = () => {
    if (!agent) return;
    setError(undefined);
    try {
      const slots = [{ startsAt: inspectionWATTimestamp(day, start), endsAt: inspectionWATTimestamp(day, end) }];
      onAction({ type: "publish_inspection_slots", subjectId: agent.id, label: `Review ${agent.displayName}'s visit time`, options: { slots: JSON.stringify(slots), expectedVersion: String(agent.version) } });
    } catch (cause) { fail(cause); }
  };

  return <View className="gap-5">
    <View className="gap-2"><Text variant="title">Inspection operations</Text><Text tone="muted">Record approved inspectors, publish visit times and offer an inspector to a waiting renter. An offer does not book a visit or collect money.</Text></View>
    {error && <Alert tone="danger" message={error} onDismiss={() => setError(undefined)} />}
    {!form && <Button title="Record inspector approval" disabled={disabled} onPress={() => { setForm("approval"); setPerson(null); setPhone(""); loadProfile(); setError(undefined); }} />}
    {form === "approval" && <Card className="gap-4">
      <Text variant="title">Inspector approval</Text>
      <Text tone="muted">Use an existing signed-in Neo account and the approved staff record. Do not enter identity document numbers.</Text>
      <TextField label="Inspector WhatsApp number" value={phone} editable={!disabled} keyboardType="phone-pad" onChangeText={value => { setPhone(value); setPerson(null); }} />
      <Button title="Find inspector account" loading={looking} disabled={disabled || !phone.trim()} variant="secondary" onPress={() => void find()} />
      {person && <>
        <Text>Account: {person.phoneMasked}</Text>
        <Field label="Inspector name" value={profile.displayName} disabled={disabled} onChangeText={value => field("displayName", value)} maxLength={120} />
        <Field label="City" value={profile.city} disabled={disabled} onChangeText={value => field("city", value)} maxLength={120} />
        <Field label="Covered areas, separated by commas" value={profile.serviceArea} disabled={disabled} onChangeText={value => field("serviceArea", value)} maxLength={400} />
        <Text variant="label">Approved services</Text>
        <View className="flex-row flex-wrap gap-2">{data.inspectionServices.map(service => <Chip key={service} label={serviceLabel(service)} selected={services.includes(service)} disabled={disabled} onPress={() => setServices(current => current.includes(service) ? current.filter(value => value !== service) : [...current, service])} />)}</View>
        <Field label="Languages, separated by commas" value={profile.languages} disabled={disabled} onChangeText={value => field("languages", value)} />
        <Field label="Inspection scope" multiline value={profile.scopeSummary} disabled={disabled} onChangeText={value => field("scopeSummary", value)} maxLength={1000} />
        <Field label="Inspection fee (₦), enter 0 if free" value={profile.fee} disabled={disabled} onChangeText={value => field("fee", value)} />
        <View className="flex-row flex-wrap gap-2">{([['per_inspection', 'Per inspection'], ['per_visit', 'Per visit']] as const).map(([value, label]) => <Chip key={value} label={label} selected={profile.feeCadence === value} disabled={disabled} onPress={() => field("feeCadence", value)} />)}</View>
        <Field label="Free cancellation until (hours before visit)" value={profile.cancellationHours} keyboardType="number-pad" disabled={disabled} onChangeText={value => field("cancellationHours", value)} />
        <Field label="Late cancellation fee (₦), enter 0 if free" value={profile.cancellationFee} disabled={disabled} onChangeText={value => field("cancellationFee", value)} />
        <Field label="Staff approval reference" value={profile.approvalReference} disabled={disabled} onChangeText={value => field("approvalReference", value)} maxLength={120} />
        <Field label="Approval starts (DD/MM/YYYY, WAT)" value={profile.approvedAt} disabled={disabled} onChangeText={value => field("approvedAt", value)} />
        <Field label="Approval ends (DD/MM/YYYY, WAT)" value={profile.approvalExpiresAt} disabled={disabled} onChangeText={value => field("approvalExpiresAt", value)} />
        <View className="flex-row gap-2">{([['active', 'Active'], ['paused', 'Paused']] as const).map(([value, label]) => <Chip key={value} label={label} selected={profile.status === value} disabled={disabled} onPress={() => field("status", value)} />)}</View>
        <Button title="Review approval" disabled={disabled || services.length === 0} onPress={reviewApproval} />
      </>}
      <Button title="Back to inspections" variant="secondary" disabled={disabled} onPress={() => setForm(null)} />
    </Card>}
    {form === "availability" && agent && <Card className="gap-4">
      <Text variant="title">Visit time for {agent.displayName}</Text><Text tone="muted">All times are Nigerian time (WAT). Publishing a time does not book it.</Text>
      <Field label="Visit date (DD/MM/YYYY)" value={day} onChangeText={setDay} disabled={disabled} />
      <Field label="Start time (HH:MM, WAT)" value={start} onChangeText={setStart} disabled={disabled} />
      <Field label="End time (HH:MM, WAT)" value={end} onChangeText={setEnd} disabled={disabled} />
      <Button title="Review visit time" disabled={disabled} onPress={reviewTime} />
      <Button title="Back to inspections" variant="secondary" disabled={disabled} onPress={() => setForm(null)} />
    </Card>}
    <Text variant="title">Recorded inspectors</Text>
    {data.inspectionAgents.length === 0 && <Text tone="muted">No inspector approvals are recorded yet.</Text>}
    {data.inspectionAgents.map(item => <Card key={item.id} className="gap-3">
      <Text variant="title">{item.displayName}</Text><Text>{item.city} · {item.serviceArea}</Text><Text>{item.status} · Approval ends {inspectionWATDisplay(item.approvalExpiresAt)}</Text>
      <Text>{formatNaira(item.inspectionFeeMinorUnits)} {item.feeCadence.replaceAll("_", " ")}</Text><Text>{item.scopeSummary}</Text>
      <Text variant="label">Open visit times</Text>
      {item.slots.length === 0 ? <Text tone="muted">No future visit times published.</Text> : item.slots.map(slot => <Text key={slot.id}>{inspectionWATDisplay(slot.startsAt)} to {inspectionWATDisplay(slot.endsAt)}</Text>)}
      <Button title="Edit approval" variant="secondary" disabled={disabled} onPress={() => { setForm("approval"); setPhone(""); setPerson({ participantId: item.participantId, phoneMasked: `Account for ${item.displayName}` }); loadProfile(item); setError(undefined); }} />
      <Button title="Add visit time" disabled={disabled || item.status !== "active"} onPress={() => { setAgent(item); setForm("availability"); setDay(""); setStart(""); setEnd(""); setError(undefined); }} />
    </Card>)}
    <Text variant="title">Inspection requests</Text>
    {data.inspectionRequests.length === 0 && <Text tone="muted">No inspection requests received.</Text>}
    {data.inspectionRequests.map(request => <Card key={request.id} className="gap-3">
      <Text variant="title">{request.listingLabel}</Text><Text>{request.status.replaceAll("_", " ")} · {inspectionWATDisplay(request.createdAt)}</Text><Text>{request.scope}</Text>
      {request.agentId && <Text>Inspector: {data.inspectionAgents.find(item => item.id === request.agentId)?.displayName ?? "Assigned inspector"}</Text>}
      {request.status === "pending_assignment" && <>
        <Text tone="muted">Choose an inspector to offer. The renter will review the quote and choose a visit time.</Text>
        {request.eligibleAgentIds.length === 0 && <Text tone="muted">No currently approved inspector covers this apartment and service. Review inspector approvals before making an offer.</Text>}
        {data.inspectionAgents.filter(item => request.eligibleAgentIds.includes(item.id)).map(item => <Button key={item.id} title={`Offer ${item.displayName}`} variant="secondary" disabled={disabled} onPress={() => onAction({ type: "assign_inspection_agent", subjectId: request.id, label: `Offer ${item.displayName}`, options: { agentId: item.id } })} />)}
      </>}
    </Card>)}
  </View>;
}

function inspectionAmount(value: string): number {
  if (/^0(?:\.0{1,2})?$/.test(value.trim())) return 0;
  const amount = parseRentToMinorUnits(value);
  if (amount === undefined) throw new Error("Enter a fee in Naira, or 0 for a free service. Use at most two decimal places.");
  return amount;
}
