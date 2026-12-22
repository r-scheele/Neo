import { recordStaffActionEvent } from "./audit";
import type { AppDatabase } from "../../shared/db";
import { cutHeldNumbersFromStaffText } from "../homes-privacy";
import { INSPECTION_SERVICES } from "../mobile-inspection-trust/agents";
import { applyStaffInspectionOperation, inspectionOffer, inspectionOperationSummary, staffInspectionAgents, staffInspectionRequests } from "./inspections";

import { listActivityHistory } from "./activity";
import { listAbuseReports, resolveAbuseReport, STAFF_ABUSE_OUTCOMES, type StaffAbuseOutcome } from "./abuse";
import { requireStaffCapability, assertStaffTenant, staffCapabilitySummary } from "./capability";
import { claimStaffAction, completeStaffAction, stageStaffAction, staffActionDigest } from "./confirmations";
import { staffPerformanceDashboard } from "./dashboard";
import { listModerationListings, rejectStaffListing } from "./moderation";
import {
  assertOperationsGrantAvailable,
  maskPhone,
  createAccessProduct,
  expireStaffAccessGrant,
  confirmStaffAccessGrant,
  listAccessGrants,
  listAccessProducts,
  revokeStaffAccessGrant,
  stageStaffAccessGrant,
} from "./passes";
import { addApprovedTester, readLaunchControls, revokeApprovedTester, updateLaunchFlags } from "./launch";
import type {
  StaffCapability,
  StaffActionType,
  StaffActor,
  StaffConsequentialConfirmationStage,
  StaffInspectionTrustPort,
  StaffOperationsCard,
  StaffOperationsOverview,
} from "./types";

export type StaffServiceOptions = {
  inspectionTrust?: StaffInspectionTrustPort;
};

export async function staffOperationsOverview(
  db: AppDatabase,
  actor: StaffActor,
  options: StaffServiceOptions = {},
): Promise<StaffOperationsOverview> {
  const capability = staffCapabilitySummary(actor);
  const [listings, abuseReports, accessProducts, accessGrants, activityHistory, dashboard, launchControls] = await Promise.all([
    capability.canModerateListings
      ? listModerationListings(db, actor, { limit: 25, inspectionTrust: options.inspectionTrust })
      : Promise.resolve([]),
    capability.canReviewAbuseReports ? listAbuseReports(db, actor, { limit: 25 }) : Promise.resolve([]),
    capability.canManageAccessPasses ? listAccessProducts(db, actor) : Promise.resolve([]),
    capability.canManageAccessPasses ? listAccessGrants(db, actor, { limit: 25 }) : Promise.resolve([]),
    capability.canViewAuditHistory ? listActivityHistory(db, actor, { limit: 25 }) : Promise.resolve([]),
    staffPerformanceDashboard(db, actor),
    readLaunchControls(db, actor),
  ]);
  const inspectionAgents = capability.canManageInspections ? await staffInspectionAgents(db, actor) : [];
  const inspectionRequests = capability.canManageInspections ? await staffInspectionRequests(db, actor) : [];
  return { capability, listings, abuseReports, accessProducts, accessGrants, activityHistory, dashboard, launchControls, inspectionAgents, inspectionRequests, inspectionServices: capability.canManageInspections ? INSPECTION_SERVICES : [] };
}

export async function staffOperationsCard(db: AppDatabase, actor: StaffActor): Promise<StaffOperationsCard> {
  requireStaffCapability(actor, "canViewAuditHistory");
  const count = async (sql: string) => Number((await db.queryOne<{ value: string }>(sql, [actor.tenantId]))?.value ?? 0);
  const launch = await readLaunchControls(db, actor);
  return {
    kind: "homes_staff_operations_summary", tenantId: actor.tenantId, role: actor.role,
    pendingModerationCount: await count("SELECT COUNT(*) AS value FROM homes_listings WHERE tenant_id = $1 AND status = 'review'"),
    openAbuseReportsCount: await count("SELECT COUNT(*) AS value FROM homes_listing_reports WHERE tenant_id = $1 AND status IN ('open','reviewing')"),
    activeAccessGrantsCount: await count("SELECT COUNT(*) AS value FROM homes_access_grants WHERE tenant_id = $1 AND status = 'active' AND (expires_at IS NULL OR expires_at::timestamptz > CURRENT_TIMESTAMP)"),
    activeApprovedTestersCount: launch.activeTesterCount, homesEnabled: launch.flags.homesEnabled, route: "/homes/staff-operations",
  };
}

export const STAFF_ACTION_CAPABILITIES: Record<StaffActionType, keyof StaffCapability> = {
  register_inspection_agent: "canManageInspections", publish_inspection_slots: "canManageInspections",
  assign_inspection_agent: "canManageInspections",
  reject_listing: "canModerateListings", resolve_abuse_report: "canReviewAbuseReports",
  create_access_product: "canManageAccessPasses", activate_access_grant: "canManageAccessPasses",
  revoke_access_grant: "canManageAccessPasses", expire_access_grant: "canManageAccessPasses",
  update_launch_flags: "canManageLaunchControls", add_approved_tester: "canManageLaunchControls", revoke_approved_tester: "canManageLaunchControls",
  approve_verified: "canModerateListings", reject_verified: "canModerateListings", revoke_verified: "canModerateListings",
};

/** Profile fields that are structured values (enums and timestamps), validated as such, not text. */
const STRUCTURED_PROFILE_FIELDS = new Set(["status", "feeCadence", "approvedAt", "approvalExpiresAt", "services"]);

/**
 * A staged inspector profile with every staff-typed string, and every string in a list (languages),
 * cut like a reason: renters read the name, city, service area, scope and languages on the agent list.
 */
async function cutInspectionProfileText(db: AppDatabase, tenantId: string, profile: string): Promise<string> {
  let value: unknown;
  try { value = JSON.parse(profile); } catch { return profile; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return profile;
  const record = value as Record<string, unknown>;
  let changed = false;
  const cut = async (text: string) => {
    const result = await cutHeldNumbersFromStaffText(db, tenantId, text);
    changed ||= result !== text;
    return result;
  };
  for (const [field, text] of Object.entries(record)) {
    if (STRUCTURED_PROFILE_FIELDS.has(field)) continue;
    if (typeof text === "string") record[field] = await cut(text);
    else if (Array.isArray(text)) {
      const items: unknown[] = [];
      for (const item of text as unknown[]) items.push(typeof item === "string" ? await cut(item) : item);
      record[field] = items;
    }
  }
  return changed ? JSON.stringify(record) : profile;
}

/**
 * Consequential staff actions run in two steps: the staff member reviews a
 * staged confirmation, then confirms it. The staged payload binds the action
 * to the exact subject version and reason, so a later change cannot be
 * applied by an old confirmation.
 */
export async function stageStaffOperation(
  db: AppDatabase,
  actor: StaffActor,
  input: {
    actionType: StaffActionType;
    subjectId: string;
    reason: string;
    options?: Record<string, string>;
    expiresAt: string;
    now?: string;
    inspectionTrust?: StaffInspectionTrustPort;
  },
): Promise<StaffConsequentialConfirmationStage> {
  requireStaffCapability(actor, STAFF_ACTION_CAPABILITIES[input.actionType]);
  const subject = await staffSubject(db, actor, input.actionType, input.subjectId, false, input.options ?? {});
  // Free text staff type is cut of every held number in the tenant before the payload, digest and
  // shown summary are built, so the confirmation, the action and its history keep the cut text.
  const reason = await cutHeldNumbersFromStaffText(db, actor.tenantId, input.reason.trim());
  if (!reason) throw new Error("Homes staff actions require a reason.");
  const options = { ...input.options };
  if (input.actionType === "register_inspection_agent" && options.profile) options.profile = await cutInspectionProfileText(db, actor.tenantId, options.profile);
  if ((input.actionType === "register_inspection_agent" || input.actionType === "publish_inspection_slots") && Number(options.expectedVersion) !== subject.version) {
    throw new Error("The inspector record changed. Refresh and review the current approval again.");
  }
  if (input.actionType === "assign_inspection_agent") Object.assign(options, await inspectionOffer(db, actor, input.subjectId, options.agentId ?? "", input.now));
  if (input.actionType === "approve_verified" && (!input.options?.expiresAt || !Number.isFinite(Date.parse(input.options.expiresAt)) || Date.parse(input.options.expiresAt) <= Date.parse(input.now ?? new Date().toISOString()))) throw new Error("Badge approval requires an explicit future expiry.");
  if (input.actionType.endsWith("_verified")) {
    if (!input.inspectionTrust?.reviewVerifiedBadge) throw new Error("Inspection review is unavailable until the inspection service is connected.");
    const evidence = await input.inspectionTrust.getListingTrustEvidence({ tenantId: actor.tenantId, listingId: input.subjectId, listingVersion: subject.version });
    if (!evidence) throw new Error("No inspection evidence is available for this listing.");
    options.trustDigest = staffActionDigest(evidence);
  }
  if (input.actionType === "activate_access_grant") {
    if (options.participantId && options.participantId !== input.subjectId) throw new Error("Pass participant must match the reviewed subject.");
    const products = await listAccessProducts(db, actor);
    if (!products.some(product => product.id === options.productId && product.status === "active")) throw new Error("Choose an active access product in this tenant.");
    await assertOperationsGrantAvailable(db, actor, input.subjectId, options.productId);
    const product = products.find(product => product.id === options.productId)!;
    options.productDigest = staffActionDigest(product);
    options.productLabel = `${product.code} v${product.version}, ${product.durationHours} hours, ${product.benefits.join(", ")}`;
  }
  if (input.actionType === "activate_access_grant") {
    const launchControls = await readLaunchControls(db, actor);
    if (!launchControls.flags.urgencyAccessEnabled) {
      throw new Error("Homes urgency access is disabled for this tenant. Enable the launch flag before granting a pass.");
    }
  }
  if (input.actionType === "resolve_abuse_report" && !STAFF_ABUSE_OUTCOMES.some(outcome => outcome === options.outcome)) throw new Error("Choose resolved, dismissed or escalated.");
  if (input.actionType === "create_access_product") {
    const benefits: unknown = JSON.parse(options.benefits ?? "[]");
    if (!options.code?.trim() || !Number.isInteger(Number(options.version ?? 1)) || Number(options.version ?? 1) < 1 || !Number.isInteger(Number(options.durationHours)) || Number(options.durationHours) <= 0 || !Array.isArray(benefits) || benefits.length === 0 || benefits.some(value => typeof value !== "string")) throw new Error("A product needs a code, positive version, whole duration hours and supported benefits.");
  }
  if (input.actionType === "add_approved_tester" && !/^\+\d{8,15}$/.test(options.phoneNumber ?? "")) throw new Error("Use an international tester phone number.");
  const summary = staffSummary(input.actionType, subject, reason, options, input.now);
  return await stageStaffAction(db, {
    actor,
    actionType: input.actionType,
    subjectId: input.subjectId,
    subjectVersion: subject.version,
    reason,
    options,
    displayedSummary: summary,
    expiresAt: input.expiresAt,
    now: input.now,
  });
}

export async function confirmStaffOperation(
  db: AppDatabase,
  actor: StaffActor,
  input: {
    actionType: StaffActionType;
    subjectId: string;
    token: string;
    sourceEventId: string;
    traceId: string;
    now?: string;
    inspectionTrust?: StaffInspectionTrustPort;
  },
): Promise<{ actionType: StaffActionType; subjectId: string; outcome: string; detail?: unknown }> {
  requireStaffCapability(actor, STAFF_ACTION_CAPABILITIES[input.actionType]);
  return await db.transaction(async (transaction) => {
    await transaction.execute("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`homes-staff:${actor.tenantId}`]);
    const claimed = await claimStaffAction(transaction, { ...input, actor });
    const payload = claimed.payload;
    const subject = await staffSubject(transaction, actor, input.actionType, input.subjectId, true, payload.options);
    const expectedDigest = staffActionDigest({ actionType: payload.actionType, subjectId: payload.subjectId, subjectVersion: payload.subjectVersion, reason: payload.reason, options: payload.options });
    if (subject.version !== payload.subjectVersion || expectedDigest !== payload.digest) throw new Error("Homes staff subject changed after review. Nothing was changed.");
    if (input.actionType.endsWith("_verified")) {
      const trust = input.inspectionTrust;
      if (!trust?.reviewVerifiedBadge) throw new Error("Inspection review is unavailable until the inspection service is connected.");
      const evidence = await trust.getListingTrustEvidence({ tenantId: actor.tenantId, listingId: input.subjectId, listingVersion: subject.version });
      if (!evidence || staffActionDigest(evidence) !== payload.options.trustDigest) throw new Error("Inspection evidence changed after review. Review it again.");
      await trust.reviewVerifiedBadge({ tenantId: actor.tenantId, listingId: input.subjectId, listingVersion: subject.version, actorUserId: actor.userId, decision: input.actionType as "approve_verified" | "reject_verified" | "revoke_verified", reason: payload.reason, expiresAt: payload.options.expiresAt, sourceEventId: claimed.id, traceId: input.traceId, now: input.now });
    }
    const outcome = input.actionType.endsWith("_verified") ? { outcome: input.actionType } : await applyStaffOperation(transaction, actor, input.actionType, input.subjectId, payload.subjectVersion, payload.reason, payload.options, { sourceEventId: claimed.id, traceId: input.traceId, now: input.now });
    if (input.actionType.endsWith("_verified")) await recordStaffActionEvent(transaction, { tenantId: actor.tenantId, actorUserId: actor.userId, actorRole: actor.role, actionType: input.actionType, subjectType: "homes_staff_confirmation", subjectId: input.subjectId, reason: payload.reason, outcome: outcome.outcome, sourceEventId: claimed.id, traceId: input.traceId, metadata: { confirmationId: claimed.id }, now: input.now });
    const result = { actionType: input.actionType, subjectId: input.subjectId, outcome: outcome.outcome };
    await completeStaffAction(transaction, { actor, confirmationId: claimed.id, result, now: input.now });
    return result;
  });
}

type StaffSubject = { version: number; label: string };

async function staffSubject(db: AppDatabase, actor: StaffActor, actionType: StaffActionType, subjectId: string, lock = false, options: Record<string, string> = {}): Promise<StaffSubject> {
  const suffix = lock ? " FOR UPDATE" : "";
  if (actionType === "assign_inspection_agent") {
    const request = await db.queryOne<{ version: number; listing_id: string }>("SELECT version, listing_id FROM homes_inspection_requests WHERE tenant_id = $1 AND id = $2" + suffix, [actor.tenantId, subjectId]);
    if (!request) throw new Error("That inspection request is not available in this tenant.");
    const listing = await db.queryOne<{ apartment_type: string; area_label: string }>("SELECT apartment_type, area_label FROM homes_listings WHERE tenant_id = $1 AND id = $2", [actor.tenantId, request.listing_id]);
    return { version: request.version, label: [listing?.apartment_type, listing?.area_label].filter(Boolean).join(" · ") || "Apartment" };
  }
  if (actionType === "register_inspection_agent") {
    const participant = await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_participants WHERE tenant_id = $1 AND id = $2" + suffix, [actor.tenantId, subjectId]);
    if (!participant) throw new Error("That person must first sign in to Neo Homes in this tenant.");
    const agent = await db.queryOne<{ version: number }>("SELECT version FROM homes_inspection_agents WHERE tenant_id = $1 AND participant_id = $2" + suffix, [actor.tenantId, subjectId]);
    return { version: agent?.version ?? 0, label: `inspection agent ${maskPhone(participant.canonical_phone)}` };
  }
  if (actionType === "publish_inspection_slots") {
    const agent = await db.queryOne<{ version: number; display_name: string }>("SELECT version, display_name FROM homes_inspection_agents WHERE tenant_id = $1 AND id = $2" + suffix, [actor.tenantId, subjectId]);
    if (!agent) throw new Error("That inspection agent is not available in this tenant.");
    return { version: agent.version, label: agent.display_name };
  }
  if (actionType === "reject_listing" || actionType.endsWith("_verified")) {
    const row = await db.queryOne<{ version: number }>("SELECT version FROM homes_listings WHERE id = $1 AND tenant_id = $2" + suffix, [subjectId, actor.tenantId]);
    if (!row) throw new Error("Homes listing is not available in this tenant.");
    return { version: row.version, label: `listing ${subjectId}` };
  }
  if (actionType === "resolve_abuse_report") {
    const row = await db.queryOne<{ version: number }>("SELECT version FROM homes_listing_reports WHERE id = $1 AND tenant_id = $2" + suffix, [subjectId, actor.tenantId]);
    if (!row) throw new Error("Homes abuse report is not available in this tenant.");
    return { version: row.version, label: `abuse report ${subjectId}` };
  }
  if (actionType === "activate_access_grant") {
    const row = await db.queryOne<{ id: string; canonical_phone: string }>("SELECT id, canonical_phone FROM homes_participants WHERE id = $1 AND tenant_id = $2" + suffix, [subjectId, actor.tenantId]);
    if (!row) throw new Error("Homes participant is not available in this tenant.");
    return { version: 0, label: `participant ${maskPhone(row.canonical_phone)} (${subjectId})` };
  }
  if (actionType === "revoke_access_grant" || actionType === "expire_access_grant") {
    const row = await db.queryOne<{ version: number }>("SELECT version FROM homes_access_grants WHERE id = $1 AND tenant_id = $2" + suffix, [subjectId, actor.tenantId]);
    if (!row) throw new Error("Homes access grant is not available in this tenant.");
    return { version: row.version, label: `access pass ${subjectId}` };
  }
  if (actionType === "add_approved_tester") {
    assertStaffTenant(actor, subjectId);
    const row = await db.queryOne<{ version: number }>("SELECT version FROM homes_approved_testers WHERE tenant_id = $1 AND phone_number = $2" + suffix, [actor.tenantId, options.phoneNumber ?? ""]);
    return { version: row?.version ?? 0, label: subjectId };
  }
  if (actionType === "create_access_product") {
    assertStaffTenant(actor, subjectId);
    return { version: 0, label: subjectId };
  }
  if (actionType === "update_launch_flags") {
    assertStaffTenant(actor, subjectId);
    const row = await db.queryOne<{ version: number }>("SELECT version FROM homes_staff_launch_controls WHERE tenant_id = $1" + suffix, [subjectId]);
    return { version: row?.version ?? 0, label: `launch controls for ${subjectId}` };
  }
  const row = await db.queryOne<{ version: number }>("SELECT version FROM homes_approved_testers WHERE id = $1 AND tenant_id = $2" + suffix, [subjectId, actor.tenantId]);
  if (!row) throw new Error("Homes approved tester is not available in this tenant.");
  return { version: row.version, label: `approved tester ${subjectId}` };
}

function staffSummary(actionType: StaffActionType, subject: StaffSubject, reason: string, options: Record<string, string>, now = new Date().toISOString()): string {
  const label = subject.label;
  if (actionType === "assign_inspection_agent") return `For ${label}: ${options.assignmentSummary} Reason: ${reason}`;
  if (actionType === "register_inspection_agent" || actionType === "publish_inspection_slots") return `${inspectionOperationSummary(actionType, label, options, now)} Reason: ${reason}`;
  if (actionType === "reject_listing") return `Reject ${label} (v${subject.version}). Reason: ${reason}`;
  if (actionType === "resolve_abuse_report") return `Record abuse report ${label} as ${options.outcome ?? "resolved"}. Reason: ${reason}`;
  if (actionType === "activate_access_grant") return `Activate ${options.productLabel} for ${label}. Reason: ${reason}`;
  if (actionType === "revoke_access_grant") return `Revoke access pass ${label} (v${subject.version}). Reason: ${reason}`;
  if (actionType === "update_launch_flags") return `Change Homes launch flags for ${label}: ${options.flags}. Reason: ${reason}`;
  if (actionType.endsWith("_verified")) return `${actionType.replaceAll("_", " ")} for ${label}${options.expiresAt ? ` until ${options.expiresAt}` : ""}. Reason: ${reason}`;
  if (actionType === "create_access_product") return `Create ${options.code} v${options.version ?? 1}, ${options.durationHours} hours, benefits ${options.benefits}. Reason: ${reason}`;
  if (actionType === "add_approved_tester") return `Approve tester ${options.phoneNumber} for ${label}. Reason: ${reason}`;
  return `${actionType.replaceAll("_", " ")} for ${label}. Reason: ${reason}`;
}

async function applyStaffOperation(
  db: AppDatabase,
  actor: StaffActor,
  actionType: StaffActionType,
  subjectId: string,
  subjectVersion: number,
  reason: string,
  options: Record<string, string>,
  context: { sourceEventId: string; traceId: string; now?: string },
): Promise<{ outcome: string; detail?: unknown }> {
  if (actionType === "register_inspection_agent" || actionType === "publish_inspection_slots" || actionType === "assign_inspection_agent") return await applyStaffInspectionOperation(db, actor, actionType, subjectId, subjectVersion, reason, options, context);
  if (actionType === "create_access_product") {
    const product = await createAccessProduct(db, actor, { code: options.code ?? "", version: Number(options.version ?? 1), durationHours: Number(options.durationHours), benefits: JSON.parse(options.benefits ?? "[]"), reason, status: "active", ...context });
    return { outcome: product.status };
  }
  if (actionType === "add_approved_tester") {
    const tester = await addApprovedTester(db, { actor, phoneNumber: options.phoneNumber ?? "", note: reason, ...context });
    return { outcome: tester.status };
  }
  if (actionType === "expire_access_grant") {
    const result = await expireStaffAccessGrant(db, actor, { grantId: subjectId, reason, ...context });
    return { outcome: result.status };
  }
  if (actionType === "reject_listing") {
    const listing = await rejectStaffListing(db, {
      actor,
      listingId: subjectId,
      reason,
      sourceEventId: context.sourceEventId,
      traceId: context.traceId,
      now: context.now,
    });
    return { outcome: "rejected", detail: { status: listing.status, version: listing.version } };
  }
  if (actionType === "resolve_abuse_report") {
    const outcome = options.outcome as StaffAbuseOutcome;
    const report = await resolveAbuseReport(db, {
      actor,
      reportId: subjectId,
      outcome,
      outcomeReason: reason,
      shareFollowup: options.shareFollowup === "true",
      sourceEventId: context.sourceEventId,
      traceId: context.traceId,
      now: context.now,
    });
    return { outcome: report.status === "reviewing" && report.escalation ? "escalated" : report.status, detail: { status: report.status } };
  }
  if (actionType === "activate_access_grant") {
    const participantId = subjectId;
    const product = (await listAccessProducts(db, actor)).find(product => product.id === options.productId);
    if (!product || staffActionDigest(product) !== options.productDigest) throw new Error("Access product changed after review.");
    const launchControls = await readLaunchControls(db, actor);
    if (!launchControls.flags.urgencyAccessEnabled) {
      throw new Error("Homes urgency access is disabled for this tenant. Enable the launch flag before granting a pass.");
    }
    const staged = await stageStaffAccessGrant(db, actor, {
      participantId,
      productId: options.productId ?? "",
      urgencyAccessEnabled: true,
      expiresAt: options.expiresAt ?? new Date(Date.now() + 15 * 60_000).toISOString(),
      sourceEventId: context.sourceEventId,
      traceId: context.traceId,
      now: context.now,
    });
    const activated = await confirmStaffAccessGrant(db, actor, {
      participantId,
      grantId: staged.grant.id,
      token: staged.token,
      urgencyAccessEnabled: true,
      reason,
      sourceEventId: `${context.sourceEventId}:activate`,
      traceId: context.traceId,
      now: context.now,
    });
    return { outcome: activated.status, detail: { grantId: activated.id, expiresAt: activated.expiresAt ?? null } };
  }
  if (actionType === "revoke_access_grant") {
    const grant = await revokeStaffAccessGrant(db, actor, {
      participantId: (await db.queryOne<{ participant_id: string }>("SELECT participant_id FROM homes_access_grants WHERE id = $1 AND tenant_id = $2", [subjectId, actor.tenantId]))!.participant_id,
      grantId: subjectId,
      reason,
      sourceEventId: context.sourceEventId,
      traceId: context.traceId,
      now: context.now,
    });
    return { outcome: grant.status, detail: { grantId: grant.id } };
  }
  if (actionType === "update_launch_flags") {
    const flags = JSON.parse(options.flags ?? "{}");
    const state = await updateLaunchFlags(db, {
      actor,
      flags,
      reason,
      expectedVersion: subjectVersion,
      sourceEventId: context.sourceEventId,
      traceId: context.traceId,
      now: context.now,
    });
    return { outcome: "flags_updated", detail: { flags: state.flags, version: state.version } };
  }
  const tester = await revokeApprovedTester(db, {
    actor,
    testerId: subjectId,
    reason,
    sourceEventId: context.sourceEventId,
    traceId: context.traceId,
    now: context.now,
  });
  return { outcome: tester.status, detail: { testerId: tester.id } };
}
