import { useRouter } from "expo-router";
import { useLocalAuth } from "@/lib/auth/local-session";
import { StatusBar } from "expo-status-bar";
import { useState } from "react";
import { RefreshControl, ScrollView, View } from "react-native";

import { IconTile, Pill } from "@/components/homes/handoff";
import { Skeleton, Spinner, Text } from "@/components/ui";
import { useHomesNotificationSettings, useHomesPrivacy } from "@/features/homes/privacy-notifications/hooks";
import type { HomesPrivacyRequest } from "@/features/homes/privacy-notifications/types";
import {
  BottomBar,
  Button,
  Card,
  NavBack,
  Notice,
  PageHeading,
  PrivacyRow,
  RowGroup,
  SectionHeading,
  Sheet,
  TextAction,
  Timeline,
  type TimelineStep,
} from "@/features/homes/privacy-flow/ui";
import { formatDateShort } from "@/features/homes/search-flow/format";

const PRIVATE_LINES: { icon: "pin" | "lock" | "eyeOff"; text: string }[] = [
  { icon: "pin", text: "Your pin is private. Listings show an area, never your exact place." },
  { icon: "lock", text: "Exact addresses and contacts stay private." },
  { icon: "eyeOff", text: "Draft media stays private." },
];

type SheetState = { kind: "information" } | { kind: "search"; searchId: string; title: string };

function requestPill(request: HomesPrivacyRequest) {
  if (request.status === "completed") return <Pill label="Completed" tone="success" icon="success" />;
  if (request.status === "completed_with_retained_records") return <Pill label="Completed" tone="success" icon="success" />;
  if (request.status === "cannot_complete") return <Pill label="Cannot complete" tone="danger" icon="error" />;
  if (request.status === "processing") return <Pill label="Processing" tone="info" icon="clock" />;
  return <Pill label="Submitted" tone="info" icon="clock" />;
}

function requestSteps(request: HomesPrivacyRequest): TimelineStep[] {
  const done = request.status === "completed" || request.status === "completed_with_retained_records";
  const submitted = { label: "Submitted", state: "done" as const, note: formatDateShort(request.createdAt) ?? undefined };
  if (done) {
    return [submitted, { label: "Completed", state: "done", note: formatDateShort(request.completedAt ?? request.updatedAt) ?? undefined }];
  }
  if (request.status === "cannot_complete") {
    return [submitted, { label: "Could not complete", state: "current", note: "Support will look at it" }];
  }
  return [submitted, { label: "Completed", state: "current", note: "Now" }];
}

function requestTitle(request: HomesPrivacyRequest): string {
  return request.requestType === "search_deletion" ? "Deletion request · search" : "Deletion request · Homes information";
}

/** Privacy and deletion: what stays private, deleting a search and deleting everything. */
export default function HomesPrivacyScreen() {
  const { isSignedIn } = useLocalAuth();
  const router = useRouter();
  if (isSignedIn) return <SignedInPrivacyScreen />;
  return <ScrollView className="flex-1 bg-surface" contentContainerClassName="gap-4 px-5 pb-10">
    <NavBack onPress={() => router.canGoBack() ? router.back() : router.replace("/settings")} />
    <PageHeading title="Privacy" />
    {PRIVATE_LINES.map(line => <Text key={line.text}>{line.text}</Text>)}
    <Text>You can browse without a WhatsApp account. Sign in to review or delete your existing Homes information.</Text>
  </ScrollView>;
}

function SignedInPrivacyScreen() {
  const router = useRouter();
  const privacy = useHomesPrivacy();
  const settings = useHomesNotificationSettings();
  const [pendingSearchId, setPendingSearchId] = useState<string | null>(null);
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const back = () => (router.canGoBack() ? router.back() : router.replace("/homes/privacy-notifications"));
  const requests = privacy.data?.requests ?? [];
  const informationRequests = requests.filter((request) => request.requestType === "homes_information_deletion");

  const deleteSearch = (search: { searchId: string; apartmentType?: string; areaLabel?: string }) => {
    setNotice(null);
    setSheet({
      kind: "search",
      searchId: search.searchId,
      title: `${search.apartmentType ?? "Your search"} · ${search.areaLabel ?? "Area not set"}`,
    });
  };

  const confirmSheet = async () => {
    if (!sheet) return;
    if (sheet.kind === "search") {
      setPendingSearchId(sheet.searchId);
      const created = await privacy.openRequest({ requestType: "search_deletion", subjectId: sheet.searchId });
      const request = created ? await privacy.confirmRequest(created.id) : null;
      setPendingSearchId(null);
      if (request) {
        setSheet(null);
        setNotice("The search and the personal details in it were deleted.");
        await settings.refresh();
      }
      return;
    }
    const request = await privacy.openRequest({ requestType: "homes_information_deletion" });
    if (request) {
      setSheet(null);
      setNotice("Your deletion request was submitted. It shows below with its state.");
    }
  };

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-2 pb-10"
        refreshControl={<RefreshControl refreshing={privacy.refreshing} onRefresh={() => void privacy.refresh()} />}
      >
        <View className="flex-row">
          <NavBack onPress={back} />
        </View>
        <PageHeading title="Privacy and deletion" />

        {notice ? <Notice tone="success" message={notice} onDismiss={() => setNotice(null)} /> : null}
        {privacy.actionError ? <Notice tone="danger" message={privacy.actionError} /> : null}

        {privacy.loading ? (
          <View className="gap-6">
            <Card className="gap-3">
              <Skeleton className="h-4 w-2/5 rounded-sm" />
              <Skeleton className="h-4 w-full rounded-sm" />
              <Skeleton className="h-4 w-4/5 rounded-sm" />
            </Card>
            <View className="gap-3">
              <Skeleton className="h-5 w-32 rounded-sm" />
              <Skeleton className="h-15 w-full rounded-lg" />
            </View>
          </View>
        ) : privacy.error ? (
          <Notice
            tone="danger"
            message="Neo is not reachable right now. Please try again."
            action={{ label: "Try again", onPress: () => void privacy.refresh() }}
          />
        ) : (
          <>
            <View className="gap-3">
              <SectionHeading title="What stays private" />
              <RowGroup>
                {PRIVATE_LINES.map((line, index) => (
                  <PrivacyRow key={line.text} first={index === 0} leading={<IconTile icon={line.icon} variant="muted" />} title={line.text} />
                ))}
              </RowGroup>
            </View>

            <View className="gap-3">
              <SectionHeading title="Delete a search" />
              {settings.loading ? (
                <RowGroup>
                  <View className="flex-row items-center gap-3.5 px-4 py-3.5">
                    <Skeleton className="size-11 rounded-lg" />
                    <View className="flex-1 gap-2">
                      <Skeleton className="h-3.5 w-3/5 rounded-sm" />
                      <Skeleton className="h-3 w-2/5 rounded-sm" />
                    </View>
                  </View>
                </RowGroup>
              ) : settings.data && settings.data.searches.length > 0 ? (
                <RowGroup>
                  {settings.data.searches.filter((search) => search.status !== "draft").map((search, index) => (
                    <PrivacyRow
                      key={search.searchId}
                      first={index === 0}
                      icon="search"
                      title={`${search.apartmentType ?? "Your search"} · ${search.areaLabel ?? "Area not set"}`}
                      detail={
                        <View className="mt-1 flex-row">
                          <Pill
                            label={search.status.charAt(0).toUpperCase() + search.status.slice(1)}
                            tone={search.status === "active" ? "success" : "neutral"}
                            icon={search.status === "active" ? "success" : "clock"}
                          />
                        </View>
                      }
                      trailing={
                        pendingSearchId === search.searchId ? (
                          <Spinner accessibilityLabel="Preparing your deletion request" />
                        ) : (
                          <TextAction title="Delete" tone="danger" onPress={() => deleteSearch(search)} />
                        )
                      }
                    />
                  ))}
                </RowGroup>
              ) : (
                <Text variant="footnote" tone="muted">
                  You have no searches to delete.
                </Text>
              )}
            </View>

            <View className="gap-3">
              <SectionHeading title="Request deletion of your Homes information" />
              <Text className="font-jakarta-medium">
                Ask for everything Neo Homes holds about you to be deleted. Some records have to be kept, and the
                request will say which ones.
              </Text>
              {informationRequests.map((request) => (
                <Card key={request.id} className="gap-4">
                  <View className="flex-row items-center justify-between gap-3">
                    <Text variant="label" className="font-jakarta-semibold">
                      Deletion request
                    </Text>
                    {requestPill(request)}
                  </View>
                  <Timeline steps={requestSteps(request)} />
                  {request.retainedRecords.length > 0 ? (
                    <Text variant="footnote" tone="muted">
                      Kept: {request.retainedRecords.join(". ")}.
                    </Text>
                  ) : null}
                  {request.deletedSummary ? (
                    <Text variant="footnote" tone="subtle">
                      {request.deletedSummary}
                    </Text>
                  ) : null}
                </Card>
              ))}
            </View>

            {requests.filter((request) => request.requestType === "search_deletion").length > 0 ? (
              <View className="gap-3">
                <SectionHeading title="Your requests" />
                <RowGroup>
                  {requests
                    .filter((request) => request.requestType === "search_deletion")
                    .map((request, index) => (
                      <PrivacyRow
                        key={request.id}
                        first={index === 0}
                        icon="clipboard"
                        title={requestTitle(request)}
                        subtitle={request.retainedRecords.length > 0 ? `Kept: ${request.retainedRecords.join(". ")}` : undefined}
                        detail={<View className="mt-1 flex-row">{requestPill(request)}</View>}
                      />
                    ))}
                </RowGroup>
              </View>
            ) : null}
          </>
        )}
      </ScrollView>

      <BottomBar>
        <Button
          title="Request deletion"
          variant={sheet ? "secondary" : "primary"}
          loading={privacy.working && !sheet}
          disabled={privacy.working && !sheet}
          onPress={() => setSheet({ kind: "information" })}
        />
      </BottomBar>

      {sheet ? (
        <Sheet onScrimPress={() => setSheet(null)}>
          <Text variant="title" accessibilityRole="header">
            {sheet.kind === "search" ? "Delete this search" : "Request deletion of your Homes information"}
          </Text>
          <Text tone="muted" className="mt-3">
            {sheet.kind === "search"
              ? `${sheet.title} and the details in it will be deleted. It stops its alerts.`
              : "Your searches are deleted, your listings are withdrawn and your WhatsApp number is replaced with a non identifying value. The audit history of listing and search changes, the Homes event history, and any record that belongs to the other person in a match or an introduction are kept."}
          </Text>
          {privacy.actionError ? <Notice tone="danger" message={privacy.actionError} className="mt-4" /> : null}
          <View className="mt-6 gap-3">
            <Button title="Request deletion" loading={privacy.working} disabled={privacy.working} onPress={() => void confirmSheet()} />
            <Button title="Not now" variant="secondary" disabled={privacy.working} onPress={() => setSheet(null)} />
          </View>
        </Sheet>
      ) : null}
    </View>
  );
}
