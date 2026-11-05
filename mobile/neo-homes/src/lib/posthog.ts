import PostHog from "posthog-react-native";
import { Platform } from "react-native";

const projectToken = process.env.EXPO_PUBLIC_POSTHOG_PROJECT_TOKEN;
const host = process.env.EXPO_PUBLIC_POSTHOG_HOST;

export const posthog =
  projectToken && host
    ? new PostHog(projectToken, {
        host,
        // Web has no expo-file-system or AsyncStorage, so PostHog state lives in memory there.
        ...(Platform.OS === "web" ? { persistence: "memory" as const } : {}),
        captureAppLifecycleEvents: true,
        logs: {
          serviceName: "airbnb-record-mobile",
          environment: __DEV__ ? "development" : "production",
        },
        errorTracking: {
          autocapture: {
            uncaughtExceptions: true,
            unhandledRejections: true,
            console: [],
          },
        },
      })
    : undefined;

export function logPostHogInfo(message: string, attributes: Record<string, string | number | boolean>) {
  posthog?.logger.info(message, attributes);
}
