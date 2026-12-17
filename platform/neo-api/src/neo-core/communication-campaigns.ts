import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { getNeoCampaignMockAdapter, handoffNeoCampaignMessage, NeoApplicationMessagingError, type NeoApplicationMessageAdapter } from "./application-messaging";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

const eligibleStatuses = ["draft", "submitted", "under_review", "changes_requested", "approved"];
type CampaignAdapters = ReadonlyMap<string, NeoApplicationMessageAdapter>;
type Actor = { actorUserId: string; workspaceId: string };
type CampaignRef = Actor & { campaignId: string };
type Campaign = {
  id: string; workspace_id: string; instance_id: string; definition_id: string; version_id: string;
  programme_status: string; closes_at: string | null; name: string; channel: string; purpose: string;
  template_ids: string[]; submission_statuses: string[]; excluded_recipient_ids: string[];
  created_by: string; created_at: string; approved_by: string | null; approved_at: string | null;
  approved_digest: string | null; starts_at: string; ends_at: string; interval_seconds: number;
  recipient_limit: number; unit_ceiling: number; budget: number; currency: string;
};
type Target = { recipient_user_id: string; submission_id: string; template_id: string };
type Draft = Actor & {
  instanceId: string; name: string; channel: "email" | "sms" | "whatsapp" | "in_app"; purpose: string;
  templateIds: string[]; submissionStatuses: string[]; excludedRecipientIds: string[];
  startsAt: string; endsAt: string; intervalSeconds: number; recipientLimit: number;
  unitCeiling: number; budget: number; currency: string;
};

const invalid = (message: string) => new NeoApplicationMessagingError("invalid_input", message);
const inRange = (value: number, min: number, max: number) => Number.isSafeInteger(value) && value >= min && value <= max;
const instant = (value: string) => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function uniqueValues(values: string[], min: number, max: number) {
  if (!Array.isArray(values) || values.length < min || values.length > max
    || values.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) throw invalid("A campaign list is invalid.");
  return [...new Set(values)].sort();
}

async function authorize(db: AppDatabase, actor: Actor, definitionId: string, permission: "customer.message" | "submission.approve") {
  await resolveNeoCoreTenantContext(db, {
    workspaceId: actor.workspaceId, actorUserId: actor.actorUserId, permission, scope: { type: "application", ref: definitionId },
  });
}

async function audit(db: AppDatabase, workspaceId: string, campaignId: string, action: string,
  metadata: Record<string, unknown>, actorUserId?: string) {
  await recordNeoWorkspaceAuditEvent(db, {
    workspaceId, actor: actorUserId ? { type: "user", userId: actorUserId } : { type: "system" },
    action, subjectType: "neo_communication_campaign", subjectId: campaignId, metadata,
  });
}

export async function createNeoCommunicationCampaign(db: AppDatabase, input: Draft, clock = () => new Date()) {
  const templateIds = uniqueValues(input.templateIds, 1, 4);
  const statuses = uniqueValues(input.submissionStatuses, 1, 5);
  const excluded = uniqueValues(input.excludedRecipientIds, 0, 1000);
  const now = clock().toISOString();
  if (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 160
    || !["email", "sms", "whatsapp", "in_app"].includes(input.channel) || !/^[a-z][a-z0-9_-]{0,63}$/.test(input.purpose)
    || !/^[A-Z]{3}$/.test(input.currency) || statuses.some((status) => !eligibleStatuses.includes(status))
    || !instant(input.startsAt) || !instant(input.endsAt) || input.endsAt <= input.startsAt || input.endsAt <= now
    || !inRange(input.intervalSeconds, 1, 86400) || !inRange(input.recipientLimit, 1, 1000)
    || !inRange(input.unitCeiling, 0, 2147483647) || !inRange(input.budget, input.unitCeiling, Number.MAX_SAFE_INTEGER)) {
    throw invalid("Set a valid purpose, audience, schedule, channel and budget.");
  }
  return await db.transaction(async (tx) => {
    const programme = await tx.queryOne<{ definition_id: string; version_id: string }>(
      "SELECT definition_id, version_id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
      [input.workspaceId, input.instanceId],
    );
    if (!programme) throw new NeoApplicationMessagingError("not_found", "The programme is unavailable.");
    await authorize(tx, input, programme.definition_id, "customer.message");
    const policy = await tx.queryOne(
      "SELECT channel FROM neo_application_message_channels WHERE workspace_id = $1 AND channel = $2 AND currency = $3",
      [input.workspaceId, input.channel, input.currency],
    );
    const templates = await tx.query<{ id: string }>(
      `SELECT id FROM neo_application_message_templates WHERE workspace_id = $1 AND version_id = $2 AND channel = $3
       AND purpose = $4 AND variant <> '' AND id = ANY($5::text[])`,
      [input.workspaceId, programme.version_id, input.channel, input.purpose, templateIds],
    );
    const exclusions = await tx.queryOne<{ count: number }>(
      `SELECT count(DISTINCT recipient_user_id) AS count FROM neo_application_message_recipients
       WHERE workspace_id = $1 AND instance_id = $2 AND recipient_user_id = ANY($3::text[])`,
      [input.workspaceId, input.instanceId, excluded],
    );
    if (!policy || templates.length !== templateIds.length || exclusions?.count !== excluded.length) {
      throw invalid("Select matching template variants, a workspace channel and exclusions from this programme.");
    }
    const id = randomUUID();
    await tx.execute(
      `INSERT INTO neo_communication_campaigns
       (id, workspace_id, instance_id, name, channel, purpose, template_ids, submission_statuses, excluded_recipient_ids,
        created_by, created_at, starts_at, ends_at, interval_seconds, recipient_limit, unit_ceiling, budget, currency, next_send_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $12)`,
      [id, input.workspaceId, input.instanceId, input.name.trim(), input.channel, input.purpose, templateIds, statuses, excluded,
        input.actorUserId, now, input.startsAt, input.endsAt, input.intervalSeconds, input.recipientLimit, input.unitCeiling, input.budget, input.currency],
    );
    await audit(tx, input.workspaceId, id, "neo.campaign.created", { templateIds, exclusionCount: excluded.length }, input.actorUserId);
    return id;
  });
}

async function campaignForReview(db: AppDatabase, input: CampaignRef, lock = false) {
  if (lock) {
    // Match the same programme-first lock order as #158 dispatch and handoff.
    await db.queryOne(
      `SELECT p.id FROM neo_programme_instances p JOIN neo_communication_campaigns c
         ON c.workspace_id = p.workspace_id AND c.instance_id = p.id
       WHERE c.workspace_id = $1 AND c.id = $2 FOR UPDATE OF p`, [input.workspaceId, input.campaignId],
    );
  }
  const campaign = await db.queryOne<Campaign>(
    `SELECT c.*, p.definition_id, p.version_id, p.status AS programme_status, p.closes_at
     FROM neo_communication_campaigns c JOIN neo_programme_instances p
       ON p.workspace_id = c.workspace_id AND p.id = c.instance_id
     WHERE c.workspace_id = $1 AND c.id = $2 ${lock ? "FOR UPDATE OF c" : ""}`, [input.workspaceId, input.campaignId],
  );
  if (!campaign) throw new NeoApplicationMessagingError("not_found", "The campaign is unavailable.");
  await authorize(db, input, campaign.definition_id, "submission.approve");
  return campaign;
}

async function reviewAudience(db: AppDatabase, campaign: Campaign, now: string, adapters?: CampaignAdapters) {
  if (campaign.programme_status !== "open" || campaign.ends_at <= now
    || (campaign.closes_at && campaign.ends_at > campaign.closes_at)) {
    throw new NeoApplicationMessagingError("blocked", "Set a campaign window within an open programme.");
  }
  const channel = await db.queryOne<{ enabled: boolean; estimated_minor_units: number; route_key: string }>(
    `SELECT enabled, estimated_minor_units, route_key FROM neo_application_message_channels
     WHERE workspace_id = $1 AND channel = $2 AND currency = $3`, [campaign.workspace_id, campaign.channel, campaign.currency],
  );
  if (!channel?.enabled || channel.estimated_minor_units > campaign.unit_ceiling) {
    throw new NeoApplicationMessagingError("blocked", "The channel cannot send within the campaign's approved charge ceiling.");
  }
  if (campaign.channel !== "in_app" && !getNeoCampaignMockAdapter(
    adapters, channel.route_key, campaign.workspace_id, campaign.channel, campaign.unit_ceiling,
  )) {
    throw new NeoApplicationMessagingError("blocked", "Register a certified mock adapter for this workspace channel before approving.");
  }
  const templates = await db.query<{ id: string; variant: string; body: string }>(
    `SELECT id, variant, body FROM neo_application_message_templates WHERE workspace_id = $1 AND version_id = $2
       AND channel = $3 AND purpose = $4 AND variant <> '' AND id = ANY($5::text[]) ORDER BY variant COLLATE "C", id`,
    [campaign.workspace_id, campaign.version_id, campaign.channel, campaign.purpose, campaign.template_ids],
  );
  if (templates.length !== campaign.template_ids.length) {
    throw new NeoApplicationMessagingError("blocked", "The approved campaign templates are unavailable.");
  }
  const recipients = await db.query<Omit<Target, "template_id">>(
    `SELECT DISTINCT ON (r.recipient_user_id) r.recipient_user_id, r.submission_id
     FROM neo_application_message_recipients r
     JOIN neo_programme_submissions s ON (s.workspace_id, s.instance_id, s.id) = (r.workspace_id, r.instance_id, r.submission_id)
     JOIN neo_application_message_preferences pref ON pref.workspace_id = r.workspace_id AND pref.recipient_user_id = r.recipient_user_id
     LEFT JOIN neo_application_message_handover h ON (h.workspace_id, h.instance_id, h.submission_id) = (r.workspace_id, r.instance_id, r.submission_id)
     WHERE r.workspace_id = $1 AND r.instance_id = $2 AND r.bound_at IS NOT NULL AND s.kind = 'application'
       AND s.status = ANY($3::text[]) AND NOT (r.recipient_user_id = ANY($4::text[])) AND h.held IS DISTINCT FROM TRUE
       AND pref.channel = $5 AND pref.purpose = $6 AND pref.consented
       AND NOT neo_message_recipient_bounced(r.workspace_id, $5, r.recipient_user_id)
     ORDER BY r.recipient_user_id, r.submission_id LIMIT $7`,
    [campaign.workspace_id, campaign.instance_id, campaign.submission_statuses, campaign.excluded_recipient_ids,
      campaign.channel, campaign.purpose, campaign.recipient_limit + 1],
  );
  const maximumCost = recipients.length * campaign.unit_ceiling;
  if (!recipients.length || recipients.length > campaign.recipient_limit || maximumCost > campaign.budget) {
    throw new NeoApplicationMessagingError("blocked", "The eligible audience must fit within the recipient limit and campaign budget.");
  }
  const targets = recipients.map((target) => {
    const index = createHash("sha256").update(target.recipient_user_id).digest().readUInt32BE() % templates.length;
    return { ...target, template_id: templates[index]!.id };
  });
  const { id, workspace_id, instance_id, name, channel: channelName, purpose, submission_statuses, excluded_recipient_ids,
    starts_at, ends_at, interval_seconds, recipient_limit, unit_ceiling, budget, currency } = campaign;
  const digest = createHash("sha256").update(JSON.stringify([
    id, workspace_id, instance_id, name, channelName, purpose, submission_statuses, excluded_recipient_ids,
    starts_at, ends_at, interval_seconds, recipient_limit, unit_ceiling, budget, currency, templates, targets,
  ])).digest("hex");
  return {
    targets, preview: { digest, name, channel: channelName, purpose, submissionStatuses: submission_statuses,
      exclusionCount: excluded_recipient_ids.length, templates, startsAt: starts_at, endsAt: ends_at, intervalSeconds: interval_seconds,
      recipientLimit: recipient_limit, recipientCount: targets.length, unitCeiling: unit_ceiling, maximumCost, budget, currency },
  };
}

export async function previewNeoCommunicationCampaign(
  db: AppDatabase, input: CampaignRef, clock = () => new Date(), adapters?: CampaignAdapters,
) {
  const campaign = await campaignForReview(db, input);
  if (campaign.approved_at) throw new NeoApplicationMessagingError("conflict", "The campaign has already been approved.");
  return (await reviewAudience(db, campaign, clock().toISOString(), adapters)).preview;
}

export async function approveNeoCommunicationCampaign(
  db: AppDatabase, input: CampaignRef & { expectedDigest: string }, clock = () => new Date(), adapters?: CampaignAdapters,
) {
  return await db.transaction(async (tx) => {
    const campaign = await campaignForReview(tx, input, true);
    if (campaign.created_by === input.actorUserId) {
      throw new NeoApplicationMessagingError("blocked", "A different reviewer must approve the campaign.");
    }
    if (campaign.approved_digest && campaign.approved_digest === input.expectedDigest) return;
    if (campaign.approved_at) throw new NeoApplicationMessagingError("conflict", "The campaign has already been approved.");
    const now = clock().toISOString();
    const { targets, preview } = await reviewAudience(tx, campaign, now, adapters);
    if (preview.digest !== input.expectedDigest) {
      throw new NeoApplicationMessagingError("conflict", "Review the current audience and campaign before approving.");
    }
    await tx.execute(
      `INSERT INTO neo_communication_campaign_targets (workspace_id, instance_id, campaign_id, recipient_user_id, submission_id, template_id)
       SELECT $1, $2, $3, recipient_user_id, submission_id, template_id FROM
       jsonb_to_recordset($4::jsonb) AS target(recipient_user_id text, submission_id text, template_id text)`,
      [campaign.workspace_id, campaign.instance_id, campaign.id, JSON.stringify(targets)],
    );
    await tx.execute(
      "UPDATE neo_communication_campaigns SET approved_by = $3, approved_at = $4, approved_digest = $5 WHERE workspace_id = $1 AND id = $2",
      [campaign.workspace_id, campaign.id, input.actorUserId, now, preview.digest],
    );
    await audit(tx, campaign.workspace_id, campaign.id, "neo.campaign.approved",
      { audienceDigest: preview.digest, recipientCount: targets.length, maximumCost: preview.maximumCost }, input.actorUserId);
  });
}

export async function sweepNeoCommunicationCampaigns(
  db: AppDatabase, input: { now: string; limit?: number }, adapters?: CampaignAdapters,
) {
  const limit = input.limit ?? 5;
  if (!instant(input.now) || !inRange(limit, 1, 25)) throw invalid("Choose a valid campaign sweep limit and time.");
  const mockRoutes = [...(adapters ?? [])].flatMap(([routeKey, adapter]) =>
    getNeoCampaignMockAdapter(adapters, routeKey, adapter.workspaceId, adapter.channel)
      ? [{ route_key: routeKey, workspace_id: adapter.workspaceId, channel: adapter.channel }] : []);
  const due = await db.query<{
    workspace_id: string; instance_id: string; campaign_id: string; recipient_user_id: string; submission_id: string;
  }>(
    `SELECT c.workspace_id, c.instance_id, c.id AS campaign_id, t.recipient_user_id, t.submission_id
     FROM neo_communication_campaigns c
     JOIN neo_application_message_channels channel ON (channel.workspace_id, channel.channel) = (c.workspace_id, c.channel)
     CROSS JOIN LATERAL (
       SELECT recipient_user_id, submission_id FROM neo_communication_campaign_targets
       WHERE workspace_id = c.workspace_id AND campaign_id = c.id AND message_id IS NULL AND skipped_at IS NULL
       ORDER BY recipient_user_id LIMIT 1
     ) t
     WHERE c.approved_at IS NOT NULL AND c.starts_at <= $1 AND c.ends_at > $1
       AND (c.channel = 'in_app' OR EXISTS (
         SELECT 1 FROM jsonb_to_recordset($3::jsonb) AS mock(route_key text, workspace_id text, channel text)
         WHERE (mock.route_key, mock.workspace_id, mock.channel) = (channel.route_key, c.workspace_id, c.channel)
       ))
     ORDER BY c.starts_at, c.id LIMIT $2`, [input.now, limit, JSON.stringify(mockRoutes)],
  );
  let handedOff = 0;
  for (const target of due) {
    if (await db.transaction(async (tx) => {
      try {
        const message = await handoffNeoCampaignMessage(tx, {
          workspaceId: target.workspace_id, instanceId: target.instance_id, submissionId: target.submission_id,
          campaignId: target.campaign_id, recipientId: target.recipient_user_id, now: input.now,
        }, adapters);
        if (message) return true;
      } catch (error) {
        if (!(error instanceof NeoApplicationMessagingError) || !["blocked", "not_found"].includes(error.code)) throw error;
      }
      const skipped = await tx.execute(
        `UPDATE neo_communication_campaign_targets SET skipped_at = $4
         WHERE workspace_id = $1 AND campaign_id = $2 AND recipient_user_id = $3 AND message_id IS NULL AND skipped_at IS NULL`,
        [target.workspace_id, target.campaign_id, target.recipient_user_id, input.now],
      );
      if (Number(skipped.changes)) {
        await audit(tx, target.workspace_id, target.campaign_id, "neo.campaign.target_skipped", { audienceCount: 1 });
      }
      return false;
    })) handedOff += 1;
  }
  await db.transaction(async (tx) => {
    const closed = await tx.query<{ workspace_id: string; campaign_id: string; count: number }>(
      `WITH expired AS (
         SELECT c.workspace_id, c.id FROM neo_communication_campaigns c
         WHERE c.approved_at IS NOT NULL AND c.ends_at <= $1 AND EXISTS (
           SELECT 1 FROM neo_communication_campaign_targets t WHERE t.workspace_id = c.workspace_id AND t.campaign_id = c.id
             AND t.message_id IS NULL AND t.skipped_at IS NULL
         )
         ORDER BY c.ends_at, c.id LIMIT $2 FOR UPDATE OF c SKIP LOCKED
       ), skipped AS (
         UPDATE neo_communication_campaign_targets t SET skipped_at = $1 FROM expired
         WHERE t.workspace_id = expired.workspace_id AND t.campaign_id = expired.id AND t.message_id IS NULL AND t.skipped_at IS NULL
         RETURNING t.workspace_id, t.campaign_id
       )
       SELECT workspace_id, campaign_id, count(*) AS count FROM skipped GROUP BY workspace_id, campaign_id`, [input.now, limit],
    );
    for (const campaign of closed) {
      await audit(tx, campaign.workspace_id, campaign.campaign_id, "neo.campaign.target_skipped",
        { audienceCount: campaign.count, reason: "window_expired" });
    }
  });
  return handedOff;
}

export async function readNeoCommunicationCampaign(db: AppDatabase, input: CampaignRef) {
  const campaign = await campaignForReview(db, input);
  const counts = await db.queryOne(
    `SELECT count(*) AS approved, count(*) FILTER (WHERE t.message_id IS NULL AND t.skipped_at IS NULL) AS pending,
       count(*) FILTER (WHERE t.skipped_at IS NOT NULL OR m.status = 'suppressed') AS suppressed,
       count(*) FILTER (WHERE m.status = 'delivered') AS delivered, count(*) FILTER (WHERE m.status = 'failed') AS failed,
       count(*) FILTER (WHERE m.status = 'accepted') AS accepted, count(*) FILTER (WHERE m.status = 'queued') AS queued,
       count(*) FILTER (WHERE m.status IN ('reconciling', 'dispatching')) AS unresolved,
       count(*) FILTER (WHERE pref.consented IS FALSE) AS opted_out,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM neo_application_message_delivery_events e
         WHERE e.workspace_id = m.workspace_id AND e.message_id = m.id AND e.status = 'bounced')) AS bounced,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM neo_application_message_delivery_events e
         WHERE e.workspace_id = m.workspace_id AND e.message_id = m.id AND e.status = 'opted_out')) AS provider_opted_out,
       COALESCE(sum(m.actual_minor_units), 0)::bigint AS recorded_cost
     FROM neo_communication_campaign_targets t
     LEFT JOIN neo_application_messages m ON m.workspace_id = t.workspace_id AND m.id = t.message_id
     LEFT JOIN neo_application_message_preferences pref ON pref.workspace_id = t.workspace_id AND pref.recipient_user_id = t.recipient_user_id
       AND pref.channel = $3 AND pref.purpose = $4
     WHERE t.workspace_id = $1 AND t.campaign_id = $2`, [campaign.workspace_id, campaign.id, campaign.channel, campaign.purpose],
  );
  return { id: campaign.id, name: campaign.name, approvedBy: campaign.approved_by, approvedAt: campaign.approved_at,
    startsAt: campaign.starts_at, endsAt: campaign.ends_at, currency: campaign.currency, budget: campaign.budget, counts };
}
