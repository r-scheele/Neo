import { View } from "react-native";

import { Icon, Text } from "@/components/ui";
import { missingFieldCountLabel, missingFieldSentence } from "@/features/homes/listings/format";
import type { HomesListingDraftStep, HomesListingDraftStepId } from "@/features/homes/listings/types";

/** The guided setup progress: every step, with the next one to work on. */
export function DraftSteps({
  steps,
  activeStep,
  onSelect,
}: {
  steps: HomesListingDraftStep[];
  activeStep: HomesListingDraftStepId;
  onSelect: (step: HomesListingDraftStepId) => void;
}) {
  const activeIndex = Math.max(
    0,
    steps.findIndex((step) => step.id === activeStep),
  );
  return (
    <View className="mt-3">
      <Text variant="caption" tone="muted">
        Step {activeIndex + 1} of {steps.length}
      </Text>
      <View className="mt-2 flex-row flex-wrap gap-2">
        {steps.map((step) => {
          const selected = step.id === activeStep;
          return (
            <Text
              key={step.id}
              accessibilityRole="button"
              onPress={() => onSelect(step.id)}
              variant="footnote"
              tone={selected ? "inverse" : "muted"}
              className={
                selected
                  ? "rounded-full bg-ink px-3 py-1.5"
                  : step.complete
                    ? "rounded-full bg-success-soft px-3 py-1.5"
                    : "rounded-full bg-surface-muted px-3 py-1.5"
              }
            >
              {step.title}
            </Text>
          );
        })}
      </View>
    </View>
  );
}

/** What is still missing, in the words the lister reads. */
export function MissingFields({ fields }: { fields: string[] }) {
  if (fields.length === 0) {
    return (
      <View className="mt-3 flex-row items-center gap-2 rounded-lg bg-success-soft px-4 py-3">
        <Icon name="success" size={20} tone="success" />
        <Text variant="caption" tone="success">
          {missingFieldCountLabel(0)}. Open the review to publish.
        </Text>
      </View>
    );
  }
  return (
    <View className="mt-3 gap-2 rounded-lg bg-primary-soft px-4 py-3">
      <Text variant="caption" tone="ink">
        {missingFieldCountLabel(fields.length)}
      </Text>
      {fields.map((field) => (
        <View key={field} className="flex-row items-start gap-2">
          <Icon name="chevronRight" size={16} tone="muted" />
          <Text variant="footnote" tone="muted" className="flex-1">
            {missingFieldSentence(field)}
          </Text>
        </View>
      ))}
    </View>
  );
}
