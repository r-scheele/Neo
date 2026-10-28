import assert from "node:assert/strict";
import test from "node:test";

import type { AppDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { runtimeOperationalClosure } from "../src/shared/operational-closure-runtime";
import { providerCertificationTargetsFromEnv } from "../src/shared/provider-certification";

test("runtime operational closure fails closed when protected evidence is unavailable", async () => {
  const env = readEnv({
    APP_ENV: "test",
    DATABASE_URL: "postgresql://neo:neo@localhost:5432/neo_test",
    AUTOMATED_COMMERCE_WRITES_ENABLED: "false",
  });
  const targets = providerCertificationTargetsFromEnv(env, {
    whatsapp: "mock",
    payment: "mock-hosted",
    logistics: "manual",
    identity: "mock",
    payout: "mock",
  });
  const db = {
    async query() {
      return [];
    },
  } as unknown as AppDatabase;

  const snapshot = await runtimeOperationalClosure(db, {
    env,
    targets,
    now: new Date("2026-07-28T12:00:00.000Z"),
  });

  assert.equal(snapshot.qualified, false);
  assert.equal(snapshot.targets.length, 8);
  assert.ok(snapshot.blockers.some((blocker) => blocker.code === "no_enabled_capability"));
  assert.equal(snapshot.targets.find((target) => target.capability === "payment")?.qualified, false);
});
