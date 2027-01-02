import type { AppDatabase } from "../db";
import type { ChannelRoute } from "../platform/channel-routing";
import { JOB_REPORT_FIELDS, JOB_REPORT_TEMPLATE_NAME, type JobReportCopy } from "./job-report";
import { hasOnlyKeys, instant, isInteger, isKey, isLanguage, isPurpose, notificationCategory, type NotificationIntent, type NotificationPurpose } from "./contract";

const templateStatuses = ["draft", "pending", "approved", "rejected", "paused", "disabled", "unavailable"] as const;
type TemplateStatus = typeof templateStatuses[number];
type TemplateCategory = "utility" | "marketing" | "authentication";
type Variable = { field: "count" | "phase" | "action" | typeof JOB_REPORT_FIELDS[number]; maxLength: number; sensitivity: "public" | "private" };
type QuickReply = { index: number; choiceKey: string };
type TemplateScope = { provider: string; accountId: string; environment: string };
type TemplateDefinition = {
  name: string; language: string; version: number; purpose: NotificationPurpose; category: TemplateCategory;
  eventTypes: readonly NotificationIntent["eventType"][];
  variables: Variable[]; quickReplies: QuickReply[];
};
export type NotificationTemplate = TemplateScope & TemplateDefinition & { status: TemplateStatus; lastVerifiedAt?: string };

export type NotificationTemplateSelection = {
  name: string;
  languageCode: string;
  bodyParameters: string[];
  quickReplies: QuickReply[];
};

type TemplateSnapshot = {
  name: string; language: string; version: number; status: TemplateStatus; category: TemplateCategory;
  bodyVariableCount: number; quickReplyIndices: number[];
};

function validDefinition(definition: TemplateDefinition) {
  return typeof definition.name === "string" && /^[a-z0-9_]{1,120}$/.test(definition.name) && isLanguage(definition.language)
    && isInteger(definition.version, 1, 2_147_483_647) && isPurpose(definition.purpose)
    && definition.category === notificationCategory(definition.purpose)
    && Array.isArray(definition.eventTypes) && definition.eventTypes.length > 0
    && (definition.purpose === "item_match_alerts"
      ? definition.eventTypes.length === 1 && definition.eventTypes[0] === "item_match"
        && definition.variables?.length === 1 && definition.variables[0]?.field === "count"
        && definition.variables[0].sensitivity === "public" && definition.quickReplies?.length === 0
      : definition.eventTypes.includes("reminder")
        // A reminder template says only that one is due, so it takes no values.
        ? definition.purpose === "task_updates" && definition.eventTypes.length === 1 && definition.variables?.length === 0
        : definition.eventTypes.every((event) => event === "task_progress" || event === "task_action_required"))
    && new Set(definition.eventTypes).size === definition.eventTypes.length
    && Array.isArray(definition.variables) && definition.variables.length <= 10
    && definition.variables.every((variable) => hasOnlyKeys(variable, ["field", "maxLength", "sensitivity"])
      && ["count", "phase", "action", ...JOB_REPORT_FIELDS].includes(variable.field) && isInteger(variable.maxLength, 1, 128)
      && ["public", "private"].includes(variable.sensitivity))
    // In a job report, one value repeated across slots reads as several different facts.
    && (definition.name !== JOB_REPORT_TEMPLATE_NAME
      || new Set(definition.variables.map(({ field }) => field)).size === definition.variables.length)
    && Array.isArray(definition.quickReplies) && definition.quickReplies.length <= 10
    && definition.quickReplies.every((reply) => hasOnlyKeys(reply, ["index", "choiceKey"])
      && isInteger(reply.index, 0, 9) && isKey(reply.choiceKey))
    && new Set(definition.quickReplies.map(({ index }) => index)).size === definition.quickReplies.length
    && new Set(definition.quickReplies.map(({ choiceKey }) => choiceKey)).size === definition.quickReplies.length;
}

export async function proposeNotificationTemplate(db: AppDatabase, scope: TemplateScope, definition: TemplateDefinition) {
  if (![scope.provider, scope.accountId, scope.environment].every(isKey) || !validDefinition(definition)) {
    throw new Error("Invalid notification template definition.");
  }
  const args = [scope.provider, scope.accountId, scope.environment, definition.name, definition.language, definition.version,
    definition.purpose, definition.category, JSON.stringify(definition.variables), JSON.stringify(definition.quickReplies), JSON.stringify([...definition.eventTypes].sort())];
  const result = await db.queryOne<{ same: boolean }>(
    `INSERT INTO neo_notification_templates (provider, account_id, environment, name, language, version,
        purpose, category, variables, quick_replies, event_types, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'draft')
      ON CONFLICT (provider, account_id, environment, name, language, version) DO UPDATE SET name = EXCLUDED.name
      RETURNING purpose = $7 AND category = $8 AND variables = $9::jsonb AND quick_replies = $10::jsonb AND event_types = $11::jsonb AS same`, args,
  );
  if (!result?.same) throw new Error("Notification template version conflicts with the saved definition.");
}

export function reconcileNotificationTemplateSnapshot(
  templates: readonly NotificationTemplate[], scope: TemplateScope, fetched: readonly TemplateSnapshot[], verifiedAt: string,
): NotificationTemplate[] {
  const at = instant(verifiedAt);
  if (!at || fetched.some((row) =>
    !templateStatuses.includes(row.status) || !isInteger(row.version, 1, 2_147_483_647)
    || !isInteger(row.bodyVariableCount, 0, 10) || !Array.isArray(row.quickReplyIndices)
    || row.quickReplyIndices.some((index) => !isInteger(index, 0, 9)))) {
    throw new Error("Invalid notification template snapshot.");
  }
  return templates.filter((row) => sameScope(row, scope)).map((template) => {
    if (template.lastVerifiedAt && template.lastVerifiedAt >= at) return template;
    const matches = fetched.filter((row) =>
      row.name === template.name && row.language === template.language && row.version === template.version);
    const [external] = matches;
    const matchesContract = matches.length === 1 && external.category === template.category
      && external.bodyVariableCount === template.variables.length
      && external.quickReplyIndices.length === template.quickReplies.length
      && template.quickReplies.every(({ index }) => external.quickReplyIndices.includes(index));
    return { ...template, lastVerifiedAt: at, status: matchesContract ? external.status : "unavailable" };
  });
}

export async function saveNotificationTemplateSnapshot(
  db: AppDatabase, scope: TemplateScope, fetched: readonly TemplateSnapshot[], verifiedAt: string,
) {
  await db.transaction(async (tx) => {
    const templates = await loadNotificationTemplates(tx, scope, true);
    for (const template of reconcileNotificationTemplateSnapshot(templates, scope, fetched, verifiedAt)) {
      await tx.execute(
        `UPDATE neo_notification_templates SET status = $7, last_verified_at = $8
         WHERE provider = $1 AND account_id = $2 AND environment = $3 AND name = $4 AND language = $5 AND version = $6
           AND (last_verified_at IS NULL OR last_verified_at < $8)`,
        [scope.provider, scope.accountId, scope.environment, template.name, template.language, template.version,
          template.status, template.lastVerifiedAt],
      );
    }
  });
}

export function loadNotificationTemplates(db: AppDatabase, scope: TemplateScope, lock = false) {
  return db.query<Omit<NotificationTemplate, "lastVerifiedAt"> & { lastVerifiedAt: Date | null }>(
    `SELECT provider, account_id AS "accountId", environment, name, language, version, purpose, category, status, variables,
      quick_replies AS "quickReplies", event_types AS "eventTypes", last_verified_at AS "lastVerifiedAt"
     FROM neo_notification_templates WHERE provider = $1 AND account_id = $2 AND environment = $3
     ORDER BY version DESC, name${lock ? " FOR UPDATE" : ""}`,
    [scope.provider, scope.accountId, scope.environment],
  ).then((rows) => rows.map((row) => ({ ...row, lastVerifiedAt: row.lastVerifiedAt?.toISOString() })));
}

function sameScope(left: TemplateScope, right: TemplateScope) {
  return left.provider === right.provider && left.accountId === right.accountId && left.environment === right.environment;
}

export function currentNotificationTemplates(
  templates: readonly NotificationTemplate[], route: ChannelRoute, language: string, purpose: NotificationPurpose, now: string, maxAgeMs: number,
) {
  const scoped = templates.filter(candidate => sameScope(candidate, route) && candidate.language === language);
  return scoped.filter(template => {
    const age = Date.parse(now) - Date.parse(template.lastVerifiedAt ?? "");
    return template.purpose === purpose && template.status === "approved" && validDefinition(template)
      && age >= 0 && age < maxAgeMs
      && !scoped.some(other => other.name === template.name && other.version > template.version);
  });
}

export function selectNotificationTemplate(
  templates: readonly NotificationTemplate[], route: ChannelRoute, intents: readonly NotificationIntent[], now: string, maxAgeMs: number, report?: JobReportCopy,
): NotificationTemplateSelection | undefined {
  const [first] = intents;
  if (!first || intents.some((intent) => intent.sensitivity !== "public" && intent.eventType !== "reminder")) return;
  const scoped = currentNotificationTemplates(templates, route, first.language, first.purpose, now, maxAgeMs);
  for (const template of scoped.sort((a, b) => a.name.localeCompare(b.name, "en") || b.version - a.version)) {
    // A job report is only ever told through its own template.
    // The template words counts, so an outage must never fill it with zeros.
    if (report && (report.outage || template.name !== JOB_REPORT_TEMPLATE_NAME)) continue;
    if (intents.some((intent) => !template.eventTypes.includes(intent.eventType))) continue;
    const digest = first.delivery.mode === "daily_digest" || first.delivery.mode === "weekly_digest";
    const values = report ? report.values : digest ? { count: intents.length } : first.data;
    const bodyParameters = template.variables.map((variable) => {
      const value = Object.hasOwn(values, variable.field) ? String(values[variable.field as keyof typeof values]) : undefined;
      return variable.sensitivity === "public" && value && value.length <= variable.maxLength && !/[\r\n\t]/.test(value)
        ? value : undefined;
    });
    if (bodyParameters.some((value) => value === undefined)) continue;
    return { name: template.name, languageCode: template.language, bodyParameters: bodyParameters as string[], quickReplies: template.quickReplies };
  }
}
