import { SymbolView } from "expo-symbols";
import medium from "expo-symbols/androidWeights/medium";
import { styled } from "nativewind";
import { useState, type ReactNode } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Icon, Spinner, Text, tones, type IconName, type Tone } from "@/components/ui";
import { isConnectionError } from "@/components/load-error";
import { listingsErrorMessage } from "@/features/homes/listings/api";
import { cn } from "@/lib/cn";

import { PHOTO_SLOT_LABEL } from "../format";

/**
 * The Listings flow's own presentation pieces. They are deliberately local:
 * `handoff.tsx` is shared and lead-owned, so anything only the listing flow
 * needs lives here instead of being widened there.
 */

/* -------------------------------------------------------------------------- */
/* Missing flow glyphs                                                         */
/* -------------------------------------------------------------------------- */

const flowIcons = {
  photo: { ios: "photo", android: "image", web: "image" },
  photoOff: { ios: "photo.badge.exclamationmark", android: "hide_image", web: "hide_image" },
  play: { ios: "play.fill", android: "play_arrow", web: "play_arrow" },
  grip: { ios: "line.3.horizontal", android: "drag_handle", web: "drag_handle" },
  camera: { ios: "camera", android: "photo_camera", web: "photo_camera" },
  library: { ios: "photo.on.rectangle", android: "photo_library", web: "photo_library" },
  files: { ios: "folder", android: "folder", web: "folder" },
  trash: { ios: "trash", android: "delete", web: "delete" },
  pencil: { ios: "pencil", android: "edit", web: "edit" },
  currentLocation: { ios: "location.fill", android: "my_location", web: "my_location" },
} as const;

export type FlowIconName = keyof typeof flowIcons;

const StyledFlowSymbol = styled(SymbolView, {
  className: { target: "style", nativeStyleMapping: { color: "tintColor" } },
});

/** A glyph the shared icon registry does not carry yet. */
export function FlowIcon({
  name,
  size = 24,
  tone = "ink",
  className,
}: {
  name: FlowIconName;
  size?: number;
  tone?: Tone;
  className?: string;
}) {
  return (
    <StyledFlowSymbol
      name={flowIcons[name]}
      size={size}
      weight={{ ios: "medium", android: medium }}
      className={cn(tones[tone], className)}
      style={{ width: size, height: size }}
    />
  );
}

/* -------------------------------------------------------------------------- */
/* The handoff's marked photo slot                                            */
/* -------------------------------------------------------------------------- */

function PhotoStripes() {
  return (
    <View pointerEvents="none" className="absolute inset-0 overflow-hidden">
      {Array.from({ length: 26 }).map((_, index) => (
        <View
          key={index}
          className="absolute h-px bg-border"
          style={{ width: 900, left: -240, top: index * 14, transform: [{ rotate: "-45deg" }] }}
        />
      ))}
    </View>
  );
}

/**
 * A photo slot rather than a fake photo: the handoff itself ships labelled
 * slots, so the app renders the same marked placeholder until media previews
 * are exposed by the service.
 */
export function Photo({
  className,
  tag = PHOTO_SLOT_LABEL,
  children,
  style,
}: {
  className?: string;
  /** Set to null for a bare slot with no caption. */
  tag?: string | null;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <View className={cn("overflow-hidden bg-surface-muted", className)} style={style}>
      <PhotoStripes />
      {tag ? (
        <View className="absolute bottom-3 left-3 flex-row items-center gap-1.5 rounded-sm bg-surface px-2 py-1">
          <FlowIcon name="photo" size={14} />
          <Text variant="footnote">{tag}</Text>
        </View>
      ) : null}
      {children}
    </View>
  );
}

/** The 56 pt thumbnail on a listing row. */
export function ListingThumb({ hasMedia, className }: { hasMedia: boolean; className?: string }) {
  return (
    <View
      className={cn("size-18 items-center justify-center overflow-hidden rounded-md bg-surface-muted", className)}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {hasMedia ? (
        <Photo tag={null} className="size-18" />
      ) : (
        <FlowIcon name="photo" size={28} tone="ink" />
      )}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Alerts                                                                      */
/* -------------------------------------------------------------------------- */

export const CONNECTION_MESSAGE = "Neo is not reachable right now. Please try again.";
export const MISSING_FIELDS_MESSAGE = "Some details are still missing. Fill them in before you publish.";

/** The handoff always words a failed request as "Neo is not reachable". */
export function flowErrorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && isConnectionError(cause)) return CONNECTION_MESSAGE;
  return listingsErrorMessage(cause, fallback);
}

const alertTones = {
  success: { container: "bg-success-soft", tone: "success" as Tone, icon: "success" as IconName },
  danger: { container: "bg-danger-soft", tone: "danger" as Tone, icon: "error" as IconName },
  warn: { container: "bg-primary-soft", tone: "ink" as Tone, icon: "warning" as IconName },
  neutral: { container: "bg-surface-muted", tone: "ink" as Tone, icon: "warning" as IconName },
  lav: { container: "bg-lavender-soft", tone: "ink" as Tone, icon: "lock" as IconName },
  info: { container: "bg-info-soft", tone: "info" as Tone, icon: "policy" as IconName },
} as const;

export function FlowAlert({
  message,
  tone = "warn",
  title,
  action,
  onDismiss,
  className,
}: {
  message: string;
  tone?: keyof typeof alertTones;
  title?: string;
  action?: { label: string; onPress: () => void };
  onDismiss?: () => void;
  className?: string;
}) {
  const style = alertTones[tone];
  return (
    <View accessibilityRole="alert" accessibilityLiveRegion="polite" className={cn("flex-row items-start gap-3 rounded-lg p-4", style.container, className)}>
      <Icon name={style.icon} size={24} tone={style.tone} />
      <View className="min-w-0 flex-1">
        {title ? (
          <Text variant="subtitle" tone={style.tone === "danger" ? "danger" : "ink"}>
            {title}
          </Text>
        ) : null}
        <Text variant="caption" tone={style.tone === "danger" ? "danger" : tone === "success" ? "success" : "ink"} className={title ? "mt-0.5" : undefined}>
          {message}
        </Text>
        {action ? (
          <Pressable accessibilityRole="button" hitSlop={8} onPress={action.onPress} className="mt-1 min-h-11 justify-center active:opacity-70">
            <Text variant="caption" className="font-jakarta-semibold underline">
              {action.label}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {onDismiss ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Dismiss" hitSlop={12} onPress={onDismiss} className="active:opacity-70">
          <Icon name="close" size={20} />
        </Pressable>
      ) : null}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Bottom sheet                                                                */
/* -------------------------------------------------------------------------- */

export function FlowSheet({
  visible,
  title,
  onClose,
  children,
}: {
  visible: boolean;
  title?: string;
  onClose: () => void;
  children?: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  if (!visible) return null;
  return (
    <View className="absolute inset-0 z-50" style={StyleSheet.absoluteFill}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} className="absolute inset-0 bg-scrim" />
      <View
        accessibilityViewIsModal
        className="absolute bottom-0 left-0 right-0 max-h-[92%] rounded-t-xl bg-surface shadow-overlay"
        style={{ paddingBottom: Math.max(insets.bottom, 12) + 16 }}
      >
        <View className="items-center pb-4 pt-2">
          <View className="h-1.5 w-9 rounded-full bg-border" />
        </View>
        <ScrollView bounces={false} showsVerticalScrollIndicator={false} contentContainerClassName="px-5" keyboardShouldPersistTaps="handled">
          {title ? (
            <Text variant="title" accessibilityRole="header">
              {title}
            </Text>
          ) : null}
          {children}
        </ScrollView>
      </View>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Buttons                                                                     */
/* -------------------------------------------------------------------------- */

const buttonVariants = {
  primary: "bg-primary",
  secondary: "border border-border bg-surface",
  dark: "bg-ink",
  dangerfill: "border border-danger bg-surface",
  text: "bg-transparent",
} as const;

export function FlowButton({
  title,
  variant = "primary",
  size = "lg",
  loading,
  disabled,
  onPress,
  icon,
  flowIcon,
  trailingIcon,
  tone,
  className,
}: {
  title: string;
  variant?: keyof typeof buttonVariants;
  size?: "lg" | "sm";
  loading?: boolean;
  disabled?: boolean;
  onPress?: () => void;
  icon?: IconName;
  /** A glyph the shared registry does not carry yet. */
  flowIcon?: FlowIconName;
  trailingIcon?: IconName;
  /** `danger` is the text-only delete action. */
  tone?: "danger";
  className?: string;
}) {
  const inactive = !!(disabled || loading);
  const textTone: Tone = tone === "danger" ? "danger" : variant === "dark" ? "inverse" : "ink";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ disabled: inactive, busy: !!loading }}
      disabled={inactive}
      onPress={onPress}
      className={cn(
        "flex-row items-center justify-center gap-2 rounded-full active:opacity-70",
        size === "lg" ? "h-14 px-6" : "h-11 px-4",
        buttonVariants[variant],
        inactive && "opacity-40",
        className,
      )}
    >
      {loading ? (
        <Spinner tone={variant === "dark" ? "inverse" : "ink"} />
      ) : (
        <>
          {icon ? <Icon name={icon} size={size === "lg" ? 22 : 18} tone={textTone} /> : null}
          {flowIcon ? <FlowIcon name={flowIcon} size={size === "lg" ? 22 : 18} tone={textTone} /> : null}
          <Text variant={size === "lg" ? "button" : "label"} tone={textTone} className="font-jakarta-semibold">
            {title}
          </Text>
          {trailingIcon ? <Icon name={trailingIcon} size={size === "lg" ? 22 : 18} tone={textTone} /> : null}
        </>
      )}
    </Pressable>
  );
}

export function TextLink({ label, onPress, className }: { label: string; onPress?: () => void; className?: string }) {
  return (
    <Pressable accessibilityRole="link" hitSlop={8} onPress={onPress} className={cn("min-h-11 justify-center active:opacity-70", className)}>
      <Text variant="label" tone="accent" className="font-jakarta-semibold">
        {label}
      </Text>
    </Pressable>
  );
}

/* -------------------------------------------------------------------------- */
/* Chrome                                                                      */
/* -------------------------------------------------------------------------- */

export function NavBack({ onPress }: { onPress: () => void }) {
  const insets = useSafeAreaInsets();
  return (
    <View className="h-14 flex-row items-center px-5" style={{ marginTop: insets.top }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Back"
        hitSlop={6}
        onPress={onPress}
        className="size-11 items-center justify-center rounded-full border border-border bg-surface active:opacity-70"
      >
        <Icon name="chevronLeft" size={22} />
      </Pressable>
    </View>
  );
}

/** Step caption, nine-segment progress bar and the step heading. */
export function StepHeader({ step, heading, description }: { step: number; heading: string; description?: string }) {
  return (
    <View className="px-5 pt-2">
      <Text variant="caption" tone="muted" className="font-jakarta-medium tabular-nums">
        Step {step} of 9
      </Text>
      <View className="mt-2 flex-row gap-1" accessibilityRole="progressbar" accessibilityValue={{ min: 1, max: 9, now: step }}>
        {Array.from({ length: 9 }).map((_, index) => (
          <View key={index} className={cn("h-1 flex-1 rounded-full", index < step ? "bg-lavender" : "bg-border")} />
        ))}
      </View>
      <Text variant="heading" accessibilityRole="header" className="mt-5">
        {heading}
      </Text>
      {description ? (
        <Text tone="muted" className="mt-2">
          {description}
        </Text>
      ) : null}
    </View>
  );
}

/** Sticky primary action area above the safe area. */
export function ScreenFooter({
  children,
  note = "Your draft is private.",
  showNote = true,
  className,
}: {
  children: ReactNode;
  note?: string;
  showNote?: boolean;
  className?: string;
}) {
  const insets = useSafeAreaInsets();
  return (
    <View
      className={cn("border-t border-border bg-surface px-5 pt-3", className)}
      style={{ paddingBottom: Math.max(insets.bottom + 8, 20) }}
    >
      <View className="gap-3">{children}</View>
      {showNote ? (
        <View className="mt-3 flex-row items-center justify-center gap-1.5">
          <Icon name="lock" size={14} tone="muted" />
          <Text variant="footnote" tone="muted">
            {note}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Fields                                                                      */
/* -------------------------------------------------------------------------- */

export function Field({
  label,
  icon,
  prefix,
  helper,
  invalid,
  disabled,
  className,
  onFocus,
  onBlur,
  ...props
}: TextInputProps & {
  label?: string;
  icon?: IconName;
  prefix?: string;
  helper?: string;
  invalid?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <View className={className}>
      {label ? (
        <Text variant="label" className="mb-2 font-jakarta-medium">
          {label}
        </Text>
      ) : null}
      <View
        className={cn(
          "min-h-14 flex-row items-center gap-3 rounded-md border bg-surface px-4",
          invalid ? "border-danger" : focused ? "border-ink" : "border-border",
          disabled && "bg-surface-muted",
        )}
      >
        {icon ? <Icon name={icon} size={20} tone="muted" /> : null}
        {prefix ? (
          <Text variant="body" className="font-jakarta-semibold">
            {prefix}
          </Text>
        ) : null}
        <TextInput
          accessibilityLabel={label}
          editable={!disabled}
          onFocus={(event) => {
            setFocused(true);
            onFocus?.(event);
          }}
          onBlur={(event) => {
            setFocused(false);
            onBlur?.(event);
          }}
          {...props}
          className={cn(
            "font-jakarta text-input text-ink placeholder:text-ink-subtle",
            props.multiline ? "min-h-20 flex-1 py-3 text-left" : "h-full flex-1 py-0",
          )}
        />
      </View>
      {helper ? (
        <Text variant="caption" tone="muted" className="mt-2">
          {helper}
        </Text>
      ) : null}
    </View>
  );
}

/** The ink track the handoff draws for an on switch (native control, token tint). */
const InkSwitch = styled(Switch, {
  className: { target: false, nativeStyleMapping: { color: "trackColor.true" } },
});

export function SwitchRow({
  label,
  value,
  onValueChange,
  disabled,
}: {
  label: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <View className="min-h-[60px] flex-row items-center justify-between gap-4 rounded-lg border border-border bg-surface px-5 py-3.5">
      <Text variant="subtitle" className="flex-1">
        {label}
      </Text>
      <InkSwitch className="text-ink" value={value} onValueChange={onValueChange} disabled={disabled} />
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Rows and summaries                                                          */
/* -------------------------------------------------------------------------- */

/** The sheet's label/value table, matching the handoff's hairline rows. */
export function SummaryRows({ rows }: { rows: { label: string; value: string }[] }) {
  return (
    <View className="rounded-lg border border-border bg-surface px-5">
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

/** A checklist row on the review page: check when complete, otherwise Fill in. */
export function ReviewCheckRow({
  label,
  complete,
  onFillIn,
  className,
}: {
  label: string;
  complete: boolean;
  onFillIn?: () => void;
  className?: string;
}) {
  return (
    <View className={cn("min-h-13 flex-row items-center gap-3 px-4 py-2.5", className)}>
      <Icon name={complete ? "checkCircle" : "clock"} size={20} tone={complete ? "success" : "subtle"} />
      <Text variant="body" className="flex-1 font-jakarta-medium">
        {label}
      </Text>
      {!complete && onFillIn ? <TextLink label="Fill in" onPress={onFillIn} /> : null}
    </View>
  );
}

export function ChoiceCard({
  icon,
  title,
  selected,
  onPress,
}: {
  icon: IconName;
  title: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
      onPress={onPress}
      className={cn(
        "flex-row items-center gap-3.5 rounded-lg border bg-surface px-5 py-4 active:opacity-80",
        selected ? "border-2 border-ink bg-lavender-soft" : "border border-border",
      )}
    >
      <View className="size-11 items-center justify-center rounded-md bg-lavender-soft">
        <Icon name={icon} size={22} tone="accent" />
      </View>
      <Text variant="subtitle" className="flex-1">
        {title}
      </Text>
      <View className={cn("size-6 items-center justify-center rounded-full border-ink-muted", selected ? "border-2 border-ink" : "border")}>
        {selected ? <View className="size-2.5 rounded-full bg-ink" /> : null}
      </View>
    </Pressable>
  );
}

export function FieldSuggestions({
  items,
  onSelect,
}: {
  items: string[];
  onSelect: (value: string) => void;
}) {
  return (
    <View className="flex-row flex-wrap gap-2">
      {items.map((item) => (
        <Pressable
          key={item}
          accessibilityRole="button"
          onPress={() => onSelect(item)}
          className="h-11 items-center justify-center rounded-sm border border-border bg-surface px-3.5 active:opacity-70"
        >
          <Text variant="label">{item}</Text>
        </Pressable>
      ))}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Media grid                                                                  */
/* -------------------------------------------------------------------------- */

export const MEDIA_CLASSIFICATIONS = ["interior", "walkthrough", "exterior", "surroundings"] as const;

export type MediaClassification = (typeof MEDIA_CLASSIFICATIONS)[number];

export function mediaClassificationTitle(classification: MediaClassification): string {
  if (classification === "interior") return "Interior";
  if (classification === "walkthrough") return "Walkthrough";
  if (classification === "exterior") return "Exterior";
  return "Surroundings";
}

export type MediaTileState = {
  id: string;
  classification: MediaClassification;
  mediaType: "photo" | "video";
  failed?: boolean;
  uploading?: boolean;
};

export function MediaTile({
  tile,
  onRemove,
  onRetry,
  onCancel,
}: {
  tile: MediaTileState;
  onRemove?: () => void;
  onRetry?: () => void;
  onCancel?: () => void;
}) {
  return (
    <View
      className={cn(
        "aspect-square w-full overflow-hidden rounded-md border",
        tile.failed ? "border-danger bg-danger-soft" : "border-transparent bg-surface-muted",
      )}
    >
      {tile.failed ? null : <Photo tag={null} className="absolute inset-0" />}
      {tile.mediaType === "video" ? (
        <View className="absolute inset-0 items-center justify-center">
          <View className="size-9 items-center justify-center rounded-full bg-glass">
            <FlowIcon name="play" size={18} />
          </View>
        </View>
      ) : null}

      {tile.failed ? (
        <Pressable accessibilityRole="button" onPress={onRetry} className="absolute inset-0 items-center justify-center gap-1 active:opacity-70">
          <Icon name="error" size={22} tone="danger" />
          <Text variant="caption" tone="danger" className="font-jakarta-semibold underline">
            Retry
          </Text>
        </Pressable>
      ) : null}

      {tile.uploading ? (
        <View className="absolute bottom-2 left-2 right-2 rounded-sm bg-surface p-1.5">
          <View className="h-1.5 overflow-hidden rounded-full bg-border">
            <View className="h-full w-3/5 rounded-full bg-lavender" />
          </View>
        </View>
      ) : null}

      {onRemove && !tile.uploading ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Remove media"
          hitSlop={6}
          onPress={onRemove}
          className="absolute right-0 top-0 size-11 items-center justify-center active:opacity-70"
        >
          <View className="size-8 items-center justify-center rounded-full bg-surface">
            <Icon name="close" size={16} />
          </View>
        </Pressable>
      ) : null}

      {onCancel && tile.uploading ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Cancel upload"
          hitSlop={6}
          onPress={onCancel}
          className="absolute right-0 top-0 size-11 items-center justify-center active:opacity-70"
        >
          <View className="size-8 items-center justify-center rounded-full bg-surface">
            <Icon name="close" size={16} />
          </View>
        </Pressable>
      ) : null}

      {!tile.uploading ? (
        <View className="absolute bottom-1 left-1 size-8 items-center justify-center rounded-sm bg-surface" accessibilityElementsHidden>
          <FlowIcon name="grip" size={16} tone="ink" />
        </View>
      ) : null}
    </View>
  );
}

export function AddMediaTile({ onPress, disabled }: { onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Add media"
      disabled={disabled}
      onPress={onPress}
      className={cn(
        "aspect-square items-center justify-center gap-1.5 rounded-md border bg-surface active:opacity-70",
        disabled && "opacity-40",
      )}
      style={{ borderStyle: "dashed" }}
    >
      <Icon name="plus" size={24} />
      <Text variant="caption" className="font-jakarta-medium">
        Add
      </Text>
    </Pressable>
  );
}

/** Three-up grid that wraps media tiles and the add slot. */
export function MediaGrid({ children }: { children: ReactNode }) {
  return <View className="mt-2 flex-row flex-wrap gap-2">{children}</View>;
}

export function MediaGroup({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return (
    <View className={cn("mt-6", className)}>
      <Text variant="label" className="font-jakarta-semibold">
        {title}
      </Text>
      <MediaGrid>{children}</MediaGrid>
    </View>
  );
}

export function mediaTileWidth(): ViewStyle {
  // 3 columns inside the 20 pt gutters, with 8 pt gaps.
  return { width: "31.6%" };
}

/* -------------------------------------------------------------------------- */
/* Misc                                                                        */
/* -------------------------------------------------------------------------- */

export function KeyValueLine({ label, value }: { label: string; value: string }) {
  return (
    <View className="flex-row items-start justify-between gap-4 py-3">
      <Text variant="caption" tone="muted" className="max-w-[48%]">
        {label}
      </Text>
      <Text variant="body" className="flex-1 text-right font-jakarta-medium tabular-nums">
        {value}
      </Text>
    </View>
  );
}

export function Divider() {
  return <View className="h-px bg-border" />;
}
