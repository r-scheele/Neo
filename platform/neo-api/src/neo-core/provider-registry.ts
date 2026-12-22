import { adminSessionContext } from "../commerce/admin-auth";
import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import type { AppEnv } from "../shared/env";
import { canonicalJsonString } from "./application-definition";
import {
  providerManifestDigest, ProviderManifestError, redactProviderManifest, validateProviderManifest,
  type ProviderCapabilityRef, type ProviderManifest, type ProviderManifestRules,
} from "./provider-manifest";
import { providerRegistryRules } from "./provider-registry-rules";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";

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
  constructor(readonly code: "forbidden" | "not_found" | "conflict", message: string) { super(message); }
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

export function createProviderRegistry(db: AppDatabase, environment: AppEnv, rules = providerRegistryRules) {
  async function validate(manifest: unknown, source: Source) {
    if (!PROVIDER_MANIFEST_SOURCES.includes(source)) throw new ProviderManifestError("source", "Unknown manifest source.");
    return await validateProviderManifest(manifest, rules, { environment, allowUnbound: source === "import" });
  }

  return {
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
