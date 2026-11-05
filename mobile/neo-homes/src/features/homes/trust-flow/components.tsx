import { SymbolView } from "expo-symbols";
import medium from "expo-symbols/androidWeights/medium";
import { styled } from "nativewind";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Icon, Skeleton, Text, tones, type IconName, type Tone } from "@/components/ui";
import { cn } from "@/lib/cn";

import {
  CONNECTION_MESSAGE,
  FlowAlert,
  FlowButton,
  FlowIcon,
  FlowSheet,
  flowErrorMessage,
  Field,
  Photo,
  ScreenFooter,
  SummaryRows,
  TextLink,
} from "@/features/homes/listings-flow/components/bits";

/** The handoff primitives shared by the inspection and staff screens. */
export {
  CONNECTION_MESSAGE,
  Field,
  FlowAlert,
  FlowButton,
  FlowIcon,
  FlowSheet,
  flowErrorMessage,
  Photo,
  ScreenFooter,
  SummaryRows,
  TextLink,
};

/* -------------------------------------------------------------------------- */
/* Missing staff glyphs                                                        */
/* -------------------------------------------------------------------------- */

const trustIcons = {
  flag: { ios: "flag.fill", android: "flag", web: "flag" },
  shield: { ios: "checkmark.shield.fill", android: "verified_user", web: "verified_user" },
  shieldWarning: { ios: "exclamationmark.shield.fill", android: "gpp_maybe", web: "gpp_maybe" },
  chart: { ios: "chart.bar.fill", android: "bar_chart", web: "bar_chart" },
  rocket: { ios: "paperplane.fill", android: "rocket_launch", web: "rocket_launch" },
  receipt: { ios: "doc.text.fill", android: "receipt_long", web: "receipt_long" },
  ticket: { ios: "ticket", android: "confirmation_number", web: "confirmation_number" },
  image: { ios: "photo", android: "image", web: "image" },
  history: { ios: "clock.arrow.circlepath", android: "history", web: "history" },
  personCheck: { ios: "person.fill.checkmark", android: "how_to_reg", web: "how_to_reg" },
} as const;

export type TrustIconName = keyof typeof trustIcons;

const StyledTrustSymbol = styled(SymbolView, {
  className: { target: "style", nativeStyleMapping: { color: "tintColor" } },
});

export function TrustIcon({
  name,
  size = 24,
  tone = "ink",
  className,
}: {
  name: TrustIconName;
  size?: number;
  tone?: Tone;
  className?: string;
}) {
  return (
    <StyledTrustSymbol
      name={trustIcons[name]}
      size={size}
      weight={{ ios: "medium", android: medium }}
      className={cn(tones[tone], className)}
      style={{ width: size, height: size }}
    />
  );
}

/* -------------------------------------------------------------------------- */
/* Staff chrome                                                                */
/* -------------------------------------------------------------------------- */

export function StaffOnlyBadge() {
  return (
    <View className="h-7 flex-row items-center gap-1.5 rounded-sm bg-ink px-2.5">
      <TrustIcon name="shield" size={16} tone="inverse" />
      <Text variant="caption" tone="inverse" className="font-jakarta-semibold">
        Staff only
      </Text>
    </View>
  );
}

export function NavBar({ onBack, staff = false }: { onBack: () => void; staff?: boolean }) {
  const insets = useSafeAreaInsets();
  return (
    <View className="h-14 flex-row items-center justify-between px-5" style={{ marginTop: insets.top }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Back"
        hitSlop={6}
        onPress={onBack}
        className="size-11 items-center justify-center rounded-full border border-border bg-surface active:opacity-70"
      >
        <Icon name="chevronLeft" size={22} />
      </Pressable>
      {staff ? <StaffOnlyBadge /> : <View />}
    </View>
  );
}

export function PageHeading({
  title,
  subtitle,
  staff = false,
  onBack,
}: {
  title: string;
  subtitle?: string;
  staff?: boolean;
  onBack: () => void;
}) {
  return (
    <>
      <NavBar staff={staff} onBack={onBack} />
      <View className={cn("px-5", staff ? "pt-1" : "pt-2")}>
        <Text variant="heading" accessibilityRole="header">
          {title}
        </Text>
        {subtitle ? (
          <Text variant="caption" tone="muted" className={staff ? "mt-1" : "mt-2"}>
            {subtitle}
          </Text>
        ) : null}
      </View>
    </>
  );
}

/* -------------------------------------------------------------------------- */
/* Staff rows and lists                                                        */
/* -------------------------------------------------------------------------- */

export function CountBadge({ value }: { value: number }) {
  return (
    <View className="h-6 min-w-6 items-center justify-center rounded-full bg-ink px-1.5">
      <Text variant="footnote" tone="inverse" className="font-jakarta-semibold tabular-nums">
        {value}
      </Text>
    </View>
  );
}

export function StaffRow({
  icon,
  title,
  subtitle,
  subtitle2,
  trailing,
  onPress,
  first,
  dangerTile,
}: {
  icon?: ReactNode;
  title: string;
  subtitle?: string;
  subtitle2?: string;
  trailing?: ReactNode;
  onPress?: () => void;
  first?: boolean;
  dangerTile?: boolean;
}) {
  const body = (
    <View className={cn("min-h-[64px] flex-row items-center gap-3.5 px-4 py-2.5", !first && "border-t border-border")}>
      {icon ? (
        <View className={cn("size-10 items-center justify-center rounded-md", dangerTile ? "bg-danger-soft" : "bg-surface-muted")}>
          {icon}
        </View>
      ) : null}
      <View className="min-w-0 flex-1">
        <Text variant="subtitle" className="font-jakarta-semibold" numberOfLines={2}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="footnote" tone="muted" className="mt-0.5" numberOfLines={2}>
            {subtitle}
          </Text>
        ) : null}
        {subtitle2 ? (
          <Text variant="footnote" tone="muted" className="mt-0.5" numberOfLines={2}>
            {subtitle2}
          </Text>
        ) : null}
      </View>
      {trailing}
      {onPress ? <Icon name="chevronRight" size={20} tone="subtle" /> : null}
    </View>
  );
  return onPress ? (
    <Pressable accessibilityRole="button" onPress={onPress} className="active:bg-surface-muted">
      {body}
    </Pressable>
  ) : (
    body
  );
}

export function StaffListRow({
  icon,
  title,
  meta,
  pill,
  onPress,
  first,
}: {
  icon: ReactNode;
  title: string;
  meta: string;
  pill?: ReactNode;
  onPress: () => void;
  first?: boolean;
}) {
  return (
    <StaffRow
      first={first}
      icon={icon}
      title={title}
      subtitle={meta}
      onPress={onPress}
      trailing={
        pill ? (
          <View className="items-end gap-1.5">
            {pill}
          </View>
        ) : undefined
      }
    />
  );
}

/* -------------------------------------------------------------------------- */
/* Chips and notes                                                             */
/* -------------------------------------------------------------------------- */

export function SelectChip({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      className={cn(
        "h-11 flex-row items-center gap-1.5 rounded-sm border bg-surface px-3.5 active:opacity-70",
        selected ? "border-ink bg-lavender-soft" : "border-border",
      )}
    >
      {selected ? <Icon name="check" size={16} /> : null}
      <Text variant="label">{label}</Text>
    </Pressable>
  );
}

export function InfoNote({ children, icon = "help" }: { children: ReactNode; icon?: IconName }) {
  return (
    <View className="flex-row items-center gap-2 px-5">
      <Icon name={icon} size={16} tone="muted" />
      <Text variant="footnote" tone="muted" className="flex-1">
        {children}
      </Text>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Timeline                                                                    */
/* -------------------------------------------------------------------------- */

export type TimelineEntry = { label: string; state: "done" | "current" | "future"; now?: boolean; detail?: string };

export function Timeline({ items }: { items: TimelineEntry[] }) {
  return (
    <View className="rounded-lg border border-border bg-surface p-4">
      {items.map((item, index) => {
        const last = index === items.length - 1;
        return (
          <View key={`${item.label}-${index}`} className={cn("flex-row gap-3.5", !last && "pb-5")}>
            <View className="w-6 items-center">
              {item.state === "done" ? (
                <View className="size-6 items-center justify-center rounded-full bg-ink">
                  <Icon name="check" size={14} tone="inverse" />
                </View>
              ) : item.state === "current" ? (
                <View className="size-6 items-center justify-center rounded-full bg-lavender">
                  <View className="size-2 rounded-full bg-ink" />
                </View>
              ) : (
                <View className="size-6 rounded-full border-2 border-border bg-surface" />
              )}
              {!last ? <View className={cn("absolute top-6 h-full w-0.5", item.state === "done" ? "bg-ink" : "bg-border")} /> : null}
            </View>
            <View className="min-w-0 flex-1 pt-0.5">
              <View className="flex-row items-baseline gap-2">
                <Text variant="subtitle" tone={item.state === "future" ? "muted" : "ink"} className="font-jakarta-semibold">
                  {item.label}
                </Text>
                {item.now ? (
                  <Text variant="footnote" tone="muted">
                    Now
                  </Text>
                ) : null}
              </View>
              {item.detail ? (
                <Text variant="footnote" tone="muted" className="mt-0.5">
                  {item.detail}
                </Text>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Photo slots and stats                                                       */
/* -------------------------------------------------------------------------- */

export function PhotoThumb({ size = 56, className }: { size?: number; className?: string }) {
  return (
    <View className={cn("overflow-hidden rounded-md bg-surface-muted", className)} style={{ width: size, height: size }}>
      <Photo tag={null} className="size-full" />
    </View>
  );
}

export function PhotoTile({ date }: { date: string }) {
  return (
    <View className="relative overflow-hidden rounded-md">
      <Photo tag={null} className="aspect-square w-full" />
      <View className="absolute bottom-2 left-2 rounded-sm bg-surface px-1.5 py-0.5">
        <Text variant="footnote">{date}</Text>
      </View>
    </View>
  );
}

export function StatGrid({ items }: { items: { label: string; value: string }[] }) {
  return (
    <View className="overflow-hidden rounded-lg border border-border bg-surface">
      {[0, 1].map((rowIndex) => {
        const row = items.slice(rowIndex * 3, rowIndex * 3 + 3);
        if (row.length === 0) return null;
        return (
          <View key={rowIndex} className={cn("flex-row", rowIndex > 0 && "border-t border-border")}>
            {row.map((item, index) => (
              <View key={item.label} className={cn("flex-1 px-4 py-3.5", index > 0 && "border-l border-border")}>
                <Text variant="stat" className="tabular-nums">
                  {item.value}
                </Text>
                <Text variant="footnote" tone="muted" className="mt-1" numberOfLines={3}>
                  {item.label}
                </Text>
              </View>
            ))}
          </View>
        );
      })}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Empty states                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The handoff's compact centred empty block: a 56 pt tile, an optional body
 * and one full-width action. Staff screens use it without a body.
 */
export function CenteredEmpty({
  icon,
  title,
  message,
  action,
  actionDisabled,
  className,
}: {
  icon: IconName;
  title: string;
  message?: string;
  action?: { title: string; onPress: () => void };
  actionDisabled?: boolean;
  className?: string;
}) {
  return (
    <View className={cn("items-center px-6", className)}>
      <View className="size-14 items-center justify-center rounded-lg bg-surface-muted">
        <Icon name={icon} size={26} tone="ink" />
      </View>
      <Text variant="title" accessibilityRole="header" className="mt-4 text-center">
        {title}
      </Text>
      {message ? (
        <Text tone="muted" className="mt-2 max-w-[320px] text-center">
          {message}
        </Text>
      ) : null}
      {action ? (
        <View className="mt-5 w-full">
          <FlowButton title={action.title} disabled={actionDisabled} onPress={action.onPress} />
        </View>
      ) : null}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Loading states                                                              */
/* -------------------------------------------------------------------------- */

export function SkeletonRows({ count = 3 }: { count?: number }) {
  return (
    <View className="overflow-hidden rounded-lg border border-border">
      {Array.from({ length: count }).map((_, index) => (
        <View key={index} className={cn("flex-row items-center gap-3.5 px-4 py-3", index > 0 && "border-t border-border")}>
          <Skeleton className="size-10 rounded-md" />
          <View className="flex-1">
            <Skeleton className="h-4 w-3/5 rounded-sm" />
            <Skeleton className="mt-2 h-3 w-2/5 rounded-sm" />
          </View>
          <Skeleton className="h-7 w-16 rounded-sm" />
        </View>
      ))}
    </View>
  );
}

export function ErrorBanner({ message, onRetry }: { message?: string; onRetry: () => void }) {
  return (
    <FlowAlert
      tone="danger"
      message={message ?? CONNECTION_MESSAGE}
      action={{ label: "Try again", onPress: onRetry }}
    />
  );
}

export function StaffNotice({ children }: { children: ReactNode }) {
  return (
    <Text variant="footnote" tone="muted" className="px-5">
      {children}
    </Text>
  );
}
