import { useState, type ReactNode } from "react";
import { TextInput, View, type TextInputProps } from "react-native";

import { Icon, Text, type IconName } from "@/components/ui";
import { cn } from "@/lib/cn";

import { FieldError } from "./auth-scaffold";

/**
 * The handoff's 56 pt field: 15 pt label above, 12 radius, 1 px border,
 * 2 pt ink on focus, danger border and message when invalid.
 */
export function EntryField({
  label,
  value,
  onChangeText,
  placeholder,
  icon,
  invalid,
  message,
  helper,
  disabled,
  prefix,
  trailing,
  multiline,
  ...inputProps
}: {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  placeholder?: string;
  icon?: IconName;
  invalid?: boolean;
  message?: string;
  helper?: string;
  disabled?: boolean;
  prefix?: string;
  trailing?: ReactNode;
  multiline?: boolean;
} & Pick<
  TextInputProps,
  | "keyboardType"
  | "textContentType"
  | "autoCapitalize"
  | "autoCorrect"
  | "autoFocus"
  | "returnKeyType"
  | "onSubmitEditing"
  | "maxLength"
  | "editable"
>) {
  const [focused, setFocused] = useState(false);
  return (
    <View className="gap-2">
      <Text variant="label">{label}</Text>
      <View
        className={cn(
          "flex-row gap-3 rounded-md px-4",
          multiline ? "min-h-24 items-start py-4" : "h-14 items-center",
          invalid
            ? "border-2 border-danger bg-surface"
            : focused && !disabled
              ? "border-2 border-ink bg-surface"
              : "border border-border bg-surface",
          disabled && "bg-surface-muted",
        )}
      >
        {icon ? <Icon name={icon} size={20} tone={disabled ? "subtle" : "muted"} /> : null}
        {prefix ? <Text className="font-jakarta-semibold">{prefix}</Text> : null}
        <TextInput
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor="#9AA1B4"
          editable={!disabled}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          accessibilityLabel={label}
          multiline={multiline}
          className={cn(
            "flex-1 font-jakarta text-ink",
            multiline ? "min-h-16 text-body" : "h-full text-input",
            disabled && "text-ink-muted",
          )}
          {...inputProps}
        />
        {trailing}
      </View>
      {invalid && message ? (
        <FieldError message={message} />
      ) : helper ? (
        <Text variant="footnote" tone="muted">
          {helper}
        </Text>
      ) : null}
    </View>
  );
}
