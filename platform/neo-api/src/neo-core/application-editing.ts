import type { AppDatabase } from "../shared/db";
import {
  matchesNeoApplicationPreview, neoApplicationPreviewExpiry, NEO_APPLICATION_PREVIEW_MS, signNeoApplicationPreview,
  type NeoApplicationPreviewActor,
} from "./application-creation";
import { NeoApplicationEditError, normalizeApplicationEditRequest, planNeoApplicationEdit, requestsUnpaidReport } from "./application-edit-request";
import { loadNeoApplicationDefinitionVersion, publishNeoApplicationDefinition, updateNeoApplicationDraft } from "./application-lifecycle";
import { carryForwardNeoDocumentPolicy } from "./document-collection";
import { NeoDocumentPolicyError } from "./document-policy";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";

type Target = { workspaceId: string; actorUserId: string; definitionId: string };
type Editor = Target & NeoApplicationPreviewActor;
type EditRequest = { request: string; formKey: string };
type EditBase = {
  name: string; latest_version_id: string | null; draft_digest_sha256: string; status: string;
  form_publish_requires_confirmation: boolean; timezone: string;
};

async function authorizeEdit(db: AppDatabase, { workspaceId, actorUserId }: Target) {
  await resolveNeoCoreTenantContext(db, { workspaceId, actorUserId, permission: "programme.manage" });
}

async function loadEditBase(db: AppDatabase, { workspaceId, definitionId }: Target, lock = false) {
  const row = await db.queryOne<EditBase>(
    `SELECT d.name, d.latest_version_id, d.draft_digest_sha256, d.status, d.form_publish_requires_confirmation, w.timezone
     FROM neo_application_definitions d JOIN neo_workspaces w ON w.id = d.workspace_id
     WHERE d.workspace_id = $1 AND d.id = $2${lock ? " FOR UPDATE OF d" : ""}`,
    [workspaceId, definitionId],
  );
  if (!row?.latest_version_id) throw new NeoApplicationEditError("invalid_request", "Choose a published application in this workspace.");
  return { ...row, latest_version_id: row.latest_version_id };
}

export async function loadNeoApplicationEditor(db: AppDatabase, target: Target, versionId?: string) {
  await authorizeEdit(db, target);
  const base = await loadEditBase(db, target);
  const version = await loadNeoApplicationDefinitionVersion(db, { workspaceId: target.workspaceId, versionId: versionId ?? base.latest_version_id });
  if (version.version.definitionId !== target.definitionId) {
    throw new NeoApplicationEditError("invalid_request", "Choose a version of this application.");
  }
  const versions = await db.query<{ id: string; version_number: number }>(
    `SELECT id, version_number FROM neo_application_definition_versions
     WHERE workspace_id = $1 AND definition_id = $2 ORDER BY version_number DESC LIMIT 100`,
    [target.workspaceId, target.definitionId],
  );
  return { version: version.version, versions, historic: versionId !== undefined, editable: base.status === "active" };
}

export async function previewNeoApplicationEdit(
  db: AppDatabase, actor: Editor, input: EditRequest & { offset?: number }, secret: string,
) {
  const request = normalizeApplicationEditRequest(input.request);
  if (requestsUnpaidReport(request)) return reportUnpaidRegistrations(db, actor, input.offset ?? 0);
  if (input.offset !== undefined) throw new NeoApplicationEditError("invalid_request", "Only reports have pages.");
  await authorizeEdit(db, actor);
  const base = await loadEditBase(db, actor);
  const now = Date.now();
  const preview = await prepareEdit(db, actor, base, { ...input, request }, now);
  const expiresAt = now + NEO_APPLICATION_PREVIEW_MS;
  const publish = preview.migrationPaths.length ? undefined : {
    action: "publish_application_edit",
    token: editToken(actor, base, preview.digest, expiresAt, secret),
  };
  return { kind: "preview", versionId: base.latest_version_id, ...preview, publish } as const;
}

export async function confirmNeoApplicationEdit(
  db: AppDatabase, actor: Editor, input: EditRequest & { action: unknown; token: unknown }, secret: string,
) {
  await authorizeEdit(db, actor);
  const expiresAt = neoApplicationPreviewExpiry(input.token);
  const confirmationRequired = () => new NeoApplicationEditError("confirmation_required", "Preview the edit again and choose Publish changes.");
  if (input.action !== "publish_application_edit" || !expiresAt) throw confirmationRequired();
  return db.transaction(async (tx) => {
    const base = await loadEditBase(tx, actor, true);
    const preview = await prepareEdit(tx, actor, base, input, expiresAt - NEO_APPLICATION_PREVIEW_MS);
    if (preview.migrationPaths.length) {
      throw new NeoApplicationEditError("migration_required", "This edit needs an explicit version migration before publishing.");
    }
    if (!neoApplicationPreviewExpiry(input.token) || !matchesNeoApplicationPreview(
      input.token, editToken(actor, base, preview.digest, expiresAt, secret),
    )) throw confirmationRequired();
    const closesAt = preview.definition.capacity.registrationClosesAt;
    const previousDeadline = preview.compatibility.changes.some(({ path }) => path === "capacity.registrationClosesAt");
    if (previousDeadline && closesAt && Date.parse(closesAt) <= Date.now()) {
      throw new NeoApplicationEditError("stale_preview", "The closing time has passed. Preview a new time.");
    }
    const target = { workspaceId: actor.workspaceId, actorUserId: actor.actorUserId, definitionId: actor.definitionId };
    // Order this lock before publish audit writes, matching the first seal's foreign-key lock order.
    await tx.queryOne(
      "SELECT id FROM neo_application_definition_versions WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
      [target.workspaceId, base.latest_version_id],
    );
    await updateNeoApplicationDraft(tx, { ...target, definition: preview.definition });
    const published = await publishNeoApplicationDefinition(tx, {
      ...target, expectedDigest: preview.digest, acknowledgeIncompatiblePaths: preview.compatibility.incompatiblePaths,
    });
    try {
      await carryForwardNeoDocumentPolicy(tx, base.latest_version_id, published.version);
    } catch (error) {
      if (!(error instanceof NeoDocumentPolicyError)) throw error;
      throw new NeoApplicationEditError("migration_required", error.message);
    }
    return published;
  });
}

async function prepareEdit(db: AppDatabase, actor: Editor, base: Awaited<ReturnType<typeof loadEditBase>>, input: EditRequest, now: number) {
  const { version } = await loadNeoApplicationDefinitionVersion(db, { workspaceId: actor.workspaceId, versionId: base.latest_version_id });
  if (version.definitionId !== actor.definitionId || base.status !== "active") {
    throw new NeoApplicationEditError("stale_preview", "Only an active published application can be edited.");
  }
  if (base.form_publish_requires_confirmation || base.draft_digest_sha256 !== version.digestSha256) {
    throw new NeoApplicationEditError("stale_preview", "Resolve the existing unpublished draft before making a conversational edit.");
  }
  return planNeoApplicationEdit({ definition: version.definition, digest: version.digestSha256, timezone: base.timezone, now, formKey: input.formKey, request: input.request });
}

function editToken(actor: Editor, base: Awaited<ReturnType<typeof loadEditBase>>, digest: string, expiresAt: number, secret: string) {
  return signNeoApplicationPreview(actor, [
    "neo-application-edit-v1", actor.definitionId, base.latest_version_id, base.draft_digest_sha256, digest,
  ], expiresAt, secret);
}

export async function authorizeNeoApplicationPaymentReport(db: AppDatabase, { workspaceId, definitionId, actorUserId }: Target) {
  const scope = { type: "application", ref: definitionId } as const;
  const auth = { workspaceId, actorUserId, scope };
  await resolveNeoCoreTenantContext(db, { ...auth, permission: "submission.read" });
  await resolveNeoCoreTenantContext(db, { ...auth, permission: "payment.read" });
  await loadEditBase(db, { workspaceId, definitionId, actorUserId });
}

export async function reportUnpaidRegistrations(db: AppDatabase, target: Target, offset: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10_000) {
    throw new NeoApplicationEditError("invalid_request", "Choose a valid report page.");
  }
  await authorizeNeoApplicationPaymentReport(db, target);
  const { workspaceId, definitionId } = target;
  const rows = await db.query<{ id: string; programme: string; paymentStatus: string }>(
    `SELECT s.id, i.name AS programme, s.payment_status AS "paymentStatus"
     FROM neo_programme_submissions s JOIN neo_programme_instances i ON i.workspace_id = s.workspace_id AND i.id = s.instance_id
     WHERE s.workspace_id = $1 AND i.definition_id = $2 AND s.kind = 'application'
       AND s.status IN ('submitted', 'under_review', 'changes_requested', 'approved')
       AND s.payment_status IN ('not_recorded', 'pending', 'partially_paid', 'failed')
     ORDER BY i.name, s.id LIMIT 101 OFFSET $3`,
    [workspaceId, definitionId, offset],
  );
  return { kind: "report", rows: rows.slice(0, 100), hasMore: rows.length > 100, offset } as const;
}
