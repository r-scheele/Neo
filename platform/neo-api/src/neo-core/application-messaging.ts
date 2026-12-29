import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { AmbiguousProviderError, DeferredCommandError, enqueueOutboxCommand, lockMessageClaim, NEO_APPLICATION_MESSAGE, resolveOutboxReconciliation, TransientProviderError, type OutboxCommand } from "../shared/durable-queue";
import type { AppEnv } from "../shared/env";
import { measureProviderCall, providerStatusOutcome } from "../shared/observability";
import type { ChannelRouteDirectory } from "../shared/platform/channel-routing";
import { defineDomainQueueRegistration } from "../shared/platform/domain-queue";
import { StagingWhatsAppDispatchError, type MetaWhatsAppStatusReceipt } from "../shared/whatsapp-provider";
import { resolveWhatsAppNumberRoute } from "../shared/whatsapp-routing";
import { loadNeoApplicationDefinitionVersion } from "./application-lifecycle";
import { NeoTenantIsolationError, resolveNeoCoreTenantContext } from "./tenant-isolation";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

export const NEO_APPLICATION_MESSAGING_CONTRACT = "neo-application-messaging-v1";
const CHANNELS = ["whatsapp", "email", "sms", "in_app"] as const;
const KEY_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const SEND_KEY_PATTERN = /^neo-message:[a-f0-9]{64}$/;
const PLACEHOLDERS = new Set(["programme_name", "registration_deadline"]);

type Channel = typeof CHANNELS[number];
type Actor = { workspaceId: string; actorUserId: string };
type Submission = { workspaceId: string; instanceId: string; submissionId: string };
type ProgrammeFacts = { definition_id: string; version_id: string; status: string; submission_status: string; closes_at: string | null };
type ChannelPolicy = { enabled: boolean; route_key: string; currency: string; estimated_minor_units: number; limit_minor_units: number };
type StagingWhatsAppPolicy = {
  /** Undefined lets staging message any recipient. */
  recipients?: ReadonlySet<string>;
  certifyRoute?: (db: AppDatabase, routeId: string) => Promise<void>;
};

function canMessageSubmission(status: string, sourceKind: MessageSource["kind"] | null | undefined) {
  return status !== "withdrawn" && (status !== "rejected" || sourceKind === "schedule");
}

export class NeoApplicationMessagingError extends Error {
  constructor(public readonly code: "invalid_input" | "not_found" | "blocked" | "conflict", message: string) {
    super(message);
    this.name = "NeoApplicationMessagingError";
  }
}

function assertChannelPurpose(channel: Channel, purpose: string) {
  if (!CHANNELS.includes(channel) || typeof purpose !== "string" || !KEY_PATTERN.test(purpose)) {
    throw new NeoApplicationMessagingError("invalid_input", "Select a supported channel and purpose.");
  }
}

async function programmeForMessaging(db: AppDatabase, input: Submission, lock = false) {
  const row = await db.queryOne<ProgrammeFacts>(
    `SELECT p.definition_id, p.version_id, p.status, p.closes_at, s.status AS submission_status FROM neo_programme_instances p
     JOIN neo_programme_submissions s ON s.workspace_id = p.workspace_id AND s.instance_id = p.id
     JOIN neo_workspaces w ON w.id = p.workspace_id
     WHERE p.workspace_id = $1 AND p.id = $2 AND s.id = $3 AND s.kind = 'application' AND w.status = 'active'
     ${lock ? "FOR UPDATE OF p, s FOR SHARE OF w" : ""}`,
    [input.workspaceId, input.instanceId, input.submissionId],
  );
  if (!row) throw new NeoApplicationMessagingError("not_found", "The programme submission is unavailable.");
  return row;
}

async function authorizeMessaging(db: AppDatabase, actor: Actor, definitionId: string) {
  try {
    return await resolveNeoCoreTenantContext(db, { ...actor, permission: "customer.message" });
  } catch (error) {
    if (!(error instanceof NeoTenantIsolationError) || error.code !== "forbidden") throw error;
    return await resolveNeoCoreTenantContext(db, { ...actor, permission: "customer.message", scope: { type: "application", ref: definitionId } });
  }
}

async function auditMessage(
  db: AppDatabase, actor: Actor, action: string, subjectId: string, metadata: Record<string, unknown>,
) {
  await recordNeoWorkspaceAuditEvent(db, {
    workspaceId: actor.workspaceId, actor: { type: "user", userId: actor.actorUserId },
    action, subjectType: "neo_application_message", subjectId, metadata,
  });
}

export async function inviteNeoMessageRecipient(db: AppDatabase, input: Submission & { actorUserId: string; recipientUserId: string }) {
  return await db.transaction(async (tx) => {
    const programme = await programmeForMessaging(tx, input, true);
    const actor = { workspaceId: input.workspaceId, actorUserId: input.actorUserId };
    await authorizeMessaging(tx, actor, programme.definition_id);
    if (!await tx.queryOne("SELECT id FROM users WHERE id = $1", [input.recipientUserId])) {
      throw new NeoApplicationMessagingError("not_found", "The recipient account is unavailable.");
    }
    const key = [input.workspaceId, input.instanceId, input.submissionId];
    const existing = await tx.queryOne<{ recipient_user_id: string }>(
      "SELECT recipient_user_id FROM neo_application_message_recipients WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3", key,
    );
    if (existing) {
      if (existing.recipient_user_id !== input.recipientUserId) {
        throw new NeoApplicationMessagingError("conflict", "The submission already has a recipient invitation.");
      }
      return;
    }
    await tx.execute(
      `INSERT INTO neo_application_message_recipients (workspace_id, instance_id, submission_id, recipient_user_id)
       VALUES ($1, $2, $3, $4)`, [...key, input.recipientUserId],
    );
    await auditMessage(tx, actor, "neo.message.recipient_invited", input.submissionId, { instanceId: input.instanceId });
  });
}

export async function bindNeoMessageRecipient(db: AppDatabase, input: Submission & { actorUserId: string }) {
  return await db.transaction(async (tx) => {
    await programmeForMessaging(tx, input, true);
    const key = [input.workspaceId, input.instanceId, input.submissionId, input.actorUserId];
    const invitation = await tx.queryOne<{ bound_at: string | null }>(
      `SELECT bound_at FROM neo_application_message_recipients
       WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3 AND recipient_user_id = $4 FOR UPDATE`, key,
    );
    if (!invitation) throw new NeoApplicationMessagingError("not_found", "No recipient invitation matches this account.");
    if (invitation.bound_at) return;
    await tx.execute(
      `UPDATE neo_application_message_recipients SET bound_at = $5
       WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3 AND recipient_user_id = $4`,
      [...key, new Date().toISOString()],
    );
    const actor = { workspaceId: input.workspaceId, actorUserId: input.actorUserId };
    await auditMessage(tx, actor, "neo.message.recipient_bound", input.submissionId, { instanceId: input.instanceId });
  });
}

type MessagePreference = Actor & { channel: Channel; purpose: string; consented: boolean };

async function writeMessagePreference(db: AppDatabase, input: MessagePreference, now: string) {
  return await db.execute(
    `INSERT INTO neo_application_message_preferences (workspace_id, recipient_user_id, channel, purpose, consented, changed_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (workspace_id, recipient_user_id, channel, purpose)
     DO UPDATE SET consented = EXCLUDED.consented, changed_at = EXCLUDED.changed_at
     WHERE neo_application_message_preferences.consented IS DISTINCT FROM EXCLUDED.consented`,
    [input.workspaceId, input.actorUserId, input.channel, input.purpose, input.consented, now],
  );
}

export async function setNeoMessagePreference(db: AppDatabase, input: MessagePreference) {
  assertChannelPurpose(input.channel, input.purpose);
  if (typeof input.consented !== "boolean") throw new NeoApplicationMessagingError("invalid_input", "Choose whether to receive these messages.");
  return await db.transaction(async (tx) => {
    const workspace = await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active' FOR SHARE", [input.workspaceId]);
    if (!workspace) throw new NeoApplicationMessagingError("not_found", "The workspace is unavailable.");
    const now = new Date().toISOString();
    const update = await writeMessagePreference(tx, input, now);
    if (Number(update.changes)) {
      await auditMessage(tx, { workspaceId: input.workspaceId, actorUserId: input.actorUserId }, "neo.message.preference_changed",
        input.actorUserId, { channel: input.channel, purpose: input.purpose, consented: input.consented });
    }
  });
}

export async function approveNeoMessageTemplate(db: AppDatabase, input: Actor & {
  versionId: string; capabilityKey: string; channel: Channel; purpose: string; body: string; variant?: string;
}) {
  const variant = input.variant === undefined ? "" : input.variant;
  if (input.variant !== undefined && (typeof variant !== "string" || !KEY_PATTERN.test(variant))) {
    throw new NeoApplicationMessagingError("invalid_input", "Choose a valid campaign template variant.");
  }
  assertChannelPurpose(input.channel, input.purpose);
  if (typeof input.body !== "string" || !input.body.trim() || input.body.length > 2000) {
    throw new NeoApplicationMessagingError("invalid_input", "Provide an approved message of at most 2,000 characters.");
  }
  for (const match of input.body.matchAll(/\{\{([^{}]*)\}\}/g)) {
    if (!PLACEHOLDERS.has(match[1] ?? "")) throw new NeoApplicationMessagingError("invalid_input", "The template uses an unavailable field.");
  }
  if (/[{}]/.test(input.body.replace(/\{\{[^{}]*\}\}/g, ""))) {
    throw new NeoApplicationMessagingError("invalid_input", "The template contains an invalid field binding.");
  }
  return await db.transaction(async (tx) => {
    const version = await loadNeoApplicationDefinitionVersion(tx, { workspaceId: input.workspaceId, versionId: input.versionId });
    const actor = { workspaceId: input.workspaceId, actorUserId: input.actorUserId };
    await authorizeMessaging(tx, actor, version.version.definitionId);
    if (!version.compiled.definition.capabilities.some(({ key, kind }) => key === input.capabilityKey && kind === "notification")) {
      throw new NeoApplicationMessagingError("invalid_input", "Choose a published notification capability.");
    }
    const id = randomUUID();
    const row = await tx.queryOne<{ id: string; body: string }>(
      `INSERT INTO neo_application_message_templates
       (id, workspace_id, version_id, capability_key, channel, purpose, body, approved_by_user_id, approved_at, variant)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (workspace_id, version_id, capability_key, channel, purpose, variant) DO NOTHING RETURNING id, body`,
      [id, input.workspaceId, input.versionId, input.capabilityKey, input.channel, input.purpose, input.body, input.actorUserId, new Date().toISOString(), variant],
    );
    if (row) {
      await auditMessage(tx, actor, "neo.message.template_approved", row.id,
        { versionId: input.versionId, capabilityKey: input.capabilityKey, channel: input.channel, purpose: input.purpose, variant });
      return row.id;
    }
    const existing = await tx.queryOne<{ id: string; body: string }>(
      `SELECT id, body FROM neo_application_message_templates WHERE workspace_id = $1 AND version_id = $2
       AND capability_key = $3 AND channel = $4 AND purpose = $5 AND variant = $6`,
      [input.workspaceId, input.versionId, input.capabilityKey, input.channel, input.purpose, variant],
    );
    if (!existing || existing.body !== input.body) {
      throw new NeoApplicationMessagingError("conflict", "Changing an approved template requires a new published version.");
    }
    return existing.id;
  });
}

export async function configureNeoMessageChannel(
  db: AppDatabase, input: Actor & {
    channel: Channel; routeKey: string; enabled: boolean; currency: string; estimate: number; limit: number;
  },
  routes: ReadonlyMap<string, { workspaceId: string; channel: Channel }>,
) {
  const route = routes.get(input.routeKey);
  if (route?.workspaceId !== input.workspaceId || route.channel !== input.channel || !/^[A-Z]{3}$/.test(input.currency)
    || !Number.isInteger(input.estimate) || input.estimate < 0 || input.estimate > 2_147_483_647
    || !Number.isSafeInteger(input.limit) || input.limit < input.estimate || typeof input.enabled !== "boolean") {
    throw new NeoApplicationMessagingError("invalid_input", "Select a workspace channel route and an explicit message budget.");
  }
  return await db.transaction(async (tx) => {
    const actor = { workspaceId: input.workspaceId, actorUserId: input.actorUserId };
    await resolveNeoCoreTenantContext(tx, { ...actor, permission: "workspace.manage_roles" });
    const current = await tx.queryOne<ChannelPolicy>(
      "SELECT * FROM neo_application_message_channels WHERE workspace_id = $1 AND channel = $2 FOR UPDATE", [input.workspaceId, input.channel],
    );
    if (current && (current.route_key !== input.routeKey || current.currency !== input.currency)) {
      throw new NeoApplicationMessagingError("conflict", "A configured channel keeps its approved route and currency.");
    }
    const changed = await tx.execute(
      `INSERT INTO neo_application_message_channels (workspace_id, channel, route_key, enabled, currency, estimated_minor_units, limit_minor_units)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (workspace_id, channel) DO UPDATE SET enabled = EXCLUDED.enabled,
       estimated_minor_units = EXCLUDED.estimated_minor_units, limit_minor_units = EXCLUDED.limit_minor_units
       WHERE neo_application_message_channels.route_key = EXCLUDED.route_key AND neo_application_message_channels.currency = EXCLUDED.currency`,
      [input.workspaceId, input.channel, input.routeKey, input.enabled, input.currency, input.estimate, input.limit],
    );
    if (Number(changed.changes) !== 1) throw new NeoApplicationMessagingError("conflict", "The channel route changed.");
    await auditMessage(tx, actor, "neo.message.channel_configured", input.workspaceId,
      { channel: input.channel, enabled: input.enabled, currency: input.currency, estimate: input.estimate, limit: input.limit });
  });
}

export async function setNeoMessageHandover(db: AppDatabase, input: Submission & { actorUserId: string; held: boolean }) {
  if (typeof input.held !== "boolean") throw new NeoApplicationMessagingError("invalid_input", "Choose a handover state.");
  return await db.transaction(async (tx) => {
    const facts = await programmeForMessaging(tx, input);
    const actor = { workspaceId: input.workspaceId, actorUserId: input.actorUserId };
    await authorizeMessaging(tx, actor, facts.definition_id);
    await programmeForMessaging(tx, input, true);
    const key = [input.workspaceId, input.instanceId, input.submissionId];
    const bound = await tx.queryOne(
      `SELECT 1 FROM neo_application_message_recipients WHERE workspace_id = $1 AND instance_id = $2
       AND submission_id = $3 AND bound_at IS NOT NULL`, key,
    );
    if (!bound) throw new NeoApplicationMessagingError("blocked", "The submission has no verified recipient.");
    const update = await tx.execute(
      `INSERT INTO neo_application_message_handover (workspace_id, instance_id, submission_id, held, updated_at)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (workspace_id, instance_id, submission_id)
       DO UPDATE SET held = EXCLUDED.held, updated_at = EXCLUDED.updated_at
       WHERE neo_application_message_handover.held IS DISTINCT FROM EXCLUDED.held`, [...key, input.held, new Date().toISOString()],
    );
    if (Number(update.changes)) {
      await auditMessage(tx, actor, "neo.message.handover_changed", input.submissionId, { instanceId: input.instanceId, held: input.held });
    }
  });
}

type MessageRequest = Submission & { capabilityKey: string; channel: Channel; purpose: string; occurrenceKey: string };
type ReminderSource = { kind: "schedule" | "document_reminder"; id: string; versionId: string };
type CampaignSource = { kind: "campaign"; id: string; versionId: string; templateId: string; recipientId: string; unitCeiling: number };
type MessageSource = ReminderSource | CampaignSource;

export async function enqueueNeoApplicationMessage(db: AppDatabase, input: MessageRequest & { actorUserId: string }) {
  return await reserveNeoApplicationMessage(db, input, { actorUserId: input.actorUserId });
}

export async function handoffNeoApplicationMessages(db: AppDatabase, input: Submission & {
  capabilityKey: string; purpose: string; source: ReminderSource; allowQueue?: () => Promise<boolean>;
}) {
  const { source } = input;
  if (!/^[A-Za-z0-9:_-]{1,128}$/.test(source.id) || !["schedule", "document_reminder"].includes(source.kind)) {
    throw new NeoApplicationMessagingError("invalid_input", "The reminder source is invalid.");
  }
  return await db.transaction(async (tx) => {
    try {
      await programmeForMessaging(tx, input, true);
    } catch (error) {
      if (error instanceof NeoApplicationMessagingError && error.code === "not_found") return [];
      throw error;
    }
    const templates = await tx.query<{ channel: Channel }>(
      `SELECT channel FROM neo_application_message_templates WHERE workspace_id = $1 AND version_id = $2
       AND capability_key = $3 AND purpose = $4 AND variant = '' ORDER BY channel`,
      [input.workspaceId, source.versionId, input.capabilityKey, input.purpose],
    );
    const channels = templates.map(({ channel }) => channel);
    if (channels.length === 0) return [];
    await tx.query(
      `SELECT preference.channel FROM neo_application_message_preferences preference
       JOIN neo_application_message_recipients recipient USING (workspace_id, recipient_user_id)
       WHERE recipient.workspace_id = $1 AND recipient.instance_id = $2 AND recipient.submission_id = $3
         AND preference.purpose = $4 AND preference.channel = ANY($5::text[]) ORDER BY preference.channel FOR SHARE OF preference`,
      [input.workspaceId, input.instanceId, input.submissionId, input.purpose, channels],
    );
    await tx.query(
      `SELECT channel FROM neo_application_message_channels WHERE workspace_id = $1 AND channel = ANY($2::text[])
       ORDER BY channel FOR UPDATE`, [input.workspaceId, channels],
    );
    const messageIds: string[] = [];
    for (const { channel } of templates) {
      const occurrenceKey = createHash("sha256").update(JSON.stringify([input.instanceId, input.submissionId, source.kind, source.id, channel])).digest("hex");
      try {
        const message = await reserveNeoApplicationMessage(tx, { ...input, channel, occurrenceKey }, { source, allowQueue: input.allowQueue });
        messageIds.push(message.messageId);
      } catch (error) {
        if (!(error instanceof NeoApplicationMessagingError) || error.code !== "blocked") throw error;
      }
    }
    return messageIds;
  });
}

export async function handoffNeoCampaignMessage(db: AppDatabase, input: Submission & { campaignId: string; recipientId: string; now: string },
  adapters?: ReadonlyMap<string, NeoApplicationMessageAdapter>,
) {
  return await db.transaction(async (tx) => {
    const current = await programmeForMessaging(tx, input, true);
    if (current.status !== "open" || (current.closes_at && current.closes_at <= input.now)) return;
    const campaign = await tx.queryOne<{
      channel: Channel; route_key: string; purpose: string; unit_ceiling: number; template_id: string;
    }>(
      `SELECT c.channel, channel.route_key, c.purpose, c.unit_ceiling, t.template_id
       FROM neo_communication_campaign_targets t
       JOIN neo_communication_campaigns c ON (c.workspace_id, c.instance_id, c.id) = (t.workspace_id, t.instance_id, t.campaign_id)
       JOIN neo_application_message_channels channel ON (channel.workspace_id, channel.channel) = (c.workspace_id, c.channel)
       WHERE c.workspace_id = $1 AND c.instance_id = $2 AND t.submission_id = $3 AND c.id = $4 AND t.recipient_user_id = $5
         AND t.message_id IS NULL AND t.skipped_at IS NULL AND c.approved_at IS NOT NULL
         AND c.starts_at <= $6 AND c.ends_at > $6 AND $7 = ANY(c.submission_statuses)
         AND NOT EXISTS (
           SELECT 1 FROM neo_application_messages charged WHERE charged.workspace_id = c.workspace_id
             AND charged.source_kind = 'campaign' AND charged.source_id = c.id AND charged.actual_minor_units > c.unit_ceiling
         )
       FOR UPDATE OF c, t`,
      [input.workspaceId, input.instanceId, input.submissionId, input.campaignId, input.recipientId, input.now, current.submission_status],
    );
    if (!campaign || (campaign.channel !== "in_app" && !getNeoCampaignMockAdapter(
      adapters, campaign.route_key, input.workspaceId, campaign.channel, campaign.unit_ceiling,
    ))) return;
    const occurrenceKey = createHash("sha256").update(JSON.stringify(["campaign", input.campaignId, input.recipientId])).digest("hex");
    const result = await reserveNeoApplicationMessage(tx, {
      ...input, channel: campaign.channel, purpose: campaign.purpose, capabilityKey: "", occurrenceKey,
    }, { source: { kind: "campaign", id: input.campaignId, versionId: current.version_id, templateId: campaign.template_id,
      recipientId: input.recipientId, unitCeiling: campaign.unit_ceiling } });
    await tx.execute(
      `UPDATE neo_communication_campaign_targets SET message_id = $4
       WHERE workspace_id = $1 AND campaign_id = $2 AND recipient_user_id = $3`,
      [input.workspaceId, input.campaignId, input.recipientId, result.messageId],
    );
    return result.messageId;
  });
}

async function reserveNeoApplicationMessage(
  db: AppDatabase, input: MessageRequest, authority: { actorUserId: string } | { source: MessageSource; allowQueue?: () => Promise<boolean> },
) {
  assertChannelPurpose(input.channel, input.purpose);
  if (typeof input.occurrenceKey !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.occurrenceKey)) {
    throw new NeoApplicationMessagingError("invalid_input", "Provide a valid message occurrence.");
  }
  const scope = [input.workspaceId, input.instanceId, input.submissionId];
  return await db.transaction(async (tx) => {
    const current = await programmeForMessaging(tx, input, true);
    const actor = "actorUserId" in authority ? { workspaceId: input.workspaceId, actorUserId: authority.actorUserId } : undefined;
    if (actor) await authorizeMessaging(tx, actor, current.definition_id);
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`neo-application-message:${input.workspaceId}:${input.occurrenceKey}`]);
    const source = "source" in authority ? authority.source : undefined;
    if (source && current.version_id !== source.versionId) {
      throw new NeoApplicationMessagingError("blocked", "The reminder does not match the programme version.");
    }
    if (current.status !== "open" || !canMessageSubmission(current.submission_status, source?.kind)) {
      throw new NeoApplicationMessagingError("blocked", "The programme is unavailable for this message.");
    }
    const recipient = await tx.queryOne<{ recipient_user_id: string }>(
      `SELECT recipient_user_id FROM neo_application_message_recipients WHERE workspace_id = $1 AND instance_id = $2
       AND submission_id = $3 AND bound_at IS NOT NULL`, scope,
    );
    if (!recipient || (source?.kind === "campaign" && recipient.recipient_user_id !== source.recipientId)) {
      throw new NeoApplicationMessagingError("blocked", "The submission has no verified recipient.");
    }
    const template = await tx.queryOne<{ id: string }>(
      `SELECT id FROM neo_application_message_templates WHERE workspace_id = $1 AND version_id = $2
       AND channel = $4 AND purpose = $5
       AND (($6::text IS NULL AND variant = '' AND capability_key = $3) OR ($6 IS NOT NULL AND variant <> '' AND id = $6))`,
      [input.workspaceId, current.version_id, input.capabilityKey, input.channel, input.purpose, source?.kind === "campaign" ? source.templateId : null],
    );
    if (!template) throw new NeoApplicationMessagingError("blocked", "No approved template is available for this message.");
    const replay = await tx.queryOne<{ id: string; instance_id: string; submission_id: string; template_id: string }>(
      "SELECT id, instance_id, submission_id, template_id FROM neo_application_messages WHERE workspace_id = $1 AND occurrence_key = $2",
      [input.workspaceId, input.occurrenceKey],
    );
    if (replay) {
      if (replay.instance_id !== input.instanceId || replay.submission_id !== input.submissionId || replay.template_id !== template.id) {
        throw new NeoApplicationMessagingError("conflict", "This occurrence already belongs to another message.");
      }
      return { messageId: replay.id, duplicate: true };
    }
    const handover = await tx.queryOne<{ held: boolean }>(
      "SELECT held FROM neo_application_message_handover WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3", scope,
    );
    if (handover?.held) throw new NeoApplicationMessagingError("blocked", "A member of staff is handling this conversation.");
    const consent = await tx.queryOne<{ consented: boolean }>(
      `SELECT consented FROM neo_application_message_preferences WHERE workspace_id = $1
       AND recipient_user_id = $2 AND channel = $3 AND purpose = $4 FOR SHARE`,
      [input.workspaceId, recipient.recipient_user_id, input.channel, input.purpose],
    );
    if (!consent?.consented) throw new NeoApplicationMessagingError("blocked", "The recipient has not consented to this message.");
    const channel = await tx.queryOne<ChannelPolicy>(
      "SELECT * FROM neo_application_message_channels WHERE workspace_id = $1 AND channel = $2 FOR UPDATE", [input.workspaceId, input.channel],
    );
    if (!channel?.enabled) throw new NeoApplicationMessagingError("blocked", "This messaging channel is disabled.");
    if (source?.kind === "campaign" && (channel.estimated_minor_units > source.unitCeiling
      || await campaignRecipientBounced(tx, input.workspaceId, input.channel, recipient.recipient_user_id))) {
      throw new NeoApplicationMessagingError("blocked", "The campaign recipient or channel is unavailable.");
    }
    const budget = await tx.queryOne<{ used: number }>(
      `SELECT COALESCE(SUM(CASE WHEN status IN ('dispatching', 'reconciling')
         THEN GREATEST(actual_minor_units, estimated_minor_units)
         ELSE COALESCE(actual_minor_units, estimated_minor_units) END), 0)::bigint AS used
       FROM neo_application_messages WHERE workspace_id = $1 AND channel = $2 AND (status <> 'suppressed' OR actual_minor_units IS NOT NULL)`,
      [input.workspaceId, input.channel],
    );
    if ((budget?.used ?? 0) + channel.estimated_minor_units > channel.limit_minor_units) {
      throw new NeoApplicationMessagingError("blocked", "This messaging channel has reached its budget.");
    }
    if ("allowQueue" in authority && authority.allowQueue && !await authority.allowQueue()) {
      throw new NeoApplicationMessagingError("blocked", "The automation limit prevents this message.");
    }
    const id = randomUUID();
    const stableKey = createHash("sha256").update(JSON.stringify([input.workspaceId, input.occurrenceKey])).digest("hex");
    const queued = await enqueueOutboxCommand(tx, {
      tenantId: input.workspaceId, domain: "neo_core", commandContractVersion: NEO_APPLICATION_MESSAGING_CONTRACT,
      commandType: NEO_APPLICATION_MESSAGE, aggregateType: "neo_application_message", aggregateId: id, actionId: id,
      payload: { messageId: id }, idempotencyKey: `neo-message:${stableKey}`,
      orderingSequence: 0, maxAttempts: 4, provider: channel.route_key,
    });
    if (queued.duplicate) throw new NeoApplicationMessagingError("conflict", "The message occurrence could not be reserved.");
    await tx.execute(
      `INSERT INTO neo_application_messages
       (id, workspace_id, instance_id, submission_id, recipient_user_id, channel, purpose, template_id, occurrence_key,
        outbox_id, status, estimated_minor_units, currency, created_at, source_kind, source_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', $11, $12, $13, $14, $15)`,
      [id, ...scope, recipient.recipient_user_id, input.channel, input.purpose, template.id, input.occurrenceKey,
        queued.command.id, channel.estimated_minor_units, channel.currency, new Date().toISOString(), source?.kind ?? null, source?.id ?? null],
    );
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId: input.workspaceId, actor: actor ? { type: "user", userId: actor.actorUserId } : { type: "system" },
      action: "neo.message.queued", subjectType: "neo_application_message", subjectId: id,
      metadata: { instanceId: input.instanceId, submissionId: input.submissionId, channel: input.channel, purpose: input.purpose },
    });
    return { messageId: id, duplicate: false };
  });
}

type AdapterResult =
  | { status: "accepted"; providerReference: string; costMinorUnits?: number }
  | { status: "retry" | "failed" | "reconciling" };

export type NeoApplicationMessageAdapter = {
  workspaceId: string;
  channel: Exclude<Channel, "in_app">;
  maximumCostMinorUnits: number;
  // Verified receipts must echo the send key even if the local acknowledgement is lost.
  receiptCorrelation: "idempotency_key";
  // Start the provider request before yielding, and stop on signal cancellation.
  send: (message: { recipientUserId: string; body: string; idempotencyKey: string; signal: AbortSignal }) => Promise<AdapterResult>;
  verifyDeliveryEvent: (payload: unknown) => Promise<{
    eventId: string; providerReference: string; status: "delivered" | "failed" | "bounced" | "opted_out"; idempotencyKey: string; costMinorUnits?: number;
  }>;
};

type DeliveryEvent = Awaited<ReturnType<NeoApplicationMessageAdapter["verifyDeliveryEvent"]>>;
const campaignMockAdapters = new WeakSet<NeoApplicationMessageAdapter>();

export function createNeoCampaignMockAdapter(
  route: Pick<NeoApplicationMessageAdapter, "workspaceId" | "channel" | "maximumCostMinorUnits">,
) {
  const sent: Parameters<NeoApplicationMessageAdapter["send"]>[0][] = [];
  const results: AdapterResult[] = [];
  const receipts = new WeakSet<object>();
  const adapter: NeoApplicationMessageAdapter = Object.freeze({
    ...route,
    receiptCorrelation: "idempotency_key" as const,
    async send(message: Parameters<NeoApplicationMessageAdapter["send"]>[0]): Promise<AdapterResult> {
      sent.push(message);
      return results.shift() ?? { status: "accepted", providerReference: message.idempotencyKey, costMinorUnits: 0 };
    },
    async verifyDeliveryEvent(payload: unknown): Promise<DeliveryEvent> {
      if (typeof payload !== "object" || payload === null || !receipts.has(payload)) {
        throw new NeoApplicationMessagingError("blocked", "The mock provider did not issue this receipt.");
      }
      return payload as DeliveryEvent;
    },
  });
  campaignMockAdapters.add(adapter);
  return { adapter, sent, results, receipt(event: DeliveryEvent) {
    const verified = Object.freeze({ ...event });
    receipts.add(verified);
    return verified;
  } };
}

export function getNeoCampaignMockAdapter(
  adapters: ReadonlyMap<string, NeoApplicationMessageAdapter> | undefined,
  routeKey: string, workspaceId: string, channel: string, unitCeiling = 2_147_483_647,
) {
  const adapter = adapters?.get(routeKey);
  return adapter && campaignMockAdapters.has(adapter) && adapter.workspaceId === workspaceId && adapter.channel === channel
    && validMessageCost(adapter.maximumCostMinorUnits) !== undefined && adapter.maximumCostMinorUnits <= unitCeiling ? adapter : undefined;
}

type MessageRow = {
  id: string; workspace_id: string; instance_id: string; submission_id: string; recipient_user_id: string;
  channel: Channel; purpose: string; template_id: string; status: string; estimated_minor_units: number;
  source_kind: MessageSource["kind"] | null; source_id: string | null;
};

export type NeoMessageSourceEligibility = (
  db: AppDatabase, source: Submission & { kind: ReminderSource["kind"]; id: string; now: string },
) => Promise<boolean | { instruction: string }>;

async function campaignRecipientBounced(db: AppDatabase, workspaceId: string, channel: Channel, recipientId: string) {
  const row = await db.queryOne<{ bounced: boolean }>(
    "SELECT neo_message_recipient_bounced($1, $2, $3) AS bounced", [workspaceId, channel, recipientId],
  );
  return row?.bounced;
}

function renderMessage(body: string, programme: { name: string; closes_at: string | null }) {
  if (body.includes("{{registration_deadline}}") && !programme.closes_at) return undefined;
  return body.replace(/\{\{(programme_name|registration_deadline)\}\}/g, (_match, field: string) =>
    field === "programme_name" ? programme.name : programme.closes_at ?? "");
}

async function auditMessageOutcome(db: AppDatabase, message: MessageRow, outcome: string) {
  await recordNeoWorkspaceAuditEvent(db, {
    workspaceId: message.workspace_id, actor: { type: "system" }, action: "neo.message.delivery_evaluated",
    subjectType: "neo_application_message", subjectId: message.id, metadata: { channel: message.channel, outcome },
  });
}

function beginMessageSend(
  adapter: NeoApplicationMessageAdapter, input: { recipientUserId: string; body: string; idempotencyKey: string },
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<AdapterResult>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ status: "reconciling" });
    }, 10_000);
  });
  return measureProviderCall("messaging",
    () => Promise.race([adapter.send({ ...input, signal: controller.signal }), timeout]),
    (result) => providerStatusOutcome(result.status),
  ).catch((error: unknown): AdapterResult => ({
    status: error instanceof StagingWhatsAppDispatchError ? "failed" : "reconciling",
  })).finally(() => clearTimeout(timer));
}

export async function dispatchNeoApplicationMessage(
  db: AppDatabase, command: OutboxCommand<unknown, string>,
  adapters: ReadonlyMap<string, NeoApplicationMessageAdapter> = new Map(), clock = () => new Date(),
  sourceEligible?: NeoMessageSourceEligibility, campaignAdapters?: ReadonlyMap<string, NeoApplicationMessageAdapter>,
  stagingWhatsApp?: StagingWhatsAppPolicy,
) {
  const envelope = command.payload;
  if (command.domain !== "neo_core" || command.commandType !== NEO_APPLICATION_MESSAGE
    || command.commandContractVersion !== NEO_APPLICATION_MESSAGING_CONTRACT || command.aggregateType !== "neo_application_message"
    || !command.actionId || command.aggregateId !== command.actionId || !envelope || typeof envelope !== "object"
    || !("messageId" in envelope) || envelope.messageId !== command.actionId) {
    throw new NeoApplicationMessagingError("invalid_input", "The command is not a programme message.");
  }
  const message = await db.queryOne<MessageRow>(
    "SELECT * FROM neo_application_messages WHERE workspace_id = $1 AND id = $2 AND outbox_id = $3",
    [command.tenantId, command.actionId, command.id],
  );
  if (!message) throw new NeoApplicationMessagingError("not_found", "The programme message is unavailable.");
  const scope = [message.workspace_id, message.instance_id, message.submission_id];
  const identity = [message.workspace_id, message.id];
  const campaignDelivery = message.source_kind === "campaign" && message.channel !== "in_app";
  let startedToken: string | undefined;
  const prepare = async (tx: AppDatabase, dispatchToken?: string) => {
    const expireUnsent = async (token = dispatchToken) => {
      if (token) {
        await tx.execute(
          `UPDATE neo_application_messages SET status = 'queued', dispatch_token = NULL, dispatched_at = NULL
           WHERE workspace_id = $1 AND id = $2 AND status = 'dispatching' AND dispatch_token = $3`,
          [...identity, token],
        );
      }
      return { outcome: "claim_expired" } as const;
    };
    const programme = await tx.queryOne<{ status: string; name: string; closes_at: string | null; version_id: string }>(
      "SELECT status, name, closes_at, version_id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", scope.slice(0, 2),
    );
    const submission = await tx.queryOne<{ status: string }>(
      "SELECT status FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 FOR UPDATE", scope,
    );
    const workspace = await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active' FOR SHARE", [message.workspace_id]);
    const leaseExpiresAt = await lockMessageClaim(tx, command);
    if (!leaseExpiresAt) return campaignDelivery ? expireUnsent() : { outcome: "claim_expired" } as const;
    if (leaseExpiresAt <= clock().toISOString()) return expireUnsent();
    const current = await tx.queryOne<MessageRow & { dispatch_token: string | null }>(
      "SELECT * FROM neo_application_messages WHERE workspace_id = $1 AND id = $2 FOR UPDATE", identity,
    );
    if (!current) return { outcome: "message_unavailable" } as const;
    if (current.status === "dispatching" && !dispatchToken) {
      await tx.execute("UPDATE neo_application_messages SET status = 'reconciling' WHERE workspace_id = $1 AND id = $2", identity);
      await auditMessageOutcome(tx, message, "dispatch_acknowledgement_missing");
      return { outcome: "reconciling" } as const;
    }
    if (dispatchToken) {
      if (current.status !== "dispatching" || current.dispatch_token !== dispatchToken) return { outcome: current.status } as const;
    } else if (current.status !== "queued") return { outcome: current.status } as const;
    if (command.attempts > command.maxAttempts) {
      await tx.execute("UPDATE neo_application_messages SET status = 'failed', actual_minor_units = COALESCE(actual_minor_units, 0) WHERE workspace_id = $1 AND id = $2", identity);
      await auditMessageOutcome(tx, message, "attempts_exhausted");
      return { outcome: "failed" } as const;
    }
    const consent = await tx.queryOne<{ consented: boolean }>(
      `SELECT consented FROM neo_application_message_preferences
       WHERE workspace_id = $1 AND recipient_user_id = $2 AND channel = $3 AND purpose = $4 FOR SHARE`,
      [message.workspace_id, message.recipient_user_id, message.channel, message.purpose],
    );
    const handover = await tx.queryOne<{ held: boolean }>(
      "SELECT held FROM neo_application_message_handover WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3", scope,
    );
    const channel = await tx.queryOne<ChannelPolicy>(
      "SELECT * FROM neo_application_message_channels WHERE workspace_id = $1 AND channel = $2 FOR UPDATE", [message.workspace_id, message.channel],
    );
    const template = await tx.queryOne<{ body: string }>(
      "SELECT body FROM neo_application_message_templates WHERE workspace_id = $1 AND id = $2 AND version_id = $3",
      [message.workspace_id, message.template_id, programme?.version_id ?? null],
    );
    const rendered = programme && template ? renderMessage(template.body, programme) : undefined;
    const now = clock().toISOString();
    const campaign = message.source_kind === "campaign" && await tx.queryOne<{
      next_send_at: string; interval_seconds: number; unit_ceiling: number; ends_at: string;
    }>(
      `SELECT c.next_send_at, c.interval_seconds, c.unit_ceiling, c.ends_at
       FROM neo_communication_campaigns c
       JOIN neo_communication_campaign_targets t ON (c.workspace_id, c.instance_id, c.id) = (t.workspace_id, t.instance_id, t.campaign_id)
       WHERE c.workspace_id = $1 AND c.instance_id = $2 AND c.id = $3 AND t.message_id = $4
         AND c.approved_at IS NOT NULL AND c.starts_at <= $5 AND c.ends_at > $5 AND $6 = ANY(c.submission_statuses)
         AND NOT EXISTS (
           SELECT 1 FROM neo_application_messages charged WHERE charged.workspace_id = c.workspace_id
             AND charged.source_kind = 'campaign' AND charged.source_id = c.id AND charged.actual_minor_units > c.unit_ceiling
         )
       FOR UPDATE OF c`,
      [message.workspace_id, message.instance_id, message.source_id, message.id, now, submission?.status ?? null],
    );
    const currentSource = message.source_kind === "campaign" ? campaign
      && !await campaignRecipientBounced(tx, message.workspace_id, message.channel, message.recipient_user_id)
      : !message.source_kind || (message.source_id && await sourceEligible?.(tx, {
      workspaceId: message.workspace_id, instanceId: message.instance_id, submissionId: message.submission_id,
      kind: message.source_kind, id: message.source_id, now,
    }));
    const body = rendered && currentSource && typeof currentSource === "object" && "instruction" in currentSource
      ? `${rendered}\n\n${currentSource.instruction}` : rendered;
    const adapter = message.source_kind === "campaign"
      ? getNeoCampaignMockAdapter(campaignAdapters, command.provider, message.workspace_id, message.channel)
      : adapters.get(command.provider);
    const providerAvailable = message.channel === "in_app" || (adapter?.workspaceId === message.workspace_id && adapter.channel === message.channel
      && adapter.receiptCorrelation === "idempotency_key" && typeof adapter.verifyDeliveryEvent === "function" && Number.isInteger(adapter.maximumCostMinorUnits)
      && adapter.maximumCostMinorUnits >= 0 && adapter.maximumCostMinorUnits <= 2_147_483_647);
    const ceiling = Math.max(current.estimated_minor_units, providerAvailable ? adapter?.maximumCostMinorUnits ?? 0 : 0);
    const budget = await tx.queryOne<{ used: number }>(
      `SELECT COALESCE(SUM(CASE WHEN status IN ('dispatching', 'reconciling')
         THEN GREATEST(actual_minor_units, estimated_minor_units)
         ELSE COALESCE(actual_minor_units, estimated_minor_units) END), 0)::bigint AS used
       FROM neo_application_messages WHERE workspace_id = $1 AND channel = $2 AND id <> $3 AND (status <> 'suppressed' OR actual_minor_units IS NOT NULL)`,
      [message.workspace_id, message.channel, message.id],
    );
    const dispatchAt = clock().toISOString();
    const suppress = async () => {
      await tx.execute("UPDATE neo_application_messages SET status = 'suppressed', dispatch_token = NULL WHERE workspace_id = $1 AND id = $2", identity);
      await auditMessageOutcome(tx, message, "not_eligible");
      return { outcome: "suppressed" } as const;
    };
    if (leaseExpiresAt <= dispatchAt) return expireUnsent();
    if (!workspace || programme?.status !== "open" || (programme.closes_at && programme.closes_at <= dispatchAt)
      || !submission || !canMessageSubmission(submission.status, message.source_kind)
      || !consent?.consented || handover?.held || !channel?.enabled || channel.route_key !== command.provider || !body
      || !currentSource || (budget?.used ?? 0) + ceiling > channel.limit_minor_units
      || (!campaign && !providerAvailable)
      || (campaign && (dispatchAt >= campaign.ends_at || Math.max(ceiling, channel.estimated_minor_units) > campaign.unit_ceiling))) {
      return suppress();
    }
    if (campaign && !providerAvailable && !dispatchToken) {
      return { deferUntil: new Date(Math.min(Date.parse(dispatchAt) + 1_000, Date.parse(campaign.ends_at))).toISOString() } as const;
    }
    if (campaign && !dispatchToken && campaign.next_send_at > dispatchAt) {
      return { deferUntil: campaign.next_send_at } as const;
    }
    const writeCampaignPermit = (start: string, intervalSeconds: number) => tx.execute(
      "UPDATE neo_communication_campaigns SET next_send_at = $3 WHERE workspace_id = $1 AND id = $2",
      [message.workspace_id, message.source_id, new Date(Date.parse(start) + intervalSeconds * 1000).toISOString()],
    );
    const readyAt = dispatchToken || message.channel === "in_app" ? clock().toISOString() : dispatchAt;
    if (dispatchToken || message.channel === "in_app") {
      if (readyAt >= leaseExpiresAt) return expireUnsent();
      if ((campaign && readyAt >= campaign.ends_at) || (programme.closes_at && readyAt >= programme.closes_at)) return suppress();
    }
    if (message.channel === "in_app") {
      await tx.execute(
        "UPDATE neo_application_messages SET status = 'delivered', rendered_body = $3, actual_minor_units = 0, dispatched_at = $4 WHERE workspace_id = $1 AND id = $2",
        [...identity, body, readyAt],
      );
      await auditMessageOutcome(tx, message, "delivered");
      if (campaign) await writeCampaignPermit(clock().toISOString(), campaign.interval_seconds);
      return { outcome: "delivered" } as const;
    }
    if (!adapter) throw new NeoApplicationMessagingError("blocked", "The channel adapter is unavailable.");
    if (stagingWhatsApp && current.channel === "whatsapp") {
      const recipient = await tx.queryOne<{ phone_number: string }>("SELECT phone_number FROM users WHERE id = $1 FOR SHARE", [current.recipient_user_id]);
      if (!recipient || (stagingWhatsApp.recipients && !stagingWhatsApp.recipients.has(recipient.phone_number))) {
        await tx.execute(
          "UPDATE neo_application_messages SET status = 'failed', dispatch_token = NULL, actual_minor_units = 0 WHERE workspace_id = $1 AND id = $2",
          identity,
        );
        await auditMessageOutcome(tx, message, "staging_recipient_refused");
        return { outcome: "failed" } as const;
      }
      if (!dispatchToken) await stagingWhatsApp.certifyRoute?.(tx, channel.route_key);
    }
    if (dispatchToken) {
      // Claim, consent, lifecycle and channel-policy rows remain locked until send has started.
      startedToken = dispatchToken;
      const result = beginMessageSend(adapter, {
        recipientUserId: current.recipient_user_id, body, idempotencyKey: command.idempotencyKey,
      });
      // The committed reservation still covers the send if this transaction rolls back.
      if (campaign) await writeCampaignPermit(clock().toISOString(), campaign.interval_seconds);
      return { token: dispatchToken, result, priceCeiling: adapter.maximumCostMinorUnits } as const;
    }
    if (campaign) await writeCampaignPermit(leaseExpiresAt, campaign.interval_seconds);
    const token = randomUUID();
    await tx.execute(
      `UPDATE neo_application_messages SET status = 'dispatching', dispatch_token = $3, dispatched_at = $4, estimated_minor_units = $5
       WHERE workspace_id = $1 AND id = $2`, [...identity, token, dispatchAt, ceiling],
    );
    await auditMessageOutcome(tx, message, "dispatch_started");
    if (clock().toISOString() >= leaseExpiresAt) return expireUnsent(token);
    return { token } as const;
  };
  const startDispatch = async () => {
    const reserved = await db.transaction((tx) => prepare(tx));
    if (reserved.deferUntil || "outcome" in reserved) return reserved;
    return db.transaction((tx) => prepare(tx, reserved.token));
  };
  let outcome: string | undefined;
  try {
    // Serialize both passes so a live reserving worker can clear its known-unsent token
    // before the new claimant checks for a missing provider acknowledgement.
    const work = await (campaignDelivery
      ? db.withAdvisoryLock(`neo-campaign-message-dispatch:${message.workspace_id}:${message.id}`, startDispatch)
      : startDispatch());
    if (work.deferUntil) throw new DeferredCommandError(work.deferUntil);
    if ("outcome" in work) return messageDispatchResult(work.outcome);
    if (!("result" in work) || !work.result) throw new AmbiguousProviderError("The message dispatch permit changed.");
    const result = await work.result;
    outcome = await db.transaction(async (tx) => {
      const leaseExpiresAt = await lockMessageClaim(tx, command);
      if (!leaseExpiresAt || leaseExpiresAt <= clock().toISOString()) return "claim_expired";
      await tx.queryOne("SELECT id FROM neo_application_messages WHERE workspace_id = $1 AND id = $2 FOR UPDATE", identity);
      await tx.queryOne(
        "SELECT channel FROM neo_application_message_channels WHERE workspace_id = $1 AND channel = $2 FOR UPDATE",
        [message.workspace_id, message.channel],
      );
      const accepted = result.status === "accepted" && validProviderReference(message.channel, result.providerReference)
        && (message.source_kind !== "campaign" || result.costMinorUnits === undefined || validMessageCost(result.costMinorUnits) !== undefined);
      const cost = accepted && result.status === "accepted" ? result.costMinorUnits : undefined;
      const next = result.status === "accepted" ? accepted ? "accepted" : "reconciling"
        : result.status === "retry" ? command.attempts < command.maxAttempts ? "queued" : "failed" : result.status;
      const updated = await tx.queryOne<{ status: string }>(
        `UPDATE neo_application_messages SET
           status = CASE WHEN status IN ('delivered', 'failed') THEN status ELSE $3 END,
           provider_reference = COALESCE(provider_reference, $4),
           actual_minor_units = CASE
             WHEN $5::integer IS NOT NULL THEN CASE WHEN source_kind = 'campaign' THEN GREATEST(actual_minor_units, $5) ELSE $5 END
             WHEN status NOT IN ('delivered', 'failed') AND $3 = 'failed' THEN COALESCE(actual_minor_units, 0)
             ELSE actual_minor_units END,
           dispatch_token = NULL
         WHERE workspace_id = $1 AND id = $2 AND dispatch_token = $6
           AND (provider_reference IS NULL OR $4::text IS NULL OR provider_reference = $4)
         RETURNING status`,
        [...identity, next, accepted && result.status === "accepted" ? result.providerReference : null,
          validMessageCost(cost) ?? null, work.token],
      );
      if (!updated) return "reconciling";
      if (cost !== undefined && cost > work.priceCeiling) await auditMessageOutcome(tx, message, "provider_price_exceeded");
      await auditMessageOutcome(tx, message, updated.status);
      return updated.status;
    });
  } catch (error) {
    if (startedToken) {
      // The committed marker also protects recovery if this connection is unavailable.
      await db.execute(
        `UPDATE neo_application_messages SET status = 'reconciling'
         WHERE workspace_id = $1 AND id = $2 AND status = 'dispatching' AND dispatch_token = $3`,
        [...identity, startedToken],
      ).catch(() => undefined);
      throw new AmbiguousProviderError("The message provider outcome could not be recorded.");
    }
    throw error;
  }
  if (outcome === "queued") throw new TransientProviderError("The adapter confirmed this attempt did not send.");
  return messageDispatchResult(outcome);
}

function messageDispatchResult(outcome: string | undefined) {
  if (outcome === "reconciling") throw new AmbiguousProviderError("The message provider outcome needs reconciliation.");
  if (outcome === "failed") throw new NeoApplicationMessagingError("blocked", "The message delivery failed.");
  return { response: { outcome } };
}

export function neoApplicationMessagingQueue(
  adapters?: ReadonlyMap<string, NeoApplicationMessageAdapter>, sourceEligible?: NeoMessageSourceEligibility,
  campaignAdapters?: ReadonlyMap<string, NeoApplicationMessageAdapter>,
  stagingWhatsApp?: StagingWhatsAppPolicy,
) {
  return defineDomainQueueRegistration({
    schemaVersion: "neo-domain-queue-registration-v1", domain: "neo_core", eventContractVersion: "neo-application-messaging-events-v1",
    commandContractVersion: NEO_APPLICATION_MESSAGING_CONTRACT, inbox: {},
    outbox: { [NEO_APPLICATION_MESSAGE]: async (db, command) => await dispatchNeoApplicationMessage(db, command, adapters, undefined, sourceEligible, campaignAdapters, stagingWhatsApp) },
  });
}

export async function receiveNeoMessageDeliveryEvent(
  db: AppDatabase, routeKey: string, payload: unknown, adapters: ReadonlyMap<string, NeoApplicationMessageAdapter>,
) {
  const adapter = adapters.get(routeKey);
  if (!adapter?.verifyDeliveryEvent) throw new NeoApplicationMessagingError("blocked", "The route cannot verify delivery events.");
  return recordNeoMessageDeliveryEvent(db, routeKey, adapter, await adapter.verifyDeliveryEvent(payload));
}

// Called by the shared ingress only after it verifies the original request signature.
export async function receiveVerifiedNeoWhatsAppMessageStatuses(
  db: AppDatabase, statuses: readonly MetaWhatsAppStatusReceipt[], routes: ChannelRouteDirectory | undefined, environment: AppEnv,
  adapters: ReadonlyMap<string, NeoApplicationMessageAdapter>,
) {
  const receipts = statuses.filter(({ callbackData }) => callbackData.startsWith("neo-message:"));
  if (!routes) return receipts.length > 0;
  for (const receipt of receipts) {
    if (!SEND_KEY_PATTERN.test(receipt.callbackData) || receipt.status === "sent") continue;
    let route;
    try {
      route = resolveWhatsAppNumberRoute(routes, "meta", environment, { channelAddress: receipt.address });
    } catch {
      continue;
    }
    const adapter = adapters.get(route.routeId);
    if (adapter?.channel !== "whatsapp" || adapter.workspaceId !== route.tenantId
      || route.accountId !== receipt.address.businessAccountId || route.addressId !== receipt.address.phoneNumberId) continue;

    const { providerReference, callbackData: idempotencyKey, recipient } = receipt;
    const status = receipt.status === "failed" ? "failed" : "delivered";
    const eventId = createHash("sha256").update(JSON.stringify([providerReference, status])).digest("hex");
    try {
      const event = await adapter.verifyDeliveryEvent({ eventId, providerReference, idempotencyKey, status, recipient });
      if (event.providerReference !== providerReference || event.idempotencyKey !== idempotencyKey || event.status !== status) continue;
      await recordNeoMessageDeliveryEvent(db, route.routeId, adapter, { ...event, eventId }, recipient);
    } catch (error) {
      if (!(error instanceof NeoApplicationMessagingError) || !["not_found", "invalid_input", "blocked", "conflict"].includes(error.code)) throw error;
    }
  }
  return receipts.length > 0;
}

async function recordNeoMessageDeliveryEvent(
  db: AppDatabase, routeKey: string, adapter: NeoApplicationMessageAdapter, event: DeliveryEvent, whatsappRecipient?: string,
) {
  if (typeof event.idempotencyKey !== "string" || !SEND_KEY_PATTERN.test(event.idempotencyKey)
    || !/^[A-Za-z0-9._:-]{1,200}$/.test(event.eventId) || !validProviderReference(adapter.channel, event.providerReference)
    || !["delivered", "failed", "bounced", "opted_out"].includes(event.status)) {
    throw new NeoApplicationMessagingError("invalid_input", "The provider event is incomplete.");
  }
  return await db.transaction(async (tx) => {
    await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [adapter.workspaceId]);
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`neo-message-provider-event:${adapter.workspaceId}:${routeKey}:${event.eventId}`]);
    const target = await tx.queryOne<{ id: string; outbox_id: string; command_status: string }>(
      `SELECT message.id, message.outbox_id, command.status AS command_status FROM neo_application_messages message
       JOIN neo_application_message_channels channel ON channel.workspace_id = message.workspace_id AND channel.channel = message.channel
       JOIN outbox_commands command ON command.id = message.outbox_id AND command.tenant_id = message.workspace_id
       WHERE message.workspace_id = $1 AND message.channel = $2 AND channel.route_key = $3
         AND command.provider = $3 AND command.idempotency_key = $5
         AND ($6::text IS NULL OR EXISTS (
           SELECT 1 FROM users WHERE id = message.recipient_user_id AND ltrim(phone_number, '+') = $6
         ))
         AND (message.provider_reference = $4 OR
           (message.provider_reference IS NULL AND message.status IN ('dispatching', 'reconciling')))
         AND NOT EXISTS (
           SELECT 1 FROM neo_application_messages other
           WHERE other.workspace_id = $1 AND other.channel = $2 AND other.provider_reference = $4 AND other.id <> message.id
         )
       FOR UPDATE OF command`,
      [adapter.workspaceId, adapter.channel, routeKey, event.providerReference, event.idempotencyKey, whatsappRecipient ?? null],
    );
    const message = target && await tx.queryOne<MessageRow>(
      `SELECT * FROM neo_application_messages WHERE workspace_id = $1 AND id = $2
       AND (provider_reference = $3 OR (provider_reference IS NULL AND status IN ('dispatching', 'reconciling'))) FOR UPDATE`,
      [adapter.workspaceId, target.id, event.providerReference],
    );
    if (!target || !message) throw new NeoApplicationMessagingError("not_found", "The provider event does not match a workspace message.");
    if (message.source_kind === "campaign" && !campaignMockAdapters.has(adapter)) {
      throw new NeoApplicationMessagingError("blocked", "The campaign route cannot verify mock delivery events.");
    }
    const now = new Date().toISOString();
    const eventCost = validMessageCost(event.costMinorUnits) ?? null;
    if (event.costMinorUnits !== undefined && eventCost === null) {
      throw new NeoApplicationMessagingError("invalid_input", "The provider charge is invalid.");
    }
    const prior = await tx.queryOne<{ message_id: string; provider_reference: string; status: string; cost_minor_units: number | null }>(
      `SELECT message_id, provider_reference, status, cost_minor_units FROM neo_application_message_delivery_events
       WHERE workspace_id = $1 AND route_key = $2 AND provider_event_id = $3`,
      [message.workspace_id, routeKey, event.eventId],
    );
    if (prior) {
      if (prior.message_id !== message.id || prior.provider_reference !== event.providerReference || prior.status !== event.status
        || prior.cost_minor_units !== eventCost) {
        throw new NeoApplicationMessagingError("conflict", "The provider event was already recorded with different evidence.");
      }
      return { messageId: message.id, duplicate: true };
    }
    if (event.status === "opted_out") {
      // Dispatch takes the preference lock before the channel lock too.
      await writeMessagePreference(tx, { workspaceId: message.workspace_id, actorUserId: message.recipient_user_id,
        channel: message.channel, purpose: message.purpose, consented: false }, now);
    }
    await tx.queryOne(
      "SELECT channel FROM neo_application_message_channels WHERE workspace_id = $1 AND channel = $2 FOR UPDATE",
      [message.workspace_id, message.channel],
    );
    await tx.execute(
      `INSERT INTO neo_application_message_delivery_events
         (workspace_id, message_id, route_key, provider_event_id, provider_reference, status, cost_minor_units, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [message.workspace_id, message.id, routeKey, event.eventId, event.providerReference, event.status, eventCost, now],
    );
    await tx.execute(
      `UPDATE neo_application_messages SET status = CASE WHEN status = 'delivered' THEN status ELSE COALESCE($3, status) END, provider_reference = $4,
         actual_minor_units = CASE WHEN source_kind = 'campaign' THEN GREATEST(actual_minor_units, $5)
           ELSE COALESCE(actual_minor_units, $5) END
       WHERE workspace_id = $1 AND id = $2`,
      [message.workspace_id, message.id, event.status === "opted_out" ? null : event.status === "bounced" ? "failed" : event.status, event.providerReference, eventCost],
    );
    await auditMessageOutcome(tx, message, `provider_${event.status}`);
    if (event.status === "opted_out") return { messageId: message.id, duplicate: false };
    const lateDelivery = target.command_status === "dead_letter" && event.status === "delivered";
    if (target.command_status === "reconciling" || lateDelivery) {
      await resolveOutboxReconciliation(tx, target.outbox_id, {
        outcome: message.status === "delivered" || event.status === "delivered" ? "succeeded" : "failed", providerReference: event.providerReference,
        actor: { actorType: "system", actorId: "neo-application-messaging" }, note: "Verified programme message receipt", now,
      });
    }
    return { messageId: message.id, duplicate: false };
  });
}

function validProviderReference(channel: Channel, reference: unknown) {
  const pattern = channel === "whatsapp" ? /^[A-Za-z0-9._:=+-]{1,512}$/ : /^[A-Za-z0-9._:-]{1,200}$/;
  return typeof reference === "string" && pattern.test(reference);
}

function validMessageCost(cost: number | undefined) {
  return cost !== undefined && Number.isInteger(cost) && cost >= 0 && cost <= 2_147_483_647 ? cost : undefined;
}

export async function listNeoInAppMessages(db: AppDatabase, input: Actor) {
  return await db.query<{ id: string; rendered_body: string; dispatched_at: string }>(
    `SELECT message.id, message.rendered_body, message.dispatched_at FROM neo_application_messages message
     JOIN neo_workspaces workspace ON workspace.id = message.workspace_id
     WHERE message.workspace_id = $1 AND message.recipient_user_id = $2
       AND workspace.status = 'active' AND message.channel = 'in_app' AND message.status = 'delivered'
     ORDER BY message.dispatched_at DESC, message.id DESC LIMIT 100`,
    [input.workspaceId, input.actorUserId],
  );
}

export async function listNeoApplicationMessageHistory(db: AppDatabase, input: Submission & { actorUserId: string }) {
  return await db.transaction(async (tx) => {
    const facts = await programmeForMessaging(tx, input);
    await authorizeMessaging(tx, { workspaceId: input.workspaceId, actorUserId: input.actorUserId }, facts.definition_id);
    return await tx.query<{
      id: string; channel: Channel; purpose: string; status: string; currency: string;
      estimated_minor_units: number; actual_minor_units: number | null; created_at: string; dispatched_at: string | null;
    }>(
      `SELECT id, channel, purpose, status, currency, estimated_minor_units, actual_minor_units, created_at, dispatched_at
       FROM neo_application_messages WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3
       ORDER BY created_at DESC, id DESC LIMIT 100`, [input.workspaceId, input.instanceId, input.submissionId],
    );
  });
}
