import type { AppDatabase } from "../shared/db";
import { eligibleOwner, getPublicPersonalItem, type PublicPersonalItem } from "./personal-items";
import { PUBLICATION_POLICY } from "./publication-approval";

/** `deployed` is set only by the staging composition. */
export type PublicItemSite = { tenantId: string; origin: string; deployed?: true };
/** A site that may serve item links: loopback for local work, or the deployed HTTPS origin. */
export function servedItemSite(site: PublicItemSite) {
  if (!site.tenantId.trim() || !URL.canParse(site.origin)) return false;
  const url = new URL(site.origin);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  return url.origin === site.origin && (site.deployed ? url.protocol === "https:" && !loopback
    : ["http:", "https:"].includes(url.protocol) && loopback);
}

// Candidate only. Never use this read to authorise an action.
export async function lookupPublicReference(tx: AppDatabase, tenantId: string, alias: string) {
  return (await tx.queryOne<{ reference: string }>(
    "SELECT reference FROM personal_item_links WHERE tenant_id=$1 AND alias=$2 AND revoked_at IS NULL",
    [tenantId, alias]))?.reference;
}

type View = { state: "sold" | "expired" | "changed"; validUntil: Date }
  | { state: "current"; item: Omit<PublicPersonalItem, "mediaReferences" | "reference">; validUntil: Date };

// The owner and item are already locked. Take the approval lock before the final link lock.
async function lockedLink(tx: AppDatabase, tenantId: string, reference: string, version: number) {
  const approval = await tx.queryOne<{ until: Date }>(`SELECT LEAST(r.approved_until,i.expires_at) AS until
    FROM personal_web_submissions s JOIN personal_web_reviews r ON r.submission_id=s.id
    JOIN neo_personal_items i ON i.reference=s.reference AND i.participant_id=s.user_id
    WHERE s.tenant_id=$1 AND s.reference=$2 AND r.publication_version=$3 AND i.version=$3
      AND i.state='published' AND r.revision=s.revision AND r.decision='approved' AND r.policy_version=$4
      AND r.approved_until>clock_timestamp() AND i.expires_at>clock_timestamp() FOR SHARE OF r NOWAIT`,
  [tenantId, reference, version, PUBLICATION_POLICY]);
  if (!approval) return;
  const link = await tx.queryOne<{ alias: string; advertised: Date }>(`SELECT alias,first_published_at AS advertised FROM personal_item_links
    WHERE tenant_id=$1 AND reference=$2 AND revoked_at IS NULL FOR SHARE NOWAIT`, [tenantId, reference]);
  if (link) return { ...link, validUntil: approval.until };
}

// The matcher and the owner page already hold the owner and item locks.
export async function approvedItemLink(tx: AppDatabase, site: PublicItemSite, reference: string, version: number) {
  if (!servedItemSite(site)) return;
  const item = await getPublicPersonalItem(tx, reference, version);
  if (!item) return;
  const link = await lockedLink(tx, site.tenantId, reference, version);
  if (link) return { ...link, item, url: `${site.origin}/i/${link.alias}/v/${version}` };
}

export function publicItemLink(site: PublicItemSite) {
  if (!servedItemSite(site)) return undefined;
  return async (tx: AppDatabase, reference: string, version: number) =>
    (await approvedItemLink(tx, site, reference, version))?.url;
}

export async function readPublicItem(tx: AppDatabase, tenantId: string, alias: string, version?: number): Promise<View | undefined> {
  const reference = await lookupPublicReference(tx, tenantId, alias);
  if (!reference) return;
  const owner = await tx.queryOne<{ id: string }>(`SELECT u.id FROM users u JOIN neo_personal_items i ON i.participant_id=u.id
    WHERE i.reference=$1 AND ${eligibleOwner} FOR UPDATE OF u NOWAIT`, [reference]);
  if (!owner) return;
  const row = await tx.queryOne<{ version: number; state: string; expired: boolean }>(
    "SELECT version,state,expires_at<=clock_timestamp() AS expired FROM neo_personal_items WHERE reference=$1 AND participant_id=$2 FOR SHARE NOWAIT",
    [reference, owner.id]);
  if (!row || !["published", "sold"].includes(row.state)) return;
  if (row.state === "sold" || row.expired) {
    // Only the status can outlive publication. Neither the old facts nor the media are loaded.
    const clear = await tx.queryOne<{ approved_until: Date }>(`SELECT r.approved_until FROM personal_web_reviews r JOIN personal_web_submissions s ON s.id=r.submission_id
      WHERE s.reference=$1 AND s.tenant_id=$2 AND s.user_id=$3 AND r.revision=s.revision AND r.policy_version=$4
      AND r.decision='approved' AND r.approved_until>clock_timestamp() AND r.publication_version=(
        SELECT max(version) FROM neo_personal_item_versions WHERE reference=$1 AND state='published')
      FOR SHARE OF r NOWAIT`, [reference, tenantId, owner.id, PUBLICATION_POLICY]);
    if (!clear) return;
    const allowed = await tx.queryOne<{ until: Date }>(`SELECT LEAST($4::timestamptz, LEAST(l.sold_at,i.expires_at)+interval '7 days') AS until
      FROM personal_item_links l JOIN neo_personal_items i USING(reference)
      WHERE l.alias=$1 AND l.tenant_id=$2 AND l.reference=$3 AND l.allow_status AND l.revoked_at IS NULL
      AND LEAST(l.sold_at,i.expires_at)+interval '7 days'>clock_timestamp() FOR SHARE OF l NOWAIT`, [alias, tenantId, reference, clear.approved_until]);
    return allowed ? { state: row.state === "sold" ? "sold" : "expired", validUntil: allowed.until } : undefined;
  }
  const current = await getPublicPersonalItem(tx, reference, row.version);
  if (!current) return;
  const link = await lockedLink(tx, tenantId, reference, row.version);
  if (!link || link.alias !== alias) return;
  if (version !== undefined && version !== row.version) return { state: "changed", validUntil: link.validUntil };
  const { mediaReferences, reference: internal, ...item } = current;
  return { state: "current", item, validUntil: link.validUntil };
}

// #960 must compare this result with its candidate under the caller's transaction.
export async function resolvePublicItem(tx: AppDatabase, tenantId: string, alias: string, version: number) {
  const view = await readPublicItem(tx, tenantId, alias, version);
  if (view?.state !== "current" || view.item.version !== version) return;
  const reference = await lookupPublicReference(tx, tenantId, alias);
  if (reference) return { reference, version };
}

export function purgeClosedItemLinks(db: AppDatabase) {
  return db.execute(`DELETE FROM personal_item_links WHERE alias IN (
    SELECT l.alias FROM personal_item_links l JOIN neo_personal_items i USING(reference)
    WHERE l.revoked_at IS NOT NULL OR LEAST(l.sold_at,i.expires_at)
      + CASE WHEN l.allow_status THEN interval '7 days' ELSE interval '0 days' END <= clock_timestamp()
    LIMIT 100 FOR UPDATE OF l SKIP LOCKED)`);
}
