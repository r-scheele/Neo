import {
  CONVERSATION_CANDIDATE_PLAN_BUNDLE_VERSION,
  parseConversationCandidatePlanBundle,
  reexecuteConversationReplayTrace,
  type ConversationCandidatePlanBundle,
} from "./conversation-replay-runtime";
import {
  redactConversationReplayEvidence,
  replayConversationTrace,
  type ConversationReplayEnvelope,
  type ConversationReplayTrace,
} from "./conversation-replay";
import type { ConversationPlanner, ConversationPlannerInput } from "./commerce-conversation-contracts";

export const MAXIMUM_CANDIDATE_CAPTURE_PROVIDER_CALLS = 100 as const;

export type ConversationCandidateCaptureResult = {
  bundle: ConversationCandidatePlanBundle;
  coverage: {
    turnsCaptured: number;
    providerCalls: number;
    databaseReads: 0;
    databaseWrites: 0;
  };
};

export async function captureConversationCandidatePlans(
  productionTrace: ConversationReplayTrace,
  input: {
    applicationRelease: string;
    planner: ConversationPlanner;
    maximumProviderCalls: number;
    actionBindingVerificationKey?: string;
  },
): Promise<ConversationCandidateCaptureResult> {
  const production = replayConversationTrace(productionTrace);
  if (production.turns.length === 0) throw new Error("Candidate-plan capture requires at least one production turn.");
  if (!Number.isSafeInteger(input.maximumProviderCalls)
    || input.maximumProviderCalls < 1
    || input.maximumProviderCalls > MAXIMUM_CANDIDATE_CAPTURE_PROVIDER_CALLS) {
    throw new Error(`Maximum candidate provider calls must be an integer from 1 to ${MAXIMUM_CANDIDATE_CAPTURE_PROVIDER_CALLS}.`);
  }
  if (production.turns.length > input.maximumProviderCalls) {
    throw new Error(`Candidate-plan capture requires ${production.turns.length} provider calls, exceeding the explicit maximum of ${input.maximumProviderCalls}.`);
  }
  if (!input.planner.capturePlan) {
    throw new Error("Candidate-plan capture requires a planner that exposes structured provider output.");
  }
  if (input.planner.providerRequestsPerPlan !== 1) {
    throw new Error("Candidate-plan capture requires exactly one provider request per turn; automatic provider retries must be disabled.");
  }

  const planner = {
    provider: input.planner.name,
    model: required(input.planner.model, "candidate planner model"),
    promptVersion: required(input.planner.promptVersion, "candidate planner prompt version"),
    schemaVersion: required(input.planner.schemaVersion, "candidate planner schema version"),
  };
  const plannerInputs = production.turns.map(candidatePlannerInput);
  const template = parseConversationCandidatePlanBundle({
    schemaVersion: CONVERSATION_CANDIDATE_PLAN_BUNDLE_VERSION,
    applicationRelease: input.applicationRelease,
    planner,
    outputs: production.turns.map((turn) => ({
      decisionId: turn.decisionId,
      messageEventId: turn.messageEventId,
      plan: turn.planner.proposedOutput,
    })),
  }, production);
  reexecuteConversationReplayTrace(production, {
    applicationRelease: template.applicationRelease,
    actionBindingVerificationKey: input.actionBindingVerificationKey,
  });

  const outputs: ConversationCandidatePlanBundle["outputs"] = [];
  for (const [index, turn] of production.turns.entries()) {
    let capture;
    try {
      capture = await input.planner.capturePlan(plannerInputs[index]!);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Candidate planner capture failed for decision ${turn.decisionId}: ${message}`, { cause: error });
    }
    const proposedOutput = record(capture.proposedOutput, `candidate output for decision ${turn.decisionId}`);
    const plan = redactConversationReplayEvidence({
      ...proposedOutput,
      ...(capture.providerResponseId ? { providerResponseId: capture.providerResponseId } : {}),
      ...(capture.providerUsage ? { providerUsage: capture.providerUsage } : {}),
    });
    outputs.push({ decisionId: turn.decisionId, messageEventId: turn.messageEventId, plan });
  }

  const bundle = parseConversationCandidatePlanBundle({ ...template, outputs }, production);
  return {
    bundle,
    coverage: {
      turnsCaptured: outputs.length,
      providerCalls: outputs.length,
      databaseReads: 0,
      databaseWrites: 0,
    },
  };
}

function candidatePlannerInput(turn: ConversationReplayEnvelope): ConversationPlannerInput {
  const plannerInput = structuredClone(record(turn.context.plannerInput, `planner input for decision ${turn.decisionId}`));
  const body = optionalString(plannerInput.body);
  const messageType = required(plannerInput.messageType, `planner message type for decision ${turn.decisionId}`);
  if (body !== turn.context.message.body || messageType !== turn.context.message.messageType) {
    throw new Error(`Candidate planner input does not match the captured message for decision ${turn.decisionId}.`);
  }
  if (plannerInput.mediaUrl !== undefined) {
    throw new Error(`Candidate planner input for decision ${turn.decisionId} contains unsupported media.`);
  }
  if (plannerInput.session !== undefined && plannerInput.session !== null) {
    record(plannerInput.session, `planner session for decision ${turn.decisionId}`);
  }
  return plannerInput as unknown as ConversationPlannerInput;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Candidate-plan capture requires a valid ${label}.`);
  }
  return value as Record<string, unknown>;
}

function required(value: unknown, label: string): string {
  const result = optionalString(value);
  if (!result) throw new Error(`Candidate-plan capture requires a valid ${label}.`);
  return result;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
