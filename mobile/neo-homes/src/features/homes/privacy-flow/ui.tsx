import type { ReactNode } from "react";
import { Pressable, View, type StyleProp, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { IconTile } from "@/components/homes/handoff";
import { Button, Icon, Skeleton, Text, Toggle, type IconName } from "@/components/ui";
import { cn } from "@/lib/cn";
import {
  BottomBar,
  Card,
  CountLine,
  DangerButton,
  Divider,
  Field,
  HandoffChip,
  KeyValueRow,
  NoMediaBlock,
  Notice,
  PageHeading,
  SectionLabel,
  Segments,
  Sheet,
  TextAction,
  Tile,
  Timeline,
  type InfoRowData,
  type TimelineStep,
} from "@/features/homes/search-flow/ui";

export {
  BottomBar,
  Button,
  Card,
  CountLine,
  DangerButton,
  Divider,
  Field,
  HandoffChip,
  KeyValueRow,
  NoMediaBlock,
  Notice,
  PageHeading,
  SectionLabel,
  Segments,
  Sheet,
  TextAction,
  Tile,
  Timeline,
  Toggle,
  type InfoRowData,
  type TimelineStep,
};

/**
 * The handoff's back circle. `search-flow/ui` keeps the shared 24 pt chevron for
 * every other flow; the privacy surfaces draw the handoff's smaller 18 pt one.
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
      <Icon name="chevronLeft" size={18} tone="ink" />
    </Pressable>
  );
}

export function ScreenHeader({
  onBack,
  title,
  subtitle,
  description,
  children,
}: {
  onBack: () => void;
  title: string;
  subtitle?: string;
  description?: string;
  children?: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    <View className="gap-3 px-5" style={{ paddingTop: insets.top + 12 }}>
      <View className="flex-row">
        <NavBack onPress={onBack} topInset={false} />
      </View>
      <View>
        <PageHeading title={title} description={description ?? subtitle}>
          {children}
        </PageHeading>
      </View>
    </View>
  );
}

/** A group heading, e.g. "Phone alerts" or "Delete a search". */
export function SectionHeading({
  title,
  action,
  className,
}: {
  title: string;
  action?: { label: string; onPress: () => void };
  className?: string;
}) {
  return (
    <View className={cn("min-h-11 flex-row items-center justify-between", className)}>
      <Text variant="title" accessibilityRole="header" className="flex-1">
        {title}
      </Text>
      {action ? <TextAction title={action.label} onPress={action.onPress} tone="accent" /> : null}
    </View>
  );
}

/** The app's 16 pt list group, used for rows inside a section. */
export function RowGroup({ children, className }: { children: ReactNode; className?: string }) {
  return <View className={cn("overflow-hidden rounded-lg border border-border bg-surface", className)}>{children}</View>;
}

/** A 60 pt row inside a RowGroup, with separators handled by `first`. */
export function PrivacyRow({
  icon,
  leading,
  title,
  subtitle,
  detail,
  trailing,
  onPress,
  first,
  className,
}: {
  icon?: IconName;
  leading?: ReactNode;
  title: string;
  subtitle?: string;
  /** Extra content under the subtitle, e.g. a status pill. */
  detail?: ReactNode;
  trailing?: ReactNode;
  onPress?: () => void;
  first?: boolean;
  className?: string;
}) {
  const row = (
    <View className={cn("min-h-15 flex-row items-center gap-3.5 px-4 py-3", !first && "border-t border-border", className)}>
      {leading ?? (icon ? <IconTile icon={icon} variant="muted" /> : null)}
      <View className="min-w-0 flex-1 gap-0.5">
        <Text variant="subtitle" className="font-jakarta-medium" numberOfLines={2}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="caption" tone="muted" numberOfLines={2}>
            {subtitle}
          </Text>
        ) : null}
        {detail}
      </View>
      {trailing}
      {onPress ? <Icon name="chevronRight" size={20} tone="subtle" /> : null}
    </View>
  );
  return onPress ? (
    <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={onPress} className="active:bg-surface-muted">
      {row}
    </Pressable>
  ) : (
    row
  );
}

/** A labeled switch row, matching the handoff's settings rows. */
export function ToggleRow({
  title,
  description,
  value,
  onValueChange,
  disabled,
  className,
}: {
  title: string;
  description?: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <View className={cn("min-h-14 flex-row items-center gap-4 py-2", className)}>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text variant="subtitle" className="font-jakarta-medium">
          {title}
        </Text>
        {description ? (
          <Text variant="caption" tone="muted">
            {description}
          </Text>
        ) : null}
      </View>
      <Toggle value={value} onValueChange={onValueChange} disabled={disabled} accessibilityLabel={title} />
    </View>
  );
}

/** A radio row for the report reasons. */
export function RadioRow({
  label,
  selected,
  onPress,
  disabled,
  first,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
  disabled?: boolean;
  first?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected, disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      className={cn("min-h-13 flex-row items-center gap-3 px-4 py-2 active:bg-surface-muted", !first && "border-t border-border", disabled && "opacity-40")}
    >
      <View
        className={cn("size-6 rounded-full", selected ? "border-ink bg-ink" : "border border-ink-muted")}
        style={selected ? { borderWidth: 7 } : undefined}
      />
      <Text variant="subtitle" className="flex-1 font-jakarta-medium">
        {label}
      </Text>
    </Pressable>
  );
}

export function SkeletonRows({ count = 4, tile = true }: { count?: number; tile?: boolean }) {
  return (
    <RowGroup>
      {Array.from({ length: count }).map((_, index) => (
        <View key={index} className={cn("flex-row items-center gap-3.5 px-4 py-3.5", index > 0 && "border-t border-border")}>
          {tile ? <Skeleton className="size-11 rounded-lg" /> : null}
          <View className="flex-1 gap-2">
            <Skeleton className="h-3.5 w-3/5 rounded-sm" />
            <Skeleton className="h-3 w-2/5 rounded-sm" />
          </View>
        </View>
      ))}
    </RowGroup>
  );
}

export function SkeletonCard({ className, style }: { className?: string; style?: StyleProp<ViewStyle> }) {
  return <Skeleton className={cn("w-full rounded-lg", className)} style={style} />;
}

/** The handoff's centered empty panel inside a flat card. */
export function EmptyPanel({
  icon,
  title,
  message,
  action,
  className,
}: {
  icon: IconName;
  title: string;
  message?: string;
  action?: { title: string; onPress: () => void };
  className?: string;
}) {
  return (
    <View className={cn("items-center rounded-lg bg-surface px-6 py-6", className)}>
      <View className="size-14 items-center justify-center rounded-lg bg-lavender-soft">
        <Icon name={icon} size={26} tone="accent" />
      </View>
      <Text variant="title" accessibilityRole="header" className="mt-4 text-center">
        {title}
      </Text>
      {message ? (
        <Text tone="muted" className="mt-2 w-4/5 text-center">
          {message}
        </Text>
      ) : null}
      {action ? (
        <View className="mt-5 w-full">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={action.title}
            onPress={action.onPress}
            className="h-14 items-center justify-center rounded-full border border-border bg-surface active:opacity-80"
          >
            <Text variant="button">{action.title}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

export function Footnote({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <Text variant="footnote" tone="muted" className={cn("px-5", className)}>
      {children}
    </Text>
  );
}
