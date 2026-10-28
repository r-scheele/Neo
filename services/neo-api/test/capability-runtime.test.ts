import assert from "node:assert/strict";
import test from "node:test";

import { runtimeCapabilityTruth } from "../src/shared/capability-runtime";
import type { AppDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { providerCertificationTargetsFromEnv } from "../src/shared/provider-certification";

test("runtime capability snapshot stays conservative when release-bound scenario evidence is absent", async () => {
  const env = readEnv({
    APP_ENV: "test",
    DATABASE_URL: "postgresql://neo:neo@localhost:5432/neo_test",
  });
  const providers = { whatsapp: "mock", payment: "mock", logistics: "mock", identity: "mock", payout: "mock" };
  const targets = providerCertificationTargetsFromEnv(env, providers);
  const db = {
    async query() {
      return [];
    },
  } as unknown as AppDatabase;
  const snapshot = await runtimeCapabilityTruth(db, {
    env,
    providerTargets: targets,
    closedBetaEnabled: false,
    now: "2026-07-28T00:00:00.000Z",
  });

  assert.equal(snapshot.profile, "test");
  assert.equal(snapshot.applicationRelease, "unversioned");
  assert.equal(snapshot.capabilities.find((entry) => entry.id === "conversation_policy")?.status, "blocked");
  assert.equal(snapshot.capabilities.find((entry) => entry.id === "privacy_fulfilment")?.status, "disabled");
  assert.ok(snapshot.issues.some((issue) => issue.code === "missing_scenario_evidence"));
});
