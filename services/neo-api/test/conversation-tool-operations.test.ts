import assert from "node:assert/strict";
import test from "node:test";

import {
  CONVERSATION_TOOL_OPERATIONAL_REGISTRY,
  conversationToolOperationalSnapshot,
  validateConversationToolInvocation,
  validateConversationToolOperationalRegistry,
} from "../src/commerce/commerce-conversation-tool-operations";
import { CONVERSATION_TOOL_NAMES } from "../src/shared/conversation-state";

test("every conversation tool has one complete and compatible operational contract", () => {
  assert.doesNotThrow(validateConversationToolOperationalRegistry);
  const snapshot = conversationToolOperationalSnapshot();
  assert.equal(snapshot.toolCount, CONVERSATION_TOOL_NAMES.length);
  assert.deepEqual(Object.keys(CONVERSATION_TOOL_OPERATIONAL_REGISTRY).sort(), [...CONVERSATION_TOOL_NAMES].sort());
  assert.ok(snapshot.contracts.every((contract) =>
    contract.timeoutMs > 0
    && contract.maxAttempts > 0
    && contract.safeErrorCode
    && contract.telemetryCode
    && contract.argumentSchemaVersion
    && contract.resultSchemaVersion,
  ));
});

test("tool invocation validation rejects unknown, unbound, malformed, and sensitive arguments safely", () => {
  assert.deepEqual(validateConversationToolInvocation({ tool: "invented", actorId: "user", payload: {} }), {
    valid: false,
    code: "unknown_tool",
    safeMessage: "That operation is not available.",
  });
  assert.equal(validateConversationToolInvocation({ tool: "search_products", actorId: "", payload: {} }).valid, false);
  assert.equal(validateConversationToolInvocation({ tool: "search_products", actorId: "user", payload: [] }).valid, false);
  assert.deepEqual(
    validateConversationToolInvocation({ tool: "search_products", actorId: "user", payload: { accessToken: "unsafe" } }),
    {
      valid: false,
      code: "sensitive_payload",
      safeMessage: "Sensitive credentials cannot be passed through a conversation tool.",
    },
  );
  assert.equal(validateConversationToolInvocation({
    tool: "search_products",
    actorId: "user-1",
    sessionId: "session-1",
    payload: { query: "red shoes", maximumPriceNaira: 50_000 },
  }).valid, true);
});

test("only transient pre-effect contracts can make more than one attempt", () => {
  for (const contract of Object.values(CONVERSATION_TOOL_OPERATIONAL_REGISTRY)) {
    if (contract.maxAttempts > 1) assert.equal(contract.retryPolicy, "transient_before_effect");
    if (contract.retryPolicy === "never") assert.equal(contract.maxAttempts, 1);
  }
});
