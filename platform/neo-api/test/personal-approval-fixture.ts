import { randomUUID } from "node:crypto";

import { PUBLICATION_POLICY, publicationDigest } from "../src/commerce/publication-approval";
import type { AppDatabase } from "../src/shared/db";

/**
 * Records the web submission and staff approval that publishing `facts` requires, for tests of
 * what happens after approval. Attaching it makes the item a web draft. Pass `publishedVersion`
 * for a listing seeded as already published, to bind the approval the way publishing does.
 */
export async function approvePersonalItem(db: AppDatabase, reference: string, facts: object & { imageIds?: string[] }, tenantId = "neo",
  publishedVersion?: number) {
  const item = await db.queryOne<{ participant_id: string }>("SELECT participant_id FROM neo_personal_items WHERE reference=$1", [reference]);
  await db.execute(`INSERT INTO personal_web_submissions(id,tenant_id,user_id,creation_key,input_digest,reference,draft_until)
    VALUES ($1,$2,$3,$4,'fixture',$5,clock_timestamp()+interval '1 day') ON CONFLICT (reference) DO NOTHING`,
  [randomUUID(), tenantId, item!.participant_id, randomUUID(), reference]);
  const submission = await db.queryOne<{ id: string; revision: number }>("SELECT id, revision FROM personal_web_submissions WHERE reference=$1", [reference]);
  for (const upload of facts.imageIds ?? []) {
    await db.execute(`INSERT INTO personal_web_media(id,submission_id,revision,source_upload_id,derivative_upload_id,draft_until)
      VALUES ($1,$2,1,$3,$3,clock_timestamp()+interval '1 day')`, [randomUUID(), submission!.id, upload]);
  }
  await db.execute(`INSERT INTO personal_web_reviews(id,submission_id,revision,digest,media_ids,policy_version,decision,publication_version,decided_at,approved_until)
    VALUES ($1,$2,$6,$3,$4,$5,'approved',$7,clock_timestamp(),clock_timestamp()+interval '1 day')`,
  [randomUUID(), submission!.id, publicationDigest(facts), JSON.stringify(facts.imageIds ?? []), PUBLICATION_POLICY, submission!.revision, publishedVersion ?? null]);
}
