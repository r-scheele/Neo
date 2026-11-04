import { Pressable, View } from "react-native";

import { Pill } from "@/components/homes/handoff";
import { Text } from "@/components/ui";
import { cn } from "@/lib/cn";
import { useLocalAuth } from "@/lib/auth/local-session";
import type { HomesOverviewListing } from "@/lib/homes/types";
import { useInspectionAgents } from "@/features/homes/inspection-trust/hooks";
import type {
  InspectionEvidence,
  InspectionQuote,
  InspectionReport,
  InspectionRequest,
  InspectionSlot,
} from "@/features/homes/inspection-trust/types";

import { PhotoThumb, PhotoTile, TextLink } from "./components";
import { dateTimeLabel, dateLabel, naira, rentLine, type RequestPill } from "./format";
import { checklistLines } from "@/features/homes/inspection-trust/state";

/** What the handoff's scope chips offer. */
export const SCOPE_CHOICES = [
  "Room-by-room condition",
  "Water pressure",
  "Damp",
  "Safety",
  "What the photos don't show",
];

/** Reads the signed-in participant's listings so the screens can show the facts. */
export function useListingLookup(): (id: string | undefined) => HomesOverviewListing | undefined {
  const { overview } = useLocalAuth();
  const byId = new Map((overview?.listings ?? []).map((listing) => [listing.id, listing]));
  return (id) => (id ? byId.get(id) : undefined);
}

export function FactRows({ rows }: { rows: { label: string; value: string }[] }) {
  return (
    <View>
      {rows.map((row, index) => (
        <View key={row.label} className={cn("flex-row items-start justify-between gap-4 py-3", index > 0 && "border-t border-border")}>
          <Text variant="caption" tone="muted" className="max-w-[48%]">
            {row.label}
          </Text>
          <Text variant="body" className="flex-1 text-right font-jakarta-medium tabular-nums">
            {row.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** The listing line every inspection screen carries: slot, title and rent. */
export function ListingSummaryCard({
  listingId,
  fallbackLabel,
  compact,
  summary,
}: {
  listingId: string | undefined;
  fallbackLabel?: string;
  compact?: boolean;
  summary?: InspectionRequest["listingSummary"];
}) {
  const ownedListing = useListingLookup()(listingId);
  const listing = summary ?? ownedListing;
  const title =
    listing && (listing.apartmentType || listing.areaLabel)
      ? [listing.apartmentType, listing.areaLabel].filter(Boolean).join(" · ")
      : fallbackLabel ?? "Apartment listing";
  return (
    <View className={cn("flex-row items-center gap-3.5 rounded-lg border border-border bg-surface", compact ? "p-3.5" : "p-4")}>
      <PhotoThumb size={56} />
      <View className="min-w-0 flex-1">
        <Text variant="label" className="font-jakarta-semibold" numberOfLines={2}>
          {title}
        </Text>
        <Text variant="caption" tone="muted" className="mt-1 tabular-nums">
          {rentLine(listing)}
        </Text>
      </View>
    </View>
  );
}

export function QuotePanel({
  quote,
  agentName,
  slot,
  pill,
  previousFeeMinorUnits,
}: {
  quote: InspectionQuote | undefined;
  agentName: string | undefined;
  slot: InspectionSlot | undefined;
  pill: RequestPill;
  previousFeeMinorUnits?: number;
}) {
  return (
    <View className="rounded-lg border border-border bg-surface p-5">
      <View className="flex-row items-center justify-between gap-3">
        <Text variant="label" className="font-jakarta-semibold">
          Quote
        </Text>
        <Pill label={pill.label} tone={pill.tone} icon={pill.tone === "success" ? "checkCircle" : "clock"} />
      </View>
      {previousFeeMinorUnits !== undefined && quote ? (
        <Text variant="caption" tone="danger" className="mt-2">
          {`${naira(previousFeeMinorUnits)} → ${naira(quote.feeMinorUnits)}`}
        </Text>
      ) : null}
      <View className="mt-1">
        <FactRows
          rows={[
            { label: "Agent", value: agentName ?? "Inspection agent" },
            { label: "Fee", value: quote ? naira(quote.feeMinorUnits) : "—" },
            { label: "Date and time", value: slot ? dateTimeLabel(slot.startsAt) : "Not scheduled" },
          ]}
        />
      </View>
    </View>
  );
}

/** The agent's display name, loaded from the same agent list the selection uses. */
export function useAgentName(listingId: string | undefined, agentId: string | undefined): string | undefined {
  const { data } = useInspectionAgents(listingId);
  return data?.agents.find((agent) => agent.id === agentId)?.displayName;
}

/** The report's photo slots, two per row, each labelled with its recorded date. */
export function EvidenceGrid({ photos, onOpen }: { photos: InspectionEvidence[]; onOpen?: (evidence: InspectionEvidence) => void }) {
  if (photos.length === 0) return null;
  return (
    <View className="mt-2 flex-row flex-wrap gap-2">
      {photos.map((photo) => (
        <Pressable
          key={photo.id}
          accessibilityRole="button"
          accessibilityLabel={`Inspection photo from ${dateLabel(photo.createdAt)}`}
          onPress={() => onOpen?.(photo)}
          className="w-[48.6%] active:opacity-80"
        >
          <PhotoTile date={dateLabel(photo.createdAt)} />
        </Pressable>
      ))}
    </View>
  );
}

export function ReportChecklist({ report }: { report: InspectionReport }) {
  const lines = checklistLines(report.checklist);
  if (lines.length === 0) return null;
  return (
    <View className="mt-4 rounded-lg border border-border bg-surface px-4">
      {lines.map((line, index) => (
        <View key={`${line.label}-${index}`} className={cn("py-3", index > 0 && "border-t border-border")}>
          <Text variant="label" className="font-jakarta-semibold">
            {line.label}
          </Text>
          <Text variant="caption" className="mt-1">
            {line.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** The small footnote + text action the report and screens close with. */
export function DisputePrompt({ onPress }: { onPress: () => void }) {
  return (
    <View className="gap-1 px-0">
      <Text variant="caption" tone="muted">
        You can dispute this report.
      </Text>
      <View className="flex-row">
        <TextLink label="Dispute this report" onPress={onPress} className="min-h-9" />
      </View>
    </View>
  );
}
