import type { ReactNode } from "react";
import { useState } from "react";
import { Pressable, TextInput, View, type StyleProp, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Icon, Spinner, Text, type IconName } from "@/components/ui";
import { cn } from "@/lib/cn";

/**
 * The handoff's search-flow surfaces: the 44 pt back circle, 20 pt gutters,
 * 28 pt page headings, 16 pt cards, 56 pt buttons, 28 pt pills and the
 * bottom sheet. They are presentation only; every action is passed in.
 */

export function NavBack({
  onPress,
  overlay,
  topInset = true,
  accessibilityLabel = "Back",
  className,
}: {
  onPress: () => void;
  /** Glass circle over a photo or map. */
  overlay?: boolean;
  /** Off when the circle floats inside an already-inset map or photo. */
  topInset?: boolean;
  accessibilityLabel?: string;
  className?: string;
}) {
  const insets = useSafeAreaInsets();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      hitSlop={8}
      onPress={onPress}
      style={topInset ? { marginTop: insets.top } : undefined}
      className={cn(
        "size-11 items-center justify-center rounded-full active:opacity-70",
        overlay ? "bg-glass" : "border border-border bg-surface",
        className,
      )}
    >
      <Icon name="chevronLeft" size={24} tone="ink" />
    </Pressable>
  );
}

export function PageHeading({
  eyebrow,
  title,
  description,
  children,
  className,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <View className={cn("gap-2", className)}>
      {eyebrow ? (
        <Text variant="caption" tone="muted" className="font-jakarta-medium">
          {eyebrow}
        </Text>
      ) : null}
      {description ? <Text tone="muted">{description}</Text> : null}
      {children}
    </View>
  );
}

type NoticeTone = "info" | "success" | "neutral" | "danger" | "warning";

const NOTICE: Record<NoticeTone, { container: string; icon: IconName; tone: "info" | "success" | "muted" | "danger" | "ink" }> = {
  info: { container: "bg-info-soft", icon: "help", tone: "info" },
  success: { container: "bg-success-soft", icon: "success", tone: "success" },
  neutral: { container: "bg-surface-muted", icon: "help", tone: "muted" },
  danger: { container: "bg-danger-soft", icon: "error", tone: "danger" },
  warning: { container: "bg-primary-soft", icon: "warning", tone: "ink" },
};

/** The 16 pt alert card from the handoff. */
export function Notice({
  tone = "info",
  title,
  message,
  icon,
  onDismiss,
  action,
  className,
}: {
  tone?: NoticeTone;
  title?: string;
  message?: string;
  icon?: IconName;
  onDismiss?: () => void;
  action?: { label: string; onPress: () => void };
  className?: string;
}) {
  const theme = NOTICE[tone];
  return (
    <View accessibilityRole="alert" accessibilityLiveRegion="polite" className={cn("flex-row items-start gap-3 rounded-lg p-4", theme.container, className)}>
      <Icon name={icon ?? theme.icon} size={20} tone={theme.tone} />
      <View className="min-w-0 flex-1">
        {title ? <Text variant="subtitle">{title}</Text> : null}
        {message ? (
          <Text variant="caption" tone={tone === "danger" ? "danger" : "ink"} className={cn(title && "mt-0.5")}>
            {message}
          </Text>
        ) : null}
        {action ? (
          <Pressable accessibilityRole="button" onPress={action.onPress} className="min-h-11 justify-center active:opacity-70">
            <Text variant="caption" className="font-jakarta-semibold underline">
              {action.label}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {onDismiss ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Dismiss" hitSlop={12} onPress={onDismiss} className="active:opacity-70">
          <Icon name="close" size={20} tone={tone === "danger" ? "danger" : "ink"} />
        </Pressable>
      ) : null}
    </View>
  );
}

export function Card({
  children,
  variant = "surface",
  className,
  style,
}: {
  children: ReactNode;
  variant?: "surface" | "lavender" | "muted";
  className?: string;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <View
      className={cn(
        "rounded-lg p-5",
        variant === "surface" && "border border-border bg-surface",
        variant === "lavender" && "bg-lavender-soft",
        variant === "muted" && "bg-surface-muted",
        className,
      )}
      style={style}
    >
      {children}
    </View>
  );
}

export function Divider({ className }: { className?: string }) {
  return <View className={cn("h-px bg-border", className)} />;
}

export function SectionLabel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <Text variant="label" className={cn("font-jakarta-medium", className)}>
      {children}
    </Text>
  );
}

/** The handoff's danger-outline fill: white button, danger border and text. */
export function DangerButton({
  title,
  onPress,
  loading,
  disabled,
}: {
  title: string;
  onPress: () => void;
  loading?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled: !!(disabled || loading), busy: !!loading }}
      disabled={disabled || loading}
      onPress={onPress}
      className={cn(
        "h-14 flex-row items-center justify-center rounded-full border border-danger bg-surface active:opacity-70",
        disabled && "opacity-40",
      )}
    >
      {loading ? <Spinner tone="danger" /> : <Text variant="button" tone="danger">{title}</Text>}
    </Pressable>
  );
}

/** The handoff's text-only button: 44 pt tap area, no fill or border. */
export function TextAction({
  title,
  onPress,
  tone = "ink",
  align = "left",
  disabled,
  icon,
  className,
}: {
  title: string;
  onPress: () => void;
  tone?: "ink" | "accent" | "danger";
  align?: "left" | "center";
  disabled?: boolean;
  icon?: IconName;
  className?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      className={cn("min-h-11 flex-row items-center justify-center gap-2 active:opacity-70", align === "left" && "justify-start", disabled && "opacity-40", className)}
    >
      {icon ? <Icon name={icon} size={18} tone={tone === "danger" ? "danger" : tone} /> : null}
      <Text variant="button" tone={tone}>
        {title}
      </Text>
    </Pressable>
  );
}

function InfoRow({ icon, label, value, missing }: { icon: IconName; label: string; value: string; missing?: boolean }) {
  return (
    <View className={cn("flex-row items-start gap-3", missing ? "my-1 rounded-md bg-primary-soft px-3 py-3" : "py-3")}>
      <View className="pt-0.5">
        <Icon name={missing ? "warning" : icon} size={20} tone={missing ? "ink" : "ink"} />
      </View>
      <View className="min-w-0 flex-1">
        <Text variant="caption" tone={missing ? "ink" : "muted"}>
          {label}
        </Text>
        <Text variant="body" className="mt-0.5 font-jakarta-medium tabular-nums">
          {missing ? "Missing" : value}
        </Text>
      </View>
    </View>
  );
}

export type InfoRowData = { icon: IconName; label: string; value: string; missing?: boolean };

/** A bordered card of labelled rows, each row separated by a hairline. */
export function RowsCard({ rows, className }: { rows: InfoRowData[]; className?: string }) {
  return (
    <View className={cn("rounded-lg border border-border bg-surface px-5 py-2", className)}>
      {rows.map((row, index) => (
        <View key={`${row.label}-${index}`} className={cn(index > 0 && !row.missing && "border-t border-border")}>
          <InfoRow {...row} />
        </View>
      ))}
    </View>
  );
}

/** A label/value pair for costs, search summaries and listing facts. */
export function KeyValueRow({
  label,
  value,
  first,
  className,
}: {
  label: string;
  value: string;
  first?: boolean;
  className?: string;
}) {
  return (
    <View className={cn("flex-row items-start justify-between gap-4 py-3", !first && "border-t border-border", className)}>
      <Text variant="caption" tone="muted" className="w-1/2 shrink-0">
        {label}
      </Text>
      <Text variant="body" className="flex-1 text-right font-jakarta-medium tabular-nums">
        {value}
      </Text>
    </View>
  );
}

export function Field({
  label,
  value,
  onChangeText,
  placeholder,
  icon,
  prefix,
  suffix,
  invalid,
  message,
  helper,
  disabled,
  multiline,
  keyboardType,
  autoFocus,
  accessibilityLabel,
  maxLength,
  className,
}: {
  label?: string;
  value: string;
  onChangeText: (value: string) => void;
  placeholder?: string;
  icon?: IconName;
  prefix?: string;
  suffix?: string;
  invalid?: boolean;
  message?: string;
  helper?: string;
  disabled?: boolean;
  multiline?: boolean;
  keyboardType?: "default" | "number-pad" | "email-address";
  autoFocus?: boolean;
  accessibilityLabel?: string;
  maxLength?: number;
  className?: string;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <View className={cn("gap-2", className)}>
      {label ? <Text variant="label">{label}</Text> : null}
      <View
        className={cn(
          "flex-row gap-3 rounded-md border px-4",
          multiline ? "min-h-24 items-start py-4" : "h-14 items-center",
          disabled ? "bg-surface-muted" : "bg-surface",
          invalid ? "border-2 border-danger" : focused && !disabled ? "border-ink" : "border-border",
        )}
      >
        {icon ? <Icon name={icon} size={20} tone={disabled ? "subtle" : "muted"} /> : null}
        {prefix ? <Text variant="body" className="font-jakarta-semibold">{prefix}</Text> : null}
        <TextInput
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor="#9AA1B4"
          editable={!disabled}
          multiline={multiline}
          autoFocus={autoFocus}
          keyboardType={keyboardType}
          maxLength={maxLength}
          accessibilityLabel={accessibilityLabel ?? label ?? placeholder}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          className={cn(
            "flex-1 font-jakarta text-ink",
            multiline ? "min-h-16 text-body" : "h-full text-input",
            disabled && "text-ink-muted",
          )}
        />
        {suffix ? <Text variant="caption" tone="muted">{suffix}</Text> : null}
      </View>
      {invalid && message ? (
        <View className="flex-row items-start gap-1.5">
          <Icon name="error" size={16} tone="danger" />
          <Text variant="caption" tone="ink" className="flex-1">{message}</Text>
        </View>
      ) : helper ? (
        <Text variant="footnote" tone="muted">{helper}</Text>
      ) : null}
    </View>
  );
}

export function Segments<T extends string>({
  options,
  value,
  onChange,
  disabled,
  small,
  className,
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  small?: boolean;
  className?: string;
}) {
  return (
    <View
      accessibilityRole="tablist"
      className={cn("h-11 flex-row rounded-md bg-surface-muted p-0.5", disabled && "opacity-40", className)}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected, disabled: !!disabled }}
            disabled={disabled}
            onPress={() => onChange(option.value)}
            className={cn("h-10 flex-1 items-center justify-center rounded-md px-1", selected && "bg-surface shadow-card")}
          >
            <Text variant={small ? "caption" : "label"} className={selected ? "font-jakarta-semibold" : undefined} numberOfLines={1}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** The fixed footer from the handoff: 56 pt buttons above the home indicator. */
export function BottomBar({
  children,
  className,
  bordered = true,
}: {
  children: ReactNode;
  className?: string;
  bordered?: boolean;
}) {
  const insets = useSafeAreaInsets();
  return (
    <View
      className={cn("bg-surface px-5 pt-3", bordered && "border-t border-border", className)}
      style={{ paddingBottom: insets.bottom + 12 }}
    >
      {children}
    </View>
  );
}

/** A bottom sheet. Pass `scrim={false}` for the map picker, which stays interactive. */
export function Sheet({
  children,
  onScrimPress,
  scrim = true,
  className,
  testID,
}: {
  children: ReactNode;
  onScrimPress?: () => void;
  scrim?: boolean;
  className?: string;
  testID?: string;
}) {
  const insets = useSafeAreaInsets();
  return (
    <View className="absolute inset-0" pointerEvents="box-none">
      {scrim ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onScrimPress} className="absolute inset-0 bg-scrim" />
      ) : null}
      <View
        testID={testID}
        className={cn("absolute inset-x-0 bottom-0 rounded-t-xl bg-surface px-5 shadow-overlay", className)}
        style={{ paddingBottom: insets.bottom + 20 }}
      >
        <View className="mx-auto mb-4 mt-2 h-1.5 w-9 rounded-full bg-border" />
        {children}
      </View>
    </View>
  );
}

export function Tile({
  icon,
  tone = "lavender",
  className,
}: {
  icon: IconName;
  tone?: "lavender" | "success" | "muted";
  className?: string;
}) {
  const container = {
    lavender: "bg-lavender-soft",
    success: "bg-success-soft",
    muted: "bg-surface-muted",
  }[tone];
  const iconTone = {
    lavender: "accent",
    success: "success",
    muted: "ink",
  }[tone] as "accent" | "success" | "ink";
  return (
    <View className={cn("size-14 items-center justify-center rounded-lg", container, className)}>
      <Icon name={icon} size={28} tone={iconTone} />
    </View>
  );
}

/** A 44 pt chip, matching the captured-details chips in the handoff. */
export function HandoffChip({
  icon,
  label,
  onPress,
  selected,
  className,
}: {
  icon?: IconName;
  label: string;
  onPress?: () => void;
  selected?: boolean;
  className?: string;
}) {
  const content = (
    <View
      className={cn(
        "h-11 flex-row items-center gap-2 rounded-sm border bg-surface px-3.5",
        selected ? "border-ink bg-lavender-soft" : "border-border",
        className,
      )}
    >
      {selected ? (
        <Icon name="check" size={16} tone="ink" />
      ) : icon ? (
        <Icon name={icon} size={16} tone="ink" />
      ) : null}
      <Text variant="label" numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
  if (!onPress) return content;
  return (
    <Pressable accessibilityRole="button" onPress={onPress} className="active:opacity-70">
      {content}
    </Pressable>
  );
}

export function PillRow({ children, className }: { children: ReactNode; className?: string }) {
  return <View className={cn("flex-row flex-wrap items-center gap-2", className)}>{children}</View>;
}

/** A muted block that stands in for a photo the guest has not been shown. */
export function PhotoSlot({
  className,
  label = "Photo slot \u00b7 licensed apartment photo",
  children,
}: {
  className?: string;
  label?: string;
  children?: ReactNode;
}) {
  return (
    <View className={cn("items-center justify-center bg-surface-muted", className)}>
      <View className="absolute bottom-3 left-3 flex-row items-center gap-1.5 rounded-sm bg-surface px-2 py-1">
        <Icon name="listings" size={14} tone="ink" />
        <Text variant="footnote" tone="ink">{label}</Text>
      </View>
      {children}
    </View>
  );
}

export function NoMediaBlock({
  className,
  message = "Photos not approved yet.",
  style,
}: {
  className?: string;
  message?: string;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <View className={cn("items-center justify-center gap-2 bg-surface-muted px-6", className)} style={style}>
      <Icon name="listings" size={24} tone="subtle" />
      <Text variant="caption" className="text-center">{message}</Text>
    </View>
  );
}

export type TimelineStep = { label: string; state: "done" | "current" | "future"; note?: string };

export function Timeline({ steps, className }: { steps: TimelineStep[]; className?: string }) {
  return (
    <View className={className}>
      {steps.map((step, index) => {
        const last = index === steps.length - 1;
        return (
          <View key={`${step.label}-${index}`} className="flex-row gap-3.5">
            <View className="items-center">
              <View
                className={cn(
                  "size-6 items-center justify-center rounded-full border-2",
                  step.state === "done" && "border-ink bg-ink",
                  step.state === "current" && "border-lavender bg-lavender",
                  step.state === "future" && "border-border bg-surface",
                )}
              >
                {step.state === "done" ? <Icon name="check" size={14} tone="inverse" /> : null}
                {step.state === "current" ? <View className="size-2 rounded-full bg-ink" /> : null}
              </View>
              {!last ? (
                <View className={cn("w-0.5 flex-1", step.state === "done" ? "bg-ink" : "bg-border")} style={{ minHeight: 20 }} />
              ) : null}
            </View>
            <View className={cn("flex-1", last ? "pb-0" : "pb-5")}>
              <View className="flex-row items-center gap-2">
                <Text variant="body" tone={step.state === "future" ? "muted" : "ink"} className={step.state === "future" ? "font-jakarta-medium" : "font-jakarta-semibold"}>
                  {step.label}
                </Text>
                {step.note ? <Text variant="footnote" tone="muted">{step.note}</Text> : null}
              </View>
            </View>
          </View>
        );
      })}
    </View>
  );
}

export function CountLine({ children }: { children: string }) {
  return (
    <Text variant="caption" tone="muted" className="tabular-nums">
      {children}
    </Text>
  );
}
