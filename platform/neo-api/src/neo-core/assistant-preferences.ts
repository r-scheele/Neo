import { eligibleOwner } from "../commerce/personal-items";
import type { AppDatabase } from "../shared/db";
import { resolveCanonicalParticipant, type CanonicalParticipantContext } from "../shared/identity";
import type { WhatsAppInboundWebhookEvent } from "../shared/whatsapp-contracts";

const PURPOSE = "assistant_replies";
const RETENTION_MS = 90 * 86_400_000;
const options = {
  language: ["english", "pidgin"],
  length: ["brief", "standard"],
} as const;
type Kind = keyof typeof options;
type Value = typeof options[Kind][number];
export type AssistantReplyPreferences = { [K in Kind]?: typeof options[K][number] };
type PreferenceCommand =
  | { action: "unsupported" }
  | { action: "show" }
  | { action: "forget"; kind?: Kind }
  | { action: "remember"; kind: Kind; value: Value };

/** Only supported, explicit privacy controls enter the writer. */
function parsePreferenceCommand(body: string | undefined): PreferenceCommand | undefined {
  const text = body?.trim().toLowerCase().replace(/[.!?]+$/, "").trim();
  if (text === "show my reply preferences") return { action: "show" };
  if (text === "forget my reply preferences") return { action: "forget" };
  const forget = /^forget my reply (language|length)$/.exec(text ?? "");
  if (forget) return { action: "forget", kind: forget[1] as Kind };
  const remember = /^remember my reply (language|length)\s*:\s*(.*)$/.exec(text ?? "");
  if (!remember) return /^remember my reply (language|length)\b/.test(text ?? "") ? { action: "unsupported" } : undefined;
  const kind = remember[1] as Kind;
  const value = options[kind].find(option => option === remember[2]);
  if (value) return { action: "remember", kind, value };
  return { action: "unsupported" };
}

const COMMAND = String.raw`(?:remember my reply (?:language|length)\s*:\s*(?:english|pidgin|brief|standard)|show my reply preferences|forget my reply (?:preferences|language|length))`;
const LEADING = new RegExp(`^\\s*(${COMMAND})(?:\\s*[,.;!?]+\\s*(?:(?:and|then)\\s+)?|\\s+(?:and|then)\\s+|\\s*\\n\\s*)(\\S[\\s\\S]*)$`, "i");
// After another request, a command counts only as its own sentence. "Remind me to call and remember my reply length:
// brief" may all be the reminder, and a guess is not consent.
const TRAILING = new RegExp(`^\\s*([\\s\\S]*\\S)(?<=[.!?])\\s+(${COMMAND})[.!?\\s]*$`, "i");

/** A preference command, alone or joined to another request. `rest` is the other request in the person's own words. */
export function splitPreferenceRequest(body: string | undefined): { command: string; rest?: string } | undefined {
  const leading = LEADING.exec(body ?? "");
  if (leading) return { command: leading[1]!, rest: leading[2]! };
  const trailing = TRAILING.exec(body ?? "");
  if (trailing) return { command: trailing[2]!, rest: trailing[1]! };
  return parsePreferenceCommand(body) ? { command: body! } : undefined;
}

async function owner(db: AppDatabase, context: CanonicalParticipantContext, write = false) {
  if (context.domain !== "commerce" || context.claim.kind !== "verified_entry") return;
  const participant = await resolveCanonicalParticipant(db, context, { existingOnly: true });
  if (!participant) return;
  if (write) await db.queryOne("SELECT id FROM users WHERE id=$1 FOR UPDATE", [participant.userId]);
  if (!await db.queryOne(`SELECT 1 FROM users u WHERE u.id=$1 AND ${eligibleOwner}`, [participant.userId])) return;
  return [context.tenantId, participant.userId, PURPOSE] as const;
}

async function matchesOwnedInbox(db: AppDatabase, context: CanonicalParticipantContext, body: string | undefined) {
  const row = await db.queryOne<{ payload_json: string }>(`SELECT payload_json FROM inbox_events
    WHERE id=$1 AND tenant_id=$2 AND domain=$3 AND event_type='whatsapp_message'
      AND status='processing' AND privacy_erased_at IS NULL AND conversation_key=$4`,
  [context.inboundEventId, context.tenantId, context.domain, `${context.routeId}:${context.phoneNumber}`]);
  if (!row) return false;
  try {
    // The raw provider envelope can include code units PostgreSQL JSONB cannot represent.
    const payload = JSON.parse(row.payload_json) as Partial<WhatsAppInboundWebhookEvent> | null;
    return payload?.channelRoute?.routeId === context.routeId && payload?.channelRoute?.domain === context.domain
      && payload?.fromPhoneNumber === context.phoneNumber && payload?.messageType === "text"
      && payload.body === body && (payload.forwarded === undefined || payload.forwarded === false);
  } catch {
    return false;
  }
}

async function read(db: AppDatabase, scope: readonly [string, string, string], now: string): Promise<AssistantReplyPreferences> {
  const rows = await db.query<{ kind: Kind; value: Value }>(
    `SELECT kind, value FROM neo_assistant_preferences
     WHERE tenant_id=$1 AND participant_id=$2 AND purpose=$3 AND expires_at>$4 ORDER BY kind`,
    [...scope, now],
  );
  return Object.fromEntries(rows.map(({ kind, value }) => [kind, value]));
}

/** Bounded reply defaults. No model-derived facts or source message ids are returned. */
export async function readAssistantPreferences(db: AppDatabase, context: CanonicalParticipantContext, now: string) {
  return db.transaction(async tx => {
    const scope = await owner(tx, context);
    return scope ? read(tx, scope, now) : undefined;
  });
}

/** Place after the inbound duplicate and sender checks, inside the same conversation transaction. */
export async function assistantPreferenceReply(db: AppDatabase, context: CanonicalParticipantContext, input: {
  body?: string; forwarded: boolean; messageType: string; now: string;
}): Promise<string | undefined> {
  if (input.forwarded !== false || input.messageType !== "text") return;
  const command = parsePreferenceCommand(splitPreferenceRequest(input.body)?.command);
  if (!command) return;
  if (context.domain !== "commerce") return "Your reply preferences are unavailable here.";
  if (command.action === "unsupported") return "Choose English or Pidgin, or a brief or standard reply length. Nothing was saved.";
  const source = context.inboundEventId;
  const unavailable = "I couldn’t verify this request. Your reply preferences are unchanged.";
  if (!source || source.length > 240 || context.claim.kind !== "verified_entry") return unavailable;
  const consentedAt = Date.parse(input.now);
  if (!Number.isFinite(consentedAt)) return unavailable;
  return db.transaction(async tx => {
    // The canonical participant lock covers the eligibility check and write, as it does for erasure.
    const scope = await owner(tx, context, command.action !== "show");
    if (!scope) return "Your reply preferences are unavailable here.";
    if (!await matchesOwnedInbox(tx, context, input.body)) return unavailable;
    if (command.action === "show") {
      const saved = await read(tx, scope, input.now);
      const lines = [saved.language && "Language: " + (saved.language === "pidgin" ? "Pidgin" : "English"),
        saved.length && "Reply length: " + saved.length].filter(Boolean);
      return lines.length ? ["Your saved reply preferences", ...lines].join("\n") : "You have no saved reply preferences.";
    }
    if (command.action === "forget") {
      await tx.execute(`DELETE FROM neo_assistant_preferences
        WHERE tenant_id=$1 AND participant_id=$2 AND purpose=$3 AND ($4::text IS NULL OR kind=$4)`, [...scope, command.kind ?? null]);
      return command.kind ? `I cleared your saved reply ${command.kind} for this Neo service.`
        : "I cleared your saved reply preferences for this Neo service.";
    }
    const expiresAt = new Date(consentedAt + RETENTION_MS).toISOString();
    await tx.execute(`INSERT INTO neo_assistant_preferences
       (tenant_id, participant_id, purpose, kind, value, source_event_id, consented_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant_id, participant_id, purpose, kind) DO UPDATE
       SET value=EXCLUDED.value, source_event_id=EXCLUDED.source_event_id, consented_at=EXCLUDED.consented_at, expires_at=EXCLUDED.expires_at
       WHERE neo_assistant_preferences.source_event_id<>EXCLUDED.source_event_id`,
    [...scope, command.kind, command.value, source, input.now, expiresAt]);
    return `I’ll remember your reply ${command.kind} for 90 days. You can change or forget it anytime.`;
  });
}
