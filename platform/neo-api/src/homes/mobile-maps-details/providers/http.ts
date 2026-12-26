/**
 * Shared HTTP access for map, routing and amenity providers.
 *
 * Every provider is called with a stable, identifying User-Agent. The OSM
 * routing and tile services require it, and a generic library User-Agent gets
 * traffic blocked.
 */

import type { HomesRequestPriority } from "../types";

export type HomesProviderFetchOutcome =
  | { ok: true; status: number; body: unknown }
  | { ok: false; kind: "network" | "http" | "parse"; message: string; status?: number };

export type HomesProviderHttpOptions = {
  userAgent: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Place in the line for a shared public server. Without it: somebody is waiting for a page. */
  priority?: HomesRequestPriority;
};

const DEFAULT_TIMEOUT_MS = 8_000;
const PUBLIC_SPACING_MS = 1_100;
const PRIORITIES: readonly HomesRequestPriority[] = ["page", "refresh", "background"];
const publicLine: { place: number; go: () => void }[] = [];
/** By the clock that only runs forward: setting the computer's clock back must not stop the line. */
let publicNextRequestAt = 0;
let publicTimer: NodeJS.Timeout | undefined;

/** The host of a provider address. A trailing dot means the same host, so it is left out. */
export function homesProviderHost(url: string): string {
  return new URL(url).hostname.replace(/\.+$/, "");
}

function callNextInLine(): void {
  if (publicTimer || !publicLine.length) return;
  publicTimer = setTimeout(() => {
    publicTimer = undefined;
    publicNextRequestAt = performance.now() + PUBLIC_SPACING_MS;
    publicLine.shift()!.go();
    callNextInLine();
  }, Math.max(0, publicNextRequestAt - performance.now()));
}

/** Waits for a turn at the shared public servers. False when a page would have to wait too long. */
async function publicTurn(priority: HomesRequestPriority): Promise<boolean> {
  const place = PRIORITIES.indexOf(priority);
  const pagesAhead = publicLine.filter((request) => request.place === 0).length;
  if (place === 0 && publicNextRequestAt - performance.now() + pagesAhead * PUBLIC_SPACING_MS > 8000) return false;
  await new Promise<void>((go) => {
    publicLine.push({ place, go });
    publicLine.sort((left, right) => left.place - right.place);
    callNextInLine();
  });
  return true;
}

/**
 * Tells a fault of the service from a fault of the one route that was asked for.
 * "busy" means stop asking, because it is too much or not allowed; "down" means the service did not give a usable answer.
 * A 404 means a wrong address, except at a service that uses it for a home without a road.
 */
export function homesProviderFailure(outcome: Extract<HomesProviderFetchOutcome, { ok: false }>, notFoundMeansNoRoad = false): { failure?: "busy" | "down" } {
  const status = outcome.status ?? 0;
  if ([401, 403, 429].includes(status)) return { failure: "busy" };
  return outcome.kind !== "http" || status >= 500 || (status === 404 && !notFoundMeansNoRoad) ? { failure: "down" } : {};
}

export async function homesProviderFetchJson(
  url: string,
  init: RequestInit | undefined,
  options: HomesProviderHttpOptions,
): Promise<HomesProviderFetchOutcome> {
  // The public routing and place-search hosts permit one request per second.
  if (["routing.openstreetmap.de", "nominatim.openstreetmap.org"].includes(homesProviderHost(url)) && !await publicTurn(options.priority ?? "page")) {
    return { ok: false, kind: "network", message: "The route service is busy. Try again shortly." };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
      headers: {
        "user-agent": options.userAgent,
        accept: "application/json",
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
    const text = await response.text();
    if (!response.ok) {
      return { ok: false, kind: "http", status: response.status, message: `Provider responded with ${response.status}.` };
    }
    try {
      const body: unknown = JSON.parse(text);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid provider response");
      return { ok: true, status: response.status, body };
    } catch {
      return { ok: false, kind: "parse", status: response.status, message: "Provider returned a response that was not JSON." };
    }
  } catch (error) {
    const aborted = error instanceof Error && (error.name === "AbortError" || /abort/i.test(error.message));
    return {
      ok: false,
      kind: "network",
      message: aborted ? "The provider did not respond in time." : "The provider could not be reached.",
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function homesProviderFetchBuffer(
  url: string,
  init: RequestInit | undefined,
  options: HomesProviderHttpOptions,
): Promise<{ ok: true; status: number; body: Buffer; contentType: string } | { ok: false; message: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
      headers: {
        "user-agent": options.userAgent,
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
    if (!response.ok) return { ok: false, message: `Tile provider responded with ${response.status}.` };
    const body = Buffer.from(await response.arrayBuffer());
    return { ok: true, status: response.status, body, contentType: response.headers.get("content-type") ?? "image/png" };
  } catch {
    return { ok: false, message: "The tile provider could not be reached." };
  } finally {
    clearTimeout(timeout);
  }
}
