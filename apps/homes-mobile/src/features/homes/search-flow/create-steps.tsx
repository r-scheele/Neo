import { formatMinorUnitsForInput } from "@/features/homes/listings/format";
import { ScrollView, View } from "react-native";

import { ListGroup, ListRow, Pill } from "@/components/homes/handoff";
import { Button, Icon, Skeleton, Text, Toggle, type IconName } from "@/components/ui";
import type { AlertConsentData, BudgetData, SearchCriteriaData } from "@/features/homes/search-agent/cards";

import {
  formatDateRange,
  formatNaira,
  formatRentPeriodWord,
  searchBudgetRows,
} from "./format";
import {
  BottomBar,
  Card,
  Field,
  HandoffChip,
  NavBack,
  Notice,
  PageHeading,
  RowsCard,
  Segments,
  TextAction,
  type InfoRowData,
} from "./ui";
export type CaptureState = "idle" | "capturing" | "captured" | "unavailable";

export type CapturedChip = { icon: IconName; label: string };

export type DetailValues = {
  apartmentType: string;
  areaLabel: string;
  moveInStart: string;
  maxRent: string;
  maxRentPeriod: "monthly" | "annual";
  maxUpfront: string;
  feeTreatment: "rent_only" | "rent_plus_disclosed_fees";
  budgetMeaningConfirmed?: boolean;
  allowIncompleteCosts?: boolean;
};

const FEES_LABEL: Record<DetailValues["feeTreatment"], string> = {
  rent_only: "Rent only",
  rent_plus_disclosed_fees: "Total package",
};

/* ------------------------------------------------------------------ */
/* Describe                                                            */
/* ------------------------------------------------------------------ */

export function DescribeStep({
  description,
  onChangeDescription,
  captureState,
  chips,
  error,
  notice,
  unavailableMessage,
  onUseDescription,
  onFillDetails,
  onReview,
  onDismissError,
  onDismissNotice,
  onBack,
}: {
  description: string;
  onChangeDescription: (value: string) => void;
  captureState: CaptureState;
  chips: CapturedChip[];
  error?: string;
  notice?: string;
  unavailableMessage?: string;
  onUseDescription: () => void;
  onFillDetails: () => void;
  onReview: () => void;
  onDismissError: () => void;
  onDismissNotice: () => void;
  onBack: () => void;
}) {
  const capturing = captureState === "capturing";
  const unavailable = captureState === "unavailable";
  const captured = captureState === "captured";
  const empty = description.trim().length === 0;

  return (
    <ScrollView
      className="flex-1 bg-surface"
      contentContainerClassName="gap-5 px-5 pt-2 pb-10"
      keyboardShouldPersistTaps="handled"
    >
      <View className="flex-row">
        <NavBack onPress={onBack} />
      </View>

      {error ? <Notice tone="danger" message={error} onDismiss={onDismissError} /> : null}
      {unavailable ? (
        <Notice tone="info" title="Capture unavailable" message={unavailableMessage} onDismiss={onDismissNotice} />
      ) : null}
      {notice && !unavailable ? <Notice tone="info" message={notice} onDismiss={onDismissNotice} /> : null}

      <PageHeading
        eyebrow="New search"
        title="Describe your ideal apartment"
        description="In your own words. Neo will turn it into details you can review."
      />

      <Field
        value={description}
        onChangeText={onChangeDescription}
        placeholder="Two-bedroom flat around Gwarinpa, nothing pass ₦4m a year"
        multiline
        disabled={capturing}
        accessibilityLabel="Describe your ideal apartment"
        maxLength={600}
      />

      {capturing ? (
        <Card variant="lavender" className="gap-3.5">
          <View className="flex-row items-center gap-2.5">
            <Skeleton className="size-5 rounded-full" />
            <Skeleton className="h-3.5 w-3/5 rounded-sm" />
          </View>
          <View className="flex-row flex-wrap gap-2">
            <Skeleton className="h-11 rounded-sm" style={{ width: 96 }} />
            <Skeleton className="h-11 rounded-sm" style={{ width: 88 }} />
            <Skeleton className="h-11 rounded-sm" style={{ width: 132 }} />
            <Skeleton className="h-11 rounded-sm" style={{ width: 110 }} />
          </View>
        </Card>
      ) : captured ? (
        <Card variant="lavender" className="gap-4">
          <View className="flex-row items-start gap-2.5">
            <Icon name="success" size={20} tone="ink" />
            <Text variant="caption" className="flex-1">
              Captured by Neo. Review the details before activation.
            </Text>
          </View>
          <View className="flex-row flex-wrap gap-2.5">
            {chips.map((chip) => (
              <HandoffChip key={chip.label} icon={chip.icon} label={chip.label} onPress={onFillDetails} />
            ))}
          </View>
          <Button title="Review search" trailingIcon="arrowRight" onPress={onReview} />
        </Card>
      ) : null}

      <View className="gap-3 pt-1">
        {unavailable ? (
          <>
            <Button title="Fill in the details" trailingIcon="arrowRight" onPress={onFillDetails} />
            <Button title="Use this description" variant="secondary" disabled onPress={onUseDescription} />
          </>
        ) : (
          <>
            <Button
              title="Use this description"
              loading={capturing}
              disabled={empty || capturing}
              onPress={onUseDescription}
            />
            <Button title="Fill in the details" variant="secondary" onPress={onFillDetails} />
          </>
        )}
      </View>
    </ScrollView>
  );
}

export function capturedChips(criteria?: SearchCriteriaData, budget?: BudgetData): CapturedChip[] {
  const chips: CapturedChip[] = [];
  if (criteria?.apartmentType) chips.push({ icon: "home", label: criteria.apartmentType });
  if (criteria?.areaLabel) chips.push({ icon: "marker", label: criteria.areaLabel });
  if (criteria?.hardRequirements) chips.push({ icon: "home", label: criteria.hardRequirements });
  if (criteria?.preferences) chips.push({ icon: "marker", label: criteria.preferences });
  if (budget?.unresolvedBudgetMinorUnits) {
    chips.push({ icon: "card", label: `${formatNaira(budget.unresolvedBudgetMinorUnits)}, meaning to confirm` });
  } else if (budget?.maxRentMinorUnits) {
    const period = formatRentPeriodWord(budget.maxRentPeriod);
    chips.push({
      icon: "card",
      label: `${formatNaira(budget.maxRentMinorUnits)}${period ? ` ${period}` : ""}`,
    });
  } else if (budget?.maxUpfrontMinorUnits) {
    chips.push({ icon: "card", label: formatNaira(budget.maxUpfrontMinorUnits) });
  }
  const moveIn = formatDateRange(criteria?.moveInStart, criteria?.moveInEnd);
  chips.push({ icon: "calendar", label: moveIn ?? "Move-in" });
  return chips;
}

/* ------------------------------------------------------------------ */
/* Details                                                             */
/* ------------------------------------------------------------------ */

export function detailValuesFrom(criteria?: SearchCriteriaData, budget?: BudgetData): DetailValues {
  return {
    apartmentType: criteria?.apartmentType ?? "",
    areaLabel: criteria?.areaLabel ?? "",
    moveInStart: criteria?.moveInStart ?? "",
    maxRent: budget?.unresolvedBudgetMinorUnits ? formatMinorUnitsForInput(budget.unresolvedBudgetMinorUnits) : budget?.maxRentMinorUnits ? formatMinorUnitsForInput(budget.maxRentMinorUnits) : "",
    maxRentPeriod: budget?.maxRentPeriod ?? "annual",
    maxUpfront: !budget?.unresolvedBudgetMinorUnits && budget?.maxUpfrontMinorUnits ? formatMinorUnitsForInput(budget.maxUpfrontMinorUnits) : "",
    feeTreatment: budget?.unresolvedBudgetMinorUnits ? "rent_only" : budget?.maxUpfrontMinorUnits ? "rent_plus_disclosed_fees" : budget?.feeTreatment ?? "rent_only",
    budgetMeaningConfirmed: !budget?.unresolvedBudgetMinorUnits,
    allowIncompleteCosts: budget?.allowIncompleteCosts ?? false,
  };
}

export function DetailsStep({
  values,
  onChange,
  onSave,
  onBack,
  onOpenLocation,
  saving,
  saved,
  onDismissSaved,
  invalidRent,
  rentMessage,
  invalidUpfront,
  upfrontMessage,
  feeChanged,
  error,
  onDismissError,
  areaLabel,
  locationDisabled,
}: {
  values: DetailValues;
  onChange: (patch: Partial<DetailValues>) => void;
  onSave: () => void;
  onBack: () => void;
  onOpenLocation: () => void;
  saving: boolean;
  saved: boolean;
  onDismissSaved: () => void;
  invalidRent: boolean;
  rentMessage?: string;
  invalidUpfront: boolean;
  upfrontMessage?: string;
  feeChanged: boolean;
  error?: string;
  onDismissError: () => void;
  areaLabel: string;
  locationDisabled: boolean;
}) {
  const dirty = Boolean(
    feeChanged ||
      values.apartmentType.trim() ||
      values.areaLabel.trim() ||
      values.moveInStart.trim() ||
      values.maxRent.trim() ||
      values.maxUpfront.trim(),
  );
  const selectedMeaning = values.budgetMeaningConfirmed === false ? undefined : values.feeTreatment;
  const chooseMeaning = (feeTreatment: DetailValues["feeTreatment"]) => onChange({ feeTreatment, budgetMeaningConfirmed: true,
    maxRent: feeTreatment === "rent_only" ? values.maxRent || values.maxUpfront : "",
    maxUpfront: feeTreatment === "rent_plus_disclosed_fees" ? values.maxUpfront || values.maxRent : "" });

  return (
    <View className="flex-1 bg-surface">
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-2 pb-10"
        keyboardShouldPersistTaps="handled"
      >
        <View className="flex-row">
          <NavBack onPress={onBack} />
        </View>

        {saved ? <Notice tone="success" title="Saved" onDismiss={onDismissSaved} /> : null}
        {error ? <Notice tone="danger" message={error} onDismiss={onDismissError} /> : null}

        <PageHeading title="What you are looking for" />

        <View className="gap-5">
          <Field
            label="Apartment type"
            value={values.apartmentType}
            onChangeText={(apartmentType) => onChange({ apartmentType })}
            placeholder="2 bedroom"
            icon="home"
            disabled={saving}
          />
          <Field
            label="Area"
            value={values.areaLabel}
            onChangeText={(areaLabelValue) => onChange({ areaLabel: areaLabelValue })}
            placeholder="Gwarinpa, Abuja"
            icon="marker"
            disabled={saving}
          />
          <Field
            label="Move-in date"
            value={values.moveInStart}
            onChangeText={(moveInStart) => onChange({ moveInStart })}
            placeholder="2026-10-21"
            icon="calendar"
            disabled={saving}
          />
        </View>

        <Text variant="title" accessibilityRole="header">
          Budget and fees
        </Text>

        <View className="gap-5">
          {values.budgetMeaningConfirmed === false ? <Text>Does your captured budget mean rent only or Total package? You do not need to type the amount again.</Text> : null}
          <View accessibilityRole="radiogroup" accessibilityLabel="Match using" className="gap-3">
            <Text variant="label">Match using</Text>
            <Button title="Rent only" accessibilityLabel="Match using rent only" accessibilityRole="radio" accessibilityState={{ checked: selectedMeaning === "rent_only", disabled: saving }}
              variant={selectedMeaning === "rent_only" ? "primary" : "secondary"} icon={selectedMeaning === "rent_only" ? <Text>✓</Text> : undefined}
              onPress={() => chooseMeaning("rent_only")} disabled={saving} />
            <Button title="Total package" accessibilityLabel="Match using Total package" accessibilityRole="radio" accessibilityState={{ checked: selectedMeaning === "rent_plus_disclosed_fees", disabled: saving }}
              variant={selectedMeaning === "rent_plus_disclosed_fees" ? "primary" : "secondary"} icon={selectedMeaning === "rent_plus_disclosed_fees" ? <Text>✓</Text> : undefined}
              onPress={() => chooseMeaning("rent_plus_disclosed_fees")} disabled={saving} />
          </View>
          {values.feeTreatment === "rent_only" ? <><Field
            label="Maximum rent"
            value={values.maxRent}
            onChangeText={(maxRent) => onChange({ maxRent })}
            placeholder="4,000,000"
            prefix="₦"
            keyboardType="number-pad"
            invalid={invalidRent}
            message={rentMessage}
            disabled={saving || values.budgetMeaningConfirmed === false}
          />
          <Segments
            options={[
              { value: "monthly", label: "Monthly" },
              { value: "annual", label: "Annual" },
            ]}
            value={values.maxRentPeriod}
            onChange={(maxRentPeriod) => onChange({ maxRentPeriod })}
            disabled={saving || values.budgetMeaningConfirmed === false}
          />
          </> : <><Text>The most you want to pay for rent and included move-in charges. Charges paid separately stay visible.</Text>
          <Field
            label="Maximum Total package"
            value={values.maxUpfront}
            onChangeText={(maxUpfront) => onChange({ maxUpfront })}
            placeholder="1,000,000"
            prefix="₦"
            keyboardType="number-pad"
            invalid={invalidUpfront}
            message={upfrontMessage}
            disabled={saving || values.budgetMeaningConfirmed === false}
          />
          </>}
          <TextAction title={values.allowIncompleteCosts ? "Selected: Allow possible matches with incomplete costs" : "Allow possible matches with incomplete costs"} onPress={() => onChange({ allowIncompleteCosts: !values.allowIncompleteCosts })} />

        </View>

        <ListGroup>
          <ListRow
            icon="map"
            title="Location and distance"
            subtitle={areaLabel}
            first
            onPress={locationDisabled ? undefined : onOpenLocation}
          />
        </ListGroup>
      </ScrollView>

      <BottomBar>
        <Button title="Save" loading={saving} disabled={saving || !dirty || values.budgetMeaningConfirmed === false} onPress={onSave} />
      </BottomBar>
    </View>
  );
}

/* ------------------------------------------------------------------ */
/* Review                                                              */
/* ------------------------------------------------------------------ */

export function reviewRows(
  criteria: SearchCriteriaData | undefined,
  budget: BudgetData | undefined,
): InfoRowData[] {
  const missing = new Set(criteria?.missingFields ?? []);
  const moveIn = formatDateRange(criteria?.moveInStart, criteria?.moveInEnd);
  return [
    {
      icon: "home",
      label: "Apartment type",
      value: criteria?.apartmentType ?? "Not set",
      missing: missing.has("apartment type"),
    },
    {
      icon: "marker",
      label: "Area",
      value: criteria?.areaLabel ?? (criteria?.referenceLocationSet ? "Private reference pin" : "Not set"),
      missing: missing.has("desired area or reference location"),
    },
    {
      icon: "calendar",
      label: "Move-in",
      value: moveIn ?? "Not set",
      missing: missing.has("move-in date"),
    },
    ...(criteria?.hardRequirements ? [{ icon: "home" as const, label: "Must-haves", value: criteria.hardRequirements }] : []),
    ...(criteria?.preferences ? [{ icon: "marker" as const, label: "Preferences", value: criteria.preferences }] : []),
    ...searchBudgetRows(budget).map(row => ({ icon: "card" as const, ...row, missing: missing.has("maximum rent") })),
    {
      icon: "policy",
      label: "Match using",
      value: budget?.feeTreatment ? FEES_LABEL[budget.feeTreatment] : "Not chosen yet",
    },
  ];
}

export function ReviewStep({
  criteria,
  budget,
  alert,
  active,
  activating,
  onActivate,
  onEditDetails,
  onToggleAlerts,
  onChangePreference,
  error,
  notice,
  onDismissError,
  onDismissNotice,
  onBack,
}: {
  criteria?: SearchCriteriaData;
  budget?: BudgetData;
  alert?: AlertConsentData;
  active: boolean;
  activating: boolean;
  onActivate: () => void;
  onEditDetails: () => void;
  onToggleAlerts: (consent: boolean) => void;
  onChangePreference: (preference: "standard" | "instant") => void;
  error?: string;
  notice?: string;
  onDismissError: () => void;
  onDismissNotice: () => void;
  onBack: () => void;
}) {
  const rows = reviewRows(criteria, budget);
  // Notification consent is shown in the Match alerts card below, with its own
  // switch, so it is not counted as a missing row that blocks the button.
  const missing = (criteria?.missingFields ?? []).filter((field) => field !== "notification consent").length;
  const alertsOn = !!alert?.consent;
  const preference = alert?.preference ?? "standard";

  return (
    <View className="flex-1 bg-surface">
      <ScrollView className="flex-1" contentContainerClassName="gap-5 px-5 pt-2 pb-10">
        <View className="flex-row">
          <NavBack onPress={onBack} />
        </View>

        {error ? <Notice tone="danger" message={error} onDismiss={onDismissError} /> : null}
        {notice ? <Notice tone="success" message={notice} onDismiss={onDismissNotice} /> : null}

        <PageHeading title="Review your search" />

        {active ? <View className="flex-row"><Pill label="Active" tone="success" icon="success" /></View> : null}

        <RowsCard rows={rows} />
        <View className="flex-row">
          <TextAction title="Edit details" onPress={onEditDetails} />
        </View>

        <Card>
          <View className="flex-row items-center justify-between gap-4">
            <Text variant="label" className="font-jakarta-semibold">
              Match alerts
            </Text>
            <Toggle
              value={alertsOn}
              onValueChange={onToggleAlerts}
              disabled={!alert}
              accessibilityLabel="Match alerts"
            />
          </View>
          <Segments
            className="mt-4"
            options={[
              { value: "standard", label: "Standard" },
              { value: "instant", label: "Instant" },
            ]}
            value={preference}
            onChange={onChangePreference}
            disabled={!alertsOn || !alert}
          />
        </Card>
      </ScrollView>

      <BottomBar>
        <Button
          title="Activate search"
          loading={activating}
          disabled={active || activating || missing > 0}
          onPress={onActivate}
        />
        <Text variant="footnote" tone="muted" className="mt-3 text-center">
          Activating starts ordinary, relevant matching. You can pause or delete any time.
        </Text>
      </BottomBar>
    </View>
  );
}
