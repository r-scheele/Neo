import assert from "node:assert/strict";
import test from "node:test";

import { COMMERCE_CONVERSATION_DOMAIN_REGISTRATION } from "../src/commerce/commerce-conversation-domain";
import {
  HOMES_DOMAIN_MANIFEST,
  HOMES_DOMAIN_MODULE,
  HOMES_DOMAIN_RUNTIME,
  HOMES_TOOL_REGISTRATION,
  type HomesConversationTurnInput,
  type HomesConversationTurnOutput,
} from "../src/homes/homes-domain";
import { createPlatformCompositionRoot, executePlatformTurn } from "../src/shared/platform/domain-module";
import { defineDomainRuntimeDirectory, resolveDomainRuntime } from "../src/shared/platform/domain-runtime";
import { PlatformContractError, compileDomainToolPlan } from "../src/shared/platform/domain-tools";

test("Homes handles moving-out and search entry through the shared composition root with zero writes", async () => {
  const root = createPlatformCompositionRoot(HOMES_DOMAIN_MODULE);
  const movingOut = await executePlatformTurn<HomesConversationTurnInput, HomesConversationTurnOutput>(root, {
    version: "neo-platform-turn-envelope-v1",
    tenantId: "neo",
    domain: "homes",
    channel: "whatsapp",
    actorId: "person-1",
    eventId: "event-1",
    occurredAt: "2026-08-03T00:00:00.000Z",
    contractVersion: HOMES_DOMAIN_MANIFEST.turnContractVersion,
    payload: { messageType: "text" as const, body: "I'm moving out of my apartment in Gwarinpa" },
  });
  assert.equal(movingOut.payload.goal, "moving_out");
  assert.deepEqual(movingOut.payload.requiredTools, ["request_listing_location"]);
  assert.match(movingOut.payload.message.body, /share its WhatsApp location/i);
  assert.match(movingOut.payload.message.body, /exact location stays private/i);
  assert.equal(movingOut.payload.writes, 0);

  const looking = await executePlatformTurn<HomesConversationTurnInput, HomesConversationTurnOutput>(root, {
    version: "neo-platform-turn-envelope-v1",
    tenantId: "neo",
    domain: "homes",
    channel: "whatsapp",
    actorId: "person-2",
    eventId: "event-2",
    occurredAt: "2026-08-03T00:00:01.000Z",
    contractVersion: HOMES_DOMAIN_MANIFEST.turnContractVersion,
    payload: { messageType: "text" as const, body: "Abeg I need 2 bedroom around Wuse, nothing pass ₦4m" },
  });
  assert.equal(looking.payload.goal, "looking_for_home");
  assert.deepEqual(looking.payload.requiredTools, ["request_search_preferences"]);
  assert.match(looking.payload.message.body, /own words/i);
  assert.doesNotMatch(looking.payload.message.body, /Neo Homes can help/i);
  assert.equal(looking.payload.writes, 0);

  const unknown = await executePlatformTurn<HomesConversationTurnInput, HomesConversationTurnOutput>(root, {
    version: "neo-platform-turn-envelope-v1",
    tenantId: "neo",
    domain: "homes",
    channel: "whatsapp",
    actorId: "person-3",
    eventId: "event-3",
    occurredAt: "2026-08-03T00:00:02.000Z",
    contractVersion: HOMES_DOMAIN_MANIFEST.turnContractVersion,
    payload: { messageType: "text" as const, body: "Hello" },
  });
  assert.match(unknown.payload.message.body, /Find an apartment, list an apartment, or ask for help/i);
  assert.doesNotMatch(unknown.payload.message.body, /Neo Homes can help/i);
});

test("Homes and Commerce tools and runtimes remain isolated", () => {
  const directory = defineDomainRuntimeDirectory(COMMERCE_CONVERSATION_DOMAIN_REGISTRATION, HOMES_DOMAIN_RUNTIME);
  assert.equal(resolveDomainRuntime(directory, "homes").adapterVersion, "neo-homes-domain-v1");
  assert.equal(resolveDomainRuntime(directory, "commerce").adapterVersion, "neo-commerce-conversation-domain-v1");
  assert.equal(Object.keys(HOMES_TOOL_REGISTRATION.tools).some((tool) => tool in COMMERCE_CONVERSATION_DOMAIN_REGISTRATION.tools.tools), false);
  assert.throws(
    () => compileDomainToolPlan(HOMES_TOOL_REGISTRATION, ["search_products" as never]),
    (error: Error) => error instanceof PlatformContractError && error.code === "unknown_tool",
  );
});
