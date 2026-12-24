import { isDeepStrictEqual } from "node:util";
import {
  defineDomainToolRegistration, isVersionedContractId, resolveDomainToolAlias,
  type DomainToolRegistration, type VersionedContractId,
} from "./domain-tools";

export type CapabilityValue<T> =
  | { status: "known"; value: T }
  | { status: "unknown" | "unsupported" };

export type CapabilityMoney = { amountMinor: number; currency: string };
export type CapabilityEvidence = { targetId: string; reference: string; revision: string; observedAt: string };
export type CapabilityQuote = {
  total: CapabilityValue<CapabilityMoney>;
  evidence: CapabilityEvidence;
  expiresAt: string;
  freshnessMs: number;
};
export type CapabilityAddress = {
  addressRef: CapabilityValue<string>;
  coverage: CapabilityValue<"covered" | "outside_coverage">;
};
export type CapabilityTime = { instant: string; timeZone: string };

export type CapabilityFailureCode =
  | "unsupported" | "invalid" | "not_eligible" | "stale" | "partial" | "rate_limited"
  | "policy_denied" | "retryable_pre_dispatch";
export type CapabilityFailure = { status: "failed"; code: CapabilityFailureCode };
export type CapabilityEffect = "read" | "prepare" | "external_communication" | "consequential" | "financial";
export type CapabilityReference = { id: `${string}.${string}`; version: VersionedContractId };
export type CapabilityBindingKey = CapabilityReference & {
  targetId: string;
  adapterVersion: VersionedContractId;
  connectionGeneration: number;
  registryRevisionId?: string;
  registryOperationKey?: string;
};

export type ProviderCapabilityContract<TInput, TOutput> = Readonly<CapabilityReference & {
  ownerDomain: string;
  effect: CapabilityEffect;
  permissions: readonly string[];
  policyVersion: VersionedContractId;
  resultSchemaVersion: VersionedContractId;
  input(value: unknown): TInput;
  output(value: unknown): TOutput;
}>;

export class CapabilityValidationError extends Error {
  constructor(readonly code: "invalid" | "stale" | "unsupported" = "invalid") {
    super(`Capability contract rejected the value (${code}).`);
    this.name = "CapabilityValidationError";
  }
}

export class CapabilityContractNotFoundError extends CapabilityValidationError {
  constructor() {
    super("unsupported");
    this.name = "CapabilityContractNotFoundError";
  }
}

const stableReference = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const currencies = new Set(Intl.supportedValuesOf("currency"));

export function capabilityReference(value: unknown): string {
  if (typeof value !== "string" || !stableReference.test(value)) throw new CapabilityValidationError();
  return value;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CapabilityValidationError();
  return value as Record<string, unknown>;
}

export function decodeCapabilityValue<T>(value: unknown, decode: (value: unknown) => T): CapabilityValue<T> {
  const { status, value: known } = record(value);
  if (status === "unknown" || status === "unsupported") return { status };
  if (status !== "known") throw new CapabilityValidationError();
  return { status, value: decode(known) };
}

export function decodeCapabilityMoney(value: unknown): CapabilityMoney {
  const { amountMinor, currency } = record(value);
  if (typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor < 0
      || typeof currency !== "string" || !currencies.has(currency)) throw new CapabilityValidationError();
  return { amountMinor, currency };
}

export function capabilityCurrencyExponent(currency: string): number {
  decodeCapabilityMoney({ amountMinor: 0, currency });
  return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits!;
}

export function capabilityInstant(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new CapabilityValidationError();
  }
  return value;
}

export function decodeCapabilityEvidence(value: unknown): CapabilityEvidence {
  const { targetId, reference, revision, observedAt } = record(value);
  return {
    targetId: capabilityReference(targetId), reference: capabilityReference(reference),
    revision: capabilityReference(revision), observedAt: capabilityInstant(observedAt),
  };
}

export function decodeCapabilityQuote(value: unknown): CapabilityQuote {
  const { total, evidence, expiresAt, freshnessMs } = record(value);
  if (typeof freshnessMs !== "number" || !Number.isSafeInteger(freshnessMs) || freshnessMs <= 0) {
    throw new CapabilityValidationError();
  }
  const quote = {
    total: decodeCapabilityValue(total, decodeCapabilityMoney), evidence: decodeCapabilityEvidence(evidence),
    expiresAt: capabilityInstant(expiresAt), freshnessMs,
  };
  if (quote.expiresAt <= quote.evidence.observedAt) throw new CapabilityValidationError();
  return quote;
}

export function assertFreshCapabilityQuote(quote: CapabilityQuote, now: string): void {
  const age = Date.parse(now) - Date.parse(quote.evidence.observedAt);
  if (now >= quote.expiresAt || age < 0 || age >= quote.freshnessMs) throw new CapabilityValidationError("stale");
}

export function decodeCapabilityAddress(value: unknown): CapabilityAddress {
  const { addressRef, coverage } = record(value);
  return {
    addressRef: decodeCapabilityValue(addressRef, capabilityReference),
    coverage: decodeCapabilityValue(coverage, (region) => {
      if (region !== "covered" && region !== "outside_coverage") throw new CapabilityValidationError();
      return region;
    }),
  };
}

export function decodeCapabilityTime(value: unknown): CapabilityTime {
  const { instant, timeZone } = record(value);
  if (typeof timeZone !== "string" || !/^[a-zA-Z][a-zA-Z_+0-9/-]*$/.test(timeZone)) throw new CapabilityValidationError();
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new CapabilityValidationError();
  }
  return { instant: capabilityInstant(instant), timeZone };
}

export function capabilityJson<T>(value: T): T {
  const parsed: unknown = JSON.parse(JSON.stringify(value));
  if (!isDeepStrictEqual(parsed, value)) throw new CapabilityValidationError();
  return parsed as T;
}

export function isCapabilityAction(effect: CapabilityEffect): boolean {
  return effect !== "read" && effect !== "prepare";
}

export function defineProviderCapability<TInput, TOutput>(
  contract: ProviderCapabilityContract<TInput, TOutput>,
): ProviderCapabilityContract<TInput, TOutput> {
  if (!/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/.test(contract.id)
      || !isVersionedContractId(contract.version) || !isVersionedContractId(contract.resultSchemaVersion)
      || !isVersionedContractId(contract.policyVersion)
      || !["read", "prepare", "external_communication", "consequential", "financial"].includes(contract.effect)
      || contract.permissions.length === 0 || new Set(contract.permissions).size !== contract.permissions.length) {
    throw new CapabilityValidationError();
  }
  contract.permissions.forEach(capabilityReference);
  return Object.freeze({ ...contract, permissions: Object.freeze([...contract.permissions].sort()) });
}

/** One projection per runtime version. Keep the projections for older pinned work. */
export function projectProviderCapabilityTools(
  registration: Omit<DomainToolRegistration<string, string, string, string, string>, "tools">,
  contracts: readonly ProviderCapabilityContract<unknown, unknown>[],
) {
  const tools: DomainToolRegistration<string, string, string, string, string>["tools"] = Object.create(null);
  for (const contract of contracts) {
    const [domain, tool] = contract.id.split(".");
    if (domain !== registration.domain || !tool || Object.hasOwn(tools, tool)) throw new CapabilityValidationError();
    const action = isCapabilityAction(contract.effect);
    tools[tool] = {
      kind: action ? "action" : "read", dependencies: [], authorization: "provider_capability_policy",
      confirmation: action ? "exact_action_digest" : "none",
      idempotency: action ? "stable_action_id" : "read_only", resultSchemaVersion: contract.resultSchemaVersion,
    };
  }
  return defineDomainToolRegistration({ ...registration, tools });
}

export function createProviderCapabilityDirectory<T extends CapabilityReference>(contracts: readonly T[]) {
  const versions = new Map<string, Map<VersionedContractId, T>>();
  for (const contract of contracts) {
    const pinned = versions.get(contract.id) ?? new Map<VersionedContractId, T>();
    if (pinned.has(contract.version)) throw new CapabilityValidationError();
    pinned.set(contract.version, contract);
    versions.set(contract.id, pinned);
  }
  function pinned(reference: CapabilityReference): T {
    const contract = versions.get(reference.id)?.get(reference.version);
    if (!contract) throw new CapabilityContractNotFoundError();
    return contract;
  }
  return {
    pinned,
    resolve(
      registration: Parameters<typeof resolveDomainToolAlias<string, string>>[0],
      reference: CapabilityReference,
    ): T {
      const tool = resolveDomainToolAlias(registration, reference.id, { allowLegacyUnqualified: false });
      return pinned({ id: `${registration.domain}.${tool}`, version: reference.version });
    },
  };
}

export function createProviderCapabilityBindingDirectory<T extends CapabilityBindingKey>(bindings: readonly T[]) {
  const keyOf = ({ id, version, targetId, adapterVersion, connectionGeneration, registryRevisionId, registryOperationKey }: CapabilityBindingKey) =>
    JSON.stringify([id, version, targetId, adapterVersion, connectionGeneration, registryRevisionId ?? null, registryOperationKey ?? null]);
  const pinnedBindings = new Map<string, T>();
  for (const binding of bindings) {
    const key = keyOf(binding);
    if (pinnedBindings.has(key)) throw new CapabilityValidationError();
    pinnedBindings.set(key, binding);
  }
  return {
    pinned(key: CapabilityBindingKey): T {
      const binding = pinnedBindings.get(keyOf(key));
      if (!binding) throw new CapabilityContractNotFoundError();
      return binding;
    },
  };
}
