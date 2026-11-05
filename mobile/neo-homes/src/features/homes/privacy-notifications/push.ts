import * as SecureStore from "expo-secure-store";

import { homesPushDecision, type HomesPushPermission } from "./push-state";

export type { HomesPushPermission };

/**
 * The port a push provider plugs into.
 *
 * The app never asks the operating system on its own. The adapter decides
 * what the permission state is, whether a token can be read, and the app only
 * ever asks once per install.
 */
export type HomesPushAdapter = {
  name: string;
  /** True when this build can reach a push service. */
  supported: boolean;
  getPermission(): Promise<HomesPushPermission>;
  requestPermission(): Promise<HomesPushPermission>;
  getToken(): Promise<string | null>;
};

/**
 * The adapter used when the build has no push module.
 *
 * It reports that push is unsupported, so the app stays usable and simply
 * shows alerts inside the app. Nothing is faked and no permission prompt is
 * shown.
 */
export const localPushAdapter: HomesPushAdapter = {
  name: "local",
  supported: false,
  async getPermission() {
    return "unsupported";
  },
  async requestPermission() {
    return "unsupported";
  },
  async getToken() {
    return null;
  },
};

let adapter: HomesPushAdapter = localPushAdapter;

/**
 * Installs the push adapter for this build. A build that carries a push
 * module calls this once, usually from the app entry.
 */
export function configureHomesPushAdapter(next: HomesPushAdapter): void {
  adapter = next;
}

export function homesPushAdapter(): HomesPushAdapter {
  return adapter;
}

let askedThisRun = false;

const ASKED_KEY = "roam.homes.notifications.permission.asked";

/**
 * Remembers that the permission question was already answered, so the app
 * never loops on the same prompt.
 */
export async function hasAskedForPushPermission(): Promise<boolean> {
  if (askedThisRun) return true;
  try {
    return (await SecureStore.getItemAsync(ASKED_KEY)) === "1";
  } catch {
    return false;
  }
}

export async function rememberPushPermissionAsked(): Promise<void> {
  askedThisRun = true;
  try {
    await SecureStore.setItemAsync(ASKED_KEY, "1");
  } catch {
    // Keep the in-memory answer if secure storage is unavailable.
  }
}

export type HomesPushRegistration = {
  permission: HomesPushPermission;
  token: string | null;
  /** True when the token was refused, so the app can explain without asking again. */
  refused: boolean;
};

/**
 * Asks for the phone notification permission once and reads the token.
 *
 * A refused permission is recorded, so the app never asks again and the
 * person keeps using the app with alerts inside it.
 */
export async function prepareHomesPushRegistration(): Promise<HomesPushRegistration> {
  const current = homesPushAdapter();
  if (!current.supported) {
    return { permission: "unsupported", token: null, refused: false };
  }
  const alreadyAsked = await hasAskedForPushPermission();
  let permission = await current.getPermission();
  const decision = homesPushDecision(permission, alreadyAsked);
  if (decision.shouldAsk) {
    permission = await current.requestPermission();
    await rememberPushPermissionAsked();
  }
  if (permission !== "granted") {
    return { permission, token: null, refused: permission === "denied" };
  }
  const token = await current.getToken();
  return { permission, token, refused: !token };
}
