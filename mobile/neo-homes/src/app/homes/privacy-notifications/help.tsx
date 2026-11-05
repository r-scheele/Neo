import { useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useMemo, useState } from "react";
import { ScrollView, View } from "react-native";

import { IconTile } from "@/components/homes/handoff";
import { Button, Skeleton, Text, type IconName } from "@/components/ui";
import { useHomesHelp } from "@/features/homes/privacy-notifications/hooks";
import type { HomesHelpTopic } from "@/features/homes/privacy-notifications/types";
import { useLocalAuth } from "@/lib/auth/local-session";
import {
  EmptyPanel,
  Field,
  NavBack,
  Notice,
  PageHeading,
  PrivacyRow,
  RowGroup,
} from "@/features/homes/privacy-flow/ui";

function topicIcon(title: string): IconName {
  const value = title.toLowerCase();
  if (value.includes("match")) return "search";
  if (value.includes("listing")) return "home";
  if (value.includes("consent") || value.includes("introduction")) return "people";
  if (value.includes("inspection")) return "clipboard";
  if (value.includes("pass")) return "ticket";
  if (value.includes("privacy")) return "lock";
  return "policy";
}

function matches(topic: HomesHelpTopic, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (topic.title.toLowerCase().includes(needle)) return true;
  if (topic.summary.toLowerCase().includes(needle)) return true;
  return topic.sections.some(
    (section) => section.heading.toLowerCase().includes(needle) || section.body.toLowerCase().includes(needle),
  );
}

/** Help and guidance: searchable topics and the article a topic opens. */
export default function HomesHelpScreen() {
  const router = useRouter();
  const { isSignedIn } = useLocalAuth();
  const help = useHomesHelp();
  const [query, setQuery] = useState("");
  const [openTopic, setOpenTopic] = useState<HomesHelpTopic | null>(null);

  const topics = useMemo(() => help.data?.topics ?? [], [help.data]);
  const filtered = useMemo(() => topics.filter((topic) => matches(topic, query)), [topics, query]);
  const back = () => {
    if (openTopic) {
      setOpenTopic(null);
      return;
    }
    if (router.canGoBack()) router.back();
    else router.replace(isSignedIn ? "/homes/privacy-notifications" : "/settings");
  };

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView className="flex-1" contentContainerClassName="gap-6 px-5 pt-2 pb-10" keyboardShouldPersistTaps="handled">
        <View className="flex-row">
          <NavBack onPress={back} />
        </View>

        {help.error ? (
          <Notice
            tone="danger"
            message="Neo is not reachable right now. Please try again."
            action={{ label: "Try again", onPress: () => void help.refresh() }}
          />
        ) : null}

        {openTopic ? (
          <View className="gap-4">
            <PageHeading eyebrow="Help and guidance" title={openTopic.title} />
            <View className="gap-4">
              {openTopic.sections.map((section) => (
                <View key={section.heading} className="gap-1">
                  <Text variant="subtitle">{section.heading}</Text>
                  <Text className="font-jakarta-medium">{section.body}</Text>
                </View>
              ))}
            </View>
            {isSignedIn ? <Button
              title="My matches"
              variant="secondary"
              onPress={() => router.push("/homes/search-agent/matches" as never)}
            /> : null}
          </View>
        ) : (
          <>
            <PageHeading title="Help and guidance" />
            <Field
              value={query}
              onChangeText={setQuery}
              placeholder="Search"
              icon="search"
              accessibilityLabel="Search help topics"
            />

            {help.loading ? (
              <RowGroup>
                {[0, 1, 2, 3, 4, 5].map((index) => (
                  <View key={index} className={`flex-row items-center gap-3.5 px-4 py-3.5 ${index > 0 ? "border-t border-border" : ""}`}>
                    <Skeleton className="size-11 rounded-lg" />
                    <View className="flex-1 gap-2">
                      <Skeleton className="h-3.5 w-3/5 rounded-sm" />
                    </View>
                  </View>
                ))}
              </RowGroup>
            ) : help.error ? null : topics.length === 0 ? (
              <View className="mt-16">
                <EmptyPanel
                  icon="help"
                  title="Guidance will show up here."
                  action={{ title: isSignedIn ? "Back to profile" : "Back to settings", onPress: () => router.replace(isSignedIn ? "/profile" : "/settings") }}
                />
              </View>
            ) : filtered.length === 0 ? (
              <View className="mt-16">
                <EmptyPanel
                  icon="searchOff"
                  title="No results"
                  message="How listing, matching, consent and introductions work."
                  action={{ title: "Clear", onPress: () => setQuery("") }}
                />
              </View>
            ) : (
              <RowGroup>
                {filtered.map((topic, index) => (
                  <PrivacyRow
                    key={topic.id}
                    first={index === 0}
                    leading={<IconTile icon={topicIcon(topic.title)} variant="muted" />}
                    title={topic.title}
                    onPress={() => setOpenTopic(topic)}
                  />
                ))}
              </RowGroup>
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}
