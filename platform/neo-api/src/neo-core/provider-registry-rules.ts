import { COMMERCE_CONVERSATION_PROVIDER_REGISTRATION } from "../commerce/commerce-conversation-provider";
import type { AppDatabase } from "../shared/db";
import type { AppEnv } from "../shared/env";
import {
  CapabilityContractNotFoundError, CapabilityValidationError, capabilityInstant, capabilityReference,
  createProviderCapabilityDirectory, defineProviderCapability,
} from "../shared/platform/domain-capability-contract";
import type { ProviderCapabilityRef, ProviderManifest, ProviderManifestRules, ProviderOperation } from "./provider-manifest";

const native = COMMERCE_CONVERSATION_PROVIDER_REGISTRATION;

// Composition supplies reviewed #499 capabilities. Without it, publication fails closed.
export const providerRegistryRules: ProviderManifestRules = {
  nativeSupports: (id, key) => id === native.commandVersion && Object.hasOwn(native.commands, key),
};

// Platform wiring supplies #499's concrete CapabilityContractNotFoundError when its directory is available.
export function resolvePinnedProviderCapability(
  directory: { pinned(reference: ProviderCapabilityRef): { policyVersion: ProviderCapabilityRef["version"] } },
  ContractNotFoundError: abstract new () => Error,
): NonNullable<ProviderManifestRules["resolveCapability"]> {
  return (reference) => {
    try {
      return directory.pinned(reference);
    } catch (error) {
      if (error instanceof ContractNotFoundError) return undefined;
      throw error;
    }
  };
}

// The fixture is composed in-process with its own isolated database. Manifest input cannot opt in.
export type ProviderLifecycleFixture = Readonly<{
  isolatedDatabase: AppDatabase;
  enabled: boolean;
  /** Ephemeral Ed25519 key for the fixture's signed receipts. Without it, no callback can verify. */
  receiptPrivateKeyPem?: string;
}>;

export function providerLifecycleFixtureFor(db: AppDatabase, environment: AppEnv, fixture?: ProviderLifecycleFixture) {
  return (environment === "local" || environment === "test") && fixture?.isolatedDatabase === db && db.dialect === "postgres"
    ? fixture : undefined;
}

function fixtureFields(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Object.keys(value).length !== fields.length || fields.some((field) => !Object.hasOwn(value, field))) {
    throw new CapabilityValidationError();
  }
  return value as Record<string, unknown>;
}

export const PROVIDER_LIFECYCLE_FIXTURE = {
  adapterVersion: "neo-fixture-provider-v1",
  origin: "https://neo-provider-fixture.invalid",
  operations: {
    calendar_read: {
      policy: defineProviderCapability({
        id: "neo-workspace.calendar_read", version: "neo-fixture-calendar-read-v1",
        ownerDomain: "neo-workspace", policyVersion: "neo-fixture-workspace-policy-v1",
        resultSchemaVersion: "neo-fixture-calendar-result-v1", effect: "read", permissions: ["workspace.read"],
        input(value) {
          const { calendarId } = fixtureFields(value, ["calendarId"]);
          return { calendarId: capabilityReference(calendarId) };
        },
        output(value) {
          const { eventIds } = fixtureFields(value, ["eventIds"]);
          if (!Array.isArray(eventIds) || eventIds.length > 100) throw new CapabilityValidationError();
          return { eventIds: eventIds.map(capabilityReference) };
        },
      }),
      callbackBinding: null,
    },
    reminder_create: {
      policy: defineProviderCapability({
        id: "neo-workspace.reminder_create", version: "neo-fixture-reminder-create-v1",
        ownerDomain: "neo-workspace", policyVersion: "neo-fixture-workspace-policy-v1",
        resultSchemaVersion: "neo-fixture-reminder-result-v1", effect: "consequential", permissions: ["workspace.read"],
        input(value) {
          const { title, dueAt } = fixtureFields(value, ["title", "dueAt"]);
          if (typeof title !== "string" || !title.trim() || title.length > 120) throw new CapabilityValidationError();
          return { title, dueAt: capabilityInstant(dueAt) };
        },
        output(value) {
          const { reminderId } = fixtureFields(value, ["reminderId"]);
          return { reminderId: capabilityReference(reminderId) };
        },
      }),
      callbackBinding: "neo-fixture-reminder-receipt-v1",
    },
  },
} as const;

export type FixtureProviderOperation = keyof typeof PROVIDER_LIFECYCLE_FIXTURE.operations;

export function isFixtureProviderOperation(operation: string): operation is FixtureProviderOperation {
  return Object.hasOwn(PROVIDER_LIFECYCLE_FIXTURE.operations, operation);
}

export function fixtureManifestSupports(manifest: ProviderManifest, operation: ProviderOperation): boolean {
  const fixture = PROVIDER_LIFECYCLE_FIXTURE;
  return manifest.adapter.kind === "native" && manifest.adapter.id === fixture.adapterVersion
    && fixtureOperationMatches(operation.key, operation.capability)
    && operation.policyRef === fixture.operations[operation.key].policy.policyVersion
    && manifest.auth.profile === "none" && !manifest.auth.credentialRef && !manifest.auth.scopes.length
    && !operation.scopes.length && !operation.rename.length
    && manifest.endpoints.find(({ key }) => key === operation.endpoint)?.origin === fixture.origin;
}

function fixtureOperationMatches(operation: string, reference: ProviderCapabilityRef): operation is FixtureProviderOperation {
  if (!isFixtureProviderOperation(operation)) return false;
  const { id, version } = PROVIDER_LIFECYCLE_FIXTURE.operations[operation].policy;
  return reference.id === id && reference.version === version;
}

export function fixtureProviderRegistryRules(): ProviderManifestRules {
  const fixture = PROVIDER_LIFECYCLE_FIXTURE;
  const directory = createProviderCapabilityDirectory(Object.values(fixture.operations).map(({ policy }) => policy));
  return {
    resolveCapability: resolvePinnedProviderCapability(directory, CapabilityContractNotFoundError),
    nativeSupports: (id, operation, capability) => providerRegistryRules.nativeSupports(id, operation, capability)
      || (id === fixture.adapterVersion && fixtureOperationMatches(operation, capability)),
    lookup: async (hostname) => hostname === new URL(fixture.origin).hostname ? ["8.8.8.8"] : [],
  };
}

export const PROVIDER_SELECTION_CHANNEL = "neo_provider_selection";

export async function notifyProviderSelection(db: AppDatabase, environment: AppEnv): Promise<void> {
  try {
    await db.queryOne("SELECT pg_notify($1, current_schema() || ':' || $2)", [PROVIDER_SELECTION_CHANNEL, environment]);
  } catch {
    // Independent readers still refresh within the polling bound.
  }
}
