import { View } from "react-native";

import { Icon, PressableScale, Text } from "@/components/ui";

import { agentRatingLabel, formatNaira, serviceLabel } from "../state";
import type { InspectionAgentCard } from "../types";

/**
 * One inspection agent.
 *
 * The name, the fee, the rating and how many times they are free come from
 * the agent records. Nothing here is a promise about a person.
 */
export function AgentCard({ agent, selected, onPress }: { agent: InspectionAgentCard; selected?: boolean; onPress?: () => void }) {
  const body = (
    <View className={`rounded-xl bg-surface p-4 ${selected ? "border border-primary" : "shadow-card"}`}>
      <View className="flex-row items-start justify-between">
        <View className="flex-1 pr-3">
          <Text variant="subtitle">{agent.displayName}</Text>
          <Text variant="caption" tone="muted" className="mt-0.5">
            {`${agent.city} · ${agent.serviceArea}`}
          </Text>
        </View>
        <View className="items-end">
          <Text variant="label">{formatNaira(agent.inspectionFeeMinorUnits)}</Text>
          <Text variant="footnote" tone="muted">
            {agent.feeCadence === "per_visit" ? "per visit" : "per inspection"}
          </Text>
        </View>
      </View>

      <Text variant="body" className="mt-3">
        {agent.scopeSummary}
      </Text>

      <View className="mt-3 flex-row flex-wrap gap-2">
        {agent.services.map((service) => (
          <View key={service} className="rounded-full bg-surface-muted px-3 py-1">
            <Text variant="footnote" tone="muted">
              {serviceLabel(service)}
            </Text>
          </View>
        ))}
      </View>

      <View className="mt-3 flex-row items-center gap-4">
        <View className="flex-row items-center gap-1">
          <Icon name="star" size={16} tone="primary" />
          <Text variant="caption" tone="muted">
            {agentRatingLabel(agent)}
          </Text>
        </View>
        <View className="flex-row items-center gap-1">
          <Icon name="calendar" size={16} tone="muted" />
          <Text variant="caption" tone="muted">
            {agent.openSlotCount === 0 ? "No open times" : `${agent.openSlotCount} open time${agent.openSlotCount === 1 ? "" : "s"}`}
          </Text>
        </View>
      </View>
    </View>
  );

  if (!onPress) return body;
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityState={{ selected: !!selected }}
      accessibilityLabel={[agent.displayName, agent.scopeSummary].join(". ")}
      onPress={onPress}
      transitionProperty={["opacity"]}
    >
      {body}
    </PressableScale>
  );
}
