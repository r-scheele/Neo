import type { AppDatabase } from "../../shared/db";

import { assertStaffTenant, requireStaffCapability } from "./capability";
import type { StaffActivityCategory, StaffActivityHistoryEntry, StaffActivityHistoryFilter, StaffActor } from "./types";

type EventRow = {
  id: string;
  event_type: string;
  subject_type: string;
  subject_id: string;
  actor_id: string;
  source_event_id: string;
  metadata_json: string;
  created_at: string;
};

const CATEGORY_QUERIES: Record<Exclude<StaffActivityCategory, "staff">, { sql: string; subjectExpression: string }> = {
  confirmation: {
    sql: `SELECT events.id, events.action_type || ':' || events.status AS event_type, events.subject_type, events.subject_id,
           events.actor_id, COALESCE(events.confirmation_event_id, events.id) AS source_event_id, '{}' AS metadata_json, events.updated_at AS created_at
          FROM platform_pending_confirmations events WHERE events.tenant_id = $1 AND events.domain = 'homes'`,
    subjectExpression: "events.subject_id",
  },
  listing: {
    sql: `SELECT events.id, events.event_type, 'homes_listing' AS subject_type, events.listing_id AS subject_id,
                 events.actor_id, events.source_event_id, events.metadata_json, events.created_at
          FROM homes_listing_events events WHERE events.tenant_id = $1`,
    subjectExpression: "events.listing_id",
  },
  search: {
    sql: `SELECT events.id, events.event_type, 'homes_search' AS subject_type, events.subscription_id AS subject_id,
                events.actor_id, events.source_event_id, events.metadata_json, events.created_at
         FROM homes_search_events events WHERE events.tenant_id = $1 AND events.event_type NOT IN ('search_offer_rendered', 'search_offer_retired', 'search_offer_passed')`,
    subjectExpression: "events.subscription_id",
  },
  connection: {
    sql: `SELECT events.id, events.event_type, events.subject_type, events.subject_id,
                    events.actor_id, events.source_event_id, events.metadata_json, events.created_at
             FROM homes_connection_events events WHERE events.tenant_id = $1`,
    subjectExpression: "events.subject_id",
  },
  access: {
    sql: `SELECT events.id, events.event_type, 'homes_access_grant' AS subject_type, events.grant_id AS subject_id,
                events.actor_id, events.source_event_id, events.metadata_json, events.created_at
         FROM homes_access_events events WHERE events.tenant_id = $1`,
    subjectExpression: "events.grant_id",
  },
  journey: {
    sql: `SELECT events.id, events.event_type, 'homes_journey' AS subject_type, events.subject_id,
                  events.actor_id, events.source_event_id, events.metadata_json, events.created_at
           FROM homes_journey_events events WHERE events.tenant_id = $1 AND events.event_type NOT IN ('review_prompt_shown', 'review_prompt_retired')`,
    subjectExpression: "events.subject_id",
  },
};

function filterClause(subjectExpression: string): string {
  return `
       AND (${subjectExpression} = $2 OR $2::text IS NULL)
       AND (events.actor_id = $3 OR $3::text IS NULL)
       AND (events.created_at >= $4 OR $4::text IS NULL)
       AND (events.created_at <= $5 OR $5::text IS NULL)
     ORDER BY events.created_at DESC, events.id DESC
     LIMIT $6`;
}

/**
 * Activity history reads the recorded event tables. Nothing here is derived
 * or invented: an entry exists only because the Homes domain wrote the event.
 */
export async function listActivityHistory(
  db: AppDatabase,
  actor: StaffActor,
  filter: StaffActivityHistoryFilter = {},
): Promise<StaffActivityHistoryEntry[]> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canViewAuditHistory");
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const category = filter.category ?? "all";
  if (category !== "all" && category !== "staff" && !(category in CATEGORY_QUERIES)) throw new Error("Unknown activity category.");
  const categories: StaffActivityCategory[] = category === "all"
    ? ["listing", "search", "connection", "access", "journey", "confirmation"]
    : [category as StaffActivityCategory];
  const params = [
    actor.tenantId,
    filter.subjectId?.trim() || null,
    filter.actorId?.trim() || null,
    filter.fromTimestamp ?? null,
    filter.toTimestamp ?? null,
    limit + (filter.offset ?? 0),
  ];
  const entries: StaffActivityHistoryEntry[] = [];
  for (const current of categories) {
    if (current === "staff") continue;
    const rows = await db.query<EventRow>(`${CATEGORY_QUERIES[current].sql}${current === "confirmation" ? filterClause(CATEGORY_QUERIES[current].subjectExpression).replaceAll("events.created_at", "events.updated_at") : filterClause(CATEGORY_QUERIES[current].subjectExpression)}`, params);
    for (const row of rows) {
      entries.push({
        id: row.id,
        category: current,
        eventType: row.event_type,
        subjectType: row.subject_type,
        subjectId: row.subject_id,
        actorId: row.actor_id,
        sourceEventId: row.source_event_id,
        summary: `${row.event_type.replace(/_/g, " ")} on ${row.subject_type}`,
        metadata: safeJson(row.metadata_json),
        createdAt: row.created_at,
      });
    }
  }
  if (category === "all" || category === "staff") {
    const staffRows = await db.query<{
      id: string; action_type: string; subject_type: string; subject_id: string; actor_user_id: string;
      source_event_id: string; metadata_json: string; created_at: string; reason: string; outcome: string; actor_role: string;
    }>(
      `SELECT id, action_type, subject_type, subject_id, actor_user_id, source_event_id, metadata_json, created_at, reason, outcome, actor_role
       FROM homes_staff_action_events
       WHERE tenant_id = $1
         AND ($2::text IS NULL OR subject_id = $2)
         AND ($3::text IS NULL OR actor_user_id = $3)
         AND ($4::text IS NULL OR created_at >= $4)
         AND ($5::text IS NULL OR created_at <= $5)
       ORDER BY created_at DESC, id DESC
       LIMIT $6`,
      params,
    );
    for (const row of staffRows) {
      entries.push({
        id: row.id,
        category: "staff",
        eventType: row.action_type,
        subjectType: row.subject_type,
        subjectId: row.subject_id,
        actorId: row.actor_user_id,
        sourceEventId: row.source_event_id,
        summary: `${row.action_type.replace(/_/g, " ")} by ${row.actor_user_id} (${row.actor_role}): ${row.outcome}. Reason: ${row.reason}`,
        metadata: safeJson(row.metadata_json),
        createdAt: row.created_at,
      });
    }
  }
  return entries
    .sort((left, right) => (left.createdAt === right.createdAt ? left.id.localeCompare(right.id) : right.createdAt.localeCompare(left.createdAt)))
    .slice(filter.offset ?? 0, (filter.offset ?? 0) + limit);
}

function safeJson(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
