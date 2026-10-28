import { View } from "react-native";

import { Icon, Text } from "@/components/ui";

import { CHECKOUT_STEPS, checkoutStepStates, type CheckoutStepState } from "../checkout-status";
import type { AccessPassCheckoutStatus } from "../types";

export function CheckoutSteps({ status }: { status: AccessPassCheckoutStatus }) {
  const states = checkoutStepStates(status);
  return (
    <View className="gap-4">
      {CHECKOUT_STEPS.map((step, index) => {
        const state: CheckoutStepState = states[index] ?? "todo";
        const tone = state === "done" ? "success" : state === "failed" ? "danger" : state === "current" ? "ink" : "subtle";
        return (
          <View key={step.key} className="flex-row items-start gap-3">
            <View className="items-center">
              <View
                className={
                  state === "done"
                    ? "size-8 items-center justify-center rounded-full bg-success-soft"
                    : state === "failed"
                      ? "size-8 items-center justify-center rounded-full bg-danger-soft"
                      : "size-8 items-center justify-center rounded-full bg-surface-muted"
                }
              >
                <Icon
                  name={state === "done" ? "success" : state === "failed" ? "error" : "clock"}
                  size={16}
                  tone={tone}
                />
              </View>
              {index < CHECKOUT_STEPS.length - 1 ? <View className="mt-1 h-6 w-px bg-border" /> : null}
            </View>
            <View className="flex-1">
              <Text variant="label" tone={state === "todo" ? "subtle" : "ink"}>
                {step.label}
              </Text>
              <Text variant="caption" tone="muted" className="mt-0.5">
                {step.hint}
              </Text>
            </View>
          </View>
        );
      })}
    </View>
  );
}
