import assert from "node:assert/strict";
import test from "node:test";
import { assistantPreferenceReply } from "../src/neo-core/assistant-preferences";
import type { AppDatabase } from "../src/shared/db";
import { canonicalEntryFromVerifiedRoute } from "../src/shared/identity";

test("reply preference guidance leaves unrelated remember requests alone", async () => {
  const db = {} as AppDatabase;
  const phone = "+2348000000401";
  const input = { forwarded: false, messageType: "text", now: "2027-01-01T10:00:00Z" };
  const route = { tenantId: "neo", routeId: "reply-test", domain: "commerce" };
  const commerce = canonicalEntryFromVerifiedRoute(route, phone)!;
  const homes = canonicalEntryFromVerifiedRoute({ ...route, domain: "homes" }, phone)!;
  assert.equal(await assistantPreferenceReply(db, commerce, { ...input, body: "Remember my reply to Tunde about the generator" }), undefined);
  assert.match((await assistantPreferenceReply(db, commerce, { ...input, body: "Remember my reply length brief" }))!, /Nothing was saved/);
  assert.match((await assistantPreferenceReply(db, homes, { ...input, body: "Remember my reply length brief" }))!, /unavailable/);
});
