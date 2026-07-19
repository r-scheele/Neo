import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../db";
import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_WORKFLOW_REGISTRATION_SCHEMA_VERSION = "neo-domain-workflow-registration-v1" as const;

export type PlatformGoalStatus = "pending" | "active" | "suspended" | "escalated" | "completed" | "cancelled";
export type PlatformGoalOperation = "start" | "continue" | "suspend" | "resume" | "complete" | "cancel" | "escalate";
export type PlatformResumePolicy = "resume_if_fresh_then_revalidate" | "restart" | "manual_resume";

export type DomainGoalDefinition<TGoalType extends string, TToolName extends string> = {
  type: TGoalType;
  requiredTools: TToolName[];
  resumePolicy: PlatformResumePolicy;
};

export type DomainWorkflowRegistration<
  TDomain extends string,
  TGoalType extends string,
  TToolName extends string,
  TReferenceType extends string,
  TReferenceTarget extends object,
  TMemory extends object,
> = {
  schemaVersion: typeof DOMAIN_WORKFLOW_REGISTRATION_SCHEMA_VERSION;
  domain: TDomain;
  workflowVersion: VersionedContractId;
  goalVersion: VersionedContractId;
  referenceVersion: VersionedContractId;
  memoryVersion: VersionedContractId;
  goals: Record<TGoalType, DomainGoalDefinition<TGoalType, TToolName>>;
  normalizeStatus(status: string): PlatformGoalStatus;
  resolveReference(type: TReferenceType, message: string, memory: readonly TMemory[]): TReferenceTarget | undefined;
  redactMemory(memory: TMemory): TMemory;
};

export type DomainToolOutcome<TToolName extends string, TFact> = {
  tool: TToolName;
  status: "executed" | "blocked" | "deferred_action";
  fact?: TFact;
  blocker?: string;
};

export type DomainGoalProgress<TToolName extends string> = {
  status: Extract<PlatformGoalStatus, "pending" | "suspended" | "completed">;
  checkpoint: string;
  requiredTools: TToolName[];
  completedTools: TToolName[];
  missingTools: TToolName[];
  blocker?: string;
};

export type PlatformStateTransition = {
  id: string;
  tenantId: string;
  domain: string;
  conversationId: string;
  actorId: string;
  subjectId: string;
  stateSchemaVersion: VersionedContractId;
  transitionType: string;
  fromState: string;
  toState: string;
  metadata: unknown;
  traceId: string;
  createdAt: string;
};

export class PlatformWorkflowError extends Error {
  constructor(
    public readonly code: "invalid_registration" | "unknown_goal" | "invalid_transition",
    message: string,
  ) {
    super(message);
    this.name = "PlatformWorkflowError";
  }
}

export function defineDomainWorkflowRegistration<
  const TDomain extends string,
  const TGoalType extends string,
  const TToolName extends string,
  const TReferenceType extends string,
  TReferenceTarget extends object,
  TMemory extends object,
>(registration: DomainWorkflowRegistration<TDomain, TGoalType, TToolName, TReferenceType, TReferenceTarget, TMemory>): DomainWorkflowRegistration<TDomain, TGoalType, TToolName, TReferenceType, TReferenceTarget, TMemory> {
  if (!registration.domain.trim()) throw new PlatformWorkflowError("invalid_registration", "Workflow domain must be non-empty.");
  for (const [field, version] of [
    ["workflowVersion", registration.workflowVersion],
    ["goalVersion", registration.goalVersion],
    ["referenceVersion", registration.referenceVersion],
    ["memoryVersion", registration.memoryVersion],
  ] as const) {
    if (!/^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(version)) {
      throw new PlatformWorkflowError("invalid_registration", `${field} must be a stable versioned identifier.`);
    }
  }
  for (const [goal, definition] of Object.entries(registration.goals) as Array<[TGoalType, DomainGoalDefinition<TGoalType, TToolName>]>) {
    if (goal !== definition.type) throw new PlatformWorkflowError("invalid_registration", `Goal key ${goal} does not match ${definition.type}.`);
  }
  return registration;
}

export function deriveDomainGoalProgress<
  TDomain extends string,
  TGoalType extends string,
  TToolName extends string,
  TReferenceType extends string,
  TReferenceTarget extends object,
  TMemory extends object,
  TFact,
>(
  registration: DomainWorkflowRegistration<TDomain, TGoalType, TToolName, TReferenceType, TReferenceTarget, TMemory>,
  input: {
    goalType: TGoalType;
    requestedTools: TToolName[];
    outcomes: Array<DomainToolOutcome<TToolName, TFact>>;
    completedWithoutTools?: boolean;
  },
): DomainGoalProgress<TToolName> {
  const definition = registration.goals[input.goalType];
  if (!definition) throw new PlatformWorkflowError("unknown_goal", `Goal ${input.goalType} is not registered for ${registration.domain}.`);
  const requiredTools = definition.requiredTools.filter((tool) => input.requestedTools.includes(tool));
  const relevant = input.outcomes.filter((outcome) => requiredTools.includes(outcome.tool));
  const completedTools = unique(relevant.filter((outcome) => outcome.status === "executed").map((outcome) => outcome.tool));
  const missingTools = requiredTools.filter((tool) => !completedTools.includes(tool));
  const blocked = relevant.find((outcome) => outcome.status === "blocked");
  const completed = requiredTools.length > 0 ? missingTools.length === 0 : Boolean(input.completedWithoutTools);
  return {
    status: completed ? "completed" : blocked ? "suspended" : "pending",
    checkpoint: completed
      ? "completed"
      : blocked
        ? `blocked:${blocked.tool}`
        : missingTools[0]
          ? `awaiting_tool:${missingTools[0]}`
          : "awaiting_backend_support",
    requiredTools,
    completedTools,
    missingTools,
    ...(blocked?.blocker ? { blocker: blocked.blocker } : {}),
  };
}

export function assertDomainGoalTransition(current: PlatformGoalStatus, operation: PlatformGoalOperation): PlatformGoalStatus {
  const transitions: Record<PlatformGoalOperation, Partial<Record<PlatformGoalStatus, PlatformGoalStatus>>> = {
    start: { pending: "active" },
    continue: { pending: "active", active: "active" },
    suspend: { pending: "suspended", active: "suspended" },
    resume: { suspended: "active" },
    complete: { pending: "completed", active: "completed", suspended: "completed", escalated: "completed" },
    cancel: { pending: "cancelled", active: "cancelled", suspended: "cancelled", escalated: "cancelled" },
    escalate: { pending: "escalated", active: "escalated", suspended: "escalated" },
  };
  const next = transitions[operation][current];
  if (!next) throw new PlatformWorkflowError("invalid_transition", `Cannot ${operation} a ${current} goal.`);
  return next;
}

export async function recordPlatformStateTransition(db: AppDatabase, input: Omit<PlatformStateTransition, "id"> & { id?: string }): Promise<PlatformStateTransition> {
  if (![input.tenantId, input.domain, input.conversationId, input.actorId, input.subjectId, input.transitionType, input.fromState, input.toState, input.traceId, input.createdAt].every((value) => value.trim())
    || !/^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(input.stateSchemaVersion)) {
    throw new PlatformWorkflowError("invalid_transition", "State transition requires exact scope, states, trace, time, and schema version.");
  }
  const transition = { ...input, id: input.id ?? randomUUID(), metadata: structuredClone(input.metadata) };
  await db.execute(
    `INSERT INTO platform_state_transitions (
       id, tenant_id, domain, conversation_id, actor_id, subject_id, state_schema_version, transition_type,
       from_state, to_state, metadata_json, trace_id, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [transition.id, transition.tenantId, transition.domain, transition.conversationId, transition.actorId, transition.subjectId,
      transition.stateSchemaVersion, transition.transitionType, transition.fromState, transition.toState,
      JSON.stringify(transition.metadata), transition.traceId, transition.createdAt],
  );
  return transition;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}
