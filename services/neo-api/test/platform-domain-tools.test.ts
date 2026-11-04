import assert from "node:assert/strict";
import test from "node:test";

import {
  PlatformContractError,
  compileDomainToolPlan,
  defineDomainToolRegistration,
  qualifiedDomainToolName,
  resolveDomainToolAlias,
  type DomainToolRegistration,
} from "../src/shared/platform/domain-tools";
import {
  COMMERCE_CONVERSATION_TOOL_REGISTRATION,
  CONVERSATION_TOOL_REGISTRY,
  CONVERSATION_TOOL_REGISTRY_VERSION,
} from "../src/commerce/commerce-conversation-tools";
import { compileConversationToolPlan } from "../src/shared/conversation-plan";

type ReferenceTool = "inspect_record" | "resolve_target" | "preview_change";

const referenceRegistration = defineDomainToolRegistration<
  "reference",
  ReferenceTool,
  "verified_record_owner",
  "none" | "exact_action_digest",
  "read_only" | "stable_action_id"
>({
  domain: "reference",
  adapterVersion: "neo-reference-domain-v1",
  registryVersion: "neo-reference-tools-v1",
  tools: {
    inspect_record: {
      kind: "read",
      dependencies: [],
      authorization: "verified_record_owner",
      confirmation: "none",
      idempotency: "read_only",
      resultSchemaVersion: "neo-reference-record-fact-v1",
    },
    resolve_target: {
      kind: "read",
      dependencies: [],
      authorization: "verified_record_owner",
      confirmation: "none",
      idempotency: "read_only",
      resultSchemaVersion: "neo-reference-target-fact-v1",
    },
    preview_change: {
      kind: "action",
      dependencies: ["inspect_record", "resolve_target"],
      authorization: "verified_record_owner",
      confirmation: "exact_action_digest",
      idempotency: "stable_action_id",
      resultSchemaVersion: "neo-reference-change-preview-fact-v1",
    },
  },
});

test("platform compiles an arbitrary typed domain tool graph without Commerce knowledge", () => {
  const plan = compileDomainToolPlan(referenceRegistration, ["preview_change"]);

  assert.deepEqual(plan.map((step) => step.tool), [
    "inspect_record",
    "resolve_target",
    "preview_change",
  ]);
  assert.deepEqual(plan.map((step) => step.requested), [false, false, true]);
  assert.equal(plan.at(-1)?.authorization, "verified_record_owner");
  assert.equal(plan.at(-1)?.confirmation, "exact_action_digest");
  assert.equal(plan.at(-1)?.idempotency, "stable_action_id");
  assert.equal(plan.at(-1)?.resultSchemaVersion, "neo-reference-change-preview-fact-v1");
});

test("platform tool registration rejects unversioned contracts and missing dependencies", () => {
  assert.throws(
    () => defineDomainToolRegistration({
      domain: "reference",
      adapterVersion: "unversioned",
      registryVersion: "neo-reference-tools-v1",
      tools: {},
    } as never),
    (error: unknown) => error instanceof PlatformContractError && error.code === "invalid_contract_version",
  );

  assert.throws(
    () => defineDomainToolRegistration({
      domain: "reference",
      adapterVersion: "neo-reference-domain-v1",
      registryVersion: "neo-reference-tools-v1",
      tools: {
        preview_change: {
          kind: "action",
          dependencies: ["missing_record_lookup"],
          authorization: "verified_record_owner",
          confirmation: "exact_action_digest",
          idempotency: "stable_action_id",
          resultSchemaVersion: "neo-reference-change-preview-fact-v1",
        },
      },
    } as never),
    (error: unknown) => error instanceof PlatformContractError && error.code === "unknown_tool_dependency",
  );
});

test("platform tool compiler rejects dependency cycles before execution", () => {
  const cyclic = defineDomainToolRegistration({
    domain: "reference",
    adapterVersion: "neo-reference-domain-v1",
    registryVersion: "neo-reference-tools-v1",
    tools: {
      inspect_record: {
        kind: "read",
        dependencies: ["inspect_target"],
        authorization: "verified_record_owner",
        confirmation: "none",
        idempotency: "read_only",
        resultSchemaVersion: "neo-reference-record-fact-v1",
      },
      inspect_target: {
        kind: "read",
        dependencies: ["inspect_record"],
        authorization: "verified_record_owner",
        confirmation: "none",
        idempotency: "read_only",
        resultSchemaVersion: "neo-reference-target-fact-v1",
      },
    },
  });

  assert.throws(
    () => compileDomainToolPlan(cyclic, ["inspect_record"]),
    (error: unknown) => error instanceof PlatformContractError && error.code === "tool_dependency_cycle",
  );
});

test("Commerce registers the complete existing tool surface and keeps plan parity", () => {
  assert.equal(COMMERCE_CONVERSATION_TOOL_REGISTRATION.domain, "commerce");
  assert.equal(COMMERCE_CONVERSATION_TOOL_REGISTRATION.adapterVersion, "neo-commerce-conversation-domain-v1");
  assert.equal(COMMERCE_CONVERSATION_TOOL_REGISTRATION.registryVersion, CONVERSATION_TOOL_REGISTRY_VERSION);
  assert.equal(COMMERCE_CONVERSATION_TOOL_REGISTRATION.tools, CONVERSATION_TOOL_REGISTRY);

  assert.deepEqual(Object.keys(CONVERSATION_TOOL_REGISTRY), [
    "search_products",
    "search_active_group_deals",
    "join_group_deal",
    "get_product_details",
    "check_inventory",
    "get_delivery_options",
    "get_seller_reputation",
    "get_buyer_saved_cart",
    "get_buyer_pending_checkout",
    "update_buyer_cart",
    "accept_checkout_quote",
    "get_order_status",
    "get_seller_attention_summary",
    "list_buyer_orders",
    "get_reorder_candidate",
    "create_reorder_cart",
    "list_buyer_saved_intents",
    "save_buyer_intent",
    "remove_buyer_saved_intent",
    "set_buyer_notification_consent",
    "list_seller_orders",
    "get_seller_order",
    "get_seller_payout_summary",
    "list_seller_customers",
    "get_seller_customer",
    "get_seller_workspace_status",
    "list_seller_catalogue",
    "get_seller_product_draft",
    "create_seller_workspace",
    "publish_seller_product",
    "seller_order_confirm_stock",
    "seller_order_mark_preparing",
    "seller_order_mark_ready",
    "seller_order_request_dispatch",
    "seller_order_confirm_dispatch",
    "seller_order_complete_order",
    "queue_seller_customer_follow_up",
    "open_seller_protected_handoff",
    "create_order",
    "initiate_payment",
    "cancel_order",
    "request_refund",
    "create_review",
    "open_return_case",
    "record_privacy_request",
    "request_human_support",
  ]);

  for (const definition of Object.values(CONVERSATION_TOOL_REGISTRY)) {
    assert.match(definition.resultSchemaVersion, /-v\d+$/);
    assert.equal(
      definition.confirmation,
      definition.authorization === "pending_action" ? "pending_action" : "none",
    );
  }

  const throughPlatform = compileDomainToolPlan(COMMERCE_CONVERSATION_TOOL_REGISTRATION, ["initiate_payment"]);
  const legacyShape = throughPlatform.map(({ confirmation: _confirmation, resultSchemaVersion: _resultSchemaVersion, ...step }) => step);
  assert.deepEqual(compileConversationToolPlan(["initiate_payment"]), legacyShape);
  assert.equal(qualifiedDomainToolName(COMMERCE_CONVERSATION_TOOL_REGISTRATION, "initiate_payment"), "commerce.initiate_payment");
  assert.equal(resolveDomainToolAlias(COMMERCE_CONVERSATION_TOOL_REGISTRATION, "commerce.initiate_payment", { allowLegacyUnqualified: false }), "initiate_payment");
  assert.equal(resolveDomainToolAlias(COMMERCE_CONVERSATION_TOOL_REGISTRATION, "initiate_payment", { allowLegacyUnqualified: true }), "initiate_payment");
  assert.throws(() => resolveDomainToolAlias(COMMERCE_CONVERSATION_TOOL_REGISTRATION, "initiate_payment", { allowLegacyUnqualified: false }), /not registered/);
});

test("Core tool orchestration has no imports from Commerce implementations", async () => {
  const source = await import("node:fs/promises").then(({ readFile }) => readFile(
    new URL("../src/shared/platform/domain-tools.ts", import.meta.url),
    "utf8",
  ));

  assert.doesNotMatch(source, /from ["'][^"']*(catalog|commerce|group-deals|orders|payments|shipments)/);
});

// This type assertion makes accidental widening to unbounded string metadata a compile failure.
const typedRegistration: DomainToolRegistration<
  "reference",
  keyof typeof referenceRegistration.tools,
  "verified_record_owner",
  "none" | "exact_action_digest",
  "read_only" | "stable_action_id"
> = referenceRegistration;
void typedRegistration;
