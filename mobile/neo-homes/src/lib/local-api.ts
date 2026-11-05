import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";

const TOKEN_KEY = "roam.local.session";
let nativeToken: string | null = null;

export function apiUrl(path: string) {
  // In a browser, always use this app's own origin. The Expo API routes proxy
  // to the canonical backend, so the page never makes a cross-origin request
  // and the session cookie stays first-party.
  if (Platform.OS === "web") return path;
  const explicit = path.startsWith("/api/homes/")
    ? process.env.EXPO_PUBLIC_HOMES_API_URL || process.env.EXPO_PUBLIC_LOCAL_API_URL
    : process.env.EXPO_PUBLIC_LOCAL_API_URL;
  const host = Constants.expoConfig?.hostUri;
  const base = explicit || (host ? `http://${host}` : "");
  if (!base) throw new Error("Local server address is unavailable.");
  const origin = base.replace(/\/$/, "");
  return origin.endsWith("/api/homes") && path.startsWith("/api/homes/")
    ? `${origin}${path.slice("/api/homes".length)}`
    : `${origin}${path}`;
}

export async function restoreNativeToken() {
  if (Platform.OS !== "web") nativeToken = await SecureStore.getItemAsync(TOKEN_KEY);
}

export async function storeNativeToken(token: string | null) {
  if (Platform.OS === "web") return;
  if (token) await SecureStore.setItemAsync(TOKEN_KEY, token);
  else await SecureStore.deleteItemAsync(TOKEN_KEY);
  nativeToken = token;
}

export async function apiFetch(path: string, init?: RequestInit) {
  return fetch(apiUrl(path), {
    ...init,
    credentials: Platform.OS === "web" ? "include" : "omit",
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(Platform.OS !== "web" ? { "X-Roam-Platform": "native", ...(nativeToken ? { Authorization: `Bearer ${nativeToken}` } : {}) } : {}),
      ...init?.headers,
    },
  });
}

export async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(path, init);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new LocalApiError(response.status, body?.error);
  }
  return response.json() as Promise<T>;
}

export class LocalApiError extends Error {
  constructor(public status: number, public code?: string) {
    super(code || `Request failed (${status})`);
    this.name = "LocalApiError";
  }
}

/** Private avatar requests use the same session as the rest of Homes. */
export function apiImageSource(path: string) {
  if (!path.startsWith("/api/homes/")) return { uri: path };
  return { uri: apiUrl(path), ...(Platform.OS !== "web" && nativeToken ? { headers: { Authorization: `Bearer ${nativeToken}` } } : {}) };
}
