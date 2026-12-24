import { createHash } from "node:crypto";
import type { AppEnv } from "../shared/env";
import type { VersionedContractId } from "../shared/platform/domain-tools";
import { looksLikeCredential } from "../shared/provider-certification";
import { canonicalJsonString } from "./application-definition";
import { parseProviderOrigin, providerOriginIsPublic, resolveProviderAddresses, type ProviderDnsLookup } from "./provider-manifest-egress";

export const PROVIDER_MANIFEST_SCHEMA = "neo-provider-manifest-v1";
const KEY = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const FIELD = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const VERSION = /^[a-z0-9][a-z0-9._-]*-v[1-9][0-9]*$/;
const QUALIFIED = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;
const ENVIRONMENTS = ["local", "test", "staging", "production"] as const satisfies readonly AppEnv[];
const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));
const regionNames = new Intl.DisplayNames("en", { type: "region", fallback: "none" });

export type ProviderCapabilityRef = { id: `${string}.${string}`; version: VersionedContractId };
export type ProviderOperation = {
  key: string;
  capability: ProviderCapabilityRef;
  endpoint: string;
  scopes: string[];
  policyRef: string;
  enabled: boolean;
  rename: { from: string; to: string }[];
};

export type ProviderManifest = {
  schemaVersion: typeof PROVIDER_MANIFEST_SCHEMA;
  sourceVersion: string;
  providerKey: string;
  targetKey: string;
  environment: AppEnv;
  adapter: { kind: "declarative" | "mcp" } | { kind: "native"; id: string };
  regions: string[];
  currencies: string[];
  auth: { profile: "none" | "bearer" | "oauth2"; scopes: string[]; credentialRef?: string };
  endpoints: { key: string; origin: string }[];
  operations: ProviderOperation[];
  tariff: "unknown" | { amountMinor: number; currency: string };
  limits: { requestsPerMinute: number; timeoutMs: number };
};

export type ProviderManifestRules = {
  /** Return undefined for an unknown contract. Unexpected directory errors must propagate. */
  resolveCapability?: (reference: ProviderCapabilityRef) => { policyVersion: VersionedContractId } | undefined;
  nativeSupports: (adapterId: string, operationKey: string, capability: ProviderCapabilityRef) => boolean;
  lookup?: ProviderDnsLookup;
};

export class ProviderManifestError extends Error {
  constructor(readonly field: string, message: string) { super(message); }
}

function invalid(path: string, message: string): never {
  throw new ProviderManifestError(path, message);
}

export function providerObject(value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid(path, "Expected an object.");
  // Never echo arbitrary key names. They can themselves contain credential material.
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    const field = /^(?:javascript|script|sql|shell|command|template|expression|module|handler|code|function|dynamicRef|password|token|secret)$/i.test(unknown) ? unknown : "*";
    invalid(`${path}.${field}`, "This field is not allowed.");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, path: string, pattern: RegExp, max = 128): string {
  if (typeof value !== "string" || value.length > max) invalid(path, "Invalid identifier.");
  if (value.split(".").some(looksLikeCredential)) invalid(path, "Use an identifier without credential material.");
  if (!pattern.test(value)) invalid(path, "Invalid identifier.");
  return value;
}

function choice<const T extends string>(value: unknown, path: string, values: readonly T[]): T {
  if (typeof value !== "string" || !values.includes(value as T)) invalid(path, "Unsupported value.");
  return value as T;
}

function integer(value: unknown, path: string, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) invalid(path, "Number is out of bounds.");
  return value;
}

function list<T>(value: unknown, path: string, minimum: number, maximum: number, read: (item: unknown, at: string) => T): T[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) invalid(path, "Invalid list length.");
  return Array.from(value, (item, index) => read(item, `${path}.${index}`));
}

function unique<T>(values: T[], path: string, key: (value: T) => string): T[] {
  const seen = new Set<string>();
  for (const [index, value] of values.entries()) {
    const id = key(value);
    if (seen.has(id)) invalid(`${path}.${index}`, "Duplicate value.");
    seen.add(id);
  }
  return values;
}

function referenceList(value: unknown, path: string, minimum = 0): string[] {
  return unique(list(value, path, minimum, 32, (item, at) => text(item, at, KEY)), path, (item) => item).sort();
}

function readCapability(value: unknown, at: string): ProviderCapabilityRef {
  const capability = providerObject(value, at, ["id", "version"]);
  return {
    id: text(capability.id, `${at}.id`, QUALIFIED) as ProviderCapabilityRef["id"],
    version: text(capability.version, `${at}.version`, VERSION) as VersionedContractId,
  };
}

export function readProviderManifest(value: unknown, rules: ProviderManifestRules, allowUnbound = false): ProviderManifest {
  const root = providerObject(value, "manifest", ["schemaVersion", "sourceVersion", "providerKey", "targetKey", "environment",
    "adapter", "regions", "currencies", "auth", "endpoints", "operations", "tariff", "limits"]);
  const schemaVersion = choice(root.schemaVersion, "manifest.schemaVersion", [PROVIDER_MANIFEST_SCHEMA]);
  const sourceVersion = text(root.sourceVersion, "manifest.sourceVersion", /^[0-9]+(?:\.[0-9]+){0,2}$/, 24);
  const providerKey = text(root.providerKey, "manifest.providerKey", KEY);
  const targetKey = text(root.targetKey, "manifest.targetKey", KEY);
  const environment = choice(root.environment, "manifest.environment", ENVIRONMENTS);
  const rawAdapter = providerObject(root.adapter, "manifest.adapter", ["kind", "id"]);
  const kind = choice(rawAdapter.kind, "manifest.adapter.kind", ["declarative", "mcp", "native"]);
  const adapter: ProviderManifest["adapter"] = kind === "native"
    ? { kind, id: text(rawAdapter.id, "manifest.adapter.id", VERSION) } : { kind };
  if (kind !== "native" && Object.hasOwn(rawAdapter, "id")) invalid("manifest.adapter.id", "Only native adapters have a registered identifier.");

  const regions = unique(list(root.regions, "manifest.regions", 1, 32, (item, at) => {
    const region = text(item, at, /^[A-Z]{2}$/);
    if (region === "ZZ" || !regionNames.of(region)) invalid(at, "Unknown region.");
    return region;
  }), "manifest.regions", (region) => region).sort();
  const currencies = unique(list(root.currencies, "manifest.currencies", 1, 32, (item, at) => {
    if (typeof item !== "string" || !CURRENCIES.has(item)) invalid(at, "Unknown currency.");
    return item;
  }), "manifest.currencies", (currency) => currency).sort();

  const rawAuth = providerObject(root.auth, "manifest.auth", ["profile", "scopes", "credentialRef"]);
  const profile = choice(rawAuth.profile, "manifest.auth.profile", ["none", "bearer", "oauth2"]);
  const scopes = referenceList(rawAuth.scopes, "manifest.auth.scopes");
  if (profile === "none" && scopes.length) invalid("manifest.auth.scopes", "Unauthenticated targets cannot request scopes.");
  let credentialRef: string | undefined;
  if (Object.hasOwn(rawAuth, "credentialRef")) {
    const prefix = `operator-secret/${environment}/${providerKey}/${targetKey}/`;
    if (profile === "none" || typeof rawAuth.credentialRef !== "string"
      || !rawAuth.credentialRef.startsWith(prefix) || !/^v[1-9][0-9]{0,8}$/.test(rawAuth.credentialRef.slice(prefix.length))) {
      invalid("manifest.auth.credentialRef", "Use a versioned operator secret reference scoped to this target.");
    }
    credentialRef = rawAuth.credentialRef;
  } else if (profile !== "none" && !allowUnbound) {
    invalid("manifest.auth.credentialRef", "Bind the target's operator secret reference.");
  }

  const endpoints = unique(list(root.endpoints, "manifest.endpoints", 1, 8, (item, at) => {
    const endpoint = providerObject(item, at, ["key", "origin"]);
    const key = text(endpoint.key, `${at}.key`, FIELD);
    const url = typeof endpoint.origin === "string" && endpoint.origin.length <= 260 && parseProviderOrigin(endpoint.origin);
    if (!url) invalid(`${at}.origin`, "Use a public HTTPS origin without credentials or a path.");
    return { key, origin: url.origin };
  }), "manifest.endpoints", (endpoint) => endpoint.key);

  const operations = unique(list(root.operations, "manifest.operations", 1, 32, (item, at): ProviderOperation => {
    const operation = providerObject(item, at, ["key", "capability", "endpoint", "scopes", "policyRef", "enabled", "rename"]);
    const key = text(operation.key, `${at}.key`, FIELD);
    const capability = readCapability(operation.capability, `${at}.capability`);
    if (adapter.kind === "native" && !rules.nativeSupports(adapter.id, key, capability)) invalid(`${at}.key`, "No reviewed native adapter supports this operation.");
    const policy = rules.resolveCapability?.(capability)?.policyVersion;
    if (!policy) invalid(`${at}.capability.version`, "Unknown qualified capability or version.");
    if (text(operation.policyRef, `${at}.policyRef`, VERSION) !== policy) {
      invalid(`${at}.policyRef`, "Use the policy owned by this capability.");
    }
    const endpoint = text(operation.endpoint, `${at}.endpoint`, FIELD);
    if (!endpoints.some((entry) => entry.key === endpoint)) invalid(`${at}.endpoint`, "Endpoint is not declared.");
    const requestedScopes = referenceList(operation.scopes, `${at}.scopes`);
    const unknownScope = requestedScopes.find((scope) => !scopes.includes(scope));
    if (unknownScope !== undefined) invalid(`${at}.scopes`, "Use a scope declared by the auth profile.");
    if (typeof operation.enabled !== "boolean") invalid(`${at}.enabled`, "Explicitly enable or disable the operation.");
    const rename = list(operation.rename, `${at}.rename`, 0, 16, (entry, field) => {
      const mapping = providerObject(entry, field, ["from", "to"]);
      return { from: text(mapping.from, `${field}.from`, FIELD), to: text(mapping.to, `${field}.to`, FIELD) };
    });
    unique(rename, `${at}.rename`, (mapping) => mapping.from);
    unique(rename, `${at}.rename`, (mapping) => mapping.to);
    if (rename.some(({ from, to }) => [from, to].some((name) => ["constructor", "prototype"].includes(name)))) {
      invalid(`${at}.rename`, "Reserved field name.");
    }
    return { key, capability, endpoint, scopes: requestedScopes, policyRef: policy, enabled: operation.enabled, rename };
  }), "manifest.operations", (operation) => operation.key);

  let tariff: ProviderManifest["tariff"] = "unknown";
  if (root.tariff !== "unknown") {
    const rawTariff = providerObject(root.tariff, "manifest.tariff", ["amountMinor", "currency"]);
    if (typeof rawTariff.currency !== "string" || !currencies.includes(rawTariff.currency)) invalid("manifest.tariff.currency", "Tariff currency must be supported.");
    tariff = { currency: rawTariff.currency, amountMinor: integer(rawTariff.amountMinor, "manifest.tariff.amountMinor", 0, Number.MAX_SAFE_INTEGER) };
  }
  const limits = providerObject(root.limits, "manifest.limits", ["requestsPerMinute", "timeoutMs"]);

  return {
    schemaVersion, sourceVersion, providerKey, targetKey, environment, adapter, regions, currencies,
    auth: { profile, scopes, ...(credentialRef ? { credentialRef } : {}) },
    endpoints, operations, tariff,
    limits: {
      requestsPerMinute: integer(limits.requestsPerMinute, "manifest.limits.requestsPerMinute", 1, 60000),
      timeoutMs: integer(limits.timeoutMs, "manifest.limits.timeoutMs", 1, 60000),
    },
  };
}

export async function validateProviderManifest(value: unknown, rules: ProviderManifestRules, options: {
  allowUnbound?: boolean;
  environment?: AppEnv;
} = {}): Promise<ProviderManifest> {
  const manifest = readProviderManifest(value, rules, options.allowUnbound);
  if (options.environment && manifest.environment !== options.environment) {
    invalid("manifest.environment", "Target environment must match this deployment.");
  }
  const checks = await Promise.all(manifest.endpoints.map(({ origin }) =>
    providerOriginIsPublic(new URL(origin), rules.lookup ?? resolveProviderAddresses)));
  const unsafe = checks.indexOf(false);
  if (unsafe >= 0) invalid(`manifest.endpoints.${unsafe}.origin`, "Endpoint must resolve solely to public addresses.");
  return manifest;
}

export function redactProviderManifest(manifest: ProviderManifest): ProviderManifest {
  return { ...manifest, auth: { profile: manifest.auth.profile, scopes: manifest.auth.scopes } };
}

export function providerManifestDigest(manifest: ProviderManifest): string {
  return createHash("sha256").update(canonicalJsonString(manifest)).digest("hex");
}
