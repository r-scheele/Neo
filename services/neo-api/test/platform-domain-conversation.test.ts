import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  applyConversationDecision,
  COMMERCE_CONVERSATION_STATE_CONTRACT,
  emptyCommerceSessionState,
  syncCommerceSessionState,
  type ConversationDecisionTrace,
} from "../src/shared/conversation-state";
import {
  applyDomainPlannerDecision,
  createDomainSessionEnvelope,
  createDomainSessionState,
  defineDomainConversationContract,
  PlatformConversationContractError,
  readDomainSessionEnvelope,
  synchronizeDomainSessionState,
  validateDomainToolExecution,
} from "../src/shared/platform/domain-conversation";
import { defineDomainToolRegistration } from "../src/shared/platform/domain-tools";

type ReferenceState = { capacity: number; operationReference?: string; updatedAt: string };
type ReferenceDecision = { operation: "credit" | "debit"; amount: number };
type ReferenceUpdate = { operationReference: string; now: string };

const referenceConversation = defineDomainConversationContract<
  "reference",
  ReferenceState,
  ReferenceDecision,
  ReferenceUpdate
>({
  schemaVersion: "neo-domain-conversation-contract-v1",
  domain: "reference",
  adapterVersion: "reference-domain-v1",
  plannerContractVersion: "reference-planner-v1",
  stateSchemaVersion: "reference-state-v1",
  createState: (now) => ({ capacity: 0, updatedAt: now }),
  reduceDecision: (current, decision, now) => ({
    ...(current ?? { capacity: 0, updatedAt: now }),
    capacity: (current?.capacity ?? 0) + (decision.operation === "credit" ? decision.amount : -decision.amount),
    updatedAt: now,
  }),
  synchronizeState: (state, update) => ({ ...state, operationReference: update.operationReference, updatedAt: update.now }),
});

test("Core creates, reduces, synchronizes, and envelopes arbitrary typed domain state", () => {
  const initial = createDomainSessionState(referenceConversation, "2026-07-18T10:00:00.000Z");
  const reduced = applyDomainPlannerDecision(
    referenceConversation,
    initial,
    { operation: "credit", amount: 50_000 },
    "2026-07-18T10:01:00.000Z",
  );
  const synchronized = synchronizeDomainSessionState(referenceConversation, reduced, {
    operationReference: "operation-1",
    now: "2026-07-18T10:02:00.000Z",
  });
  const envelope = createDomainSessionEnvelope(referenceConversation, synchronized);

  assert.deepEqual(readDomainSessionEnvelope(referenceConversation, envelope), {
    capacity: 50_000,
    operationReference: "operation-1",
    updatedAt: "2026-07-18T10:02:00.000Z",
  });
  assert.equal(envelope.domain, "reference");
  assert.equal(envelope.stateSchemaVersion, "reference-state-v1");
});

test("session envelopes fail closed across domain or contract-version boundaries", () => {
  const envelope = createDomainSessionEnvelope(referenceConversation, createDomainSessionState(referenceConversation, "now"));
  const changedContract = defineDomainConversationContract({
    ...referenceConversation,
    domain: "treasury" as const,
    adapterVersion: "treasury-domain-v1" as const,
  });
  assert.throws(
    () => readDomainSessionEnvelope(changedContract, envelope),
    (error: Error) => error instanceof PlatformConversationContractError && error.code === "domain_mismatch",
  );
});

test("generic tool validation is domain-registered and preserves stable order", () => {
  const tools = defineDomainToolRegistration<"reference", "read_capacity" | "simulate_operation", "owner", "none", "none">({
    domain: "reference",
    adapterVersion: "reference-domain-v1",
    registryVersion: "reference-tools-v1",
    tools: {
      read_capacity: {
        kind: "read",
        authorization: "owner",
        confirmation: "none",
        idempotency: "none",
        dependencies: [],
        resultSchemaVersion: "reference-result-v1",
      },
      simulate_operation: {
        kind: "action",
        authorization: "owner",
        confirmation: "none",
        idempotency: "none",
        dependencies: ["read_capacity"],
        resultSchemaVersion: "reference-result-v1",
      },
    },
  });
  assert.deepEqual(
    validateDomainToolExecution(tools, ["read_capacity", "simulate_operation", "read_capacity"], ["read_capacity"]),
    { required: ["read_capacity", "simulate_operation"], executed: ["read_capacity"], missing: ["simulate_operation"] },
  );
});

test("Commerce state behavior is preserved behind the generic contract without Core vocabulary", async () => {
  const now = "2026-07-18T11:00:00.000Z";
  const trace: ConversationDecisionTrace = {
    id: "decision-1",
    intents: [{ type: "search_products", confidence: 0.98 }],
    entities: { productQuery: "running shoes", colour: "black", quantity: 2 },
    proposedStateChanges: [],
    requiredTools: ["search_products"],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: "Search the catalogue.",
  };
  const initial = emptyCommerceSessionState(now);
  const reduced = applyConversationDecision(initial, trace, now);
  const synchronized = syncCommerceSessionState(reduced, {
    recommendations: [{ productId: "product-1" }],
    now,
  });

  assert.equal(COMMERCE_CONVERSATION_STATE_CONTRACT.domain, "commerce");
  assert.equal(synchronized.buyer.productQuery, "running shoes");
  assert.equal(synchronized.buyer.colour, "black");
  assert.equal(synchronized.buyer.quantity, 2);
  assert.deepEqual(synchronized.buyer.activeProductIds, ["product-1"]);

  const core = await readFile(new URL("../src/shared/platform/domain-conversation.ts", import.meta.url), "utf8");
  assert.doesNotMatch(core, /product|buyer|seller|cart|checkout|order|commerce/i);
});
