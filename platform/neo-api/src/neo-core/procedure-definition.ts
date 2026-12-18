import { createHash } from "node:crypto";
import type { AppDatabase } from "../shared/db";
import type { DomainActionRuntime } from "../shared/platform/domain-actions";
import type { DomainConfirmationRegistration, PlatformConfirmation } from "../shared/platform/domain-confirmation";
import { defineDomainConfirmationRegistration } from "../shared/platform/domain-confirmation";
import { defineDomainPolicyRegistration, type DomainPolicyRegistration } from "../shared/platform/domain-policy";
import { compileDomainToolPlan, defineDomainToolRegistration, type VersionedContractId } from "../shared/platform/domain-tools";
import { canonicalJsonString } from "./application-definition";
import { NEO_WORKSPACE_PERMISSIONS, type NeoWorkspacePermission } from "./membership";
import type { NeoCoreTenantContext } from "./tenant-isolation";

type ScalarType = "string" | "number" | "boolean";
type Scalar = string | number | boolean;
type Shape = Record<string, ScalarType>;
export type ProcedureValues = Record<string, Scalar>;
export type ProcedureEvidence = { tool: string; values: ProcedureValues; confirmationId?: string };
export type ProcedureScope = { db: AppDatabase; tenant: NeoCoreTenantContext };
export type ProcedureStepContext = ProcedureScope & {
  kind: "procedure";
  runId: string;
  sessionId: string;
  inputs: ProcedureValues;
  evidence: readonly ProcedureEvidence[];
  idempotencyKey: string;
  confirmation?: PlatformConfirmation;
};
type ProcedureTool = {
  // Handlers perform only work in this transaction, including enqueuing any provider effects.
  execute(context: ProcedureStepContext): Promise<ProcedureValues>;
} & (
  { kind: "read" } |
  { kind: "action"; confirmation: string; review(context: ProcedureStepContext): Promise<{ payload: unknown; summary: string }> }
);
type ActionRuntime = DomainActionRuntime<string, string, string, string, string, ProcedureStepContext>;

export type ProcedureDomainRegistration = {
  runtime: ActionRuntime;
  toolPermissions: Record<string, NeoWorkspacePermission>;
  handlers: Record<string, ProcedureTool>;
  policies: DomainPolicyRegistration<string, string, ProcedureScope, boolean | Promise<boolean>>;
  preconditions: DomainPolicyRegistration<string, string, ProcedureStepContext, boolean | Promise<boolean>>;
  confirmations?: DomainConfirmationRegistration<string, string, unknown>;
};

type StepDefinition = { evidence: Shape; checkpoint: boolean; confirmation: string | null };
export type ProcedureDefinition = {
  schemaVersion: 1;
  domain: string;
  key: string;
  name: string;
  inputs: Shape;
  outputs: Record<string, { tool: string; field: string }>;
  policy: string;
  preconditions: string[];
  allowedTools: string[];
  entryTools: string[];
  steps: Record<string, StepDefinition>;
};

export type CompiledProcedure = {
  definition: ProcedureDefinition;
  contracts: {
    adapter: VersionedContractId; tools: VersionedContractId; policy: VersionedContractId;
    preconditions: VersionedContractId; confirmation: VersionedContractId | null;
  };
  plan: Array<ReturnType<typeof compileDomainToolPlan>[number] & {
    permission: NeoWorkspacePermission;
    confirmationSchema: VersionedContractId | null;
  }>;
  outputShape: Shape;
};

export class NeoProcedureError extends Error {
  constructor(public readonly code: "invalid_definition" | "invalid_input" | "forbidden" | "not_found" |
    "stale_preview" | "incompatible" | "conflict" | "wrong_state" | "integrity", message: string) {
    super(message);
    this.name = "NeoProcedureError";
  }
}

export function procedureDigest(canonical: string): string {
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function encodeProcedure(value: unknown): string {
  return canonicalJsonString(value);
}

export function procedureKey(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(value)) invalid("Expected a stable identifier.");
  return value;
}

function invalid(message: string): never {
  throw new NeoProcedureError("invalid_definition", message);
}

function record(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) invalid("Expected a plain object.");
  const object = value as Record<string, unknown>;
  if (Object.keys(object).length > 32 || (keys && (Object.keys(object).length !== keys.length || keys.some((key) => !Object.hasOwn(object, key))))) {
    invalid("Unexpected or missing procedure fields.");
  }
  return object;
}

function keys(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 32) invalid("Expected a bounded identifier list.");
  const list = Array.from(value, procedureKey);
  if (new Set(list).size !== list.length) invalid("Duplicate identifier.");
  return list;
}

function fields<T>(value: unknown, parse: (value: unknown) => T): Record<string, T> {
  return Object.fromEntries(Object.entries(record(value)).map(([key, child]) => [procedureKey(key), parse(child)]));
}

function shape(value: unknown): Shape {
  return fields(value, (field) => {
    if (field !== "string" && field !== "number" && field !== "boolean") invalid("Unsupported scalar type.");
    return field;
  });
}

function method<T>(registry: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(registry, key) ? registry[key] : undefined;
}

export function compileNeoProcedure(value: unknown, registration: ProcedureDomainRegistration): CompiledProcedure {
  const root = record(value, [
    "schemaVersion", "domain", "key", "name", "inputs", "outputs", "policy", "preconditions", "allowedTools", "entryTools", "steps",
  ]);
  const domain = procedureKey(root.domain);
  const { runtime, handlers, policies, preconditions, confirmations } = registration;
  const tools = defineDomainToolRegistration(runtime.registration);
  defineDomainPolicyRegistration(policies);
  defineDomainPolicyRegistration(preconditions);
  if (confirmations) defineDomainConfirmationRegistration(confirmations);
  if (root.schemaVersion !== 1 || domain !== tools.domain || domain !== policies.domain ||
    domain !== preconditions.domain || (confirmations && domain !== confirmations.domain) ||
    typeof root.name !== "string" || !root.name.trim() || root.name.length > 160) invalid("Invalid domain, schema version or name.");
  const definition: ProcedureDefinition = {
    schemaVersion: 1, domain, key: procedureKey(root.key), name: root.name.trim(), inputs: shape(root.inputs),
    policy: procedureKey(root.policy), preconditions: keys(root.preconditions),
    allowedTools: keys(root.allowedTools).sort(), entryTools: keys(root.entryTools),
    outputs: fields(root.outputs, (value) => {
      const output = record(value, ["tool", "field"]);
      return { tool: procedureKey(output.tool), field: procedureKey(output.field) };
    }),
    steps: fields(root.steps, (value) => {
      const step = record(value, ["evidence", "checkpoint", "confirmation"]);
      if (typeof step.checkpoint !== "boolean") invalid("Checkpoint must be explicit.");
      return { evidence: shape(step.evidence), checkpoint: step.checkpoint, confirmation: step.confirmation === null ? null : procedureKey(step.confirmation) };
    }),
  };
  const allowed = new Set(definition.allowedTools);
  if (!definition.entryTools.length || !method(policies.policies, definition.policy) ||
    definition.preconditions.some((key) => !method(preconditions.policies, key))) invalid("Missing entry tool or unknown policy or precondition.");
  if (definition.entryTools.some((tool) => !method(tools.tools, tool))) invalid("Entry tool is not registered for this domain.");

  const plan = compileDomainToolPlan(tools, definition.entryTools).map((step) => {
    const tool = method(handlers, step.tool);
    const specified = method(definition.steps, step.tool);
    const permission = method(registration.toolPermissions, step.tool);
    if (!allowed.has(step.tool) || !specified || tool?.kind !== step.kind || !permission ||
      !NEO_WORKSPACE_PERMISSIONS.includes(permission) || !method(runtime.authorizationPolicies, step.authorization)) {
      invalid("Tool or dependency lacks an allowed and authorized domain contract.");
    }
    const action = tool?.kind === "action" ? tool : undefined;
    const codec = action && confirmations && method(confirmations.codecs, action.confirmation);
    if (action ? (!codec || specified.confirmation !== action.confirmation ||
      !method(runtime.confirmationPolicies, step.confirmation) || !method(runtime.idempotencyPolicies, step.idempotency) ||
      !/^[a-z][a-z0-9_]*$/.test(action.confirmation) || !/^[a-z][a-z0-9-]*$/.test(domain))
      : specified.confirmation !== null) invalid("Tool confirmation or idempotency contract does not match.");
    return {
      ...step, permission,
      confirmationSchema: codec ? codec.payloadSchemaVersion : null,
    };
  });
  if (allowed.size !== plan.length || Object.keys(definition.steps).length !== plan.length) invalid("Allowed tools and step declarations must exactly cover the dependency graph.");

  const outputShape = Object.fromEntries(Object.entries(definition.outputs).map(([key, { tool, field }]) => {
    const type = method(method(definition.steps, tool)?.evidence ?? {}, field);
    if (!type) invalid("Output refers to undeclared evidence.");
    return [key, type];
  }));
  const compiled = {
    definition,
    contracts: {
      adapter: tools.adapterVersion, tools: tools.registryVersion, policy: policies.policyVersion,
      preconditions: preconditions.policyVersion,
      confirmation: plan.some((step) => step.kind === "action") ? confirmations!.actionContractVersion : null,
    },
    plan, outputShape,
  };
  if (Buffer.byteLength(encodeProcedure(compiled)) > 65536) invalid("Procedure definition is too large.");
  return compiled;
}

export function validateProcedureValues(value: unknown, shape: Shape): ProcedureValues {
  if (!value || typeof value !== "object" || ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
    Object.keys(value).length !== Object.keys(shape).length) {
    throw new NeoProcedureError("invalid_input", "Values do not match the declared fields.");
  }
  const values = value as ProcedureValues;
  for (const [key, type] of Object.entries(shape)) {
    const field = values[key];
    if (!Object.hasOwn(values, key) || typeof field !== type ||
      (typeof field === "number" && !Number.isFinite(field)) || (typeof field === "string" && Buffer.byteLength(field) > 4096)) {
      throw new NeoProcedureError("invalid_input", "Value does not match its declared scalar type or size.");
    }
  }
  if (Buffer.byteLength(encodeProcedure(values)) > 8192) throw new NeoProcedureError("invalid_input", "Values exceed the size limit.");
  return structuredClone(values);
}
