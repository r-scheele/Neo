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

export function formatNaira(minorUnits: number): string {
  return `₦${(minorUnits / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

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

export function BudgetCard({
  card,
  data,
  onAction,
  busy,
}: {
  card: HomesGenerativeCard;
  data: BudgetData;
  onAction: CardActionHandler;
  busy?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [upfront, setUpfront] = useState(data.maxUpfrontMinorUnits ? String(data.maxUpfrontMinorUnits / 100) : "");
  const [inputError, setInputError] = useState<string>();
  const [amount, setAmount] = useState(data.maxRentMinorUnits ? String(data.maxRentMinorUnits / 100) : "");
  const [period, setPeriod] = useState<"monthly" | "annual">(data.maxRentPeriod ?? "annual");
  const [fees, setFees] = useState<"rent_only" | "rent_plus_disclosed_fees">(data.feeTreatment ?? "rent_only");

  const action = card.actions?.find((item) => item.action.actionType === "homes.search.set_budget");

  const save = () => {
    const rentText = amount.replace(/,/g, "").trim();
    const upfrontText = upfront.replace(/,/g, "").trim();
    const parsed = Number(rentText);
    const upfrontValue = upfrontText ? Number(upfrontText) : undefined;
    if (!action) return;
    if (!/^\d+(?:\.\d{1,2})?$/.test(rentText) || !Number.isSafeInteger(Math.round(parsed * 100)) || parsed <= 0 || (upfrontValue !== undefined && (!/^\d+(?:\.\d{1,2})?$/.test(upfrontText) || !Number.isSafeInteger(Math.round(upfrontValue * 100)) || upfrontValue <= 0))) { setInputError("Enter a positive amount with up to two decimal places."); return; }
    setInputError(undefined);
    onAction(action, {
      searchId: data.searchId,
      maxRentMinorUnits: Math.round(parsed * 100),
      maxRentPeriod: period,
      feeTreatment: fees,
      ...(upfrontValue !== undefined ? { maxUpfrontMinorUnits: Math.round(upfrontValue * 100) } : {}),
    });
    setEditing(false);
  };

  return (
    <CardShell title={card.title} subtitle={card.subtitle}>
      <View className="gap-2">
        <Row label="Rent limit" value={data.maxRentMinorUnits ? `${formatNaira(data.maxRentMinorUnits)} ${data.maxRentPeriod ?? ""}` : "Not set"} />
        <Row label="Upfront cash limit" value={data.maxUpfrontMinorUnits ? formatNaira(data.maxUpfrontMinorUnits) : "Not set"} />
        <Row
          label="Fees"
          value={
            data.feeTreatment === "rent_plus_disclosed_fees"
              ? "Rent limit includes disclosed fees"
              : data.feeTreatment === "rent_only"
                ? "Rent limit only; fees are separate"
                : "Not chosen yet"
          }
        />
        {data.unresolvedBudgetMinorUnits ? <Row label="Needs a meaning" value={formatNaira(data.unresolvedBudgetMinorUnits)} /> : null}
      </View>

      {data.budgetQuestion ? (
        <Text variant="caption" tone="info">
          {data.budgetQuestion}
        </Text>
      ) : null}

      {editing ? (
        <View className="gap-3">
          <TextField label="Maximum rent (₦)" value={amount} onChangeText={setAmount} keyboardType="number-pad" placeholder="4000000" />
          <TextField label="Maximum upfront cash (₦, optional)" value={upfront} onChangeText={setUpfront} keyboardType="number-pad" />
          {inputError ? <Text tone="danger">{inputError}</Text> : null}
          <SegmentedControl
            options={[
              { value: "monthly", label: "Monthly" },
              { value: "annual", label: "Annual" },
            ]}
            value={period}
            onChange={setPeriod}
          />
          <SegmentedControl
            options={[
              { value: "rent_only", label: "Rent only" },
              { value: "rent_plus_disclosed_fees", label: "With fees" },
            ]}
            value={fees}
            onChange={setFees}
          />
          <View className="flex-row gap-2">
            <Button title="Save" size="sm" loading={busy} onPress={save} />
            <Button title="Cancel" size="sm" variant="secondary" onPress={() => setEditing(false)} />
          </View>
        </View>
      ) : (
        <ActionRow actions={card.actions ?? []} onAction={(item) => (item.action.actionType === "homes.search.set_budget" ? setEditing(true) : onAction(item))} busy={busy} />
      )}
    </CardShell>
  );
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
        <Row label="Annual cost" value={formatNaira(data.annualTotalMinorUnits)} />
        <Row label="Upfront" value={`${formatNaira(data.knownUpfrontMinorUnits)}${data.costsComplete ? "" : " (incomplete)"}`} />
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
        Your contact details are shared only if the person moving out also agrees.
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
