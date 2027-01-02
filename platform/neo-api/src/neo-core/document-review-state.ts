import type { AppDatabase } from "../shared/db";

// Cleanup changes file status only. Recover the decision from the exact review sequence.
export const neoDocumentReplacementRequested = `(
  revision.finalized_at IS NOT NULL
  AND (revision.review_sequence, 'replacement_requested') = (
    SELECT event.review_sequence, event.decision FROM neo_document_review_events event
    WHERE event.workspace_id = revision.workspace_id AND event.request_id = revision.request_id AND event.revision_id = revision.id
    ORDER BY event.review_sequence DESC LIMIT 1
  )
  AND (revision.status = 'replacement_requested'
    OR (revision.status IN ('purge_pending', 'purged')
      AND (revision.replaced_at IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM neo_document_revisions newer
        WHERE newer.workspace_id = revision.workspace_id AND newer.request_id = revision.request_id
          AND newer.field_key = revision.field_key
          AND (newer.finalized_at, newer.id) > (revision.finalized_at, revision.id)
      ))
    )
  )
)`;

export const neoCurrentDocument = `revision.replaced_at IS NULL
  AND (revision.status IN ('awaiting_review', 'accepted', 'rejected') OR ${neoDocumentReplacementRequested})`;

const recoveryForSubmission = `(revision.legacy_copy_satisfied_at >= submission.submitted_at
  AND revision.status IN ('awaiting_review', 'accepted', 'replacement_requested', 'purge_pending', 'purged'))`;

export const neoExpiredRecoveredDocument = (now: "$3" | "$4") => `(revision.replaced_at IS NULL AND ${recoveryForSubmission}
  AND submission.status = 'changes_requested' AND revision.valid_until <= ${now})`;

export function canSubmitNeoDocumentCorrections(corrections: {
  pendingDocumentIds: readonly string[]; expiredDocumentIds: readonly string[];
}, omitted: readonly string[] = []) {
  return corrections.pendingDocumentIds.every((id) => corrections.expiredDocumentIds.includes(id) && omitted.includes(id));
}

export async function isNeoBrowserCorrectionAccessUnavailable(db: AppDatabase, scope: {
  workspaceId: string; instanceId: string; submissionId: string;
}, now: string) {
  return (await listNeoBrowserCorrectionAccessUnavailable(db, scope, [scope.submissionId], now)).has(scope.submissionId);
}

export async function listNeoBrowserCorrectionAccessUnavailable(db: AppDatabase, scope: {
  workspaceId: string; instanceId: string;
}, submissionIds: string[], now: string): Promise<Set<string>> {
  if (!submissionIds.length) return new Set();
  const starts = await db.query<{ submission_id: string }>(
    `SELECT start.submission_id FROM neo_public_registration_starts start
     JOIN neo_public_access_tokens form ON form.workspace_id = start.workspace_id AND form.id = start.form_grant_id
     JOIN neo_public_access_tokens status ON status.workspace_id = start.workspace_id AND status.id = start.status_grant_id
     WHERE start.workspace_id = $1 AND start.instance_id = $2 AND start.submission_id = ANY($3::text[])
       AND start.whatsapp_origin_event_id IS NULL
       AND (form.status <> 'active' OR form.expires_at <= $4 OR status.status <> 'active' OR status.expires_at <= $4)`,
    [scope.workspaceId, scope.instanceId, submissionIds, now],
  );
  return new Set(starts.map(({ submission_id }) => submission_id));
}

type NeoDocumentCorrections = {
  canResubmit: boolean; pendingDocumentIds: string[]; expiredDocumentIds: string[]; submittedAt: string;
  recovered: boolean; replacementUploaded: boolean; recovery: boolean;
};

export async function readNeoDocumentCorrections(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; submissionId: string;
}, formGrantId?: string) {
  return (await readNeoDocumentCorrectionsBySubmission(db, input, [input.submissionId], formGrantId)).get(input.submissionId);
}

// Only applications with recorded corrections have an entry. The query names the ids twice, so that it stays fast on a table without planner statistics.
export async function readNeoDocumentCorrectionsBySubmission(db: AppDatabase, input: {
  workspaceId: string; instanceId: string;
}, submissionIds: string[], formGrantId?: string): Promise<Map<string, NeoDocumentCorrections>> {
  const corrections = new Map<string, NeoDocumentCorrections>();
  if (!submissionIds.length) return corrections;
  const recovery = `COALESCE(${recoveryForSubmission}
    AND (revision.replaced_at IS NULL OR revision.replaced_at >= submission.submitted_at)
    AND instance.status = 'open' AND (instance.closes_at IS NULL OR instance.closes_at > $5), FALSE)`;
  const current = `(${recovery} AND revision.replaced_at IS NULL
    AND revision.status IN ('awaiting_review', 'accepted') AND revision.valid_until > $5)`;
  const recovered = `(${current} AND revision.scan_state = 'accepted' AND revision.legacy_copy_satisfied_at >= revision.finalized_at)`;
  const replacement = `(${current} AND revision.legacy_copy_satisfied_at < revision.finalized_at)`;
  const rows = await db.query<{ submission_id: string; id: string; pending: boolean; expired: boolean; recovered: boolean;
    replacement: boolean; recovery: boolean; submitted_at: string }>(
    `SELECT submission.id AS submission_id, revision.id, (revision.replaced_at IS NULL AND NOT COALESCE(${recovered} OR ${replacement}, FALSE)) AS pending,
       COALESCE(${recovery} AND revision.replaced_at IS NULL AND revision.valid_until <= $5, FALSE) AS expired,
       COALESCE(${recovered}, FALSE) AS recovered, COALESCE(${replacement}, FALSE) AS replacement,
       ${recovery} AS recovery, submission.submitted_at
     FROM neo_programme_submissions submission
     JOIN neo_programme_instances instance ON instance.workspace_id = submission.workspace_id AND instance.id = submission.instance_id
     JOIN neo_document_requests request ON request.workspace_id = submission.workspace_id
       AND request.instance_id = submission.instance_id AND request.submission_id = submission.id
     JOIN neo_document_revisions revision ON revision.workspace_id = request.workspace_id AND revision.request_id = request.id
     WHERE submission.workspace_id = $1 AND submission.instance_id = $2 AND submission.id = ANY($3::text[])
       AND request.submission_id = ANY($3::text[])
       AND submission.status = 'changes_requested' AND submission.submitted_at IS NOT NULL
       AND instance.status = 'open' AND (instance.closes_at IS NULL OR instance.closes_at > $5)
       AND ($4::text IS NULL OR EXISTS (
         SELECT 1 FROM neo_public_registration_starts start WHERE start.workspace_id = submission.workspace_id
           AND start.instance_id = submission.instance_id AND start.submission_id = submission.id AND start.form_grant_id = $4
       ))
       AND (${recovery} OR (${neoDocumentReplacementRequested} AND
         (revision.replaced_at IS NULL OR revision.replaced_at >= submission.submitted_at)))`,
    [input.workspaceId, input.instanceId, submissionIds, formGrantId ?? null, new Date().toISOString()],
  );
  for (const submissionId of new Set(rows.map(({ submission_id }) => submission_id))) {
    const revisions = rows.filter(({ submission_id }) => submission_id === submissionId);
    corrections.set(submissionId, {
      canResubmit: !revisions.some(({ pending }) => pending),
      pendingDocumentIds: revisions.filter(({ pending }) => pending).map(({ id }) => id),
      expiredDocumentIds: revisions.filter(({ expired }) => expired).map(({ id }) => id),
      submittedAt: revisions[0]!.submitted_at,
      recovered: revisions.some(({ recovered }) => recovered),
      replacementUploaded: revisions.some(({ replacement }) => replacement),
      recovery: revisions.some(({ recovery }) => recovery),
    });
  }
  return corrections;
}
