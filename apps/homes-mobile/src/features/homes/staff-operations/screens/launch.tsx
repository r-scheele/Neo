import { useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";

import { ListGroup, Pill } from "@/components/homes/handoff";
import { Icon, Skeleton, Text } from "@/components/ui";
import { staffApi } from "@/features/homes/staff-operations/api";
import { useStaffIdentity } from "@/features/homes/staff-operations/session";
import type { StaffApprovedTester, StaffLaunchFlags } from "@/features/homes/staff-operations/types";
import {
  ACTIVE_FLAGS,
  CenteredEmpty,
  dateLabel,
  ErrorBanner,
  Field,
  FlowAlert,
  FlowButton,
  FlowSheet,
  launchChecklist,
  PageHeading,
  ScreenFooter,
  StaffActionSheet,
  StaffGate,
  StaffRow,
  TrustIcon,
  TextLink,
  useStaffAction,
  useStaffBack,
  useStaffResource,
  words,
} from "@/features/homes/trust-flow";

type Tab = "flags" | "testers" | "checklist";

/** Launch controls: feature flags, approved testers and the launch checklist. */
export default function StaffLaunchScreen() {
  const back = useStaffBack();
  const identity = useStaffIdentity();
  const action = useStaffAction();
  const { data, loading, refreshing, error, refreshError, refresh, retry } = useStaffResource("staff-launch", () => staffApi.launch());

  const [tab, setTab] = useState<Tab>("flags");
  const [testerFilter, setTesterFilter] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [testerPhone, setTesterPhone] = useState("");

  const flags = data?.flags;
  const tenantId = data?.tenantId ?? identity.tenantId ?? "";
  const testers = (data?.approvedTesters ?? []).filter(
    (tester) => !testerFilter.trim() || tester.phoneNumber.includes(testerFilter.trim()),
  );
  const flagIcon = (key: keyof StaffLaunchFlags) => {
    if (key === "urgencyAccessEnabled") return <Icon name="ticket" size={22} tone="ink" />;
    if (key === "inspectionHiringEnabled") return <Icon name="clipboard" size={22} tone="ink" />;
    if (key === "matchingEnabled") return <TrustIcon name="chart" size={22} tone="ink" />;
    return <TrustIcon name="flag" size={22} tone="ink" />;
  };
  const checklist = data ? launchChecklist(data) : [];

  const beginFlagChange = (key: keyof StaffLaunchFlags, label: string, current: boolean) => {
    if (!flags) return;
    const next = { ...flags, [key]: !current };
    action.begin({
      type: "update_launch_flags",
      title: `${current ? "Turn off" : "Turn on"} ${label}?`,
      subjectId: tenantId,
      options: { flags: JSON.stringify(next) },
      rows: [
        { label: "Flag", value: label },
        { label: "Environment", value: "Production" },
        { label: "Change", value: `${current ? "On" : "Off"} → ${current ? "Off" : "On"}` },
      ],
      confirmLabel: "Confirm change",
      stageLabel: "Stage change",
      note: "Every decision is recorded. Production-safe default is Off.",
    });
  };

  const beginTesterApproval = () => {
    setAddOpen(false);
    action.begin({
      type: "add_approved_tester",
      title: "Add this tester?",
      subjectId: tenantId,
      options: { phoneNumber: testerPhone.trim() },
      rows: [{ label: "Participant", value: testerPhone.trim() }],
      confirmLabel: "Add tester",
      stageLabel: "Review tester approval",
      note: "Every decision is recorded.",
    });
  };

  const beginTesterRemoval = (tester: StaffApprovedTester) => {
    action.begin({
      type: "revoke_approved_tester",
      title: "Revoke this tester?",
      subjectId: tester.id,
      rows: [
        { label: "Participant", value: tester.phoneNumber },
        { label: "Status", value: words(tester.status) },
      ],
      confirmLabel: "Revoke tester",
      stageLabel: "Stage revoke",
      note: "Every decision is recorded.",
    });
  };

  return (
    <StaffGate>
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="pb-8"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
        keyboardShouldPersistTaps="handled"
      >
        <PageHeading staff title="Launch controls" onBack={back} />

        {error ? (
          <View className="mt-3 px-5">
            <ErrorBanner onRetry={retry} />
          </View>
        ) : null}
        {refreshError ? (
          <View className="mt-3 px-5">
            <ErrorBanner onRetry={() => void refresh()} />
          </View>
        ) : null}

        <View className="mt-3 px-5">
          <View className="h-11 flex-row rounded-xl border border-border bg-surface-muted">
            {(["flags", "testers", "checklist"] as Tab[]).map((item) => {
              const selected = tab === item;
              return (
                <Pressable
                  key={item}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  onPress={() => setTab(item)}
                  className={`h-11 flex-1 items-center justify-center rounded-xl active:opacity-70 ${selected ? "border border-border bg-surface shadow-card" : ""}`}
                >
                  <Text variant="segment" className={selected ? "font-jakarta-semibold" : undefined}>
                    {item === "flags" ? "Flags" : item === "testers" ? "Testers" : "Checklist"}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {loading ? (
          <View className="mt-5 gap-3 px-5">
            <Skeleton className="h-24 w-full rounded-lg" />
            <Skeleton className="h-24 w-full rounded-lg" />
          </View>
        ) : !data ? null : tab === "flags" ? (
          <>
            <View className="mt-4 px-5">
              <ListGroup>
                {ACTIVE_FLAGS.map((flag, index) => {
                  const value = flags?.[flag.key] ?? false;
                  return (
                    <StaffRow
                      key={flag.key}
                      first={index === 0}
                      icon={flagIcon(flag.key)}
                      title={flag.label}
                      subtitle="Production · Default: Off"
                      trailing={
                        <View className="flex-row items-center gap-2.5">
                          <Pill label={value ? "On" : "Off"} tone={value ? "success" : "neutral"} icon={value ? "success" : "close"} />
                          <StaffSwitch value={value} accessibilityLabel={flag.label} onValueChange={() => beginFlagChange(flag.key, flag.label, value)} />
                        </View>
                      }
                    />
                  );
                })}
              </ListGroup>
            </View>
            <View className="mt-3 flex-row items-center gap-2 px-5">
              <Icon name="help" size={16} tone="muted" />
              <Text variant="footnote" tone="muted" className="flex-1">
                Production-safe default is Off. Every change needs a reason and confirmation.
              </Text>
            </View>
          </>
        ) : tab === "testers" ? (
          <>
            <View className="mt-4 px-5">
              <Field icon="search" value={testerFilter} onChangeText={setTesterFilter} placeholder="Search testers by phone" keyboardType="phone-pad" />
            </View>
            <View className="mt-3 px-5">
              {testers.length === 0 ? (
                <CenteredEmpty className="mt-10" icon="person" title="No approved testers" />
              ) : (
                <ListGroup>
                  {testers.map((tester, index) => (
                    <StaffRow
                      key={tester.id}
                      first={index === 0}
                      icon={
                        <View className="size-9 items-center justify-center rounded-full bg-lavender-soft">
                          <Text variant="footnote" className="font-jakarta-semibold">
                            {tester.phoneNumber.slice(-2)}
                          </Text>
                        </View>
                      }
                      title={tester.phoneNumber}
                      subtitle={`Added ${dateLabel(tester.createdAt)}`}
                      trailing={<TextLink label="Remove" onPress={() => beginTesterRemoval(tester)} />}
                    />
                  ))}
                </ListGroup>
              )}
            </View>
          </>
        ) : (
          <View className="mt-4 px-5">
            <ListGroup>
              {checklist.map((item, index) => (
                <View key={item.label} className={`min-h-[64px] flex-row items-center gap-3.5 px-4 py-3 ${index > 0 ? "border-t border-border" : ""}`}>
                  <View className={`size-6 items-center justify-center rounded-sm ${item.done ? "bg-ink" : "border border-ink-muted bg-surface"}`}>
                    {item.done ? <Icon name="check" size={16} tone="inverse" /> : null}
                  </View>
                  <View className="flex-1">
                    <Text variant="label" className="font-jakarta-medium">
                      {item.label}
                    </Text>
                    <Text variant="footnote" tone="muted" className="mt-0.5">
                      {item.detail}
                    </Text>
                  </View>
                </View>
              ))}
            </ListGroup>
            {data.qualificationStatus.issues.length > 0 ? (
              <View className="mt-4">
                <FlowAlert tone="warn" title="Open qualification issues" message={data.qualificationStatus.issues.join(" · ")} />
              </View>
            ) : null}
          </View>
        )}
      </ScrollView>

      <ScreenFooter showNote={false}>
        {tab === "testers" ? <FlowButton title="Add tester" onPress={() => setAddOpen(true)} /> : null}
      </ScreenFooter>

      <FlowSheet visible={addOpen} title="Add tester" onClose={() => setAddOpen(false)}>
        <View className="mt-4 gap-4">
          <Field label="Participant phone" value={testerPhone} onChangeText={setTesterPhone} placeholder="+234…" keyboardType="phone-pad" />
        </View>
        <View className="mt-3 flex-row items-start gap-2">
          <Icon name="lock" size={16} tone="muted" />
          <Text variant="footnote" tone="muted" className="flex-1">
            Every decision is recorded.
          </Text>
        </View>
        <View className="mb-2 mt-4 gap-3">
          <FlowButton title="Review tester approval" disabled={!testerPhone.trim()} onPress={beginTesterApproval} />
          <FlowButton title="Not now" variant="secondary" onPress={() => setAddOpen(false)} />
        </View>
      </FlowSheet>

      <StaffActionSheet
        action={action}
        onConfirmed={() => {
          void refresh();
        }}
      />
    </StaffGate>
  );
}


/** The handoff's ink switch. The native Switch cannot take the ink track on web. */
function StaffSwitch({ value, onValueChange, accessibilityLabel }: { value: boolean; onValueChange: (value: boolean) => void; accessibilityLabel: string }) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: value }}
      onPress={() => onValueChange(!value)}
      className={`h-8 w-13 justify-center rounded-full px-0.5 ${value ? "bg-ink" : "bg-border"}`}
    >
      <View className={`size-7 rounded-full bg-surface shadow-raised ${value ? "self-end" : "self-start"}`} />
    </Pressable>
  );
}
