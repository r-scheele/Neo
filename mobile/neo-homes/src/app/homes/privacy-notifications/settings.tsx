import { useEffect, useState } from "react";
import { useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { Linking, Platform, ScrollView, View } from "react-native";

import { IconTile, Pill } from "@/components/homes/handoff";
import { Button, Skeleton, Text } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";
import {
  hasAskedForPushPermission,
  homesPushAdapter,
  prepareHomesPushRegistration,
} from "@/features/homes/privacy-notifications/push";
import {
  homesPushDecision,
  homesPushOutcomeMessage,
  type HomesPushPermission,
} from "@/features/homes/privacy-notifications/push-state";
import { useHomesDevices, useHomesNotificationSettings } from "@/features/homes/privacy-notifications/hooks";
import { registerDevice } from "@/features/homes/privacy-notifications/api";
import { HOMES_NOTIFICATION_KIND_LABELS, type HomesNotificationKind } from "@/features/homes/privacy-notifications/types";
import {
  Card,
  Notice,
  PrivacyRow,
  RowGroup,
  ScreenHeader,
  SectionHeading,
  SkeletonRows,
  TextAction,
  ToggleRow,
} from "@/features/homes/privacy-flow/ui";
import { formatRelativeTime } from "@/features/homes/search-flow/format";


/** Notification settings: the phone permission, the alert kinds and the devices. */
export default function HomesNotificationSettingsScreen() {
  const router = useRouter();
  const { session } = useLocalAuth();
  const settings = useHomesNotificationSettings();
  const devices = useHomesDevices();
  const [permission, setPermission] = useState<HomesPushPermission>("unknown");
  const [buildNotice, setBuildNotice] = useState<string>();
  const [asked, setAsked] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const registered = devices.data?.devices.some((device) => device.sessionId === session?.sessionId && device.status === "active") ?? false;
  const decision = homesPushDecision(permission, asked);
  const back = () => (router.canGoBack() ? router.back() : router.replace("/homes/privacy-notifications"));

  useEffect(() => {
    let active = true;
    (async () => {
      const [current, alreadyAsked] = await Promise.all([homesPushAdapter().getPermission(), hasAskedForPushPermission()]);
      if (!active) return;
      setPermission(current);
      setAsked(alreadyAsked);
    })();
    return () => {
      active = false;
    };
  }, []);

  const allowPhoneAlerts = async () => {
    setRegistering(true);
    setNotice(null);
    try {
      const registration = await prepareHomesPushRegistration();
      setPermission(registration.permission);
      setAsked(true);
      if (registration.token) {
        await registerDevice({
          platform: Platform.OS === "android" ? "android" : Platform.OS === "web" ? "web" : "ios",
          pushToken: registration.token,
        });
        await devices.refresh();
      }
      setNotice(homesPushOutcomeMessage(registration.permission, registration.token));
    } catch {
      setNotice("This phone could not be registered. Your alerts still arrive inside the app.");
    } finally {
      setRegistering(false);
    }
  };

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView className="flex-1" contentContainerClassName="gap-6 pb-10">
        <ScreenHeader onBack={back} title="Notification settings" />

        <View className="gap-6 px-5">
          <View className="gap-4">
            {notice ? <Notice tone="success" message={notice} onDismiss={() => setNotice(null)} /> : null}
            {settings.actionError ? <Notice tone="danger" message={settings.actionError} /> : null}
            {settings.refreshError ? (
              <Notice tone="danger" message="We couldn’t refresh your settings. The last saved settings stay on screen." />
            ) : null}
            {devices.actionError ? <Notice tone="danger" message={devices.actionError} /> : null}
          </View>

          <View className="gap-3">
            <SectionHeading title="Phone alerts" />
            {registered ? (
              <RowGroup>
                <PrivacyRow
                  first
                  leading={<IconTile icon="phone" />}
                  title="This session is registered for phone alerts."
                  detail={<View className="mt-1 flex-row"><Pill label="Registered" tone="success" icon="success" /></View>}
                />
              </RowGroup>
            ) : permission === "denied" ? (
              <Notice
                tone="neutral"
                title="Phone alerts are off"
                message="You can use Neo without phone alerts."
                action={{ label: "Open Settings", onPress: () => void Linking.openSettings() }}
              />
            ) : permission === "unsupported" ? (
              <>
                <Card className="gap-4">
                  <View className="flex-row items-start gap-3">
                    <IconTile icon="phone" />
                    <Text className="flex-1 font-jakarta-medium">Phone alerts and what you get told about</Text>
                  </View>
                  <Button
                    title="Allow alerts on this phone"
                    onPress={() => setBuildNotice("Phone alerts need the full app build. Your alerts still arrive inside the app.")}
                  />
                </Card>
                {buildNotice ? <Notice tone="neutral" message={buildNotice} onDismiss={() => setBuildNotice(undefined)} /> : null}
              </>
            ) : permission === "unknown" && !asked ? (
              <Card className="gap-4">
                <View className="flex-row items-start gap-3">
                  <IconTile icon="phone" />
                  <Text className="flex-1 font-jakarta-medium">Phone alerts and what you get told about</Text>
                </View>
                <Button
                  title="Allow alerts on this phone"
                  loading={registering}
                  disabled={registering}
                  onPress={() => void allowPhoneAlerts()}
                />
              </Card>
            ) : settings.loading ? (
              <Skeleton className="h-20 w-full rounded-lg" />
            ) : (
              <Card className="gap-4">
                <View className="flex-row items-start gap-3">
                  <IconTile icon="phone" />
                  <View className="min-w-0 flex-1 gap-2">
                    <Text className="font-jakarta-medium">Phone alerts and what you get told about</Text>
                    {permission === "granted" ? <Pill label="Not registered" tone="neutral" icon="clock" /> : null}
                    <Text variant="caption" tone="muted">{decision.description}</Text>
                  </View>
                </View>
                <Button
                  title={permission === "granted" ? "Register" : "Allow alerts on this phone"}
                  variant={permission === "granted" || decision.shouldAsk ? "primary" : "secondary"}
                  loading={registering}
                  disabled={registering || registered || !decision.canRegister}
                  onPress={() => void allowPhoneAlerts()}
                />
              </Card>
            )}
          </View>

          <View className="gap-3">
            <SectionHeading title="What you get told about" />
            {settings.loading ? (
              <SkeletonRows count={3} />
            ) : settings.error ? (
              <Notice
                tone="danger"
                message="Neo is not reachable right now. Please try again."
                action={{ label: "Try again", onPress: () => void settings.refresh() }}
              />
            ) : (
              <RowGroup>
                {[...(settings.data?.preferences ?? [])].sort((a, b) => {
                    const order = ["match_alert", "interest_request", "connection_update"];
                    return order.indexOf(a.kind) - order.indexOf(b.kind);
                  }).map((preference, index) => (
                  <View key={preference.kind} className={`px-4 ${index > 0 ? "border-t border-border" : ""}`}>
                    <ToggleRow
                      title={HOMES_NOTIFICATION_KIND_LABELS[preference.kind as HomesNotificationKind]}
                      value={preference.enabled}
                      disabled={settings.savingKind !== null}
                      onValueChange={(next) => void settings.setPreference(preference.kind as HomesNotificationKind, next)}
                    />
                  </View>
                ))}
                <View className="border-t border-border px-4">
                  <ToggleRow
                    title="Inspection updates"
                    value={false}
                    disabled
                    onValueChange={() => undefined}
                  />
                </View>
              </RowGroup>
            )}
          </View>

          <View className="gap-3">
            <SectionHeading title="This account on your devices" />
            {devices.loading ? (
              <SkeletonRows count={2} />
            ) : devices.error ? (
              <Notice
                tone="danger"
                message="Neo is not reachable right now. Please try again."
                action={{ label: "Try again", onPress: () => void devices.refresh() }}
              />
            ) : devices.data && devices.data.devices.length > 0 ? (
              <RowGroup>
                {devices.data.devices.map((device, index) => {
                  const label = device.platform === "ios" ? "iOS" : device.platform === "android" ? "Android" : "Browser";
                  const isThisPhone = device.sessionId === session?.sessionId;
                  return (
                    <PrivacyRow
                      key={device.id}
                      first={index === 0}
                      icon="bell"
                      title={label}
                      subtitle={`${isThisPhone ? "This phone · " : ""}last seen ${formatRelativeTime(device.updatedAt)}`}
                      trailing={
                        device.status === "active" ? (
                          <TextAction
                            title={devices.revokingId === device.id ? "Removing…" : "Remove"}
                            tone="danger"
                            disabled={devices.revokingId === device.id}
                            onPress={() => void devices.revoke(device.id)}
                          />
                        ) : (
                          <Pill label="Stopped" tone="neutral" icon="clock" />
                        )
                      }
                    />
                  );
                })}
              </RowGroup>
            ) : (
              <Text variant="footnote" tone="muted">
                No device is registered for this account yet.
              </Text>
            )}
          </View>

          <Text variant="footnote" tone="muted">
            You can use Neo without phone alerts.
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}
