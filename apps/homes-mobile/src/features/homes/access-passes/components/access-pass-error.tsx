import { View } from "react-native";

import { EmptyState } from "@/components/ui";
import { LoadError } from "@/components/load-error";

import { AccessPassApiError } from "../client";

/**
 * The error a pass screen shows. It says what actually happened: a signed-out
 * person, a pass that is not for sale, a feature that is switched off, or a
 * request that never reached the server.
 */
export function AccessPassErrorState({
  error,
  subject,
  onRetry,
  onSignIn,
}: {
  error: Error;
  subject: string;
  onRetry: () => void;
  onSignIn?: () => void;
}) {
  if (error instanceof AccessPassApiError && (error.status === 401 || error.status === 403)) {
    return (
      <View className="flex-1 justify-center">
        <EmptyState
          icon="lock"
          title="Sign in to see your passes"
          message="Your passes belong to your Neo Homes account."
          {...(onSignIn ? { action: { title: "Sign in", onPress: onSignIn } } : {})}
        />
      </View>
    );
  }
  if (error instanceof AccessPassApiError && error.status === 404) {
    return (
      <View className="flex-1 justify-center">
        <EmptyState
          icon="pinOff"
          title="This isn’t available"
          message={`We couldn’t find ${subject}.`}
          action={{ title: "Try again", onPress: onRetry }}
        />
      </View>
    );
  }
  if (error instanceof AccessPassApiError && error.status === 503) {
    return (
      <View className="flex-1 justify-center">
        <EmptyState
          icon="clock"
          title="Not switched on yet"
          message={error.message}
          action={{ title: "Try again", onPress: onRetry }}
        />
      </View>
    );
  }
  return <LoadError error={error} subject={subject} onRetry={onRetry} />;
}
