import type { ReactNode } from "react";
import { StatusBar } from "expo-status-bar";
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Wordmark } from "@/components/brand/wordmark";
import { Icon, Text } from "@/components/ui";
import { NavBack, Notice } from "@/features/homes/search-flow/ui";

/**
 * The entry/identity shell from the handoff: 44 pt back circle, mark on the
 * right, 40 pt headline with an explicit line break, narrow body column, the
 * form, and the footer (primary action + link row) pinned above the home
 * indicator.
 */
export function AuthScaffold({
  onBack,
  title,
  body,
  children,
  footer,
  notice,
  noticeTone = "info",
  noticeAction,
  onDismissNotice,
}: {
  onBack: () => void;
  title: string;
  body: string;
  children: ReactNode;
  footer: ReactNode;
  notice?: string;
  noticeTone?: "danger" | "info";
  noticeAction?: { label: string; onPress: () => void };
  onDismissNotice?: () => void;
}) {
  const insets = useSafeAreaInsets();
  return (
    <KeyboardAvoidingView
      className="flex-1 bg-surface"
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <StatusBar style="dark" />
      <ScrollView
        className="flex-1"
        contentContainerClassName="grow"
        contentContainerStyle={{ paddingTop: insets.top + 3 }}
        contentInsetAdjustmentBehavior="never"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View className="flex-row items-center justify-between px-5">
          <NavBack onPress={onBack} topInset={false} />
          <Wordmark size="md" />
        </View>

        {notice ? (
          <View className="mt-4 px-5">
            <Notice
              tone={noticeTone === "info" ? "info" : "danger"}
              message={notice}
              action={noticeAction}
              onDismiss={onDismissNotice}
            />
          </View>
        ) : null}

        <View className="gap-3 px-5 pt-5">
          <Text variant="headline" accessibilityRole="header">
            {title}
          </Text>
          <Text tone="muted" className="w-5/6">
            {body}
          </Text>
          <View className="mt-5">{children}</View>
        </View>
      </ScrollView>

      <View className="gap-3 border-t border-border px-5 pt-3" style={{ paddingBottom: insets.bottom + 8 }}>
        {footer}
      </View>
    </KeyboardAvoidingView>
  );
}

/** The handoff's footer link row: prompt in muted, action in accent. */
export function AuthLink({
  prompt,
  action,
  onPress,
  disabled,
}: {
  prompt: string;
  action: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <View className="min-h-11 flex-row items-center justify-center gap-1.5">
      <Text variant="caption" tone="muted">
        {prompt}
      </Text>
      <Pressable
        accessibilityRole="link"
        accessibilityState={{ disabled: !!disabled }}
        disabled={disabled}
        hitSlop={12}
        onPress={onPress}
        className="active:opacity-70"
      >
        <Text variant="caption" tone={disabled ? "muted" : "accent"} className="font-jakarta-semibold">
          {action}
        </Text>
      </Pressable>
    </View>
  );
}

/** Inline field error under an input, matching the handoff's error message. */
export function FieldError({ message }: { message?: string }) {
  if (!message) return null;
  return (
    <View className="flex-row items-start gap-1.5">
      <Icon name="error" size={16} tone="danger" />
      <Text variant="caption" tone="ink" className="flex-1">
        {message}
      </Text>
    </View>
  );
}
