// The notification permission decisions, kept free of any React Native import
// so they can be tested on their own.

export type HomesPushPermission = "unknown" | "granted" | "denied" | "unsupported";

export type HomesPushDecision = {
  /** True when the app should ask the operating system for permission. */
  shouldAsk: boolean;
  /** True when the app can register this device for push. */
  canRegister: boolean;
  /** True when the person can keep using the app as it is. */
  appStaysUsable: boolean;
  /** The line the settings screen shows under the permission row. */
  description: string;
};

/**
 * Decides what the app does with the phone notification permission.
 *
 * A refused permission is never asked again, so the app cannot loop on the
 * same question, and the person keeps using the app with the alerts that
 * arrive inside it.
 */
export function homesPushDecision(permission: HomesPushPermission, alreadyAsked: boolean): HomesPushDecision {
  if (permission === "granted") {
    return {
      shouldAsk: false,
      canRegister: true,
      appStaysUsable: true,
      description: "Permission is allowed. Register this session to receive alerts.",
    };
  }
  if (permission === "denied") {
    return {
      shouldAsk: false,
      canRegister: false,
      appStaysUsable: true,
      description: "Alerts are off for this app. You can turn them on again in your phone settings.",
    };
  }
  if (permission === "unsupported") {
    return {
      shouldAsk: false,
      canRegister: false,
      appStaysUsable: true,
      description: "Phone alerts need the full app build. Your alerts still arrive inside the app.",
    };
  }
  return {
    shouldAsk: !alreadyAsked,
    canRegister: !alreadyAsked,
    appStaysUsable: true,
    description: alreadyAsked
      ? "Alerts were already declined for this app."
      : "Allow alerts so a new match reaches you on time.",
  };
}

/** The line the app shows after the person answered the permission question. */
export function homesPushOutcomeMessage(permission: HomesPushPermission, token: string | null): string {
  if (permission === "granted" && token) return "Phone alerts are registered for this session.";
  if (permission === "denied") return "Alerts stay off. You can allow them again in your phone settings.";
  if (permission === "unsupported") return "Phone alerts need the full app build. Your alerts still arrive inside the app.";
  if (permission === "granted") return "This phone could not be registered. Your alerts still arrive inside the app.";
  return "Alerts stay off for now. Your alerts still arrive inside the app.";
}
