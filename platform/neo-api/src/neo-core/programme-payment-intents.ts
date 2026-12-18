import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { isCurrency } from "../shared/domain";
import { createPaystackPaymentProvider, type PaymentAdjustmentWebhookEvent, type PaymentProvider } from "../shared/payments";
import type { NeoPaymentsDefinition } from "./application-definition";
import { loadNeoApplicationDefinitionVersion } from "./application-lifecycle";
import { parseProgrammeIsoInstant } from "./programme-iso-instant";
import {
  hasUnlinkedPaymentEvidence, netPaymentForSlot, PROGRAMME_OPEN_PAYMENT_CASES_SQL, PROGRAMME_PAYABLE_STATES,
  PROGRAMME_PAYMENT_EVENT_TOTALS_SQL, PROGRAMME_UNLINKED_PAYMENT_EVENT_SQL, programmePaymentSlots, readPaymentSlotBalances,
  type PaymentSlot,
} from "./programme-payment-balances";
import { reconcileNeoProgrammePaymentEvidence, withProgrammePaymentCollectionLock } from "./programme-runtime";
import { resolveNeoPublicAccessToken, type NeoPublicAccessTokenRecord } from "./public-access";
import { NeoTenantIsolationError, resolveNeoCoreTenantContext } from "./tenant-isolation";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

const DAY_MS = 86_400_000;
const INTENT_LIFETIME_MS = 30 * 60_000;
const MIN_CHECKOUT_WINDOW_MS = 60_000;
const PAYSTACK_CLOCK_SKEW_MS = 5 * 60_000;
const sandboxVerification = new WeakMap<PaymentProvider, (reference: string) => Promise<string>>();

export function createNeoProgrammeSandboxPaystackProvider(secretKey: string): PaymentProvider {
  if (!secretKey.startsWith("sk_test_")) {
    throw new NeoProgrammePaymentError("unavailable", "Programme payments require Paystack sandbox credentials.");
  }
  const adapter = Object.freeze(createPaystackPaymentProvider({ secretKey }));
  sandboxVerification.set(adapter, async (reference) => {
    const response = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json() as { status?: boolean; data?: { reference?: string; domain?: string; status?: string } } | null;
    if (!response.ok || result?.status !== true || result.data?.domain !== "test" || result.data.reference !== reference
      || typeof result.data.status !== "string") {
      throw new NeoProgrammePaymentError("unavailable", "Paystack could not verify the original sandbox checkout.");
    }
    if (!/^[a-z_]{1,24}$/.test(result.data.status)) {
      throw new NeoProgrammePaymentError("unavailable", "Paystack returned an unknown checkout status.");
    }
    return result.data.status;
  });
  return adapter;
}

export { programmePaymentSlots } from "./programme-payment-balances";

export class NeoProgrammePaymentError extends Error {
  constructor(public readonly code: "not_found" | "invalid_input" | "invalid_signature" | "unavailable" | "conflict", message: string) {
    super(message);
    this.name = "NeoProgrammePaymentError";
  }
}

type PaymentScope = { workspaceId: string; instanceId: string; submissionId: string };
type PaymentIdentity = PaymentScope & { actorUserId: string };
type PublicPaymentIdentity = PaymentScope & { token: string };

type IntentRow = {
  id: string; rule_key: string; instalment_key: string | null; provider: string; provider_reference: string;
  amount_minor_units: number; currency: string; status: string; expires_at: string;
  checkout_url: string | null; checkout_issued_at: string | null; provider_state: string | null;
};
type StoredIntent = IntentRow & { workspace_id: string; instance_id: string; submission_id: string; created_at: string };
type ProgrammePaymentDisposition = "allocated" | "refund_review" | "reconcile_amount";

type CheckoutSelection = { ruleKey: string; instalmentKey?: string; operationKey: string };
type PaymentReservation = PaymentIdentity & CheckoutSelection & { provider: PaymentProvider["name"]; now?: string };
type CheckoutReservation = (PaymentIdentity | PublicPaymentIdentity) & CheckoutSelection & { now?: string };
type PaymentWindow = { version_id: string; status: string; closes_at: string | null; closed_at: string | null };

function registrationPaymentClosed(programme: PaymentWindow, payments: NeoPaymentsDefinition, at: string): boolean {
  return Boolean(payments.closeWithRegistration && (
    (programme.closes_at && programme.closes_at <= at)
    || (programme.status === "closed" && (!programme.closed_at || programme.closed_at <= at))
  ));
}

function checkoutExpiry(now: number, closesAt: string | null): string {
  const deadline = closesAt ? Date.parse(closesAt) : Infinity;
  if (deadline - now < MIN_CHECKOUT_WINDOW_MS) {
    throw new NeoProgrammePaymentError("unavailable", "There is not enough time to start checkout before registration closes.");
  }
  return new Date(Math.min(now + INTENT_LIFETIME_MS, deadline)).toISOString();
}

/** A programme checkout has at most one allocated receipt. Lock the intent against refunds while applying it. */
export async function readNeoProgrammeBookingReceipt(db: AppDatabase, input: PaymentScope & {
  intentId: string; ruleKey: string; amountMinorUnits: number; currency: string; now: string;
}) {
  const receipt = await db.queryOne<{ id: string }>(
    `SELECT intent.id FROM neo_programme_payment_intents intent
     JOIN neo_programme_payment_receipts receipt
       ON (receipt.workspace_id, receipt.instance_id, receipt.submission_id, receipt.intent_id)
        = (intent.workspace_id, intent.instance_id, intent.submission_id, intent.id)
     JOIN neo_programme_payment_events evidence
       ON (evidence.workspace_id, evidence.instance_id, evidence.submission_id, evidence.id)
        = (receipt.workspace_id, receipt.instance_id, receipt.submission_id, receipt.allocated_event_id)
     WHERE intent.workspace_id = $1 AND intent.submission_id = $2 AND intent.id = $3
       AND intent.instance_id = $7 AND intent.rule_key = $8 AND intent.instalment_key IS NULL
       AND intent.amount_minor_units = $4 AND intent.currency = $5 AND intent.status = 'confirmed'
       AND receipt.disposition = 'allocated' AND receipt.provider = intent.provider
       AND receipt.amount_minor_units = $4 AND receipt.currency = $5
       AND receipt.confirmed_at >= intent.created_at AND receipt.confirmed_at < intent.expires_at AND receipt.confirmed_at <= $6
       AND evidence.status = 'verified' AND evidence.amount_minor_units = $4 AND evidence.currency = $5
     FOR SHARE OF intent`,
    [input.workspaceId, input.submissionId, input.intentId, input.amountMinorUnits, input.currency, input.now, input.instanceId, input.ruleKey],
  );
  if (receipt && await hasNeoProgrammeBookingPaymentRule(db, input)) return receipt;
}

export async function hasNeoProgrammeBookingPaymentRule(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; ruleKey: string; amountMinorUnits: number; currency: string;
}): Promise<boolean> {
  const instance = await db.queryOne<{ version_id: string }>(
    "SELECT version_id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2", [input.workspaceId, input.instanceId],
  );
  if (!instance) return false;
  const { compiled: { definition } } = await loadNeoApplicationDefinitionVersion(db, {
    workspaceId: input.workspaceId, versionId: instance.version_id,
  });
  return definition.payments.currency === input.currency && definition.payments.rules.some((rule) =>
    rule.key === input.ruleKey && rule.purpose === "booking" && rule.amountMinorUnits === input.amountMinorUnits,
  );
}

export async function reserveNeoProgrammePayment(db: AppDatabase, input: PaymentReservation) {
  const { intent } = await reserveProgrammePayment(db, input);
  return intent;
}

async function reserveProgrammePayment(db: AppDatabase, input: CheckoutReservation & { provider: PaymentProvider["name"] }) {
  if (typeof input.operationKey !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.operationKey)) {
    throw new NeoProgrammePaymentError("invalid_input", "Supply a valid payment operation key.");
  }
  const scope = [input.workspaceId, input.instanceId, input.submissionId];
  const instance = await db.queryOne<{ definition_id: string }>(
    "SELECT definition_id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2", scope.slice(0, 2),
  );
  if (!instance) throw new NeoProgrammePaymentError("not_found", "The programme is unavailable.");
  return await db.transaction(async (tx) => {
    const actor = "token" in input ? { type: "public_token" as const } : { type: "user" as const, userId: input.actorUserId };
    let publicGrant: NeoPublicAccessTokenRecord | undefined;
    if ("token" in input) {
      const grant = await resolvePublicPaymentGrant(tx, input, "payment.initiate", false);
      await tx.queryOne("SELECT id FROM neo_public_access_tokens WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [grant.workspaceId, grant.id]);
      publicGrant = await resolvePublicPaymentGrant(tx, input, "payment.initiate", false);
    } else {
      await authorizeProgrammePayment(tx, input, instance.definition_id, "payment.manage");
    }
    const programme = await tx.queryOne<PaymentWindow>(
      "SELECT version_id, status, closes_at, closed_at FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", scope.slice(0, 2),
    );
    const submission = await tx.queryOne<{ kind: string; status: string; payment_status: string }>(
      "SELECT kind, status, payment_status FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 FOR UPDATE", scope,
    );
    if (!programme || submission?.kind !== "application") throw new NeoProgrammePaymentError("not_found", "The application is unavailable.");
    if ("token" in input) {
      const workspace = await tx.queryOne(
        "SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active' FOR SHARE", [input.workspaceId],
      );
      if (!workspace) throw new NeoProgrammePaymentError("not_found", "The workspace is unavailable.");
    } else {
      await lockProgrammePaymentAccess(tx, input);
      await authorizeProgrammePayment(tx, input, instance.definition_id, "payment.manage");
    }
    if (programme.status === "archived" || !PROGRAMME_PAYABLE_STATES.includes(submission.status)) {
      throw new NeoProgrammePaymentError("unavailable", "The application must have a place before payment can start.");
    }
    const { compiled } = await loadNeoApplicationDefinitionVersion(tx, { workspaceId: input.workspaceId, versionId: programme.version_id });
    if ("token" in input && !isCurrency(compiled.definition.payments.currency)) {
      throw new NeoProgrammePaymentError("unavailable", "The published currency is unavailable for checkout.");
    }
    const instalmentKey = input.instalmentKey ?? null;
    const slot = programmePaymentSlots(compiled.definition)
      .find((slot) => slot.ruleKey === input.ruleKey && slot.instalmentKey === instalmentKey);
    if (!slot) throw new NeoProgrammePaymentError("invalid_input", "The instalment is unavailable in the published payment plan.");
    const now = new Date(input.now ?? Date.now());
    if (!Number.isFinite(now.getTime())) throw new NeoProgrammePaymentError("invalid_input", "Supply a valid payment time.");
    const timestamp = now.toISOString();
    const { payments } = compiled.definition;
    if (registrationPaymentClosed(programme, payments, timestamp)) {
      throw new NeoProgrammePaymentError("unavailable", "Payment closed with registration.");
    }
    const closesAt = payments.closeWithRegistration ? programme.closes_at : null;
    await tx.execute(
      `UPDATE neo_programme_payment_intents SET status = 'expired' WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3
       AND status = 'reserved' AND expires_at <= $4`, [...scope, timestamp],
    );
    const requirePayableBalance = async () => {
      if (await hasUnlinkedPaymentEvidence(tx, scope)) {
        throw new NeoProgrammePaymentError("unavailable", "Reconcile existing payments before creating another instalment checkout.");
      }
      const remaining = slot.amountMinorUnits - netPaymentForSlot(await readPaymentSlotBalances(tx, scope), slot);
      if (remaining <= 0) throw new NeoProgrammePaymentError("unavailable", "The instalment has already been paid.");
      return remaining;
    };
    const exhausted = publicGrant !== undefined && checkoutUsesExhausted(publicGrant);
    // A capped grant can recover only an operation that it reserved.
    const storedOperationKey = publicGrant?.maxUses === undefined ? input.operationKey : `${input.operationKey}:${publicGrant.id}`;
    const replay = await tx.queryOne<IntentRow>(
      `SELECT * FROM neo_programme_payment_intents WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3
       AND (operation_key = $4 OR (NOT $5::boolean AND operation_key = $6))
       ORDER BY (operation_key = $4) DESC LIMIT 1`,
      [...scope, storedOperationKey, exhausted, input.operationKey],
    );
    if (replay) {
      if (replay.rule_key !== slot.ruleKey || replay.instalment_key !== instalmentKey || replay.provider !== input.provider) {
        throw new NeoProgrammePaymentError("conflict", "This payment operation was reserved for a different instalment or provider.");
      }
      if ("token" in input && replay.status !== "confirmed") {
        if (submission.payment_status === "verified") throw new NeoProgrammePaymentError("unavailable", "The application has already paid.");
        await requirePayableBalance();
      }
      return { intent: projectIntent(replay), closesAt };
    }
    if (exhausted) throw new NeoProgrammePaymentError("not_found", "The checkout operation is unavailable.");
    if (submission.payment_status === "verified") throw new NeoProgrammePaymentError("unavailable", "The application has already paid.");
    const current = await tx.queryOne<IntentRow>(
      `SELECT * FROM neo_programme_payment_intents WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3
         AND rule_key = $4 AND instalment_key IS NOT DISTINCT FROM $5::text
         AND status IN ('reserved', 'initializing', 'pending', 'review')`,
      [...scope, slot.ruleKey, instalmentKey],
    );
    if (current) throw new NeoProgrammePaymentError("conflict", "An existing payment operation already covers this instalment.");
    const expiresAt = checkoutExpiry(now.getTime(), closesAt);
    const remaining = await requirePayableBalance();
    const id = randomUUID();
    const row = await tx.queryOne<IntentRow>(
      `INSERT INTO neo_programme_payment_intents
       (id, workspace_id, instance_id, submission_id, rule_key, instalment_key, operation_key, provider, provider_reference,
        amount_minor_units, currency, status, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'reserved', $12, $13)
       RETURNING *`,
      [id, ...scope, slot.ruleKey, instalmentKey, storedOperationKey, input.provider, `neo-reg-${id}`,
        remaining, payments.currency, expiresAt, timestamp],
    );
    if (!row) throw new NeoProgrammePaymentError("conflict", "The payment could not be reserved.");
    if ("token" in input && publicGrant?.maxUses !== undefined) {
      await resolveNeoPublicAccessToken(tx, {
        token: input.token, workspaceId: input.workspaceId, scopeType: "submission", scopeRef: input.submissionId,
        requiredCapability: "payment.initiate", consume: true,
      });
    }
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId: input.workspaceId, actor,
      action: "neo.programme_payment.reserved", subjectType: "neo_programme_payment_intent", subjectId: id,
      metadata: { submissionId: input.submissionId, amountMinorUnits: row.amount_minor_units, currency: row.currency }, now: timestamp,
    });
    return { intent: projectIntent(row), closesAt };
  });
}

async function lockProgrammePaymentAccess(db: AppDatabase, actor: { workspaceId: string; actorUserId: string }) {
  const member = await db.queryOne<{ role_id: string }>(
    "SELECT role_id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE", [actor.workspaceId, actor.actorUserId],
  );
  if (member) await db.queryOne("SELECT id FROM neo_workspace_roles WHERE workspace_id = $1 AND id = $2 FOR SHARE", [actor.workspaceId, member.role_id]);
  await db.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [actor.workspaceId]);
}

async function authorizeProgrammePayment(
  db: AppDatabase, { workspaceId, actorUserId }: { workspaceId: string; actorUserId: string },
  definitionId: string, permission: "payment.read" | "payment.manage",
) {
  try {
    return await resolveNeoCoreTenantContext(db, { workspaceId, actorUserId, permission });
  } catch (error) {
    if (!(error instanceof NeoTenantIsolationError) || error.code !== "forbidden") throw error;
    return await resolveNeoCoreTenantContext(db, { workspaceId, actorUserId, permission, scope: { type: "application", ref: definitionId } });
  }
}

function resolvePublicPaymentGrant(
  db: AppDatabase, input: PublicPaymentIdentity, requiredCapability: "status.read_own" | "payment.initiate", lockForRead = true,
) {
  return resolveNeoPublicAccessToken(db, {
    token: input.token, workspaceId: input.workspaceId, scopeType: "submission", scopeRef: input.submissionId,
    requiredCapability, lockForRead, allowExhausted: true,
  });
}

type PublicCheckoutOperation = { key: string; continuing: boolean };
type PublicPaymentIntent = Pick<IntentRow, "id" | "rule_key" | "instalment_key" | "status" | "expires_at" | "checkout_issued_at">
  & { operation_key: string };

function checkoutUsesExhausted(grant: NeoPublicAccessTokenRecord) {
  return grant.maxUses !== undefined && grant.usedCount >= grant.maxUses;
}

function publicCheckoutOperation(
  slot: PaymentSlot, intent: PublicPaymentIntent | undefined, now: string, grant: NeoPublicAccessTokenRecord,
): PublicCheckoutOperation | undefined {
  const exhausted = checkoutUsesExhausted(grant);
  if (intent && (["initializing", "pending", "review"].includes(intent.status) || (intent.status === "reserved" && intent.expires_at > now))) {
    const [key, grantId] = intent.operation_key.split(":");
    if (!key.startsWith("public-checkout-") || (grantId ? grantId !== grant.id : exhausted)
      || (intent.checkout_issued_at && (intent.status !== "pending" || intent.expires_at <= now))) {
      return undefined;
    }
    return { key, continuing: true };
  }
  if (exhausted) return undefined;
  // Two views of the same instalment produce the same next operation, including before the first reservation.
  const key = createHash("sha256").update(JSON.stringify([slot.ruleKey, slot.instalmentKey, intent?.id])).digest("base64url");
  return { key: `public-checkout-${key}`, continuing: false };
}

export async function readPublicNeoProgrammePayments(db: AppDatabase, input: PublicPaymentIdentity, sandboxAvailable: boolean) {
  return await db.transaction(async (tx) => {
    const grant = await resolvePublicPaymentGrant(tx, input, "status.read_own");
    const scope = [grant.workspaceId, input.instanceId, grant.scopeRef];
    const instance = await tx.queryOne<PaymentWindow>(
      `SELECT instance.version_id, instance.status, instance.closes_at, instance.closed_at FROM neo_programme_instances instance
       JOIN neo_workspaces workspace ON workspace.id = instance.workspace_id AND workspace.status = 'active'
       WHERE instance.workspace_id = $1 AND instance.id = $2 FOR SHARE OF instance`, scope.slice(0, 2),
    );
    const submission = await tx.queryOne<{ first_submitted_at: string | null; status: string; payment_status: string }>(
      `SELECT first_submitted_at, status, payment_status FROM neo_programme_submissions
       WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 AND kind = 'application' FOR SHARE`, scope,
    );
    if (!instance || !submission) throw new NeoProgrammePaymentError("not_found", "The application is unavailable.");
    const { compiled: { definition } } = await loadNeoApplicationDefinitionVersion(tx, {
      workspaceId: grant.workspaceId, versionId: instance.version_id,
    });
    const slots = programmePaymentSlots(definition, submission.first_submitted_at ?? undefined);
    if (!slots.length) return undefined;
    const totals = await tx.queryOne<{ paid: number; refunded: number }>(
      `SELECT totals.paid::bigint, totals.refunded::bigint FROM (
       SELECT ${PROGRAMME_PAYMENT_EVENT_TOTALS_SQL} FROM neo_programme_payment_events event
       WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3 AND currency = $4
       ) totals`,
      [...scope, definition.payments.currency],
    );
    const hasPlace = PROGRAMME_PAYABLE_STATES.includes(submission.status);
    const needsReview = Boolean(await hasUnlinkedPaymentEvidence(tx, scope));
    const balances = await readPaymentSlotBalances(tx, scope);
    const now = new Date().toISOString();
    const canPay = sandboxAvailable && isCurrency(definition.payments.currency) && grant.capabilities.includes("payment.initiate") && instance.status !== "archived"
      && !registrationPaymentClosed(instance, definition.payments, now)
      && hasPlace && !needsReview && submission.payment_status !== "verified";
    const intents = canPay ? await tx.query<PublicPaymentIntent>(
      `SELECT DISTINCT ON (rule_key, instalment_key) id, rule_key, instalment_key, status, expires_at, checkout_issued_at, operation_key
       FROM neo_programme_payment_intents WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3
       ORDER BY rule_key, instalment_key, (status IN ('reserved', 'initializing', 'pending', 'review')) DESC, created_at DESC, id DESC`, scope,
    ) : [];
    const paid = totals?.paid ?? 0;
    const refunded = totals?.refunded ?? 0;
    return {
      currency: definition.payments.currency, paid, refunded, needsReview, hasPlace,
      submissionStatus: submission.status, paymentStatus: submission.payment_status,
      outstanding: Math.max(0, slots.reduce((total, slot) => total + slot.amountMinorUnits, 0) - paid + refunded),
      slots: slots.map((slot) => {
        const verified = netPaymentForSlot(balances, slot);
        const outstanding = Math.max(0, slot.amountMinorUnits - verified);
        const intent = intents.find((item) => item.rule_key === slot.ruleKey && item.instalment_key === slot.instalmentKey);
        const checkout = canPay && outstanding > 0 ? publicCheckoutOperation(slot, intent, now, grant) : undefined;
        return { ...slot, verified, outstanding, checkout, checkoutInReview: Boolean(intent && !checkout && outstanding > 0) };
      }),
    };
  });
}

export async function getNeoProgrammePaymentPlan(db: AppDatabase, input: PaymentIdentity) {
  const scope = [input.workspaceId, input.instanceId, input.submissionId];
  return await db.transaction(async (tx) => {
    const instance = await tx.queryOne<{ definition_id: string; version_id: string; status: string }>(
      "SELECT definition_id, version_id, status FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR SHARE",
      scope.slice(0, 2),
    );
    if (!instance) throw new NeoProgrammePaymentError("not_found", "The programme is unavailable.");
    const submission = await tx.queryOne<{ first_submitted_at: string | null; submitted_at: string | null; status: string }>(
      `SELECT first_submitted_at, submitted_at, status FROM neo_programme_submissions
       WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 AND kind = 'application' FOR SHARE`, scope,
    );
    if (!submission) throw new NeoProgrammePaymentError("not_found", "The application is unavailable.");
    await lockProgrammePaymentAccess(tx, input);
    await authorizeProgrammePayment(tx, input, instance.definition_id, "payment.read");
    const { compiled: { definition } } = await loadNeoApplicationDefinitionVersion(tx, {
      workspaceId: input.workspaceId, versionId: instance.version_id,
    });
    const balances = await readPaymentSlotBalances(tx, scope);
    const hasUnlinkedEvidence = Boolean(await hasUnlinkedPaymentEvidence(tx, scope));
    const paymentEligible = instance.status !== "archived" && PROGRAMME_PAYABLE_STATES.includes(submission.status) && !hasUnlinkedEvidence;
    const slots = programmePaymentSlots(definition, submission.first_submitted_at ?? undefined).map((slot) => {
      const verifiedMinorUnits = netPaymentForSlot(balances, slot);
      const outstandingMinorUnits = Math.max(0, slot.amountMinorUnits - verifiedMinorUnits);
      const reminders = slot.dueAt && paymentEligible && outstandingMinorUnits > 0
        ? definition.scheduledActions.filter(({ trigger }) =>
          trigger.type === "before_due_date" && trigger.paymentRuleKey === slot.ruleKey
        ).map(({ key, trigger }) => ({
          key, dueAt: new Date(Date.parse(slot.dueAt!) - (trigger.offsetDays ?? 0) * DAY_MS).toISOString(),
        }))
        : [];
      return { ...slot, verifiedMinorUnits, outstandingMinorUnits, reminders };
    });
    return {
      currency: definition.payments.currency, hasUnlinkedEvidence,
      requiresDueDateReview: Boolean(submission.submitted_at && !submission.first_submitted_at), slots,
    };
  });
}

export function programmeCheckoutNeedsReviewSql(asOfParameter: `$${number}`) {
  return `i.status IN ('initializing', 'review') OR (i.status = 'pending' AND i.expires_at <= ${asOfParameter})
    OR (i.status = 'cancelled' AND i.checkout_issued_at IS NOT NULL AND i.provider_state IS DISTINCT FROM 'fully_refunded')`;
}

export async function exportNeoProgrammePaymentSummary(
  db: AppDatabase, input: { actorUserId: string; workspaceId: string; instanceId: string; after?: string; limit?: number },
) {
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new NeoProgrammePaymentError("invalid_input", "Supply a bounded export page.");
  return await db.transaction(async (tx) => {
    const scope = [input.workspaceId, input.instanceId];
    const instance = await tx.queryOne<{ definition_id: string; version_id: string; effective_max_applications: number }>(
      "SELECT definition_id, version_id, effective_max_applications FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2", scope,
    );
    if (!instance) throw new NeoProgrammePaymentError("not_found", "The programme is unavailable.");
    const actor = { actorUserId: input.actorUserId, workspaceId: input.workspaceId };
    await lockProgrammePaymentAccess(tx, actor);
    await authorizeProgrammePayment(tx, actor, instance.definition_id, "payment.read");
    const { compiled } = await loadNeoApplicationDefinitionVersion(tx, { workspaceId: input.workspaceId, versionId: instance.version_id });
    const slots = programmePaymentSlots(compiled.definition);
    const due = slots.reduce((total, slot) => total + slot.amountMinorUnits, 0);
    const facts = await tx.query<{
      id: string; status: string; paid: number; refunded: number; cases: number; has_unlinked: boolean; checkout_review: string[] | null;
    }>(
      `WITH submissions AS (
         SELECT id, status FROM neo_programme_submissions
         WHERE workspace_id = $1 AND instance_id = $2 AND kind = 'application' AND id > $3 ORDER BY id LIMIT $4
       ), scoped_intents AS (
         SELECT intent.id, intent.submission_id, intent.status, intent.expires_at, intent.checkout_issued_at, intent.provider_state
         FROM neo_programme_payment_intents intent JOIN submissions s ON s.id = intent.submission_id
         WHERE intent.workspace_id = $1 AND intent.instance_id = $2
       ), totals AS (
         SELECT event.submission_id, ${PROGRAMME_PAYMENT_EVENT_TOTALS_SQL},
           BOOL_OR(${PROGRAMME_UNLINKED_PAYMENT_EVENT_SQL}) AS has_unlinked
         FROM neo_programme_payment_events event JOIN submissions s ON s.id = event.submission_id
         WHERE event.workspace_id = $1 AND event.instance_id = $2 GROUP BY event.submission_id
       ), checkout_review AS (
         SELECT i.submission_id, ARRAY_AGG(i.id ORDER BY i.expires_at, i.id) AS ids FROM scoped_intents i
         WHERE ${programmeCheckoutNeedsReviewSql("$5")}
         GROUP BY i.submission_id
       ), open_cases AS (
         ${PROGRAMME_OPEN_PAYMENT_CASES_SQL}
       ), case_counts AS (
         SELECT submission_id, COUNT(*) AS count FROM open_cases GROUP BY submission_id
       )
       SELECT s.id, s.status, COALESCE(t.paid, 0)::bigint AS paid, COALESCE(t.refunded, 0)::bigint AS refunded,
         COALESCE(t.has_unlinked, FALSE) AS has_unlinked, COALESCE(c.count, 0) AS cases, review.ids AS checkout_review
       FROM submissions s LEFT JOIN totals t ON t.submission_id = s.id
       LEFT JOIN case_counts c ON c.submission_id = s.id
       LEFT JOIN checkout_review review ON review.submission_id = s.id ORDER BY s.id`,
      [...scope, input.after ?? "", limit + 1, new Date().toISOString()],
    );
    const rows = facts.slice(0, limit).map((entry) => ({
      submissionId: entry.id, submissionStatus: entry.status, verifiedMinorUnits: entry.paid,
      refundedMinorUnits: entry.refunded,
      outstandingMinorUnits: PROGRAMME_PAYABLE_STATES.includes(entry.status) ? Math.max(0, due - entry.paid + entry.refunded) : 0,
      pendingReconciliation: entry.cases + (entry.checkout_review?.length ?? 0) + Number(entry.has_unlinked)
        + Number(["withdrawn", "rejected"].includes(entry.status) && entry.paid > entry.refunded),
      ...(entry.checkout_review?.length ? { checkoutReviewIntentIds: entry.checkout_review } : {}),
    }));
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId: input.workspaceId, actor: { type: "user", userId: input.actorUserId },
      action: "neo.programme_payment.exported", subjectType: "neo_programme_instance", subjectId: input.instanceId,
      metadata: { count: rows.length },
    });
    const maximum = BigInt(instance.effective_max_applications) * BigInt(due);
    return {
      currency: compiled.definition.payments.currency, perApplicationMinorUnits: due,
      maximumMinorUnits: maximum <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(maximum) : maximum.toString(), rows,
      nextCursor: facts.length > limit ? rows.at(-1)?.submissionId : undefined,
    };
  });
}

export async function receiveNeoProgrammePaymentWebhook(db: AppDatabase, provider: PaymentProvider, payload: unknown, now = new Date()) {
  if (!sandboxVerification.has(provider)) {
    throw new NeoProgrammePaymentError("invalid_input", "Programme payment receipts require the verified sandbox adapter.");
  }
  let event: ReturnType<PaymentProvider["parseWebhook"]>;
  try {
    event = provider.parseWebhook(payload);
  } catch (error) {
    if (error instanceof Error && /signature/i.test(error.message)) {
      throw new NeoProgrammePaymentError("invalid_signature", error.message);
    }
    throw new NeoProgrammePaymentError("invalid_input", "The signed provider callback could not be parsed.");
  }
  if (event.kind === "adjustment" && event.adjustmentType === "refund" && event.status === "succeeded") {
    const fields = signedData(event.rawPayload);
    if (providerId(fields.refund_reference ?? fields.id) !== event.providerCaseReference) {
      throw new NeoProgrammePaymentError("invalid_input", "The refund callback lacks its provider case identifier.");
    }
    const transaction = signedData({ data: fields.transaction });
    return await receiveProgrammeRefund(db, provider.name, event, providerId(transaction.id), now.toISOString());
  }
  if (event.kind === "adjustment" || event.status !== "confirmed") {
    throw new NeoProgrammePaymentError("invalid_input", "This callback does not confirm a programme payment.");
  }
  if (!event.providerTransactionId || providerId(signedData(event.rawPayload).id) !== event.providerTransactionId
    || !event.currency || event.amount === undefined || !Number.isSafeInteger(event.amount)
    || event.amount <= 0) {
    throw new NeoProgrammePaymentError("invalid_input", "The signed callback lacks payment evidence.");
  }
  const { signedAt, issue: paymentTimeIssue } = signedPaymentTime(event.confirmedAt, now);
  const currency = event.currency;
  const amount = event.amount;
  const transactionId = event.providerTransactionId;
  const receivedAt = now.toISOString();
  const confirmedAt = signedAt && !paymentTimeIssue && signedAt <= receivedAt ? signedAt : receivedAt;
  return await db.transaction(async (tx) => {
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`neo-programme-capture:${provider.name}:${transactionId}`]);
    const reference = await tx.queryOne<StoredIntent>(
      "SELECT * FROM neo_programme_payment_intents WHERE provider_reference = $1 AND provider = $2",
      [event.providerReference, provider.name],
    );
    if (!reference || event.orderId !== reference.id || event.orderNumber !== reference.provider_reference) {
      throw new NeoProgrammePaymentError("not_found", "The signed callback does not match a programme payment.");
    }
    const scope = [reference.workspace_id, reference.instance_id, reference.submission_id];
    const programme = await tx.queryOne<PaymentWindow>(
      "SELECT version_id, status, closes_at, closed_at FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", scope.slice(0, 2),
    );
    const application = await tx.queryOne<{ status: string }>(
      "SELECT status FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 AND kind = 'application' FOR UPDATE", scope,
    );
    const workspace = await tx.queryOne<{ status: string }>("SELECT status FROM neo_workspaces WHERE id = $1 FOR SHARE", [reference.workspace_id]);
    const intent = await tx.queryOne<StoredIntent>(
      "SELECT * FROM neo_programme_payment_intents WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [reference.id, reference.workspace_id],
    );
    if (!programme || !application || !workspace || !intent) throw new NeoProgrammePaymentError("not_found", "The programme payment is unavailable.");
    const duplicate = await tx.queryOne<{
      intent_id: string; provider_transaction_id: string; amount_minor_units: number; currency: string;
      confirmed_at: string; signed_confirmed_at: string | null; payment_time_issue: string | null;
      disposition: ProgrammePaymentDisposition;
    }>(
      `SELECT intent_id, provider_transaction_id, amount_minor_units, currency, confirmed_at, signed_confirmed_at, payment_time_issue, disposition
       FROM neo_programme_payment_receipts
       WHERE provider = $1 AND (provider_transaction_id = $2 OR provider_event_id = $3)
       ORDER BY (provider_transaction_id = $2) DESC LIMIT 1`,
      [provider.name, transactionId, event.eventId],
    );
    if (duplicate) {
      const previousSignedAt = duplicate.signed_confirmed_at ?? (duplicate.payment_time_issue ? null : duplicate.confirmed_at);
      if (duplicate.intent_id !== intent.id || duplicate.provider_transaction_id !== transactionId
        || duplicate.amount_minor_units !== amount || duplicate.currency !== currency
        || (previousSignedAt && signedAt && previousSignedAt !== signedAt)) {
        throw new NeoProgrammePaymentError("conflict", "This transaction was recorded with different payment evidence.");
      }
      return { intentId: intent.id, disposition: duplicate.disposition, duplicate: true } as const;
    }
    let disposition: ProgrammePaymentDisposition = "allocated";
    if (paymentTimeIssue) disposition = "refund_review";
    else if (amount !== intent.amount_minor_units || currency !== intent.currency) disposition = "reconcile_amount";
    else if (["expired", "cancelled", "confirmed", "refund_adjusted"].includes(intent.status)
      || confirmedAt < reference.created_at || confirmedAt >= intent.expires_at || programme.status === "archived"
      || workspace.status !== "active" || !PROGRAMME_PAYABLE_STATES.includes(application.status)) disposition = "refund_review";
    if (disposition === "allocated") {
      const { compiled } = await loadNeoApplicationDefinitionVersion(tx, { workspaceId: intent.workspace_id, versionId: programme.version_id });
      if (registrationPaymentClosed(programme, compiled.definition.payments, confirmedAt)) disposition = "refund_review";
    }
    if (disposition === "allocated" && await hasUnlinkedPaymentEvidence(tx, scope)) disposition = "refund_review";
    const earlyRefunds = await listEarlyProgrammeRefunds(tx, intent, transactionId, amount, currency);
    const allocationId = disposition === "allocated" ? randomUUID() : null;
    if (allocationId) {
      const providerKey = createHash("sha256").update(JSON.stringify([provider.name, transactionId])).digest("hex");
      await tx.execute(
        `INSERT INTO neo_programme_payment_events
         (id, workspace_id, instance_id, submission_id, provider_event_key, status, amount_minor_units, currency, occurred_at, recorded_at)
         VALUES ($1, $2, $3, $4, $5, 'verified', $6, $7, $8, $9)`,
        [allocationId, ...scope, `neo-receipt:${providerKey}`, amount, currency, confirmedAt, receivedAt],
      );
    }
    await tx.execute(
      `INSERT INTO neo_programme_payment_receipts
       (intent_id, workspace_id, instance_id, submission_id, provider, provider_event_id, provider_transaction_id, amount_minor_units,
        currency, disposition, allocated_event_id, confirmed_at, recorded_at, signed_confirmed_at, payment_time_issue)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [intent.id, ...scope, provider.name, event.eventId, transactionId, amount, currency, disposition, allocationId, confirmedAt, receivedAt,
        signedAt !== confirmedAt ? signedAt : null, paymentTimeIssue],
    );
    for (const refund of earlyRefunds) await settleProgrammeRefund(tx, intent, refund, receivedAt, Boolean(allocationId));
    if (allocationId) {
      await tx.execute("UPDATE neo_programme_payment_intents SET status = $3 WHERE id = $1 AND workspace_id = $2",
        [intent.id, intent.workspace_id, earlyRefunds.length ? "refund_adjusted" : "confirmed"]);
      await reconcileNeoProgrammePaymentEvidence(tx, {
        workspaceId: intent.workspace_id, instanceId: intent.instance_id, submissionId: intent.submission_id, evidenceEventId: allocationId, now: receivedAt,
      });
    } else {
      await releaseFullyRefundedCheckout(tx, intent);
    }
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId: intent.workspace_id, actor: { type: "system" }, action: "neo.programme_payment.receipt_recorded",
      subjectType: "neo_programme_payment_intent", subjectId: intent.id,
      metadata: { submissionId: intent.submission_id, amountMinorUnits: amount, currency, disposition,
        ...(paymentTimeIssue ? { paymentTimeIssue } : {}) }, now: receivedAt,
    });
    return { intentId: intent.id, disposition, duplicate: false,
      ...(paymentTimeIssue ? { paymentTimeReview: { reason: paymentTimeIssue, reference: intent.provider_reference } } : {}) } as const;
  });
}

function signedPaymentTime(value: unknown, receivedAt: Date) {
  if (value == null || value === "") return { signedAt: null, issue: "missing" } as const;
  const parsed = parseProgrammeIsoInstant(value, true);
  if (parsed.error) return { signedAt: null, issue: "invalid" } as const;
  const signedAt = new Date(parsed.timestamp).toISOString();
  return { signedAt, issue: parsed.timestamp - receivedAt.getTime() > PAYSTACK_CLOCK_SKEW_MS ? "future" : null } as const;
}

function signedData(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || !("data" in payload) || !payload.data || typeof payload.data !== "object") return {};
  return payload.data as Record<string, unknown>;
}

function providerId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[A-Za-z0-9._=-]{1,120}$/.test(value)) return value;
  return undefined;
}

type RefundAllocation = { provider_case_reference: string; amount_minor_units: number; currency: string };

async function listEarlyProgrammeRefunds(db: AppDatabase, intent: StoredIntent, transactionId: string, amount: number, currency: string) {
  const observed = await db.query<RefundAllocation>(
    `SELECT provider_case_reference, amount_minor_units, currency FROM neo_programme_payment_refunds
     WHERE intent_id = $1 AND provider = $2 AND provider_transaction_id = $3 AND currency = $4 AND awaiting_capture
       AND amount_minor_units <= $5 ORDER BY recorded_sequence`,
    [intent.id, intent.provider, transactionId, currency, amount],
  );
  let remaining = amount;
  return observed.filter((refund) => {
    if (refund.amount_minor_units > remaining) return false;
    remaining -= refund.amount_minor_units;
    return true;
  });
}

async function settleProgrammeRefund(db: AppDatabase, intent: StoredIntent, refund: RefundAllocation, now: string, creditWasAllocated: boolean) {
  const scope = [intent.workspace_id, intent.instance_id, intent.submission_id];
  const allocation = creditWasAllocated ? randomUUID() : null;
  if (allocation) {
    const key = createHash("sha256").update(JSON.stringify([intent.provider, refund.provider_case_reference])).digest("hex");
    await db.execute(
      `INSERT INTO neo_programme_payment_events
       (id, workspace_id, instance_id, submission_id, provider_event_key, status, amount_minor_units, currency, occurred_at, recorded_at)
       VALUES ($1, $2, $3, $4, $5, 'refunded', $6, $7, $8, $8)`,
      [allocation, ...scope, `neo-refund:${key}`, refund.amount_minor_units, refund.currency, now],
    );
  }
  await db.execute(
    `INSERT INTO neo_programme_payment_refund_allocations
     (workspace_id, instance_id, submission_id, provider, provider_case_reference, allocation_event_id) VALUES ($1, $2, $3, $4, $5, $6)`,
    [...scope, intent.provider, refund.provider_case_reference, allocation],
  );
  return allocation;
}

async function releaseFullyRefundedCheckout(db: AppDatabase, intent: StoredIntent) {
  await db.execute(
    `UPDATE neo_programme_payment_intents target SET
       status = CASE WHEN status = 'cancelled' THEN status ELSE 'refund_adjusted' END,
       provider_state = 'fully_refunded', checkout_url = NULL
     WHERE target.id = $1 AND target.workspace_id = $2 AND target.status IN ('reserved', 'initializing', 'pending', 'review', 'cancelled')
       AND EXISTS (SELECT 1 FROM neo_programme_payment_receipts receipt WHERE receipt.intent_id = target.id)
       AND NOT EXISTS (
         SELECT 1 FROM neo_programme_payment_receipts receipt WHERE receipt.intent_id = target.id
           AND receipt.amount_minor_units > (SELECT COALESCE(SUM(refund.amount_minor_units), 0)
             FROM neo_programme_payment_refund_evidence refund WHERE refund.intent_id = target.id
               AND refund.provider_transaction_id = receipt.provider_transaction_id AND refund.resolved)
       )`, [intent.id, intent.workspace_id],
  );
}

async function receiveProgrammeRefund(
  db: AppDatabase, provider: PaymentProvider["name"], refund: PaymentAdjustmentWebhookEvent, providerTransactionId: string | undefined, now: string,
) {
  return await db.transaction(async (tx) => {
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`neo-programme-refund:${provider}:${refund.providerCaseReference}`]);
    const reference = await tx.queryOne<StoredIntent>(
      "SELECT * FROM neo_programme_payment_intents WHERE provider_reference = $1 AND provider = $2", [refund.providerReference, provider],
    );
    if (!reference) throw new NeoProgrammePaymentError("not_found", "The refund does not match a programme payment.");
    const scope = [reference.workspace_id, reference.instance_id, reference.submission_id];
    await tx.queryOne("SELECT id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", scope.slice(0, 2));
    await tx.queryOne("SELECT id FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 FOR UPDATE", scope);
    await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [reference.workspace_id]);
    const previous = await tx.queryOne<{
      intent_id: string; provider_transaction_id: string | null; amount_minor_units: number; currency: string;
      allocation_event_id: string | null; resolved: boolean;
    }>(
      `SELECT intent_id, provider_transaction_id, amount_minor_units, currency, allocation_event_id, resolved FROM neo_programme_payment_refund_evidence
       WHERE provider = $1 AND provider_case_reference = $2`, [provider, refund.providerCaseReference],
    );
    if (previous) {
      if (previous.intent_id !== reference.id || previous.amount_minor_units !== refund.amount || previous.currency !== refund.currency
        || previous.provider_transaction_id !== (providerTransactionId ?? null)) {
        throw new NeoProgrammePaymentError("conflict", "This refund was recorded with different evidence.");
      }
      const disposition = previous.allocation_event_id ? "refunded" : previous.resolved ? "refund_reconciled" : "refund_review";
      return { intentId: reference.id, disposition, duplicate: true } as const;
    }
    const capture = await tx.queryOne<{ amount_minor_units: number; currency: string; disposition: string; refunded: number }>(
      `SELECT receipt.amount_minor_units, receipt.currency, receipt.disposition,
         (SELECT COALESCE(SUM(prior.amount_minor_units), 0)::bigint FROM neo_programme_payment_refund_evidence prior
          WHERE prior.intent_id = receipt.intent_id AND prior.provider = receipt.provider
            AND prior.provider_transaction_id = receipt.provider_transaction_id AND prior.resolved) AS refunded
       FROM neo_programme_payment_receipts receipt WHERE receipt.intent_id = $1 AND receipt.provider = $2
         AND receipt.provider_transaction_id = $3`, [reference.id, provider, providerTransactionId ?? null],
    );
    const matched = Boolean(capture && refund.currency === capture.currency && Number.isSafeInteger(refund.amount)
      && refund.amount > 0 && refund.amount <= capture.amount_minor_units - capture.refunded);
    const allocation = matched && capture?.disposition === "allocated";
    await tx.execute(
      `INSERT INTO neo_programme_payment_refunds
       (intent_id, workspace_id, instance_id, submission_id, provider, provider_case_reference, provider_transaction_id,
        matched_transaction, awaiting_capture, amount_minor_units, currency, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [reference.id, ...scope, provider, refund.providerCaseReference, providerTransactionId ?? null,
        matched, !capture && providerTransactionId !== undefined, refund.amount, refund.currency, now],
    );
    if (allocation) {
      const allocationId = await settleProgrammeRefund(tx, reference, {
        provider_case_reference: refund.providerCaseReference, amount_minor_units: refund.amount, currency: refund.currency,
      }, now, true);
      await tx.execute("UPDATE neo_programme_payment_intents SET status = 'refund_adjusted', checkout_url = NULL WHERE id = $1 AND workspace_id = $2",
        [reference.id, reference.workspace_id]);
      await reconcileNeoProgrammePaymentEvidence(tx, {
        workspaceId: reference.workspace_id, instanceId: reference.instance_id, submissionId: reference.submission_id, evidenceEventId: allocationId!, now,
      });
      const evidenceKey = createHash("sha256").update(JSON.stringify(reference.id)).digest("hex");
      const booking = await tx.queryOne<{ schedule_id: string; subject_id: string }>(
        `INSERT INTO neo_booking_notices
           (workspace_id, schedule_id, id, subject_id, customer_key, kind, starts_at, revision, delivered_at)
         SELECT workspace_id, schedule_id, $3, id, customer_key, 'payment_refunded', starts_at, revision, $4
         FROM neo_bookings WHERE workspace_id = $1 AND payment_evidence_key = $2 AND status = 'confirmed'
         RETURNING schedule_id, subject_id`,
        [reference.workspace_id, evidenceKey, `neo-booking-refund:${allocationId}`, now],
      );
      if (booking) {
        await recordNeoWorkspaceAuditEvent(tx, {
          workspaceId: reference.workspace_id, actor: { type: "system" }, action: "neo.booking.payment_refunded",
          subjectType: "neo_booking", subjectId: booking.subject_id,
          metadata: { scheduleId: booking.schedule_id, amountMinorUnits: refund.amount, currency: refund.currency }, now,
        });
      }
    }
    if (matched && !allocation) await releaseFullyRefundedCheckout(tx, reference);
    const disposition = allocation ? "refunded" : matched ? "refund_reconciled" : "refund_review";
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId: reference.workspace_id, actor: { type: "system" }, action: "neo.programme_payment.refund_recorded",
      subjectType: "neo_programme_payment_intent", subjectId: reference.id,
      metadata: { submissionId: reference.submission_id, amountMinorUnits: refund.amount, currency: refund.currency, disposition }, now,
    });
    return { intentId: reference.id, disposition, duplicate: false } as const;
  });
}

function projectIntent(row: IntentRow, showCheckoutAt?: string) {
  return {
    id: row.id, ruleKey: row.rule_key, instalmentKey: row.instalment_key, provider: row.provider,
    providerReference: row.provider_reference, amountMinorUnits: row.amount_minor_units, currency: row.currency,
    status: row.status, expiresAt: row.expires_at,
    ...(showCheckoutAt && row.expires_at > showCheckoutAt && row.status === "pending" && row.checkout_url
      ? { checkoutUrl: row.checkout_url } : {}),
  };
}

type SandboxAdapter = { environment: string; provider: PaymentProvider };

export async function startNeoProgrammeSandboxCheckout(db: AppDatabase, input: Omit<PaymentReservation, "provider">, adapter: SandboxAdapter) {
  return await startSandboxCheckout(db, input, adapter);
}

export async function startPublicNeoProgrammeSandboxCheckout(
  db: AppDatabase, input: PublicPaymentIdentity & CheckoutSelection, adapter: SandboxAdapter,
) {
  if (!/^public-checkout-[A-Za-z0-9_-]{43}$/.test(input.operationKey)) {
    throw new NeoProgrammePaymentError("invalid_input", "Supply a valid public checkout operation key.");
  }
  return await startSandboxCheckout(db, input, adapter);
}

async function startSandboxCheckout(db: AppDatabase, input: CheckoutReservation, adapter: SandboxAdapter) {
  if (!["local", "test"].includes(adapter.environment) || !sandboxVerification.has(adapter.provider)) {
    throw new NeoProgrammePaymentError("unavailable", "Programme checkout requires the sandbox Paystack adapter.");
  }
  return await withProgrammePaymentCollectionLock(db, input, () => initializeSandboxCheckout(db, input, adapter.provider));
}

async function initializeSandboxCheckout(db: AppDatabase, input: CheckoutReservation, provider: PaymentProvider) {
  const { intent, closesAt } = await reserveProgrammePayment(db, { ...input, provider: provider.name });
  return await db.withAdvisoryLock(`neo-programme-checkout:${intent.id}`, async () => {
    const key = [input.workspaceId, intent.id];
    const load = () => db.queryOne<IntentRow>(
      "SELECT * FROM neo_programme_payment_intents WHERE workspace_id = $1 AND id = $2", key,
    );
    const row = await load();
    if (!row) throw new NeoProgrammePaymentError("not_found", "The payment is unavailable.");
    const now = new Date(input.now ?? Date.now()).toISOString();
    if (row.status === "confirmed" || (row.status === "pending" && row.expires_at > now)) return projectIntent(row, now);
    let recovering = false;
    if (["initializing", "review", "pending"].includes(row.status)) {
      const reconciled = await reconcileSandboxCheckoutLocked(db, input.workspaceId, row.id, provider, now);
      // Paystack requires a unique reference. Where no link has been issued, a
      // retry can initialize the same reference. A duplicate remains in review.
      recovering = reconciled.status === "review" && reconciled.providerState === "verification_unavailable" && !row.checkout_issued_at;
      if (!recovering) return reconciled;
    }
    if ((!recovering && row.status !== "reserved") || !isCurrency(row.currency)) {
      throw new NeoProgrammePaymentError("unavailable", "The payment reservation is no longer available.");
    }
    const expiresAt = checkoutExpiry(Date.parse(now), closesAt);
    const started = await db.execute(
      `UPDATE neo_programme_payment_intents SET status = 'initializing'
       WHERE workspace_id = $1 AND id = $2
         AND (status = 'reserved' OR ($3 AND status = 'review' AND checkout_issued_at IS NULL))`,
      [...key, recovering],
    );
    if (Number(started.changes) !== 1) throw new NeoProgrammePaymentError("unavailable", "The payment reservation changed.");
    try {
      const checkout = await provider.initiatePayment({
        orderId: row.id, orderNumber: row.provider_reference, idempotencyKey: row.provider_reference,
        amount: row.amount_minor_units, currency: row.currency, method: "payment_link",
      });
      const address = checkout.checkoutUrl ? new URL(checkout.checkoutUrl) : undefined;
      if (checkout.providerReference !== row.provider_reference || !address
        || address.protocol !== "https:" || address.hostname !== "checkout.paystack.com" || address.username || address.password || address.port) {
        throw new Error("The provider returned an unexpected checkout.");
      }
      await db.execute(
        `UPDATE neo_programme_payment_intents SET status = 'pending', checkout_url = $3, checkout_issued_at = $4,
           expires_at = CASE WHEN $5 THEN $6 ELSE expires_at END
         WHERE workspace_id = $1 AND id = $2 AND status = 'initializing'`,
        [...key, address.toString(), now, recovering, expiresAt],
      );
    } catch {
      await db.execute(
        "UPDATE neo_programme_payment_intents SET status = 'review' WHERE workspace_id = $1 AND id = $2 AND status = 'initializing'", key,
      );
      throw new NeoProgrammePaymentError("unavailable", "The provider response needs reconciliation before retrying checkout.");
    }
    const pending = await load();
    if (!pending || !["pending", "confirmed"].includes(pending.status)) {
      throw new NeoProgrammePaymentError("unavailable", "The application is no longer ready for checkout.");
    }
    return projectIntent(pending, now);
  });
}

export async function reconcileNeoProgrammeSandboxCheckout(db: AppDatabase, input: PaymentIdentity & { intentId: string; now?: string },
  adapter: { environment: string; provider: PaymentProvider }) {
  if (!["local", "test"].includes(adapter.environment) || !sandboxVerification.has(adapter.provider)) {
    throw new NeoProgrammePaymentError("unavailable", "Programme checkout requires the sandbox Paystack adapter.");
  }
  const access = await db.queryOne<{ definition_id: string }>(
    `SELECT instance.definition_id FROM neo_programme_payment_intents intent
     JOIN neo_programme_instances instance ON intent.workspace_id = instance.workspace_id AND intent.instance_id = instance.id
     WHERE intent.workspace_id = $1 AND intent.instance_id = $2 AND intent.submission_id = $3 AND intent.id = $4`,
    [input.workspaceId, input.instanceId, input.submissionId, input.intentId],
  );
  if (!access) throw new NeoProgrammePaymentError("not_found", "The programme payment is unavailable.");
  await authorizeProgrammePayment(db, { actorUserId: input.actorUserId, workspaceId: input.workspaceId }, access.definition_id, "payment.manage");
  const now = new Date(input.now ?? Date.now());
  if (!Number.isFinite(now.getTime())) throw new NeoProgrammePaymentError("invalid_input", "Supply a valid payment time.");
  return await db.withAdvisoryLock(`neo-programme-checkout:${input.intentId}`, async () =>
    await reconcileSandboxCheckoutLocked(db, input.workspaceId, input.intentId, adapter.provider, now.toISOString()));
}

async function reconcileSandboxCheckoutLocked(
  db: AppDatabase, workspaceId: string, id: string, provider: PaymentProvider, now: string,
): Promise<ReturnType<typeof projectIntent> & { providerState?: string }> {
  const row = await db.queryOne<IntentRow>(
    "SELECT * FROM neo_programme_payment_intents WHERE workspace_id = $1 AND id = $2", [workspaceId, id],
  );
  if (!row) throw new NeoProgrammePaymentError("not_found", "The programme payment is unavailable.");
  if (["reserved", "confirmed", "expired", "refund_adjusted"].includes(row.status) || row.provider_state === "fully_refunded") return projectIntent(row);
  const verify = sandboxVerification.get(provider);
  if (!verify) throw new NeoProgrammePaymentError("unavailable", "The sandbox verification adapter is unavailable.");
  let providerState = "verification_unavailable";
  try {
    providerState = await verify(row.provider_reference);
  } catch {
    // An unknown provider outcome cannot release an already issued checkout.
  }
  const updated = await db.queryOne<IntentRow>(
    `UPDATE neo_programme_payment_intents SET provider_state = $3,
       status = CASE WHEN status = 'cancelled' THEN status
         WHEN status = 'pending' AND expires_at > $4 AND $5 THEN status
         WHEN $3 = 'failed' AND checkout_issued_at IS NULL THEN 'expired' ELSE 'review' END,
       checkout_url = CASE WHEN status = 'pending' AND expires_at > $4 AND $5 THEN checkout_url ELSE NULL END
     WHERE workspace_id = $1 AND id = $2 AND status IN ('initializing', 'review', 'pending', 'cancelled')
       AND provider_state IS DISTINCT FROM 'fully_refunded' RETURNING *`,
    [workspaceId, id, providerState, now, !["failed", "success", "reversed"].includes(providerState)],
  );
  if (updated) return { ...projectIntent(updated, now), providerState };
  const latest = await db.queryOne<IntentRow>("SELECT * FROM neo_programme_payment_intents WHERE workspace_id = $1 AND id = $2", [workspaceId, id]);
  if (!latest) throw new NeoProgrammePaymentError("not_found", "The programme payment is unavailable.");
  return projectIntent(latest, now);
}
