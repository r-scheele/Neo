import { useRouter } from "expo-router";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { Icon, type IconName, Text } from "@/components/ui";
import { cn } from "@/lib/cn";

/**
 * The Neo Homes handoff primitives. These mirror the shipped design frames:
 * 28 pt status pills, 44/64 lavender icon tiles, bordered stat cards, 60 pt list
 * rows and large tab-page titles.
 */

export function Pill({
  label,
  tone = "neutral",
  icon,
  variant = "default",
  className,
}: {
  label: string;
  tone?: "success" | "danger" | "info" | "neutral" | "attention" | "promo";
  icon?: IconName;
  /**
   * `outlineCheck` is the handoff's match-alert pill: success-soft track, a
   * green outlined circle-check and an ink label. It ignores `tone` and `icon`.
   */
  variant?: "default" | "outlineCheck";
  className?: string;
}) {
  const outlineCheck = variant === "outlineCheck";
  const toneClass = {
    success: "bg-success-soft",
    danger: "bg-danger-soft",
    info: "bg-info-soft",
    neutral: "bg-surface-muted",
    attention: "bg-primary-soft",
    promo: "bg-lavender-soft",
  }[tone];
  const textTone = {
    success: "success",
    danger: "danger",
    info: "info",
    neutral: "muted",
    attention: "ink",
    promo: "accent",
  }[tone] as "success" | "danger" | "info" | "muted" | "ink" | "accent";
  return (
    <View className={cn("h-7 flex-row items-center gap-1.5 self-start rounded-sm px-2.5", outlineCheck ? "bg-success-soft" : toneClass, className)}>
      {outlineCheck ? (
        <Icon name="checkCircle" size={16} tone="success" />
      ) : icon ? (
        <Icon name={icon} size={16} tone={textTone} />
      ) : null}
      <Text variant="caption" tone={outlineCheck ? "ink" : textTone} className="font-jakarta-medium">
        {label}
      </Text>
    </View>
  );
}

/**
 * The handoff's 51 × 31 pt switch: white 27 pt knob on the ink track when on,
 * border-token track when off. The 31 pt track keeps the card's rhythm; an 8 pt
 * hitSlop gives it the handoff's 44 pt tap target. `ui/toggle`'s native Switch
 * stays the default everywhere else.
 */
export function HandoffSwitch({
  value,
  onValueChange,
  disabled,
  accessibilityLabel,
  className,
}: {
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
  accessibilityLabel?: string;
  className?: string;
}) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: value, disabled: !!disabled }}
      disabled={disabled}
      hitSlop={8}
      onPress={() => onValueChange(!value)}
      className={cn(
        "h-[31px] w-[51px] rounded-full",
        value ? "bg-ink" : "bg-border",
        disabled && "opacity-40",
        className,
      )}
    >
      <View
        className={cn(
          "absolute top-0.5 h-[27px] w-[27px] rounded-full bg-surface shadow-raised",
          value ? "right-0.5" : "left-0.5",
        )}
      />
    </Pressable>
  );
}

export function IconTile({
  icon,
  size = 36,
  variant = "muted",
  className,
}: {
  icon: IconName;
  size?: 36 | 44 | 64;
  variant?: "lavender" | "muted" | "primary";
  className?: string;
}) {
  return (
    <View
      className={cn(
        "items-center justify-center rounded-md",
        variant === "lavender" ? "bg-lavender-soft" : variant === "primary" ? "bg-primary-soft" : "bg-surface-muted",
        size === 64 ? "size-16" : size === 44 ? "size-11" : "size-9",
        className,
      )}
    >
      <Icon name={icon} size={size === 64 ? 28 : size === 44 ? 22 : 20} tone="ink" />
    </View>
  );
}

export function SectionHeader({
  title,
  count,
  actionLabel = "See all",
  onPress,
}: {
  title: string;
  count?: number;
  actionLabel?: string;
  onPress?: () => void;
}) {
  return (
    <View className="min-h-11 flex-row items-center justify-between">
      <View className="flex-row items-baseline gap-2">
        <Text variant="title">{title}</Text>
        {typeof count === "number" ? (
          <Text variant="caption" tone="muted" className="tabular-nums">
            {count}
          </Text>
        ) : null}
      </View>
      {onPress ? (
        <Pressable accessibilityRole="link" hitSlop={8} onPress={onPress} className="min-h-11 justify-center active:opacity-70">
          <Text variant="label" tone="accent" className="font-jakarta-semibold">
            {actionLabel}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function StatsCard({ items }: { items: { label: string; value: number; onPress?: () => void }[] }) {
  return (
    <View className="flex-row overflow-hidden rounded-lg border border-border bg-surface">
      {items.map((item, index) => {
        const content = (
          <View className={cn("flex-1 px-4 py-3.5", index > 0 && "border-l border-border")}>
            <Text variant="stat" className="tabular-nums">
              {item.value}
            </Text>
            <Text variant="footnote" tone="muted" className="mt-0.5">
              {item.label}
            </Text>
          </View>
        );
        return item.onPress ? (
          <Pressable key={item.label} accessibilityRole="button" onPress={item.onPress} className="flex-1 active:opacity-70">
            {content}
          </Pressable>
        ) : (
          <View key={item.label} className="flex-1">
            {content}
          </View>
        );
      })}
    </View>
  );
}

export function ListGroup({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <View className={cn("overflow-hidden rounded-lg border border-border bg-surface", className)}>{children}</View>
  );
}

export function ListRow({
  icon,
  title,
  subtitle,
  trailing,
  leading,
  onPress,
  first,
  className,
}: {
  icon?: IconName;
  title: string;
  subtitle?: string;
  trailing?: ReactNode;
  leading?: ReactNode;
  onPress?: () => void;
  first?: boolean;
  className?: string;
}) {
  const row = (
    <View className={cn("min-h-[60px] flex-row items-center gap-3.5 px-4 py-2.5", className)}>
      {leading ?? (icon ? <IconTile icon={icon} variant="muted" /> : null)}
      <View className="min-w-0 flex-1">
        <Text variant="body" className="font-jakarta-medium" numberOfLines={2}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="caption" tone="muted" className="mt-0.5" numberOfLines={2}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {trailing}
      {onPress ? <Icon name="chevronRight" size={20} tone="subtle" /> : null}
    </View>
  );
  const content = onPress ? (
    <Pressable accessibilityRole="button" onPress={onPress} className="active:bg-surface-muted">
      {row}
    </Pressable>
  ) : (
    row
  );
  return (
    <View>
      {!first ? (
        <View className={cn("h-px bg-border", icon || leading ? "ml-[66px]" : "ml-4")} />
      ) : null}
      {content}
    </View>
  );
}

export function EmptyBlock({
  icon,
  title,
  message,
  action,
  className,
}: {
  icon: IconName;
  title: string;
  message: string;
  action?: { title: string; onPress: () => void; icon?: IconName };
  className?: string;
}) {
  return (
    <View className={cn("items-center px-6", className)}>
      <View className="size-14 items-center justify-center rounded-md bg-lavender-soft">
        <Icon name={icon} size={24} tone="ink" />
      </View>
      <Text variant="title" accessibilityRole="header" className="mt-4 text-center">
        {title}
      </Text>
      <Text tone="muted" className="mt-2 max-w-[320px] text-center">
        {message}
      </Text>
      {action ? (
        <Pressable
          accessibilityRole="button"
          onPress={action.onPress}
          className="mt-5 h-14 w-full max-w-[300px] flex-row items-center justify-center gap-2 rounded-full bg-primary px-6 active:opacity-90"
        >
          {action.icon ? <Icon name={action.icon} size={20} tone="ink" /> : null}
          <Text variant="button">{action.title}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function SettingsList({
  items,
}: {
  items: { icon: IconName; label: string; route: string }[];
}) {
  const router = useRouter();
  return (
    <ListGroup>
      {items.map((item, index) => (
        <ListRow
          key={item.label}
          icon={item.icon}
          title={item.label}
          first={index === 0}
          onPress={() => { void router.push(item.route as never); }}
        />
      ))}
    </ListGroup>
  );
}

/** The handoff's marked photo slot: hatching and an optional caption tag. */
export function PhotoSlot({
  width,
  height,
  tag,
  className,
}: {
  width?: number;
  height: number;
  tag?: string;
  className?: string;
}) {
  return (
    <View className={cn("overflow-hidden rounded-md bg-surface-muted", className)} style={{ width: width ?? "100%", height }}>
      <View pointerEvents="none" className="absolute inset-0 overflow-hidden">
        {Array.from({ length: Math.ceil((height + 360) / (height < 120 ? 8 : 14)) + 8 }).map((_, index) => (
          <View
            key={index}
            className="absolute h-px bg-border"
            style={{
              width: 900,
              left: -410,
              top: index * (height < 120 ? 8 : 14),
              transform: [{ rotate: "-45deg" }],
            }}
          />
        ))}
      </View>
      {tag ? (
        <View className="absolute bottom-3 left-3 flex-row items-center gap-1.5 rounded-sm bg-surface px-2 py-1">
          <Icon name="listings" size={14} tone="ink" />
          <Text variant="footnote">{tag}</Text>
        </View>
      ) : null}
    </View>
  );
}
