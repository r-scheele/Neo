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
