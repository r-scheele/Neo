import { Image as RNImage } from "expo-image";
import { useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  View,
  useWindowDimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { styled } from "nativewind";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Wordmark } from "@/components/brand/wordmark";
import { PageDots } from "@/components/onboarding/page-dots";
import { slides } from "@/components/onboarding/slides";
import { Button, Icon, IconButton, Text } from "@/components/ui";
import { cn } from "@/lib/cn";

// Third-party views need their className mapped to style.
const Image = styled(RNImage, { className: "style" });

/**
 * Onboarding follows the three shipped frames: a full-bleed photo with the
 * white panel on slide one, then two ink slides with the mark and the copy.
 * The protected-route variant adds the handoff's sign-in card to slide one.
 */
export default function Onboarding() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ protected?: string; slide?: string }>();
  const { width, height } = useWindowDimensions();
  const pager = useRef<ScrollView>(null);
  const [index, setIndex] = useState(() => {
    const requested = Number(params.slide);
    return Number.isFinite(requested) && requested >= 0 && requested < slides.length ? Math.floor(requested) : 0;
  });

  useEffect(() => {
    if (index > 0) pager.current?.scrollTo({ x: index * width, animated: false });
  }, [index, width]);

  const protectedCard = params.protected === "1" || params.protected === "card";
  const panelTop = Math.round((height * (protectedCard ? 398 : 490)) / 844);
  const photoHeight = Math.round((height * 514) / 844);

  const onPageChange = (event: NativeSyntheticEvent<NativeScrollEvent>) =>
    setIndex(Math.round(event.nativeEvent.contentOffset.x / width));

  const goSignUp = () => router.push("/sign-up");
  const goSignIn = () => router.push("/sign-in");

  return (
    <View className="flex-1 bg-ink">
      <StatusBar style="light" />

      <ScrollView
        ref={pager}
        horizontal
        pagingEnabled
        contentInsetAdjustmentBehavior="never"
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={onPageChange}
      >
        {slides.map((entry, slideIndex) => (
          <View key={entry.id} style={{ width, height }}>
            {entry.surface === "photo" ? (
              <>
                <Image
                  source={entry.image}
                  contentFit="cover"
                  transition={200}
                  accessibilityIgnoresInvertColors
                  accessibilityLabel={entry.imageLabel}
                  style={{ position: "absolute", top: 0, left: 0, right: 0, height: photoHeight }}
                />
                <View
                  className="absolute inset-x-0 bottom-0 rounded-t-xl bg-surface px-5 pt-5"
                  style={{ top: panelTop, paddingBottom: insets.bottom + 8 }}
                >
                  <View className="flex-1 justify-between">
                    <View>
                      {protectedCard && slideIndex === 0 ? (
                        <View className="mb-5 rounded-lg bg-lavender-soft p-5">
                          <View className="flex-row items-start gap-3">
                            <View className="size-11 items-center justify-center rounded-md bg-lavender-soft">
                              <Icon name="lock" size={22} tone="accent" />
                            </View>
                            <Text className="flex-1 font-jakarta-medium">Sign in to open that part of Neo.</Text>
                          </View>
                          <Button title="Sign in" className="mt-4" onPress={goSignIn} />
                        </View>
                      ) : null}
                      <PageDots count={slides.length} index={index} />
                      <Text variant="hero" className="mt-3.5">
                        {entry.title}
                      </Text>
                      {!protectedCard || slideIndex !== 0 ? (
                        <Text variant="lead" tone="muted" className="mt-2.5">
                          {entry.body}
                        </Text>
                      ) : null}
                    </View>
                    <View className={cn("gap-3", protectedCard && slideIndex === 0 ? "mt-5" : "mt-5")}>
                      {protectedCard && slideIndex === 0 ? (
                        <Button title="Get started" variant="secondary" onPress={goSignUp} />
                      ) : (
                        <>
                          <Button title="Get started" trailingIcon="arrowRight" onPress={goSignUp} />
                          <Button title="Sign in" variant="secondary" onPress={goSignIn} />
                        </>
                      )}
                    </View>
                  </View>
                </View>
              </>
            ) : (
              <View className="flex-1 bg-ink">
                <Image
                  source={entry.image}
                  contentFit="cover"
                  transition={200}
                  accessibilityIgnoresInvertColors
                  accessibilityLabel={entry.imageLabel ?? "Illustrative apartment interior"}
                  style={{ position: "absolute", top: 0, left: 0, right: 0, height: photoHeight }}
                />
                <View
                  className="absolute inset-x-0 bottom-0 rounded-t-xl bg-surface px-5 pt-5"
                  style={{ top: panelTop, paddingBottom: insets.bottom + 8 }}
                >
                  <View className="flex-1 justify-between">
                    <View>
                      <PageDots count={slides.length} index={index} />
                      <Text variant="hero" className="mt-3.5">
                        {entry.title}
                      </Text>
                      <Text variant="lead" tone="muted" className="mt-2.5">
                        {entry.body}
                      </Text>
                    </View>
                    <View className="gap-3">
                      <Button title="Get started" trailingIcon="arrowRight" onPress={goSignUp} />
                      <Button title="Sign in" variant="secondary" onPress={goSignIn} />
                    </View>
                  </View>
                </View>
              </View>
            )}
          </View>
        ))}
      </ScrollView>

      <View
        className="absolute inset-x-0 flex-row items-center justify-between px-5"
        style={{ top: insets.top + 16 }}
        pointerEvents="box-none"
      >
        <Wordmark size="md" />
        <View className="flex-row items-center gap-3">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Browse apartments"
            onPress={() => router.push("/browse")}
            className="h-11 justify-center rounded-full bg-glass px-4 active:opacity-70"
          >
            <Text variant="label" tone="ink" className="font-jakarta-semibold">
              Browse
            </Text>
          </Pressable>
          <IconButton icon="settings" variant="outline" size="nav" accessibilityLabel="Settings" onPress={() => router.push("/settings")} />
        </View>
      </View>
    </View>
  );
}
