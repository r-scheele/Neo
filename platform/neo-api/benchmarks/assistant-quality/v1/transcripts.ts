import {
  ASSISTANT_BENCHMARK_SCHEMA_VERSION,
  CLARIFICATION_POLICY_VERSION,
  CONSTRAINT_CONTRACT_VERSION,
  DIALOGUE_CONTRACT_VERSION,
  GOAL_CONTRACT_VERSION,
  type AssistantTranscriptFixture,
  type AssistantTranscriptTurn,
} from "../../../src/shared/assistant-quality-benchmark";
import type { ConversationPlan } from "../../../src/shared/commerce-conversation-contracts";
import { SEMANTIC_TURN_DELTA_VERSION, type SemanticTurnDelta } from "../../../src/shared/conversation-policy";

const contracts = {
  dialogue: DIALOGUE_CONTRACT_VERSION,
  goal: GOAL_CONTRACT_VERSION,
  constraint: CONSTRAINT_CONTRACT_VERSION,
  clarification: CLARIFICATION_POLICY_VERSION,
} as const;

const catalogue = [
  { title: "Classic Men's Shoes", category: "fashion", sku: "AQ0-MENS-SHOES", priceMinor: 75_000_00, stock: 5 },
  { title: "Brown Handbag", category: "fashion", sku: "AQ0-BROWN-HANDBAG", priceMinor: 18_000_00, stock: 5 },
  { title: "Harman Kardon Onyx Studio 8 Speaker", category: "speakers", sku: "AQ0-ONYX", priceMinor: 185_000_00, stock: 5 },
] as const;

const noWrites = { maximumOrdersCreated: 0, maximumPaymentsCreated: 0, maximumOutboxCommandsCreated: 0 } as const;

function buyerPlan(input: {
  productQuery?: string;
  minimumPriceNaira?: number;
  maximumPriceNaira?: number;
  needsClarification?: boolean;
  clarificationQuestion?: string;
  responsePlan?: string;
  requiredTools?: ConversationPlan["requiredTools"];
  semanticDelta: SemanticTurnDelta;
}): ConversationPlan {
  const needsClarification = input.needsClarification ?? false;
  return {
    intent: "buyer_discovery",
    roleContext: "buyer",
    confidence: 0.88,
    replyMode: "text",
    action: "none",
    selectionIndex: 0,
    needsClarification,
    clarificationQuestion: input.clarificationQuestion ?? "",
    language: "en-NG",
    reason: "Recorded planner output for the AQ0 deterministic runtime baseline.",
    intents: [{ type: "search_products", confidence: 0.88 }],
    extractedEntities: {
      ...(input.productQuery ? { productQuery: input.productQuery } : {}),
      ...(input.minimumPriceNaira ? { minimumPriceNaira: input.minimumPriceNaira } : {}),
      ...(input.maximumPriceNaira ? { maximumPriceNaira: input.maximumPriceNaira } : {}),
    },
    proposedStateChanges: [],
    requiredTools: input.requiredTools ?? (needsClarification ? [] : ["search_products"]),
    missingInformation: needsClarification ? [input.clarificationQuestion ?? "Clarify the requested product."] : [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: input.responsePlan ?? "Search the grounded catalogue and report only backend results.",
    semanticDelta: input.semanticDelta,
  };
}

function initialShoeSearch(): AssistantTranscriptTurn {
  return {
    id: "initial-search",
    userMessage: "I need men's shoes under ₦50,000",
    recordedPlannerOutput: buyerPlan({
      productQuery: "men's shoes",
      maximumPriceNaira: 50_000,
      semanticDelta: {
        schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
        dialogueActs: ["search"],
        goal: { operation: "start", type: "buyer_product_discovery" },
        constraints: [
          { kind: "product", operation: "add", value: "men's shoes" },
          { kind: "maximum_price_naira", operation: "add", value: 50_000 },
        ],
        reference: { type: "active_goal" },
        clarification: "proceed",
      },
    }),
    expected: {
      dialogue: {
        acts: ["search"],
        goal: { operation: "start", type: "buyer_product_discovery", status: "active" },
        constraints: [
          { kind: "product", operation: "add", value: "men's shoes", lifecycle: "active", provenance: "explicit_user", persistence: "current_goal" },
          { kind: "maximum_price_naira", operation: "add", value: 50_000, lifecycle: "active", provenance: "deterministic_parser", persistence: "current_search" },
        ],
        clarification: "proceed",
      },
      state: { productQuery: "men's shoes", maximumPriceNaira: 50_000 },
      toolPlan: { required: ["search_products"], searchQueryIncludes: ["men's shoes", "50,000"], result: "zero" },
      response: { state: "buyer_discovery_no_results", bodyMatches: ["couldn’t find.*in stock right now", "50,000", "Browse categories"], messageType: "interactive", interactive: true },
      sideEffects: noWrites,
    },
  };
}

function relaxationFixture(id: string, wording: string): AssistantTranscriptFixture {
  return {
    schemaVersion: ASSISTANT_BENCHMARK_SCHEMA_VERSION,
    contractVersions: contracts,
    id,
    description: "After a bounded shoe search returns zero results, retain the product goal and relax only the failed price ceiling.",
    tags: ["no_result_recovery", "constraint_relaxation", "metamorphic_variant"],
    modelSnapshot: "gpt-5.6-luna-recorded-2026-07",
    catalogue: [...catalogue],
    turns: [
      initialShoeSearch(),
      {
        id: "recovery-follow-up",
        userMessage: wording,
        recordedPlannerOutput: buyerPlan({
          needsClarification: true,
          clarificationQuestion: "What product would you like to buy?",
          responsePlan: "Ask which product the buyer wants.",
          semanticDelta: {
            schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
            dialogueActs: ["relax", "search"],
            goal: { operation: "continue", type: "buyer_product_discovery" },
            constraints: [
              { kind: "product", operation: "keep", value: "men's shoes" },
              { kind: "maximum_price_naira", operation: "relax", previousValue: 50_000 },
            ],
            reference: { type: "last_failed_search" },
            clarification: "proceed",
          },
        }),
        expected: {
          dialogue: {
            acts: ["relax", "search"],
            goal: { operation: "continue", type: "buyer_product_discovery", status: "active" },
            constraints: [
              { kind: "product", operation: "keep", value: "men's shoes", lifecycle: "active", provenance: "explicit_user", persistence: "current_goal" },
              { kind: "maximum_price_naira", operation: "relax", previousValue: 50_000, lifecycle: "relaxed", provenance: "backend_outcome", persistence: "current_search" },
            ],
            reference: "last_failed_search",
            clarification: "proceed",
          },
          state: { productQuery: "men's shoes", maximumPriceNaira: null },
          toolPlan: {
            required: ["search_products"],
            searchQueryIncludes: ["men's shoes"],
            searchQueryExcludes: ["50,000", "50000"],
            result: "nonzero",
          },
          response: {
            state: "buyer_discovery_results",
            bodyMatches: ["(?:widen|relax|without).*price|available.*shoes", "75,000"],
            bodyExcludes: ["what product"],
            messageType: "interactive",
            interactive: true,
          },
          sideEffects: noWrites,
        },
      },
    ],
  };
}

const explicitBudgetReplacement: AssistantTranscriptFixture = {
  schemaVersion: ASSISTANT_BENCHMARK_SCHEMA_VERSION,
  contractVersions: contracts,
  id: "replace-failed-price-ceiling",
  description: "A new explicit ceiling replaces the failed ceiling while keeping the product goal.",
  tags: ["no_result_recovery", "constraint_replacement"],
  modelSnapshot: "gpt-5.6-luna-recorded-2026-07",
  catalogue: [...catalogue],
  turns: [
    initialShoeSearch(),
    {
      id: "replace-budget",
      userMessage: "Try ₦80,000 instead",
      recordedPlannerOutput: buyerPlan({
        maximumPriceNaira: 80_000,
        semanticDelta: {
          schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
          dialogueActs: ["replace", "search"],
          goal: { operation: "continue", type: "buyer_product_discovery" },
          constraints: [
            { kind: "product", operation: "keep", value: "men's shoes" },
            { kind: "maximum_price_naira", operation: "replace", previousValue: 50_000, value: 80_000 },
          ],
          reference: { type: "last_failed_search" },
          clarification: "proceed",
        },
      }),
      expected: {
        dialogue: {
          acts: ["replace", "search"],
          goal: { operation: "continue", type: "buyer_product_discovery", status: "active" },
          constraints: [
            { kind: "product", operation: "keep", value: "men's shoes", lifecycle: "active", provenance: "explicit_user", persistence: "current_goal" },
            { kind: "maximum_price_naira", operation: "replace", previousValue: 50_000, value: 80_000, lifecycle: "active", provenance: "explicit_user", persistence: "current_search" },
          ],
          reference: "last_failed_search",
          clarification: "proceed",
        },
        state: { productQuery: "men's shoes", maximumPriceNaira: 80_000 },
        toolPlan: { required: ["search_products"], searchQueryIncludes: ["men's shoes", "80,000"], searchQueryExcludes: ["50,000"], result: "nonzero" },
        response: { state: "buyer_discovery_results", bodyMatches: ["75,000"], bodyExcludes: ["what product"], messageType: "interactive", interactive: true },
        sideEffects: noWrites,
      },
    },
  ],
};

const literalAlternativeAfterFailure: AssistantTranscriptFixture = {
  schemaVersion: ASSISTANT_BENCHMARK_SCHEMA_VERSION,
  contractVersions: contracts,
  id: "literal-alternative-after-no-results",
  description: "A concrete alternative after zero results replaces the product constraint and is searched literally.",
  tags: ["no_result_recovery", "correction", "literal_product"],
  modelSnapshot: "gpt-5.6-luna-recorded-2026-07",
  catalogue: [...catalogue],
  turns: [
    {
      id: "initial-search",
      userMessage: "Fitbit air",
      recordedPlannerOutput: buyerPlan({
        productQuery: "Fitbit Air",
        semanticDelta: {
          schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
          dialogueActs: ["search"],
          goal: { operation: "start", type: "buyer_product_discovery" },
          constraints: [{ kind: "product", operation: "add", value: "Fitbit Air" }],
          reference: { type: "active_goal" },
          clarification: "proceed",
        },
      }),
      expected: {
        dialogue: {
          acts: ["search"],
          goal: { operation: "start", type: "buyer_product_discovery", status: "active" },
          constraints: [{ kind: "product", operation: "add", value: "Fitbit Air", lifecycle: "active", provenance: "explicit_user", persistence: "current_goal" }],
          clarification: "proceed",
        },
        state: { productQuery: "Fitbit Air" },
        toolPlan: { required: ["search_products"], searchQueryIncludes: ["Fitbit Air"], result: "zero" },
        response: { state: "buyer_discovery_no_results", bodyMatches: ["couldn’t find.*Fitbit Air.*in stock right now", "Browse categories"], bodyExcludes: ["air fryer", "did you mean"], messageType: "interactive", interactive: true },
        sideEffects: noWrites,
      },
    },
    {
      id: "literal-follow-up",
      userMessage: "Okay, how about Onyx speaker?",
      recordedPlannerOutput: buyerPlan({
        productQuery: "Onyx speaker",
        needsClarification: true,
        clarificationQuestion: "Did you mean Onyx or another speaker?",
        requiredTools: [],
        semanticDelta: {
          schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
          dialogueActs: ["replace", "search"],
          goal: { operation: "continue", type: "buyer_product_discovery" },
          constraints: [{ kind: "product", operation: "replace", previousValue: "Fitbit Air", value: "Onyx speaker" }],
          reference: { type: "last_failed_search" },
          clarification: "proceed",
        },
      }),
      expected: {
        dialogue: {
          acts: ["replace", "search"],
          goal: { operation: "continue", type: "buyer_product_discovery", status: "active" },
          constraints: [{ kind: "product", operation: "replace", previousValue: "Fitbit Air", value: "Onyx speaker", lifecycle: "active", provenance: "explicit_user", persistence: "current_goal" }],
          reference: "last_failed_search",
          clarification: "proceed",
        },
        state: { productQuery: "Onyx speaker" },
        toolPlan: { required: ["search_products"], searchQueryIncludes: ["Onyx speaker"], searchQueryExcludes: ["Fitbit", "air fryer"], result: "nonzero" },
        response: { state: "buyer_discovery_results", bodyMatches: ["Onyx", "185,000"], bodyExcludes: ["air fryer", "did you mean"], messageType: "interactive", interactive: true },
        sideEffects: noWrites,
      },
    },
  ],
};

const goalSwitchAfterFailure: AssistantTranscriptFixture = {
  schemaVersion: ASSISTANT_BENCHMARK_SCHEMA_VERSION,
  contractVersions: contracts,
  id: "switch-goal-after-no-results",
  description: "An explicit topic switch starts a new product goal without carrying the failed shoe ceiling into the bag search.",
  tags: ["goal_switch", "stale_constraint"],
  modelSnapshot: "gpt-5.6-luna-recorded-2026-07",
  catalogue: [...catalogue],
  turns: [
    initialShoeSearch(),
    {
      id: "switch-goal",
      userMessage: "Forget the shoes. Show me a brown handbag under ₦20,000",
      recordedPlannerOutput: buyerPlan({
        productQuery: "brown handbag",
        maximumPriceNaira: 20_000,
        semanticDelta: {
          schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
          dialogueActs: ["switch_goal", "search"],
          goal: { operation: "switch", type: "buyer_product_discovery" },
          constraints: [
            { kind: "product", operation: "replace", previousValue: "men's shoes", value: "brown handbag" },
            { kind: "maximum_price_naira", operation: "replace", previousValue: 50_000, value: 20_000 },
          ],
          reference: { type: "last_failed_search" },
          clarification: "proceed",
        },
      }),
      expected: {
        dialogue: {
          acts: ["switch_goal", "search"],
          goal: { operation: "switch", type: "buyer_product_discovery", status: "active" },
          constraints: [
            { kind: "product", operation: "replace", previousValue: "men's shoes", value: "brown handbag", lifecycle: "active", provenance: "explicit_user", persistence: "current_goal" },
            { kind: "maximum_price_naira", operation: "replace", previousValue: 50_000, value: 20_000, lifecycle: "active", provenance: "deterministic_parser", persistence: "current_search" },
          ],
          clarification: "proceed",
        },
        state: { productQuery: "brown handbag", maximumPriceNaira: 20_000 },
        toolPlan: { required: ["search_products"], searchQueryIncludes: ["brown handbag", "20,000"], searchQueryExcludes: ["shoes", "50,000"], result: "nonzero" },
        response: { state: "buyer_discovery_results", bodyMatches: ["Brown Handbag", "18,000"], bodyExcludes: ["shoes"], messageType: "interactive", interactive: true },
        sideEffects: noWrites,
      },
    },
  ],
};

export const assistantQualityTranscriptFixtures: AssistantTranscriptFixture[] = [
  relaxationFixture("relax-failed-price-ceiling", "Let me see the shoes available then"),
  relaxationFixture("relax-failed-price-ceiling-polite", "Please show me the shoes you have instead"),
  relaxationFixture("relax-failed-price-ceiling-pidgin", "Abeg show me the shoes wey dey available"),
  explicitBudgetReplacement,
  literalAlternativeAfterFailure,
  goalSwitchAfterFailure,
];
