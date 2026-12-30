import type { AppDatabase } from "../db";
import { refuseExternalContentAction } from "./security-refusal";

export type VersionedContractId = `${string}-v${number}`;

export type PlatformToolKind = "read" | "action";

/** Resolve a choice from this turn's server-owned map. Execute it through the existing domain authorization path. */
export async function resolvePlannerChoice<T extends object>(db: AppDatabase, input: {
  eventId: string;
  choices: ReadonlyMap<string, T>;
  proposal: unknown;
}) {
  const choice = typeof input.proposal === "string" ? input.choices.get(input.proposal) : undefined;
  if (!choice) return await refuseExternalContentAction(db, input.eventId, { event: "unauthorized_tool_blocked", reason: "choice_outside_scope" });
  return { allowed: true as const, choice };
}

export type DomainToolDefinition<
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
> = {
  kind: PlatformToolKind;
  dependencies: TToolName[];
  authorization: TAuthorization;
  confirmation: TConfirmation;
  idempotency: TIdempotency;
  resultSchemaVersion: VersionedContractId;
};

export type DomainToolRegistration<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
> = {
  domain: TDomain;
  adapterVersion: VersionedContractId;
  registryVersion: VersionedContractId;
  tools: Record<TToolName, DomainToolDefinition<TToolName, TAuthorization, TConfirmation, TIdempotency>>;
  aliases?: Readonly<Partial<Record<`${TDomain}.${string}`, TToolName>>>;
};

export type CompiledDomainToolStep<
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
> = DomainToolDefinition<TToolName, TAuthorization, TConfirmation, TIdempotency> & {
  tool: TToolName;
  requested: boolean;
};

export type PlatformContractErrorCode =
  | "invalid_domain_id"
  | "invalid_contract_version"
  | "unknown_tool"
  | "unknown_tool_dependency"
  | "tool_dependency_cycle";

export class PlatformContractError extends Error {
  constructor(
    public readonly code: PlatformContractErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PlatformContractError";
  }
}

const VERSIONED_CONTRACT_ID = /^[a-z0-9][a-z0-9._-]*-v[1-9][0-9]*$/;
const DOMAIN_ID = /^[a-z0-9][a-z0-9._-]*$/;

export function isVersionedContractId(value: string): value is VersionedContractId {
  return VERSIONED_CONTRACT_ID.test(value);
}

function assertVersionedContractId(value: string, field: string): asserts value is VersionedContractId {
  if (!isVersionedContractId(value)) {
    throw new PlatformContractError(
      "invalid_contract_version",
      `${field} must be a stable versioned contract identifier ending in -v<number>.`,
    );
  }
}

export function defineDomainToolRegistration<
  const TDomain extends string,
  const TToolName extends string,
  const TAuthorization extends string,
  const TConfirmation extends string,
  const TIdempotency extends string,
>(registration: DomainToolRegistration<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency>): DomainToolRegistration<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency> {
  if (!DOMAIN_ID.test(registration.domain)) {
    throw new PlatformContractError(
      "invalid_domain_id",
      "Domain identifiers must be non-empty lowercase stable identifiers.",
    );
  }
  assertVersionedContractId(registration.adapterVersion, "adapterVersion");
  assertVersionedContractId(registration.registryVersion, "registryVersion");

  const registeredTools = new Set(Object.keys(registration.tools));
  const prefix = `${registration.domain}.`;
  for (const [alias, target] of Object.entries(registration.aliases ?? {})) {
    const name = alias.slice(prefix.length);
    if (!alias.startsWith(prefix) || !DOMAIN_ID.test(name) || registeredTools.has(name)
        || typeof target !== "string" || !registeredTools.has(target)) {
      throw new PlatformContractError("unknown_tool", "Tool aliases must name a registered tool without shadowing a qualified name.");
    }
  }
  for (const [toolName, definition] of Object.entries(registration.tools) as Array<[
    TToolName,
    DomainToolDefinition<TToolName, TAuthorization, TConfirmation, TIdempotency>,
  ]>) {
    if (!toolName.trim()) {
      throw new PlatformContractError("unknown_tool", "Tool names must be non-empty stable identifiers.");
    }
    assertVersionedContractId(definition.resultSchemaVersion, `${toolName}.resultSchemaVersion`);
    for (const dependency of definition.dependencies) {
      if (!registeredTools.has(dependency)) {
        throw new PlatformContractError(
          "unknown_tool_dependency",
          `${toolName} depends on unregistered tool ${dependency}.`,
        );
      }
    }
  }

  return registration;
}

export function compileDomainToolPlan<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
>(
  registration: DomainToolRegistration<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency>,
  requiredTools: TToolName[],
): Array<CompiledDomainToolStep<TToolName, TAuthorization, TConfirmation, TIdempotency>> {
  const requested = new Set(requiredTools);
  const included = new Set<TToolName>();
  const visiting = new Set<TToolName>();
  const ordered: TToolName[] = [];

  const visit = (tool: TToolName): void => {
    if (included.has(tool)) return;
    if (visiting.has(tool)) {
      throw new PlatformContractError(
        "tool_dependency_cycle",
        `Tool dependency cycle in ${registration.domain} at ${tool}.`,
      );
    }
    const definition = registration.tools[tool];
    if (!Object.hasOwn(registration.tools, tool) || !definition) {
      throw new PlatformContractError(
        "unknown_tool",
        `Tool ${tool} is not registered for domain ${registration.domain}.`,
      );
    }
    visiting.add(tool);
    for (const dependency of definition.dependencies) visit(dependency);
    visiting.delete(tool);
    included.add(tool);
    ordered.push(tool);
  };

  for (const tool of requiredTools) visit(tool);

  return ordered.map((tool) => ({
    tool,
    ...registration.tools[tool],
    requested: requested.has(tool),
  }));
}

export function qualifiedDomainToolName<TDomain extends string, TToolName extends string>(
  registration: Pick<DomainToolRegistration<TDomain, TToolName, string, string, string>, "domain" | "tools">,
  tool: TToolName,
): `${TDomain}.${TToolName}` {
  if (!Object.hasOwn(registration.tools, tool)) throw new PlatformContractError("unknown_tool", `Tool ${tool} is not registered for domain ${registration.domain}.`);
  return `${registration.domain}.${tool}`;
}

export function resolveDomainToolAlias<TDomain extends string, TToolName extends string>(
  registration: Pick<DomainToolRegistration<TDomain, TToolName, string, string, string>, "domain" | "tools" | "aliases">,
  value: string,
  options: { allowLegacyUnqualified: boolean },
): TToolName {
  const prefix = `${registration.domain}.`;
  const qualified = value.startsWith(prefix) ? value : options.allowLegacyUnqualified ? `${prefix}${value}` : "";
  const alias = qualified as `${TDomain}.${string}`;
  const candidate = registration.aliases && Object.hasOwn(registration.aliases, alias)
    ? registration.aliases[alias]
    : qualified.slice(prefix.length);
  if (!candidate || !Object.hasOwn(registration.tools, candidate)) {
    throw new PlatformContractError("unknown_tool", `Tool alias ${value} is not registered for domain ${registration.domain}.`);
  }
  return candidate as TToolName;
}
