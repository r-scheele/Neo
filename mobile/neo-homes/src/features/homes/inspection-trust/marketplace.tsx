import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { RefreshControl, ScrollView, View } from "react-native";
import { Text, Toggle } from "@/components/ui";
import { apiFetch } from "@/lib/local-api";
import { useHomesResource } from "@/features/homes/privacy-notifications/use-resource";
import { homesPushAdapter } from "@/features/homes/privacy-notifications/push";
import { Field, FlowAlert, FlowButton, PageHeading, SelectChip } from "@/features/homes/trust-flow";
import { formatNaira } from "./state";
import { inspectionWATDate, inspectionWATDisplay, inspectionWATTimestamp } from "./time";

const base = "/api/homes/inspection-trust";
type Preferences = { available: boolean; alerts: boolean; areas: string[]; version: number };
type Profile = { approved: boolean; isStaff: boolean; agent: { id: string; status: string; approvalExpiresAt: string } | null;
  application: { status: string } | null; preferences: Preferences; areas: string[] };
type Opportunity = { id: string; apartmentType: string; area: string; preferredStart: string | null; preferredEnd: string | null; budgetMinorUnits: number | null; checks: string[]; version: number };
type Offer = { id: string; request_id: string; agent_id: string; version: number; status: string; display_name: string; approved: boolean;
  experience: string | null; rating: { average: number | null; count: number }; fee_minor_units: number; expense_minor_units: number;
  expense_description: string; includes: string; starts_at: string; ends_at: string; report_due_at: string; refund_terms: string;
  cancellation_window_hours: number; cancellation_fee_minor_units: number; expires_at: string };
type Charge = { label: string; amountMinorUnits: number | null; inclusion: string; paymentTiming?: string; reason?: string };
type Context = { listingId: string; listingVersion: number; apartmentType: string; area: string; isOwner: boolean;
  checks: string[]; arrangements: { available: boolean; current: boolean; version: number; accessNote?: string; viewingChargeIndex?: number | null } | null; disclosedCharges: Charge[]; viewingChargeIndices: number[]; viewingFee: Charge | null };
type Bank = { activeDestination: { id: string; bank_name: string; account_last4: string } | null; destination: { id: string; bank_name: string; account_name: string; account_last4: string; status: string; version: number } | null;
  banks: { code: string; name: string }[]; sandboxEnabled: boolean; message: string };
type Payment = { inspectorServiceMinorUnits: number; dueNowMinorUnits: number; viewingFee: Charge | null; sandboxEnabled: boolean; payoutStatus: string; recipientStatus: string; terms: string;
  actions: { startPayment: boolean; confirmPayment: boolean; refundPayment: boolean }; blockedReason: string | null; attempts: { id: string; status: string; amountMinorUnits: number }[] };

async function read<T>(path: string, body?: object): Promise<T> {
  const response = await apiFetch(`${base}${path}`, { method: body ? "POST" : "GET", ...(body ? { body: JSON.stringify(body) } : {}) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.message ?? "Homes could not complete this action. Try again.");
  return value as T;
}
function useCommand() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const retry = useRef<{ payload: string; key: string } | null>(null);
  async function run<T>(path: string, body: object): Promise<T | undefined> {
    if (busy) return;
    const payload = JSON.stringify({ path, body });
    if (retry.current?.payload !== payload) retry.current = { payload, key: `inspection:${Date.now()}:${Math.random().toString(36).slice(2)}` };
    setBusy(true); setError(null);
    try { const result = await read<T>(path, { ...body, sourceEventId: retry.current.key }); retry.current = null; return result; }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Homes could not complete this action."); }
    finally { setBusy(false); }
  }
  return { busy, error, run };
}
function Page({ title, children, error, refresh }: { title: string; children: ReactNode; error?: string | null; refresh?: () => Promise<void> }) {
  const router = useRouter();
  return <View className="flex-1 bg-surface"><ScrollView contentContainerClassName="pb-12" keyboardShouldPersistTaps="handled"
    refreshControl={refresh ? <RefreshControl refreshing={false} onRefresh={() => void refresh()} /> : undefined}>
    <PageHeading title={title} onBack={() => router.canGoBack() ? router.back() : router.replace("/homes/inspection-trust" as never)} />
    <View className="gap-4 px-5 pt-5">{error ? <><FlowAlert tone="danger" message={error} />{refresh ? <FlowButton title="Try again" variant="secondary" onPress={() => void refresh()} /> : null}</> : null}{children}</View>
  </ScrollView></View>;
}
function Card({ children }: { children: ReactNode }) { return <View className="gap-3 rounded-lg border border-border bg-surface p-4">{children}</View>; }
function Loading({ loading }: { loading: boolean }) { return loading ? <Text>Loading inspection records…</Text> : null; }
function DateFields({ day, setDay, start, setStart, end, setEnd }: { day: string; setDay: (s: string) => void; start: string; setStart: (s: string) => void; end: string; setEnd: (s: string) => void }) {
  return <><Field label="Date (DD/MM/YYYY)" value={day} onChangeText={setDay} placeholder="12/11/2026" />
    <Field label="Start time (HH:MM, WAT)" value={start} onChangeText={setStart} placeholder="10:00" />
    <Field label="End time (HH:MM, WAT)" value={end} onChangeText={setEnd} placeholder="12:00" /></>;
}
function naira(value: string, optional = false) { if (optional && !value.trim()) return undefined; const trimmed = value.replaceAll(",", "").trim(); if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) throw new Error("Enter an amount in Naira, with up to two decimal places."); const result = Math.round(Number(trimmed) * 100); if (!Number.isSafeInteger(result)) throw new Error("That amount is too large."); return result; }

export function InspectionLinks() {
  const router = useRouter();
  const profile = useHomesResource("inspection-provider-links", () => read<Profile>("/provider"));
  return <View className="gap-2 px-5 pt-4">
    <FlowButton title="I can inspect for other people" variant="secondary" onPress={() => router.push("/homes/inspection-trust/provider" as never)} />
    <FlowButton title="Inspection arrangements for my listings" variant="secondary" onPress={() => router.push("/homes/inspection-trust/arrangements" as never)} />
    {profile.data?.isStaff ? <FlowButton title="Review inspection applications" variant="secondary" onPress={() => router.push("/homes/inspection-trust/applications" as never)} /> : null}
  </View>;
}

export function InspectionProviderScreen() {
  const router = useRouter();
  const resource = useHomesResource("inspection-provider", () => read<Profile>("/provider"));
  const command = useCommand();
  const [name, setName] = useState(""); const [experience, setExperience] = useState("");
  const [draftPreferences, setPreferences] = useState<Preferences | null>(null);
  const preferences = draftPreferences ?? resource.data?.preferences ?? null;
  const [permission, setPermission] = useState("Checking notification support…");
  useEffect(() => { void homesPushAdapter().getPermission().then(value => setPermission(value === "denied" ? "Device notifications are denied. Find requests here in the app. Your alert preference is saved separately." : homesPushAdapter().supported ? `Device notification permission: ${value}. Requests remain available in the app.` : "Device notifications are not supported in this build. Inspection alerts and nearby requests remain available in the app.")); }, []);
  const profile = resource.data;
  const apply = async () => { if (await command.run("/provider/apply", { displayName: name, experience })) await resource.refresh(); };
  return <Page title="Offer inspections" error={command.error ?? resource.error?.message ?? resource.refreshError?.message} refresh={resource.refresh}>
    <Loading loading={resource.loading} /><Text>You can rent, list an apartment and offer inspections with this account.</Text>
    {profile ? <><Card><Text variant="label">{profile.approved ? "Approved inspection provider" : profile.agent ? "Approval is not active. Contact Homes staff." : profile.application?.status === "rejected" ? "Application not approved" : profile.application ? "Awaiting approval" : "Apply to offer inspections"}</Text>
      {!profile.agent && !profile.application ? <><Field label="Your name" value={name} onChangeText={setName} /><Field label="Relevant experience" value={experience} onChangeText={setExperience} multiline /><FlowButton title="Submit application for staff review" loading={command.busy} onPress={() => void apply()} /></> : null}
      {profile.agent ? <Text>Approval expires {inspectionWATDisplay(profile.agent.approvalExpiresAt)}. Bank setup does not grant payment approval.</Text> : <Text>Staff must approve you before you can offer inspections. Choosing settings does not approve your application.</Text>}</Card>
      {(profile.agent || profile.application) && preferences ? <Card>
        <Text variant="label">Available for new inspections</Text><Toggle accessibilityLabel="Available for new inspections" value={preferences.available} onValueChange={available => setPreferences({ ...preferences, available })} />
        <Text>Pausing stops new requests and bookings. Existing offers, accepted jobs, reports and payments stay visible.</Text>
        <Text variant="label">Receive new inspection alerts</Text><Toggle accessibilityLabel="Receive new inspection alerts" value={preferences.alerts} onValueChange={alerts => setPreferences({ ...preferences, alerts })} />
        <Text>Alerts tell you about matching open requests. Turning alerts off leaves Nearby requests and accepted work available.</Text><Text>{permission}</Text>
        <Text variant="label">Areas I cover</Text><Text>Choose cities or neighbourhoods from current location records. These are named areas, not a radius. Location permission is not needed.</Text>
        <View className="flex-row flex-wrap gap-2">{[...new Set([...profile.areas, ...preferences.areas])].map(area => <SelectChip key={area} label={area} selected={preferences.areas.includes(area)} onPress={() => setPreferences({ ...preferences, areas: preferences.areas.includes(area) ? preferences.areas.filter(value => value !== area) : [...preferences.areas, area] })} />)}</View>
        {!profile.areas.length ? <Text>No city or neighbourhood records are available yet.</Text> : null}
        <FlowButton title="Save availability, alerts and areas" loading={command.busy} onPress={() => void command.run<Profile>("/provider/settings", preferences).then(result => { if (result) { resource.setData(result); setPreferences(null); } })} />
      </Card> : null}
      <FlowButton title="Nearby requests and my offers" onPress={() => router.push("/homes/inspection-trust/opportunities" as never)} />
      <FlowButton title="Accepted jobs, reports and payments" variant="secondary" onPress={() => router.push("/homes/inspection-trust/requests" as never)} />
      {profile.agent ? <FlowButton title="Bank and payment settings" variant="secondary" onPress={() => router.push("/homes/inspection-trust/bank" as never)} /> : null}
    </> : null}
  </Page>;
}

export function InspectionRequestComposer({ listingId }: { listingId?: string }) {
  const router = useRouter(); const command = useCommand();
  const resource = useHomesResource(`inspection-listing:${listingId}`, () => listingId ? read<Context>(`/listings/${encodeURIComponent(listingId)}/context`) : Promise.reject(new Error("Open the apartment you want inspected first.")));
  const [checks, setChecks] = useState<string[]>([]); const [instructions, setInstructions] = useState(""); const [access, setAccess] = useState(""); const [budget, setBudget] = useState("");
  const [day, setDay] = useState(""); const [start, setStart] = useState("09:00"); const [end, setEnd] = useState("18:00");
  const [review, setReview] = useState<object | null>(null); const [validation, setValidation] = useState<string | null>(null);
  const context = resource.data;
  const prepare = () => { try { const preferredStart = inspectionWATTimestamp(day, start); const preferredEnd = inspectionWATTimestamp(day, end); if (!checks.length) throw new Error("Choose at least one supported check."); if (preferredEnd <= preferredStart) throw new Error("The end must be after the start."); setReview({ listingId, scope: checks.join(", "), note: [access, instructions].filter(Boolean).join("\n"), preferredStart, preferredEnd, ...(budget.trim() ? { budgetMinorUnits: naira(budget) } : {}), expectedListingVersion: context?.listingVersion, confirmed: true }); setValidation(null); } catch (caught) { setValidation((caught as Error).message); } };
  return <Page title={review ? "Review inspection request" : "Request an inspection"} error={validation ?? command.error ?? resource.error?.message} refresh={resource.refresh}>
    <Loading loading={resource.loading} />{context ? <><Card><Text variant="label">{context.apartmentType}, {context.area}</Text><Text>Hire someone to inspect this apartment for you and deliver the agreed report.</Text>
      <Text>The inspector’s service fee is quoted separately. A property agent’s viewing fee only covers access to the apartment.</Text>
      {context.viewingFee ? <Text>Disclosed viewing fee: {context.viewingFee.amountMinorUnits == null ? "Amount unconfirmed" : formatNaira(context.viewingFee.amountMinorUnits)}. {context.viewingFee.reason}</Text> : <Text>No separate viewing fee is confirmed here. Ask the lister about access charges. Neo will not invent or collect one.</Text>}
    </Card>
    {review ? <Card><Text>Checks: {checks.join(", ")}</Text><Text>Preferred visit: {day}, {start} to {end} WAT</Text><Text>Access: {access || "To be arranged"}</Text><Text>Private instructions: {instructions || "None"}</Text><Text>Optional budget: {budget ? `₦${budget}` : "Not set"}</Text><Text>Only approximate area and service are shown before assignment. Access notes stay private. No money is due now.</Text>
      <FlowButton title="Publish request and receive offers" loading={command.busy} onPress={() => void command.run<{ request: { id: string } }>("/requests", review).then(result => { if (result) router.replace({ pathname: "/homes/inspection-trust/offers", params: { requestId: result.request.id } } as never); })} />
      <FlowButton title="Edit request" variant="secondary" onPress={() => setReview(null)} /></Card> : <>
      <Text variant="label">What should the inspector check?</Text><View className="flex-row flex-wrap gap-2">{context.checks.map(check => <SelectChip key={check} label={check} selected={checks.includes(check)} onPress={() => setChecks(checks.includes(check) ? checks.filter(value => value !== check) : [...checks, check])} />)}</View>
      <DateFields {...{ day, setDay, start, setStart, end, setEnd }} /><Field label="Access arrangements (private)" value={access} onChangeText={setAccess} multiline />
      <Field label="Optional private instructions" value={instructions} onChangeText={setInstructions} multiline /><Field label="Optional service budget (₦)" value={budget} onChangeText={setBudget} />
      <Text>Bank PINs, banking passwords and OTPs are never needed.</Text><FlowButton title="Review request" onPress={prepare} />
    </>}</> : null}
  </Page>;
}

export function InspectionOpportunitiesScreen() {
  const router = useRouter(); const command = useCommand();
  const resource = useHomesResource("inspection-opportunities", async () => ({ ...(await read<{ requests: Opportunity[] }>("/opportunities")), ...(await read<{ offers: Offer[] }>("/my-offers")) }));
  return <Page title="Requests and my offers" error={command.error ?? resource.error?.message ?? resource.refreshError?.message} refresh={resource.refresh}>
    <Loading loading={resource.loading} /><FlowButton title="Refresh requests and outcomes" variant="secondary" onPress={() => void resource.refresh()} />
    <Text variant="label">Nearby requests</Text><Text>Matching named areas only. Exact addresses, renter contacts and private access notes are not broadcast.</Text>
    {resource.data?.requests.length === 0 ? <Text>No matching open requests. Check approval, availability and areas. Turning alerts off does not hide requests.</Text> : null}
    {resource.data?.requests.map(request => <Card key={request.id}><Text variant="label">{request.apartmentType}, {request.area}</Text><Text>Apartment inspection with findings and report</Text><Text>Checks: {request.checks.join(", ") || "Agreed apartment condition checks"}</Text>
      {request.preferredStart && request.preferredEnd ? <Text>{inspectionWATDisplay(request.preferredStart)} to {inspectionWATDisplay(request.preferredEnd)}</Text> : null}
      {request.budgetMinorUnits != null ? <Text>Renter’s optional budget: {formatNaira(request.budgetMinorUnits)}</Text> : null}
      <FlowButton title="Prepare an offer" onPress={() => router.push({ pathname: "/homes/inspection-trust/offer", params: { requestId: request.id } } as never)} /></Card>)}
    <Text variant="label">My offers and history</Text>{resource.data?.offers.length === 0 ? <Text>No offers submitted.</Text> : null}
    {resource.data?.offers.map(offer => <Card key={offer.id}><Text variant="label">{formatNaira(offer.fee_minor_units)}, version {offer.version}</Text><Text>{offer.status.replaceAll("_", " ")}</Text><Text>{offer.includes}</Text><Text>{inspectionWATDisplay(offer.starts_at)}</Text>
      {offer.status === "submitted" ? <><FlowButton title="Revise offer" variant="secondary" onPress={() => router.push({ pathname: "/homes/inspection-trust/offer", params: { requestId: offer.request_id } } as never)} />
        <FlowButton title="Confirm withdrawal" variant="secondary" loading={command.busy} onPress={() => void command.run(`/offers/${offer.id}/withdraw`, { confirmed: true }).then(async result => { if (result) await resource.refresh(); })} /></> : null}
      {offer.status === "selected" ? <FlowButton title="Open accepted job and report" onPress={() => router.push({ pathname: "/homes/inspection-trust/status", params: { requestId: offer.request_id } } as never)} /> : null}
    </Card>)}
  </Page>;
}

export function InspectionOfferScreen() {
  const { requestId } = useLocalSearchParams<{ requestId: string }>();
  const mine = useHomesResource(`inspection-offer:${requestId}`, () => read<{ offers: Offer[] }>("/my-offers"));
  const current = mine.data?.offers.filter(offer => offer.request_id === requestId).sort((a, b) => b.version - a.version)[0];
  if (mine.loading || mine.error) return <Page title="Your inspection offer" error={mine.error?.message} refresh={mine.refresh}><Loading loading={mine.loading} /></Page>;
  return <InspectionOfferForm key={current?.id ?? requestId} requestId={requestId} current={current} />;
}

function InspectionOfferForm({ requestId, current }: { requestId: string; current?: Offer }) {
  const command = useCommand(); const router = useRouter();
  const opportunity = useHomesResource(`inspection-opportunity:${requestId}`, () => read<Opportunity>(`/opportunities/${requestId}`));
  const clock = (value?: string, fallback = "") => value ? new Date(Date.parse(value) + 3_600_000).toISOString().slice(11,16) : fallback;
  const [fee, setFee] = useState(current ? String(current.fee_minor_units / 100) : "");
  const [includes, setIncludes] = useState(current?.includes ?? "");
  const [expense, setExpense] = useState(current ? String(current.expense_minor_units / 100) : "0");
  const [expenseDetails, setExpenseDetails] = useState(current?.expense_description ?? "");
  const [day, setDay] = useState(current ? inspectionWATDate(current.starts_at) : "");
  const [start, setStart] = useState(clock(current?.starts_at, "10:00")); const [end, setEnd] = useState(clock(current?.ends_at, "12:00"));
  const [reportDay, setReportDay] = useState(current ? inspectionWATDate(current.report_due_at) : ""); const [reportTime, setReportTime] = useState(clock(current?.report_due_at, "18:00"));
  const [expiryDay, setExpiryDay] = useState(current ? inspectionWATDate(current.expires_at) : ""); const [expiryTime, setExpiryTime] = useState(clock(current?.expires_at, "08:00"));
  const [window, setWindow] = useState(String(current?.cancellation_window_hours ?? 24)); const [cancellation, setCancellation] = useState(String((current?.cancellation_fee_minor_units ?? 0) / 100));
  const [refund, setRefund] = useState(current?.refund_terms ?? "");
  const [review, setReview] = useState<object | null>(null); const [validation, setValidation] = useState<string | null>(null);
  const prepare = () => { try { const body = { expectedVersion: current?.version ?? 0, feeMinorUnits: naira(fee), includes, expenseMinorUnits: naira(expense), expenseDescription: expenseDetails,
    startsAt: inspectionWATTimestamp(day, start), endsAt: inspectionWATTimestamp(day, end), reportDueAt: inspectionWATTimestamp(reportDay, reportTime), expiresAt: inspectionWATTimestamp(expiryDay, expiryTime),
    cancellationWindowHours: Number(window), cancellationFeeMinorUnits: naira(cancellation), refundTerms: refund, confirmed: true }; setReview(body); setValidation(null); } catch (caught) { setValidation((caught as Error).message); } };
  return <Page title={review ? "Review your offer" : "Your inspection offer"} error={validation ?? command.error ?? opportunity.error?.message} refresh={opportunity.refresh}>
    {opportunity.data ? <Card><Text variant="label">{opportunity.data.apartmentType}, {opportunity.data.area}</Text><Text>Checks: {opportunity.data.checks.join(", ") || "Agreed apartment condition checks"}</Text>{opportunity.data.preferredStart && opportunity.data.preferredEnd ? <Text>Preferred window: {inspectionWATDisplay(opportunity.data.preferredStart)} to {inspectionWATDisplay(opportunity.data.preferredEnd)}</Text> : null}</Card> : null}
    <Text>Quote your fee for this request. This will not change your profile price. A submitted offer does not mean you have been selected or paid.</Text>
    {review ? <Card><Text>Service fee: ₦{fee}. Separate expense: ₦{expense}, {expenseDetails || "none"}.</Text><Text>{includes}</Text><Text>Visit {day}, {start} to {end} WAT. Report {reportDay}, {reportTime} WAT.</Text><Text>Expires {expiryDay}, {expiryTime} WAT.</Text><Text>Cancellation fee ₦{cancellation} within {window} hours. {refund}</Text>
      <FlowButton title="Confirm and submit offer" loading={command.busy} onPress={() => void command.run(`/requests/${requestId}/offers`, review).then(result => { if (result) router.replace("/homes/inspection-trust/opportunities" as never); })} />
      <FlowButton title="Edit offer" variant="secondary" onPress={() => setReview(null)} /></Card> : <>
      <Field label="Your inspection service fee (₦)" value={fee} onChangeText={setFee} /><Field label="What your fee includes" value={includes} onChangeText={setIncludes} multiline />
      <DateFields {...{ day, setDay, start, setStart, end, setEnd }} /><Field label="Report delivery date (DD/MM/YYYY)" value={reportDay} onChangeText={setReportDay} /><Field label="Report delivery time (HH:MM, WAT)" value={reportTime} onChangeText={setReportTime} />
      <Field label="Separate expense (₦, enter 0 for none)" value={expense} onChangeText={setExpense} /><Field label="What the separate expense covers" value={expenseDetails} onChangeText={setExpenseDetails} />
      <Field label="Cancellation window (hours before the visit)" value={window} onChangeText={setWindow} /><Field label="Cancellation fee (₦)" value={cancellation} onChangeText={setCancellation} /><Field label="Cancellation and refund terms" value={refund} onChangeText={setRefund} multiline />
      <Field label="Offer expiry date (DD/MM/YYYY)" value={expiryDay} onChangeText={setExpiryDay} /><Field label="Offer expiry time (HH:MM, WAT)" value={expiryTime} onChangeText={setExpiryTime} /><FlowButton title="Review offer" onPress={prepare} />
    </>}
  </Page>;
}

function OfferFacts({ offer }: { offer: Offer }) { return <><Text variant="label">{offer.display_name}, {offer.approved ? "approval active" : "approval inactive"}</Text>
  <Text>{offer.rating.count ? `${offer.rating.average?.toFixed(1)} from ${offer.rating.count} completed-inspection ratings` : "No ratings yet"}</Text>{offer.experience ? <Text>Experience supplied in application: {offer.experience}</Text> : null}
  <Text>Inspector’s service fee: {formatNaira(offer.fee_minor_units)}</Text><Text>{offer.includes}</Text><Text>Visit: {inspectionWATDisplay(offer.starts_at)} to {inspectionWATDisplay(offer.ends_at)}</Text>
  <Text>Report due: {inspectionWATDisplay(offer.report_due_at)}</Text><Text>Separate expense: {formatNaira(offer.expense_minor_units)}, {offer.expense_description}</Text>
  <Text>Cancellation fee: {formatNaira(offer.cancellation_fee_minor_units)} within {offer.cancellation_window_hours} hours of the visit. {offer.refund_terms}</Text><Text>Offer expires: {inspectionWATDisplay(offer.expires_at)}</Text></>; }

export function InspectionReceivedOffersScreen() {
  const { requestId } = useLocalSearchParams<{ requestId: string }>(); const router = useRouter(); const command = useCommand();
  const resource = useHomesResource(`inspection-received:${requestId}`, async () => { const loaded = await read<{ request: { id: string; listingId: string; status: string; version: number; listingSummary?: { apartmentType: string; areaLabel: string } } }>(`/requests/${requestId}`); let listing: Context | null = null; try { listing = await read<Context>(`/listings/${loaded.request.listingId}/context`); } catch { /* Historical outcomes remain readable when a listing closes. */ } return { ...loaded, ...(await read<{ offers: Offer[] }>(`/requests/${requestId}/offers`)), listing }; });
  const [selected, setSelected] = useState<Offer | null>(null);
  const request = resource.data?.request;
  const viewing = resource.data?.listing?.viewingFee;
  const viewingLine = viewing ? `${viewing.amountMinorUnits == null ? "Amount unconfirmed" : formatNaira(viewing.amountMinorUnits)}. ${viewing.reason}` : "No viewing fee confirmed here. Check access charges with the lister.";
  return <Page title={selected ? "Confirm your inspector" : "Compare inspection offers"} error={command.error ?? resource.error?.message ?? resource.refreshError?.message} refresh={resource.refresh}>
    <Loading loading={resource.loading} />{request ? <Card><Text variant="label">{request.listingSummary?.apartmentType}, {request.listingSummary?.areaLabel}</Text><Text>Apartment inspection for you, with the agreed findings and report.</Text><Text>Request: {request.status.replaceAll("_", " ")}</Text><Text>Property agent’s viewing fee: {viewingLine}</Text></Card> : null}
    {selected ? <Card><OfferFacts offer={selected} /><Text>Recipient: {selected.display_name} for the service and disclosed expenses. Agreed total: {formatNaira(selected.fee_minor_units + selected.expense_minor_units)}.</Text>
      <Text>Property agent or lister’s viewing fee: {viewingLine}</Text><Text>Due now in Neo: ₦0. No real money is collected. Live service-payment timing and recipient release/refund terms are awaiting approval. A property agent’s viewing fee is separate and is not included in this offer.</Text>
      <FlowButton title="Confirm and book this inspector" loading={command.busy} onPress={() => void command.run(`/requests/${requestId}/select`, { offerId: selected.id, expectedOfferVersion: selected.version, expectedRequestVersion: request?.version, confirmed: true }).then(result => { if (result) router.replace({ pathname: "/homes/inspection-trust/status", params: { requestId } } as never); })} />
      <FlowButton title="Back to all offers" variant="secondary" onPress={() => setSelected(null)} /></Card> : <>
      <FlowButton title="Refresh offers" variant="secondary" onPress={() => void resource.refresh()} />{resource.data?.offers.length === 0 ? <Text>{request?.status === "pending_assignment" ? "No offers yet. Your request is open to suitable approved providers." : "No offers were submitted for this request."}</Text> : null}
      {resource.data?.offers.map(offer => <Card key={offer.id}><OfferFacts offer={offer} /><Text>Status: {offer.status.replaceAll("_", " ")}, version {offer.version}</Text>
        {request?.status === "pending_assignment" && offer.status === "submitted" && offer.approved ? <FlowButton title={`Review ${offer.display_name}'s offer`} onPress={() => setSelected(offer)} /> : null}</Card>)}
      {request?.status === "pending_assignment" ? <FlowButton title="Confirm cancellation of this open request" variant="secondary" loading={command.busy} onPress={() => void command.run(`/requests/${requestId}/withdraw`, { expectedVersion: request.version, confirmed: true }).then(async result => { if (result) await resource.refresh(); })} /> : null}
      {request && request.status !== "pending_assignment" ? <FlowButton title="Open inspection details" onPress={() => router.push({ pathname: "/homes/inspection-trust/status", params: { requestId } } as never)} /> : null}
    </>}
  </Page>;
}

export function InspectionBankScreen() {
  const resource = useHomesResource("inspection-bank", () => read<Bank>("/bank")); const command = useCommand();
  const [bankCode, setBankCode] = useState(""); const [accountNumber, setAccountNumber] = useState("");
  const data = resource.data; const account = data?.destination;
  return <Page title="Bank and payment settings" error={command.error ?? resource.error?.message} refresh={resource.refresh}>
    <Loading loading={resource.loading} />{data ? <><Text>{data.message}</Text><Text>Never enter a bank PIN, password, card detail or OTP. BVN and NIN are not requested here.</Text>
      {data.activeDestination && data.activeDestination.id !== account?.id ? <Card><Text variant="label">Current confirmed sandbox account</Text><Text>{data.activeDestination.bank_name}, account ••••••{data.activeDestination.account_last4}</Text><Text>This account stays confirmed while you review the replacement below. No live payout is enabled.</Text></Card> : null}
      {account ? <Card><Text variant="label">{account.bank_name}</Text><Text>{account.account_name}</Text><Text>Account ••••••{account.account_last4}</Text><Text>{account.status.replaceAll("_", " ")}. Recipient approval is still required.</Text>
        {account.status === "pending_confirmation" ? <FlowButton title="Confirm resolved sandbox account" loading={command.busy} onPress={() => void command.run("/bank/confirm", { destinationId: account.id, expectedVersion: account.version, confirmed: true }).then(async result => { if (result) await resource.refresh(); })} /> : null}
        <FlowButton title="Confirm removal of this account" variant="secondary" loading={command.busy} onPress={() => void command.run("/bank/confirm", { destinationId: account.id, expectedVersion: account.version, remove: true, confirmed: true }).then(async result => { if (result) await resource.refresh(); })} />
      </Card> : null}
      {data.sandboxEnabled ? <Card><Text variant="label">{account ? "Replace account in sandbox" : "Resolve a sandbox bank account"}</Text><Text>The bank choices and resolved name come from the configured sandbox source. These are simulated results.</Text>
        {data.banks.map(bank => <SelectChip key={bank.code} label={bank.name} selected={bank.code === bankCode} onPress={() => setBankCode(bank.code)} />)}
        <Field label="10 digit sandbox account number" value={accountNumber} onChangeText={setAccountNumber} />
        <FlowButton title="Resolve and review account name" loading={command.busy} onPress={() => void command.run("/bank/resolve", { bankCode, accountNumber, expectedDestinationId: account?.id ?? null }).then(async result => { if (result) { setAccountNumber(""); await resource.refresh(); } })} />
      </Card> : null}</> : null}
  </Page>;
}

export function InspectionPaymentsScreen() {
  const { requestId } = useLocalSearchParams<{ requestId: string }>(); const resource = useHomesResource(`inspection-payment:${requestId}`, () => read<Payment>(`/requests/${requestId}/payments`));
  const command = useCommand();
  const data = resource.data;
  return <Page title="Inspection payments" error={command.error ?? resource.error?.message} refresh={resource.refresh}><Loading loading={resource.loading} />
    {data ? <><Card><Text variant="label">Inspector’s service and disclosed expenses</Text><Text>{formatNaira(data.inspectorServiceMinorUnits)}</Text><Text>Due now in Neo: {formatNaira(data.dueNowMinorUnits)}</Text><Text>{data.terms}</Text></Card>
      <Card><Text variant="label">Property agent’s viewing fee</Text><Text>{data.viewingFee ? `${data.viewingFee.amountMinorUnits == null ? "Amount unconfirmed" : formatNaira(data.viewingFee.amountMinorUnits)}. ${data.viewingFee.reason}` : "No separate viewing charge is confirmed. Access charges are not an inspector’s service fee."}</Text><Text>Rent, Total package and mover thank-you payments remain separate. An included viewing fee is never collected again here.</Text></Card>
      <Text>Recipient status: approval required. Payouts disabled.</Text>{data.attempts.map(attempt => <Card key={attempt.id}><Text>{formatNaira(attempt.amountMinorUnits)}, {attempt.status.replaceAll("_", " ")}</Text><Text>A simulated confirmation is not real money earned or paid.</Text></Card>)}
      {data.sandboxEnabled ? <Card><Text variant="label">Local sandbox, no real money</Text><Text>The simulation exercises signed callbacks and a separate sandbox ledger balance. It does not open real checkout or send a payout.</Text>
        {data.blockedReason ? <Text>{data.blockedReason}</Text> : null}
        {data.actions?.startPayment ? <FlowButton title="Confirm sandbox service payment" loading={command.busy} onPress={() => void command.run(`/requests/${requestId}/payments`, { confirmed: true, expectedAmountMinorUnits: data.inspectorServiceMinorUnits }).then(async result => { if (result) await resource.refresh(); })} /> : null}
        {data.actions?.confirmPayment ? <FlowButton title="Simulate provider payment confirmation" loading={command.busy} onPress={() => void command.run(`/requests/${requestId}/payments/simulate`, { confirmed: true }).then(async result => { if (result) await resource.refresh(); })} /> : null}
        {data.actions?.refundPayment ? <FlowButton title="Confirm staff sandbox refund after cancellation or dispute" variant="secondary" loading={command.busy} onPress={() => void command.run(`/requests/${requestId}/payments/simulate`, { refund: true, confirmed: true }).then(async result => { if (result) await resource.refresh(); })} /> : null}
      </Card> : null}</> : null}
  </Page>;
}

export function InspectionArrangementsScreen() {
  const router = useRouter(); const resource = useHomesResource("inspection-arrangements", () => read<{ listings: Context[]; appointments: { request_id: string; listing_id: string; starts_at: string; ends_at: string; status: string }[] }>("/arrangements"));
  const command = useCommand(); const [selected, setSelected] = useState<Context | null>(null); const [available, setAvailable] = useState(false); const [accessNote, setAccessNote] = useState(""); const [charge, setCharge] = useState<number | null>(null);
  return <Page title="My listing inspection arrangements" error={command.error ?? resource.error?.message} refresh={resource.refresh}>
    <Loading loading={resource.loading} /><Text>“My apartment is available for inspection” is about access to your listing. It does not offer your services as an independent inspector.</Text>
    {resource.data?.listings.length === 0 ? <Text>No published apartments to manage.</Text> : null}
    {resource.data?.listings.map(listing => <Card key={listing.listingId}><Text>{listing.apartmentType}, {listing.area}</Text><Text>{listing.arrangements?.available ? "Available for viewing" : "Access to be confirmed"}</Text>
      <FlowButton title="Review access and disclosed viewing fee" variant="secondary" onPress={() => { setSelected(listing); setAvailable(listing.arrangements?.available ?? false); setAccessNote(listing.arrangements?.accessNote ?? ""); setCharge(listing.arrangements?.viewingChargeIndex ?? null); }} /></Card>)}
    {selected ? <Card><Text variant="label">{selected.apartmentType}, {selected.area}</Text><Text>My listed apartment is available for inspection</Text><Toggle accessibilityLabel="My listed apartment is available for inspection" value={available} onValueChange={setAvailable} /><Field label="Access arrangements (private)" value={accessNote} onChangeText={setAccessNote} multiline />
      <Text>Choose only an existing disclosed viewing fee. Change its amount or inclusion in rental costs.</Text><SelectChip label="No viewing fee identified" selected={charge === null} onPress={() => setCharge(null)} />
      {(selected.viewingChargeIndices ?? []).map(index => { const fee = selected.disclosedCharges[index]!; return <SelectChip key={`${fee.label}:${index}`} label={`${fee.label}: ${fee.amountMinorUnits == null ? "unconfirmed" : formatNaira(fee.amountMinorUnits)}, ${fee.inclusion}`} selected={charge === index} onPress={() => setCharge(index)} />; })}
      <Text>Viewing-fee collection is disabled pending a separate approved recipient agreement and access/refund terms. Choosing a fee does not hire an independent inspector.</Text>
      <FlowButton title="Confirm inspection arrangements" loading={command.busy} onPress={() => void command.run("/arrangements", { listingId: selected.listingId, expectedListingVersion: selected.listingVersion, expectedVersion: selected.arrangements?.version ?? 0, available, accessNote, viewingChargeIndex: charge, confirmed: true }).then(async result => { if (result) { setSelected(null); await resource.refresh(); } })} /></Card> : null}
    <Text variant="label">Appointments for my listings</Text>{resource.data?.appointments.map(appointment => <Card key={appointment.request_id}><Text>{inspectionWATDisplay(appointment.starts_at)} to {inspectionWATDisplay(appointment.ends_at)}</Text><Text>{appointment.status}</Text></Card>)}
    <FlowButton title="Bank and payment settings" variant="secondary" onPress={() => router.push("/homes/inspection-trust/bank" as never)} />
  </Page>;
}

export function InspectionApplicationsScreen() {
  const resource = useHomesResource("inspection-applications", () => read<{ applications: { id: string; display_name: string; experience: string; status: string }[] }>("/operations/applications"));
  const command = useCommand(); const [reference, setReference] = useState(""); const [expiry, setExpiry] = useState("");
  return <Page title="Inspection provider applications" error={command.error ?? resource.error?.message} refresh={resource.refresh}><Loading loading={resource.loading} />
    <Text>Operations staff only. Review the provider’s evidence outside chat. Do not collect BVN, NIN or banking credentials here.</Text>
    <Field label="Staff review reference" value={reference} onChangeText={setReference} /><Field label="Approval expiry (DD/MM/YYYY)" value={expiry} onChangeText={setExpiry} />
    {resource.data?.applications.length === 0 ? <Text>No applications yet.</Text> : null}
    {resource.data?.applications.map(application => <Card key={application.id}><Text variant="label">{application.display_name}</Text><Text>{application.experience}</Text><Text>{application.status.replaceAll("_", " ")}</Text>
      {application.status === "awaiting_approval" ? <><FlowButton title="Confirm staff approval" loading={command.busy} onPress={() => { let approvalExpiresAt; try { approvalExpiresAt = inspectionWATTimestamp(expiry, "23:59"); } catch { approvalExpiresAt = expiry; } void command.run("/operations/applications/review", { applicationId: application.id, decision: "approve", approvalReference: reference, approvalExpiresAt }).then(async result => { if (result) await resource.refresh(); }); }} />
        <FlowButton title="Confirm rejection" variant="secondary" loading={command.busy} onPress={() => void command.run("/operations/applications/review", { applicationId: application.id, decision: "reject", approvalReference: reference }).then(async result => { if (result) await resource.refresh(); })} /></> : null}
    </Card>)}
  </Page>;
}
