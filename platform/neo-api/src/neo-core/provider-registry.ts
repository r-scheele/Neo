import { randomUUID } from "node:crypto";
import { adminSessionContext } from "../commerce/admin-auth";
import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import type { AppEnv } from "../shared/env";
import { canonicalJsonString } from "./application-definition";
import {
  providerManifestDigest, ProviderManifestError, redactProviderManifest, validateProviderManifest,
  type ProviderCapabilityRef, type ProviderManifest, type ProviderManifestRules,
} from "./provider-manifest";
import {
  isFixtureProviderOperation, notifyProviderSelection, PROVIDER_LIFECYCLE_FIXTURE, PROVIDER_SELECTION_CHANNEL,
  providerLifecycleFixtureFor, providerRegistryRules, type FixtureProviderOperation, type ProviderLifecycleFixture,
} from "./provider-registry-rules";
import { fixtureCertificationScope, readFixtureProviderCertification } from "../shared/provider-certification";
import { type ManagedOutboxClaimFilter, drainManagedOutbox, MANAGED_REGISTRY_COMMANDS } from "../shared/durable-queue";
import { NeoTenantIsolationError, resolveNeoCoreTenantContext } from "./tenant-isolation";

export const PROVIDER_MANIFEST_SOURCES = ["direct", "import", "ai"] as const;
export const PROVIDER_CHANGE_REASONS = ["configuration", "correction", "migration", "compatibility", "credential_rotation"] as const;
type Source = typeof PROVIDER_MANIFEST_SOURCES[number];
type Reason = typeof PROVIDER_CHANGE_REASONS[number];
type Operator = { cookie?: string; secret?: string };
type Target = {
  id: string; provider_id: string; generation: number; draft_manifest: ProviderManifest | null;
  draft_digest: string | null; draft_source: Source | null;
};
type Revision = {
  id: string; target_id: string; revision: number; source: Source;
  manifest: ProviderManifest; published_at: string; reason: Reason; changed_fields: string[]; previous_revision_id: string | null;
};
const entityType = "neo_provider_target";
const revisionEntityType = "neo_provider_revision";
const STEP_UP_WINDOW_MS = 15 * 60 * 1000;

function requirePublicationStepUp(stepUpAt: string) {
  const age = Date.now() - Date.parse(stepUpAt);
  if (!Number.isFinite(age) || age < 0 || age > STEP_UP_WINDOW_MS) {
    throw new ProviderRegistryError("forbidden", "Step up again before publishing a provider revision.");
  }
}

export class ProviderRegistryError extends Error {
  constructor(readonly code: "forbidden" | "not_found" | "conflict", message: string, readonly denial?: LifecycleDenial) { super(message); }
}

async function requireOperator(db: AppDatabase, operator: Operator, lock = false) {
  let session = await adminSessionContext(db, operator.cookie, operator.secret);
  if (lock && session?.role === "super_admin") {
    await db.queryOne("SELECT id FROM users WHERE id = $1 FOR SHARE", [session.user.id]);
    await db.queryOne("SELECT id FROM admin_sessions WHERE id = $1 FOR SHARE", [session.session.id]);
    session = await adminSessionContext(db, operator.cookie, operator.secret);
  }
  if (session?.role !== "super_admin" || session.session.role !== "super_admin") {
    throw new ProviderRegistryError("forbidden", "A current super admin session is required.");
  }
  return session;
}

function reasonCode(reason: Reason): Reason {
  if (!PROVIDER_CHANGE_REASONS.includes(reason)) throw new ProviderManifestError("reason", "Choose a change reason.");
  return reason;
}

function draftView(target: Target) {
  const manifest = target.draft_manifest && redactProviderManifest(target.draft_manifest);
  return {
    providerId: target.provider_id, targetId: target.id, generation: target.generation,
    digest: manifest && providerManifestDigest(manifest), manifest, source: target.draft_source,
    credentialBound: Boolean(target.draft_manifest?.auth.credentialRef),
  };
}

function revisionView(row: Revision) {
  const manifest = redactProviderManifest(row.manifest);
  return {
    revisionId: row.id, targetId: row.target_id, revision: row.revision,
    source: row.source, digest: providerManifestDigest(manifest), manifest, publishedAt: row.published_at,
    reason: row.reason, changedFields: row.changed_fields, previousRevisionId: row.previous_revision_id,
  };
}

function requireTarget(target: Target | undefined): Target {
  if (!target) throw new ProviderRegistryError("not_found", "Provider target not found.");
  return target;
}

async function getDraft(db: AppDatabase, targetId: string, environment: AppEnv, lock = false) {
  return requireTarget(await db.queryOne<Target>(
    `SELECT * FROM neo_provider_targets WHERE id = $1 AND environment = $2 ${lock ? "FOR UPDATE" : ""}`, [targetId, environment]));
}

function stale(): never {
  throw new ProviderRegistryError("conflict", "The draft changed. Review the current generation before retrying.");
}

function changedFields(before: ProviderManifest | null, after: ProviderManifest) {
  return (Object.keys(after) as Array<keyof ProviderManifest>).filter((key) =>
    !before || canonicalJsonString(before[key]) !== canonicalJsonString(after[key])).sort();
}

function originChanges(before: ProviderManifest | undefined, after: ProviderManifest | null) {
  if (!after) return [];
  const previous = new Map(before?.endpoints.map(({ key, origin }) => [key, origin]));
  const proposed = new Map(after.endpoints.map(({ key, origin }) => [key, origin]));
  return [...new Set([...previous.keys(), ...proposed.keys()])].sort().flatMap((key) => {
    const from = previous.get(key) ?? null;
    const to = proposed.get(key) ?? null;
    return from === to ? [] : [{ key, from, to }];
  });
}

export function createProviderRegistry(db: AppDatabase, environment: AppEnv, rules = providerRegistryRules, fixture?: ProviderLifecycleFixture) {
  async function validate(manifest: unknown, source: Source) {
    if (!PROVIDER_MANIFEST_SOURCES.includes(source)) throw new ProviderManifestError("source", "Unknown manifest source.");
    return await validateProviderManifest(manifest, rules, { environment, allowUnbound: source === "import" });
  }

  return {
    ...createProviderLifecycle(db, environment, fixture),
    async authorize(operator: Operator) {
      return await requireOperator(db, operator);
    },

    async list(operator: Operator) {
      await requireOperator(db, operator);
      return await db.query(`
        SELECT target.id AS "targetId", definition.id AS "providerId",
          definition.provider_key AS "providerKey", target.target_key AS "targetKey", target.generation
        FROM neo_provider_targets target JOIN neo_provider_definitions definition ON definition.id = target.provider_id
        WHERE target.environment = $1 ORDER BY definition.provider_key, target.target_key`, [environment]);
    },

    async validate(operator: Operator, manifest: unknown, source: Source) {
      await requireOperator(db, operator);
      const checked = await validate(manifest, source);
      return { manifest: redactProviderManifest(checked), credentialBound: Boolean(checked.auth.credentialRef) };
    },

    async saveDraft(operator: Operator, input: { manifest: unknown; source: Source; reason: Reason; expectedGeneration: number }) {
      await requireOperator(db, operator);
      const reason = reasonCode(input.reason);
      const manifest = await validate(input.manifest, input.source);
      const digest = providerManifestDigest(manifest);
      const publicDigest = providerManifestDigest(redactProviderManifest(manifest));
      return await db.transaction(async (tx) => {
        const actor = await requireOperator(tx, operator, true);
        await tx.execute("INSERT INTO neo_provider_definitions (provider_key) VALUES ($1) ON CONFLICT DO NOTHING", [manifest.providerKey]);
        const provider = await tx.queryOne<{ id: string }>(
          "SELECT id FROM neo_provider_definitions WHERE provider_key = $1", [manifest.providerKey]);
        if (!provider) throw new Error("Provider identity insert failed.");
        await tx.execute(`INSERT INTO neo_provider_targets (provider_id, target_key, environment)
          VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [provider.id, manifest.targetKey, environment]);
        const target = requireTarget(await tx.queryOne<Target>(`SELECT * FROM neo_provider_targets
          WHERE provider_id = $1 AND target_key = $2 AND environment = $3 FOR UPDATE`, [provider.id, manifest.targetKey, environment]));
        const previous = draftView(target);
        if (input.source === "import" && (target.draft_digest === digest ||
          (!manifest.auth.credentialRef && previous.digest === publicDigest))) return previous;
        if (target.generation !== input.expectedGeneration) stale();
        if (target.draft_digest === digest) return previous;
        const saved = requireTarget(await tx.queryOne<Target>(`UPDATE neo_provider_targets
          SET generation = generation + 1, draft_manifest = $2, draft_digest = $3, draft_source = $4
          WHERE id = $1 RETURNING *`, [target.id, canonicalJsonString(manifest), digest, input.source]));
        await insertAuditLogAsync(tx, {
          actor: { actorType: "admin", actorId: actor.user.id }, action: "provider_registry.draft_saved",
          entityType, entityId: target.id, before: { generation: previous.generation, digest: previous.digest },
          after: { generation: saved.generation, digest: publicDigest, reason, source: input.source, fields: changedFields(target.draft_manifest, manifest) },
        });
        return draftView(saved);
      });
    },

    async publish(operator: Operator, input: { targetId: string; expectedGeneration: number; expectedDigest: string; reason: Reason }) {
      const session = await requireOperator(db, operator);
      requirePublicationStepUp(session.session.stepUpAt);
      const reason = reasonCode(input.reason);
      const draft = await getDraft(db, input.targetId, environment);
      if (draft.generation !== input.expectedGeneration || draftView(draft).digest !== input.expectedDigest) stale();
      const manifest = await validateProviderManifest(draft.draft_manifest, rules, { environment });
      const digest = providerManifestDigest(manifest);
      return await db.transaction(async (tx) => {
        const actor = await requireOperator(tx, operator, true);
        requirePublicationStepUp(actor.session.stepUpAt);
        const current = await getDraft(tx, input.targetId, environment, true);
        if (current.generation !== draft.generation || current.draft_digest !== digest) stale();
        const latest = await tx.queryOne<Revision & { digest: string }>(
          "SELECT * FROM neo_provider_revisions WHERE target_id = $1 ORDER BY revision DESC LIMIT 1", [current.id]);
        if (latest?.digest === digest) throw new ProviderRegistryError("conflict", "This draft is already published.");
        const row = await tx.queryOne<Revision>(`INSERT INTO neo_provider_revisions
          (target_id, revision, source, schema_version, digest, manifest, reason, changed_fields, previous_revision_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [current.id, (latest?.revision ?? 0) + 1, current.draft_source, manifest.schemaVersion, digest,
          canonicalJsonString(manifest), reason, JSON.stringify(changedFields(latest?.manifest ?? null, manifest)), latest?.id ?? null]);
        if (!row) throw new Error("Provider revision insert failed.");
        await tx.execute("UPDATE neo_provider_targets SET generation = generation + 1 WHERE id = $1", [current.id]);
        await insertAuditLogAsync(tx, {
          actor: { actorType: "admin", actorId: actor.user.id }, action: "provider_registry.published",
          entityType: revisionEntityType, entityId: row.id, before: null, after: null,
        });
        return { ...revisionView(row), generation: current.generation + 1 };
      });
    },

    async exportManifest(operator: Operator, targetId: string, revisionId?: string) {
      await requireOperator(db, operator);
      const target = await getDraft(db, targetId, environment);
      const manifest = revisionId
        ? (await db.queryOne<Revision>("SELECT manifest FROM neo_provider_revisions WHERE target_id = $1 AND id = $2", [targetId, revisionId]))?.manifest
        : target.draft_manifest;
      if (!manifest) throw new ProviderRegistryError("not_found", "Provider manifest not found.");
      return redactProviderManifest(manifest);
    },

    async inspect(operator: Operator, targetId: string) {
      await requireOperator(db, operator);
      const target = await getDraft(db, targetId, environment);
      const revisions = await db.query<Revision>(
        "SELECT * FROM neo_provider_revisions WHERE target_id = $1 ORDER BY revision DESC", [targetId]);
      const history = await db.query(`
        SELECT id, actor_id, action, entity_id, before_snapshot, after_snapshot, created_at FROM audit_logs
        WHERE (entity_type = $2 AND entity_id = $1)
          OR (entity_type = $3 AND entity_id IN (SELECT id FROM neo_provider_revisions WHERE target_id = $1))
        ORDER BY created_at, id`, [targetId, entityType, revisionEntityType]);
      return { draft: draftView(target), originChanges: originChanges(revisions[0]?.manifest, target.draft_manifest),
        revisions: revisions.map(revisionView), history };
    },
  };
}

// Publication discovers configuration candidates. #501 checks activation and eligibility before dispatch.
export async function discoverPublishedProviderCandidates(db: AppDatabase, input: {
  environment: AppEnv; region: string; currency: string; capability: ProviderCapabilityRef;
}, rules: ProviderManifestRules = providerRegistryRules) {
  const policyVersion = rules.resolveCapability?.(input.capability)?.policyVersion;
  if (!policyVersion) return [];
  const rows = await db.query<Revision & { provider_id: string }>(`
    SELECT revision.*, target.provider_id
    FROM neo_provider_targets target
    CROSS JOIN LATERAL (
      SELECT * FROM neo_provider_revisions WHERE target_id = target.id ORDER BY revision DESC LIMIT 1
    ) revision
    WHERE target.environment = $1 AND revision.manifest->'regions' ? $2 AND revision.manifest->'currencies' ? $3
      AND revision.manifest->'operations' @> $4::jsonb
    ORDER BY target.id`,
  [input.environment, input.region, input.currency, JSON.stringify([{ capability: input.capability, policyRef: policyVersion, enabled: true }])]);
  return rows.map((row) => {
    const { manifest, ...revision } = revisionView(row);
    const { operations, ...configuration } = manifest;
    return {
      ...revision, providerId: row.provider_id, manifest: configuration,
      operations: operations.filter(({ capability, policyRef, enabled }) =>
        enabled && policyRef === policyVersion && capability.id === input.capability.id && capability.version === input.capability.version),
    };
  });
}

// Trusted runtime callers may read a pinned revision's reference. They resolve credentials through the secret service.
export async function loadPublishedProviderRevision(db: AppDatabase, input: { revisionId: string; environment: AppEnv }) {
  return await db.queryOne<Revision & { digest: string; provider_id: string }>(`
    SELECT revision.*, target.provider_id FROM neo_provider_revisions revision
    JOIN neo_provider_targets target ON target.id = revision.target_id
    WHERE revision.id = $1 AND target.environment = $2`, [input.revisionId, input.environment]);
}

export async function resolveProviderTargetForConnection(db: AppDatabase, input: { actorUserId: string; workspaceId: string; connectionId: string }) {
  const context = await resolveNeoCoreTenantContext(db, {
    actorUserId: input.actorUserId, workspaceId: input.workspaceId, permission: "workspace.read",
  });
  return await db.queryOne<{ providerId: string; targetId: string }>(`
    SELECT definition.id AS "providerId", target.id AS "targetId"
    FROM neo_external_connections connection
    JOIN neo_workspaces workspace ON workspace.id = connection.workspace_id
    JOIN neo_provider_targets target ON target.id = connection.registry_target_id AND target.environment = workspace.environment
    JOIN neo_provider_definitions definition ON definition.id = target.provider_id AND definition.provider_key = connection.provider
    WHERE connection.workspace_id = $1 AND connection.id = $2 AND connection.status = 'active' AND workspace.status = 'active'`, [context.workspaceId, input.connectionId]);
}

export const PROVIDER_LIFECYCLE_ACTIONS = [
  "activate", "resume", "suspend", "revoke", "retire", "remove", "rollback", "disable_operation", "enable_operation",
] as const;
export const PROVIDER_LIFECYCLE_REASONS = ["reviewed_release", "maintenance", "incident", "policy_change", "decommission", "rollback"] as const;

type LifecycleAction = typeof PROVIDER_LIFECYCLE_ACTIONS[number];
type LifecycleReason = typeof PROVIDER_LIFECYCLE_REASONS[number];
export type LifecycleDenial = "operator_required" | "csrf" | "invalid_transition" | "step_up_required" | "stale_generation"
  | "fixture_unavailable" | "revision_ineligible" | "target_not_found";

export type ProviderLifecycleTransition = {
  targetId: string;
  expectedGeneration: number;
  action: LifecycleAction;
  reason: LifecycleReason;
  revisionId?: string;
  expectedSelectedRevisionId?: string;
  operation?: FixtureProviderOperation;
  allowContinuation?: boolean;
};

type LifecycleState = "inactive" | "active" | "suspended" | "revoked" | "retired";
type LifecycleTarget = {
  id: string; lifecycle_state: LifecycleState; lifecycle_generation: number; selected_revision_id: string | null;
  revocation_fence: number; allow_continuation: boolean;
  health_ready: boolean; health_observed_at: string | null; health_expires_at: string | null;
};
type LifecycleEnvironment = { selection_generation: number; admission_stopped: boolean };
type LifecycleRevision = { id: string; digest: string; manifest: ProviderManifest };
type OperationStatus = {
  operation: FixtureProviderOperation; eligible: boolean; reason: string; certificationExpiresAt?: string;
};
const lifecycleAuditAction = "provider_registry.lifecycle_transition";
const environmentEntityType = "neo_provider_lifecycle_environment";
const selectionPollMs = 30_000;

function requireLifecycleStepUp(stepUpAt: string) {
  const age = Date.now() - Date.parse(stepUpAt);
  if (!Number.isFinite(age) || age < 0 || age > STEP_UP_WINDOW_MS) {
    throw new ProviderRegistryError("forbidden", "Step up again before changing provider lifecycle.", "step_up_required");
  }
}

function lifecycleConflict(denial: LifecycleDenial): never {
  throw new ProviderRegistryError("conflict", "The provider lifecycle change could not be applied.", denial);
}

function lifecycleView(target: LifecycleTarget) {
  return {
    state: target.lifecycle_state, generation: target.lifecycle_generation,
    revisionId: target.selected_revision_id, fence: target.revocation_fence, allowContinuation: target.allow_continuation,
  };
}

async function readLifecycleEnvironment(db: AppDatabase, environment: AppEnv, lock?: "SHARE" | "UPDATE") {
  const row = await db.queryOne<LifecycleEnvironment>(
    `SELECT selection_generation, admission_stopped FROM neo_provider_lifecycle_environments
     WHERE environment = $1 ${lock ? `FOR ${lock}` : ""}`, [environment]);
  if (!row) throw new Error("Provider lifecycle environment is unavailable.");
  return row;
}

async function readLifecycleTarget(db: AppDatabase, environment: AppEnv, targetId: string, lock: "SHARE" | "UPDATE") {
  const target = await db.queryOne<LifecycleTarget>(
    `SELECT id, lifecycle_state, lifecycle_generation, selected_revision_id, revocation_fence, allow_continuation,
      health_ready, health_observed_at, health_expires_at
     FROM neo_provider_targets WHERE id = $1 AND environment = $2 FOR ${lock}`, [targetId, environment]);
  if (!target) throw new ProviderRegistryError("not_found", "Provider target not found.", "target_not_found");
  return target;
}

async function readLifecycleRevision(db: AppDatabase, targetId: string, revisionId: string | null) {
  return revisionId ? await db.queryOne<LifecycleRevision>(
    "SELECT id, digest, manifest FROM neo_provider_revisions WHERE target_id = $1 AND id = $2", [targetId, revisionId]) : undefined;
}

function lifecycleOperationKeys() {
  return Object.keys(PROVIDER_LIFECYCLE_FIXTURE.operations).filter(isFixtureProviderOperation);
}

async function lifecycleOperations(db: AppDatabase, input: {
  environment: AppEnv; target: LifecycleTarget; revision: LifecycleRevision | undefined;
  processEnabled: boolean; admissionStopped: boolean; now: string; ignoreDeny?: FixtureProviderOperation;
}): Promise<OperationStatus[]> {
  const { environment, target, revision, now } = input;
  const denies = revision ? await db.query<{ operation_key: string }>(
    "SELECT operation_key FROM neo_provider_operation_denies WHERE target_id = $1", [target.id]) : [];
  return await Promise.all(lifecycleOperationKeys().map(async (operation) => {
    const denied = (reason: string): OperationStatus => ({ operation, eligible: false, reason });
    if (!input.processEnabled) return denied("fixture_unavailable");
    if (input.admissionStopped) return denied("admission_stopped");
    if (denies.some(({ operation_key }) => operation_key === operation) && operation !== input.ignoreDeny) return denied("operation_denied");
    if (!revision) return denied("revision_unselected");
    if (revision.manifest.environment !== environment) return denied("operation_unsupported");
    const scope = fixtureCertificationScope({
      targetId: target.id, revisionId: revision.id, digest: revision.digest, fence: target.revocation_fence, manifest: revision.manifest,
    }, operation);
    if (!scope) return denied("operation_unsupported");
    if (!revision.manifest.operations.find(({ key }) => key === operation)?.enabled) return denied("operation_disabled");
    if (!target.health_ready || !target.health_observed_at || !target.health_expires_at
      || Date.parse(target.health_observed_at) > Date.parse(now) || Date.parse(target.health_expires_at) <= Date.parse(now)) return denied("health_unavailable");
    const certificate = await readFixtureProviderCertification(db, scope, now);
    if (certificate.reason !== "certified") return denied(certificate.reason);
    return { operation, eligible: true, reason: "eligible", certificationExpiresAt: certificate.expiresAt };
  }));
}

function exposedOperations(target: LifecycleTarget, operations: OperationStatus[]) {
  return target.lifecycle_state === "active" ? operations : operations.map((status) => !status.eligible ? status : ({
    operation: status.operation, eligible: false, reason: `target_${target.lifecycle_state}`,
  }));
}

function validateLifecycleTransition(input: ProviderLifecycleTransition) {
  const requiresRevision = ["activate", "resume", "rollback", "enable_operation"].includes(input.action);
  const requiresOperation = input.action === "disable_operation" || input.action === "enable_operation";
  if (!PROVIDER_LIFECYCLE_ACTIONS.includes(input.action) || !PROVIDER_LIFECYCLE_REASONS.includes(input.reason)
    || !Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 0 || input.expectedGeneration >= 2147483647
    || requiresRevision !== Boolean(input.revisionId)
    || (input.action === "rollback") !== Boolean(input.expectedSelectedRevisionId)
    || requiresOperation !== Boolean(input.operation) || (input.operation && !isFixtureProviderOperation(input.operation))
    || (input.allowContinuation !== undefined && (input.action !== "suspend" || typeof input.allowContinuation !== "boolean"))) {
    throw new ProviderManifestError("body", "Invalid provider lifecycle transition.");
  }
}

export function createProviderLifecycle(db: AppDatabase, environment: AppEnv, fixture?: ProviderLifecycleFixture, clock = () => new Date()) {
  const trusted = providerLifecycleFixtureFor(db, environment, fixture);
  const processEnabled = () => trusted?.enabled === true;

  return {
    async status(operator: Operator, targetId: string) {
      await requireOperator(db, operator);
      return await db.transaction(async (tx) => {
        const state = await readLifecycleEnvironment(tx, environment, "SHARE");
        const target = await readLifecycleTarget(tx, environment, targetId, "SHARE");
        const revision = await readLifecycleRevision(tx, targetId, target.selected_revision_id);
        const operations = await lifecycleOperations(tx, {
          environment, target, revision, processEnabled: processEnabled(), admissionStopped: state.admission_stopped, now: clock().toISOString(),
        });
        return {
          targetId, ...lifecycleView(target), admissionStopped: state.admission_stopped, selectionGeneration: state.selection_generation,
          health: { ready: target.health_ready, observedAt: target.health_observed_at, expiresAt: target.health_expires_at },
          operations: exposedOperations(target, operations),
        };
      });
    },

    async auditLifecycleDenial(operator: Operator, targetId: string, denial: LifecycleDenial, authenticatedActorId?: string) {
      const actorId = authenticatedActorId ?? (await adminSessionContext(db, operator.cookie, operator.secret))?.user.id;
      if (!actorId) return;
      const target = await db.queryOne("SELECT id FROM neo_provider_targets WHERE id = $1 AND environment = $2", [targetId, environment]);
      await insertAuditLogAsync(db, {
        actor: { actorType: "admin", actorId }, action: "provider_registry.lifecycle_denied",
        entityType: target ? entityType : environmentEntityType, entityId: target ? targetId : environment,
        before: null, after: { code: denial },
      });
    },

    async transition(operator: Operator, input: ProviderLifecycleTransition) {
      validateLifecycleTransition(input);
      const next = await db.transaction(async (tx) => {
        const actor = await requireOperator(tx, operator, true);
        requireLifecycleStepUp(actor.session.stepUpAt);
        if (!trusted) throw new ProviderRegistryError("forbidden", "Fixture lifecycle is unavailable.", "fixture_unavailable");
        const envState = await readLifecycleEnvironment(tx, environment, "UPDATE");
        const current = await readLifecycleTarget(tx, environment, input.targetId, "UPDATE");
        if (current.lifecycle_generation !== input.expectedGeneration
          || (input.action === "rollback" && current.selected_revision_id !== input.expectedSelectedRevisionId)) lifecycleConflict("stale_generation");
        if (current.lifecycle_state === "retired") lifecycleConflict("invalid_transition");

        const before = lifecycleView(current);
        const next = { ...before, generation: before.generation + 1 };
        const { action, reason, operation, revisionId } = input;
        if (action === "activate" || action === "resume" || action === "rollback" || action === "enable_operation") {
          if ((action === "activate" && before.state !== "inactive" && before.state !== "active")
            || (action === "resume" && before.state !== "suspended" && before.state !== "revoked")
            || (action === "rollback" && before.state !== "active" && before.state !== "suspended")) lifecycleConflict("invalid_transition");
          if (action === "rollback") {
            const prior = await tx.queryOne(`
              SELECT 1 FROM audit_logs WHERE entity_type = $1 AND entity_id = $2 AND action = $3
                AND after_snapshot::jsonb->>'state' = 'active' AND after_snapshot::jsonb->>'revisionId' = $4 LIMIT 1`,
              [entityType, current.id, lifecycleAuditAction, revisionId]);
            if (!prior || revisionId === before.revisionId) lifecycleConflict("revision_ineligible");
          }
          const proposed = await readLifecycleRevision(tx, current.id, revisionId!);
          const eligibility = await lifecycleOperations(tx, {
            environment, target: current, revision: proposed, processEnabled: processEnabled(),
            admissionStopped: envState.admission_stopped, now: clock().toISOString(), ignoreDeny: action === "enable_operation" ? operation : undefined,
          });
          if (!proposed || !eligibility.some((status) => status.eligible && (action !== "enable_operation" || status.operation === operation))) {
            lifecycleConflict("revision_ineligible");
          }
          if (action === "enable_operation") {
            await tx.execute("DELETE FROM neo_provider_operation_denies WHERE target_id = $1 AND operation_key = $2", [current.id, operation]);
          } else {
            next.revisionId = proposed.id;
            if (action !== "rollback") {
              next.state = "active";
              next.allowContinuation = false;
            }
          }
        } else if (action === "disable_operation") {
          await tx.execute(`INSERT INTO neo_provider_operation_denies (target_id, operation_key)
            VALUES ($1, $2) ON CONFLICT DO NOTHING`, [current.id, operation]);
        } else if (action === "suspend") {
          if (before.state !== "active" && before.state !== "suspended") lifecycleConflict("invalid_transition");
          next.state = "suspended";
          next.allowContinuation = input.allowContinuation === true;
        } else {
          next.state = action === "revoke" ? "revoked" : "retired";
          next.allowContinuation = false;
          next.fence += 1;
          if (next.state === "retired") next.revisionId = null;
        }

        await tx.execute(`UPDATE neo_provider_targets SET lifecycle_state = $2, lifecycle_generation = $3,
          selected_revision_id = $4, revocation_fence = $5, allow_continuation = $6 WHERE id = $1`,
        [current.id, next.state, next.generation, next.revisionId, next.fence, next.allowContinuation]);
        await tx.execute("UPDATE neo_provider_lifecycle_environments SET selection_generation = selection_generation + 1 WHERE environment = $1", [environment]);
        await insertAuditLogAsync(tx, {
          actor: { actorType: "admin", actorId: actor.user.id }, action: lifecycleAuditAction,
          entityType, entityId: current.id, before, after: { ...next, action, reason, ...(operation ? { operation } : {}) },
        });
        return next;
      }, { requireTopLevel: true });
      await notifyProviderSelection(db, environment);
      return { targetId: input.targetId, ...next };
    },

    async setAdmissionStop(operator: Operator, input: { stopped: boolean; expectedGeneration: number; reason: LifecycleReason }) {
      if (typeof input.stopped !== "boolean" || !PROVIDER_LIFECYCLE_REASONS.includes(input.reason)) {
        throw new ProviderManifestError("body", "Invalid provider admission change.");
      }
      const result = await db.transaction(async (tx) => {
        const actor = await requireOperator(tx, operator, true);
        requireLifecycleStepUp(actor.session.stepUpAt);
        if (!trusted || (!input.stopped && !processEnabled())) {
          throw new ProviderRegistryError("forbidden", "Fixture lifecycle is unavailable.", "fixture_unavailable");
        }
        const previous = await readLifecycleEnvironment(tx, environment, "UPDATE");
        if (previous.selection_generation !== input.expectedGeneration) lifecycleConflict("stale_generation");
        const generation = previous.selection_generation + 1;
        await tx.execute(`UPDATE neo_provider_lifecycle_environments SET admission_stopped = $2, selection_generation = $3
          WHERE environment = $1`, [environment, input.stopped, generation]);
        await insertAuditLogAsync(tx, {
          actor: { actorType: "admin", actorId: actor.user.id }, action: "provider_registry.admission_changed",
          entityType: environmentEntityType, entityId: environment,
          before: { stopped: previous.admission_stopped, generation: previous.selection_generation },
          after: { stopped: input.stopped, generation, reason: input.reason },
        });
        return { stopped: input.stopped, generation };
      }, { requireTopLevel: true });
      await notifyProviderSelection(db, environment);
      return result;
    },
  };
}

export type ProviderSelectionScope = {
  actorUserId: string; workspaceId: string; targetId: string; operation: FixtureProviderOperation;
};

type Selection = {
  targetId: string; revisionId: string; operation: FixtureProviderOperation; fence: number; selectionGeneration: number;
};

export function createProviderSelectionResolver(db: AppDatabase, environment: AppEnv, options: {
  fixture?: ProviderLifecycleFixture;
  authorizeGrant: (db: AppDatabase, scope: ProviderSelectionScope) => Promise<boolean>;
  clock?: () => Date;
}) {
  const fixture = providerLifecycleFixtureFor(db, environment, options.fixture);
  const clock = options.clock ?? (() => new Date());
  const cache = new Map<string, { selections: Selection[]; expiresAt: number }>();
  let cacheEpoch = 0;
  function invalidate() {
    cacheEpoch += 1;
    cache.clear();
  }

  async function refresh(targetId: string, now: Date) {
    const before = cacheEpoch;
    const entry = await db.transaction(async (tx) => {
      const state = await readLifecycleEnvironment(tx, environment, "SHARE");
      const target = await readLifecycleTarget(tx, environment, targetId, "SHARE");
      const selections: Selection[] = [];
      let expiresAt = now.getTime() + selectionPollMs;
      if (!state.admission_stopped && fixture?.enabled && target.lifecycle_state === "active" && target.selected_revision_id) {
        const revision = await readLifecycleRevision(tx, targetId, target.selected_revision_id);
        const operations = await lifecycleOperations(tx, {
          environment, target, revision, processEnabled: true, admissionStopped: false, now: now.toISOString(),
        });
        for (const status of operations) {
          if (!status.eligible) continue;
          expiresAt = Math.min(expiresAt, Date.parse(target.health_expires_at!), Date.parse(status.certificationExpiresAt!));
          selections.push({
            targetId, revisionId: target.selected_revision_id, operation: status.operation,
            fence: target.revocation_fence, selectionGeneration: state.selection_generation,
          });
        }
      }
      return { expiresAt, selections };
    });
    if (before !== cacheEpoch || clock().getTime() >= entry.expiresAt) return undefined;
    cache.set(targetId, entry);
    return entry;
  }

  return {
    // The runtime owns this resource. Polling is also used if LISTEN is unavailable or disconnected.
    async start(): Promise<() => Promise<void>> {
      if (!fixture?.enabled) return async () => undefined;
      const pool = db.openTelemetryPool?.();
      let close = async () => {};
      if (pool) {
        let release = () => {};
        try {
          const client = await pool.connect();
          let released = false;
          release = () => {
            if (released) return;
            released = true;
            client.release(true);
          };
          client.once("error", () => {
            invalidate();
            release();
          });
          const { rows } = await client.query<{ scope: string }>("SELECT current_schema() || ':' || $1 AS scope", [environment]);
          client.on("notification", (event) => {
            if (event.channel === PROVIDER_SELECTION_CHANNEL && event.payload === rows[0]?.scope) invalidate();
          });
          await client.query(`LISTEN ${PROVIDER_SELECTION_CHANNEL}`);
          close = async () => {
            release();
            await pool.end();
          };
        } catch {
          release();
          await pool.end();
        }
      }
      invalidate();
      try {
        const targets = await db.query<{ id: string }>(
          "SELECT id FROM neo_provider_targets WHERE environment = $1 AND lifecycle_state = 'active'", [environment]);
        for (const target of targets) await refresh(target.id, clock());
      } catch {
        invalidate();
      }
      return close;
    },

    async select(scope: Omit<ProviderSelectionScope, "operation"> & { operation: string }): Promise<Selection | undefined> {
      const { operation } = scope;
      if (!fixture?.enabled || !isFixtureProviderOperation(operation)) return undefined;
      try {
        const tenant = await resolveNeoCoreTenantContext(db, {
          actorUserId: scope.actorUserId, workspaceId: scope.workspaceId, permission: "workspace.read",
        });
        if (tenant.environment !== environment || !await options.authorizeGrant(db, { ...scope, operation })
          || (await readLifecycleEnvironment(db, environment)).admission_stopped) return undefined;
        const now = clock();
        const cached = cache.get(scope.targetId);
        const entry = cached && now.getTime() < cached.expiresAt ? cached
          : await refresh(scope.targetId, now) ?? await refresh(scope.targetId, clock());
        return entry?.selections.find((selection) => selection.operation === operation);
      } catch (error) {
        if (error instanceof NeoTenantIsolationError || error instanceof ProviderRegistryError) return undefined;
        invalidate();
        throw error;
      }
    },
  };
}

/** Environment-permit claim filter for the reviewed fixture's managed reminder. */
export function managedOutboxClaimFilter(
  db: AppDatabase, environment: AppEnv, fixture?: ProviderLifecycleFixture,
): ManagedOutboxClaimFilter {
  const trusted = providerLifecycleFixtureFor(db, environment, fixture);
  return {
    match: MANAGED_REGISTRY_COMMANDS,
    permitted: async (transaction) => {
      if (!trusted || trusted.enabled !== true) return false;
      return (await readLifecycleEnvironment(transaction, environment, "SHARE")).admission_stopped === false;
    },
  };
}

/** Stop-and-drain for the fixture's managed commands. Run by fence-aware workers while claims are refused. */
export async function drainManagedProviderCommands(
  db: AppDatabase, environment: AppEnv, fixture: ProviderLifecycleFixture | undefined, clock = () => new Date().toISOString(),
) {
  const trusted = providerLifecycleFixtureFor(db, environment, fixture);
  return await drainManagedOutbox(db, {
    match: MANAGED_REGISTRY_COMMANDS,
    now: clock(),
    mode: async (transaction) => {
      if (!trusted) return { drain: false, cancelUnsent: false };
      const stopped = (await readLifecycleEnvironment(transaction, environment, "SHARE")).admission_stopped;
      return { drain: stopped || trusted.enabled !== true, cancelUnsent: stopped };
    },
  });
}

export type ManagedStartAuthority = {
  targetId: string; revisionId: string; operation: FixtureProviderOperation; fence: number;
};
export type ManagedStartDenial =
  | "fixture_unavailable" | "admission_stopped" | "grant_denied" | "target_not_startable"
  | "selection_changed" | "fence_changed" | "operation_not_eligible" | "command_changed";
export type ManagedStartCheck =
  | { permitted: true; selectionGeneration: number; evidenceExpiresAt: string }
  | { permitted: false; denial: ManagedStartDenial };

/**
 * Re-reads current lifecycle authority for a pinned managed start under the documented lock order:
 * environment stop (shared), caller-owned workspace/grant authority, target lifecycle (shared), then exact evidence.
 * Callers run this inside their top-level start guard transaction before any outbox lock.
 */
export async function checkManagedStartAuthority(
  transaction: AppDatabase, environment: AppEnv,
  input: {
    processEnabled: boolean; authority: ManagedStartAuthority;
    /** A function is sampled after every lock is held, so a lock wait cannot keep expired health or evidence alive. */
    now: string | (() => string);
    continuation?: boolean; lockAuthority: (transaction: AppDatabase) => Promise<boolean>;
  },
): Promise<ManagedStartCheck> {
  const state = await readLifecycleEnvironment(transaction, environment, "SHARE");
  if (!input.processEnabled) return { permitted: false, denial: "fixture_unavailable" };
  if (state.admission_stopped) return { permitted: false, denial: "admission_stopped" };
  if (!await input.lockAuthority(transaction)) return { permitted: false, denial: "grant_denied" };
  let target: LifecycleTarget;
  try {
    target = await readLifecycleTarget(transaction, environment, input.authority.targetId, "SHARE");
  } catch (error) {
    if (error instanceof ProviderRegistryError) return { permitted: false, denial: "target_not_startable" };
    throw error;
  }
  const continuation = input.continuation === true && target.lifecycle_state === "suspended"
    && target.allow_continuation === true && input.authority.operation === "reminder_create";
  if (target.lifecycle_state !== "active" && !continuation) return { permitted: false, denial: "target_not_startable" };
  if (target.selected_revision_id !== input.authority.revisionId) return { permitted: false, denial: "selection_changed" };
  if (target.revocation_fence !== input.authority.fence) return { permitted: false, denial: "fence_changed" };
  const revision = await readLifecycleRevision(transaction, input.authority.targetId, target.selected_revision_id);
  const operations = await lifecycleOperations(transaction, {
    environment, target, revision, processEnabled: true, admissionStopped: false,
    now: typeof input.now === "function" ? input.now() : input.now,
  });
  const status = operations.find((entry) => entry.operation === input.authority.operation);
  if (!status?.eligible) return { permitted: false, denial: "operation_not_eligible" };
  return {
    permitted: true, selectionGeneration: state.selection_generation,
    evidenceExpiresAt: new Date(Math.min(
      Date.parse(target.health_expires_at!), Date.parse(status.certificationExpiresAt!))).toISOString(),
  };
}

class ManagedStartDenied extends Error {
  constructor(readonly denial: ManagedStartDenial) { super(denial); }
}
class ManagedStartExpired extends Error {}

/**
 * Final start guard: opens one top-level transaction, bounds lock and statement time to the remaining launch budget,
 * re-reads lifecycle authority under the documented lock order, then calls the fixture-owned start insert in that same
 * transaction. Commit is the only start, so a refusal, forced rollback or deadline expiry proves zero starts.
 */
export async function runManagedStartGuard<T>(
  db: AppDatabase, environment: AppEnv,
  input: {
    processEnabled: boolean; authority: ManagedStartAuthority; continuation?: boolean;
    now: string; deadline: string; clock?: () => string;
    lockAuthority: (transaction: AppDatabase) => Promise<boolean>;
    /**
     * Lock and re-read the claimed command after the authority, target and evidence locks. Returns when its
     * approval, lease or deadline first expires, or undefined when the command may not start.
     */
    verifyCommand?: (transaction: AppDatabase) => Promise<string | undefined>;
    start: (transaction: AppDatabase, attempt: { attemptId: string; now: string; deadline: string }) => Promise<T>;
  },
): Promise<{ started: true; result: T; attemptId: string } | { started: false; denial: ManagedStartDenial | "deadline_exceeded" }> {
  const budget = Date.parse(input.deadline) - Date.parse(input.now);
  if (!(budget > 0)) return { started: false, denial: "deadline_exceeded" };
  const attemptId = randomUUID();
  const began = performance.now();
  const current = input.clock ?? (() => new Date(Date.parse(input.now) + (performance.now() - began)).toISOString());
  const remaining = () => Math.floor(Math.min(budget - (performance.now() - began),
    input.clock ? Date.parse(input.deadline) - Date.parse(input.clock()) : budget));
  try {
    const result = await db.transaction(async (tx) => {
      const left = remaining();
      if (!(left > 0)) throw new ManagedStartExpired();
      if (tx.dialect === "postgres") {
        await tx.execute("SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $1, true)", [String(left)]);
      }
      const permit = async () => {
        const check = await checkManagedStartAuthority(tx, environment, {
          processEnabled: input.processEnabled, authority: input.authority, now: current,
          continuation: input.continuation, lockAuthority: input.lockAuthority,
        });
        if (!check.permitted) throw new ManagedStartDenied(check.denial);
        return check.evidenceExpiresAt;
      };
      let evidenceExpiresAt = await permit();
      let commandExpiresAt: string | undefined;
      if (input.verifyCommand) {
        commandExpiresAt = await input.verifyCommand(tx);
        if (!commandExpiresAt) throw new ManagedStartDenied("command_changed");
        // The approval and command locks can wait long enough for health or certification to expire.
        evidenceExpiresAt = await permit();
      }
      // Every expiry is compared with one instant, after the last read and again after the insert, before commit.
      const assertCurrent = () => {
        const at = Date.parse(current());
        if (commandExpiresAt && at >= Date.parse(commandExpiresAt)) throw new ManagedStartDenied("command_changed");
        if (at >= Date.parse(evidenceExpiresAt)) throw new ManagedStartDenied("operation_not_eligible");
        if (!(remaining() > 0)) throw new ManagedStartExpired();
      };
      assertCurrent();
      const started = await input.start(tx, { attemptId, now: input.now, deadline: input.deadline });
      assertCurrent();
      return started;
    }, { requireTopLevel: true });
    return { started: true, result, attemptId };
  } catch (error) {
    if (error instanceof ManagedStartDenied) return { started: false, denial: error.denial };
    if (error instanceof ManagedStartExpired) return { started: false, denial: "deadline_exceeded" };
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "57014" || code === "55P03") return { started: false, denial: "deadline_exceeded" };
    throw error;
  }
}

export type ManagedFixtureReadResult =
  | { status: "read"; output: { eventIds: string[] } }
  | { status: "refused"; denial: string };

/**
 * Fixture-only managed direct read. Resolves the current reviewed selection for the workspace, then runs the
 * final start guard and commits exactly one synthetic attempt before completing outside all locks.
 */
export async function executeManagedFixtureRead(input: {
  db: AppDatabase; environment: AppEnv; fixture?: ProviderLifecycleFixture;
  clock?: () => string; launchBudgetMs?: number;
  /** Acceptance pause between eligible selection and the final guard. Unset outside tests. */
  beforeGuard?: () => Promise<void>;
  workspaceId: string; actorUserId: string; targetId: string; calendarId: string;
  authorizeGrant: (db: AppDatabase, scope: ProviderSelectionScope) => Promise<boolean>;
  lockAuthority: (transaction: AppDatabase) => Promise<boolean>;
  startAttempt: (transaction: AppDatabase, attempt: { attemptId: string; now: string; deadline: string },
    pin: ManagedStartAuthority) => Promise<void>;
}): Promise<ManagedFixtureReadResult> {
  const clock = input.clock ?? (() => new Date().toISOString());
  const contract = PROVIDER_LIFECYCLE_FIXTURE.operations.calendar_read.policy;
  let calendarId: string;
  try {
    calendarId = contract.input({ calendarId: input.calendarId }).calendarId;
  } catch {
    return { status: "refused", denial: "invalid" };
  }
  const resolver = createProviderSelectionResolver(input.db, input.environment, {
    fixture: input.fixture, authorizeGrant: input.authorizeGrant, clock: () => new Date(clock()),
  });
  const selected = await resolver.select({
    actorUserId: input.actorUserId, workspaceId: input.workspaceId, targetId: input.targetId, operation: "calendar_read",
  });
  if (!selected) return { status: "refused", denial: "selection_unavailable" };
  const processEnabled = providerLifecycleFixtureFor(input.db, input.environment, input.fixture)?.enabled === true;
  const now = clock();
  const deadline = new Date(Date.parse(now) + (input.launchBudgetMs ?? 30_000)).toISOString();
  const authority: ManagedStartAuthority = {
    targetId: selected.targetId, revisionId: selected.revisionId, operation: "calendar_read", fence: selected.fence,
  };
  await input.beforeGuard?.();
  const guard = await runManagedStartGuard(input.db, input.environment, {
    processEnabled, authority, now, deadline, clock, lockAuthority: input.lockAuthority,
    start: (transaction, attempt) => input.startAttempt(transaction, attempt, authority),
  });
  if (!guard.started) return { status: "refused", denial: guard.denial };
  return { status: "read", output: contract.output({ eventIds: [`fixture-${calendarId.slice(0, 83)}-${guard.attemptId}`] }) };
}
