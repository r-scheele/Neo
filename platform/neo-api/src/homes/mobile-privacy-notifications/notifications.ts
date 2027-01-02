import { randomUUID } from "node:crypto";

import { currentMatchEligibility } from "../homes-matching";
import { authorizeHomesNotificationTarget } from "./targets";
import { readHomesAllowedValues } from "./allowed-values";
import type { AppDatabase } from "../../shared/db";
import { type HomesNotificationKind } from "./types";

export const HOMES_DEVICE_NOTIFICATION_MAX_ATTEMPTS = 3;

/**
 * The copy a device notification carries. It is deliberately generic: the
 * detail of a match, an interest or a connection is fetched from the
 * authorized target endpoint after the user opens the notification, so a lock
 * screen never shows another person's private details.
 */
export const HOMES_DEVICE_NOTIFICATION_COPY: Record<HomesNotificationKind, { title: string; body: string }> = {
  inspection_opportunity: { title: "New inspection opportunity", body: "An open inspection request matches your covered areas and service." },
  match_alert: { title: "New apartment match", body: "An apartment matches a search you are following." },
  interest_request: { title: "New interest request", body: "Someone is interested in a listing you manage." },
  connection_update: { title: "Introduction update", body: "A connection you share has a new update." },
};

export type HomesNotificationPreference = { kind: HomesNotificationKind; enabled: boolean };

export type HomesDeviceNotification = {
  id: string;
  kind: HomesNotificationKind;
  title: string;
  body: string;
  deepLink: string;
  targetType: string;
  targetId: string;
  status: "queued" | "delivered" | "failed" | "suppressed";
  attempts: number;
  readAt?: string;
  deliveredAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
};

export type HomesPushProvider = {
  name: string;
  send(input: { token: string; title: string; body: string; data: Record<string, unknown>; idempotencyKey: string }): Promise<{ providerReference: string }>;
};

type NotificationRow = {
  id: string; tenant_id: string; participant_id: string; kind: HomesNotificationKind; title: string; body: string;
  deep_link: string; target_type: string; target_id: string; payload_json: string; idempotency_key: string;
  status: HomesDeviceNotification["status"]; delivery_channel: string; attempts: number; last_error: string | null;
  read_at: string | null; delivered_at: string | null; created_at: string; updated_at: string;
};

export async function readHomesNotificationPreferences(
  db: AppDatabase,
  input: { tenantId: string; participantId: string },
): Promise<HomesNotificationPreference[]> {
  const rows = await db.query<{ kind: HomesNotificationKind; enabled: boolean }>(
    "SELECT kind, enabled FROM homes_mobile_notification_preferences WHERE tenant_id = $1 AND participant_id = $2",
    [input.tenantId, input.participantId],
  );
  const stored = new Map(rows.map((row) => [row.kind, row.enabled]));
  return (await readHomesAllowedValues(db, { table: "homes_mobile_notification_preferences", column: "kind" })).map((value) => ({
    kind: value as HomesNotificationKind,
    enabled: stored.get(value as HomesNotificationKind) ?? value !== "inspection_opportunity",
  }));
}

export async function updateHomesNotificationPreference(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; kind: HomesNotificationKind; enabled: boolean; now?: string },
): Promise<HomesNotificationPreference> {
  return db.withAdvisoryLock(preferenceLock(input.tenantId,input.participantId,input.kind), async () => {
  const kind = await homesNotificationKind(db, input.kind);
  const now = input.now ?? new Date().toISOString();
  // The session was read earlier: wait for an erasure in progress, and save no setting for an erased person.
  const saved = await db.execute(
    `WITH person AS (SELECT id FROM homes_participants WHERE id = $2 AND tenant_id = $1 AND erased_at IS NULL FOR KEY SHARE)
     INSERT INTO homes_mobile_notification_preferences (tenant_id, participant_id, kind, enabled, updated_at)
     SELECT $1, person.id, $3, $4::boolean, $5 FROM person
     ON CONFLICT (tenant_id, participant_id, kind) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = EXCLUDED.updated_at`,
    [input.tenantId, input.participantId, kind, input.enabled, now],
  );
  if (Number(saved.changes) === 0) throw new Error("Sign in with your WhatsApp number to continue.");
  if (kind === "inspection_opportunity") await db.execute("UPDATE homes_inspection_provider_preferences SET alerts=$1,version=version+1,updated_at=$2 WHERE tenant_id=$3 AND participant_id=$4 AND alerts<>$1", [input.enabled,now,input.tenantId,input.participantId]);
  return { kind, enabled: input.enabled };
  });
}

/**
 * Adds one device notification to the outbox.
 *
 * The idempotency key is the duplicate guard, so the same event never creates
 * two notifications. Match alerts also require the canonical search consent,
 * so an alert can never be created for a search the participant did not agree
 * to be alerted about.
 */
export async function enqueueHomesDeviceNotification(
  db: AppDatabase,
  input: {
    tenantId: string;
    participantId: string;
    kind: HomesNotificationKind;
    targetType: string;
    targetId: string;
    idempotencyKey: string;
    searchId?: string;
    now?: string;
  },
): Promise<{ id: string | null; created: boolean; suppressed: boolean }> {
  const kind = await homesNotificationKind(db, input.kind);
  if (!input.idempotencyKey.trim()) throw new Error("Homes notification needs an idempotency key.");
  if (!input.targetId.trim() || !input.targetType.trim()) throw new Error("Homes notification needs a target.");
  const now = input.now ?? new Date().toISOString();
  const preferences = await readHomesNotificationPreferences(db, { tenantId: input.tenantId, participantId: input.participantId });
  if (!preferences.find((preference) => preference.kind === kind)?.enabled) return { id: null, created: false, suppressed: true };
  if (kind === "match_alert") {
    if (!input.searchId) return { id: null, created: false, suppressed: true };
    const consented = await db.queryOne<{ notification_consent: boolean; status: string; expires_at: string | null }>(
      "SELECT notification_consent, status, expires_at FROM homes_search_subscriptions WHERE id = $1 AND tenant_id = $2 AND participant_id = $3",
      [input.searchId, input.tenantId, input.participantId],
    );
    const live = !!consented
      && consented.notification_consent
      && consented.status === "active"
      && (!consented.expires_at || consented.expires_at > now);
    if (!live) return { id: null, created: false, suppressed: true };
  }
  const existing = await db.queryOne<{ id: string }>(
    "SELECT id FROM homes_mobile_notifications WHERE tenant_id = $1 AND idempotency_key = $2",
    [input.tenantId, input.idempotencyKey],
  );
  if (existing) return { id: existing.id, created: false, suppressed: false };
  const id = randomUUID();
  const copy = HOMES_DEVICE_NOTIFICATION_COPY[kind];
  const deepLink = `/homes/privacy-notifications/notification/${id}`;
  const inserted = await db.execute(
    `INSERT INTO homes_mobile_notifications (
       id, tenant_id, participant_id, kind, title, body, deep_link, target_type, target_id, payload_json,
       idempotency_key, status, delivery_channel, attempts, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '{}', $10, 'queued', 'local', 0, $11, $12)
     ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`,
    [id, input.tenantId, input.participantId, kind, copy.title, copy.body, deepLink, input.targetType, input.targetId,
      input.idempotencyKey, now, now],
  );
  if (Number(inserted.changes) === 0) {
    const raced = await db.queryOne<{ id: string }>(
      "SELECT id FROM homes_mobile_notifications WHERE tenant_id = $1 AND idempotency_key = $2",
      [input.tenantId, input.idempotencyKey],
    );
    return { id: raced?.id ?? null, created: false, suppressed: false };
  }
  return { id, created: true, suppressed: false };
}

export async function listHomesDeviceNotifications(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; limit?: number },
): Promise<HomesDeviceNotification[]> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const rows = await db.query<NotificationRow>(
    `SELECT * FROM homes_mobile_notifications WHERE tenant_id = $1 AND participant_id = $2 AND status <> 'suppressed'
     ORDER BY created_at DESC, id DESC LIMIT $3`,
    [input.tenantId, input.participantId, limit],
  );
  return rows.map(mapNotification);
}

export async function readHomesDeviceNotification(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; notificationId: string },
): Promise<HomesDeviceNotification | undefined> {
  const row = await db.queryOne<NotificationRow>(
    "SELECT * FROM homes_mobile_notifications WHERE id = $1 AND tenant_id = $2 AND participant_id = $3",
    [input.notificationId, input.tenantId, input.participantId],
  );
  return row ? mapNotification(row) : undefined;
}

export async function markHomesDeviceNotificationRead(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; notificationId: string; now?: string },
): Promise<boolean> {
  const now = input.now ?? new Date().toISOString();
  const changed = await db.execute(
    "UPDATE homes_mobile_notifications SET read_at = $1, updated_at = $1 WHERE id = $2 AND tenant_id = $3 AND participant_id = $4 AND read_at IS NULL",
    [now, input.notificationId, input.tenantId, input.participantId],
  );
  return Number(changed.changes) > 0;
}

/**
 * The payload handed to a push provider. It carries the notification id, the
 * kind, the generic copy and the in app deep link, and nothing else. No phone
 * number, no coordinates, no rent and no other person's details ever leave
 * this function.
 */
export function buildHomesPushPayload(notification: HomesDeviceNotification): Record<string, unknown> {
  return {
    notificationId: notification.id,
    kind: notification.kind,
    title: HOMES_DEVICE_NOTIFICATION_COPY[notification.kind].title,
    body: HOMES_DEVICE_NOTIFICATION_COPY[notification.kind].body,
    deepLink: notification.deepLink,
  };
}

/**
 * Delivers queued notifications to the participant's active devices.
 *
 * A failed delivery keeps the notification for a later retry until the
 * attempt limit is reached, and the idempotency key stops a retry from
 * creating a second notification.
 */
export async function deliverHomesDeviceNotifications(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; provider: HomesPushProvider; limit?: number; now?: string; clock?: () => string },
): Promise<{ delivered: number; failed: number; skipped: number }> {
  return db.withAdvisoryLock(`homes-mobile-delivery:${input.tenantId}:${input.participantId}`, async () => {
    const clock = input.clock ?? (() => new Date().toISOString());
    const now = input.now ?? clock();
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
    const rows = await db.query<NotificationRow>(
      `SELECT * FROM homes_mobile_notifications WHERE tenant_id = $1 AND participant_id = $2
       AND status IN ('queued', 'failed') AND attempts < $3 ORDER BY created_at, id LIMIT $4`,
      [input.tenantId, input.participantId, HOMES_DEVICE_NOTIFICATION_MAX_ATTEMPTS, limit],
    );
    let delivered = 0, failed = 0, skipped = 0;
    for (const row of rows) {
      if (!await notificationEligible(db, row, clock())) {
        await db.execute("UPDATE homes_mobile_notifications SET status='suppressed', updated_at=$1 WHERE id=$2", [now, row.id]);
        skipped++;
        continue;
      }
      const tokens = await db.query<{ id: string; push_token: string; token_fingerprint: string }>(
        `SELECT d.id, d.push_token, d.token_fingerprint FROM homes_mobile_device_tokens d
         WHERE d.tenant_id=$1 AND d.participant_id=$2 AND d.status='active'
         AND NOT EXISTS (SELECT 1 FROM homes_mobile_notification_deliveries x
           WHERE x.notification_id=$3 AND x.device_id=d.id AND x.token_fingerprint=d.token_fingerprint)`,
        [input.tenantId, input.participantId, row.id],
      );
      if (tokens.length === 0) {
        const prior = await db.queryOne("SELECT 1 FROM homes_mobile_notification_deliveries WHERE notification_id=$1 LIMIT 1", [row.id]);
        if (prior) {
          await db.execute("UPDATE homes_mobile_notifications SET status='delivered', delivered_at=$1, updated_at=$1 WHERE id=$2", [now, row.id]);
          delivered++;
        } else skipped++;
        continue;
      }
      const payload = buildHomesPushPayload(mapNotification(row));
      let errors = 0, sent = 0;
      for (const token of tokens) {
        try {
          const admitted = await db.withAdvisoryLock(preferenceLock(input.tenantId,input.participantId,row.kind), () => db.transaction(async (transaction) => {
            // Transfer/revoke UPDATEs wait for this row lock. Already-started sends finish first.
            const active = await transaction.queryOne<{expires_at:string}>(`SELECT d.id, s.expires_at FROM homes_mobile_device_tokens d
              JOIN homes_mobile_sessions s ON s.id=d.session_id AND s.tenant_id=d.tenant_id AND s.participant_id=d.participant_id
              JOIN homes_participants p ON p.id=s.participant_id AND p.tenant_id=s.tenant_id AND p.canonical_phone=s.canonical_phone
              WHERE d.id=$1 AND d.tenant_id=$2 AND d.participant_id=$3 AND d.token_fingerprint=$4 AND d.status='active'
                AND s.revoked_at IS NULL AND s.expires_at>$5 FOR UPDATE OF d FOR SHARE OF s,p`,
              [token.id,input.tenantId,input.participantId,token.token_fingerprint,clock()]);
            if (!active) return false;
            const expiries=[active.expires_at];
            if (row.target_type === "match") {
              const target=await transaction.queryOne<{search_expiry:string|null;listing_expiry:string|null}>(`SELECT s.expires_at AS search_expiry,l.expires_at AS listing_expiry FROM homes_matches m
              JOIN homes_search_subscriptions s ON s.id=m.subscription_id AND s.tenant_id=m.tenant_id
              JOIN homes_listings l ON l.id=m.listing_id AND l.tenant_id=m.tenant_id
              WHERE m.id=$1 AND m.tenant_id=$2 FOR SHARE OF m,s,l`, [row.target_id,row.tenant_id]);
              if(target?.search_expiry)expiries.push(target.search_expiry);
              if(target?.listing_expiry)expiries.push(target.listing_expiry);
            }
            if (row.target_type === "search") {
              const target=await transaction.queryOne<{expires_at:string|null}>("SELECT expires_at FROM homes_search_subscriptions WHERE id=$1 AND tenant_id=$2 FOR SHARE",[row.target_id,row.tenant_id]);
              if(target?.expires_at)expiries.push(target.expires_at);
            }
            if (row.kind === "interest_request") await transaction.query("SELECT id FROM homes_interests WHERE match_id=$1 AND tenant_id=$2 FOR SHARE",[row.target_id,row.tenant_id]);
            if (!await notificationEligible(transaction, row, clock())) return false;
            if (expiries.some(expiry => expiry<=clock())) return false;
            const outcome = await input.provider.send({ token: token.push_token, title: String(payload.title), body: String(payload.body), data: payload,
              idempotencyKey: `${row.id}:${token.id}:${token.token_fingerprint}` });
            await transaction.execute(`INSERT INTO homes_mobile_notification_deliveries (notification_id,device_id,token_fingerprint,delivered_at,provider_reference)
              VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [row.id, token.id, token.token_fingerprint, clock(), outcome.providerReference]);
            return true;
          }));
          if (admitted) sent++; else skipped++;
        } catch { errors++; }
      }
      if (!sent && !errors) continue;
      await db.execute(`UPDATE homes_mobile_notifications SET status=$1, attempts=attempts+1, last_error=$2,
        delivered_at=$3, updated_at=$4 WHERE id=$5`, [errors ? "failed" : "delivered", errors ? "provider_delivery_failed" : null, errors ? null : now, now, row.id]);
      if (errors) failed++; else delivered++;
    }
    return { delivered, failed, skipped };
  });
}

async function notificationEligible(db: AppDatabase, row: NotificationRow, now: string): Promise<boolean> {
  const preferences = await readHomesNotificationPreferences(db, { tenantId: row.tenant_id, participantId: row.participant_id });
  if (!preferences.find(p => p.kind === row.kind)?.enabled) return false;
  try { await authorizeHomesNotificationTarget(db, { tenantId: row.tenant_id, participantId: row.participant_id, targetType: row.target_type, targetId: row.target_id }); }
  catch { return false; }
  if (row.kind === "match_alert") {
    if (row.target_type === "match") return !!await currentMatchEligibility(db, row.target_id, now);
    if (row.target_type !== "search") return false;
    return !!await db.queryOne(`SELECT id FROM homes_search_subscriptions WHERE id=$1 AND tenant_id=$2 AND participant_id=$3
      AND status='active' AND notification_consent=TRUE AND (expires_at IS NULL OR expires_at>$4)`, [row.target_id,row.tenant_id,row.participant_id,now]);
  }
  if (row.kind === "interest_request") {
    if (!await currentMatchEligibility(db,row.target_id,now,true)) return false;
    return !!await db.queryOne(`SELECT i.id FROM homes_interests i JOIN homes_matches m ON m.id=i.match_id AND m.tenant_id=i.tenant_id
      WHERE m.id=$1 AND m.tenant_id=$2 AND m.lister_participant_id=$3 AND i.status='expressed' AND m.status='interested'`, [row.target_id,row.tenant_id,row.participant_id]);
  }
  return true;
}

/**
 * A push provider that records what would have been sent without contacting
 * any push service. It is the sandbox delivery path used by local runs and
 * tests, so no real device or real person is ever reached.
 */
export function createHomesSandboxPushProvider(recorded: Array<{ token: string; data: Record<string, unknown> }> = []): HomesPushProvider & { sent: typeof recorded } {
  const sent = recorded;
  return {
    name: "homes-sandbox",
    sent,
    async send(input) {
      sent.push({ token: input.token, data: input.data });
      return { providerReference: `sandbox:${sent.length}` };
    },
  };
}

/**
 * A push provider placeholder for a real service. It refuses to send until a
 * provider is configured, so no code path can quietly push to real users.
 */
export function createHomesUnconfiguredPushProvider(): HomesPushProvider {
  return {
    name: "homes-push-unconfigured",
    async send() {
      throw new Error("Homes push provider is not configured.");
    },
  };
}

function mapNotification(row: NotificationRow): HomesDeviceNotification {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    deepLink: row.deep_link,
    targetType: row.target_type,
    targetId: row.target_id,
    status: row.status,
    attempts: Number(row.attempts),
    ...(row.read_at ? { readAt: row.read_at } : {}),
    ...(row.delivered_at ? { deliveredAt: row.delivered_at } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function bounded(value: string): string {
  return value.slice(0, 300);
}

export async function homesNotificationKind(db: AppDatabase, value: unknown): Promise<HomesNotificationKind> {
  const allowed = await readHomesAllowedValues(db, { table: "homes_mobile_notification_preferences", column: "kind" });
  if (typeof value !== "string" || !allowed.includes(value)) throw new Error("Homes notification kind is not supported.");
  return value as HomesNotificationKind;
}

function preferenceLock(tenantId: string, participantId: string, kind: HomesNotificationKind): string {
  return `homes-mobile-preference:${tenantId}:${participantId}:${kind}`;
}
