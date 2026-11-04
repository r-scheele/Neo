import { RentalCostBreakdownView } from "@/features/homes/rental-costs/cost-breakdown";
import { ScrollView, View } from "react-native";

import { Pill } from "@/components/homes/handoff";
import { Button, Icon, Text } from "@/components/ui";
import type { HomesConnectionListingSummary, HomesConnectionRequestStatus } from "@/features/homes/connections/types";

import { formatNaira, formatRentPeriodWord, formatReviewTime } from "./format";
import {
  BottomBar,
  Card,
  NavBack,
  Notice,
  PageHeading,
  SectionLabel,
  Sheet,
  TextAction,
  Tile,
  Timeline,
  type TimelineStep,
} from "./ui";

function ListingLine({ listing, size = 56 }: { listing: HomesConnectionListingSummary | null; size?: number }) {
  const title = listing
    ? `${listing.apartmentType ?? "Apartment"} · ${listing.areaLabel ?? "Area shared privately"}`
    : "This apartment";
  const rent = listing?.rentMinorUnits
    ? `${formatNaira(listing.rentMinorUnits)}${listing.rentPeriod ? ` ${formatRentPeriodWord(listing.rentPeriod)}` : ""}`
    : "Rent not confirmed";
  return (
    <View className="flex-row items-center gap-3.5">
      <View className="items-center justify-center rounded-md bg-surface-muted" style={{ width: size, height: size }}>
        <Icon name="listings" size={22} tone="subtle" />
      </View>
      <View className="min-w-0 flex-1">
        <Text variant="label" className="font-jakarta-semibold" numberOfLines={2}>{title}</Text>
        <Text variant="caption" tone="muted" className="mt-1 tabular-nums">{rent}</Text>
        {listing ? (
          <Text variant="footnote" tone="muted" className="mt-0.5">
            {listing.upfront.complete ? `Total package: ${formatNaira(listing.upfront.knownMinorUnits)}` : `Total package not confirmed. Known charges: ${formatNaira(listing.upfront.knownMinorUnits)}`}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

/* ------------------------------------------------------------------ */
/* Confirmation sheet                                                  */
/* ------------------------------------------------------------------ */

export function InterestConfirmSheet({
  listing,
  expiresAt,
  busy,
  expired,
  error,
  onDismissError,
  onSend,
  onReviewAgain,
  onNotNow,
}: {
  listing: HomesConnectionListingSummary | null;
  expiresAt: string | null;
  busy: boolean;
  expired: boolean;
  error?: string;
  onDismissError: () => void;
  onSend: () => void;
  onReviewAgain: () => void;
  onNotNow: () => void;
}) {
  const openUntil = formatReviewTime(expiresAt);
  return (
    <Sheet>
      <Text variant="title" accessibilityRole="header">Send interest?</Text>

      {error ? <Notice tone="danger" message={error} onDismiss={onDismissError} className="mt-4" /> : null}

      <Card variant="muted" className="mt-4" style={{ padding: 16 }}>
        <ListingLine listing={listing} />
      </Card>

      {listing?.rentalCosts ? <ScrollView className="mt-4 max-h-96"><RentalCostBreakdownView costs={listing.rentalCosts} thankYou={listing.moverThankYou} /></ScrollView> : <Text>Total package not confirmed. Review all disclosed charges with the lister.</Text>}
      <View className="mt-5">
        <SectionLabel>What you are agreeing to</SectionLabel>
        <View className="mt-2 gap-2">
          <View className="flex-row items-start gap-2.5">
            <View className="mt-2 size-1.5 rounded-full bg-ink" />
            <Text className="flex-1">Sending interest shares your contact details only if the person who listed this apartment agrees in return.</Text>
          </View>
          <View className="flex-row items-start gap-2.5">
            <View className="mt-2 size-1.5 rounded-full bg-ink" />
            <Text className="flex-1">Contact details are shared only after both people agree.</Text>
          </View>
        </View>
      </View>

      <View className="mt-4 flex-row items-center gap-2">
        {expired ? (
          <Pill label="Expired" tone="neutral" icon="clock" />
        ) : (
          <View className="flex-row items-center gap-2">
            <Icon name="clock" size={16} tone="ink" />
            <Text variant="caption">{openUntil ? `This review is open until ${openUntil}.` : "This review is open until it expires."}</Text>
          </View>
        )}
      </View>

      <View className="mt-5 gap-3">
        {expired ? (
          <>
            <Button title="Review again" onPress={onReviewAgain} />
            <Button title="Not now" variant="secondary" onPress={onNotNow} />
          </>
        ) : (
          <>
            <Button title="Send interest" loading={busy} disabled={busy} onPress={onSend} />
            <Button title="Not now" variant="secondary" disabled={busy} onPress={onNotNow} />
          </>
        )}
      </View>
    </Sheet>
  );
}

/* ------------------------------------------------------------------ */
/* Status                                                              */
/* ------------------------------------------------------------------ */

const STATUS: Record<
  HomesConnectionRequestStatus,
  { label: string; tone: "success" | "info" | "danger" | "neutral"; icon: "success" | "clock" | "close" | "warning" }
> = {
  awaiting_confirmation: { label: "Sent", tone: "info", icon: "clock" },
  awaiting_approval: { label: "Awaiting approval", tone: "info", icon: "clock" },
  introduced: { label: "Introduced", tone: "success", icon: "success" },
  declined: { label: "Declined", tone: "danger", icon: "close" },
  withdrawn: { label: "Withdrawn", tone: "neutral", icon: "clock" },
  expired: { label: "Expired", tone: "neutral", icon: "clock" },
};

function stepsFor(status: HomesConnectionRequestStatus, justSent: boolean): TimelineStep[] {
  if (justSent) {
    return [
      { label: "Sent", state: "current", note: "Now" },
      { label: "Awaiting approval", state: "future" },
      { label: "Introduction", state: "future" },
    ];
  }
  switch (status) {
    case "awaiting_confirmation":
    case "awaiting_approval":
      return [
        { label: "Sent", state: "done" },
        { label: "Awaiting approval", state: "current", note: "Now" },
        { label: "Introduction", state: "future" },
      ];
    case "introduced":
      return [
        { label: "Sent", state: "done" },
        { label: "Awaiting approval", state: "done" },
        { label: "Introduction", state: "done" },
      ];
    case "declined":
    case "expired":
      return [
        { label: "Sent", state: "done" },
        { label: "Awaiting approval", state: "done" },
        { label: "Introduction", state: "future" },
      ];
    case "withdrawn":
      return [
        { label: "Sent", state: "done" },
        { label: "Awaiting approval", state: "future" },
        { label: "Introduction", state: "future" },
      ];
  }
}

export function InterestStatusScreen({
  status,
  justSent,
  listing,
  busy,
  error,
  onDismissError,
  onWithdraw,
  onBackToRequests,
  onOpenContact,
  onBack,
}: {
  status: HomesConnectionRequestStatus;
  justSent: boolean;
  listing: HomesConnectionListingSummary | null;
  busy: boolean;
  error?: string;
  onDismissError: () => void;
  onWithdraw: () => void;
  onBackToRequests: () => void;
  onOpenContact: () => void;
  onBack: () => void;
}) {
  const view = justSent ? { label: "Sent", tone: "info" as const, icon: "clock" as const } : STATUS[status];
  const waiting = status === "awaiting_confirmation" || status === "awaiting_approval";
  const successTile = status === "introduced" || waiting || justSent;
  const body = waiting || justSent
    ? "Your interest was sent. The person who listed this apartment has to agree before contact details are shared."
    : null;

  return (
    <View className="flex-1 bg-surface">
      <ScrollView className="flex-1" contentContainerClassName="gap-6 px-5 pt-2 pb-10">
        <View className="flex-row">
          <NavBack onPress={onBack} />
        </View>

        {error ? <Notice tone="danger" message={error} onDismiss={onDismissError} /> : null}

        <View className="gap-3">
          <Tile icon={successTile ? "success" : "clock"} tone={successTile ? "success" : "muted"} />
          <PageHeading title="Request sent" />
          <View className="flex-row">
            <Pill label={view.label} tone={view.tone} icon={view.icon} />
          </View>
          {body ? <Text tone="muted">{body}</Text> : null}
        </View>

        {status === "introduced" ? (
          <Card variant="lavender" className="gap-4">
            <View className="flex-row items-center gap-3">
              <View className="size-11 items-center justify-center rounded-full bg-lavender-muted">
                <Icon name="person" size={20} tone="ink" />
              </View>
              <Text className="flex-1">Both of you agreed to share contact.</Text>
            </View>
            <Button title="WhatsApp" icon={<Icon name="chat" size={20} tone="ink" />} onPress={onOpenContact} />
          </Card>
        ) : null}

        <Card>
          <Timeline steps={stepsFor(status, justSent)} />
        </Card>

        <Card style={{ padding: 16 }}>
          <ListingLine listing={listing} size={64} />
        </Card>
      </ScrollView>

      <BottomBar>
        <View className="gap-2">
          {waiting && !justSent ? (
            <Button title="Withdraw interest" variant="secondary" loading={busy} disabled={busy} onPress={onWithdraw} />
          ) : null}
          <TextAction title="Back to your requests" align="center" tone="ink" onPress={onBackToRequests} />
        </View>
      </BottomBar>
    </View>
  );
}
