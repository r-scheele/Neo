// The only composed courier for personal delivery (#967): in-process, deterministic and clearly a test.
// It sends nothing anywhere. A real courier must not be added here.
import { createHmac, timingSafeEqual } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import type { ShipmentStatus } from "../shared/domain";
import { readDeliveryExchange } from "./item-interest";
import { purgeAbandonedDeliveries } from "./personal-delivery";
import { runDeliveryBooking, unresolvedDeliveryBookings, type BookingDeps, type SandboxCourier } from "./personal-delivery-booking";

export const SANDBOX_COURIER = "neo-test-courier";
const BASE_KOBO = 150_000;
const PER_KILOGRAM_KOBO = 50_000;

const bookingReference = (reference: string) => "TEST-" + reference;

export function sandboxCourier(secret: string): SandboxCourier & { event(courierReference: string, status: ShipmentStatus):
  { courier: string; body: string; signature: string } } {
  const sign = (body: string) => createHmac("sha256", secret).update("personal-delivery-sandbox:" + body).digest("hex");
  return {
    id: SANDBOX_COURIER,
    async quote(input) {
      const fee = BASE_KOBO + Math.ceil(input.package.weightGrams / 1000) * PER_KILOGRAM_KOBO;
      return {
        // The same revision gets the same quote reference, so asking again adds nothing.
        quoteReference: "TEST-Q-" + input.reference, currency: "NGN", charges: [{ label: "Test delivery fee", amountKobo: fee }],
        window: "Simulated: during your collection window", validUntil: new Date(Date.now() + 3_600_000).toISOString(),
      };
    },
    book: async (input) => ({ booked: true, courierReference: bookingReference(input.reference) }),
    lookup: async (input) => ({ status: "booked", courierReference: bookingReference(input.reference) }),
    cancel: async () => ({ cancelled: true }),
    readEvent(body, signature) {
      const expected = Buffer.from(sign(body));
      const given = Buffer.from(signature);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error("Bad courier signature.");
      return JSON.parse(body) as { eventId: string; courierReference: string; status: ShipmentStatus };
    },
    event(courierReference, status) {
      const body = JSON.stringify({ eventId: `${courierReference}:${status}`, courierReference, status });
      return { courier: SANDBOX_COURIER, body, signature: sign(body) };
    },
  };
}

export function sandboxDeliveryDeps(secret: string) {
  const courier = sandboxCourier(secret);
  return { readExchange: readDeliveryExchange, couriers: [courier], sandbox: courier } satisfies BookingDeps & { sandbox: unknown };
}

/** Worker pass: finishes anything confirmed but not settled, then removes arrangements left alone for a day. */
export async function runSandboxDeliveries(db: AppDatabase, secret: string): Promise<void> {
  const deps = sandboxDeliveryDeps(secret);
  for (const reference of await unresolvedDeliveryBookings(db)) await runDeliveryBooking(db, deps, reference);
  await purgeAbandonedDeliveries(db);
}
