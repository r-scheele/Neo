import { apiFetch } from "@/lib/local-api";

import type {
  AccessPassCheckout,
  AccessPassHistory,
  AccessPassOverview,
} from "./types";

// The feature talks to the Neo Homes backend over the shared transport. The
// base URL and the session token come from the host, so this module never
// builds a second auth path.

const FEATURE_PATH = "/api/homes/access-passes";

export class AccessPassApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "AccessPassApiError";
  }
}

export type AccessPassClientOptions = {
  /** Overrides the app's own origin. Used when the feature is served separately. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** The host's session token, when the transport needs one. */
  getToken?: () => string | null | Promise<string | null>;
};

export type AccessPassClient = {
  overview(): Promise<AccessPassOverview>;
  history(): Promise<AccessPassHistory>;
  checkout(checkoutId: string): Promise<AccessPassCheckout>;
  startCheckout(offerId: string): Promise<AccessPassCheckout>;
  activate(checkoutId: string): Promise<AccessPassCheckout>;
};

export function accessPassBaseUrl(explicit?: string): string {
  const value = explicit?.trim() || process.env.EXPO_PUBLIC_HOMES_ACCESS_PASSES_API_URL?.trim();
  if (value) return value.replace(/\/$/, "");
  return "";
}

export function createAccessPassClient(options: AccessPassClientOptions = {}): AccessPassClient {
  const baseUrl = accessPassBaseUrl(options.baseUrl);
  const doFetch = options.fetchImpl ?? (baseUrl ? fetch : apiFetch);

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const token = options.getToken ? await options.getToken() : null;
    const response = await doFetch(`${baseUrl}${FEATURE_PATH}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...init?.headers,
      },
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new AccessPassApiError(response.status, body?.error || `Request failed (${response.status})`);
    }
    return (await response.json()) as T;
  }

  return {
    overview: () => request<AccessPassOverview>("/"),
    history: () => request<AccessPassHistory>("/history"),
    checkout: (checkoutId: string) => request<{ checkout: AccessPassCheckout }>(`/checkouts/${encodeURIComponent(checkoutId)}`).then((body) => body.checkout),
    startCheckout: (offerId: string) => request<{ checkout: AccessPassCheckout }>("/checkouts", { method: "POST", body: JSON.stringify({ offerId }) }).then((body) => body.checkout),
    activate: (checkoutId: string) => request<{ checkout: AccessPassCheckout }>(`/checkouts/${encodeURIComponent(checkoutId)}/activate`, { method: "POST" }).then((body) => body.checkout),
  };
}
