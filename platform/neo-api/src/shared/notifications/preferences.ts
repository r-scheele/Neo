import type { AppDatabase } from "../db";
import { withdrawDemandAlerts } from "../../neo-core/demand-requests";
import { canonicalParticipantPhoneKeyOf, withCanonicalParticipantLock } from "../identity";
import type { InboxEvent } from "../durable-queue";
import type { ChannelRoute } from "../platform/channel-routing";
import type { WhatsAppInboundWebhookEvent } from "../whatsapp-contracts";
import { DEFAULT_NOTIFICATION_TIMEZONE, hasOnlyKeys, instant, isInteger, isPurpose, isTimezone, notificationCategory, NOTIFICATION_PURPOSES, type NotificationPurpose } from "./contract";
import { DEFAULT_NOTIFICATION_PREFERENCES, type NotificationPreferences } from "./policy";
import { nextMonday } from "./time";

export async function notificationParticipant(db: AppDatabase, participantId: string) {
  const user = await db.queryOne<{ phone: string }>(
    `SELECT phone_number AS phone FROM users WHERE id = $1 AND identity_state = 'active'
       AND NOT EXISTS (SELECT 1 FROM neo_task_erased_participants WHERE participant_id = $1)`, [participantId],
  );
  return user && canonicalParticipantPhoneKeyOf(user.phone) === user.phone ? user : undefined;
}

export async function withNotificationParticipant<T>(
  db: AppDatabase, participantId: string, action: (tx: AppDatabase, phone: string) => Promise<T>,
): Promise<T> {
  const participant = await notificationParticipant(db, participantId);
  if (!participant) throw new Error("Notification participant not found.");
  return await withCanonicalParticipantLock(db, participant.phone, async (tx) => {
    if ((await notificationParticipant(tx, participantId))?.phone !== participant.phone) {
      throw new Error("Notification participant not found.");
    }
    return await action(tx, participant.phone);
  });
}

/** A customer's own choice is newer than any message still waiting, so apply those first. */
function withNotificationChoice<T>(db: AppDatabase, participantId: string, action: (tx: AppDatabase) => Promise<T>) {
  return withNotificationParticipant(db, participantId, async (tx, phone) => {
    while (!await syncNotificationInbox(tx, participantId, phone));
    return await action(tx);
  });
}

export async function getNotificationPreferences(db: AppDatabase, participantId: string): Promise<NotificationPreferences> {
  const row = await db.queryOne<Omit<NotificationPreferences, "pausedUntil"> & { pausedUntil: Date | null }>(
    `SELECT opted_out AS "optedOut", marketing_opted_out AS "marketingOptedOut", paused_until AS "pausedUntil", timezone, quiet_from AS "quietFrom",
      quiet_to AS "quietTo", daily_cap AS "dailyCap", digest_minute AS "digestMinute", weekly_day AS "weeklyDay",
      delivery_preference AS "deliveryPreference", include_no_change AS "includeNoChange"
     FROM neo_notification_preferences WHERE participant_id = $1`, [participantId],
  );
  return row ? { ...row, pausedUntil: row.pausedUntil?.toISOString() } : DEFAULT_NOTIFICATION_PREFERENCES;
}

type PreferencePatch = Partial<Omit<NotificationPreferences, "pausedUntil" | "marketingOptedOut">> & { pausedUntil?: string | null };

export async function setNotificationPreferences(db: AppDatabase, participantId: string, patch: PreferencePatch) {
  if (!hasOnlyKeys(patch, ["optedOut", "pausedUntil", "timezone", "quietFrom", "quietTo", "dailyCap", "digestMinute", "weeklyDay", "deliveryPreference", "includeNoChange"])
    || (patch.deliveryPreference !== undefined && !["all", "action_required", "on_demand"].includes(patch.deliveryPreference))
    || (patch.includeNoChange !== undefined && typeof patch.includeNoChange !== "boolean")
    || (patch.optedOut !== undefined && typeof patch.optedOut !== "boolean")
    || (patch.pausedUntil != null && !instant(patch.pausedUntil))
    || (patch.timezone !== undefined && !isTimezone(patch.timezone))
    || !([patch.quietFrom, patch.quietTo, patch.digestMinute].every((value) => value === undefined || isInteger(value, 0, 1439)))
    || (patch.dailyCap !== undefined && !isInteger(patch.dailyCap, 0, 100))
    || (patch.weeklyDay !== undefined && !isInteger(patch.weeklyDay, 0, 6))) throw new Error("Invalid notification preferences.");
  await withNotificationChoice(db, participantId, (tx) => writePreferences(tx, participantId, patch));
}

async function writePreferences(db: AppDatabase, participantId: string, patch: PreferencePatch, at = new Date().toISOString()) {
  const before = await getNotificationPreferences(db, participantId);
  const prefs = { ...before, ...patch };
  await db.execute(
    `INSERT INTO neo_notification_preferences
       (participant_id, opted_out, paused_until, timezone, quiet_from, quiet_to, daily_cap, digest_minute, weekly_day, delivery_preference, include_no_change)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (participant_id) DO UPDATE SET opted_out = EXCLUDED.opted_out, paused_until = EXCLUDED.paused_until,
       timezone = EXCLUDED.timezone, quiet_from = EXCLUDED.quiet_from, quiet_to = EXCLUDED.quiet_to,
       daily_cap = EXCLUDED.daily_cap, digest_minute = EXCLUDED.digest_minute, weekly_day = EXCLUDED.weekly_day, delivery_preference = EXCLUDED.delivery_preference, include_no_change = EXCLUDED.include_no_change`,
    [participantId, prefs.optedOut, prefs.pausedUntil ?? null, prefs.timezone ?? null, prefs.quietFrom, prefs.quietTo,
      prefs.dailyCap, prefs.digestMinute, prefs.weeklyDay, prefs.deliveryPreference, prefs.includeNoChange],
  );
  if (prefs.digestMinute !== before.digestMinute) {
    // The next summary keeps its local date and moves to the new time. A timezone change keeps the saved slot.
    await db.execute(
      `UPDATE neo_notification_deliveries SET period_ends_at = period_ends_at + make_interval(mins => $2)
       WHERE id IN (SELECT DISTINCT ON (period_scope) id FROM neo_notification_deliveries
         WHERE participant_id = $1 AND period_scope IS NOT NULL ORDER BY period_scope, created_at DESC, id DESC)`,
      [participantId, prefs.digestMinute - before.digestMinute],
    );
  }
  if (patch.timezone !== undefined || patch.digestMinute !== undefined || patch.weeklyDay !== undefined) {
    await db.execute(
      `UPDATE neo_notification_intents SET digest_due_at = LEAST(digest_due_at, created_at)
       WHERE participant_id = $1 AND delivery_id IS NULL AND suppressed_reason IS NULL AND digest_due_at IS NOT NULL`,
      [participantId],
    );
  }
  if (patch.optedOut === true) {
    await db.execute("UPDATE neo_notification_preferences SET opted_out_at = GREATEST(opted_out_at, $2) WHERE participant_id = $1", [participantId, at]);
    await db.execute("UPDATE neo_notification_permissions SET granted = FALSE WHERE participant_id = $1 AND scope = 'purpose'", [participantId]);
    await suppressOutstanding(db, participantId, "opted_out");
    await withdrawDemandAlerts(db, participantId);
    await withdrawPriceWatches(db, participantId);
    await cancelLegacyRetentionNotifications(db, participantId);
  }
}

/**
 * Records the permission given by confirming a reminder. Call inside the confirming transaction, naming the
 * turn that carried the confirmation. False means a stop applies (STOP, or a stop of task updates received
 * after that turn): nothing was granted, so delivery must not be promised.
 */
export async function grantReminderPermission(
  tx: AppDatabase, participantId: string, confirmation: { routeId: string; eventId: string },
): Promise<boolean> {
  return await withNotificationChoice(tx, participantId, async (held) => {
    if ((await getNotificationPreferences(held, participantId)).optedOut) return false;
    // After a stop, only a stored turn received later may grant. A turn that cannot be found proves nothing.
    const later = await held.queryOne(
      `SELECT 1 FROM neo_notification_permissions permission
       LEFT JOIN inbox_events event ON event.id = $2 OR event.provider_event_id IN ($2, $3)
       WHERE permission.participant_id = $1 AND permission.scope = 'purpose' AND permission.scope_key = 'task_updates'
         AND permission.stopped_receipt_order IS NOT NULL
         AND (event.receipt_order IS NULL OR permission.stopped_receipt_order > event.receipt_order) LIMIT 1`,
      [participantId, confirmation.eventId, `${confirmation.routeId}:${confirmation.eventId}`],
    );
    if (later) return false;
    // Do not drain again after checking receipt order. A newer STOP must remain queued for the next sync.
    await writeConsent(held, participantId, "task_updates", true);
    return true;
  });
}

export async function setNotificationPurposeConsent(
  db: AppDatabase, participantId: string, purpose: NotificationPurpose, granted: boolean,
) {
  if (!isPurpose(purpose) || typeof granted !== "boolean") throw new Error("Invalid notification consent.");
  await withNotificationChoice(db, participantId, async (tx) => {
    await writeConsent(tx, participantId, purpose, granted);
    // Only a fresh marketing opt-in clears a provider opt-out. Meta can still refuse the next send.
    if (granted && notificationCategory(purpose) === "marketing") {
      await tx.execute("UPDATE neo_notification_preferences SET marketing_opted_out = FALSE WHERE participant_id = $1", [participantId]);
    }
  });
}

async function writeConsent(db: AppDatabase, participantId: string, purpose: NotificationPurpose, granted: boolean) {
  await db.execute(
    `INSERT INTO neo_notification_permissions (participant_id, scope, scope_key, granted) VALUES ($1, 'purpose', $2, $3)
     ON CONFLICT (participant_id, scope, scope_key) DO UPDATE SET granted = EXCLUDED.granted`, [participantId, purpose, granted],
  );
  if (!granted) await suppressOutstanding(db, participantId, "consent_required", purpose);
  if (!granted && purpose === "item_match_alerts") await withdrawDemandAlerts(db, participantId);
  if (!granted && purpose === "price_drop_alerts") await withdrawPriceWatches(db, participantId);
}

// Only item rows are read as JSON: a saved search holds the person's own words, which a STOP must never choke on.
// Each watched item was agreed to on its own. After a stop, a later tap for one item restores no other.
async function withdrawPriceWatches(db: AppDatabase, participantId: string) {
  await db.execute(
    `UPDATE buyer_saved_intents SET snapshot_json = (snapshot_json::jsonb - 'priceWatch')::text
     WHERE buyer_id = $1 AND CASE WHEN intent_type = 'product' THEN snapshot_json::jsonb ->> 'priceWatch' = 'true' END`, [participantId],
  );
}

async function stopMarketing(db: AppDatabase, participantId: string) {
  for (const purpose of MARKETING_PURPOSES) await writeConsent(db, participantId, purpose, false);
}

async function suppressOutstanding(db: AppDatabase, participantId: string, reason: string, purpose?: NotificationPurpose) {
  await db.execute(
    `UPDATE neo_notification_intents intent SET suppressed_reason = $2
     WHERE intent.participant_id = $1 AND ($3::text IS NULL OR intent.purpose = $3) AND intent.suppressed_reason IS NULL
       AND (intent.delivery_id IS NULL OR EXISTS (SELECT 1 FROM neo_notification_deliveries delivery
         WHERE delivery.id = intent.delivery_id AND delivery.state IN ('queued', 'deferred')
           AND NOT EXISTS (SELECT 1 FROM neo_notification_attempts attempt
             WHERE attempt.delivery_id = delivery.id AND attempt.state IN ('started', 'unknown'))))`,
    [participantId, reason, purpose ?? null],
  );
}

export async function setNotificationPause(
  db: AppDatabase, participantId: string,
  scope: { purpose: NotificationPurpose } | { taskId: string }, until: string | null,
) {
  if (until !== null && !instant(until)) throw new Error("Invalid notification pause timestamp.");
  await withNotificationChoice(db, participantId, async (tx) => {
    const purpose = "purpose" in scope;
    if (purpose ? !isPurpose(scope.purpose) :
      !await tx.queryOne("SELECT id FROM neo_tasks WHERE id = $1 AND participant_id = $2", [scope.taskId, participantId])) {
      throw new Error("Notification pause scope not found.");
    }
    await tx.execute(
      `INSERT INTO neo_notification_permissions (participant_id, scope, scope_key, paused_until) VALUES ($1, $2, $3, $4)
       ON CONFLICT (participant_id, scope, scope_key) DO UPDATE SET paused_until = EXCLUDED.paused_until`,
      [participantId, purpose ? "purpose" : "task", purpose ? scope.purpose : scope.taskId, until],
    );
  });
}

/** A restriction only: it grants nothing, and STOP or a later opt-in leaves it as the participant set it. */
export async function setNotificationWeekendsOnly(
  db: AppDatabase, participantId: string, purpose: NotificationPurpose, weekendsOnly: boolean,
) {
  if (!isPurpose(purpose) || typeof weekendsOnly !== "boolean") throw new Error("Invalid notification days.");
  await withNotificationChoice(db, participantId, async (tx) => {
    await tx.execute(
      `INSERT INTO neo_notification_permissions (participant_id, scope, scope_key, weekends_only) VALUES ($1, 'purpose', $2, $3)
       ON CONFLICT (participant_id, scope, scope_key) DO UPDATE SET weekends_only = EXCLUDED.weekends_only`,
      [participantId, purpose, weekendsOnly],
    );
    // A delivery held for Saturday is looked at again now rather than on Saturday.
    if (!weekendsOnly) await tx.execute(
      `UPDATE outbox_commands SET next_attempt_at = now() WHERE id IN (SELECT outbox_id FROM neo_notification_deliveries
         WHERE participant_id = $1 AND state = 'deferred' AND reason_code = 'weekends_only')`, [participantId]);
  });
}

export function getNotificationPermission(db: AppDatabase, participantId: string, scope: "purpose" | "task", key: string) {
  return db.queryOne<{ granted: boolean; pausedUntil: Date | null; weekendsOnly: boolean }>(
    `SELECT granted, paused_until AS "pausedUntil", weekends_only AS "weekendsOnly" FROM neo_notification_permissions
     WHERE participant_id = $1 AND scope = $2 AND scope_key = $3`, [participantId, scope, key],
  ).then((row) => row && ({ ...row, pausedUntil: row.pausedUntil?.toISOString() }));
}

type StopCommand = { kind: "stop_all" | "stop_marketing" } | { kind: "stop_purpose"; purpose: NotificationPurpose };
/** Choices taken from the inbound message itself, without waiting for a conversation reply. */
type IngressCommand = StopCommand | { kind: "opt_in" };
type Command = IngressCommand
  | { kind: "pause_until_monday" | "resume" | "list" | "help" }
  | { kind: "digest_time"; minute: number };

const MARKETING_PURPOSES = NOTIFICATION_PURPOSES.filter((purpose) => notificationCategory(purpose) === "marketing");
const STOPPED_REPLIES: Record<NotificationPurpose, string> = {
  item_match_alerts: "Item alerts are off.",
  task_updates: "Task updates are off.", job_updates: "Job updates are off.", price_drop_alerts: "Price drop alerts are off.",
  apartment_match_alerts: "Apartment alerts are off.", scholarship_match_alerts: "Scholarship alerts are off.",
};

export function parseNotificationCommand(body: unknown): Command | undefined {
  if (typeof body !== "string" || body.length > 120) return;
  const text = body.trim().toLowerCase().replace(/[ \t]+/g, " ")
    .replace(/[.!?]+$/g, "").replace(/^please,? /, "").replace(/,? please$/, "").replace(/[.!?]+$/g, "");
  if (["stop", "stop all", "stop all notifications", "stop notifications", "stop messages", "stop alerts", "stop all alerts",
    "unsubscribe", "opt out", "opt-out"].includes(text)) {
    return { kind: "stop_all" };
  }
  // A bare "start" opens ordinary conversations, so opting back in names what it turns on.
  if (["start notifications", "start alerts", "turn on notifications", "subscribe", "opt in", "opt-in"].includes(text)) {
    return { kind: "opt_in" };
  }
  if (text === "stop item alerts") return { kind: "stop_purpose", purpose: "item_match_alerts" };
  if (text === "stop promotions") return { kind: "stop_marketing" };
  if (text === "stop price alerts" || text === "stop price drop alerts") return { kind: "stop_purpose", purpose: "price_drop_alerts" };
  if (text === "stop apartment alerts") return { kind: "stop_purpose", purpose: "apartment_match_alerts" };
  if (text === "stop scholarship alerts") return { kind: "stop_purpose", purpose: "scholarship_match_alerts" };
  if (text === "stop job updates") return { kind: "stop_purpose", purpose: "job_updates" };
  if (text === "stop task updates") return { kind: "stop_purpose", purpose: "task_updates" };
  if (text === "pause everything until monday") return { kind: "pause_until_monday" };
  if (text === "resume") return { kind: "resume" };
  if (text === "what notifications have i enabled" || text === "what notifications have i enabled?") return { kind: "list" };
  if (text === "help") return { kind: "help" };
  const match = /^send my summaries at (1[0-2]|[1-9])(?::([0-5]\d))? ?(am|pm)$/.exec(text);
  if (match) return { kind: "digest_time", minute: (Number(match[1]) % 12 + (match[3] === "pm" ? 12 : 0)) * 60 + Number(match[2] ?? 0) };
}

export function notificationCommandReply(command: Command, enabled: readonly NotificationPurpose[] = []): string {
  switch (command.kind) {
    case "stop_all": return "Proactive notifications are off. To allow them again, reply START NOTIFICATIONS.";
    case "opt_in": return "Notifications are allowed again. Nothing is turned on until you choose the updates you want.";
    case "stop_marketing": return "Price drop, apartment and scholarship alerts are off.";
    case "stop_purpose": return STOPPED_REPLIES[command.purpose];
    case "pause_until_monday": return "Notifications are paused until Monday.";
    case "digest_time": return "Your summary time is saved.";
    case "resume": return "Your temporary notification pause is cleared. Your opt-in choices are still in effect.";
    case "list": return enabled.length ? `Enabled: ${enabled.map((purpose) => purpose.replaceAll("_", " ")).join(", ")}.` : "You have no proactive notifications enabled.";
    case "help": return "To turn off proactive notifications, reply STOP. To allow them again, reply START NOTIFICATIONS. To see your choices, ask what notifications you have enabled.";
  }
}

export function notificationRouteBinding(route: ChannelRoute) {
  return JSON.stringify([route.provider, route.environment, route.accountId, route.addressId, route.tenantId, route.domain]);
}

export type VerifiedNotificationIngress = {
  phone: string;
  routeId: string;
  routeBinding: string;
  occurredAt?: string;
  command?: IngressCommand;
};

function metaQuickReplyTitle(event: WhatsAppInboundWebhookEvent): unknown {
  try {
    const envelope = event.rawPayload as { entry?: Array<{ changes?: Array<{ value?: { messages?: Array<{
      id?: string; type?: string; interactive?: { type?: string; button_reply?: { title?: unknown } };
    }> } }> }> };
    for (const entry of envelope.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const message = change.value?.messages?.find((candidate) => candidate.id === event.providerMessageId);
        if (message?.type === "interactive" && message.interactive?.type === "button_reply") {
          return message.interactive.button_reply?.title;
        }
      }
    }
  } catch {
    return undefined;
  }
}

export function verifiedNotificationIngress(route: ChannelRoute, event: WhatsAppInboundWebhookEvent): VerifiedNotificationIngress | undefined {
  const phone = canonicalParticipantPhoneKeyOf(event.fromPhoneNumber);
  if (!phone || !["commerce", "homes"].includes(route.domain)) return;
  const controls = event.messageType === "interactive" || event.messageType === "template"
    ? [event.body, "buttonText" in event ? event.buttonText : undefined,
      "title" in event ? event.title : undefined, metaQuickReplyTitle(event)]
    : event.messageType === "text" ? [event.body] : [];
  const command = controls.map(parseNotificationCommand).find((intent): intent is IngressCommand =>
    intent?.kind === "stop_all" || intent?.kind === "stop_marketing" || intent?.kind === "stop_purpose" || intent?.kind === "opt_in");
  return { phone, routeId: route.routeId, routeBinding: notificationRouteBinding(route), occurredAt: instant(event.occurredAt), command };
}

/** Stored by the statement that first stores the inbox event, so acceptance never loses a STOP. */
export function notificationIngressAlongside(ingress: VerifiedNotificationIngress, receivedAt: string) {
  const { command, occurredAt } = ingress;
  return {
    params: [ingress.phone, ingress.routeId, ingress.routeBinding, occurredAt && occurredAt <= receivedAt ? occurredAt : null,
      command?.kind ?? null, command?.kind === "stop_purpose" ? command.purpose : null],
    insert: (first: number) =>
      `INSERT INTO neo_notification_ingress
         (inbox_event_id, receipt_order, phone, route_id, route_binding, window_at, command, purpose)
       SELECT id, receipt_order, $${first}, $${first + 1}, $${first + 2}, $${first + 3}, $${first + 4}, $${first + 5} FROM inserted`,
  };
}

/** Call in the transaction that first stores the inbox event, so acceptance never loses a STOP. */
export async function recordNotificationIngress(tx: AppDatabase, event: InboxEvent, ingress: VerifiedNotificationIngress) {
  const { command, occurredAt } = ingress;
  await tx.execute(
    `INSERT INTO neo_notification_ingress
       (inbox_event_id, receipt_order, phone, route_id, route_binding, window_at, command, purpose)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [event.id, event.receiptOrder, ingress.phone, ingress.routeId, ingress.routeBinding,
      occurredAt && occurredAt <= event.createdAt ? occurredAt : null, command?.kind ?? null,
      command?.kind === "stop_purpose" ? command.purpose : null],
  );
}

/**
 * Applies waiting facts now if the participant lock is free. Never waits: ingress must not hold a connection
 * behind another holder. Sends and explicit choices apply anything left, under the same lock.
 */
export async function applyVerifiedNotificationIngress(db: AppDatabase, phone: string) {
  await db.transaction(async (tx) => {
    await tx.tryWithAdvisoryLock?.(`canonical-participant:${phone}`, async () => {
      const user = await tx.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number = $1 AND identity_state = 'active'", [phone]);
      if (user && await notificationParticipant(tx, user.id)) await syncNotificationInbox(tx, user.id, phone);
    });
  });
}

/**
 * Whether this person ever stopped apartment alerts: STOP, "stop apartment alerts" or "stop promotions", applied or
 * still waiting. One statement, so it can be the last read before a send. START does not undo it, and nothing does yet:
 * Homes has no safe way to tell an agreement given after the stop from one given before it. Every version already saves
 * what this reads.
 */
export async function apartmentAlertsStopped(db: AppDatabase, phone: string): Promise<boolean> {
  return Boolean(await db.queryOne(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM neo_notification_ingress WHERE phone = $1
         AND (command IN ('stop_all', 'stop_marketing') OR command = 'stop_purpose' AND purpose = 'apartment_match_alerts'))
       OR EXISTS (SELECT 1 FROM users person JOIN neo_notification_preferences choice ON choice.participant_id = person.id
         WHERE person.phone_number = $1 AND (choice.opted_out OR choice.opted_out_at IS NOT NULL))
       OR EXISTS (SELECT 1 FROM users person JOIN neo_notification_permissions permission ON permission.participant_id = person.id
         WHERE person.phone_number = $1 AND permission.scope = 'purpose' AND permission.scope_key = 'apartment_match_alerts'
           AND (NOT permission.granted OR permission.stopped_receipt_order IS NOT NULL))`, [phone]));
}

// A late turn may report the opt-out, but must never apply a pending command itself.
export async function hasAppliedNotificationStop(db: AppDatabase, participantId: string, inboxEventId: string) {
  return Boolean(await db.queryOne(
    `SELECT 1 FROM neo_notification_preferences WHERE participant_id = $1 AND opted_out
       AND NOT EXISTS (SELECT 1 FROM neo_notification_ingress WHERE inbox_event_id = $2)`,
    [participantId, inboxEventId],
  ));
}

export async function applyNotificationIngressForEvent(db: AppDatabase, inboxEventId: string) {
  const row = await db.queryOne<{ phone: string }>("SELECT phone FROM neo_notification_ingress WHERE inbox_event_id = $1", [inboxEventId]);
  if (row) await applyVerifiedNotificationIngress(db, row.phone);
}

/** Called under the canonical participant lock. Returns false while more than one batch is still waiting. */
export async function syncNotificationInbox(tx: AppDatabase, participantId: string, phone: string) {
  const pending = await tx.query<{
    id: string; routeId: string; routeBinding: string; windowAt: Date | null;
    command: IngressCommand["kind"] | null; purpose: NotificationPurpose | null; receiptOrder: string;
  }>(
    `SELECT inbox_event_id AS id, route_id AS "routeId", route_binding AS "routeBinding", window_at AS "windowAt", command, purpose, receipt_order AS "receiptOrder"
     FROM neo_notification_ingress WHERE phone = $1 ORDER BY receipt_order LIMIT 101`, [phone],
  );
  const batch = pending.slice(0, 100);
  for (const { routeId, routeBinding, windowAt, command, purpose, receiptOrder } of batch) {
    if (windowAt) {
      await tx.execute(
        `INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (participant_id, route_id, route_binding) DO UPDATE
         SET last_inbound_at = GREATEST(neo_notification_windows.last_inbound_at, EXCLUDED.last_inbound_at)`,
        [participantId, routeId, routeBinding, windowAt.toISOString()],
      );
    }
    if (command === "stop_all") await writePreferences(tx, participantId, { optedOut: true }, windowAt?.toISOString());
    // An undated or older opt-in never overrides a stop. Purpose grants stay withdrawn.
    if (command === "opt_in" && windowAt) {
      await tx.execute(
        `UPDATE neo_notification_preferences SET opted_out = FALSE
          WHERE participant_id = $1 AND (opted_out_at IS NULL OR opted_out_at < $2)`, [participantId, windowAt.toISOString()],
      );
    }
    if (command === "stop_marketing") await stopMarketing(tx, participantId);
    if (command === "stop_purpose" && purpose) await writeConsent(tx, participantId, purpose, false);
    const stopped = command === "stop_all" ? "task_updates" : command === "stop_purpose" ? purpose : null;
    if (stopped) await tx.execute(
      `INSERT INTO neo_notification_permissions (participant_id, scope, scope_key, granted, stopped_receipt_order)
       VALUES ($1, 'purpose', $2, FALSE, $3) ON CONFLICT (participant_id, scope, scope_key)
       DO UPDATE SET stopped_receipt_order = GREATEST(neo_notification_permissions.stopped_receipt_order, EXCLUDED.stopped_receipt_order)`,
      [participantId, stopped, receiptOrder],
    );
  }
  if (batch.length) await tx.execute("DELETE FROM neo_notification_ingress WHERE inbox_event_id = ANY($1::text[])", [batch.map((row) => row.id)]);
  return pending.length <= 100;
}

export async function recordProviderMarketingOptOut(db: AppDatabase, participantId: string) {
  await db.execute(
    `INSERT INTO neo_notification_preferences (participant_id, marketing_opted_out) VALUES ($1, TRUE)
     ON CONFLICT (participant_id) DO UPDATE SET marketing_opted_out = TRUE`, [participantId],
  );
  for (const purpose of MARKETING_PURPOSES) {
    await db.execute(
      `UPDATE neo_notification_permissions SET granted = FALSE WHERE participant_id = $1 AND scope = 'purpose' AND scope_key = $2`,
      [participantId, purpose],
    );
    await suppressOutstanding(db, participantId, "provider_opt_out", purpose);
    if (purpose === "price_drop_alerts") await withdrawPriceWatches(db, participantId);
  }
  await withdrawDemandAlerts(db, participantId);
}

async function cancelLegacyRetentionNotifications(db: AppDatabase, participantId: string) {
  const now = new Date().toISOString();
  await db.execute(
    `UPDATE outbox_commands SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
       error_type = 'NotificationOptOut', updated_at = $2
     WHERE aggregate_type = 'retention_notification' AND aggregate_id = $1
       AND status IN ('pending', 'retry', 'processing')
       -- A send already started keeps its command, so its outcome can be recorded. The claim refuses any repeat.
       AND NOT EXISTS (SELECT 1 FROM buyer_notification_deliveries delivery
         WHERE delivery.outbox_command_id = outbox_commands.id AND delivery.send_started_at IS NOT NULL)`, [participantId, now],
  );
  await db.execute(
    `UPDATE buyer_notification_deliveries SET status = 'cancelled', updated_at = $2
     WHERE buyer_id = $1 AND status = 'scheduled'`, [participantId, now],
  );
  await db.execute(
    `UPDATE buyer_notification_consents SET status = 'withdrawn', withdrawn_at = $2, updated_at = $2
     WHERE buyer_id = $1 AND status = 'granted'`, [participantId, now],
  );
}

export async function withLegacyNotificationPolicy<T>(
  db: AppDatabase, participantId: string, action: (tx: AppDatabase, blocked: boolean) => Promise<T>,
) {
  const user = await db.queryOne<{ phone_number: string }>(
    "SELECT phone_number FROM users WHERE id = $1 AND identity_state = 'active'", [participantId],
  );
  if (!user || !canonicalParticipantPhoneKeyOf(user.phone_number)) return await action(db, true);
  return await withCanonicalParticipantLock(db, user.phone_number, async (tx, phone) => {
    const active = await notificationParticipant(tx, participantId);
    const current = active ? await syncNotificationInbox(tx, participantId, phone) : false;
    return await action(tx, !current || (await getNotificationPreferences(tx, participantId)).optedOut);
  });
}

export async function applyNotificationCommand(
  db: AppDatabase, participantId: string, command: NonNullable<ReturnType<typeof parseNotificationCommand>>, now: string,
) {
  return await withNotificationChoice(db, participantId, async (tx) => {
    const prefs = await getNotificationPreferences(tx, participantId);
    if (command.kind === "stop_all") await writePreferences(tx, participantId, { optedOut: true });
    if (command.kind === "stop_marketing") await stopMarketing(tx, participantId);
    if (command.kind === "stop_purpose") await writeConsent(tx, participantId, command.purpose, false);
    if (command.kind === "pause_until_monday") {
      await writePreferences(tx, participantId, { pausedUntil: nextMonday(now, prefs.timezone ?? DEFAULT_NOTIFICATION_TIMEZONE) });
    }
    if (command.kind === "resume") {
      await writePreferences(tx, participantId, { pausedUntil: null });
      await tx.execute(
        `UPDATE outbox_commands command SET next_attempt_at = $2
         FROM neo_notification_deliveries delivery WHERE delivery.participant_id = $1 AND delivery.outbox_id = command.id
           AND delivery.state = 'deferred' AND delivery.reason_code = 'paused' AND command.status = 'pending'`,
        [participantId, now],
      );
    }
    if (command.kind === "digest_time") {
      await writePreferences(tx, participantId, { digestMinute: command.minute });
      const from = prefs.quietFrom;
      const to = prefs.quietTo;
      const quiet = from < to ? command.minute >= from && command.minute < to
        : from > to && (command.minute >= from || command.minute < to);
      if (quiet) return "Your summary time is saved. Summaries will wait until quiet hours end.";
    }
    // Only the dated inbound message lifts a STOP. Entering here has already applied it.
    if (command.kind === "opt_in" && prefs.optedOut) {
      return "Notifications are still off. To allow them again, reply START NOTIFICATIONS.";
    }
    const grants = command.kind === "list" && !prefs.optedOut
      ? await tx.query<{ purpose: NotificationPurpose }>(
        `SELECT scope_key AS purpose FROM neo_notification_permissions
         WHERE participant_id = $1 AND scope = 'purpose' AND granted AND (paused_until IS NULL OR paused_until <= $2)
         ORDER BY scope_key`, [participantId, now],
      ) : [];
    return notificationCommandReply(command, grants.map(({ purpose }) => purpose));
  });
}
