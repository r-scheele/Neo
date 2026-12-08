import { checkMutationOrigin } from "./request";
import { HttpError, errorResponse } from "./http";
import type { HomesApiError } from "@/lib/homes/types";

/**
 * The Expo Router API routes proxy every Homes request to the canonical Neo
 * Homes backend. The client never learns the backend origin, never holds a
 * provider credential and never sends a participant id of its own: the
 * backend resolves ownership from the verified WhatsApp session.
 */
export function homesBackendUrl(): string {
  const configured = process.env.HOMES_BACKEND_URL?.trim();
  return (configured || "http://127.0.0.1:9090").replace(/\/$/, "");
}

export function homesBackendUnavailable(message?: string): Response {
  return Response.json(
    { ok: false, error: "backend_unavailable", message: message ?? "Neo is not reachable right now. Please try again." } satisfies HomesApiError,
    { status: 502, headers: { "Cache-Control": "no-store" } },
  );
}

export async function proxyHomesRequest(request: Request, path: string): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    try { checkMutationOrigin(request); } catch (error) { return errorResponse(error); }
  }
  const headers = new Headers();
  const authorization = request.headers.get("authorization");
  const cookie = request.headers.get("cookie");
  const contentType = request.headers.get("content-type");
  const origin = request.headers.get("origin");
  if (authorization) headers.set("authorization", authorization);
  if (cookie) headers.set("cookie", cookie);
  if (contentType) headers.set("content-type", contentType);
  if (origin) headers.set("origin", origin);
  const platform = request.headers.get("x-roam-platform");
  if (platform) headers.set("x-roam-platform", platform);

  const hasBody = method !== "GET" && method !== "HEAD";
  let body: ArrayBuffer | undefined;
  if (hasBody) {
    try {
      const pathname = new URL(request.url).pathname;
      const limit = pathname === "/api/homes/me/profile/photo" ? 7 * 1024 * 1024 : /^\/api\/homes\/listings\/draft\/[^/]+\/media$/.test(pathname) ? 28 * 1024 * 1024
        : /^\/api\/homes\/inspection-trust\/requests\/[^/]+\/evidence\/photo$/.test(pathname) ? 8 * 1024 * 1024 : 64 * 1024;
      if (Number(request.headers.get("content-length") ?? 0) > limit) throw new HttpError(413, "body_too_large");
      const chunks: Uint8Array[] = [];
      const reader = request.body?.getReader();
      let size = 0;
      if (reader) for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          throw new HttpError(413, "body_too_large");
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      body = bytes.buffer;
    } catch (error) { return errorResponse(error); }
  }

  try {
    const response = await fetch(`${homesBackendUrl()}${path}`, {
      method,
      headers,
      body,
      redirect: "manual",
    });
    const payload = await response.arrayBuffer();
    const responseHeaders = new Headers({ "Cache-Control": "no-store" });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) responseHeaders.set("set-cookie", setCookie);
    const responseType = response.headers.get("content-type");
    if (responseType) responseHeaders.set("content-type", responseType);
    return new Response(payload, { status: response.status, headers: responseHeaders });
  } catch (error) {
    console.error("homes.backend.unreachable", error instanceof Error ? error.message : String(error));
    return homesBackendUnavailable();
  }
}
