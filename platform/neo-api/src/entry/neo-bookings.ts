import { NeoBookingError } from "../neo-core/booking-availability";
import { confirmNeoBookingPayment, listNeoBookingNotices } from "../neo-core/bookings";
import { NeoTenantIsolationError } from "../neo-core/tenant-isolation";
import type { AppDatabase } from "../shared/db";
import { resolveNeoProgrammeSession } from "./neo-programme-session";
import type { WebResponse } from "./web";

function reply(status: number, data: unknown): WebResponse {
  return {
    status, contentType: "application/json; charset=utf-8", body: JSON.stringify(data),
    headers: { "Cache-Control": "private, no-store" },
  };
}

export async function neoBookingResponse(
  db: AppDatabase, method: string, parts: string[],
  request: { cookie?: string; secret?: string; body?: string; contentType?: string },
): Promise<WebResponse> {
  const [, , workspaceId, scheduleId, target, action] = parts;
  const notices = method === "GET" && target === "notices" && parts.length === 5;
  const payment = method === "POST" && action === "payment" && parts.length === 6;
  if (!workspaceId || !scheduleId || !target || (!notices && !payment)) return reply(404, { error: "Booking route unavailable." });
  const session = await resolveNeoProgrammeSession(db, true, request.cookie, request.secret);
  if (!session) return reply(401, { error: "Sign in to access bookings." });
  const scope = { workspaceId, scheduleId, actorUserId: session.actorUserId };
  try {
    if (notices) return reply(200, { notices: await listNeoBookingNotices(db, scope) });
    // Require JSON so a cross-site form cannot apply a receipt with the seller's cookies.
    if (request.contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return reply(415, { error: "Send a JSON payment request." });
    }
    let data: unknown;
    try {
      data = JSON.parse(request.body ?? "");
    } catch {
      return reply(400, { error: "Send a valid JSON payment request." });
    }
    if (!data || typeof data !== "object" || !("intentId" in data) || typeof data.intentId !== "string") {
      return reply(400, { error: "Supply the programme payment intent." });
    }
    return reply(200, await confirmNeoBookingPayment(db, { ...scope, bookingId: target, intentId: data.intentId }));
  } catch (error) {
    if (error instanceof NeoTenantIsolationError) return reply(404, { error: "Booking route unavailable." });
    if (error instanceof NeoBookingError) {
      return reply(error.code === "not_found" ? 404 : error.code === "invalid_input" ? 400 : 409, { error: error.message });
    }
    throw error;
  }
}
