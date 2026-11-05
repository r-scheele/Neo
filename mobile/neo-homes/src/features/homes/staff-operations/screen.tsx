import { ListingCosts } from "@/features/homes/rental-costs/cost-breakdown";
import { formatNaira } from "@/features/homes/listings/format";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, TextInput, View } from "react-native";
import { Stack } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Text } from "@/components/ui/text";
import { LocalApiError } from "@/lib/local-api";

import { staffApi } from "./api";
import { useStaffIdentity } from "./session";
import type { StaffActionType, StaffConfirmationStage, StaffDashboard, StaffLaunchFlags, StaffOverview } from "./types";

type Section = "Listings" | "Reports" | "Passes" | "History" | "Performance" | "Launch";
type Action = { type: StaffActionType; subjectId: string; label: string; options?: Record<string, string> };

export default function StaffOperationsScreen() {
  const identity = useStaffIdentity();
  return <SafeAreaView className="flex-1 bg-surface" edges={["top", "bottom"]}>
    <Stack.Screen options={{ headerShown: false }} />
    {identity.loading ? <View className="flex-1 items-center justify-center gap-4"><Spinner /><Text>Checking staff access…</Text></View>
      : !identity.signedIn || !identity.isStaff ? <View className="flex-1 justify-center gap-4 p-6"><Text variant="heading">Staff access only</Text><Text tone="muted">Sign in with your authorised Neo staff account to open this area.</Text></View>
        : <StaffWorkspace key={identity.sessionId} tenantId={identity.tenantId!} />}
  </SafeAreaView>;
}

function StaffWorkspace({ tenantId }: { tenantId: string }) {
  const scroll = useRef<ScrollView>(null);
  const [page, setPage] = useState(0);
  const [section, setSection] = useState<Section>("Listings");
  const [data, setData] = useState<StaffOverview | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const request = useRef(0);
  const [action, setAction] = useState<Action | null>(null);
  const [badgeExpiry, setBadgeExpiry] = useState("");
  const [reason, setReason] = useState("");
  const [staged, setStaged] = useState<StaffConfirmationStage | null>(null);
  const [writing, setWriting] = useState(false);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [area, setArea] = useState("");
  const [phone, setPhone] = useState("");
  const [participant, setParticipant] = useState<{ participantId: string; phoneMasked: string } | null>(null);
  const [productCode, setProductCode] = useState("");
  const [productVersion, setProductVersion] = useState("1");
  const [duration, setDuration] = useState("");
  const [benefits, setBenefits] = useState("");
  const [historySubject, setHistorySubject] = useState("");
  const [appliedHistorySubject, setAppliedHistorySubject] = useState("");
  const [flags, setFlags] = useState<StaffLaunchFlags | null>(null);

  const fail = useCallback((cause: unknown) => {
    if (cause instanceof LocalApiError && (cause.status === 401 || cause.status === 403)) { setData(null); setDenied(true); setAction(null); setStaged(null); }
    setError(cause instanceof Error ? cause.message : "The request could not be completed.");
  }, [setData, setDenied, setAction, setStaged, setError]);
  const refresh = useCallback(async () => {
    const id = ++request.current;
    setBusy(true); setError(null);
    try {
      const result = await staffApi.overview();
      if (appliedHistorySubject) result.activityHistory = (await staffApi.activity({ subjectId: appliedHistorySubject, limit: 25, offset: 0 })).entries;
      if (id === request.current) { setData(result); setFlags(result.launchControls.flags); setPage(0); }
    } catch (cause) { if (id === request.current) fail(cause); }
    finally { if (id === request.current) setBusy(false); }
  }, [fail, appliedHistorySubject, setData, setFlags, setPage, setBusy, setError]);
  useEffect(() => {
    let active = true;
    staffApi.overview().then(result => {
      if (active) { setData(result); setFlags(result.launchControls.flags); setSection(result.capability.canModerateListings ? "Listings" : "Reports"); setPage(0); }
    }).catch(cause => { if (active) fail(cause); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [fail]);

  const run = async (operation: () => Promise<unknown>) => {
    setWriting(true); setError(null);
    try { await operation(); } catch (cause) { fail(cause); } finally { setWriting(false); }
  };
  const chooseAction = (next: Action) => { setAction(next); setReason(""); setBadgeExpiry(""); setStaged(null); setError(null); setNotice(null); scroll.current?.scrollTo({ y: 0, animated: true }); };
  const stage = () => run(async () => {
    if (!action) return;
    setStaged(await staffApi.stageAction(action.type, { subjectId: action.subjectId, reason, options: action.type === "approve_verified" ? { ...action.options, expiresAt: `${badgeExpiry}T23:59:59.999Z` } : action.options }));
  });
  const confirm = () => run(async () => {
    if (!action || !staged) return;
    const result = await staffApi.confirmAction(action.type, { subjectId: action.subjectId, token: staged.token });
    setNotice(`Recorded: ${words(result.outcome)}.`); setAction(null); setStaged(null); setReason(""); await refresh();
  });
  const dashboard = () => run(async () => {
    const result = await staffApi.dashboard({ from: from ? `${from}T00:00:00.000Z` : undefined, to: to ? `${to}T23:59:59.999Z` : undefined, area });
    setData(current => current ? { ...current, dashboard: result } : current);
  });

  const changePage = (next: number, historyFilter = appliedHistorySubject) => run(async () => {
    const params = { limit: 25, offset: next * 25 };
    if (section === "Listings") { const result = await staffApi.listings(params); setData(current => current ? { ...current, listings: result.listings } : current); }
    if (section === "Reports") { const result = await staffApi.reports(params); setData(current => current ? { ...current, abuseReports: result.reports } : current); }
    if (section === "Passes") { const result = await staffApi.passes(params); setData(current => current ? { ...current, accessGrants: result.grants } : current); }
    if (section === "History") { const result = await staffApi.activity({ ...params, subjectId: historyFilter }); setData(current => current ? { ...current, activityHistory: result.entries } : current); setAppliedHistorySubject(historyFilter); }
    setPage(next); scroll.current?.scrollTo({ y: 0, animated: true });
  });
  if (denied) return <View className="flex-1 justify-center gap-4 p-6"><Text variant="heading">Staff access denied</Text><Text tone="muted">Your session no longer has access to these records. Sign in again with an authorised account.</Text></View>;
  if (!data) return <View className="flex-1 justify-center gap-4 p-6">{busy ? <><Spinner /><Text>Loading staff records…</Text></> : <><Text variant="heading">Staff records unavailable</Text><Alert tone="danger" message={error || "The server could not be reached."} /><Button title="Try again" onPress={() => void refresh()} /></>}</View>;
  const capability = data.capability;
  const sections: Section[] = [
    ...(capability.canModerateListings ? ["Listings" as const] : []),
    ...(capability.canReviewAbuseReports ? ["Reports" as const] : []),
    ...(capability.canManageAccessPasses ? ["Passes" as const] : []),
    ...(capability.canViewAuditHistory ? ["History" as const] : []),
    ...(capability.canViewPerformanceDashboard ? ["Performance" as const] : []),
    ...(capability.canManageLaunchControls ? ["Launch" as const] : []),
  ];
  const selected = sections.includes(section) ? section : sections[0];
  return <KeyboardAvoidingView className="flex-1" behavior={Platform.OS === "ios" ? "padding" : undefined}>
    <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" refreshControl={<RefreshControl refreshing={busy} onRefresh={() => void refresh()} />} contentContainerClassName="gap-5 p-6 pb-12">
      <View className="gap-2"><Text variant="caption" tone="accent">STAFF WORKSPACE</Text><Text variant="heading">Staff operations</Text><Text tone="muted">{words(capability.role)} · {tenantId}</Text></View>
      <View className="flex-row flex-wrap gap-2">{sections.map(item => <Pressable key={item} disabled={writing} accessibilityRole="tab" accessibilityState={{ selected: item === selected }} onPress={() => { setSection(item); setPage(0); void refresh(); setAction(null); setStaged(null); setError(null); }} className={`rounded-full px-4 py-3 ${item === selected ? "bg-primary" : "bg-surface-muted"}`}><Text variant="label">{item}</Text></Pressable>)}</View>
      {error && <Alert tone="danger" message={error} onDismiss={() => setError(null)} />}
      {notice && <Alert message={notice} onDismiss={() => setNotice(null)} />}
      {action && <Card title={staged ? "Confirm this action" : action.label}>
        {staged ? <><Text>{staged.displayedSummary}</Text><Text variant="caption" tone="muted">Expires {time(staged.expiresAt)}</Text><Button title="Confirm action" loading={writing} onPress={() => void confirm()} /></> : <><Field label="Reason for this action" value={reason} onChangeText={setReason} />{action.type === "approve_verified" && <Field label="Badge valid through date (YYYY-MM-DD, UTC)" value={badgeExpiry} onChangeText={setBadgeExpiry} />}<Button title="Review action" disabled={!reason.trim() || (action.type === "approve_verified" && !/^\d{4}-\d{2}-\d{2}$/.test(badgeExpiry))} loading={writing} onPress={() => void stage()} /></>}
        <Button title="Cancel" variant="secondary" disabled={writing} onPress={() => { setAction(null); setStaged(null); }} />
      </Card>}
      {!action && selected === "Listings" && <>
        <SectionHeading title="Listing moderation" detail="Review listing details, missing fields and inspection evidence before taking action." />
        {data.listings.length === 0 && <Empty text="No listings to review." />}
        {data.listings.map(listing => <Card key={listing.id} title={`${listing.apartmentType || "Apartment draft"} · ${listing.areaLabel || "Area not supplied"}`}>
          <Text variant="caption" tone="muted">{words(listing.status)} · Version {listing.version}</Text><Text selectable>{listing.id}</Text>
          <Text>{listing.rentMinorUnits === undefined ? "Rent not supplied" : `${formatNaira(listing.rentMinorUnits)} / ${listing.rentPeriod}`}</Text>
          <Text>Missing: {listing.missingFields.length ? listing.missingFields.map(words).join(", ") : "No required fields missing"}</Text>
          <ListingCosts listingId={listing.id} staff />
          <Text>{listing.mediaSummary.approved} approved media · {listing.openReportCount} open reports</Text>
          <Text>Inspection: {words(listing.inspectionTrust.inspectionStatus)}. Badge: {words(listing.inspectionTrust.verifiedBadgeStatus)}.</Text>
          {listing.inspectionTrust.reportSummary && <Text>{listing.inspectionTrust.reportSummary}</Text>}
          <Text tone="muted">{listing.inspectionTrust.evidenceMediaCount} evidence items{listing.inspectionTrust.verifiedExpiresAt ? ` · Valid until ${time(listing.inspectionTrust.verifiedExpiresAt)}` : ""}</Text>
          {listing.inspectionTrust.duplicateOrFraudSignals.map(signal => <Text key={signal} tone="danger">{signal}</Text>)}
          {!["rejected", "withdrawn", "expired"].includes(listing.status) && <Button title="Reject listing" variant="secondary" onPress={() => chooseAction({ type: "reject_listing", subjectId: listing.id, label: "Reject listing" })} />}
          {listing.inspectionTrust.inspectionId && <View className="gap-2">{([['approve_verified', 'Approve verified badge'], ['reject_verified', 'Reject verified badge'], ['revoke_verified', 'Revoke verified badge']] as const).map(([type, label]) => <Button key={type} title={label} variant="secondary" onPress={() => chooseAction({ type, subjectId: listing.id, label })} />)}</View>}
        </Card>)}
      </>}
      {!action && selected === "Reports" && <>
        <SectionHeading title="Abuse reports" detail="Record the outcome and a reason. Recorded outcomes stay in the audit history." />
        {data.abuseReports.length === 0 && <Empty text="No reports received." />}
        {data.abuseReports.map(report => <Card key={report.id} title={report.reason}><Text tone="muted">{report.listingAreaLabel || report.listingId} · {words(report.status)}</Text>{report.details && <Text>{report.details}</Text>}{report.outcomeReason && <Text>Outcome: {report.outcomeReason}</Text>}
          {!["resolved", "dismissed"].includes(report.status) && <>
            {report.status === "open" && <Button title="Start review" variant="secondary" loading={writing} onPress={() => void run(async () => { await staffApi.reviewReport(report.id); await refresh(); })} />}
            <Button title="Resolve report" onPress={() => chooseAction({ type: "resolve_abuse_report", subjectId: report.id, label: "Resolve report", options: { outcome: "resolved" } })} />
            <Button title="Dismiss report" variant="secondary" onPress={() => chooseAction({ type: "resolve_abuse_report", subjectId: report.id, label: "Dismiss report", options: { outcome: "dismissed" } })} />
          </>}
        </Card>)}
      </>}
      {!action && selected === "Passes" && <>
        <SectionHeading title="Access passes" detail="Manage recorded passes. Creating or activating an operations pass does not charge anyone." />
        <Card title="Grant a pass"><Text tone="muted">Each product version can be granted once per person. Create a new version for another pass.</Text><Field label="Participant phone" value={phone} onChangeText={value => { setPhone(value); setParticipant(null); }} keyboardType="phone-pad" />
          <Button title="Find participant" variant="secondary" disabled={!phone.trim()} loading={writing} onPress={() => void run(async () => setParticipant(await staffApi.participant(phone)))} />
          {participant && <><Text>{participant.phoneMasked}</Text>{data.accessProducts.filter(product => product.status === "active").map(product => <Button key={product.id} title={`Grant ${product.code} (${product.durationHours}h)`} disabled={!data.launchControls.flags.urgencyAccessEnabled} onPress={() => chooseAction({ type: "activate_access_grant", subjectId: participant.participantId, label: `Grant ${product.code}`, options: { productId: product.id } })} />)}</>}
          {!data.launchControls.flags.urgencyAccessEnabled && <Text tone="muted">Urgency access is disabled. A launch administrator must enable it before passes can be granted.</Text>}
          {!data.accessProducts.length && <Text tone="muted">No products have been created.</Text>}
        </Card>
        <Card title="Create an access product"><Field label="Product code" value={productCode} onChangeText={setProductCode} /><Field label="Product version" value={productVersion} onChangeText={setProductVersion} keyboardType="number-pad" /><Field label="Duration in hours" value={duration} onChangeText={setDuration} keyboardType="number-pad" /><Field label="Benefit codes, separated by commas" value={benefits} onChangeText={setBenefits} />
          <Text variant="caption" tone="muted">Use supported benefit codes: instant_alerts, early_access, priority_processing, additional_active_searches.</Text>
          <Button title="Review new product" disabled={!productCode.trim() || !Number.isInteger(Number(duration)) || Number(duration) <= 0 || !benefits.trim()} onPress={() => chooseAction({ type: "create_access_product", subjectId: tenantId, label: "Create access product", options: { code: productCode.trim(), version: productVersion, durationHours: duration, benefits: JSON.stringify(benefits.split(",").map(value => value.trim()).filter(Boolean)) } })} />
        </Card>
        {data.accessGrants.length === 0 && <Empty text="No access grants recorded." />}
        {data.accessGrants.map(({ grant, productCode, participantPhoneMasked }) => <Card key={grant.id} title={productCode}><Text>{participantPhoneMasked} · {words(grant.status)}</Text><Text tone="muted">{grant.expiresAt ? `Expires ${time(grant.expiresAt)}` : "Not activated"}</Text><Text>{grant.benefits.map(words).join(", ")}</Text>
          {grant.status === "active" && <Button title="Expire pass now" variant="secondary" onPress={() => chooseAction({ type: "expire_access_grant", subjectId: grant.id, label: "Expire pass now" })} />}
          {["pending_review", "active"].includes(grant.status) && <Button title="Revoke pass" variant="secondary" onPress={() => chooseAction({ type: "revoke_access_grant", subjectId: grant.id, label: "Revoke pass" })} />}
        </Card>)}
      </>}
      {!action && selected === "History" && <>
        <SectionHeading title="Activity history" detail="Recorded listing, search, alert, introduction, access and staff events." />
        <Field label="Filter by subject ID" value={historySubject} onChangeText={setHistorySubject} /><Button title="Filter history" variant="secondary" loading={writing} onPress={() => void changePage(0, historySubject)} />
        {data.activityHistory.length === 0 && <Empty text="No recorded activity matches this filter." />}
        {data.activityHistory.map(entry => <Card key={`${entry.category}:${entry.id}`} title={words(entry.eventType)}><Text>{entry.summary}</Text><Text selectable variant="caption" tone="muted">{entry.subjectId}</Text><Text variant="caption" tone="muted">Actor: {entry.actorId} · {time(entry.createdAt)}</Text></Card>)}
      </>}
      {!action && selected === "Performance" && <>
        <SectionHeading title="Performance" detail="Recorded events only. Dates use UTC. Current totals are labelled separately." />
        <Card title="Metric filters"><Field label="From date (YYYY-MM-DD)" value={from} onChangeText={setFrom} /><Field label="To date (YYYY-MM-DD)" value={to} onChangeText={setTo} /><Field label="Exact area label, optional" value={area} onChangeText={setArea} /><Button title="Apply metric filters" loading={writing} onPress={() => void dashboard()} /></Card>
        <MetricCards dashboard={data.dashboard} />
      </>}
      {!action && selected === "Launch" && flags && <>
        <SectionHeading title="Launch controls" detail="Candidate feature settings. Deployment safeguards still apply. This screen never deploys a release or contacts testers." />
        <Card title="Feature settings"><Text tone="muted">{data.launchControls.productionDefaultSafe ? "Product features are off." : "Some candidate features are enabled."}</Text>{(Object.keys(flags) as (keyof StaffLaunchFlags)[]).map(key => <Pressable key={key} accessibilityRole="switch" accessibilityLabel={flagLabel(key)} accessibilityState={{ checked: flags[key] }} className="flex-row items-center justify-between gap-3 rounded-lg bg-surface-muted p-4" onPress={() => setFlags(current => current ? { ...current, [key]: !current[key] } : current)}><Text className="flex-1">{flagLabel(key)}</Text><Text variant="label" tone={flags[key] ? "success" : "muted"}>{flags[key] ? "On" : "Off"}</Text></Pressable>)}<Button title="Review feature changes" onPress={() => chooseAction({ type: "update_launch_flags", subjectId: tenantId, label: "Update feature settings", options: { flags: JSON.stringify(flags) } })} /></Card>
        <Card title="Approve a tester"><Field label="Tester phone" value={phone} onChangeText={setPhone} keyboardType="phone-pad" /><Button title="Review tester approval" disabled={!phone.trim()} onPress={() => chooseAction({ type: "add_approved_tester", subjectId: tenantId, label: "Approve tester", options: { phoneNumber: phone.trim() } })} /></Card>
        {data.launchControls.approvedTesters.length === 0 && <Empty text="No approved testers recorded." />}
        {data.launchControls.approvedTesters.map(tester => <Card key={tester.id} title={tester.phoneNumber}><Text>{tester.note}</Text><Text tone="muted">{words(tester.status)} · {time(tester.updatedAt)}</Text>{tester.status === "active" && <Button title="Revoke tester approval" variant="secondary" onPress={() => chooseAction({ type: "revoke_approved_tester", subjectId: tester.id, label: "Revoke tester approval" })} />}</Card>)}
      </>}
      {!action && ["Listings", "Reports", "Passes", "History"].includes(selected) && <View className="flex-row items-center justify-between gap-3">
        <Button title="Previous page" size="sm" variant="secondary" disabled={writing || page === 0} onPress={() => void changePage(page - 1)} />
        <Text variant="caption">Page {page + 1}</Text>
        <Button title="Next page" size="sm" variant="secondary" disabled={writing || (selected === "Listings" ? data.listings.length : selected === "Reports" ? data.abuseReports.length : selected === "Passes" ? data.accessGrants.length : data.activityHistory.length) < 25} onPress={() => void changePage(page + 1)} />
      </View>}
      <Button title="Refresh staff records" variant="secondary" loading={busy} disabled={writing} onPress={() => void refresh()} />
    </ScrollView>
  </KeyboardAvoidingView>;
}

function Card({ title, children }: { title: string; children: ReactNode }) { return <View className="gap-3 rounded-xl border border-border bg-surface p-5"><Text variant="title">{title}</Text>{children}</View>; }
function SectionHeading({ title, detail }: { title: string; detail: string }) { return <View className="gap-2"><Text variant="title">{title}</Text><Text tone="muted">{detail}</Text></View>; }
function Empty({ text }: { text: string }) { return <View className="rounded-xl bg-surface-muted p-5"><Text tone="muted">{text}</Text></View>; }
function Field({ label, ...props }: { label: string; value: string; onChangeText: (value: string) => void; keyboardType?: "phone-pad" | "number-pad" }) { return <View className="gap-2"><Text variant="label">{label}</Text><TextInput accessibilityLabel={label} autoCapitalize="none" autoCorrect={false} className="min-h-14 rounded-lg border border-border bg-surface-muted px-4 font-jakarta text-input text-ink" {...props} /></View>; }
function words(value: string) { return value.replaceAll("_", " "); }
function time(value: string) { return new Date(value).toLocaleString(); }
function flagLabel(value: keyof StaffLaunchFlags) { return value.replace(/Enabled$/, "").replace(/([A-Z])/g, " $1").replace(/^./, letter => letter.toUpperCase()); }
function MetricCards({ dashboard }: { dashboard: StaffDashboard }) { return <>
  <Text variant="caption" tone="muted">{dashboard.filter.fromTimestamp || "All dates"} to {dashboard.filter.toTimestamp || "now"} · {dashboard.filter.areaLabel || "All areas"}</Text>
  {dashboard.definitions.map(metric => <Card key={metric.key} title={metric.label}><Text variant="stat">{metric.value === null ? "Not available" : metric.unit === "ratio" ? metric.value.toFixed(2) : metric.unit === "seconds" ? `${Math.round(metric.value)} seconds` : metric.value.toLocaleString()}</Text><Text variant="caption" tone="muted">{metric.formula}</Text><Text variant="footnote" tone="muted">Source: {metric.sourceTable}</Text></Card>)}
  <Text variant="footnote" tone="muted">Generated {time(dashboard.generatedAt)}</Text>
</>; }
