import { Pressable, RefreshControl, ScrollView, View } from "react-native";

import { IconTile, Pill } from "@/components/homes/handoff";
import { Button, Icon, Skeleton, Text } from "@/components/ui";
import { cn } from "@/lib/cn";
import {
  formatPassDate,
  formatPassDuration,
  formatPassPrice,
  PASS_CHECKOUT_HONESTY_NOTE,
  passBenefitIcons,
  passStatusLabel,
} from "@/features/homes/access-passes/format";
import type {
  AccessPassBenefit,
  AccessPassCapacity,
  AccessPassCheckout,
  AccessPassCheckoutStatus,
} from "@/features/homes/access-passes/types";
import {
  BottomBar,
  Card,
  EmptyPanel,
  NavBack,
  Notice,
  PageHeading,
  SkeletonRows,
  Timeline,
  type TimelineStep,
} from "./ui";

const STATUS_PILL: Record<
  AccessPassCheckoutStatus,
  { tone: "success" | "danger" | "info" | "neutral" | "attention"; icon: "success" | "error" | "clock" | "card" | "arrowLeft" }
> = {
  pending: { tone: "neutral", icon: "clock" },
  awaiting_payment: { tone: "info", icon: "card" },
  paid: { tone: "success", icon: "success" },
  active: { tone: "success", icon: "success" },
  failed: { tone: "danger", icon: "error" },
  expired: { tone: "neutral", icon: "clock" },
  refunded: { tone: "info", icon: "arrowLeft" },
};

function dateOnly(iso?: string): string {
  const formatted = formatPassDate(iso);
  return formatted.split(",")[0] ?? formatted;
}

function moment(iso?: string): string {
  return formatPassDate(iso).replace(", ", " at ");
}

function checkoutSteps(status: AccessPassCheckoutStatus): TimelineStep[] {
  const done = (label: string): TimelineStep => ({ label, state: "done" });
  const current = (label: string): TimelineStep => ({ label, state: "current", note: "Now" });
  const future = (label: string): TimelineStep => ({ label, state: "future" });
  const started = "Checkout started";
  const paid = "Payment confirmed";
  const active = "Pass active";
  switch (status) {
    case "pending":
      return [current(started), future(paid), future(active)];
    case "awaiting_payment":
      return [done(started), current(paid), future(active)];
    case "paid":
      return [done(started), done(paid), current(active)];
    case "active":
      return [done(started), done(paid), done(active)];
    case "refunded":
      return [done(started), done(paid), future(active)];
    case "failed":
    case "expired":
      return [done(started), future(paid), future(active)];
  }
}

function checkoutMessage(status: AccessPassCheckoutStatus, failureCode?: string): string | null {
  switch (status) {
    case "awaiting_payment":
      return "Complete the payment with the provider, then come back here. The pass activates only after the provider confirms the money.";
    case "paid":
      return "Your payment is confirmed. Activate the pass to start the benefits now.";
    case "failed":
      return failureCode === "amount_mismatch"
        ? "The payment did not match this pass, so nothing was activated."
        : failureCode === "currency_mismatch"
          ? "The payment was in another currency, so nothing was activated."
          : failureCode === "provider_unavailable"
            ? "Checkout isn't open yet. No payment was taken and no pass is active."
            : "The payment did not go through, so no pass was activated.";
    case "expired":
      return "This checkout expired before payment was confirmed. No payment was taken and no pass is active.";
    case "refunded":
      return "This pass was refunded, so its access was removed.";
    default:
      return null;
  }
}

function statusPill(status: AccessPassCheckoutStatus) {
  const view = STATUS_PILL[status];
  const label =
    status === "paid" ? "Payment confirmed" : status === "pending" ? "Checkout started" : status === "active" ? "Pass active" : passStatusLabel(status);
  return <Pill label={label} tone={view.tone} icon={view.icon} />;
}

/* ------------------------------------------------------------------ */
/* Checkout                                                            */
/* ------------------------------------------------------------------ */

export function CheckoutView({
  checkout,
  loading,
  error,
  actionError,
  onDismissActionError,
  onRetry,
  refreshing,
  onRefresh,
  working,
  onActivate,
  paymentOpenError,
  onOpenPayment,
  onDismissPaymentError,
  onBack,
  capacity,
}: {
  checkout?: AccessPassCheckout;
  loading: boolean;
  error?: Error | null;
  actionError?: Error | null;
  onDismissActionError: () => void;
  onRetry: () => void;
  refreshing: boolean;
  onRefresh: () => void;
  working: boolean;
  onActivate: () => void;
  paymentOpenError?: string | null;
  onOpenPayment: () => void;
  onDismissPaymentError: () => void;
  onBack: () => void;
  capacity?: AccessPassCapacity;
}) {
  const providerUnavailable = checkout?.status === "pending" && checkout.failureCode === "provider_unavailable";

  // The clock is read once per mount; status and expiry still come from the
  // backend, so no pass is granted or extended from a render-time clock.
  const onBackToPasses = () => onBack();

  const footer = (() => {
    if (checkout?.status === "paid") {
      return <Button title="Activate my pass" loading={working} disabled={working} onPress={onActivate} />;
    }
    if (checkout?.status === "awaiting_payment" || (checkout?.status === "pending" && !providerUnavailable)) {
      return (
        <Button
          title="Open the payment window"
          disabled={!!providerUnavailable || !checkout?.providerCheckoutUrl}
          onPress={onOpenPayment}
        />
      );
    }
    if (providerUnavailable) {
      return <Button title="Open the payment window" disabled onPress={onOpenPayment} />;
    }
    return <Button title="Back to passes" variant="secondary" onPress={onBackToPasses} />;
  })();

  return (
    <View className="flex-1 bg-surface">
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-2 pb-8"
        refreshControl={<CheckoutRefresh refreshing={refreshing} onRefresh={onRefresh} />}
      >
        <View className="flex-row">
          <NavBack onPress={onBack} />
        </View>

        {providerUnavailable ? (
          <Notice tone="danger" message="Checkout isn't open yet. No payment was taken and no pass is active." />
        ) : null}
        {error && !checkout ? (
          <Notice tone="danger" message="Neo is not reachable right now. Please try again." action={{ label: "Try again", onPress: onRetry }} />
        ) : null}

        <PageHeading title="Checkout" />

        {!checkout && loading ? (
          <View className="gap-6">
            <Card className="gap-3">
              <Skeleton className="h-4 w-3/5 rounded-sm" />
              <Skeleton className="h-3.5 w-2/5 rounded-sm" />
              <Skeleton className="h-3.5 w-4/5 rounded-sm" />
            </Card>
            <Card className="gap-3">
              <Skeleton className="h-6 w-2/5 rounded-sm" />
              <Skeleton className="h-14 w-full rounded-sm" />
            </Card>
          </View>
        ) : !checkout ? (
          <EmptyPanel
            icon="pinOff"
            title="This checkout isn’t available"
            message="It may have expired or been removed."
            action={{ title: "Back to passes", onPress: onBackToPasses }}
          />
        ) : (
          <>
            <Card>
              <View className="flex-row items-start justify-between gap-4">
                <View className="min-w-0 flex-1 gap-1">
                  <Text variant="cardTitle">{checkout.offerTitle}</Text>
                  <Text variant="caption" tone="muted">
                    one-off · {formatPassDuration(checkout.durationHours)}
                  </Text>
                </View>
                <Text variant="title" className="tabular-nums">
                  {formatPassPrice(checkout.amountMinorUnits, checkout.currency)}
                </Text>
              </View>
              <Text variant="caption" tone="muted" className="mt-4">
                {checkout.provider ? `Payment provider: ${checkout.provider}. ` : ""}Checkout expires {moment(checkout.expiresAt)}.
              </Text>
            </Card>

            <View className="gap-6">
              <View className="gap-4">
                <View className="flex-row items-center justify-between gap-3">
                  <Text variant="title" accessibilityRole="header" className="min-w-0 flex-1">
                    Status
                  </Text>
                  {providerUnavailable ? null : <View className="shrink-0">{statusPill(checkout.status)}</View>}
                </View>
                <Timeline steps={checkoutSteps(checkout.status)} />
                {checkout.status === "active" ? (
                  <Text variant="body" className="font-jakarta-medium tabular-nums">
                    {remainingLine(checkout.grantExpiresAt)}
                  </Text>
                ) : null}
                {checkout.status !== "active" && checkoutMessage(checkout.status, checkout.failureCode) ? (
                  <Text className="font-jakarta-medium">{checkoutMessage(checkout.status, checkout.failureCode)}</Text>
                ) : null}
                {providerUnavailable ? (
                  <Text tone="muted">
                    Paid urgency passes are not switched on for this account right now. Free matching keeps working,
                    and this offer comes back when checkout opens.
                  </Text>
                ) : null}
                {actionError ? <Notice tone="danger" message={actionError.message} onDismiss={onDismissActionError} /> : null}
                {paymentOpenError ? <Notice tone="danger" message={paymentOpenError} onDismiss={onDismissPaymentError} /> : null}
              </View>

            </View>

            {checkout.status === "active" && actionError ? (
              <Notice tone="danger" message={actionError.message} onDismiss={onDismissActionError} />
            ) : null}
          </>
        )}
      </ScrollView>

      {checkout || !loading ? (
        <BottomBar>
          <View className="gap-3">
            {footer}
            <Text variant="footnote" tone="muted" className="text-center">
              {PASS_CHECKOUT_HONESTY_NOTE}
            </Text>
          </View>
        </BottomBar>
      ) : null}
    </View>
  );
}

export function PassHistoryView({
  checkouts,
  loading,
  error,
  refreshError,
  onRetry,
  onDismissRefreshError,
  refreshing,
  onRefresh,
  onOpen,
  onSeePasses,
  onBack,
}: {
  checkouts?: AccessPassCheckout[];
  loading: boolean;
  error?: Error | null;
  refreshError?: Error | null;
  onRetry: () => void;
  onDismissRefreshError: () => void;
  refreshing: boolean;
  onRefresh: () => void;
  onOpen: (checkoutId: string) => void;
  onSeePasses: () => void;
  onBack: () => void;
}) {
  return (
    <View className="flex-1 bg-surface">
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-2 pb-10"
        refreshControl={<CheckoutRefresh refreshing={refreshing} onRefresh={onRefresh} />}
      >
        <View className="flex-row">
          <NavBack onPress={onBack} />
        </View>
        <PageHeading title="Pass history" description="Every urgency pass you bought, and what happened to it." />

        {refreshError ? (
          <Notice tone="danger" message="Neo is not reachable right now. Please try again." onDismiss={onDismissRefreshError} />
        ) : null}
        {error ? (
          <Notice tone="danger" message="Neo is not reachable right now. Please try again." action={{ label: "Try again", onPress: onRetry }} />
        ) : null}

        {loading ? (
          <SkeletonRows count={4} />
        ) : !checkouts ? null : checkouts.length === 0 ? (
          <View className="mt-10">
            <EmptyPanel
              icon="clock"
              title="No passes yet"
              message="Anything you buy will show here with its status and expiry."
              action={{ title: "See passes", onPress: onSeePasses }}
            />
          </View>
        ) : (
          <View className="overflow-hidden rounded-lg border border-border bg-surface">
            {checkouts.map((checkout, index) => (
              <HistoryRow
                key={checkout.id}
                checkout={checkout}
                first={index === 0}
                onPress={() => onOpen(checkout.id)}
              />
            ))}
          </View>
        )}

        <Text variant="footnote" tone="muted" className="text-center">
          Refunded and expired passes stay here so the record is complete.
        </Text>
      </ScrollView>
    </View>
  );
}

function HistoryRow({ checkout, first, onPress }: { checkout: AccessPassCheckout; first: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${checkout.offerTitle}, ${passStatusLabel(checkout.status)}`}
      onPress={onPress}
      className={cn("min-h-22 flex-row items-center gap-3.5 px-4 py-3 active:bg-surface-muted", !first && "border-t border-border")}
    >
      <IconTile icon="ticket" />
      <View className="min-w-0 flex-1 gap-1">
        <Text variant="subtitle" className="font-jakarta-medium" numberOfLines={1}>
          {checkout.offerTitle}
        </Text>
        <Text variant="caption" tone="muted" className="tabular-nums">
          {dateOnly(checkout.createdAt)} · {formatPassPrice(checkout.amountMinorUnits, checkout.currency)}
        </Text>
        <View className="flex-row">{statusPill(checkout.status)}</View>
      </View>
      <Icon name="chevronRight" size={20} tone="subtle" />
    </Pressable>
  );
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function CheckoutRefresh({ refreshing, onRefresh }: { refreshing: boolean; onRefresh: () => void }) {
  return <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />;
}

/** One benefit, rendered the way both the checkout and the active pass do. */
export function BenefitRow({ benefit }: { benefit: AccessPassBenefit }) {
  return (
    <View className="flex-row items-start gap-3">
      <Icon name={passBenefitIcons[benefit.code]} size={18} tone="ink" />
      <View className="flex-1">
        <Text variant="label">{benefit.label}</Text>
        <Text variant="caption" tone="muted">
          {benefit.detail}
        </Text>
      </View>
    </View>
  );
}

function remainingLine(expiresAt?: string | null): string {
  if (!expiresAt) return "You only pay once. Nothing renews on its own.";
  const end = new Date(expiresAt);
  if (Number.isNaN(end.getTime())) return "You only pay once. Nothing renews on its own.";
  const minutes = Math.max(0, Math.round((end.getTime() - Date.now()) / 60000));
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  const left = hours > 0 ? `${hours}h ${mins}m left` : `${mins}m left`;
  return `${left} · until ${end.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}`;
}
