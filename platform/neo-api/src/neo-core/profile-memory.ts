import type { AppDatabase } from "../shared/db";
import { NeoTenantIsolationError, resolveNeoCoreTenantContext } from "./tenant-isolation";

export const PROFILE_MEMORY_PURPOSE = "programme_insights";
export const PROFILE_MEMORY_FORM_MS = 15 * 60_000;
export const PROFILE_MEMORY_POLICY = {
  profile: { label: "Reporting focus", choices: { operations: "Operations", finance: "Finance" } },
  preference: { label: "Summary length", choices: { brief: "Brief", standard: "Standard" } },
  stable_fact: { label: "Your reporting routine", choices: { weekly: "Weekly", monthly: "Monthly" } },
} as const;

export type ProfileMemoryCategory = keyof typeof PROFILE_MEMORY_POLICY;
export type ProfileMemoryActor = { actorUserId: string; workspaceId: string };
export type ProfileMemoryAction = "grant" | "save" | "delete" | "withdraw";

const categories = Object.keys(PROFILE_MEMORY_POLICY) as ProfileMemoryCategory[];
const retentionMs = 90 * 86_400_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const privacyAvailable = `u.phone_number NOT LIKE 'deleted:%' AND NOT EXISTS (
  SELECT 1 FROM privacy_requests pr
  WHERE pr.user_id = u.id AND pr.request_type = 'deletion' AND pr.status <> 'rejected'
)`;

export class ProfileMemoryError extends Error {
  constructor(readonly code: "invalid" | "unavailable" | "consent_required" | "stale") {
    super(code);
  }
}

type MemoryRow = {
  category: ProfileMemoryCategory;
  value: string | null;
  source_event: string | null;
  consent_source_event: string;
  consented_at: Date;
  expires_at: Date;
  provenance: "participant_confirmed" | null;
  confidence: "confirmed" | null;
  recorded_at: Date | null;
};
type ViewRow = Omit<MemoryRow, "consent_source_event" | "consented_at" | "expires_at"> & {
  consent_source_event: string | null;
  consented_at: Date | null;
  expires_at: Date | null;
  revision: string | null;
};

async function authorize(db: AppDatabase, actor: ProfileMemoryActor) {
  const context = await resolveNeoCoreTenantContext(db, {
    actorUserId: actor.actorUserId, workspaceId: actor.workspaceId, permission: "workspace.read",
  });
  return [context.tenantId, context.actorUserId] as const;
}

export async function readProfileMemory(db: AppDatabase, actor: ProfileMemoryActor, now = new Date()): Promise<ViewRow[]> {
  const scope = await authorize(db, actor);
  const rows = await db.query<ViewRow>(
    `SELECT c.category, m.value, m.source_event, m.consent_source_event, m.consented_at, m.expires_at,
       m.provenance, m.confidence, m.recorded_at, event.source_event AS revision
     FROM users u CROSS JOIN unnest($5::text[]) WITH ORDINALITY AS c(category, ord)
     LEFT JOIN neo_profile_memory m
       ON m.tenant_id = $1 AND m.participant_id = u.id AND m.category = c.category
       AND m.purpose = $3 AND m.expires_at > $4
     LEFT JOIN LATERAL (
       SELECT source_event FROM neo_profile_memory_events WHERE tenant_id = $1 AND participant_id = u.id
       AND category = c.category AND purpose = $3 AND expires_at > $4 ORDER BY sequence DESC LIMIT 1
     ) event ON TRUE
     WHERE u.id = $2 AND ${privacyAvailable} ORDER BY c.ord`,
    [...scope, PROFILE_MEMORY_PURPOSE, now.toISOString(), categories],
  );
  if (!rows.length) throw new ProfileMemoryError("unavailable");
  return rows;
}

export async function changeProfileMemory(db: AppDatabase, actor: ProfileMemoryActor, input: {
  category: unknown; purpose: unknown; action: unknown; value?: unknown; event: string; revision: string | null; eventExpiresAt: number;
}, now = new Date()) {
  const { category, purpose, action, value, event, revision, eventExpiresAt } = input;
  if (typeof category !== "string" || !Object.hasOwn(PROFILE_MEMORY_POLICY, category)
    || purpose !== PROFILE_MEMORY_PURPOSE || (action !== "grant" && action !== "save" && action !== "delete" && action !== "withdraw")
    || !uuid.test(event) || (revision !== null && !uuid.test(revision))) throw new ProfileMemoryError("invalid");
  if (!Number.isSafeInteger(eventExpiresAt) || eventExpiresAt <= now.getTime()
    || eventExpiresAt > now.getTime() + PROFILE_MEMORY_FORM_MS) throw new ProfileMemoryError("stale");
  if (action === "save" ? !allowedValue(category as ProfileMemoryCategory, value) : value !== undefined) {
    throw new ProfileMemoryError("invalid");
  }

  return await db.transaction(async (tx) => {
    // Erasure takes the same lock. The privacy state is read after acquiring it.
    await lockProfileParticipant(tx, actor.actorUserId);
    const state = (await readProfileMemory(tx, actor, now)).find((row) => row.category === category)!;
    const scope = [actor.workspaceId, actor.actorUserId, category, purpose];
    if (await tx.queryOne("SELECT 1 FROM neo_profile_memory_events WHERE tenant_id = $1 AND participant_id = $2 AND source_event = $3",
      [actor.workspaceId, actor.actorUserId, event])) return;

    if (state.revision !== revision) throw new ProfileMemoryError("stale");
    const active = state.consent_source_event !== null;
    if (!active && action !== "grant") throw new ProfileMemoryError("consent_required");
    if (active && action === "grant") throw new ProfileMemoryError("stale");
    const at = now.toISOString();
    const expires = new Date(now.getTime() + retentionMs).toISOString();
    const where = "tenant_id = $1 AND participant_id = $2 AND category = $3 AND purpose = $4";
    if (action === "grant") {
      await tx.execute(`INSERT INTO neo_profile_memory
        (tenant_id, participant_id, category, purpose, consent_source_event, consented_at, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (tenant_id, participant_id, category, purpose) DO UPDATE
        SET consent_source_event = EXCLUDED.consent_source_event, consented_at = EXCLUDED.consented_at,
            expires_at = EXCLUDED.expires_at, value = NULL, source_event = NULL, recorded_at = NULL,
            provenance = NULL, confidence = NULL`, [...scope, event, at, expires]);
    } else if (action === "withdraw") {
      await tx.execute(`DELETE FROM neo_profile_memory WHERE ${where}`, scope);
    } else if (action === "delete") {
      await tx.execute(`UPDATE neo_profile_memory SET value = NULL, source_event = NULL, recorded_at = NULL,
        provenance = NULL, confidence = NULL WHERE ${where}`, scope);
    } else {
      await tx.execute(`UPDATE neo_profile_memory SET value = $5, source_event = $6, recorded_at = $7,
        provenance = 'participant_confirmed', confidence = 'confirmed' WHERE ${where}`, [...scope, value, event, at]);
    }
    await tx.execute(`INSERT INTO neo_profile_memory_events
      (tenant_id, participant_id, category, purpose, source_event, action, supersedes_source_event, occurred_at, expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [...scope, event, action, state.source_event, at, expires]);
  });
}

function allowedValue(category: ProfileMemoryCategory, value: unknown): value is string {
  return typeof value === "string" && Object.hasOwn(PROFILE_MEMORY_POLICY[category].choices, value);
}

export type InsightMemoryContext = {
  reportingFocus?: "operations" | "finance";
  summaryLength?: "brief" | "standard";
  reportingRoutine?: "weekly" | "monthly";
};

export async function profileMemoryForInsights(db: AppDatabase, actor: ProfileMemoryActor, input: {
  purpose: string; relevance: readonly ProfileMemoryCategory[]; summaryLength?: InsightMemoryContext["summaryLength"]; now?: Date;
}): Promise<InsightMemoryContext> {
  if (input.purpose !== PROFILE_MEMORY_PURPOSE) return {};
  const context: InsightMemoryContext = {};
  const rows = await readProfileMemory(db, actor, input.now).catch((error: unknown) => {
    if (error instanceof NeoTenantIsolationError || error instanceof ProfileMemoryError) return [];
    throw error;
  });
  for (const { category, value } of rows) {
    if (!input.relevance.includes(category) || !allowedValue(category, value)) continue;
    if (category === "profile" && (value === "operations" || value === "finance")) context.reportingFocus = value;
    if (category === "preference" && (value === "brief" || value === "standard")) context.summaryLength = value;
    if (category === "stable_fact" && (value === "weekly" || value === "monthly")) context.reportingRoutine = value;
  }
  if (input.summaryLength) context.summaryLength = input.summaryLength;
  // A maximum of three code-owned enum values. No event identifiers, history or raw text.
  // A fixed key order lets the same memory serialise identically for the selection cache and re-check.
  const { reportingFocus, summaryLength, reportingRoutine } = context;
  return {
    ...(reportingFocus ? { reportingFocus } : {}), ...(summaryLength ? { summaryLength } : {}),
    ...(reportingRoutine ? { reportingRoutine } : {}),
  };
}

async function lockProfileParticipant(db: AppDatabase, userId: string) {
  await db.queryOne("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
}

export async function eraseParticipantProfileMemory(db: AppDatabase, userId: string) {
  await db.transaction(async (tx) => {
    await lockProfileParticipant(tx, userId);
    await tx.execute("DELETE FROM neo_profile_memory WHERE participant_id = $1", [userId]);
    await tx.execute("DELETE FROM neo_profile_memory_events WHERE participant_id = $1", [userId]);
    await tx.execute("DELETE FROM neo_assistant_preferences WHERE participant_id = $1", [userId]);
  });
}

export async function hasParticipantProfileMemory(db: AppDatabase, userId: string) {
  return Boolean(await db.queryOne(`SELECT 1 WHERE EXISTS (SELECT 1 FROM neo_profile_memory WHERE participant_id = $1)
    OR EXISTS (SELECT 1 FROM neo_profile_memory_events WHERE participant_id = $1)
    OR EXISTS (SELECT 1 FROM neo_assistant_preferences WHERE participant_id = $1)`, [userId]));
}

export async function purgeExpiredProfileMemory(db: AppDatabase, now = new Date()) {
  const at = now.toISOString();
  await db.execute(`WITH expired AS (
    SELECT tenant_id, participant_id, category, purpose FROM neo_profile_memory
    WHERE expires_at <= $1 ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
  ) DELETE FROM neo_profile_memory USING expired
  WHERE (neo_profile_memory.tenant_id, neo_profile_memory.participant_id, neo_profile_memory.category, neo_profile_memory.purpose)
    = (expired.tenant_id, expired.participant_id, expired.category, expired.purpose)`, [at]);
  await db.execute(`WITH expired AS (
    SELECT sequence FROM neo_profile_memory_events WHERE expires_at <= $1
    ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
  ) DELETE FROM neo_profile_memory_events USING expired WHERE neo_profile_memory_events.sequence = expired.sequence`, [at]);
  await db.execute(`WITH expired AS (
    SELECT tenant_id, participant_id, purpose, kind FROM neo_assistant_preferences WHERE expires_at <= $1
    ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
  ) DELETE FROM neo_assistant_preferences USING expired
  WHERE (neo_assistant_preferences.tenant_id, neo_assistant_preferences.participant_id, neo_assistant_preferences.purpose, neo_assistant_preferences.kind)
    = (expired.tenant_id, expired.participant_id, expired.purpose, expired.kind)`, [at]);
}
