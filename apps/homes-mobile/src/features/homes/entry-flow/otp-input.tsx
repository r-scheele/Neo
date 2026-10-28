import { useRef, useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { Text } from "@/components/ui";
import { cn } from "@/lib/cn";

const LENGTH = 6;

/**
 * The handoff's six-cell code field: 60 pt cells, 12 radius, 1 px border,
 * focused cell 2 pt ink, invalid cells danger-soft. One hidden input sits
 * under the cells so paste and the iOS one-time-code suggestion keep working.
 */
export function OtpInput({
  value,
  onChange,
  invalid,
  editable = true,
  autoFocus = true,
}: {
  value: string;
  onChange: (code: string) => void;
  invalid?: boolean;
  editable?: boolean;
  autoFocus?: boolean;
}) {
  const input = useRef<TextInput>(null);
  const [focused, setFocused] = useState(false);
  const active = Math.min(value.length, LENGTH - 1);

  return (
    <Pressable onPress={() => input.current?.focus()} accessible={false}>
      <View className="flex-row gap-2" pointerEvents="none">
        {Array.from({ length: LENGTH }, (_, index) => {
          const isFocus = focused && editable && index === active && !invalid;
          return (
            <View
              key={index}
              className={cn(
                "h-15 flex-1 items-center justify-center rounded-md",
                invalid
                  ? "border-2 border-danger bg-danger-soft"
                  : isFocus
                    ? "border-2 border-ink bg-surface"
                    : "border border-border bg-surface",
                !editable && "opacity-40",
              )}
            >
              {value[index] ? (
                <Text variant="heading">{value[index]}</Text>
              ) : isFocus ? (
                <View className="h-7 w-0.5 bg-ink" />
              ) : null}
            </View>
          );
        })}
      </View>
      <TextInput
        ref={input}
        value={value}
        onChangeText={(text) => onChange(text.replace(/\D/g, "").slice(0, LENGTH))}
        editable={editable}
        autoFocus={autoFocus}
        keyboardType="number-pad"
        textContentType="oneTimeCode"
        autoComplete="one-time-code"
        maxLength={LENGTH}
        accessibilityLabel="6-digit code"
        caretHidden
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        className="absolute inset-0 text-surface opacity-0"
      />
    </Pressable>
  );
}
