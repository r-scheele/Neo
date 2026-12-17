import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { createNeoBookingSchedule, reserveNeoBooking } from "../src/neo-core/bookings";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations } from "../src/shared/db";

test("the composed app worker processes a booking command and persists the mock handoff", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await db.execute("CREATE TABLE booking_mock_handoffs (id TEXT PRIMARY KEY, kind TEXT NOT NULL)");
    const user = await createUser(db, { phoneNumber: "+2348015900003", name: "Booking Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Appointment Studio", environment: "test" });
    const tomorrow = new Date(Date.now() + 86_400_000);
    tomorrow.setUTCHours(12, 0, 0, 0);
    const scope = { workspaceId: workspace.id, actorUserId: user.id };
    const { scheduleId } = await createNeoBookingSchedule(db, {
      ...scope, name: "Consultations", rules: {
        timeZone: "UTC", durationMinutes: 30, bufferBeforeMinutes: 0, bufferAfterMinutes: 0, capacity: 1,
        windows: [{ day: tomorrow.getUTCDay(), opens: "09:00", closes: "17:00" }], blackoutDates: [],
      },
    });
    await reserveNeoBooking(db, { ...scope, scheduleId, startsAt: tomorrow.toISOString(), requestKey: "wiring", customerKey: "client-1" });
    const server = createAppServer({
      db,
      env: {
        APP_ENV: "test", APP_URL: "http://localhost", PROCESS_ROLE: "worker",
        MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
        MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, RUN_LIVE_INTEGRATION_TESTS: false,
      },
      bookingHandoff: async (tx, event) => {
        await tx.execute("INSERT INTO booking_mock_handoffs (id, kind) VALUES ($1, $2)", [event.idempotencyKey, event.kind]);
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const until = performance.now() + 8_000;
      while (true) {
        const command = await db.queryOne<{ status: string }>("SELECT status FROM outbox_commands WHERE tenant_id = $1 AND command_contract_version = 'neo-booking-v1'", [workspace.id]);
        if (command?.status === "completed") break;
        assert.ok(performance.now() < until, "The composed booking worker completed its queued job.");
        await delay(25);
      }
      assert.deepEqual(await db.query("SELECT kind FROM booking_mock_handoffs"), [{ kind: "confirmed" }]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  } finally {
    await db.close();
  }
});
