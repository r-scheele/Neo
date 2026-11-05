import { View } from "react-native";

import { Badge, Button, Icon, PressableScale, Text } from "@/components/ui";

import {
  connectionStatusLabels,
  connectionStatusTone,
  formatAvailability,
  formatRent,
  type HomesConnectionListingSummary,
  type HomesConnectionRequestStatus,
  type HomesInterestedPerson,
  type HomesConnection,
  type HomesInterestRequest,
} from "../types";

/** The public facts of an apartment, as a request shows them. */
export function ListingSummary({ listing }: { listing: HomesConnectionListingSummary }) {
  return (
    <View className="gap-2 rounded-lg bg-surface-muted p-4">
      <View className="gap-1">
        <Text variant="cardTitle">{listing.apartmentType ?? "Apartment"}</Text>
        <View className="flex-row items-center gap-1">
          <Icon name="marker" size={15} tone="subtle" />
          <Text variant="caption" tone="subtle" numberOfLines={1} className="flex-1">
            {listing.areaLabel ?? "Area shared privately"}
          </Text>
        </View>
      </View>
      <Text variant="label">{formatRent(listing.rentMinorUnits, listing.rentPeriod)}</Text>
      <View className="flex-row items-center gap-1">
        <Icon name="calendar" size={15} tone="subtle" />
        <Text variant="caption" tone="muted">
          {formatAvailability(listing.availabilityDate)}
        </Text>
      </View>
      {listing.reasons.length > 0 && (
        <View className="flex-row flex-wrap gap-1.5">
          {listing.reasons.map((reason) => (
            <View key={reason} className="rounded-full bg-surface px-2.5 py-1">
              <Text variant="footnote" tone="muted">
                {reason}
              </Text>
            </View>
          ))}
        </View>
      )}
      <Text variant="footnote" tone="muted">
        {listing.upfront.complete
          ? `Total package ${formatRent(listing.upfront.knownMinorUnits, null)}, as disclosed in this listing.`
          : `Total package not confirmed, known charges ${formatRent(listing.upfront.knownMinorUnits, null)}. Still to confirm: ${listing.upfront.unknowns.join(", ") || "the total"}.`}
      </Text>
    </View>
  );
}

function StatusBadge({ status }: { status: HomesConnectionRequestStatus }) {
  return <Badge label={connectionStatusLabels[status]} tone={connectionStatusTone(status)} />;
}

/** A request the seeker sent, with where it stands. Feature 32. */
export function RequestCard({ request, onReview, onWithdraw }: { request: HomesInterestRequest; onReview?: () => void; onWithdraw?: () => void }) {
  return (
    <View className="gap-3 rounded-xl bg-surface p-4 shadow-card">
      <View className="flex-row items-center justify-between gap-2">
        <StatusBadge status={request.status} />
        {request.listerConsent === "consented" && <Badge label="Contact shared" tone="success" />}
      </View>
      <ListingSummary listing={request.listing} />
      <Text variant="caption" tone="muted">
        {request.nextStep}
      </Text>
      {(onReview || onWithdraw) && (
        <View className="flex-row gap-2">
          {onReview && (
            <Button title="Review" variant="secondary" size="sm" onPress={onReview} className="flex-1" />
          )}
          {onWithdraw && (
            <Button title="Withdraw" variant="secondary" size="sm" onPress={onWithdraw} className="flex-1" />
          )}
        </View>
      )}
    </View>
  );
}

/** A person interested in one of my listings. Feature 28. */
export function PersonCard({ person, onReview }: { person: HomesInterestedPerson; onReview?: () => void }) {
  return (
    <View className="gap-3 rounded-xl bg-surface p-4 shadow-card">
      <View className="flex-row items-center justify-between gap-2">
        <View className="flex-row items-center gap-2">
          <Icon name="person" size={20} tone="muted" />
          <Text variant="subtitle">{person.seeker.label}</Text>
        </View>
        <StatusBadge status={person.status} />
      </View>
      <ListingSummary listing={person.listing} />
      <Text variant="caption" tone="muted">
        {person.status === "awaiting_approval"
          ? "They agreed to be connected. Contact details stay hidden until you agree too."
          : person.status === "introduced" ? "You both agreed. Contact details are on your connections screen." : "This request was already answered. No contact details were shared."}
      </Text>
      {onReview && person.status === "awaiting_approval" && (
        <Button title="Review request" size="sm" onPress={onReview} />
      )}
    </View>
  );
}

/** A completed introduction with the contact details both sides agreed to share. Feature 31. */
export function ConnectionCard({ connection }: { connection: HomesConnection }) {
  return (
    <View className="gap-3 rounded-xl bg-surface p-4 shadow-card">
      <View className="flex-row items-center justify-between gap-2">
        <StatusBadge status="introduced" />
        <Text variant="footnote" tone="muted">
          {new Date(Date.parse(connection.introducedAt)).toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" })}
        </Text>
      </View>
      <ListingSummary listing={connection.listing} />
      <View className="gap-1 rounded-md bg-success-soft p-3">
        <View className="flex-row items-center gap-2">
          <Icon name="chat" size={18} tone="success" />
          <Text variant="label" tone="success">
            {connection.otherParty ? "Contact details shared by agreement" : "Both of you agreed"}
          </Text>
        </View>
        <Text variant="body" tone="ink">
          {connection.otherParty?.phone ?? "This person has hidden their contact details."}
        </Text>
        <Text variant="footnote" tone="muted">
          Arrange your own visit. Neo Homes did not create a tenancy, a payment or a booking.
        </Text>
      </View>
    </View>
  );
}

/** A tappable row that opens a request. */
export function ConnectionRow({ title, subtitle, onPress }: { title: string; subtitle: string; onPress: () => void }) {
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${subtitle}`}
      onPress={onPress}
      className="flex-row items-center gap-3 rounded-xl bg-surface p-4 shadow-card"
    >
      <View className="flex-1 gap-1">
        <Text variant="subtitle">{title}</Text>
        <Text variant="caption" tone="muted" numberOfLines={2}>
          {subtitle}
        </Text>
      </View>
      <Icon name="chevronRight" size={20} tone="subtle" />
    </PressableScale>
  );
}
