import { randomUUID, createHash } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import {
  claimDomainConfirmation,
  completeDomainConfirmation,
  createDomainConfirmation,
  defineDomainConfirmationRegistration,
  findOpenDomainConfirmation,
} from "../../shared/platform/domain-confirmation";

import type { StaffActionType, StaffActor, StaffConsequentialConfirmationStage } from "./types";

export type StaffConfirmationPayload = {
  actionType: StaffActionType;
  subjectId: string;
  subjectVersion: number;
  reason: string;
  /** Extra action inputs, such as the abuse outcome or the new launch flags. */
  options: Record<string, string>;
  digest: string;
};

const PAYLOAD_VERSIONS = {
  register_inspection_agent: "homes-staff-inspection-approval-v1",
  publish_inspection_slots: "homes-staff-inspection-availability-v1",
  assign_inspection_agent: "homes-staff-inspection-assignment-v1",
  create_access_product: "homes-staff-create-product-v1",
  expire_access_grant: "homes-staff-expire-grant-v1",
  add_approved_tester: "homes-staff-add-tester-v1",
  approve_verified: "homes-staff-approve-badge-v1",
  reject_verified: "homes-staff-reject-badge-v1",
  revoke_verified: "homes-staff-revoke-badge-v1",
  reject_listing: "neo-homes-staff-reject-listing-v1",
  resolve_abuse_report: "neo-homes-staff-resolve-abuse-report-v1",
  activate_access_grant: "neo-homes-staff-activate-access-grant-v1",
  revoke_access_grant: "neo-homes-staff-revoke-access-grant-v1",
  update_launch_flags: "neo-homes-staff-update-launch-flags-v1",
  revoke_approved_tester: "neo-homes-staff-revoke-approved-tester-v1",
} as const satisfies Record<StaffActionType, string>;

export const STAFF_CONFIRMATION = defineDomainConfirmationRegistration<"homes", StaffActionType, StaffConfirmationPayload>({
  schemaVersion: "neo-domain-confirmation-registration-v1",
  domain: "homes",
  actionContractVersion: "neo-homes-staff-actions-v1",
  codecs: {
    register_inspection_agent: { payloadSchemaVersion: PAYLOAD_VERSIONS.register_inspection_agent, validate: validatePayload },
    publish_inspection_slots: { payloadSchemaVersion: PAYLOAD_VERSIONS.publish_inspection_slots, validate: validatePayload },
    assign_inspection_agent: { payloadSchemaVersion: PAYLOAD_VERSIONS.assign_inspection_agent, validate: validatePayload },
    create_access_product: { payloadSchemaVersion: PAYLOAD_VERSIONS.create_access_product, validate: validatePayload },
    expire_access_grant: { payloadSchemaVersion: PAYLOAD_VERSIONS.expire_access_grant, validate: validatePayload },
    add_approved_tester: { payloadSchemaVersion: PAYLOAD_VERSIONS.add_approved_tester, validate: validatePayload },
    approve_verified: { payloadSchemaVersion: PAYLOAD_VERSIONS.approve_verified, validate: validatePayload },
    reject_verified: { payloadSchemaVersion: PAYLOAD_VERSIONS.reject_verified, validate: validatePayload },
    revoke_verified: { payloadSchemaVersion: PAYLOAD_VERSIONS.revoke_verified, validate: validatePayload },
    reject_listing: { payloadSchemaVersion: PAYLOAD_VERSIONS.reject_listing, validate: validatePayload },
    resolve_abuse_report: { payloadSchemaVersion: PAYLOAD_VERSIONS.resolve_abuse_report, validate: validatePayload },
    activate_access_grant: { payloadSchemaVersion: PAYLOAD_VERSIONS.activate_access_grant, validate: validatePayload },
    revoke_access_grant: { payloadSchemaVersion: PAYLOAD_VERSIONS.revoke_access_grant, validate: validatePayload },
    update_launch_flags: { payloadSchemaVersion: PAYLOAD_VERSIONS.update_launch_flags, validate: validatePayload },
    revoke_approved_tester: { payloadSchemaVersion: PAYLOAD_VERSIONS.revoke_approved_tester, validate: validatePayload },
  },
});

function validatePayload(payload: StaffConfirmationPayload): void {
  if (!payload || typeof payload !== "object") throw new Error("Homes staff confirmation payload is required.");
  if (!payload.actionType) throw new Error("This Homes staff confirmation is no longer valid. Review the action again.");
  if (!PAYLOAD_VERSIONS[payload.actionType]) throw new Error("Homes staff confirmation action is not registered.");
  if (!payload.subjectId?.trim()) throw new Error("Homes staff confirmation requires a subject.");
  if (!Number.isInteger(payload.subjectVersion) || payload.subjectVersion < 0) throw new Error("Homes staff confirmation requires a subject version.");
  if (!payload.reason?.trim()) throw new Error("Homes staff confirmation requires a reason.");
  if (!payload.options || typeof payload.options !== "object" || Array.isArray(payload.options)) {
    throw new Error("Homes staff confirmation requires an options record.");
  }
  if (!/^[a-f0-9]{64}$/.test(payload.digest)) throw new Error("Homes staff confirmation requires a digest.");
}

export function staffActionDigest(parts: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(canonical(parts))).digest("hex");
}

export async function stageStaffAction(db: AppDatabase, input: {
  actor: StaffActor;
  actionType: StaffActionType;
  subjectId: string;
  subjectVersion: number;
  reason: string;
  options?: Record<string, string>;
  displayedSummary: string;
  expiresAt: string;
  now?: string;
}): Promise<StaffConsequentialConfirmationStage> {
  const reason = input.reason.trim();
  if (!reason) throw new Error("Homes staff actions require a reason.");
  const options = input.options ?? {};
  const digest = staffActionDigest({
    actionType: input.actionType,
    subjectId: input.subjectId,
    subjectVersion: input.subjectVersion,
    reason,
    options,
  });
  const scope = {
    tenantId: input.actor.tenantId,
    actorId: input.actor.userId,
    subjectId: input.subjectId,
    sessionId: input.actor.sessionId,
    actionType: input.actionType,
  };
  const open = await findOpenDomainConfirmation(db, STAFF_CONFIRMATION, scope);
  if (open && open.confirmation.payload.digest === digest) {
    return {
      confirmationId: open.confirmation.id,
      token: open.token,
      actionType: input.actionType,
      subjectId: input.subjectId,
      displayedSummary: open.confirmation.displayedSummary,
      expiresAt: open.confirmation.expiresAt,
    };
  }
  const payload: StaffConfirmationPayload = {
    actionType: input.actionType,
    subjectId: input.subjectId,
    subjectVersion: input.subjectVersion,
    reason,
    options,
    digest,
  };
  const idempotencyKey = `homes-staff:${input.actor.sessionId}:${digest}:${randomUUID()}`;
    const created = await createDomainConfirmation(db, STAFF_CONFIRMATION, {
      tenantId: input.actor.tenantId,
      actionType: input.actionType,
      actorId: input.actor.userId,
      subjectType: "homes_staff_subject",
      subjectId: input.subjectId,
      sessionId: input.actor.sessionId,
      payload,
      displayedSummary: input.displayedSummary,
      expiresAt: input.expiresAt,
      idempotencyKey,
      now: input.now,
    });
    return {
      confirmationId: created.confirmation.id,
      token: created.token,
      actionType: input.actionType,
      subjectId: input.subjectId,
      displayedSummary: created.confirmation.displayedSummary,
      expiresAt: created.confirmation.expiresAt,
    };
}

export async function claimStaffAction(db: AppDatabase, input: {
  actor: StaffActor;
  actionType: StaffActionType;
  subjectId: string;
  token: string;
  sourceEventId: string;
  now?: string;
}): Promise<{ id: string; payload: StaffConfirmationPayload }> {
  const confirmation = await claimDomainConfirmation(db, STAFF_CONFIRMATION, {
    tenantId: input.actor.tenantId,
    token: input.token,
    actorId: input.actor.userId,
    subjectId: input.subjectId,
    sessionId: input.actor.sessionId,
    confirmationEventId: input.sourceEventId,
    now: input.now,
  });
  if (confirmation.actionType !== input.actionType) {
    throw new Error("Homes staff confirmation does not match the requested action.");
  }
  return { id: confirmation.id, payload: confirmation.payload };
}

export async function completeStaffAction(db: AppDatabase, input: {
  actor: StaffActor;
  confirmationId: string;
  result: unknown;
  now?: string;
}): Promise<void> {
  await completeDomainConfirmation(db, STAFF_CONFIRMATION, {
    tenantId: input.actor.tenantId,
    id: input.confirmationId,
    result: input.result,
    now: input.now,
  });
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonical(item)]),
  );
}
