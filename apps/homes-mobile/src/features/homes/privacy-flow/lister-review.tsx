import { Linking, ScrollView, View } from "react-native";

import { PhotoSlot, Pill } from "@/components/homes/handoff";
import { Button, Icon, Skeleton, Text } from "@/components/ui";
import { formatRent } from "@/features/homes/connections/types";
import type {
  HomesConnectionConsent,
  HomesConnectionListingSummary,
} from "@/features/homes/connections/types";
import { BottomBar, Card, EmptyPanel, NavBack, Notice, PageHeading } from "./ui";

function ListingLine({ listing }: { listing: HomesConnectionListingSummary }) {
  return (
    <Card style={{ padding: 16 }}>
      <View className="flex-row items-center gap-3.5">
        <PhotoSlot width={64} height={64} />
        <View className="min-w-0 flex-1">
          <Text variant="label" className="font-jakarta-semibold">
            {listing.apartmentType ?? "Apartment"} · {listing.areaLabel ?? "Area shared privately"}
          </Text>
          <Text variant="caption" className="mt-1 tabular-nums">
            {formatRent(listing.rentMinorUnits, listing.rentPeriod)}
          </Text>
        </View>
      </View>
    </Card>
  );
}

/**
 * A lister reviews one request about their listing.
 *
 * Nothing is shared until both people agree. The screen only ever shows the
 * masked seeker, the public listing facts and the consent wording.
 */
export function ListerReviewView({
  consent,
  listing,
  loading,
  error,
  busy,
  actionError,
  expired,
  onRetry,
  onDismissError,
  onApprove,
  onDecline,
  onBack,
  onBackToRequests,
}: {
  consent?: HomesConnectionConsent;
  listing?: HomesConnectionListingSummary;
  loading: boolean;
  error?: Error | null;
  busy: boolean;
  actionError?: Error | null;
  expired: boolean;
  onRetry: () => void;
  onDismissError: () => void;
  onApprove: () => void;
  onDecline: () => void;
  onBack: () => void;
  onBackToRequests: () => void;
}) {
  const status = consent?.status;
  const answered = !!status && status !== "awaiting_approval";
  const introduced = status === "introduced";
  const expiredStatus = expired || status === "expired";
  const phone = consent?.sharedContact?.phone;
  const waiting = (status === "awaiting_approval" || status === "awaiting_confirmation") && !expiredStatus;

  const openWhatsApp = () => {
    if (!phone) return;
    const digits = phone.replace(/[^\d]/g, "");
    if (digits) void Linking.openURL(`https://wa.me/${digits}`);
  };

  return (
    <View className="flex-1 bg-surface">
      <ScrollView className="flex-1" contentContainerClassName="gap-4 px-5 pt-0 pb-10">
        <View className="mt-3 flex-row">
          <NavBack onPress={onBack} />
        </View>

        {error ? (
          <Notice
            tone="danger"
            message="Neo is not reachable right now. Please try again."
            action={{ label: "Try again", onPress: onRetry }}
          />
        ) : null}
        {actionError ? <Notice tone="danger" message={actionError.message} onDismiss={onDismissError} /> : null}

        <PageHeading title="Request about your listing" />

        {loading ? (
          <View className="gap-4">
            <Skeleton className="h-24 w-full rounded-lg" />
            <View className="h-20 w-full rounded-lg border border-border">
              <View className="flex-row items-center gap-3 px-4 py-4">
                <Skeleton className="size-11 rounded-full" />
                <View className="flex-1 gap-2">
                  <Skeleton className="h-3.5 w-2/5 rounded-sm" />
                  <Skeleton className="h-3 w-3/5 rounded-sm" />
                </View>
              </View>
            </View>
          </View>
        ) : error || !listing || !consent ? (
          <View className="mt-12">
            <EmptyPanel
              icon="searchOff"
              title="This request is not available"
              message="It may already be answered. Open your requests again."
              action={{ title: "Back to your requests", onPress: onBackToRequests }}
            />
          </View>
        ) : (
          <>
            <View className="mt-1">
              <ListingLine listing={listing} />
            </View>

            <Card>
              <View className="flex-row items-center gap-3">
                <View className="size-11 items-center justify-center rounded-full bg-lavender-soft">
                  <Icon name="person" size={20} tone="ink" />
                </View>
                <View className="min-w-0 flex-1">
                  <Text variant="label" className="font-jakarta-semibold">
                    Wants to connect
                  </Text>
                  <Text variant="caption" tone="muted" className="mt-1">
                    {listing.apartmentType ?? "Apartment"} · {listing.areaLabel ?? "Area shared privately"}
                  </Text>
                </View>
              </View>
            </Card>

            {introduced ? (
              <View className="gap-3">
                <View className="flex-row">
                  <Pill label="You both agreed. Contact details shared" tone="success" icon="success" />
                </View>
                <Button
                  title="WhatsApp"
                  variant="secondary"
                  icon={<Icon name="chat" size={20} tone="ink" />}
                  onPress={() => (phone ? openWhatsApp() : onBackToRequests())}
                />
              </View>
            ) : status === "declined" ? (
              <View className="flex-row">
                <Pill label="Declined" tone="danger" icon="close" />
              </View>
            ) : status === "withdrawn" ? (
              <View className="flex-row">
                <Pill label="Withdrawn" tone="neutral" icon="clock" />
              </View>
            ) : expiredStatus ? (
              <View className="flex-row">
                <Pill label="Expired" tone="neutral" icon="clock" />
              </View>
            ) : answered ? (
              <Text variant="caption" tone="muted">
                {consent.summary}
              </Text>
            ) : null}
          </>
        )}
      </ScrollView>

      {waiting ? (
        <BottomBar>
          <View className="gap-3">
            <Button
              title="Share contact details"
              loading={busy}
              disabled={busy || !!actionError}
              onPress={onApprove}
            />
            <Button title="Decline" variant="secondary" loading={busy} disabled={busy} onPress={onDecline} />
          </View>
        </BottomBar>
      ) : answered && !introduced ? (
        <BottomBar>
          <Button title="Back to your requests" variant="secondary" onPress={onBackToRequests} />
        </BottomBar>
      ) : null}
    </View>
  );
}
