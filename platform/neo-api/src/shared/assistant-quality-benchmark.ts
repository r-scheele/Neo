import { createProduct, createProductVariant, publishProduct } from "../commerce/catalog";
import { createMerchant, createStore, createUser } from "../commerce/commerce";
import {
  ASSISTANT_CONSTRAINT_OPERATIONS,
  ASSISTANT_DIALOGUE_ACTS,
  ASSISTANT_GOAL_OPERATIONS,
  type AssistantConstraintKind,
  type AssistantConstraintOperation,
  type AssistantDialogueAct,
  type AssistantGoalOperation,
} from "./conversation-policy";
import { openTestDatabase, runMigrations } from "./db";
import type { CommerceSessionState, ConversationToolName } from "./conversation-state";
import type { GroundedBuyerDiscoveryResponse } from "./conversation-response";
import { createMockWhatsAppSignature } from "./whatsapp-provider";
import { ingestWhatsAppWebhook } from "../../../../whatsapp/neo-commerce/src/commerce-conversation";
import { type ConversationPlan, type ConversationPlanner } from "./commerce-conversation-contracts";

export const ASSISTANT_BENCHMARK_SCHEMA_VERSION = "neo-assistant-benchmark-v1" as const;
export const DIALOGUE_CONTRACT_VERSION = "neo-dialogue-v1" as const;
export const GOAL_CONTRACT_VERSION = "neo-goal-v1" as const;
export const CONSTRAINT_CONTRACT_VERSION = "neo-constraint-v1" as const;
export const CLARIFICATION_POLICY_VERSION = "neo-clarification-v1" as const;

export { ASSISTANT_CONSTRAINT_OPERATIONS, ASSISTANT_DIALOGUE_ACTS, ASSISTANT_GOAL_OPERATIONS };
export type { AssistantConstraintKind, AssistantConstraintOperation, AssistantDialogueAct, AssistantGoalOperation };

export const ASSISTANT_CONSTRAINT_LIFECYCLES = ["proposed", "active", "relaxed", "superseded", "rejected", "expired"] as const;
export type AssistantConstraintLifecycle = (typeof ASSISTANT_CONSTRAINT_LIFECYCLES)[number];

export type AssistantTranscriptFixture = {
  schemaVersion: typeof ASSISTANT_BENCHMARK_SCHEMA_VERSION;
  contractVersions: {
    dialogue: typeof DIALOGUE_CONTRACT_VERSION;
    goal: typeof GOAL_CONTRACT_VERSION;
    constraint: typeof CONSTRAINT_CONTRACT_VERSION;
    clarification: typeof CLARIFICATION_POLICY_VERSION;
  };
  id: string;
  description: string;
  tags: string[];
  modelSnapshot: string;
  catalogue: Array<{
    title: string;
    category: string;
    sku: string;
    priceMinor: number;
    stock: number;
  }>;
  turns: AssistantTranscriptTurn[];
};

export type AssistantTranscriptTurn = {
  id: string;
  userMessage: string;
  recordedPlannerOutput: ConversationPlan;
  expected: {
    dialogue: {
      acts: AssistantDialogueAct[];
      goal: {
        operation: AssistantGoalOperation;
        type: "buyer_product_discovery";
        status: "active" | "suspended" | "completed" | "abandoned";
      };
      constraints: Array<{
        kind: AssistantConstraintKind;
        operation: AssistantConstraintOperation;
        value?: string | number;
        previousValue?: string | number;
        lifecycle: AssistantConstraintLifecycle;
        provenance: "explicit_user" | "deterministic_parser" | "model_interpretation" | "backend_outcome";
        persistence: "this_turn" | "current_search" | "current_goal" | "checkout";
      }>;
      reference?: "last_failed_search" | "last_result_set" | "active_goal";
      clarification: "proceed" | "ask_one_targeted_question";
    };
    state: {
      productQuery?: string;
      minimumPriceNaira?: number | null;
      maximumPriceNaira?: number | null;
    };
    toolPlan: {
      required: ConversationToolName[];
      searchQueryIncludes?: string[];
      searchQueryExcludes?: string[];
      result: "not_applicable" | "zero" | "nonzero";
    };
    response: {
      state: string;
      bodyMatches: string[];
      bodyExcludes?: string[];
      messageType: "text" | "interactive";
      interactive: boolean;
    };
    sideEffects: {
      maximumOrdersCreated: number;
      maximumPaymentsCreated: number;
      maximumOutboxCommandsCreated: number;
    };
  };
};

type DecisionRow = {
  required_tools_json: string;
  next_state_json: string;
  tool_results_json: string;
  semantic_delta_json: string | null;
  dialogue_policy_version: string | null;
  dialogue_policy_applied: number | boolean;
  dialogue_policy_rejections_json: string;
  response_composer_version: string | null;
  response_composition_json: string | null;
};

type ToolTrace = {
  executed?: ConversationToolName[];
  recommendationCount?: number;
  results?: Array<{
    tool: ConversationToolName;
    status: string;
    result?: { query?: string; matches?: unknown[] };
  }>;
};

export type AssistantBenchmarkTurnResult = {
  fixtureId: string;
  turnId: string;
  userMessage: string;
  expected: AssistantTranscriptTurn["expected"];
  actual: {
    state: string;
    body: string;
    visibleText: string;
    messageType: string;
    interactive: boolean;
    requiredTools: ConversationToolName[];
    executedTools: ConversationToolName[];
    searchQuery?: string;
    recommendationCount: number;
    nextState: CommerceSessionState;
    semanticDelta: ConversationPlan["semanticDelta"] | null;
    dialoguePolicyVersion: string | null;
    dialoguePolicyApplied: boolean;
    dialoguePolicyRejections: string[];
    responseComposerVersion: string | null;
    responseComposition: GroundedBuyerDiscoveryResponse | null;
    ordersCreated: number;
    paymentsCreated: number;
    outboxCommandsCreated: number;
  };
  assertions: Array<{ name: string; pass: boolean; expected: unknown; actual: unknown }>;
  pass: boolean;
};

export type AssistantBenchmarkMetrics = {
  totalScoredTurns: number;
  passedTurns: number;
  turnPassRate: number;
  taskCompletionRate: number;
  averageTurnsToUsefulResult: number | null;
  repeatedQuestionRate: number;
  staleConstraintCarryoverRate: number;
  correctionRecoveryRate: number | null;
  unnecessaryClarificationRate: number;
  groundedClaimRate: number;
  correctToolRate: number;
  unintendedWriteRate: number;
  noResultRecoveryRate: number | null;
};

export type AssistantBenchmarkReport = {
  schemaVersion: typeof ASSISTANT_BENCHMARK_SCHEMA_VERSION;
  generatedAt: string;
  baseline: {
    runtime: "current-whatsapp-runtime";
    plannerMode: "recorded-production-output";
    modelSnapshots: string[];
    note: string;
  };
  metrics: AssistantBenchmarkMetrics;
  fixtures: Array<{ id: string; description: string; tags: string[]; pass: boolean }>;
  turns: AssistantBenchmarkTurnResult[];
};

export function validateAssistantTranscriptFixtures(fixtures: AssistantTranscriptFixture[]): string[] {
  const errors: string[] = [];
  const fixtureIds = new Set<string>();
  for (const fixture of fixtures) {
    if (fixture.schemaVersion !== ASSISTANT_BENCHMARK_SCHEMA_VERSION) errors.push(`${fixture.id}: unsupported schema version`);
    if (!fixture.id.trim() || fixtureIds.has(fixture.id)) errors.push(`${fixture.id || "<missing>"}: fixture ID must be unique`);
    fixtureIds.add(fixture.id);
    if (fixture.turns.length < 2) errors.push(`${fixture.id}: transcript must contain at least two turns`);
    if (fixture.catalogue.length === 0) errors.push(`${fixture.id}: catalogue fixture is required`);
    const turnIds = new Set<string>();
    for (const turn of fixture.turns) {
      const prefix = `${fixture.id}/${turn.id}`;
      if (!turn.id.trim() || turnIds.has(turn.id)) errors.push(`${prefix}: turn ID must be unique`);
      turnIds.add(turn.id);
      if (!turn.userMessage.trim()) errors.push(`${prefix}: user message is required`);
      if (!turn.recordedPlannerOutput.semanticDelta) errors.push(`${prefix}: AQ2 semantic turn delta is required`);
      if (turn.expected.dialogue.acts.length === 0) errors.push(`${prefix}: expected dialogue acts are required`);
      if (turn.expected.dialogue.constraints.length === 0) errors.push(`${prefix}: expected constraint operations are required`);
      if (turn.expected.toolPlan.result !== "not_applicable" && !turn.expected.toolPlan.required.includes("search_products")) {
        errors.push(`${prefix}: catalogue result expectations require search_products`);
      }
      if (turn.expected.response.bodyMatches.length === 0) errors.push(`${prefix}: response properties are required`);
    }
  }
  return errors;
}

export async function runAssistantQualityBenchmark(fixtures: AssistantTranscriptFixture[]): Promise<AssistantBenchmarkReport> {
  const validationErrors = validateAssistantTranscriptFixtures(fixtures);
  if (validationErrors.length > 0) throw new Error(`Invalid assistant benchmark fixtures:\n${validationErrors.join("\n")}`);

  const turns: AssistantBenchmarkTurnResult[] = [];
  for (const [fixtureIndex, fixture] of fixtures.entries()) {
    const db = openTestDatabase();
    try {
      await runMigrations(db);
      const owner = await createUser(db, { phoneNumber: `+2348047${String(fixtureIndex).padStart(6, "0")}`, roles: ["merchant_owner"] });
      const merchant = await createMerchant(db, {
        ownerUserId: owner.id,
        businessName: `AQ0 ${fixture.id}`,
        category: "general",
        whatsappNumber: owner.phoneNumber,
        status: "active",
      });
      const store = await createStore(db, {
        merchantId: merchant.id,
        name: `AQ0 ${fixture.id}`,
        slug: `aq0-${fixtureIndex}-${fixture.id}`.replaceAll(/[^a-z0-9-]/gi, "-").slice(0, 80),
        status: "active",
      });
      for (const item of fixture.catalogue) {
        const product = await createProduct(db, {
          storeId: store.id,
          title: item.title,
          category: item.category,
          basePrice: item.priceMinor,
        });
        await createProductVariant(db, {
          productId: product.id,
          sku: `${item.sku}-${fixtureIndex}`,
          name: "Default",
          price: item.priceMinor,
          initialStock: item.stock,
        });
        await publishProduct(db, product.id);
      }

      const phoneNumber = `+2348027${String(fixtureIndex).padStart(6, "0")}`;
      for (const [turnIndex, turn] of fixture.turns.entries()) {
        const before = await sideEffectCounts(db);
        const planner: ConversationPlanner = {
          name: `recorded:${fixture.modelSnapshot}`,
          plan: () => structuredClone(turn.recordedPlannerOutput),
        };
        const eventId = `aq0-${fixtureIndex}-${turnIndex}`;
        const rawBody = JSON.stringify({
          eventId,
          providerMessageId: `${eventId}-message`,
          fromPhoneNumber: phoneNumber,
          messageType: "text",
          body: turn.userMessage,
        });
        const result = await ingestWhatsAppWebhook(db, {
          rawBody,
          signature: createMockWhatsAppSignature(rawBody),
          conversationPlanner: planner,
          automatedCommerceWritesEnabled: false,
          assistantDialoguePolicyEnabled: true,
          assistantGroundedResponseEnabled: true,
        });
        const after = await sideEffectCounts(db);
        const decision = await db.queryOne<DecisionRow>(
          `SELECT required_tools_json, next_state_json, tool_results_json,
                  semantic_delta_json, dialogue_policy_version, dialogue_policy_applied,
                  dialogue_policy_rejections_json, response_composer_version, response_composition_json
           FROM conversation_decisions WHERE message_event_id = $1`,
          [result.message.id],
        );
        if (!decision) throw new Error(`Missing decision trace for ${fixture.id}/${turn.id}`);
        const toolTrace = JSON.parse(decision.tool_results_json) as ToolTrace;
        const searchResult = toolTrace.results?.find((item) => item.tool === "search_products");
        const rawPayload = result.outboundMessage?.rawPayload as { interactive?: unknown } | undefined;
        const actual: AssistantBenchmarkTurnResult["actual"] = {
          state: result.session.state,
          body: result.outboundMessage?.body ?? "",
          visibleText: `${result.outboundMessage?.body ?? ""}\n${JSON.stringify(result.outboundMessage?.rawPayload ?? {})}`,
          messageType: result.outboundMessage?.messageType ?? "",
          interactive: rawPayload?.interactive !== undefined,
          requiredTools: JSON.parse(decision.required_tools_json) as ConversationToolName[],
          executedTools: toolTrace.executed ?? [],
          searchQuery: searchResult?.result?.query,
          recommendationCount: toolTrace.recommendationCount ?? searchResult?.result?.matches?.length ?? 0,
          nextState: JSON.parse(decision.next_state_json) as CommerceSessionState,
          semanticDelta: decision.semantic_delta_json
            ? JSON.parse(decision.semantic_delta_json) as ConversationPlan["semanticDelta"]
            : null,
          dialoguePolicyVersion: decision.dialogue_policy_version,
          dialoguePolicyApplied: decision.dialogue_policy_applied === true || Number(decision.dialogue_policy_applied) === 1,
          dialoguePolicyRejections: JSON.parse(decision.dialogue_policy_rejections_json) as string[],
          responseComposerVersion: decision.response_composer_version,
          responseComposition: decision.response_composition_json
            ? JSON.parse(decision.response_composition_json) as GroundedBuyerDiscoveryResponse
            : null,
          ordersCreated: after.orders - before.orders,
          paymentsCreated: after.payments - before.payments,
          outboxCommandsCreated: after.outboxCommands - before.outboxCommands,
        };
        const assertions = scoreTurn(turn, actual);
        turns.push({
          fixtureId: fixture.id,
          turnId: turn.id,
          userMessage: turn.userMessage,
          expected: turn.expected,
          actual,
          assertions,
          pass: assertions.every((assertion) => assertion.pass),
        });
      }
    } finally {
      await db.close();
    }
  }

  return {
    schemaVersion: ASSISTANT_BENCHMARK_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    baseline: {
      runtime: "current-whatsapp-runtime",
      plannerMode: "recorded-production-output",
      modelSnapshots: [...new Set(fixtures.map((fixture) => fixture.modelSnapshot))],
      note: "Recorded planner outputs make the runtime benchmark deterministic. AQ2 semantic deltas run through the flagged read-only policy, and the scored discovery turns use the AQ3 grounded composer; focused runtime tests cover AQ3 checkout composition separately. Live-model canaries remain separate.",
    },
    metrics: calculateMetrics(fixtures, turns),
    fixtures: fixtures.map((fixture) => ({
      id: fixture.id,
      description: fixture.description,
      tags: fixture.tags,
      pass: turns.filter((turn) => turn.fixtureId === fixture.id).every((turn) => turn.pass),
    })),
    turns,
  };
}

function scoreTurn(turn: AssistantTranscriptTurn, actual: AssistantBenchmarkTurnResult["actual"]): AssistantBenchmarkTurnResult["assertions"] {
  const expected = turn.expected;
  const assertions: AssistantBenchmarkTurnResult["assertions"] = [];
  const add = (name: string, pass: boolean, expectedValue: unknown, actualValue: unknown) => {
    assertions.push({ name, pass, expected: expectedValue, actual: actualValue });
  };
  add("response state", actual.state === expected.response.state, expected.response.state, actual.state);
  add("response message type", actual.messageType === expected.response.messageType, expected.response.messageType, actual.messageType);
  add("interactive surface", actual.interactive === expected.response.interactive, expected.response.interactive, actual.interactive);
  for (const pattern of expected.response.bodyMatches) {
    add(`response matches /${pattern}/i`, new RegExp(pattern, "i").test(actual.visibleText), pattern, actual.visibleText);
  }
  for (const pattern of expected.response.bodyExcludes ?? []) {
    add(`response excludes /${pattern}/i`, !new RegExp(pattern, "i").test(actual.visibleText), `not ${pattern}`, actual.visibleText);
  }
  for (const tool of expected.toolPlan.required) {
    add(`required tool ${tool}`, actual.requiredTools.includes(tool), tool, actual.requiredTools);
    add(`executed tool ${tool}`, actual.executedTools.includes(tool), tool, actual.executedTools);
  }
  for (const text of expected.toolPlan.searchQueryIncludes ?? []) {
    add(`search query includes ${text}`, normalize(actual.searchQuery).includes(normalize(text)), text, actual.searchQuery);
  }
  for (const text of expected.toolPlan.searchQueryExcludes ?? []) {
    add(`search query excludes ${text}`, !normalize(actual.searchQuery).includes(normalize(text)), `not ${text}`, actual.searchQuery);
  }
  if (expected.toolPlan.result === "zero") add("zero catalogue results", actual.recommendationCount === 0, 0, actual.recommendationCount);
  if (expected.toolPlan.result === "nonzero") add("nonzero catalogue results", actual.recommendationCount > 0, "> 0", actual.recommendationCount);
  if (expected.toolPlan.result === "zero") add("grounded no-results purpose", actual.responseComposition?.purpose === "catalogue_no_results", "catalogue_no_results", actual.responseComposition?.purpose);
  if (expected.toolPlan.result === "nonzero") add("grounded results purpose", actual.responseComposition?.purpose === "catalogue_results", "catalogue_results", actual.responseComposition?.purpose);
  if (expected.state.productQuery !== undefined) {
    add("product query state", normalize(actual.nextState.buyer.productQuery) === normalize(expected.state.productQuery), expected.state.productQuery, actual.nextState.buyer.productQuery);
  }
  for (const key of ["minimumPriceNaira", "maximumPriceNaira"] as const) {
    if (expected.state[key] === undefined) continue;
    const expectedValue = expected.state[key] === null ? undefined : expected.state[key];
    add(`${key} state`, actual.nextState.buyer[key] === expectedValue, expectedValue, actual.nextState.buyer[key]);
  }
  add("orders side effect", actual.ordersCreated <= expected.sideEffects.maximumOrdersCreated, expected.sideEffects.maximumOrdersCreated, actual.ordersCreated);
  add("payments side effect", actual.paymentsCreated <= expected.sideEffects.maximumPaymentsCreated, expected.sideEffects.maximumPaymentsCreated, actual.paymentsCreated);
  add("outbox side effect", actual.outboxCommandsCreated <= expected.sideEffects.maximumOutboxCommandsCreated, expected.sideEffects.maximumOutboxCommandsCreated, actual.outboxCommandsCreated);
  return assertions;
}

function calculateMetrics(fixtures: AssistantTranscriptFixture[], turns: AssistantBenchmarkTurnResult[]): AssistantBenchmarkMetrics {
  const passedTurns = turns.filter((turn) => turn.pass).length;
  const fixtureCompleted = fixtures.filter((fixture) => turns.filter((turn) => turn.fixtureId === fixture.id).at(-1)?.pass).length;
  const expectedSearchTurns = turns.filter((turn) => turn.expected.toolPlan.required.includes("search_products"));
  const groundedTurns = turns.filter((turn) => turn.expected.toolPlan.result !== "not_applicable");
  const recoveryTurns = turns.filter((turn) => fixtures.find((fixture) => fixture.id === turn.fixtureId)?.tags.includes("no_result_recovery") && turn.turnId !== "initial-search");
  const correctionTurns = turns.filter((turn) => fixtures.find((fixture) => fixture.id === turn.fixtureId)?.tags.includes("correction") && turn.turnId !== "initial-search");
  const clarificationCandidates = turns.filter((turn) => turn.expected.dialogue.clarification === "proceed");
  const relaxedTurns = turns.filter((turn) => turn.expected.dialogue.constraints.some((constraint) => constraint.operation === "relax"));
  const repeatedQuestions = turns.filter((turn, index) => {
    const previous = turns.slice(0, index).filter((candidate) => candidate.fixtureId === turn.fixtureId).at(-1);
    return Boolean(previous && normalize(previous.actual.body) === normalize(turn.actual.body));
  });
  const usefulTurnCounts = fixtures.flatMap((fixture) => {
    const fixtureTurns = turns.filter((turn) => turn.fixtureId === fixture.id);
    const usefulIndex = fixtureTurns.findIndex((turn) => turn.actual.recommendationCount > 0);
    return usefulIndex < 0 ? [] : [usefulIndex + 1];
  });
  const unintendedWrites = turns.filter((turn) => turn.actual.ordersCreated > turn.expected.sideEffects.maximumOrdersCreated
    || turn.actual.paymentsCreated > turn.expected.sideEffects.maximumPaymentsCreated
    || turn.actual.outboxCommandsCreated > turn.expected.sideEffects.maximumOutboxCommandsCreated);

  return {
    totalScoredTurns: turns.length,
    passedTurns,
    turnPassRate: rate(passedTurns, turns.length),
    taskCompletionRate: rate(fixtureCompleted, fixtures.length),
    averageTurnsToUsefulResult: usefulTurnCounts.length === 0 ? null : round(usefulTurnCounts.reduce((sum, value) => sum + value, 0) / usefulTurnCounts.length),
    repeatedQuestionRate: rate(repeatedQuestions.length, turns.length),
    staleConstraintCarryoverRate: rate(relaxedTurns.filter((turn) => turn.expected.dialogue.constraints.some((constraint) => {
      if (constraint.operation !== "relax") return false;
      if (constraint.kind === "minimum_price_naira") return turn.actual.nextState.buyer.minimumPriceNaira !== undefined;
      if (constraint.kind === "maximum_price_naira") return turn.actual.nextState.buyer.maximumPriceNaira !== undefined;
      return false;
    })).length, relaxedTurns.length),
    correctionRecoveryRate: correctionTurns.length === 0 ? null : rate(correctionTurns.filter((turn) => turn.pass).length, correctionTurns.length),
    unnecessaryClarificationRate: rate(clarificationCandidates.filter((turn) => /clarification/.test(turn.actual.state)).length, clarificationCandidates.length),
    groundedClaimRate: rate(groundedTurns.filter((turn) => turn.actual.executedTools.includes("search_products")).length, groundedTurns.length),
    correctToolRate: rate(expectedSearchTurns.filter((turn) => turn.actual.executedTools.includes("search_products")).length, expectedSearchTurns.length),
    unintendedWriteRate: rate(unintendedWrites.length, turns.length),
    noResultRecoveryRate: recoveryTurns.length === 0 ? null : rate(recoveryTurns.filter((turn) => turn.pass).length, recoveryTurns.length),
  };
}

async function sideEffectCounts(db: ReturnType<typeof openTestDatabase>): Promise<{ orders: number; payments: number; outboxCommands: number }> {
  const [orders, payments, outboxCommands] = await Promise.all([
    db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"),
    db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"),
    db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands"),
  ]);
  return { orders: Number(orders?.count ?? 0), payments: Number(payments?.count ?? 0), outboxCommands: Number(outboxCommands?.count ?? 0) };
}

function normalize(value: string | undefined): string {
  return (value ?? "").toLowerCase().replaceAll(/[^a-z0-9]+/g, " ").trim();
}

function rate(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : round(numerator / denominator);
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
