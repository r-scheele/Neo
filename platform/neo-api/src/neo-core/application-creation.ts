import { createHmac, timingSafeEqual } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import {
  defineDomainPlanner, DOMAIN_PLANNER_REGISTRATION_VERSION, runDomainPlanner, type DomainPlannerProvider,
} from "../shared/platform/domain-planner";
import {
  compileNeoApplicationDraft, NeoApplicationDefinitionError, type NeoApplicationDefinition,
} from "./application-definition";
import { createNeoApplicationDraft, publishNeoApplicationDefinition } from "./application-lifecycle";
import { missingApplicationTerms } from "./application-creation-terms";
import { listNeoProgrammeRoles } from "./membership";
import { assertSupportedScheduledActions } from "./scheduled-action-rules";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";
import { NeoWorkflowError, validateApprovalAssignments } from "./workflow-store";

const QUESTIONS = {
  linkedRecord: "This form requires an existing booking or record, which blocks public registration. Should people be able to register directly?",
  process: "What should people register or apply for?",
  capacity: "How many registrations should this accept?",
  participants: "How many participants should each registration include?",
  fee: "What is the fee per registration, and in which currency?",
  instalments: "What are the instalment amounts and when is each one due?",
  approval: "Does each registration need approval, and who should approve it?",
  deadline: "When should registration close? Enter the UTC date and time, for example 2027-01-10T17:00:00Z.",
  scheduled_actions: "Which action should Neo schedule, and exactly when should it run?",
  refund: "Should the registration fee be refundable or non-refundable?",
  requirements: "What information must each applicant provide?",
} as const;

type Question = keyof typeof QUESTIONS;
export type NeoApplicationPreviewActor = { actorUserId: string; workspaceId: string; sessionId: string };
type Actor = NeoApplicationPreviewActor;
type Role = Pick<Awaited<ReturnType<typeof listNeoProgrammeRoles>>[number], "key" | "name" | "permissions">;
type PlannerTurn = { description: string; roles: Role[] };
type PlannerDecision =
  | { kind: "draft"; compiled: ReturnType<typeof compileCandidate> }
  | { kind: "needs_input"; missing: Question[] }
  | { kind: "unsupported" }
  | { kind: "budget_unavailable" }
  | { kind: "plan_limit" }
  | { kind: "replay" };
export type NeoApplicationCreationPlanner = DomainPlannerProvider<PlannerTurn, unknown>;
export const NEO_APPLICATION_PLANNER_STATUS = {
  budget_unavailable: Symbol("application planner budget unavailable"),
  plan_limit: Symbol("application planner plan limit"),
  replay: Symbol("application planner replay"),
};

const MAX_DESCRIPTION_LENGTH = 4_000;
export const NEO_APPLICATION_PREVIEW_MS = 5 * 60_000;
const APPLICATION_KEY = /^[a-z][a-z0-9-]{1,62}$/;

export class NeoApplicationCreationError extends Error {
  constructor(readonly code: "invalid_input" | "confirmation_required" | "conflict", message: string) {
    super(message);
    this.name = "NeoApplicationCreationError";
  }
}

function compileCandidate(input: unknown) {
  const compiled = compileNeoApplicationDraft(input);
  const { identity, workflow } = compiled.definition;
  if (!identity.slug || !APPLICATION_KEY.test(identity.slug) || !identity.name.trim()
    || identity.name !== identity.name.trim() || /[\u0000-\u001f\u007f]/.test(identity.name)) {
    throw new NeoApplicationDefinitionError("invalid_value", "$.identity", "Use a printable name and a key starting with a letter.");
  }
  assertSupportedScheduledActions(compiled.definition);
  const steps = workflow.approvals?.flatMap((policy) => policy.steps) ?? [];
  if (steps.some((step) => step.reviewers.some((reviewer) => reviewer.userId))) {
    throw new NeoApplicationDefinitionError("invalid_value", "$.workflow.approvals", "Choose workspace roles for approval.");
  }
  if (steps.length && !steps.some((step) => !step.when)) {
    throw new NeoApplicationDefinitionError("invalid_value", "$.workflow.approvals", "Include an approval step that applies to every registration.");
  }
  return { ...compiled, key: identity.slug };
}

const plannerRegistration = defineDomainPlanner<"neo-application-creation", PlannerTurn, PlannerTurn, unknown, PlannerDecision>({
  schemaVersion: DOMAIN_PLANNER_REGISTRATION_VERSION,
  domain: "neo-application-creation",
  contractVersion: "neo-application-creation-v1",
  promptVersion: "neo-application-creation-prompt-v1",
  responseSchemaVersion: "neo-application-creation-response-v1",
  createRequest: (turn) => turn,
  decode(output) {
    if (output === NEO_APPLICATION_PLANNER_STATUS.budget_unavailable) return { kind: "budget_unavailable" };
    if (output === NEO_APPLICATION_PLANNER_STATUS.plan_limit) return { kind: "plan_limit" };
    if (output === NEO_APPLICATION_PLANNER_STATUS.replay) return { kind: "replay" };
    if (!output || typeof output !== "object" || Object.getPrototypeOf(output) !== Object.prototype
      || Object.values(Object.getOwnPropertyDescriptors(output)).some((value) => value.get || value.set)) {
      throw new Error("Expected a structured plan.");
    }
    const plan = output as Record<string, unknown>;
    const keys = Object.keys(plan);
    if (plan.kind === "draft" && keys.length === 2 && Object.hasOwn(plan, "definition")) {
      return { kind: "draft", compiled: compileCandidate(plan.definition) };
    }
    if (plan.kind === "needs_input" && keys.length === 2 && Array.isArray(plan.missing)
      && plan.missing.length > 0 && plan.missing.length <= 3
      && Array.from(plan.missing).every((key) => typeof key === "string" && Object.hasOwn(QUESTIONS, key))) {
      return { kind: "needs_input", missing: [...new Set(plan.missing as Question[])] };
    }
    if (plan.kind === "unsupported" && keys.length === 1) return { kind: "unsupported" };
    throw new Error("Unexpected application plan.");
  },
});

export async function previewNeoApplicationCreation(
  db: AppDatabase, actor: Actor, description: string, planner: NeoApplicationCreationPlanner, secret: string,
) {
  const context = await resolveNeoCoreTenantContext(db, {
    workspaceId: actor.workspaceId, actorUserId: actor.actorUserId, permission: "programme.manage",
  });
  const boundActor = { workspaceId: context.workspaceId, actorUserId: context.actorUserId, sessionId: actor.sessionId };
  assertSession(boundActor, secret);
  if (typeof description !== "string" || !description.trim() || description.length > MAX_DESCRIPTION_LENGTH) {
    throw new NeoApplicationCreationError("invalid_input", "Describe the application in up to 4,000 characters.");
  }

  const roles = (await listNeoProgrammeRoles(db, workspaceActor(boundActor))).map(({ key, name, permissions }) => ({ key, name, permissions }));
  let decision: PlannerDecision;
  try {
    ({ decision } = await runDomainPlanner(plannerRegistration, planner, {
      domain: plannerRegistration.domain, turn: { description: description.trim(), roles },
    }));
  } catch {
    return { kind: "invalid_plan", message: "Neo could not prepare a valid application. Try again with the essential details." } as const;
  }
  if (decision.kind === "unsupported") {
    return { kind: "unsupported", message: "Neo cannot create that process with the available application features." } as const;
  }
  if (decision.kind === "budget_unavailable") {
    return { kind: "budget_unavailable", message: "Neo could not prepare a draft for this request." } as const;
  }
  if (decision.kind === "plan_limit") {
    return { kind: "plan_limit", message: "Review or upgrade the workspace plan to continue using AI to create applications." } as const;
  }
  if (decision.kind === "replay") {
    return { kind: "replay", message: "Neo already attempted this description. Use your previous preview if you have it, or change the description." } as const;
  }
  if (decision.kind === "needs_input") return ask(decision.missing);

  const { compiled } = decision;
  if (compiled.definition.capacity.linkedRecordKey) return ask(["linkedRecord"]);
  const missing = missingApplicationTerms(description, compiled.definition, roles);
  if (missing.length) return ask(missing.slice(0, 3));
  if (compiled.definition.roles.some((role) => !roles.some((current) =>
    current.key === role.key && current.name === role.name && role.permissions.every((permission) =>
      current.permissions.some((allowed) => allowed === permission))))) {
    return ask(["approval"]);
  }
  if (compiled.definition.workflow.approvals) {
    try {
      await validateApprovalAssignments(db, {
        workspaceId: boundActor.workspaceId, definitionId: "", policies: compiled.definition.workflow.approvals,
      });
    } catch (error) {
      if (error instanceof NeoWorkflowError) return ask(["approval"]);
      throw error;
    }
  }

  if (await db.queryOne("SELECT 1 FROM neo_application_definitions WHERE workspace_id = $1 AND key = $2", [
    boundActor.workspaceId, compiled.key,
  ])) {
    throw new NeoApplicationCreationError("conflict", "That application key already exists. Choose a different name and preview it again.");
  }
  const expiresAt = Date.now() + NEO_APPLICATION_PREVIEW_MS;
  const token = signNeoApplicationPreview(boundActor, ["neo-application-creation-v1", compiled.digestSha256], expiresAt, secret);
  const { identity, capacity, payments, workflow } = compiled.definition;
  return {
    kind: "preview",
    preview: {
      definition: compiled.definition,
      digest: compiled.digestSha256,
      summary: {
        name: identity.name, description: identity.description, maxRegistrations: capacity.maxRecords,
        participantLimits: capacity.participantLimits, payment: payments, approvalRequired: Boolean(workflow.approvals),
      },
    },
    publish: { action: "publish_application", token },
  } as const;
}

export async function confirmNeoApplicationCreation(
  db: AppDatabase, actor: Actor, input: { action: unknown; token: unknown; definition: unknown }, secret: string,
) {
  assertSession(actor, secret);
  const expiresAt = neoApplicationPreviewExpiry(input.token);
  if (input.action !== "publish_application" || !expiresAt) throw invalidConfirmation();
  let compiled: ReturnType<typeof compileCandidate>;
  try {
    compiled = compileCandidate(input.definition);
  } catch (error) {
    if (error instanceof NeoApplicationDefinitionError) throw invalidConfirmation();
    throw error;
  }
  const expected = signNeoApplicationPreview(actor, ["neo-application-creation-v1", compiled.digestSha256], expiresAt, secret);
  if (!matchesNeoApplicationPreview(input.token, expected)) throw invalidConfirmation();

  return await db.transaction(async (tx) => {
    const args = workspaceActor(actor);
    const draft = await createNeoApplicationDraft(tx, {
      ...args, key: compiled.key, name: compiled.definition.identity.name, definition: compiled.definition,
    });
    return await publishNeoApplicationDefinition(tx, {
      ...args, definitionId: draft.id, expectedDigest: compiled.digestSha256,
    });
  });
}

function workspaceActor({ actorUserId, workspaceId }: Actor) {
  return { actorUserId, workspaceId };
}

function ask(missing: Question[]) {
  return { kind: "needs_input", questions: missing.map((key) => QUESTIONS[key]) } as const;
}

function assertSession(actor: Actor, secret: string) {
  if (typeof actor.sessionId !== "string" || !actor.sessionId.trim() || actor.sessionId.length > 200 || !secret) throw invalidConfirmation();
}

export function signNeoApplicationPreview(actor: Actor, [purpose, ...binding]: string[], expiresAt: number, secret: string) {
  assertSession(actor, secret);
  const signature = createHmac("sha256", secret).update(JSON.stringify([
    purpose, actor.workspaceId, actor.actorUserId, actor.sessionId, ...binding, expiresAt,
  ])).digest("base64url");
  return `${expiresAt}.${signature}`;
}

export function neoApplicationPreviewExpiry(token: unknown): number | undefined {
  const match = typeof token === "string" && /^(\d{13})\.[A-Za-z0-9_-]{43}$/.exec(token);
  const expiresAt = match ? Number(match[1]) : 0;
  return expiresAt > Date.now() ? expiresAt : undefined;
}

export function matchesNeoApplicationPreview(token: unknown, expected: string): boolean {
  if (typeof token !== "string" || token.length !== expected.length) return false;
  const supplied = Buffer.from(token);
  const signed = Buffer.from(expected);
  return supplied.length === signed.length && timingSafeEqual(supplied, signed);
}

function invalidConfirmation() {
  return new NeoApplicationCreationError("confirmation_required", "Preview the application again and use its Publish action.");
}
