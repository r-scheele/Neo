import assert from "node:assert/strict";
import test from "node:test";
import type { AppDatabase } from "../src/shared/db";
import { applyHomesAccessCheckoutWebhook } from "../src/homes/mobile-access-passes/access-pass-checkout";

import { homesAccessBenefitPresentations, homesAccessPolicyForBenefits } from "../src/homes/mobile-access-passes/access-pass-entitlements";

test("undefined early access never promises a duration or another premium effect", () => {
  const policy = homesAccessPolicyForBenefits(["early_access"]);
  assert.equal(policy.earlyAccessMinutes, 0);
  assert.equal(policy.instantAlerts, false);
  assert.equal(policy.extraActiveSearches, 0);
  const [benefit] = homesAccessBenefitPresentations(["early_access"], policy);
  assert.match(benefit!.label, /unavailable/i);
  assert.match(benefit!.detail, /not available until its rules are defined/);
  assert.deepEqual(benefit!.effect, { availability: "unavailable" });
});

test("callback identity is validated before any database operation", async () => {
  for (const event of [{ provider: "sandbox", eventId: " " }, { provider: "another-provider", eventId: "event" }]) {
    await assert.rejects(() => applyHomesAccessCheckoutWebhook({} as AppDatabase, {
      enabled: true, tenantId: "neo-homes", headers: {}, rawBody: "{}",
      verifier: { provider: "sandbox", verify: () => ({ ...event, type: "payment_confirmed", occurredAt: "2026-08-03T10:00:00.000Z", rawPayload: {} }) },
    }), /identity does not match/);
  }
});
