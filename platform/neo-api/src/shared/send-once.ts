import { AmbiguousProviderError } from "./durable-queue";

/**
 * For provider requests that act in the world: a send, a charge, a refund, a booking.
 * On HTTP 421, fetch sends a request again by itself unless its body can be read only once,
 * so the body goes as a one-shot stream with its length. The provider already received the
 * request, so a 421 is reported as an unknown outcome and never as a refusal.
 */
export async function sendOnce(url: string | URL, init: RequestInit): Promise<Response> {
  const source = new Response(init.body);
  const body = await source.blob();
  const headers = new Headers(init.headers);
  const contentType = source.headers.get("content-type");
  if (contentType && !headers.has("content-type")) headers.set("content-type", contentType);
  headers.set("content-length", String(body.size));
  const response = await fetch(url, { ...init, headers, body: body.stream(), duplex: "half" } as RequestInit);
  if (response.status === 421) {
    await response.body?.cancel();
    throw new AmbiguousProviderError("The provider answered HTTP 421, so the outcome of this request is unknown.");
  }
  return response;
}
