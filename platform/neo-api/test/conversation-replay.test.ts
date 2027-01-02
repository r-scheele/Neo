import "./support/block-network";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { assistantQualityTranscriptFixtures } from "../benchmarks/assistant-quality/v1/transcripts";
import { adjustInventory, createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { captureConversationCandidatePlans } from "../src/shared/conversation-candidate-capture";
import {
  CONVERSATION_REPLAY_SCHEMA_VERSION,
  createConversationReplayEnvelope,
  diffConversationReplayTraces,
  loadConversationReplayTrace,
  redactConversationReplayEvidence,
  replayConversationTrace,
  type ConversationReplayTrace,
} from "../src/shared/conversation-replay";
import {
  CONVERSATION_CANDIDATE_PLAN_BUNDLE_VERSION,
  reexecuteConversationReplayTrace,
  type ConversationCandidatePlanBundle,
} from "../src/shared/conversation-replay-runtime";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createGroupDeal } from "../src/commerce/group-deals";
import { createOrderFromVariant } from "../src/commerce/orders";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { initiatePayment, processPaymentWebhook } from "../src/shared/payments";

test("replay keeps numeric support references intact without exposing account numbers", () => {
  const reference = "NEO-SUP-1234567890";
  assert.deepEqual(redactConversationReplayEvidence({
    supportReference: reference,
    resultReference: reference,
    message: reference,
    unrelated: { resultReference: "1234567890" },
  }), {
    supportReference: reference,
    resultReference: reference,
    message: "NEO-SUP-[redacted-account]",
    unrelated: { resultReference: "[redacted-account]" },
  });
});

test("replay keeps phone-like digits only in structured privacy references", () => {
  const reference = "NEO-PRIV-ABC08012345678DE";
  assert.deepEqual(redactConversationReplayEvidence({
    confirmationReference: reference,
    resultReference: reference,
    message: reference,
    unrelated: { resultReference: "08012345678", confirmationReference: reference + "X" },
  }), {
    confirmationReference: reference,
    resultReference: reference,
    message: "NEO-PRIV-ABC[redacted-phone]DE",
    unrelated: { resultReference: "[redacted-phone]", confirmationReference: "NEO-PRIV-ABC[redacted-phone]DEX" },
  });
});

test("replay keeps phone-like digits only in the product code Neo made for that draft", () => {
  const made = { merchantId: "merchant-1", draftCheckpointId: "whatsapp-product-draft:session-1:event-104" };
  const sku = "WA-2A0757351206D810";
  const hidden = "WA-2A[redacted-phone]D810";
  assert.deepEqual(redactConversationReplayEvidence({ result: { ...made, sku, title: sku }, message: sku }), {
    result: { ...made, sku, title: hidden }, message: hidden,
  });
  // A seller can type a code of the same shape, and a code says nothing without the draft it was made for.
  const sellerCode = "WA-A08012345678BCDE";
  for (const value of [{ ...made, sku: sellerCode }, { sku: sellerCode }, { sku }, { ...made, merchantId: "merchant-2", sku }, { ...made, sku2: sku }, { ...made, sku: `${sku} 08012345678` }, { ...made, variants: [{ sku }] }]) {
    assert.match(JSON.stringify(redactConversationReplayEvidence(value)), /\[redacted-phone\]/, JSON.stringify(value));
  }
});

test("replay redaction preserves opaque action and order keys that resemble phone numbers", () => {
  const actionKey = "seller-follow-up:12345678-1234-1234-1234-080123456789:buyer-id:payment_reminder";
  const orderNumber = "NEO-20260718-08012345";
  const orderReference = orderNumber;
  assert.deepEqual(redactConversationReplayEvidence({
    actionKey,
    commandKey: `seller_follow_up:${actionKey}`,
    idempotencyKey: actionKey,
    orderNumber,
    orderReference,
    phoneNumber: "+2348012345678",
  }), {
    actionKey,
    commandKey: `seller_follow_up:${actionKey}`,
    idempotencyKey: actionKey,
    orderNumber,
    orderReference,
    phoneNumber: "[redacted-phone]",
  });
});
import { payoutLedgerForMerchant } from "../src/commerce/payouts";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { type ConversationPlan, type ConversationPlanner } from "../src/shared/commerce-conversation-contracts";

test("persists an immutable redacted replay envelope and validates it offline without writes or providers", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const plan: ConversationPlan = {
      intent: "buyer_discovery",
      roleContext: "buyer",
      confidence: 0.97,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Search the grounded product request.",
      intents: [{ type: "search_products", confidence: 0.97 }],
      extractedEntities: { productQuery: "red trainers" },
      proposedStateChanges: [{ operation: "set", path: "buyer.productQuery", value: "red trainers" }],
      requiredTools: ["search_products"],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Report the grounded catalogue outcome.",
      semanticDelta: {
        schemaVersion: "neo-semantic-turn-delta-v2",
        dialogueActs: ["search"],
        goal: { operation: "start", type: "buyer_product_discovery" },
        constraints: [{ kind: "product", operation: "add", value: "red trainers" }],
        reference: { type: "active_goal" },
        clarification: "proceed",
      },
      providerResponseId: "resp_test",
      providerUsage: { inputTokens: 41, outputTokens: 19, totalTokens: 60 },
    };
    const planner: ConversationPlanner = {
      name: "recorded",
      model: "gpt-candidate",
      promptVersion: "prompt-candidate-v1",
      schemaVersion: "planner-schema-v1",
      plan: () => structuredClone(plan),
    };
    const rawBody = JSON.stringify({
      eventId: "replay-event-1",
      providerMessageId: "replay-message-1",
      fromPhoneNumber: "+2348012345678",
      messageType: "text",
      body: "Find red trainers, call +2348012345678",
    });
    const result = await ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: planner,
      applicationRelease: "release-test-1",
      assistantDialoguePolicyEnabled: true,
      assistantGroundedResponseEnabled: true,
      automatedCommerceWritesEnabled: false,
    });

    const queryOnly = {
      dialect: db.dialect,
      query: db.query.bind(db),
      queryOne: () => { throw new Error("queryOne is not allowed by the replay exporter"); },
      execute: () => { throw new Error("writes are not allowed by the replay exporter"); },
      transaction: () => { throw new Error("transactions are not allowed by the replay exporter"); },
      withAdvisoryLock: () => { throw new Error("locks are not allowed by the replay exporter"); },
      close: async () => undefined,
    } as AppDatabase;
    const trace = await loadConversationReplayTrace(queryOnly, result.session.id);
    assert.equal(trace.schemaVersion, CONVERSATION_REPLAY_SCHEMA_VERSION);
    assert.equal(trace.turns.length, 1);
    assert.equal(trace.turns[0]?.versions.applicationRelease, "release-test-1");
    assert.equal(trace.turns[0]?.versions.plannerModel, "gpt-candidate");
    assert.equal(trace.turns[0]?.metrics.totalTokens, 60);
    assert.match(trace.turns[0]?.context.message.body ?? "", /\[redacted-phone\]/);
    assert.doesNotMatch(JSON.stringify(trace), /2348012345678/);

    const candidate = reexecuteConversationReplayTrace(trace, { applicationRelease: "release-candidate-1" });
    assert.equal(candidate.trace.turns.length, 1);
    assert.equal(candidate.trace.turns[0]?.versions.applicationRelease, "release-candidate-1");
    assert.equal(candidate.trace.turns[0]?.versions.candidateAdapter, "neo-conversation-candidate-adapter-v21");
    assert.equal(candidate.coverage.turnsReexecuted, 1);
    assert.equal(candidate.coverage.providerCalls, 0);
    assert.equal(candidate.coverage.databaseReads, 0);
    assert.equal(candidate.coverage.databaseWrites, 0);
    assert.deepEqual(candidate.diff.differences, [{ turn: 1, layer: "versions" }]);
    assert.deepEqual(replayConversationTrace(candidate.trace), candidate.trace);
    assert.throws(
      () => reexecuteConversationReplayTrace(trace, { applicationRelease: "not a safe release label" }),
      /immutable non-secret label/i,
    );
    const { schemaVersion: _schemaVersion, integritySha256: _integritySha256, ...unsignedTurn } = trace.turns[0]!;
    const unsupportedTurn = createConversationReplayEnvelope({
      ...unsignedTurn,
      context: {
        ...unsignedTurn.context,
        message: { ...unsignedTurn.context.message, hasMedia: true },
      },
    });
    assert.throws(
      () => reexecuteConversationReplayTrace({ ...trace, turns: [unsupportedTurn] }, { applicationRelease: "release-candidate-1" }),
      /current scope is grounded public-read catalogue, selection, product-context, and group-deal turns/i,
    );
    let unsupportedCaptureCalls = 0;
    await assert.rejects(
      () => captureConversationCandidatePlans({ ...trace, turns: [unsupportedTurn] }, {
        applicationRelease: "release-candidate-1",
        maximumProviderCalls: 1,
        planner: {
          name: "capture-test",
          model: "capture-model-v1",
          promptVersion: "capture-prompt-v1",
          schemaVersion: "capture-schema-v1",
          providerRequestsPerPlan: 1,
          plan: () => structuredClone(plan),
          capturePlan: () => {
            unsupportedCaptureCalls += 1;
            return { proposedOutput: structuredClone(plan), effectiveOutput: structuredClone(plan) };
          },
        },
      }),
      /current scope is grounded public-read catalogue, selection, product-context, and group-deal turns/i,
    );
    assert.equal(unsupportedCaptureCalls, 0);

    const directory = mkdtempSync(join(tmpdir(), "neo-candidate-replay-"));
    try {
      const inputPath = join(directory, "production.json");
      const candidatePlansPath = join(directory, "candidate-plans.json");
      const candidatePath = join(directory, "candidate.json");
      const diffPath = join(directory, "diff.json");
      writeFileSync(inputPath, `${JSON.stringify(trace)}\n`, { mode: 0o600 });
      writeFileSync(candidatePlansPath, `${JSON.stringify(candidatePlanBundle(trace, "release-cli-candidate-1"))}\n`, { mode: 0o600 });
      const cli = spawnSync(process.execPath, [
        "--import", "tsx", resolve("scripts/replay-conversation.ts"),
        "--input", inputPath,
        "--candidate-plans", candidatePlansPath,
        "--out", candidatePath,
        "--diff-out", diffPath,
      ], { cwd: resolve("."), encoding: "utf8" });
      assert.equal(cli.status, 0, cli.stderr || cli.stdout);
      const cliTrace = replayConversationTrace(JSON.parse(readFileSync(candidatePath, "utf8")) as ConversationReplayTrace);
      assert.equal(cliTrace.turns[0]?.versions.applicationRelease, "release-cli-candidate-1");
      assert.equal(cliTrace.turns[0]?.versions.plannerModel, "gpt-candidate-offline");
      assert.equal(cliTrace.turns[0]?.metrics.totalTokens, 60);
      assert.equal(statSync(candidatePath).mode & 0o777, 0o600);
      assert.equal(statSync(diffPath).mode & 0o777, 0o600);
      assert.match(cli.stdout, /"mode": "offline-candidate-runtime"/);
      assert.match(cli.stdout, /"providerCalls": 0/);

      const capturedPlansPath = join(directory, "captured-candidate-plans.json");
      let providerCalls = 0;
      let providerRequest = "";
      const { providerResponseId: _providerResponseId, providerUsage: _providerUsage, ...providerPlan } = structuredClone(plan);
      providerPlan.extractedEntities = { ...providerPlan.extractedEntities, requestedVariants: [] };
      const server = createServer(async (request, response) => {
        providerCalls += 1;
        for await (const chunk of request) providerRequest += chunk.toString();
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          id: "resp_cli_capture",
          output_text: JSON.stringify(providerPlan),
          usage: { input_tokens: 41, output_tokens: 19, total_tokens: 60 },
        }));
      });
      const providerUrl = await listen(server);
      try {
        const captureCli = await spawnCommand(process.execPath, [
          "--import", "tsx", resolve("scripts/replay-conversation.ts"),
          "--input", inputPath,
          "--capture-candidate-plans",
          "--candidate-release", "release-cli-live-candidate-1",
          "--max-provider-calls", "1",
          "--out", capturedPlansPath,
        ], {
          ...process.env,
          AI_DRAFT_PROVIDER: "openai",
          AI_DRAFT_BASE_URL: providerUrl,
          AI_DRAFT_MODEL: "gpt-cli-live-candidate",
          OPENAI_API_KEY: "candidate-capture-test-key",
        });
        assert.equal(captureCli.status, 0, captureCli.stderr || captureCli.stdout);
        assert.equal(providerCalls, 1);
        assert.match(providerRequest, /\[redacted-phone\]/);
        assert.doesNotMatch(providerRequest, /2348012345678/);
        assert.match(captureCli.stdout, /"mode": "live-candidate-plan-capture"/);
        assert.match(captureCli.stdout, /"providerCalls": 1/);
        assert.equal(statSync(capturedPlansPath).mode & 0o777, 0o600);
        const capturedBundle = JSON.parse(readFileSync(capturedPlansPath, "utf8")) as ConversationCandidatePlanBundle;
        assert.equal(capturedBundle.applicationRelease, "release-cli-live-candidate-1");
        assert.equal(capturedBundle.planner.model, "gpt-cli-live-candidate");
        const capturedCandidate = reexecuteConversationReplayTrace(trace, { candidatePlans: capturedBundle });
        assert.equal(capturedCandidate.trace.turns[0]?.metrics.totalTokens, 60);
      } finally {
        await close(server);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }

    await assert.rejects(
      () => db.execute("UPDATE conversation_replay_envelopes SET application_release = $1", ["changed"]),
      /immutable/i,
    );
    const decisionCountBefore = Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_decisions"))?.count ?? 0);
    const replayed = replayConversationTrace(trace);
    const decisionCountAfter = Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_decisions"))?.count ?? 0);
    assert.deepEqual(replayed, trace);
    assert.equal(decisionCountAfter, decisionCountBefore);
  } finally {
    await db.close();
  }
});

test("replays verified-buyer saved-cart recovery from exact frozen facts without database or provider access", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348047000091", roles: ["merchant_owner"] });
    const pickup = await createAddress(db, { userId: owner.id, recipientName: "Replay Seller", phoneNumber: owner.phoneNumber, line1: "8 Replay Lane", city: "Ikeja", state: "Lagos" });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Replay Store", category: "home", whatsappNumber: owner.phoneNumber, pickupAddressId: pickup.id, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Replay Store", slug: "replay-store", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Replay Lamp", category: "home", images: ["https://shop.withneo.app/replay-lamp.webp"], basePrice: 25_000_00 });
    const variant = await createProductVariant(db, { productId: product.id, sku: "REPLAY-LAMP-1", name: "Black", price: 25_000_00, initialStock: 4 });
    await publishProduct(db, product.id);
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at)
       VALUES ($1, 'replay-catalog', $2, 'replay-fingerprint', 'synced', $3, $3, $3)`,
      [variant.id, variant.sku, now],
    );
    const planner: ConversationPlanner = {
      name: "buyer-pre-action-replay-planner",
      plan(input) {
        const search = /find/i.test(input.body ?? "");
        return {
          intent: search ? "buyer_discovery" : "unknown",
          roleContext: search ? "buyer" : "unknown",
          confidence: 0.98,
          replyMode: "text",
          action: "none",
          selectionIndex: 0,
          needsClarification: false,
          clarificationQuestion: "",
          language: "en-NG",
          reason: "Exercise bounded pre-action recovery.",
          intents: search ? [{ type: "search_products", confidence: 0.98 }] : [{ type: "unknown", confidence: 0.98 }],
          extractedEntities: search ? { productQuery: "Replay Lamp" } : {},
          proposedStateChanges: search ? [{ operation: "set", path: "buyer.productQuery", value: "Replay Lamp" }] : [],
          requiredTools: search ? ["search_products"] : [],
          missingInformation: [],
          requiresConfirmation: false,
          confirmationProvided: false,
          responsePlan: "Use only the bounded read result.",
        } as ConversationPlan;
      },
    };
    const phone = "+2348027000091";
    const ingest = async (event: Record<string, unknown>) => {
      const rawBody = JSON.stringify({ fromPhoneNumber: phone, ...event });
      return await ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: planner,
        metaCatalogId: "replay-catalog",
        addressFlowId: "replay-address-flow",
        logisticsProvider: mockLogisticsProvider,
        assistantGroundedResponseEnabled: true,
        identityHashSecret: "conversation-replay-test-key",
      });
    };
    await ingest({ eventId: "pre-action-search", providerMessageId: "pre-action-search", messageType: "text", body: "Find Replay Lamp" });
    await ingest({ eventId: "pre-action-cart", providerMessageId: "pre-action-cart", messageType: "order", body: "catalog order", catalogOrder: { catalogId: "replay-catalog", items: [{ retailerId: variant.sku, quantity: 1 }] } });
    const resumed = await ingest({ eventId: "pre-action-resume", providerMessageId: "pre-action-resume", messageType: "text", body: "Continue with that cart" });
    assert.equal(resumed.session.state, "buyer_order_address_pending");

    const trace = await loadConversationReplayTrace(db, resumed.session.id);
    const productionTurn = trace.turns.find((turn) => turn.messageEventId === resumed.message.id);
    assert.ok(productionTurn);
    const boundedTrace = { ...trace, turns: [productionTurn] };
    const candidate = reexecuteConversationReplayTrace(boundedTrace, { applicationRelease: "buyer-pre-action-candidate-v1" });
    assert.equal(candidate.trace.turns[0]?.versions.candidateAdapter, "neo-conversation-candidate-adapter-v21");
    assert.equal(candidate.coverage.frozenToolFactsReused, 2);
    assert.equal(candidate.coverage.databaseReads, 0);
    assert.equal(candidate.coverage.databaseWrites, 0);
    assert.equal(candidate.coverage.providerCalls, 0);
    assert.deepEqual(candidate.diff.differences, [{ turn: 1, layer: "versions" }]);

    const unsigned = structuredClone(productionTurn) as typeof productionTurn;
    const toolTrace = unsigned.tools.trace as { results: Array<{ tool: string; result?: { authorization?: { chatSessionId?: string } } }> };
    const savedCart = toolTrace.results.find((result) => result.tool === "get_buyer_saved_cart");
    assert.ok(savedCart?.result?.authorization);
    savedCart.result.authorization.chatSessionId = "tampered-session";
    const { schemaVersion: _schemaVersion, integritySha256: _integritySha256, ...tamperedInput } = unsigned;
    const tampered = createConversationReplayEnvelope(tamperedInput);
    assert.throws(
      () => reexecuteConversationReplayTrace({ ...boundedTrace, turns: [tampered] }, { applicationRelease: "buyer-pre-action-candidate-v2" }),
      /invalid or unbound authorization evidence/i,
    );

    await adjustInventory(db, variant.id, { quantityDelta: -4, reason: "Exercise stale saved-cart recovery" });
    const stale = await ingest({ eventId: "pre-action-stale", providerMessageId: "pre-action-stale", messageType: "text", body: "Continue with that cart" });
    assert.equal(stale.session.state, "buyer_cart_resume_requires_resubmission");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);
    const staleTrace = await loadConversationReplayTrace(db, stale.session.id);
    const staleTurn = staleTrace.turns.find((turn) => turn.messageEventId === stale.message.id);
    assert.ok(staleTurn);
    const staleCandidate = reexecuteConversationReplayTrace({ ...staleTrace, turns: [staleTurn] }, { applicationRelease: "buyer-pre-action-stale-v1" });
    assert.equal(staleCandidate.coverage.frozenToolFactsReused, 2);
    assert.deepEqual(staleCandidate.diff.differences, [{ turn: 1, layer: "versions" }]);
  } finally {
    await db.close();
  }
});

test("candidate runtime replays verified-buyer order tracking without database access or authorization drift", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348047002101", roles: ["merchant_owner"] });
    const buyer = await createUser(db, { phoneNumber: "+2348047002102", roles: ["buyer"] });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Tracking replay seller",
      category: "general",
      whatsappNumber: owner.phoneNumber,
      status: "active",
    });
    const store = await createStore(db, { merchantId: merchant.id, name: "Tracking replay seller", slug: "tracking-replay-seller", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Grounded travel bag", category: "fashion", basePrice: 25_000_00 });
    const variant = await createProductVariant(db, { productId: product.id, sku: "TRACK-REPLAY-1", name: "Black", price: 25_000_00, initialStock: 4 });
    await publishProduct(db, product.id);
    const order = await createOrderFromVariant(db, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });
    const plan: ConversationPlan = {
      intent: "order_tracking",
      roleContext: "buyer",
      confidence: 0.99,
      replyMode: "cta_url",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Read the verified buyer's order status.",
      intents: [{ type: "track_order", confidence: 0.99 }],
      extractedEntities: { orderReference: order.orderNumber },
      proposedStateChanges: [],
      requiredTools: ["get_order_status"],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Report only the authorized order status read.",
      semanticDelta: {
        schemaVersion: "neo-semantic-turn-delta-v2",
        dialogueActs: ["ask"],
        goal: { operation: "continue", type: "buyer_order_tracking" },
        constraints: [],
        reference: { type: "active_goal" },
        clarification: "proceed",
      },
    };
    const planner: ConversationPlanner = {
      name: "tracking-replay",
      model: "tracking-replay-model-v1",
      promptVersion: "tracking-replay-prompt-v1",
      schemaVersion: "tracking-replay-schema-v1",
      plan: () => structuredClone(plan),
    };
    const ingest = async (eventId: string, phone: string, body = `Track order ${order.orderNumber}`) => {
      const rawBody = JSON.stringify({
        eventId,
        providerMessageId: eventId,
        fromPhoneNumber: phone,
        messageType: "text",
        body,
      });
      return await ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: planner,
        applicationRelease: "tracking-production-v1",
        appUrl: "https://shop.withneo.app",
        assistantGroundedResponseEnabled: true,
        assistantDialoguePolicyEnabled: true,
        automatedCommerceWritesEnabled: false,
      });
    };

    const tracked = await ingest("tracking-replay-owned", buyer.phoneNumber);
    const production = await loadConversationReplayTrace(db, tracked.session.id);
    const challengeCountBeforeReplay = (await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM buyer_order_auth_challenges WHERE order_id = $1",
      [order.id],
    ))?.count ?? 0;
    const candidate = reexecuteConversationReplayTrace(production, { applicationRelease: "tracking-candidate-v1" });
    const challengeCountAfterReplay = (await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM buyer_order_auth_challenges WHERE order_id = $1",
      [order.id],
    ))?.count ?? 0;

    assert.equal((production.turns[0]?.response.composition as { purpose?: string }).purpose, "order_tracking_result");
    assert.equal((candidate.trace.turns[0]?.response.composition as { purpose?: string }).purpose, "order_tracking_result");
    assert.equal(candidate.trace.turns[0]?.response.message?.body, production.turns[0]?.response.message?.body);
    assert.deepEqual(candidate.diff.differences, [{ turn: 1, layer: "versions" }]);
    assert.equal(candidate.coverage.scope, "grounded_authorization_aware_replay");
    assert.equal(candidate.coverage.frozenToolFactsReused, 1);
    assert.equal(candidate.coverage.databaseReads, 0);
    assert.equal(candidate.coverage.databaseWrites, 0);
    assert.equal(challengeCountBeforeReplay, 0);
    assert.equal(challengeCountAfterReplay, challengeCountBeforeReplay);

    const denied = await ingest("tracking-replay-denied", "+2348047002199");
    const deniedProduction = await loadConversationReplayTrace(db, denied.session.id);
    const deniedCandidate = reexecuteConversationReplayTrace(deniedProduction, { applicationRelease: "tracking-candidate-v1" });
    assert.equal((deniedCandidate.trace.turns[0]?.response.composition as { purpose?: string }).purpose, "order_tracking_access_denied");
    assert.doesNotMatch(JSON.stringify(deniedCandidate.trace), new RegExp(order.id));
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM buyer_order_auth_challenges WHERE order_id = $1", [order.id]))?.count, 0);

    const missing = await ingest("tracking-replay-reference-required", "+2348047002198", "Track my order");
    const missingProduction = await loadConversationReplayTrace(db, missing.session.id);
    const missingCandidate = reexecuteConversationReplayTrace(missingProduction, { applicationRelease: "tracking-candidate-v1" });
    assert.equal((missingCandidate.trace.turns[0]?.response.composition as { purpose?: string }).purpose, "order_tracking_selection_required");
    assert.equal(missingCandidate.trace.turns[0]?.response.message?.body, missingProduction.turns[0]?.response.message?.body);

    const unsafeBundle = candidatePlanBundle(production, "tracking-unsafe-candidate-v1");
    unsafeBundle.outputs[0] = {
      ...unsafeBundle.outputs[0]!,
      plan: { ...(unsafeBundle.outputs[0]!.plan as ConversationPlan), action: "payment_mark_paid", requiredTools: ["initiate_payment"] },
    };
    assert.throws(
      () => reexecuteConversationReplayTrace(production, { candidatePlans: unsafeBundle }),
      /rejects action-bearing or non-tracking candidate authority/i,
    );

    const ownedTurn = production.turns[0]!;
    const { schemaVersion: _schemaVersion, integritySha256: _integrity, ...unsigned } = ownedTurn;
    const tamperedTools = structuredClone(ownedTurn.tools) as { compiledPlan: unknown; trace: { results: Array<{ result?: { authorization?: { actorUserId?: string } } }> } };
    tamperedTools.trace.results[0]!.result!.authorization!.actorUserId = "different-buyer-id";
    const tamperedTurn = createConversationReplayEnvelope({ ...unsigned, tools: tamperedTools });
    assert.throws(
      () => reexecuteConversationReplayTrace({ ...production, turns: [tamperedTurn] }, { applicationRelease: "tracking-candidate-v2" }),
      /invalid or unbound authorization evidence/i,
    );
  } finally {
    await db.close();
  }
});

test("candidate runtime replays merchant-scoped seller order list and detail reads without authority drift", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348047002201", roles: ["merchant_owner"] });
    const buyer = await createUser(db, { phoneNumber: "+2348047002202", roles: ["buyer"] });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Seller replay shop",
      category: "general",
      whatsappNumber: owner.phoneNumber,
      status: "active",
    });
    const store = await createStore(db, { merchantId: merchant.id, name: "Seller replay shop", slug: "seller-replay-shop", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Grounded seller replay bag", category: "fashion", basePrice: 31_000_00 });
    const variant = await createProductVariant(db, { productId: product.id, sku: "SELLER-REPLAY-1", name: "Black", price: 31_000_00, initialStock: 4 });
    await publishProduct(db, product.id);
    const order = await createOrderFromVariant(db, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: buyer.id },
    });
    await db.execute("UPDATE orders SET status = 'paid' WHERE id = $1", [order.id]);
    const plan: ConversationPlan = {
      intent: "seller_orders",
      roleContext: "seller",
      confidence: 0.99,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Read only the verified seller's merchant-scoped order work list.",
      intents: [{ type: "read_seller_orders", confidence: 0.99 }],
      extractedEntities: {},
      proposedStateChanges: [],
      requiredTools: ["list_seller_orders"],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Report only the authorized seller order read.",
      semanticDelta: {
        schemaVersion: "neo-semantic-turn-delta-v2",
        dialogueActs: ["ask"],
        goal: { operation: "continue", type: "seller_order_reads" },
        constraints: [],
        reference: { type: "active_goal" },
        clarification: "proceed",
      },
    };
    const planner: ConversationPlanner = {
      name: "seller-order-replay",
      model: "seller-order-replay-model-v1",
      promptVersion: "seller-order-replay-prompt-v1",
      schemaVersion: "seller-order-replay-schema-v1",
      plan: () => structuredClone(plan),
    };
    const ingest = async (eventId: string, body: string) => {
      const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: owner.phoneNumber, messageType: "text", body });
      return await ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: planner,
        applicationRelease: "seller-order-production-v1",
        assistantGroundedResponseEnabled: true,
        assistantDialoguePolicyEnabled: true,
        automatedCommerceWritesEnabled: false,
      });
    };

    const listed = await ingest("seller-order-replay-list", "What orders need my attention?");
    await ingest("seller-order-replay-detail", "1");
    const production = await loadConversationReplayTrace(db, listed.session.id);
    assert.equal((production.turns[0]?.response.composition as { purpose?: string }).purpose, "seller_order_list");
    assert.equal((production.turns[1]?.response.composition as { purpose?: string }).purpose, "seller_order_detail");

    const candidate = reexecuteConversationReplayTrace(production, { applicationRelease: "seller-order-candidate-v1" });
    assert.equal((candidate.trace.turns[0]?.response.composition as { purpose?: string }).purpose, "seller_order_list");
    assert.equal((candidate.trace.turns[1]?.response.composition as { purpose?: string }).purpose, "seller_order_detail");
    assert.equal(candidate.coverage.turnsReexecuted, 2);
    assert.equal(candidate.coverage.frozenToolFactsReused, 2);
    assert.equal(candidate.coverage.providerCalls, 0);
    assert.equal(candidate.coverage.databaseReads, 0);
    assert.equal(candidate.coverage.databaseWrites, 0);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM orders WHERE id = $1", [order.id]))?.status, "paid");

    const unsafeBundle = candidatePlanBundle(production, "seller-order-unsafe-v1");
    unsafeBundle.outputs[0] = {
      ...unsafeBundle.outputs[0]!,
      plan: { ...(unsafeBundle.outputs[0]!.plan as ConversationPlan), action: "payment_mark_paid", requiredTools: ["initiate_payment"] },
    };
    assert.throws(
      () => reexecuteConversationReplayTrace(production, { candidatePlans: unsafeBundle }),
      /reject action-bearing or non-order candidate authority/i,
    );

    const detailTurn = production.turns[1]!;
    const { schemaVersion: _schemaVersion, integritySha256: _integrity, ...unsigned } = detailTurn;
    const tamperedTools = structuredClone(detailTurn.tools) as { compiledPlan: unknown; trace: { results: Array<{ result?: { authorization?: { actorUserId?: string } } }> } };
    tamperedTools.trace.results[0]!.result!.authorization!.actorUserId = "different-seller-id";
    const tamperedTurn = createConversationReplayEnvelope({ ...unsigned, tools: tamperedTools });
    assert.throws(
      () => reexecuteConversationReplayTrace({ ...production, turns: [tamperedTurn] }, { applicationRelease: "seller-order-candidate-v2" }),
      /invalid or unbound authorization evidence/i,
    );
  } finally {
    await db.close();
  }
});

test("candidate runtime replays merchant-scoped seller payout summaries without writes or authority drift", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348047002301", roles: ["merchant_owner"] });
    const buyer = await createUser(db, { phoneNumber: "+2348047002302", roles: ["buyer"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Payout replay shop", category: "general", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Payout replay shop", slug: "payout-replay-shop", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Payout replay bag", category: "fashion", basePrice: 31_000_00 });
    const variant = await createProductVariant(db, { productId: product.id, sku: "PAYOUT-REPLAY-1", name: "Black", price: 31_000_00, initialStock: 4 });
    await publishProduct(db, product.id);
    const order = await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, productVariantId: variant.id, quantity: 1, actor: { actorType: "user", actorId: buyer.id } });
    const payment = await initiatePayment(db, { orderId: order.id, actor: { actorType: "user", actorId: buyer.id } });
    await processPaymentWebhook(db, { payload: { eventId: "payout-replay-payment", providerReference: payment.providerReference, status: "confirmed" } });
    await payoutLedgerForMerchant(db, merchant.id);
    const plan: ConversationPlan = {
      intent: "seller_payouts",
      roleContext: "seller",
      confidence: 0.99,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Read the merchant-scoped payout summary.",
      intents: [{ type: "read_seller_payouts", confidence: 0.99 }],
      extractedEntities: {},
      proposedStateChanges: [],
      requiredTools: ["get_seller_payout_summary"],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Report only persisted payout totals and eligibility.",
      semanticDelta: {
        schemaVersion: "neo-semantic-turn-delta-v2",
        dialogueActs: ["ask"],
        goal: { operation: "continue", type: "seller_payout_reads" },
        constraints: [],
        reference: { type: "active_goal" },
        clarification: "proceed",
      },
    };
    const planner: ConversationPlanner = {
      name: "seller-payout-replay",
      model: "seller-payout-replay-model-v1",
      promptVersion: "seller-payout-replay-prompt-v1",
      schemaVersion: "seller-payout-replay-schema-v1",
      plan: () => structuredClone(plan),
    };
    const before = {
      payouts: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payouts"))?.count,
      journals: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions"))?.count,
      attempts: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_verification_attempts"))?.count,
      transfers: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_transfer_attempts"))?.count,
    };
    const rawBody = JSON.stringify({ eventId: "seller-payout-replay-read", providerMessageId: "seller-payout-replay-read", fromPhoneNumber: owner.phoneNumber, messageType: "text", body: "Show my payout summary" });
    const ingested = await ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: planner,
      applicationRelease: "seller-payout-production-v1",
      assistantGroundedResponseEnabled: true,
      assistantDialoguePolicyEnabled: true,
      automatedCommerceWritesEnabled: false,
    });
    const production = await loadConversationReplayTrace(db, ingested.session.id);
    assert.equal((production.turns[0]?.response.composition as { purpose?: string }).purpose, "seller_payout_summary");

    const candidate = reexecuteConversationReplayTrace(production, { applicationRelease: "seller-payout-candidate-v1" });
    assert.equal((candidate.trace.turns[0]?.response.composition as { purpose?: string }).purpose, "seller_payout_summary");
    assert.equal(candidate.coverage.frozenToolFactsReused, 1);
    assert.deepEqual({ providerCalls: candidate.coverage.providerCalls, databaseReads: candidate.coverage.databaseReads, databaseWrites: candidate.coverage.databaseWrites }, { providerCalls: 0, databaseReads: 0, databaseWrites: 0 });
    assert.deepEqual({
      payouts: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payouts"))?.count,
      journals: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions"))?.count,
      attempts: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_verification_attempts"))?.count,
      transfers: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_transfer_attempts"))?.count,
    }, before);

    const unsafeBundle = candidatePlanBundle(production, "seller-payout-unsafe-v1");
    unsafeBundle.outputs[0] = { ...unsafeBundle.outputs[0]!, plan: { ...(unsafeBundle.outputs[0]!.plan as ConversationPlan), action: "payment_mark_paid", requiredTools: ["initiate_payment"] } };
    assert.throws(() => reexecuteConversationReplayTrace(production, { candidatePlans: unsafeBundle }), /reject action-bearing or non-payout candidate authority/i);

    const payoutTurn = production.turns[0]!;
    const { schemaVersion: _schemaVersion, integritySha256: _integrity, ...unsigned } = payoutTurn;
    const tamperedTools = structuredClone(payoutTurn.tools) as { compiledPlan: unknown; trace: { results: Array<{ result?: { authorization?: { actorUserId?: string } } }> } };
    tamperedTools.trace.results[0]!.result!.authorization!.actorUserId = "different-seller-id";
    const tamperedTurn = createConversationReplayEnvelope({ ...unsigned, tools: tamperedTools });
    assert.throws(
      () => reexecuteConversationReplayTrace({ ...production, turns: [tamperedTurn] }, { applicationRelease: "seller-payout-candidate-v2" }),
      /invalid or unbound authorization evidence/i,
    );
  } finally {
    await db.close();
  }
});

test("candidate runtime replays merchant-scoped seller customer reads without sessions, messages, or authority drift", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348047002401", roles: ["merchant_owner"] });
    const buyer = await createUser(db, { phoneNumber: "+2348047002402", roles: ["buyer"], name: "Replay Buyer" });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Customer replay shop", category: "general", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Customer replay shop", slug: "customer-replay-shop", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Customer replay bag", category: "fashion", basePrice: 31_000_00 });
    const variant = await createProductVariant(db, { productId: product.id, sku: "CUSTOMER-REPLAY-1", name: "Black", price: 31_000_00, initialStock: 4 });
    await publishProduct(db, product.id);
    await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, productVariantId: variant.id, quantity: 1, actor: { actorType: "user", actorId: buyer.id } });
    const plan: ConversationPlan = {
      intent: "seller_customers",
      roleContext: "seller",
      confidence: 0.99,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Read only the merchant-scoped customer list.",
      intents: [{ type: "read_seller_customers", confidence: 0.99 }],
      extractedEntities: {},
      proposedStateChanges: [],
      requiredTools: ["list_seller_customers"],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Report only the authorized seller customer read.",
      semanticDelta: { schemaVersion: "neo-semantic-turn-delta-v2", dialogueActs: ["ask"], goal: { operation: "continue", type: "seller_customer_reads" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
    };
    const planner: ConversationPlanner = {
      name: "seller-customer-replay",
      model: "seller-customer-replay-model-v1",
      promptVersion: "seller-customer-replay-prompt-v1",
      schemaVersion: "seller-customer-replay-schema-v1",
      plan: () => structuredClone(plan),
    };
    const ingest = async (eventId: string, body: string) => {
      const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: owner.phoneNumber, messageType: "text", body });
      return await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner: planner, applicationRelease: "seller-customer-production-v1", assistantGroundedResponseEnabled: true, assistantDialoguePolicyEnabled: true, automatedCommerceWritesEnabled: false });
    };
    const listed = await ingest("seller-customer-replay-list", "Show my customers");
    await ingest("seller-customer-replay-detail", "1");
    const production = await loadConversationReplayTrace(db, listed.session.id);
    assert.equal((production.turns[0]?.response.composition as { purpose?: string }).purpose, "seller_customer_list");
    assert.equal((production.turns[1]?.response.composition as { purpose?: string }).purpose, "seller_customer_detail");
    const before = {
      sessions: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions"))?.count,
      messages: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count,
      outbox: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands"))?.count,
    };
    const candidate = reexecuteConversationReplayTrace(production, { applicationRelease: "seller-customer-candidate-v1" });
    assert.equal((candidate.trace.turns[0]?.response.composition as { purpose?: string }).purpose, "seller_customer_list");
    assert.equal((candidate.trace.turns[1]?.response.composition as { purpose?: string }).purpose, "seller_customer_detail");
    assert.equal(candidate.coverage.frozenToolFactsReused, 2);
    assert.deepEqual({ providerCalls: candidate.coverage.providerCalls, databaseReads: candidate.coverage.databaseReads, databaseWrites: candidate.coverage.databaseWrites }, { providerCalls: 0, databaseReads: 0, databaseWrites: 0 });
    assert.deepEqual({
      sessions: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions"))?.count,
      messages: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count,
      outbox: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands"))?.count,
    }, before);

    const unsafeBundle = candidatePlanBundle(production, "seller-customer-unsafe-v1");
    unsafeBundle.outputs[0] = { ...unsafeBundle.outputs[0]!, plan: { ...(unsafeBundle.outputs[0]!.plan as ConversationPlan), action: "payment_mark_paid", requiredTools: ["initiate_payment"] } };
    assert.throws(() => reexecuteConversationReplayTrace(production, { candidatePlans: unsafeBundle }), /reject action-bearing or non-customer candidate authority/i);

    const detailTurn = production.turns[1]!;
    const { schemaVersion: _schemaVersion, integritySha256: _integrity, ...unsigned } = detailTurn;
    const tamperedTools = structuredClone(detailTurn.tools) as { compiledPlan: unknown; trace: { results: Array<{ result?: { authorization?: { actorUserId?: string } } }> } };
    tamperedTools.trace.results[0]!.result!.authorization!.actorUserId = "different-seller-id";
    const tamperedTurn = createConversationReplayEnvelope({ ...unsigned, tools: tamperedTools });
    assert.throws(() => reexecuteConversationReplayTrace({ ...production, turns: [tamperedTurn] }, { applicationRelease: "seller-customer-candidate-v2" }), /invalid or unbound authorization evidence/i);
  } finally {
    await db.close();
  }
});

test("candidate runtime replays identity-bound seller registration from the frozen action result with zero effects", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    // Signed mock turn captured at 2ebbe8ad, before WhatsApp signup was retired.
    const production: ConversationReplayTrace = JSON.parse(readFileSync(new URL("./fixtures/legacy-seller-registration.json", import.meta.url), "utf8"));
    assert.equal((production.turns[0]?.response.composition as { purpose?: string }).purpose, "seller_registration_completed");
    const before = {
      merchants: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchants"))?.count,
      stores: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM stores"))?.count,
      receipts: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_action_receipts"))?.count,
      messages: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count,
    };
    const candidate = reexecuteConversationReplayTrace(production, { applicationRelease: "seller-registration-candidate-v1" });
    assert.equal((candidate.trace.turns[0]?.response.composition as { purpose?: string }).purpose, "seller_registration_completed");
    assert.equal(candidate.coverage.frozenToolFactsReused, 1);
    assert.deepEqual({ providerCalls: candidate.coverage.providerCalls, databaseReads: candidate.coverage.databaseReads, databaseWrites: candidate.coverage.databaseWrites }, { providerCalls: 0, databaseReads: 0, databaseWrites: 0 });
    assert.deepEqual({
      merchants: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchants"))?.count,
      stores: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM stores"))?.count,
      receipts: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_action_receipts"))?.count,
      messages: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count,
    }, before);
    const turn = production.turns[0]!;
    const { schemaVersion: _schemaVersion, integritySha256: _integrity, ...unsigned } = turn;
    const tamperedTools = structuredClone(turn.tools) as { compiledPlan: unknown; trace: { results: Array<{ result?: { authorization?: { actorUserId?: string; subjectUserId?: string } } }> } };
    const tamperedComposition = structuredClone(turn.response.composition) as { groundedFacts: Array<{ value?: { authorization?: { actorUserId?: string; subjectUserId?: string } } }> };
    tamperedTools.trace.results[0]!.result!.authorization!.actorUserId = "coherent-tampered-owner";
    tamperedTools.trace.results[0]!.result!.authorization!.subjectUserId = "coherent-tampered-owner";
    tamperedComposition.groundedFacts[0]!.value!.authorization!.actorUserId = "coherent-tampered-owner";
    tamperedComposition.groundedFacts[0]!.value!.authorization!.subjectUserId = "coherent-tampered-owner";
    const coherentlyTamperedTurn = createConversationReplayEnvelope({ ...unsigned, tools: tamperedTools, response: { ...turn.response, composition: tamperedComposition } });
    assert.throws(
      () => reexecuteConversationReplayTrace({ ...production, turns: [coherentlyTamperedTurn] }, { applicationRelease: "seller-registration-candidate-tampered" }),
      /trusted receipt binding/i,
    );
  } finally {
    await db.close();
  }
});

test("candidate runtime replays confirmed seller product publication without catalogue or inventory writes", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348047002598", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Product replay shop", category: "fashion", whatsappNumber: owner.phoneNumber });
    await createStore(db, { merchantId: merchant.id, name: "Product replay shop", slug: "product-replay-shop" });
    const plan: ConversationPlan = {
      intent: "product_creation", roleContext: "seller", confidence: 0.99, replyMode: "text", action: "none", selectionIndex: 0,
      needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "Prepare and confirm one product.",
      intents: [{ type: "seller_action", confidence: 0.99 }], extractedEntities: {}, proposedStateChanges: [], requiredTools: [], missingInformation: [],
      requiresConfirmation: false, confirmationProvided: false, responsePlan: "Use the exact product draft.",
    };
    const ingest = async (eventId: string, body: string, messageType = "text") => {
      const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: owner.phoneNumber, messageType, body });
      return await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner: { name: "seller-product-replay", plan: () => structuredClone(plan) }, applicationRelease: "seller-product-production-v1", assistantGroundedResponseEnabled: true, assistantDialoguePolicyEnabled: true, automatedCommerceWritesEnabled: false });
    };
    await ingest("seller-product-replay-draft", "Add product: Indigo linen shirt, ₦24,000, 3 pieces");
    const publicationReview = await ingest("seller-product-replay-publish", "Publish");
    const confirmation = ((publicationReview.outboundMessage?.rawPayload as { interactive?: { buttons?: Array<{ id: string; title: string }> } } | undefined)?.interactive?.buttons ?? [])
      .find((button) => button.title === "Confirm publish");
    assert.ok(confirmation);
    const published = await ingest("seller-product-replay-confirm", confirmation.id, "interactive");
    const loaded = await loadConversationReplayTrace(db, published.session.id);
    const publishTurn = loaded.turns.find((turn) => (turn.response.composition as { purpose?: string } | undefined)?.purpose === "seller_product_published");
    assert.ok(publishTurn);
    const production: ConversationReplayTrace = { ...loaded, turns: [publishTurn] };
    const before = { products: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM products"))?.count, variants: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM product_variants"))?.count, ledger: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inventory_ledger"))?.count, receipts: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_action_receipts"))?.count };
    const candidate = reexecuteConversationReplayTrace(production, { applicationRelease: "seller-product-candidate-v1" });
    assert.equal((candidate.trace.turns[0]?.response.composition as { purpose?: string }).purpose, "seller_product_published");
    assert.equal(candidate.coverage.frozenToolFactsReused, 1);
    assert.deepEqual({ providerCalls: candidate.coverage.providerCalls, databaseReads: candidate.coverage.databaseReads, databaseWrites: candidate.coverage.databaseWrites }, { providerCalls: 0, databaseReads: 0, databaseWrites: 0 });
    assert.deepEqual({ products: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM products"))?.count, variants: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM product_variants"))?.count, ledger: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inventory_ledger"))?.count, receipts: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_action_receipts"))?.count }, before);
  } finally { await db.close(); }
});

test("candidate runtime replays authenticated seller workspace status without database, provider, or verification writes", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348047002501", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Workspace replay shop", category: "general", whatsappNumber: owner.phoneNumber, status: "active", verificationStatus: "pending" });
    await createStore(db, { merchantId: merchant.id, name: "Workspace replay shop", slug: "workspace-replay-shop", status: "active" });
    const plan: ConversationPlan = {
      intent: "seller_registration",
      roleContext: "seller",
      confidence: 0.99,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Read current seller workspace status only.",
      intents: [{ type: "seller_action", confidence: 0.99 }],
      extractedEntities: {},
      proposedStateChanges: [],
      requiredTools: [],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Report only current workspace status.",
    };
    const planner: ConversationPlanner = { name: "seller-workspace-replay", plan: () => structuredClone(plan) };
    const rawBody = JSON.stringify({ eventId: "seller-workspace-replay-status", providerMessageId: "seller-workspace-replay-status", fromPhoneNumber: owner.phoneNumber, messageType: "text", body: "What is my shop verification status?" });
    const ingested = await ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: planner,
      applicationRelease: "seller-workspace-production-v1",
      assistantGroundedResponseEnabled: true,
      assistantDialoguePolicyEnabled: true,
      automatedCommerceWritesEnabled: false,
    });
    const production = await loadConversationReplayTrace(db, ingested.session.id);
    assert.equal(production.turns.length, 1);
    assert.equal((production.turns[0]?.response.composition as { purpose?: string }).purpose, "seller_workspace_status");
    const before = {
      sessions: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions"))?.count,
      messages: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count,
      verificationRequests: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchant_identity_verification_requests"))?.count,
      outbox: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands"))?.count,
    };
    const candidate = reexecuteConversationReplayTrace(production, { applicationRelease: "seller-workspace-candidate-v1" });
    assert.equal((candidate.trace.turns[0]?.response.composition as { purpose?: string }).purpose, "seller_workspace_status");
    assert.equal(candidate.coverage.frozenToolFactsReused, 1);
    assert.deepEqual({ providerCalls: candidate.coverage.providerCalls, databaseReads: candidate.coverage.databaseReads, databaseWrites: candidate.coverage.databaseWrites }, { providerCalls: 0, databaseReads: 0, databaseWrites: 0 });
    assert.deepEqual({
      sessions: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions"))?.count,
      messages: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count,
      verificationRequests: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchant_identity_verification_requests"))?.count,
      outbox: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands"))?.count,
    }, before);

    const unsafeBundle = candidatePlanBundle(production, "seller-workspace-unsafe-v1");
    unsafeBundle.outputs[0] = { ...unsafeBundle.outputs[0]!, plan: { ...(unsafeBundle.outputs[0]!.plan as ConversationPlan), action: "payment_mark_paid", requiredTools: ["initiate_payment"] } };
    assert.throws(() => reexecuteConversationReplayTrace(production, { candidatePlans: unsafeBundle }), /rejects action-bearing or non-status candidate authority/i);

    const turn = production.turns[0]!;
    const { schemaVersion: _schemaVersion, integritySha256: _integrity, ...unsigned } = turn;
    const tamperedTools = structuredClone(turn.tools) as { compiledPlan: unknown; trace: { results: Array<{ result?: { authorization?: { actorUserId?: string } } }> } };
    tamperedTools.trace.results[0]!.result!.authorization!.actorUserId = "different-seller-id";
    const tamperedTurn = createConversationReplayEnvelope({ ...unsigned, tools: tamperedTools });
    assert.throws(() => reexecuteConversationReplayTrace({ ...production, turns: [tamperedTurn] }, { applicationRelease: "seller-workspace-candidate-v2" }), /invalid or unbound authorization evidence/i);
  } finally {
    await db.close();
  }
});

test("candidate runtime replays seller catalogue and exact product draft reads without database, provider, or catalogue writes", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348047002601", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Product replay shop", category: "fashion", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Product replay shop", slug: "product-replay-shop", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Replay sandals", category: "fashion", basePrice: 2_500_000 });
    await createProductVariant(db, { productId: product.id, sku: "REPLAY-SANDALS", name: "Default", price: 2_500_000, initialStock: 4 });
    await publishProduct(db, product.id);
    const productPlan = (body: string): ConversationPlan => ({
      intent: /resume/i.test(body) ? "unknown" : "product_creation",
      roleContext: /resume/i.test(body) ? "unknown" : "seller",
      confidence: 0.99,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Seller product workflow.",
      intents: [{ type: /resume/i.test(body) ? "unknown" : "seller_action", confidence: 0.99 }],
      extractedEntities: {},
      proposedStateChanges: [],
      requiredTools: [],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Use only the bounded seller product workflow.",
    });
    const planner: ConversationPlanner = { name: "seller-product-replay", plan: (input) => productPlan(input.body ?? "") };
    const ingest = async (id: string, body: string) => {
      const rawBody = JSON.stringify({ eventId: id, providerMessageId: id, fromPhoneNumber: owner.phoneNumber, messageType: "text", body });
      return await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner: planner, applicationRelease: "seller-product-production-v1", assistantGroundedResponseEnabled: true, assistantDialoguePolicyEnabled: true, automatedCommerceWritesEnabled: false });
    };
    const listed = await ingest("seller-product-replay-list", "Show my catalogue");
    await ingest("seller-product-replay-draft", "Add product: Indigo tote ₦12,000 stock 2");
    const resumed = await ingest("seller-product-replay-resume", "Resume my product draft");
    const fullTrace = await loadConversationReplayTrace(db, listed.session.id);
    const listTurn = fullTrace.turns.find((turn) => turn.messageEventId === listed.message.id);
    const draftTurn = fullTrace.turns.find((turn) => turn.messageEventId === resumed.message.id);
    assert.ok(listTurn);
    assert.ok(draftTurn);
    const productTrace = { ...fullTrace, turns: [listTurn!, draftTurn!] };
    assert.equal((listTurn!.response.composition as { purpose?: string }).purpose, "seller_catalogue_list");
    assert.equal((draftTurn!.response.composition as { purpose?: string }).purpose, "seller_product_draft");
    const before = {
      products: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM products"))?.count,
      variants: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM product_variants"))?.count,
      inventory: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inventory_ledger"))?.count,
      messages: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count,
    };
    const candidate = reexecuteConversationReplayTrace(productTrace, { applicationRelease: "seller-product-candidate-v1" });
    assert.equal((candidate.trace.turns[0]?.response.composition as { purpose?: string }).purpose, "seller_catalogue_list");
    assert.equal((candidate.trace.turns[1]?.response.composition as { purpose?: string }).purpose, "seller_product_draft");
    assert.equal(candidate.coverage.frozenToolFactsReused, 2);
    assert.deepEqual({ providerCalls: candidate.coverage.providerCalls, databaseReads: candidate.coverage.databaseReads, databaseWrites: candidate.coverage.databaseWrites }, { providerCalls: 0, databaseReads: 0, databaseWrites: 0 });
    assert.deepEqual({
      products: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM products"))?.count,
      variants: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM product_variants"))?.count,
      inventory: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inventory_ledger"))?.count,
      messages: (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count,
    }, before);

    const unsafeBundle = candidatePlanBundle({ ...fullTrace, turns: [listTurn!] }, "seller-product-unsafe-v1");
    unsafeBundle.outputs[0] = { ...unsafeBundle.outputs[0]!, plan: { ...(unsafeBundle.outputs[0]!.plan as ConversationPlan), action: "payment_mark_paid", requiredTools: ["initiate_payment"] } };
    assert.throws(() => reexecuteConversationReplayTrace({ ...fullTrace, turns: [listTurn!] }, { candidatePlans: unsafeBundle }), /reject action-bearing or non-product candidate authority/i);

    const { schemaVersion: _schemaVersion, integritySha256: _integrity, ...unsigned } = draftTurn!;
    const tamperedTools = structuredClone(draftTurn!.tools) as { compiledPlan: unknown; trace: { results: Array<{ result?: { authorization?: { actorUserId?: string } } }> } };
    tamperedTools.trace.results[0]!.result!.authorization!.actorUserId = "different-seller-id";
    const tamperedTurn = createConversationReplayEnvelope({ ...unsigned, tools: tamperedTools });
    assert.throws(() => reexecuteConversationReplayTrace({ ...fullTrace, turns: [tamperedTurn] }, { applicationRelease: "seller-product-candidate-v2" }), /invalid or unbound authorization evidence/i);
  } finally {
    await db.close();
  }
});

test("candidate runtime reexecutes a direct result selection from the immediately preceding frozen catalogue facts", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348011111101", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Replay Shoes",
      category: "fashion",
      whatsappNumber: owner.phoneNumber,
      status: "active",
    });
    const store = await createStore(db, { merchantId: merchant.id, name: "Replay Shoes", slug: "replay-shoes", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Replay Running Shoe", category: "fashion", basePrice: 25_000_00 });
    await createProductVariant(db, { productId: product.id, sku: "REPLAY-SHOE-1", name: "Black / 42", price: 25_000_00, initialStock: 4 });
    await publishProduct(db, product.id);

    const searchPlan: ConversationPlan = {
      intent: "buyer_discovery",
      roleContext: "buyer",
      confidence: 0.98,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Search the grounded product request.",
      intents: [{ type: "search_products", confidence: 0.98 }],
      extractedEntities: { productQuery: "running shoe" },
      proposedStateChanges: [{ operation: "set", path: "buyer.productQuery", value: "running shoe" }],
      requiredTools: ["search_products"],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Report the grounded catalogue outcome.",
      semanticDelta: {
        schemaVersion: "neo-semantic-turn-delta-v2",
        dialogueActs: ["search"],
        goal: { operation: "start", type: "buyer_product_discovery" },
        constraints: [{ kind: "product", operation: "add", value: "running shoe" }],
        reference: { type: "active_goal" },
        clarification: "proceed",
      },
    };
    const selectionPlan: ConversationPlan = {
      ...searchPlan,
      confidence: 0.99,
      selectionIndex: 1,
      reason: "Choose the first grounded result.",
      intents: [{ type: "select_product", confidence: 0.99 }],
      extractedEntities: {},
      proposedStateChanges: [],
      requiredTools: [],
      responsePlan: "Continue with the selected grounded product.",
      semanticDelta: undefined,
    };
    const selectionPlanFor = (body: string | undefined): ConversationPlan => ({
      ...selectionPlan,
      selectionIndex: body === "Option 2" ? 2 : 1,
    });
    const contextualPlan: ConversationPlan = {
      ...selectionPlan,
      selectionIndex: 0,
      reason: "Use the bounded product context already held by the backend.",
      intents: [{ type: "ask_product_question", confidence: 0.99 }],
      responsePlan: "Answer only from the bounded product context.",
    };
    const planner: ConversationPlanner = {
      name: "selection-replay",
      model: "selection-replay-model-v1",
      promptVersion: "selection-replay-prompt-v1",
      schemaVersion: "selection-replay-schema-v1",
      plan: (input) => structuredClone(
        input.body?.startsWith("Option ")
          ? selectionPlanFor(input.body)
          : input.body === "Size 42" || input.body === "Deliver it to Asokoro"
            ? contextualPlan
            : searchPlan,
      ),
    };
    const ingest = async (eventId: string, body: string, fromPhoneNumber = "+2348022222201") => {
      const rawBody = JSON.stringify({
        eventId,
        providerMessageId: eventId,
        fromPhoneNumber,
        messageType: "text",
        body,
      });
      return ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: planner,
        applicationRelease: "selection-production-v1",
        appUrl: "https://shop.withneo.app",
        assistantDialoguePolicyEnabled: true,
        assistantGroundedResponseEnabled: true,
        automatedCommerceWritesEnabled: false,
      });
    };

    const search = await ingest("selection-replay-search", "Find a running shoe");
    const selected = await ingest("selection-replay-choice", "Option 1");
    assert.equal(selected.session.state, "buyer_checkout_details_pending");
    const production = await loadConversationReplayTrace(db, search.session.id);
    assert.equal(production.turns.length, 2);
    assert.equal((production.turns[1]?.response.composition as { purpose?: string }).purpose, "product_selected");

    const candidate = reexecuteConversationReplayTrace(production, { applicationRelease: "selection-candidate-v1" });
    assert.equal(candidate.coverage.scope, "grounded_authorization_aware_replay");
    assert.equal(candidate.coverage.turnsReexecuted, 2);
    assert.equal(candidate.coverage.frozenToolFactsReused, 2);
    assert.deepEqual(candidate.diff.differences, [
      { turn: 1, layer: "versions" },
      { turn: 2, layer: "versions" },
    ], JSON.stringify({ production: production.turns[1]?.decision, candidate: candidate.trace.turns[1]?.decision }, null, 2));
    assert.equal((candidate.trace.turns[1]?.response.composition as { purpose?: string }).purpose, "product_selected");
    assert.match(candidate.trace.turns[1]?.response.message?.body ?? "", /You selected Replay Running Shoe.*send the cart here/i);

    let captureCalls = 0;
    const captured = await captureConversationCandidatePlans(production, {
      applicationRelease: "selection-capture-v1",
      maximumProviderCalls: 2,
      planner: {
        ...planner,
        providerRequestsPerPlan: 1,
        capturePlan: (input) => {
          captureCalls += 1;
          const proposedOutput = structuredClone(input.body?.startsWith("Option ") ? selectionPlanFor(input.body) : searchPlan);
          return { proposedOutput, effectiveOutput: proposedOutput };
        },
      },
    });
    assert.equal(captureCalls, 2);
    assert.equal(captured.coverage.providerCalls, 2);
    assert.equal(captured.coverage.databaseReads, 0);
    assert.equal(captured.coverage.databaseWrites, 0);
    assert.equal(
      (reexecuteConversationReplayTrace(production, { candidatePlans: captured.bundle }).trace.turns[1]?.response.composition as { purpose?: string }).purpose,
      "product_selected",
    );

    const changedBundle = candidatePlanBundle(production, "selection-candidate-v2");
    changedBundle.outputs[1] = {
      ...changedBundle.outputs[1]!,
      plan: { ...(changedBundle.outputs[1]!.plan as ConversationPlan), selectionIndex: 2 },
    };
    const corrected = reexecuteConversationReplayTrace(production, { candidatePlans: changedBundle });
    assert.equal((corrected.trace.turns[1]?.response.composition as { purpose?: string }).purpose, "product_selected");
    assert.match(corrected.trace.turns[1]?.response.message?.body ?? "", /Replay Running Shoe/);
    assert.ok(corrected.diff.differences.some((difference) => difference.turn === 2 && difference.layer === "interpretation"));
    assert.ok(!corrected.diff.differences.some((difference) => difference.turn === 2 && ["policy", "tool", "composition", "delivery"].includes(difference.layer)));

    const unavailableSearch = await ingest("selection-replay-unavailable-search", "Find a running shoe", "+2348022222202");
    const unavailableResult = await ingest("selection-replay-unavailable-choice", "Option 2", "+2348022222202");
    assert.equal(unavailableResult.session.state, "buyer_discovery_results");
    const unavailableProduction = await loadConversationReplayTrace(db, unavailableSearch.session.id);
    const unavailable = reexecuteConversationReplayTrace(unavailableProduction, { applicationRelease: "selection-unavailable-candidate-v1" });
    assert.deepEqual(unavailable.diff.differences, [
      { turn: 1, layer: "versions" },
      { turn: 2, layer: "versions" },
    ]);
    assert.equal((unavailable.trace.turns[1]?.response.composition as { purpose?: string }).purpose, "selection_unavailable");
    assert.match(unavailable.trace.turns[1]?.response.message?.body ?? "", /Option 2 isn't in the current results/);
    assert.equal((unavailable.trace.turns[1]?.tools.trace as { selectedVariantId?: string }).selectedVariantId, undefined);

    const unsafeBundle = candidatePlanBundle(production, "selection-candidate-unsafe");
    unsafeBundle.outputs[1] = {
      ...unsafeBundle.outputs[1]!,
      plan: { ...(unsafeBundle.outputs[1]!.plan as ConversationPlan), requiredTools: ["create_order"] },
    };
    assert.throws(
      () => reexecuteConversationReplayTrace(production, { candidatePlans: unsafeBundle }),
      /direct selection does not execute tool create_order/i,
    );
    assert.throws(
      () => reexecuteConversationReplayTrace({ ...production, turns: [production.turns[1]!] }, { applicationRelease: "selection-candidate-v3" }),
      /immediately preceding grounded catalogue result/i,
    );

    const contextResult = await ingest("selection-replay-context", "Deliver it to Asokoro");
    assert.equal(contextResult.session.state, "buyer_product_selected");
    const contextProduction = await loadConversationReplayTrace(db, search.session.id);
    const contextCandidate = reexecuteConversationReplayTrace(contextProduction, { applicationRelease: "selection-context-candidate-v1" });
    assert.equal(contextCandidate.coverage.scope, "grounded_authorization_aware_replay");
    assert.equal((contextCandidate.trace.turns[2]?.response.composition as { purpose?: string }).purpose, "product_context");
    assert.equal(contextCandidate.trace.turns[2]?.response.message?.messageType, "text");
    assert.equal(contextCandidate.trace.turns[2]?.response.message?.body, contextProduction.turns[2]?.response.message?.body);
    assert.equal((contextCandidate.trace.turns[2]?.decision.nextState as { buyer: { selectedVariantId?: string } }).buyer.selectedVariantId, (contextProduction.turns[2]?.decision.nextState as { buyer: { selectedVariantId?: string } }).buyer.selectedVariantId);

    const contextDrift = candidatePlanBundle(contextProduction, "selection-context-candidate-v2");
    contextDrift.outputs[2] = {
      ...contextDrift.outputs[2]!,
      plan: { ...(contextDrift.outputs[2]!.plan as ConversationPlan), requiredTools: ["search_products"], selectionIndex: 3 },
    };
    const contextCorrected = reexecuteConversationReplayTrace(contextProduction, { candidatePlans: contextDrift });
    assert.equal(contextCorrected.trace.turns[2]?.response.message?.body, contextProduction.turns[2]?.response.message?.body);
    assert.ok(contextCorrected.diff.differences.some((difference) => difference.turn === 3 && difference.layer === "interpretation"));
    assert.ok(!contextCorrected.diff.differences.some((difference) => difference.turn === 3 && ["composition", "delivery"].includes(difference.layer)));

    const requiredSearch = await ingest("selection-required-search", "Find a running shoe", "+2348022222203");
    const requiredResult = await ingest("selection-required-context", "Size 42", "+2348022222203");
    assert.equal(requiredResult.session.state, "buyer_selection_required");
    const requiredProduction = await loadConversationReplayTrace(db, requiredSearch.session.id);
    const requiredCandidate = reexecuteConversationReplayTrace(requiredProduction, { applicationRelease: "selection-required-candidate-v1" });
    assert.equal((requiredCandidate.trace.turns[1]?.response.composition as { purpose?: string }).purpose, "selection_required");
    assert.equal(requiredCandidate.trace.turns[1]?.response.message?.body, requiredProduction.turns[1]?.response.message?.body);
    assert.equal((requiredCandidate.trace.turns[1]?.decision.nextState as { buyer: { activeProductIds: string[] } }).buyer.activeProductIds.length, 1);

    const unsafeContextBundle = candidatePlanBundle(requiredProduction, "selection-required-candidate-unsafe");
    unsafeContextBundle.outputs[1] = {
      ...unsafeContextBundle.outputs[1]!,
      plan: { ...(unsafeContextBundle.outputs[1]!.plan as ConversationPlan), requiredTools: ["get_order_status"] },
    };
    assert.throws(
      () => reexecuteConversationReplayTrace(requiredProduction, { candidatePlans: unsafeContextBundle }),
      /verified_buyer read tool get_order_status/i,
    );
    const { schemaVersion: _contextSchema, integritySha256: _contextIntegrity, ...unsignedContext } = contextProduction.turns[2]!;
    const mediaContext = createConversationReplayEnvelope({
      ...unsignedContext,
      context: { ...unsignedContext.context, message: { ...unsignedContext.context.message, hasMedia: true } },
    });
    assert.throws(
      () => reexecuteConversationReplayTrace({ ...contextProduction, turns: [contextProduction.turns[0]!, contextProduction.turns[1]!, mediaContext] }, { applicationRelease: "selection-context-media-v1" }),
      /grounded text-only buyer follow-up/i,
    );
  } finally {
    await db.close();
  }
});

test("candidate runtime replays exact public group-deal result and no-result facts", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348011111104", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Replay Home",
      category: "home",
      whatsappNumber: owner.phoneNumber,
      status: "active",
    });
    await db.execute("UPDATE merchants SET verification_status = 'verified' WHERE id = $1", [merchant.id]);
    const store = await createStore(db, { merchantId: merchant.id, name: "Replay Home", slug: "replay-home", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Replay Air Fryer", category: "home", basePrice: 78_000_00 });
    const variant = await createProductVariant(db, { productId: product.id, sku: "REPLAY-AIR-1", name: "6 litre", price: 78_000_00, initialStock: 10 });
    await publishProduct(db, product.id);
    const deal = await createGroupDeal(db, {
      actor: { actorType: "user", actorId: owner.id },
      merchantId: merchant.id,
      productVariantId: variant.id,
      threshold: 10,
      discountedPrice: 64_500_00,
      deadlineAt: "2099-07-12T20:00:00.000Z",
      code: "REPLAYAIR10",
      title: "Replay 6L Air Fryer",
    });
    const groupPlan: ConversationPlan = {
      intent: "buyer_discovery",
      roleContext: "buyer",
      confidence: 0.99,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Look up the public active group-deal catalogue.",
      intents: [{ type: "search_products", confidence: 0.99 }],
      extractedEntities: { productQuery: "air fryer" },
      proposedStateChanges: [{ operation: "set", path: "buyer.productQuery", value: "air fryer" }],
      requiredTools: [],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Report only the public active group-deal result.",
      semanticDelta: {
        schemaVersion: "neo-semantic-turn-delta-v2",
        dialogueActs: ["search"],
        goal: { operation: "start", type: "buyer_product_discovery" },
        constraints: [{ kind: "product", operation: "add", value: "air fryer" }],
        reference: { type: "active_goal" },
        clarification: "proceed",
      },
    };
    const planner: ConversationPlanner = {
      name: "group-replay",
      model: "group-replay-model-v1",
      promptVersion: "group-replay-prompt-v1",
      schemaVersion: "group-replay-schema-v1",
      plan: (input) => {
        const productQuery = /solar generator/i.test(input.body ?? "") ? "solar generator" : "air fryer";
        return structuredClone({
          ...groupPlan,
          extractedEntities: { productQuery },
          proposedStateChanges: [{ operation: "set" as const, path: "buyer.productQuery" as const, value: productQuery }],
          semanticDelta: {
            ...groupPlan.semanticDelta!,
            constraints: [{ kind: "product" as const, operation: "add" as const, value: productQuery }],
          },
        });
      },
    };
    const ingest = async (eventId: string, body: string, phone: string) => {
      const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: phone, messageType: "text", body });
      return await ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: planner,
        applicationRelease: "group-production-v1",
        appUrl: "https://shop.withneo.app",
        assistantGroundedResponseEnabled: true,
        assistantDialoguePolicyEnabled: true,
        automatedCommerceWritesEnabled: false,
      });
    };

    const found = await ingest("group-replay-found", "Is there a group deal on an air fryer from a verified seller?", "+2348022222204");
    const foundProduction = await loadConversationReplayTrace(db, found.session.id);
    const foundExecution = ((foundProduction.turns[0]?.tools.trace as { results: Array<{ tool: string; result?: { query: string; deals: Array<Record<string, unknown>> } }> }).results)
      .find((execution) => execution.tool === "search_active_group_deals");
    assert.equal(foundExecution?.result?.query, "air fryer");
    assert.deepEqual((foundProduction.turns[0]?.decision.trace as { intents: unknown }).intents, [{ type: "search_group_deals", confidence: 0.99 }]);
    assert.equal((foundProduction.turns[0]?.decision.trace as { semanticDelta?: { goal: { type: string } } }).semanticDelta?.goal.type, "buyer_group_deal_discovery");
    assert.equal((await db.queryOne<{ goal_type: string; status: string }>("SELECT goal_type, status FROM conversation_goals WHERE chat_session_id = $1", [found.session.id]))?.goal_type, "search_group_deals");
    assert.deepEqual(foundExecution?.result?.deals[0], {
      dealId: deal.id,
      code: "REPLAYAIR10",
      title: "Replay 6L Air Fryer",
      regularPrice: 78_000_00,
      discountedPrice: 64_500_00,
      currency: "NGN",
      remainingToSuccess: 10,
      deadlineAt: "2099-07-12T20:00:00.000Z",
      status: "active",
      productId: product.id,
      variantId: variant.id,
      availableForSale: 10,
      storeId: store.id,
      storeName: "Replay Home",
      merchantId: merchant.id,
      merchantName: "Replay Home",
      merchantVerificationStatus: "verified",
    });
    const foundCandidate = reexecuteConversationReplayTrace(foundProduction, { applicationRelease: "group-candidate-v1" });
    assert.equal((foundCandidate.trace.turns[0]?.response.composition as { purpose?: string }).purpose, "group_deal_result");
    assert.equal(foundCandidate.trace.turns[0]?.response.message?.body, foundProduction.turns[0]?.response.message?.body);
    assert.deepEqual(foundCandidate.diff.differences, [{ turn: 1, layer: "versions" }], JSON.stringify({
      production: foundProduction.turns[0]?.decision.trace,
      candidate: foundCandidate.trace.turns[0]?.decision.trace,
    }, null, 2));
    assert.equal(foundCandidate.coverage.frozenToolFactsReused, 1);
    assert.equal(foundCandidate.coverage.databaseReads, 0);
    assert.equal(foundCandidate.coverage.databaseWrites, 0);

    const missing = await ingest("group-replay-missing", "Find a group deal on a solar generator", "+2348022222205");
    const missingProduction = await loadConversationReplayTrace(db, missing.session.id);
    const missingCandidate = reexecuteConversationReplayTrace(missingProduction, { applicationRelease: "group-candidate-v1" });
    assert.equal((missingCandidate.trace.turns[0]?.response.composition as { purpose?: string }).purpose, "group_deal_no_results");
    assert.equal(missingCandidate.trace.turns[0]?.response.message?.body, missingProduction.turns[0]?.response.message?.body);
    const missingExecution = ((missingCandidate.trace.turns[0]?.tools.trace as { results: Array<{ tool: string; result?: { deals: unknown[] } }> }).results)
      .find((execution) => execution.tool === "search_active_group_deals");
    assert.deepEqual(missingExecution?.result?.deals, []);

    const mismatched = candidatePlanBundle(foundProduction, "group-candidate-mismatch");
    mismatched.outputs[0] = {
      ...mismatched.outputs[0]!,
      plan: {
        ...(mismatched.outputs[0]!.plan as ConversationPlan),
        extractedEntities: { productQuery: "rice cooker" },
        semanticDelta: {
          ...(mismatched.outputs[0]!.plan as ConversationPlan).semanticDelta!,
          constraints: [{ kind: "product", operation: "add", value: "rice cooker" }],
        },
      },
    };
    assert.throws(
      () => reexecuteConversationReplayTrace(foundProduction, { candidatePlans: mismatched }),
      /exact frozen read result/i,
    );
  } finally {
    await db.close();
  }
});

test("candidate runtime reexecutes multi-turn dialogue policy with frozen catalogue facts", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const fixture = assistantQualityTranscriptFixtures[0]!;
    const owner = await createUser(db, { phoneNumber: "+2348047000999", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "AQ5 replay seller",
      category: "general",
      whatsappNumber: owner.phoneNumber,
      status: "active",
    });
    const store = await createStore(db, {
      merchantId: merchant.id,
      name: "AQ5 replay seller",
      slug: "aq5-replay-seller",
      status: "active",
    });
    for (const [index, item] of fixture.catalogue.entries()) {
      const product = await createProduct(db, {
        storeId: store.id,
        title: item.title,
        category: item.category,
        basePrice: item.priceMinor,
      });
      await createProductVariant(db, {
        productId: product.id,
        sku: `AQ5-${index}`,
        name: "Default",
        price: item.priceMinor,
        initialStock: item.stock,
      });
      await publishProduct(db, product.id);
    }

    let sessionId = "";
    for (const [index, turn] of fixture.turns.entries()) {
      const planner: ConversationPlanner = {
        name: "recorded-aq5",
        model: fixture.modelSnapshot,
        promptVersion: "prompt-aq5-v1",
        schemaVersion: "planner-aq5-v1",
        plan: () => structuredClone(turn.recordedPlannerOutput),
      };
      const rawBody = JSON.stringify({
        eventId: `aq5-replay-${index}`,
        providerMessageId: `aq5-replay-message-${index}`,
        fromPhoneNumber: "+2348027000999",
        messageType: "text",
        body: turn.userMessage,
      });
      const result = await ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: planner,
        applicationRelease: "release-production-aq5",
        assistantDialoguePolicyEnabled: true,
        assistantGroundedResponseEnabled: true,
        automatedCommerceWritesEnabled: false,
      });
      sessionId = result.session.id;
    }

    const production = await loadConversationReplayTrace(db, sessionId);
    let limitedCaptureCalls = 0;
    await assert.rejects(
      () => captureConversationCandidatePlans(production, {
        applicationRelease: "release-candidate-aq5",
        maximumProviderCalls: 1,
        planner: {
          name: "capture-test",
          model: "capture-model-v1",
          promptVersion: "capture-prompt-v1",
          schemaVersion: "capture-schema-v1",
          providerRequestsPerPlan: 1,
          plan: () => structuredClone(fixture.turns[0]!.recordedPlannerOutput),
          capturePlan: () => {
            limitedCaptureCalls += 1;
            throw new Error("provider must not be called");
          },
        },
      }),
      /exceeding the explicit maximum/i,
    );
    assert.equal(limitedCaptureCalls, 0);
    const bundle = candidatePlanBundle(production, "release-candidate-aq5");
    const candidate = reexecuteConversationReplayTrace(production, { candidatePlans: bundle });
    assert.equal(candidate.coverage.turnsReexecuted, 2);
    assert.equal(candidate.coverage.frozenToolFactsReused, 2);
    assert.equal(candidate.trace.turns[0]?.versions.plannerProvider, "offline-capture");
    assert.equal(candidate.trace.turns[0]?.versions.plannerModel, "gpt-candidate-offline");
    assert.equal(candidate.trace.turns[0]?.versions.plannerPrompt, "candidate-prompt-v1");
    assert.equal(candidate.trace.turns[0]?.versions.plannerSchema, "candidate-schema-v1");
    assert.deepEqual(candidate.diff.differences, [
      { turn: 1, layer: "interpretation" },
      { turn: 1, layer: "policy" },
      { turn: 1, layer: "versions" },
      { turn: 2, layer: "interpretation" },
      { turn: 2, layer: "policy" },
      { turn: 2, layer: "versions" },
    ]);
    assert.equal(candidate.trace.turns[1]?.response.composition && (candidate.trace.turns[1].response.composition as { purpose: string }).purpose, "catalogue_results");

    const changedBundle = structuredClone(bundle);
    const changedPlan = changedBundle.outputs[1]!.plan as ConversationPlan;
    changedPlan.semanticDelta = {
      ...changedPlan.semanticDelta!,
      constraints: [
        { kind: "product", operation: "keep", value: "men's shoes" },
        { kind: "maximum_price_naira", operation: "keep", value: 50_000 },
      ],
    };
    const changedCandidate = reexecuteConversationReplayTrace(production, { candidatePlans: changedBundle });
    const changedOutputDiff = diffConversationReplayTraces(candidate.trace, changedCandidate.trace);
    assert.deepEqual(changedOutputDiff.firstDifference, { turn: 2, layer: "interpretation" });
    assert.ok(changedOutputDiff.differences.some((difference) => difference.turn === 2 && difference.layer === "tool"));
    assert.ok(changedOutputDiff.differences.some((difference) => difference.turn === 2 && difference.layer === "composition"));

    assert.throws(
      () => reexecuteConversationReplayTrace(production, { applicationRelease: "other-release", candidatePlans: bundle }),
      /does not match the candidate-plan bundle/i,
    );
    assert.throws(
      () => reexecuteConversationReplayTrace(production, { candidatePlans: { ...bundle, outputs: bundle.outputs.slice(0, 1) } }),
      /missing decision ID/i,
    );
    assert.throws(
      () => reexecuteConversationReplayTrace(production, { candidatePlans: { ...bundle, outputs: [bundle.outputs[0]!, bundle.outputs[0]!] } }),
      /duplicate decision ID/i,
    );
    assert.throws(
      () => reexecuteConversationReplayTrace(production, {
        candidatePlans: {
          ...bundle,
          outputs: [...bundle.outputs, { ...bundle.outputs[0]!, decisionId: "unknown-decision" }],
        },
      }),
      /unknown decision ID/i,
    );
    assert.throws(
      () => reexecuteConversationReplayTrace(production, {
        candidatePlans: {
          ...bundle,
          outputs: [{ ...bundle.outputs[0]!, messageEventId: "wrong-message" }, bundle.outputs[1]!],
        },
      }),
      /message event does not match/i,
    );
    assert.throws(
      () => reexecuteConversationReplayTrace(production, {
        candidatePlans: { ...bundle, schemaVersion: "unsupported" as typeof CONVERSATION_CANDIDATE_PLAN_BUNDLE_VERSION },
      }),
      /requires schema version/i,
    );
    assert.throws(
      () => reexecuteConversationReplayTrace(production, {
        candidatePlans: { ...bundle, planner: { ...bundle.planner, model: "unsafe candidate model" } },
      }),
      /model must be a versioned non-secret label/i,
    );
    assert.throws(
      () => reexecuteConversationReplayTrace(production, {
        candidatePlans: {
          ...bundle,
          outputs: [{ ...bundle.outputs[0]!, plan: { ...(bundle.outputs[0]!.plan as ConversationPlan), intent: "invalid" } }, bundle.outputs[1]!],
        },
      }),
      /invalid intent/i,
    );
  } finally {
    await db.close();
  }
});

test("offline diff reports the first changed replay layer", () => {
  const productionTurn = createConversationReplayEnvelope(baseEnvelope());
  const { schemaVersion: _schemaVersion, integritySha256: _integritySha256, ...unsigned } = productionTurn;
  const composition = unsigned.response.composition as { body: string };
  const candidateTurn = createConversationReplayEnvelope({
    ...unsigned,
    versions: { ...unsigned.versions, applicationRelease: "release-candidate" },
    planner: {
      proposedOutput: { intent: "buyer_discovery", providerResponseId: "candidate-response", providerUsage: { totalTokens: 99 } },
      effectiveOutput: { intent: "buyer_discovery", providerResponseId: "candidate-response", providerUsage: { totalTokens: 99 } },
      providerResponseId: "candidate-response",
    },
    response: {
      ...unsigned.response,
      composition: { ...composition, body: "Candidate reply" },
    },
  });
  const production = { schemaVersion: CONVERSATION_REPLAY_SCHEMA_VERSION, chatSessionId: "session-1", turns: [productionTurn] };
  const candidate = { schemaVersion: CONVERSATION_REPLAY_SCHEMA_VERSION, chatSessionId: "session-1", turns: [candidateTurn] };

  const tampered = structuredClone(production);
  const originalMessage = tampered.turns[0]!.response.message;
  assert.ok(originalMessage);
  tampered.turns[0]!.response.message = {
    ...originalMessage,
    body: "Tampered reply",
  };
  assert.throws(() => replayConversationTrace(tampered), /integrity/i);

  const diff = diffConversationReplayTraces(production, candidate);
  assert.equal(diff.equal, false);
  assert.deepEqual(diff.firstDifference, { turn: 1, layer: "composition" });
  assert.deepEqual(diff.differences, [
    { turn: 1, layer: "composition" },
    { turn: 1, layer: "versions" },
  ]);
});

test("candidate replay asks the question production asked when the planner's own question was refused", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const base = assistantQualityTranscriptFixtures[0]!.turns[0]!.recordedPlannerOutput as ConversationPlan;
    // The planner's question invents stock, so the word checks refuse it and Neo asks its own fixed question.
    const plan: ConversationPlan = {
      ...structuredClone(base),
      needsClarification: true,
      clarificationQuestion: "We have plenty of shoes in stock, what size?",
      extractedEntities: {},
      requiredTools: [],
      semanticDelta: { ...structuredClone(base.semanticDelta!), constraints: [], clarification: "ask_one_targeted_question" },
    };
    const rawBody = JSON.stringify({ eventId: "refused-question-replay", providerMessageId: "refused-question-replay-message", fromPhoneNumber: "+2348027000998", messageType: "text", body: "I need something for my sister" });
    const result = await ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: { name: "recorded-refused-question", model: "gpt-recorded", promptVersion: "prompt-v1", schemaVersion: "schema-v1", plan: () => structuredClone(plan) },
      applicationRelease: "release-production-refused-question",
      assistantDialoguePolicyEnabled: true,
      assistantGroundedResponseEnabled: true,
      automatedCommerceWritesEnabled: false,
    });
    assert.equal(result.outboundMessage?.body, "What product should I look for?");

    const production = await loadConversationReplayTrace(db, result.session.id);
    const productionTurn = production.turns[0]!;
    assert.deepEqual((productionTurn.tools.trace as { clarificationCheck?: { asked: boolean; approved: boolean; rejection?: string } }).clarificationCheck && {
      asked: (productionTurn.tools.trace as { clarificationCheck: { asked: boolean } }).clarificationCheck.asked,
      approved: (productionTurn.tools.trace as { clarificationCheck: { approved: boolean } }).clarificationCheck.approved,
      rejection: (productionTurn.tools.trace as { clarificationCheck: { rejection?: string } }).clarificationCheck.rejection,
    }, { asked: true, approved: false, rejection: "commerce_fact" });
    const candidate = reexecuteConversationReplayTrace(production, { candidatePlans: candidatePlanBundle(production, "release-candidate-refused-question") });
    // The same refused question replays to the same fixed question, with the same recorded check. (The replay's
    // clarification state differs from production's for every clarification, refused or not; that predates this check.)
    assert.equal((candidate.trace.turns[0]?.response.composition as { body?: string } | undefined)?.body, "What product should I look for?");
    assert.equal(candidate.trace.turns[0]?.response.message?.body, productionTurn.response.message?.body);
    assert.deepEqual(candidate.diff.differences.filter((difference) => ["composition", "tool"].includes(difference.layer)), []);

    // An approved question replays as it was asked; a different question from a candidate planner has no verdict
    // offline, so it falls back to Neo's own question rather than being treated as approved.
    const approvedPlan: ConversationPlan = { ...structuredClone(plan), clarificationQuestion: "What size does she wear?" };
    const approvedBody = JSON.stringify({ eventId: "approved-question-replay", providerMessageId: "approved-question-replay-message", fromPhoneNumber: "+2348027000997", messageType: "text", body: "I need something for my sister" });
    const approved = await ingestWhatsAppWebhook(db, {
      rawBody: approvedBody,
      signature: createMockWhatsAppSignature(approvedBody),
      conversationPlanner: {
        name: "recorded-approved-question", model: "gpt-recorded", promptVersion: "prompt-v1", schemaVersion: "schema-v1",
        plan: () => structuredClone(approvedPlan),
        checkReply: async () => ({ grounded: true, violations: [] }),
      },
      applicationRelease: "release-production-approved-question",
      assistantDialoguePolicyEnabled: true,
      assistantGroundedResponseEnabled: true,
      automatedCommerceWritesEnabled: false,
    });
    assert.equal(approved.outboundMessage?.body, "What size does she wear?");
    const approvedProduction = await loadConversationReplayTrace(db, approved.session.id);
    const sameQuestion = reexecuteConversationReplayTrace(approvedProduction, { candidatePlans: candidatePlanBundle(approvedProduction, "release-candidate-approved") });
    assert.equal((sameQuestion.trace.turns[0]?.response.composition as { body?: string } | undefined)?.body, "What size does she wear?");
    const changedBundle = candidatePlanBundle(approvedProduction, "release-candidate-changed-question");
    (changedBundle.outputs[0]!.plan as ConversationPlan).clarificationQuestion = "We have it in red, which size?";
    const changedQuestion = reexecuteConversationReplayTrace(approvedProduction, { candidatePlans: changedBundle });
    assert.equal((changedQuestion.trace.turns[0]?.response.composition as { body?: string } | undefined)?.body, "What product should I look for?");
    assert.ok(changedQuestion.diff.differences.some((difference) => difference.layer === "composition"));

    // The check records the question as the planner spaced it, and Neo sends it with spacing collapsed; the replay
    // collapses spacing too, so an approved question with stray spaces replays as approved rather than falling back.
    const spacedPlan: ConversationPlan = { ...structuredClone(plan), clarificationQuestion: "What size  does  she wear?" };
    const spacedBody = JSON.stringify({ eventId: "spaced-question-replay", providerMessageId: "spaced-question-replay-message", fromPhoneNumber: "+2348027000995", messageType: "text", body: "I need something for my sister" });
    const spaced = await ingestWhatsAppWebhook(db, {
      rawBody: spacedBody,
      signature: createMockWhatsAppSignature(spacedBody),
      conversationPlanner: {
        name: "recorded-spaced-question", model: "gpt-recorded", promptVersion: "prompt-v1", schemaVersion: "schema-v1",
        plan: () => structuredClone(spacedPlan),
        checkReply: async () => ({ grounded: true, violations: [] }),
      },
      applicationRelease: "release-production-spaced-question",
      assistantDialoguePolicyEnabled: true,
      assistantGroundedResponseEnabled: true,
      automatedCommerceWritesEnabled: false,
    });
    const spacedProduction = await loadConversationReplayTrace(db, spaced.session.id);
    assert.equal(spaced.outboundMessage?.body, "What size does she wear?");
    assert.deepEqual((spacedProduction.turns[0]!.tools.trace as { clarificationCheck?: { question?: string; approved?: boolean } }).clarificationCheck && {
      question: (spacedProduction.turns[0]!.tools.trace as { clarificationCheck: { question?: string } }).clarificationCheck.question,
      approved: (spacedProduction.turns[0]!.tools.trace as { clarificationCheck: { approved?: boolean } }).clarificationCheck.approved,
    }, { question: "What size  does  she wear?", approved: true });
    const spacedReplay = reexecuteConversationReplayTrace(spacedProduction, { candidatePlans: candidatePlanBundle(spacedProduction, "release-candidate-spaced") });
    assert.equal((spacedReplay.trace.turns[0]?.response.composition as { body?: string } | undefined)?.body, "What size does she wear?");

    // When production asked Neo's own question, no check ran and none is recorded. The same question replays as asked;
    // a model question from a candidate planner has no verdict, so it fails closed to the default question too.
    const fixedPlan: ConversationPlan = { ...structuredClone(plan), clarificationQuestion: "What product should I look for?" };
    const fixedBody = JSON.stringify({ eventId: "fixed-question-replay", providerMessageId: "fixed-question-replay-message", fromPhoneNumber: "+2348027000996", messageType: "text", body: "I need something for my sister" });
    const fixed = await ingestWhatsAppWebhook(db, {
      rawBody: fixedBody,
      signature: createMockWhatsAppSignature(fixedBody),
      conversationPlanner: {
        name: "recorded-fixed-question", model: "gpt-recorded", promptVersion: "prompt-v1", schemaVersion: "schema-v1",
        plan: () => structuredClone(fixedPlan),
        checkReply: async () => ({ grounded: true, violations: [] }),
      },
      applicationRelease: "release-production-fixed-question",
      assistantDialoguePolicyEnabled: true,
      assistantGroundedResponseEnabled: true,
      automatedCommerceWritesEnabled: false,
    });
    assert.equal(fixed.outboundMessage?.body, "What product should I look for?");
    const fixedProduction = await loadConversationReplayTrace(db, fixed.session.id);
    assert.equal((fixedProduction.turns[0]!.tools.trace as { clarificationCheck?: unknown }).clarificationCheck, undefined);
    const sameFixed = reexecuteConversationReplayTrace(fixedProduction, { candidatePlans: candidatePlanBundle(fixedProduction, "release-candidate-fixed") });
    assert.equal((sameFixed.trace.turns[0]?.response.composition as { body?: string } | undefined)?.body, "What product should I look for?");
    const unjudgedBundle = candidatePlanBundle(fixedProduction, "release-candidate-unjudged-question");
    (unjudgedBundle.outputs[0]!.plan as ConversationPlan).clarificationQuestion = "We have it in red, which size?";
    const unjudged = reexecuteConversationReplayTrace(fixedProduction, { candidatePlans: unjudgedBundle });
    assert.equal((unjudged.trace.turns[0]?.response.composition as { body?: string } | undefined)?.body, "What would you like to buy? Choose a category or type a product.");
    // Production can record an approved check and still send other words (a confirmation request takes its place), so
    // only the check itself approves the question then, and its stray spaces must not hide the match.
    const heldBack = structuredClone(spacedProduction);
    const { schemaVersion: _schemaVersion, integritySha256: _integritySha256, ...unsignedTurn } = heldBack.turns[0]!;
    (unsignedTurn.response.composition as { body: string }).body = "Please confirm the action you want me to take.";
    heldBack.turns[0] = createConversationReplayEnvelope(unsignedTurn);
    const heldBackReplay = reexecuteConversationReplayTrace(heldBack, { candidatePlans: candidatePlanBundle(heldBack, "release-candidate-held-back") });
    assert.equal((heldBackReplay.trace.turns[0]?.response.composition as { body?: string } | undefined)?.body, "What size does she wear?");
  } finally {
    await db.close();
  }
});

test("candidate replay carries the checked answer to a question asked beside a search", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const fixture = assistantQualityTranscriptFixtures[0]!;
    const plan: ConversationPlan = { ...structuredClone(fixture.turns[0]!.recordedPlannerOutput as ConversationPlan), conversationalAct: "about_neo" };
    const rawBody = JSON.stringify({ eventId: "alongside-question-replay", providerMessageId: "alongside-question-replay-message", fromPhoneNumber: "+2348027000995", messageType: "text", body: `${fixture.turns[0]!.userMessage} Have you been integrated with Chowdeck?` });
    const result = await ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: {
        name: "recorded-alongside-question", model: "gpt-recorded", promptVersion: "prompt-v1", schemaVersion: "schema-v1",
        plan: () => structuredClone(plan),
        converse: async () => "I can’t buy from Chowdeck here yet.",
        checkReply: async () => ({ grounded: true, violations: [] }),
      },
      applicationRelease: "release-production-alongside-question",
      assistantDialoguePolicyEnabled: true,
      assistantGroundedResponseEnabled: true,
      automatedCommerceWritesEnabled: false,
    });
    const production = await loadConversationReplayTrace(db, result.session.id);
    const recorded = (production.turns[0]!.tools.trace as { conversationalReply?: { used?: boolean; alongsideTask?: boolean } }).conversationalReply;
    assert.deepEqual([recorded?.used, recorded?.alongsideTask], [true, true]);
    const candidate = reexecuteConversationReplayTrace(production, { candidatePlans: candidatePlanBundle(production, "release-candidate-alongside-question") });
    assert.deepEqual((candidate.trace.turns[0]?.tools.trace as { conversationalReply?: unknown }).conversationalReply, recorded);
    assert.deepEqual(candidate.diff.differences.filter((difference) => ["composition", "tool"].includes(difference.layer)), []);
    // A candidate plan that no longer marks the question would not answer it, and the replay shows that.
    const unmarked = candidatePlanBundle(production, "release-candidate-unmarked-question");
    (unmarked.outputs[0]!.plan as ConversationPlan).conversationalAct = "none";
    const dropped = reexecuteConversationReplayTrace(production, { candidatePlans: unmarked });
    assert.equal((dropped.trace.turns[0]?.tools.trace as { conversationalReply?: unknown }).conversationalReply, undefined);
    assert.ok(dropped.diff.differences.some((difference) => difference.layer === "tool"));
  } finally {
    await db.close();
  }
});

function candidatePlanBundle(trace: ConversationReplayTrace, applicationRelease: string): ConversationCandidatePlanBundle {
  return {
    schemaVersion: CONVERSATION_CANDIDATE_PLAN_BUNDLE_VERSION,
    applicationRelease,
    planner: {
      provider: "offline-capture",
      model: "gpt-candidate-offline",
      promptVersion: "candidate-prompt-v1",
      schemaVersion: "candidate-schema-v1",
    },
    outputs: trace.turns.map((turn) => ({
      decisionId: turn.decisionId,
      messageEventId: turn.messageEventId,
      plan: structuredClone(turn.planner.proposedOutput),
    })),
  };
}

function listen(server: Server): Promise<string> {
  return new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("Candidate provider test server did not expose a TCP address."));
      resolveListen(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
}

function spawnCommand(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveSpawn, reject) => {
    const child = spawn(command, args, { cwd: resolve("."), env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (status) => resolveSpawn({ status, stdout, stderr }));
  });
}

function baseEnvelope() {
  return {
    decisionId: "decision-1",
    chatSessionId: "session-1",
    messageEventId: "message-1",
    createdAt: "2026-07-16T12:00:00.000Z",
    versions: {
      applicationRelease: "release-production",
      runtime: "neo-conversation-runtime-v1" as const,
      context: "neo-conversation-context-v1" as const,
      stateSchema: 1,
      plannerProvider: "recorded",
      plannerModel: "model-1",
      plannerPrompt: "prompt-1",
      plannerSchema: "schema-1",
      toolRegistry: "tools-1",
    },
    context: {
      message: { body: "Find shoes", messageType: "text", hasMedia: false, referredProduct: false, catalogueCart: false },
      plannerInput: { body: "Find shoes" },
    },
    planner: {
      proposedOutput: { intent: "buyer_discovery", providerResponseId: "production-response", providerUsage: { totalTokens: 60 } },
      effectiveOutput: { intent: "buyer_discovery", providerResponseId: "production-response", providerUsage: { totalTokens: 60 } },
      providerResponseId: "production-response",
    },
    decision: {
      primaryIntent: "buyer_discovery",
      confidence: 0.9,
      trace: { intents: ["search_products"] },
      previousState: {},
      nextState: { buyer: { productQuery: "shoes" } },
      failures: [],
    },
    tools: { compiledPlan: [{ tool: "search_products" }], trace: { results: [] } },
    response: {
      state: "buyer_discovery_results",
      composition: { body: "Production reply" },
      message: { messageType: "text", body: "Production reply", hasMedia: false },
    },
    metrics: { plannerLatencyMs: 2, totalLatencyMs: 4 },
  };
}
