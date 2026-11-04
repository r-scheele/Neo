import { parseRentToMinorUnits, formatMinorUnitsForInput, formatNaira } from "@/features/homes/listings/format";
import { searchBudgetRows } from "@/features/homes/search-flow/format";
/**
 * Neo Homes mobile — generative card renderer.
 *
 * The renderer is the host for every lane's cards. It only knows the
 * allowlisted card types below: each card's content is drawn by the app
 * itself from typed data, and every button dispatches an application-owned
 * action envelope. Nothing here renders code, HTML, or a component name
 * that arrived from a server or a model.
 */

import { useState, type ComponentType } from "react";
import { View } from "react-native";

import { Button, Chip, Icon, SegmentedControl, Text, TextField } from "@/components/ui";

import { parseGenerativeCard, registerGenerativePayload, type HomesGenerativeCardType, type HomesGenerativeCard, type HomesGenerativeCardAction, type HomesGenerativeScreen } from "./card-schema";
import type { z } from "zod";

export type SearchCriteriaData = {
  searchId: string;
  version: number;
  apartmentType?: string;
  areaLabel?: string;
  referenceLocationSet: boolean;
  moveInStart?: string;
  moveInEnd?: string;
  hardRequirements?: string;
  preferences?: string;
  missingFields: string[];
};

export type BudgetData = {
  searchId: string;
  version: number;
  currency: "NGN";
  maxRentMinorUnits?: number;
  maxRentPeriod?: "monthly" | "annual";
  maxUpfrontMinorUnits?: number;
  unresolvedBudgetMinorUnits?: number;
  feeTreatment?: "rent_only" | "rent_plus_disclosed_fees";
  budgetQuestion?: string;
  allowIncompleteCosts?: boolean;
};

export type AlertConsentData = {
  searchId: string;
  version: number;
  consent: boolean;
  preference?: "standard" | "instant";
  explanation: string;
};

export type ReviewData = {
  searchId: string;
  version: number;
  action: string;
  summary: string;
  missingFields: string[];
  confirmationId?: string;
};

export type StatusData = {
  searchId: string;
  version: number;
  status: string;
  allowedActions: string[];
  expiresAt?: string;
  notificationConsent: boolean;
  notificationPreference?: string;
  updatedAt: string;
};

export type MatchCheck = { label: string; met: boolean | null; detail: string };

export type MatchExplanationData = {
  matchId: string;
  searchId: string;
  status: string;
  apartmentType: string;
  areaLabel: string;
  reasons: string[];
  annualTotalMinorUnits: number;
  distanceKm?: number;
  availableFrom?: string;
  rentMinorUnits?: number;
  rentPeriod?: "monthly" | "annual";
  knownUpfrontMinorUnits: number;
  costsComplete: boolean;
  costLines: string[];
  costUnknowns: string[];
  current: boolean;
  checks: MatchCheck[];
};

export type InterestData = {
  matchId: string;
  interestId?: string;
  confirmationId?: string;
  status: string;
};

export type CardActionHandler = (action: HomesGenerativeCardAction, payloadOverride?: Record<string, unknown>) => void;

export { formatNaira };

function CardShell({
  title,
  subtitle,
  children,
  className,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <View className={`gap-3 rounded-xl border border-border bg-surface p-5 ${className ?? ""}`}>
      <View className="gap-1">
        <Text variant="title">{title}</Text>
        {subtitle ? (
          <Text variant="caption" tone="muted">
            {subtitle}
          </Text>
        ) : null}
      </View>
      {children}
    </View>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View className="flex-row items-start justify-between gap-4">
      <Text variant="caption" tone="muted" className="shrink">
        {label}
      </Text>
      <Text variant="caption" className="flex-1 text-right">
        {value}
      </Text>
    </View>
  );
}

function ActionRow({
  actions,
  onAction,
  busy,
}: {
  actions: HomesGenerativeCardAction[];
  onAction: CardActionHandler;
  busy?: boolean;
}) {
  return (
    <View className="mt-1 flex-row flex-wrap gap-2">
      {actions.map((action) => (
        <Button
          key={action.id}
          title={action.label}
          size="sm"
          variant={action.tone === "danger" ? "secondary" : action.tone === "primary" ? "primary" : "secondary"}
          disabled={busy}
          onPress={() => onAction(action)}
        />
      ))}
    </View>
  );
}

/* ------------------------------------------------------------------ */
/* Search criteria                                                     */
/* ------------------------------------------------------------------ */

export function SearchCriteriaCard({
  card,
  data,
  onAction,
  busy,
}: {
  card: HomesGenerativeCard;
  data: SearchCriteriaData;
  onAction: CardActionHandler;
  busy?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [apartmentType, setApartmentType] = useState(data.apartmentType ?? "");
  const [areaLabel, setAreaLabel] = useState(data.areaLabel ?? "");
  const [moveInStart, setMoveInStart] = useState(data.moveInStart ?? "");

  const action = card.actions?.find((item) => item.action.actionType === "homes.search.set_criteria");

  return (
    <CardShell title={card.title} subtitle={card.subtitle}>
      <View className="gap-2">
        <Row label="Apartment type" value={data.apartmentType ?? "Not set"} />
        <Row label="Area" value={data.areaLabel ?? (data.referenceLocationSet ? "Private map pin" : "Not set")} />
        <Row label="Move-in" value={data.moveInStart ? `${data.moveInStart}${data.moveInEnd ? ` to ${data.moveInEnd}` : ""}` : "Not set"} />
        {data.hardRequirements ? <Row label="Must have" value={data.hardRequirements} /> : null}
        {data.preferences ? <Row label="Preferences" value={data.preferences} /> : null}
      </View>

      {data.missingFields.length > 0 ? (
        <View className="flex-row flex-wrap gap-2">
          {data.missingFields.map((field) => (
            <Chip key={field} label={field} size="xs" variant="filled" />
          ))}
        </View>
      ) : null}

      {editing ? (
        <View className="gap-3">
          <TextField label="Apartment type" value={apartmentType} onChangeText={setApartmentType} placeholder="Two-bedroom flat" />
          <TextField label="Area" value={areaLabel} onChangeText={setAreaLabel} placeholder="Gwarinpa, Abuja" />
          <TextField label="Move-in date" value={moveInStart} onChangeText={setMoveInStart} placeholder="2026-09-01" />
          <View className="flex-row gap-2">
            <Button
              title="Save"
              size="sm"
              loading={busy}
              onPress={() => {
                if (!action) return;
                onAction(action, {
                  searchId: data.searchId,
                  apartmentType: apartmentType.trim(),
                  areaLabel: areaLabel.trim(),
                  moveInStart: moveInStart.trim(),
                });
                setEditing(false);
              }}
            />
            <Button title="Cancel" size="sm" variant="secondary" onPress={() => setEditing(false)} />
          </View>
        </View>
      ) : (
        <ActionRow actions={card.actions ?? []} onAction={(item) => (item.action.actionType === "homes.search.set_criteria" ? setEditing(true) : onAction(item))} busy={busy} />
      )}
    </CardShell>
  );
}

/* ------------------------------------------------------------------ */
/* Budget and fees                                                     */
/* ------------------------------------------------------------------ */

export function BudgetCard({ card, data, onAction, busy }: { card: HomesGenerativeCard; data: BudgetData; onAction: CardActionHandler; busy?: boolean }) {
  const [editing, setEditing] = useState(false);
  const [basis, setBasis] = useState<"rent_only" | "rent_plus_disclosed_fees">(data.maxUpfrontMinorUnits ? "rent_plus_disclosed_fees" : data.feeTreatment ?? "rent_only");
  const [amount, setAmount] = useState("");
  const [period, setPeriod] = useState<"monthly" | "annual">(data.maxRentPeriod ?? "annual");
  const [allowIncomplete, setAllowIncomplete] = useState(data.allowIncompleteCosts ?? false);
  const [inputError, setInputError] = useState<string>();
  const [meaningChosen, setMeaningChosen] = useState(!data.unresolvedBudgetMinorUnits);
  const action = card.actions?.find(item => item.action.actionType === "homes.search.set_budget");
  const openEditor = () => {
    const value = data.unresolvedBudgetMinorUnits ?? data.maxUpfrontMinorUnits ?? data.maxRentMinorUnits;
    setAmount(formatMinorUnitsForInput(value));
    setMeaningChosen(!data.unresolvedBudgetMinorUnits); setInputError(undefined); setEditing(true);
  };
  const save = () => {
    const parsed = parseRentToMinorUnits(amount);
    if (!action || parsed === undefined) { setInputError("Budget: enter a positive Naira amount, for example 2m."); return; }
    onAction(action, { searchId: data.searchId, feeTreatment: basis, allowIncompleteCosts: allowIncomplete,
      ...(basis === "rent_only" ? { maxRentMinorUnits: parsed, maxRentPeriod: period } : { maxUpfrontMinorUnits: parsed }) });
    setEditing(false);
  };
  return <CardShell title={card.title} subtitle={card.subtitle}>
    {searchBudgetRows(data).map(row => <Row key={row.label} label={row.label} value={row.value} />)}
    <Text variant="footnote">The most you want to pay for rent and included move-in charges. Separately paid charges stay visible.</Text>
    {data.unresolvedBudgetMinorUnits ? <Text>Does your {formatNaira(data.unresolvedBudgetMinorUnits)} budget mean rent only or Total package?</Text> : null}
    {editing ? <View className="gap-3">
      <Button title="Match using rent only" variant={basis === "rent_only" && meaningChosen ? "primary" : "secondary"} onPress={() => { setBasis("rent_only"); setMeaningChosen(true); }} />
      <Button title="Match using Total package" variant={basis === "rent_plus_disclosed_fees" && meaningChosen ? "primary" : "secondary"} onPress={() => { setBasis("rent_plus_disclosed_fees"); setMeaningChosen(true); }} />
      {meaningChosen ? <>
        <TextField label={basis === "rent_only" ? "Maximum rent (₦)" : "Maximum Total package (₦)"} value={amount} onChangeText={setAmount} />
        {basis === "rent_only" ? <SegmentedControl options={[{ value: "monthly", label: "Monthly" }, { value: "annual", label: "Annual" }]} value={period} onChange={setPeriod} /> : null}
        <Button title={allowIncomplete ? "Selected: Allow possible matches with incomplete costs" : "Allow possible matches with incomplete costs"} variant="secondary" onPress={() => setAllowIncomplete(!allowIncomplete)} />
        {inputError ? <Text accessibilityRole="alert" tone="danger">{inputError}</Text> : null}
        <Button title="Save budget" loading={busy} onPress={save} />
      </> : null}
      <Button title="Cancel" variant="secondary" onPress={() => setEditing(false)} />
    </View> : <ActionRow actions={card.actions ?? []} onAction={item => item.action.actionType === "homes.search.set_budget" ? openEditor() : onAction(item)} busy={busy} />}
  </CardShell>;
}

/* ------------------------------------------------------------------ */
/* Alert consent                                                       */
/* ------------------------------------------------------------------ */

export function AlertConsentCard({
  card,
  data,
  onAction,
  busy,
}: {
  card: HomesGenerativeCard;
  data: AlertConsentData;
  onAction: CardActionHandler;
  busy?: boolean;
}) {
  return (
    <CardShell title={card.title} subtitle={card.subtitle}>
      <Text variant="caption" tone="muted">
        {data.explanation}
      </Text>
      <ActionRow actions={card.actions ?? []} onAction={onAction} busy={busy} />
    </CardShell>
  );
}

/* ------------------------------------------------------------------ */
/* Review and confirm                                                  */
/* ------------------------------------------------------------------ */

export function SearchReviewCard({
  card,
  data,
  onAction,
  busy,
}: {
  card: HomesGenerativeCard;
  data: ReviewData;
  onAction: CardActionHandler;
  busy?: boolean;
}) {
  return (
    <CardShell title={card.title} subtitle={card.subtitle}>
      {data.summary ? (
        <View className="rounded-md bg-surface-muted p-4">
          <Text variant="caption">{data.summary}</Text>
        </View>
      ) : (
        <Text variant="caption" tone="muted">
          {data.missingFields.length > 0
            ? `Still needed: ${data.missingFields.join(", ")}.`
            : "Everything is set. Activating starts ordinary, relevant matching."}
        </Text>
      )}
      <ActionRow actions={card.actions ?? []} onAction={onAction} busy={busy} />
    </CardShell>
  );
}

/* ------------------------------------------------------------------ */
/* Search status controls                                              */
/* ------------------------------------------------------------------ */

const STATUS_TONES: Record<string, "success" | "info" | "primary" | "danger"> = {
  active: "success",
  paused: "info",
  draft: "primary",
  expired: "danger",
  deleted: "danger",
  completed: "info",
};

export function SearchStatusCard({
  card,
  data,
  onAction,
  busy,
}: {
  card: HomesGenerativeCard;
  data: StatusData;
  onAction: CardActionHandler;
  busy?: boolean;
}) {
  return (
    <CardShell title={card.title} subtitle={card.subtitle}>
      <View className="flex-row items-center gap-2">
        <Icon name={data.status === "active" ? "success" : "clock"} size={20} tone={STATUS_TONES[data.status] === "danger" ? "danger" : STATUS_TONES[data.status] === "success" ? "success" : "muted"} />
        <Text variant="caption" tone="muted">
          {data.notificationConsent ? "Alerts on" : "Alerts off"}
          {data.expiresAt ? ` · expires ${data.expiresAt.slice(0, 10)}` : ""}
        </Text>
      </View>
      <ActionRow actions={card.actions ?? []} onAction={onAction} busy={busy} />
    </CardShell>
  );
}

/* ------------------------------------------------------------------ */
/* Match explanation                                                   */
/* ------------------------------------------------------------------ */

export function MatchExplanationCard({
  card,
  data,
  onAction,
  busy,
}: {
  card: HomesGenerativeCard;
  data: MatchExplanationData;
  onAction: CardActionHandler;
  busy?: boolean;
}) {
  return (
    <CardShell title={card.title} subtitle={card.subtitle}>
      <View className="gap-2">
        <Row label="Area" value={data.areaLabel} />
        <Row label="Annual rent" value={formatNaira(data.annualTotalMinorUnits)} />
        <Row label={data.costsComplete ? "Total package" : "Total package not confirmed"} value={`${formatNaira(data.knownUpfrontMinorUnits)}${data.costsComplete ? "" : " (incomplete)"}`} />
        {data.availableFrom ? <Row label="Available from" value={data.availableFrom} /> : null}
        {data.distanceKm !== undefined ? <Row label="Distance" value={`${data.distanceKm.toFixed(1)} km straight-line`} /> : null}
      </View>

      <View className="gap-2">
        {data.checks.map((check) => (
          <View key={check.label} className="flex-row items-start gap-2">
            <Icon name={check.met === true ? "success" : check.met === false ? "error" : "help"} size={18} tone={check.met === true ? "success" : check.met === false ? "danger" : "subtle"} />
            <View className="flex-1">
              <Text variant="caption">{check.label}</Text>
              <Text variant="footnote" tone="muted">
                {check.detail}
              </Text>
            </View>
          </View>
        ))}
      </View>

      {data.costUnknowns.length > 0 ? (
        <Text variant="footnote" tone="muted">
          Not confirmed yet: {data.costUnknowns.join(", ")}.
        </Text>
      ) : null}

      <ActionRow actions={card.actions ?? []} onAction={onAction} busy={busy} />
    </CardShell>
  );
}

/* ------------------------------------------------------------------ */
/* Interest confirmation                                               */
/* ------------------------------------------------------------------ */

export function InterestConfirmCard({
  card,
  data,
  onAction,
  busy,
}: {
  card: HomesGenerativeCard;
  data: InterestData;
  onAction: CardActionHandler;
  busy?: boolean;
}) {
  return (
    <CardShell title={card.title} subtitle={card.subtitle}>
      <Text variant="caption" tone="muted">
        Your contact details are shared only if the person who listed this apartment also agrees.
      </Text>
      <ActionRow actions={card.actions ?? []} onAction={onAction} busy={busy} />
    </CardShell>
  );
}

/* ------------------------------------------------------------------ */
/* Extension cards from other lanes                                    */
/* ------------------------------------------------------------------ */

export function ExtensionCard({
  card,
  onAction,
  busy,
}: {
  card: HomesGenerativeCard;
  onAction: CardActionHandler;
  busy?: boolean;
}) {
  return (
    <CardShell title={card.title} subtitle={card.subtitle}>
      <Text variant="caption" tone="muted">This part of Neo is unavailable right now.</Text>
    </CardShell>
  );
}

/* ------------------------------------------------------------------ */
/* Screen host                                                         */
/* ------------------------------------------------------------------ */

type ExtensionProps = { card: HomesGenerativeCard; onAction: CardActionHandler; busy?: boolean };
const extensions: Partial<Record<HomesGenerativeCardType, ComponentType<ExtensionProps>>> = {};
export function registerGenerativeCardExtension(type: HomesGenerativeCardType, schema: z.ZodType, component: ComponentType<ExtensionProps>, actionTypes: string[] = []) {
  registerGenerativePayload(type, schema, actionTypes);
  extensions[type] = component;
}

export function GenerativeCardView({
  card,
  onAction,
  busy,
}: {
  card: HomesGenerativeCard;
  onAction: CardActionHandler;
  busy?: boolean;
}) {
  const validated = parseGenerativeCard(card);
  if (!validated) return <Text tone="danger">Neo could not read this card. Refresh to try again.</Text>;
  card = validated;
  const Extension = extensions[card.type];
  if (Extension) return <Extension card={card} onAction={onAction} busy={busy} />;
  switch (card.type) {
    case "search_criteria_card":
      return <SearchCriteriaCard card={card} data={card.data as SearchCriteriaData} onAction={onAction} busy={busy} />;
    case "budget_rent_fee_card":
      return <BudgetCard card={card} data={card.data as BudgetData} onAction={onAction} busy={busy} />;
    case "alert_consent_card":
      return <AlertConsentCard card={card} data={card.data as AlertConsentData} onAction={onAction} busy={busy} />;
    case "search_review_confirm_card":
      return <SearchReviewCard card={card} data={card.data as ReviewData} onAction={onAction} busy={busy} />;
    case "search_status_controls_card":
      return <SearchStatusCard card={card} data={card.data as StatusData} onAction={onAction} busy={busy} />;
    case "match_explanation_card":
      return <MatchExplanationCard card={card} data={card.data as MatchExplanationData} onAction={onAction} busy={busy} />;
    case "interest_confirm_card":
      return <InterestConfirmCard card={card} data={card.data as InterestData} onAction={onAction} busy={busy} />;
    default:
      return <ExtensionCard card={card} onAction={onAction} busy={busy} />;
  }
}

export function GenerativeScreenView({
  screen,
  onAction,
  busy,
}: {
  screen: HomesGenerativeScreen;
  onAction: CardActionHandler;
  busy?: boolean;
}) {
  return (
    <View className="gap-4">
      {screen.state && screen.state !== "ready" && screen.stateMessage ? <Text tone={screen.state === "error" ? "danger" : "muted"}>{screen.stateMessage}</Text> : null}
      {screen.cards.map((card) => (
        <GenerativeCardView key={`${card.id}:${card.version ?? 0}`} card={card} onAction={onAction} busy={busy} />
      ))}
    </View>
  );
}
