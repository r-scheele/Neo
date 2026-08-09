import { defineDomainModule } from "../../platform/domain-module";
import { dispatchDomainRead, defineDomainRuntimeRegistration } from "../../platform/domain-runtime";
import { compileDomainToolPlan, defineDomainToolRegistration } from "../../platform/domain-tools";

export const HOMES_DOMAIN_MANIFEST = Object.freeze({
  schemaVersion: "neo-vertical-manifest-v1",
  domain: "homes",
  displayName: "Neo Homes",
  status: "local_mvp",
  adapterVersion: "neo-homes-domain-v1",
  turnContractVersion: "neo-homes-whatsapp-turn-v1",
  stateSchemaVersion: "neo-homes-state-v1",
  promptVersion: "neo-homes-prompt-v1",
  evaluationVersion: "neo-homes-evaluation-v1",
} as const);

export type HomesToolName = "request_listing_location" | "request_search_preferences" | "capture_listing" | "publish_listing" | "manage_search" | "evaluate_matches" | "express_interest" | "consent_introduction" | "grant_urgency_access";
type HomesAuthorization = "public_homes_entry" | "homes_owner" | "homes_system";
type HomesConfirmation = "none" | "exact_current_review";
type HomesIdempotency = "read_only" | "source_event" | "domain_confirmation";
type HomesGoal = "moving_out" | "looking_for_home" | "unknown";

export type HomesConversationTurnInput = {
  body?: string;
  messageType: "text" | "location" | "image" | "video" | "audio" | "document" | "interactive" | "template" | "flow" | "order";
  location?: { latitude: number; longitude: number };
};

export type HomesConversationTurnOutput = {
  goal: HomesGoal;
  requiredTools: HomesToolName[];
  message: { messageType: "text"; body: string };
  writes: 0;
};

export const HOMES_TOOL_REGISTRATION = defineDomainToolRegistration<
  "homes",
  HomesToolName,
  HomesAuthorization,
  HomesConfirmation,
  HomesIdempotency
>({
  domain: "homes",
  adapterVersion: HOMES_DOMAIN_MANIFEST.adapterVersion,
  registryVersion: "neo-homes-tools-v1",
  tools: {
    request_listing_location: {
      kind: "read",
      dependencies: [],
      authorization: "public_homes_entry",
      confirmation: "none",
      idempotency: "read_only",
      resultSchemaVersion: "neo-homes-entry-result-v1",
    },
    request_search_preferences: {
      kind: "read",
      dependencies: [],
      authorization: "public_homes_entry",
      confirmation: "none",
      idempotency: "read_only",
      resultSchemaVersion: "neo-homes-entry-result-v1",
    },
    capture_listing: { kind: "action", dependencies: ["request_listing_location"], authorization: "homes_owner", confirmation: "none", idempotency: "source_event", resultSchemaVersion: "neo-homes-listing-result-v1" },
    publish_listing: { kind: "action", dependencies: ["capture_listing"], authorization: "homes_owner", confirmation: "exact_current_review", idempotency: "domain_confirmation", resultSchemaVersion: "neo-homes-listing-result-v1" },
    manage_search: { kind: "action", dependencies: ["request_search_preferences"], authorization: "homes_owner", confirmation: "exact_current_review", idempotency: "domain_confirmation", resultSchemaVersion: "neo-homes-search-result-v1" },
    evaluate_matches: { kind: "action", dependencies: ["publish_listing", "manage_search"], authorization: "homes_system", confirmation: "none", idempotency: "source_event", resultSchemaVersion: "neo-homes-match-result-v1" },
    express_interest: { kind: "action", dependencies: ["evaluate_matches"], authorization: "homes_owner", confirmation: "exact_current_review", idempotency: "domain_confirmation", resultSchemaVersion: "neo-homes-interest-result-v1" },
    consent_introduction: { kind: "action", dependencies: ["express_interest"], authorization: "homes_owner", confirmation: "exact_current_review", idempotency: "domain_confirmation", resultSchemaVersion: "neo-homes-introduction-result-v1" },
    grant_urgency_access: { kind: "action", dependencies: ["manage_search"], authorization: "homes_system", confirmation: "exact_current_review", idempotency: "domain_confirmation", resultSchemaVersion: "neo-homes-access-result-v1" },
  },
});

type HomesCapabilityContracts = {
  planner: { decision: "deterministic_homes_entry"; authority: "proposal_only" };
  goals: { state: "homes_goal"; supported: readonly ["moving_out", "looking_for_home"] };
  context: { state: "homes_state"; coordinates: "private_separate_fields" };
  workflow: { state: "homes_mvp"; writes: "homes_owned_only" };
  policy: { decision: "homes_policy"; authority: "domain_owned" };
  responses: { input: "homes_entry_fact"; output: "whatsapp_text" };
  replay: { input: "frozen_homes_turn"; effects: "idempotent_homes_only" };
  persistence: { execution: "platform_shared"; business: "homes_owned" };
  telemetry: { lifecycle: "platform_trace"; business: "homes_metrics" };
  evaluation: { fixtures: "homes_entry_cases"; writes: "forbidden" };
};

type HomesReadRequest = { tool: HomesToolName };
type HomesReadResult = { tool: HomesToolName; body: string };

export const HOMES_DOMAIN_RUNTIME = defineDomainRuntimeRegistration<
  "homes",
  HomesToolName,
  HomesAuthorization,
  HomesConfirmation,
  HomesIdempotency,
  HomesCapabilityContracts,
  HomesReadRequest,
  HomesReadResult,
  never,
  never
>({
  schemaVersion: "neo-domain-runtime-registration-v1",
  domain: "homes",
  adapterVersion: HOMES_DOMAIN_MANIFEST.adapterVersion,
  tools: HOMES_TOOL_REGISTRATION,
  capabilities: {
    planner: { version: HOMES_DOMAIN_MANIFEST.promptVersion, contract: { decision: "deterministic_homes_entry", authority: "proposal_only" } },
    goals: { version: "neo-homes-goals-v1", contract: { state: "homes_goal", supported: ["moving_out", "looking_for_home"] } },
    context: { version: HOMES_DOMAIN_MANIFEST.stateSchemaVersion, contract: { state: "homes_state", coordinates: "private_separate_fields" } },
    workflow: { version: "neo-homes-workflow-v1", contract: { state: "homes_mvp", writes: "homes_owned_only" } },
    policy: { version: "neo-homes-policy-v1", contract: { decision: "homes_policy", authority: "domain_owned" } },
    responses: { version: "neo-homes-responses-v1", contract: { input: "homes_entry_fact", output: "whatsapp_text" } },
    replay: { version: "neo-homes-replay-v1", contract: { input: "frozen_homes_turn", effects: "idempotent_homes_only" } },
    persistence: { version: "neo-homes-persistence-v1", contract: { execution: "platform_shared", business: "homes_owned" } },
    telemetry: { version: "neo-homes-telemetry-v1", contract: { lifecycle: "platform_trace", business: "homes_metrics" } },
    evaluation: { version: HOMES_DOMAIN_MANIFEST.evaluationVersion, contract: { fixtures: "homes_entry_cases", writes: "forbidden" } },
  },
  reads: {
    async execute(input) {
      return {
        tool: input.tool,
        body: input.tool === "request_listing_location"
          ? "Share the property's WhatsApp location while you are at the property. Neo will review the location before any listing can be published."
          : "Neo can help you find a place. Tell me the apartment type, preferred area, maximum annual rent, and move-in date. You can also share a reference location.",
      };
    },
  },
  actions: {
    async execute(input) {
      return input;
    },
  },
});

export const HOMES_DOMAIN_MODULE = defineDomainModule<HomesConversationTurnInput, HomesConversationTurnOutput>({
  schemaVersion: "neo-domain-module-registration-v1",
  domain: "homes",
  adapterVersion: HOMES_DOMAIN_MANIFEST.adapterVersion,
  turnContractVersion: HOMES_DOMAIN_MANIFEST.turnContractVersion,
  runtime: HOMES_DOMAIN_RUNTIME,
  async handleTurn(turn) {
    const goal = homesGoal(turn.payload);
    const requiredTools = goal === "moving_out"
      ? ["request_listing_location" as const]
      : goal === "looking_for_home"
        ? ["request_search_preferences" as const]
        : [];
    compileDomainToolPlan(HOMES_TOOL_REGISTRATION, requiredTools);
    const fact = requiredTools[0]
      ? await dispatchDomainRead(HOMES_DOMAIN_RUNTIME, "homes", { tool: requiredTools[0] })
      : undefined;
    return {
      version: "neo-platform-turn-result-v1",
      domain: "homes",
      contractVersion: HOMES_DOMAIN_MANIFEST.turnContractVersion,
      outcome: goal === "unknown" ? "homes_entry_clarification" : "homes_entry_understood",
      payload: {
        goal,
        requiredTools: [...requiredTools],
        message: {
          messageType: "text",
          body: fact?.body ?? "Neo can help you list a place you're moving out of or look for a home. Which one do you want?",
        },
        writes: 0,
      },
    };
  },
});

function homesGoal(input: HomesConversationTurnInput): HomesGoal {
  const body = input.body?.trim() ?? "";
  if (/\b(?:moving|move)\s+out\b|\blist\b[\s\S]*\b(?:apartment|flat|house|place|home)\b|\bleaving\b[\s\S]*\b(?:apartment|flat|house|place|home)\b/i.test(body)) {
    return "moving_out";
  }
  if (/\b(?:looking|searching)\s+for\b[\s\S]*\b(?:apartment|flat|house|place|home)\b|\bneed\b[\s\S]*\b(?:apartment|flat|house|place|home)\b|\bfind\b[\s\S]*\b(?:apartment|flat|house|place|home)\b/i.test(body)) {
    return "looking_for_home";
  }
  return "unknown";
}
