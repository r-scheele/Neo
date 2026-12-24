import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { loadNeoApplicationDefinitionVersion } from "./application-lifecycle";
import { isNeoDocumentKind, NEO_DOCUMENT_TEMPLATE_VERSION, NeoDocumentError, renderNeoDocument, type NeoDocumentKind, type NeoDocumentLine } from "./document-templates";
import type { NeoWorkspacePermission } from "./membership";
import { getNeoProgrammePaymentPlan } from "./programme-payment-intents";
import { issueNeoPublicAccessToken, resolveNeoPublicAccessToken } from "./public-access";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";
import { meterNeoSandboxOperation, NeoBillingEntitlementError } from "./workspace-billing";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";

type Actor = { workspaceId: string; actorUserId: string };
type ProgrammeSource = { instanceId: string; submissionId: string };
type DocumentSource =
  | { kind: "invoice"; invoiceId: string }
  | (ProgrammeSource & { kind: "receipt"; allocatedEventId: string })
  | (ProgrammeSource & { kind: Exclude<NeoDocumentKind, "invoice" | "receipt"> });

type DocumentRow = {
  id: string; kind: NeoDocumentKind; serial: string;
  instance_id: string | null; submission_id: string | null;
};
type Version = {
  id: string; revision: number; template_version: number; sha256: string; generated_at: Date | string;
};
type Submission = {
  definition_id: string; version_id: string; programme_name: string; status: string;
  decided_at: string | null; submitted_at: string | null; record_key: string; programme_status: string;
};

const VERSION_FIELDS = "id, revision, template_version, sha256, generated_at";
const DOCUMENT_GRANT_LIFETIME_MS = 15 * 60_000;
const APPROVED_KINDS = new Set<NeoDocumentKind>(["confirmation", "letter", "certificate", "student_id", "checklist"]);

function unavailable(): never {
  throw new NeoDocumentError("not_found", "The document or its source is unavailable.");
}

function identifier(value: string) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(value)) {
    throw new NeoDocumentError("invalid_input", "Invalid document scope or reference.");
  }
  return value;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function money(amount: number, currency: string) {
  if (!Number.isSafeInteger(amount) || amount < 0 || !/^[A-Z]{3}$/.test(currency)) {
    throw new NeoDocumentError("conflict", "The financial evidence could not be reconciled.");
  }
  return `${amount} ${currency} (minor units)`;
}

async function lockSubmission(db: AppDatabase, workspaceId: string, source: ProgrammeSource): Promise<Submission> {
  const instance = await db.queryOne<{ definition_id: string; version_id: string; name: string; status: string }>(
    "SELECT definition_id, version_id, name, status FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR SHARE",
    [workspaceId, source.instanceId],
  );
  if (!instance) unavailable();
  const submission = await db.queryOne<{ status: string; decided_at: string | null; submitted_at: string | null; record_key: string }>(
    `SELECT status, decided_at, submitted_at, record_key FROM neo_programme_submissions
     WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 AND kind = 'application' FOR SHARE`,
    [workspaceId, source.instanceId, source.submissionId],
  );
  if (!submission) unavailable();
  return {
    ...submission, definition_id: instance.definition_id, version_id: instance.version_id,
    programme_name: instance.name, programme_status: instance.status,
  };
}

async function lockActiveWorkspace(db: AppDatabase, workspaceId: string) {
  const workspace = await db.queryOne<{ name: string }>(
    "SELECT name FROM neo_workspaces WHERE id = $1 AND status = 'active' FOR SHARE",
    [workspaceId],
  );
  if (!workspace) unavailable();
  return workspace;
}

async function staffAccess(db: AppDatabase, actor: Actor, kind: NeoDocumentKind, permission: "document.read" | "document.review",
  submission?: Submission) {
  const { workspaceId, actorUserId } = actor;
  if (kind === "invoice") {
    // Use the billing writer's lock order so receipt matching and rendering agree.
    await db.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`neo-billing-workspace:${workspaceId}`]);
    const workspace = await lockActiveWorkspace(db, workspaceId);
    const { authorization } = await resolveNeoCoreTenantContext(db, { workspaceId, actorUserId, permission: "workspace.read" });
    if (!authorization.owner) throw new NeoDocumentError("forbidden", "Only the workspace owner can access billing documents.");
    return workspace;
  }
  const member = await db.queryOne<{ role_id: string }>(
    "SELECT role_id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE",
    [workspaceId, actorUserId],
  );
  if (member) await db.queryOne("SELECT id FROM neo_workspace_roles WHERE workspace_id = $1 AND id = $2 FOR SHARE", [workspaceId, member.role_id]);
  const workspace = await lockActiveWorkspace(db, workspaceId);
  if (!submission) unavailable();
  const scope = { type: "application" as const, ref: submission.definition_id };
  const sourcePermission: NeoWorkspacePermission = kind === "receipt" || kind === "statement" ? "payment.read" : "submission.read";
  for (const requiredPermission of [permission, sourcePermission]) {
    await resolveNeoCoreTenantContext(db, { workspaceId, actorUserId, permission: requiredPermission, scope });
  }
  return workspace;
}

async function invoiceLines(db: AppDatabase, workspaceId: string, invoiceId: string, now: Date): Promise<NeoDocumentLine[]> {
  const invoice = await db.queryOne<{
    amount: number; currency: string; starts: Date | string | null; ends: Date | string | null; plan: string; paid: boolean;
    term: { count: number; unit: string } | null; review: boolean; received: boolean; rule: string | null; validUntil: Date | string | null; closed: boolean;
  }>(
    `SELECT i.amount_minor_units AS amount, i.currency,
       CASE WHEN b.accepted_invoice_id = i.id THEN b.starts_at ELSE i.period_starts_at END AS starts,
       CASE WHEN b.accepted_invoice_id = i.id THEN b.ends_at ELSE i.period_ends_at END AS ends,
       p.display_name AS plan, p.lifecycle_terms->'duration' AS term, i.start_rule AS rule, i.valid_until AS "validUntil",
       b.revoked_at IS NOT NULL AS closed, EXISTS (
         SELECT 1 FROM neo_billing_received_payment_reviews r WHERE r.workspace_id = i.workspace_id AND r.invoice_id = i.id AND r.open
       ) AS review, EXISTS (
         SELECT 1 FROM neo_billing_received_payment_reviews r WHERE r.workspace_id = i.workspace_id AND r.invoice_id = i.id
       ) AS received, (COALESCE(b.accepted_invoice_id = i.id, FALSE) OR EXISTS (
         SELECT 1 FROM neo_billing_invoice_receipts r WHERE r.workspace_id = i.workspace_id AND r.invoice_id = i.id
           AND r.disposition = 'matched' AND r.amount_minor_units = i.amount_minor_units AND r.currency = i.currency
       )) AS paid
     FROM neo_billing_invoices i JOIN neo_billing_plan_versions p ON p.id = i.plan_version_id
     LEFT JOIN neo_billing_service_periods b ON b.workspace_id = i.workspace_id AND b.id = i.service_period_id
     WHERE i.workspace_id = $1 AND i.id = $2`,
    [workspaceId, invoiceId],
  );
  if (!invoice) unavailable();
  const lines: NeoDocumentLine[] = [["Invoice reference", invoiceId], ["Plan", invoice.plan]];
  const expired = !invoice.paid && !invoice.received && invoice.validUntil != null && new Date(invoice.validUntil) <= now;
  if (invoice.closed) {
    lines.push(["Order status", "Closed. Do not pay this invoice."]);
  } else if (expired) {
    lines.push(["Order status", "Expired. Do not pay this invoice."]);
  } else if (invoice.starts && invoice.ends) {
    lines.push(["Period starts", new Date(invoice.starts).toISOString()], ["Period ends", new Date(invoice.ends).toISOString()]);
  } else if (!invoice.paid && invoice.term) {
    const { count, unit } = invoice.term;
    lines.push(["Service", `Starts when payment is confirmed, lasts ${count} ${unit}${count === 1 ? "" : "s"}`]);
  }
  if (!invoice.paid && !invoice.closed && !expired && invoice.rule === "renewal") {
    lines.push(["Renewal after expiry", "After expiry outside grace, or if the renewed period has already ended, a full period starts when payment is confirmed."]);
  }
  if (!invoice.paid && !invoice.closed && !invoice.received && !expired && invoice.validUntil) {
    lines.push(["Payment valid before", new Date(invoice.validUntil).toISOString()]);
  }
  if (invoice.paid && invoice.review) lines.push(["Payment review", "An extra payment is under review."]);
  const status = invoice.paid ? "Paid" : invoice.review ? "Payment received. This invoice is under review."
    : invoice.received ? "Payment received. Review closed for this invoice." : expired ? "Expired" : "Unpaid";
  return [...lines, ["Invoice amount", money(invoice.amount, invoice.currency)], ["Payment status at generation", status]];
}

async function receiptLines(db: AppDatabase, workspaceId: string, source: Extract<DocumentSource, { kind: "receipt" }>): Promise<NeoDocumentLine[]> {
  const receipt = await db.queryOne<{ amount: number; refunded: number; currency: string; confirmed_at: string }>(
    `SELECT r.amount_minor_units AS amount, r.currency, r.confirmed_at,
       COALESCE((SELECT SUM(f.amount_minor_units) FROM neo_programme_payment_refund_evidence f
         JOIN neo_programme_payment_events e ON e.id = f.allocation_event_id
           AND (e.workspace_id, e.instance_id, e.submission_id) = (f.workspace_id, f.instance_id, f.submission_id)
           AND e.status = 'refunded' AND e.currency = f.currency AND e.amount_minor_units = f.amount_minor_units
         WHERE (f.workspace_id, f.instance_id, f.submission_id, f.intent_id, f.provider, f.provider_transaction_id, f.currency)
           = (r.workspace_id, r.instance_id, r.submission_id, r.intent_id, r.provider, r.provider_transaction_id, r.currency)
       ), 0)::bigint AS refunded
     FROM neo_programme_payment_receipts r
     JOIN neo_programme_payment_events e ON e.id = r.allocated_event_id
       AND (e.workspace_id, e.instance_id, e.submission_id) = (r.workspace_id, r.instance_id, r.submission_id)
       AND e.status = 'verified' AND e.amount_minor_units = r.amount_minor_units AND e.currency = r.currency
     JOIN neo_programme_payment_intents i ON i.id = r.intent_id
       AND (i.workspace_id, i.instance_id, i.submission_id, i.provider, i.amount_minor_units, i.currency)
         = (r.workspace_id, r.instance_id, r.submission_id, r.provider, r.amount_minor_units, r.currency)
     WHERE r.workspace_id = $1 AND r.instance_id = $2 AND r.submission_id = $3 AND r.allocated_event_id = $4
       AND r.disposition = 'allocated'`,
    [workspaceId, source.instanceId, source.submissionId, source.allocatedEventId],
  );
  if (!receipt) unavailable();
  return [
    ["Allocation reference", source.allocatedEventId], ["Payment confirmed", receipt.confirmed_at],
    ["Received", money(receipt.amount, receipt.currency)], ["Refunded at generation", money(receipt.refunded, receipt.currency)],
    ["Net received", money(receipt.amount - receipt.refunded, receipt.currency)],
  ];
}

async function programmeBindings(db: AppDatabase, actor: Actor, source: Exclude<DocumentSource, { kind: "invoice" }>,
  submission: Submission): Promise<NeoDocumentLine[]> {
  const lines: NeoDocumentLine[] = [["Programme", submission.programme_name], ["Registration reference", source.submissionId]];
  if (source.kind === "receipt") return [...lines, ...await receiptLines(db, actor.workspaceId, source)];
  if (source.kind === "statement") {
    if (["draft", "withdrawn", "rejected"].includes(submission.status)) throw new NeoDocumentError("conflict", "An active submitted registration is required.");
    const plan = await getNeoProgrammePaymentPlan(db, {
      workspaceId: actor.workspaceId, actorUserId: actor.actorUserId, instanceId: source.instanceId, submissionId: source.submissionId,
    });
    if (plan.hasUnlinkedEvidence || !plan.slots.length) throw new NeoDocumentError("conflict", "The payment plan requires reconciliation.");
    const totals = plan.slots.reduce((totals, slot) => ({
      due: totals.due + slot.amountMinorUnits,
      net: totals.net + slot.verifiedMinorUnits,
      outstanding: totals.outstanding + slot.outstandingMinorUnits,
    }), { due: 0, net: 0, outstanding: 0 });
    return [
      ...lines, ["Scheduled", money(totals.due, plan.currency)], ["Verified, net of refunds", money(totals.net, plan.currency)],
      ["Outstanding by instalment", money(totals.outstanding, plan.currency)],
    ];
  }
  if (submission.status !== "approved" || !submission.decided_at) {
    throw new NeoDocumentError("conflict", "An approved registration is required.");
  }
  lines.push(["Decision", "Approved"], ["Approved at", submission.decided_at]);
  if (source.kind !== "student_id" && source.kind !== "checklist") return lines;
  const { compiled: { definition } } = await loadNeoApplicationDefinitionVersion(db, {
    workspaceId: actor.workspaceId, versionId: submission.version_id,
  });
  const record = definition.records.find(({ key }) => key === submission.record_key);
  if (!record) unavailable();
  if (source.kind === "student_id") {
    const identifiers = record.fields.filter(({ type }) => type === "identifier");
    if (identifiers.length !== 1) {
      throw new NeoDocumentError("conflict", "This registration has no unambiguous student ID definition.");
    }
    const idField = identifiers[0]!;
    // Earlier definitions used the record key followed by "_name".
    const nameKey = record.nameFieldKey ?? `${record.key}_name`;
    const nameField = record.fields.find(({ key, type, required }) => key === nameKey && type === "text" && required);
    if (!nameField) throw new NeoDocumentError("conflict", "This registration has no student name field.");
    const identity = await db.queryOne<{ student_id: unknown; student_name: unknown }>(
      `SELECT answers_json::jsonb -> $4::text AS student_id, answers_json::jsonb -> $5::text AS student_name
       FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3`,
      [actor.workspaceId, source.instanceId, source.submissionId, idField.key, nameField.key],
    );
    if (typeof identity?.student_id !== "string" || !identity.student_id.trim()
      || typeof identity.student_name !== "string" || !identity.student_name.trim()) {
      throw new NeoDocumentError("conflict", "The approved registration is missing the student identity.");
    }
    return [...lines, [nameField.label, identity.student_name], [idField.label, identity.student_id]];
  }

  const form = await db.queryOne<{ form_key: string }>(
    "SELECT form_key FROM neo_form_drafts WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3",
    [actor.workspaceId, source.instanceId, source.submissionId],
  );
  const configured = definition.forms.find(({ key, recordKey }) => key === form?.form_key && recordKey === record.key);
  // The programme submission transition consumes the form's ready_to_submit flag.
  if (!submission.submitted_at || !configured) throw new NeoDocumentError("conflict", "A validated registration form is required.");
  return [...lines, ["Form", configured.title], ["Submitted", submission.submitted_at],
    ["Form validation", "Complete"], ["Review", "Complete"]];
}

function metadata(document: DocumentRow, version: Version) {
  return {
    documentId: document.id, versionId: version.id, kind: document.kind, serial: document.serial,
    revision: version.revision, templateVersion: version.template_version, digestSha256: version.sha256,
    generatedAt: new Date(version.generated_at).toISOString(),
  };
}

export async function generateNeoDocument(db: AppDatabase, actor: Actor,
  input: { source: DocumentSource; operationKey: string; regenerateFrom?: number }) {
  const { source, operationKey, regenerateFrom } = input;
  if (!source || !isNeoDocumentKind(source.kind)) throw new NeoDocumentError("invalid_input", "Unknown document kind.");
  if (typeof operationKey !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(operationKey)
    || (regenerateFrom !== undefined && (!Number.isSafeInteger(regenerateFrom) || regenerateFrom < 1 || regenerateFrom >= 2_147_483_647))) {
    throw new NeoDocumentError("invalid_input", "Invalid document operation.");
  }
  const workspaceId = identifier(actor.workspaceId);
  const sourceId = identifier(source.kind === "invoice" ? source.invoiceId
    : source.kind === "receipt" ? source.allocatedEventId : source.submissionId);

  return await db.transaction(async (tx) => {
    const submission = source.kind === "invoice" ? undefined : await lockSubmission(tx, workspaceId, {
      instanceId: identifier(source.instanceId), submissionId: identifier(source.submissionId),
    });
    const workspace = await staffAccess(tx, actor, source.kind, "document.review", submission);
    await tx.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [JSON.stringify(["neo-generated-document", workspaceId, source.kind, sourceId])]);
    let document = await tx.queryOne<DocumentRow>(
      "SELECT id, kind, serial, instance_id, submission_id FROM neo_generated_documents WHERE workspace_id = $1 AND kind = $2 AND source_id = $3",
      [workspaceId, source.kind, sourceId],
    );
    if (source.kind !== "invoice" && document
      && (document.instance_id !== source.instanceId || document.submission_id !== source.submissionId)) unavailable();

    if (document) {
      const previous = await tx.queryOne<Version & { operation_key: string }>(
        `SELECT ${VERSION_FIELDS}, operation_key FROM neo_generated_document_versions
         WHERE workspace_id = $1 AND document_id = $2 AND operation_key = $3`,
        [workspaceId, document.id, operationKey],
      );
      if (previous) {
        if (previous.revision !== (regenerateFrom ?? 0) + 1) throw new NeoDocumentError("conflict", "Operation key is already in use.");
        return metadata(document, previous);
      }
      if (regenerateFrom === undefined) throw new NeoDocumentError("conflict", "A document already exists for this source.");
      const current = await tx.queryOne<{ revision: number }>(
        "SELECT max(revision) AS revision FROM neo_generated_document_versions WHERE workspace_id = $1 AND document_id = $2",
        [workspaceId, document.id],
      );
      if (current?.revision !== regenerateFrom) throw new NeoDocumentError("conflict", "The document already has a newer version.");
    } else if (regenerateFrom !== undefined) unavailable();

    const generatedAt = new Date().toISOString();
    const lines = source.kind === "invoice"
      ? await invoiceLines(tx, workspaceId, source.invoiceId, new Date(generatedAt))
      : await programmeBindings(tx, actor, source, submission!);
    if (!document) {
      const sequence = (await tx.queryOne<{ serial: string }>("SELECT nextval('neo_generated_document_serial')::text AS serial"))!.serial;
      const serial = `${source.kind.toUpperCase()}-${sequence.padStart(6, "0")}`;
      const id = randomUUID();
      const invoice = source.kind === "invoice";
      document = {
        id, kind: source.kind, serial,
        instance_id: invoice ? null : source.instanceId, submission_id: invoice ? null : source.submissionId,
      };
      await tx.execute(
        `INSERT INTO neo_generated_documents
         (id, workspace_id, kind, source_id, serial, instance_id, submission_id, allocated_event_id, invoice_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, workspaceId, source.kind, sourceId, serial, document.instance_id, document.submission_id,
          source.kind === "receipt" ? source.allocatedEventId : null, invoice ? source.invoiceId : null],
      );
    }

    const revision = (regenerateFrom ?? 0) + 1;
    const html = renderNeoDocument({ kind: source.kind, brand: workspace.name, serial: document.serial, generatedAt, lines });
    const versionId = randomUUID();
    const quota = await meterNeoSandboxOperation(tx, {
      workspaceId, source: "neo_generated_document", operationId: versionId, metric: "storage_bytes", delta: Buffer.byteLength(html),
    }, () => new Date(generatedAt));
    if (quota && !quota.allowed) throw new NeoBillingEntitlementError(quota.reason);
    const version = (await tx.queryOne<Version>(
      `INSERT INTO neo_generated_document_versions
       (id, workspace_id, document_id, revision, template_version, operation_key, html, sha256, generated_by_user_id, generated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${VERSION_FIELDS}`,
      [versionId, workspaceId, document.id, revision, NEO_DOCUMENT_TEMPLATE_VERSION, operationKey, html, digest(html), actor.actorUserId, generatedAt],
    ))!;
    await recordNeoWorkspaceAuditEvent(tx, {
      workspaceId, actor: { type: "user", userId: actor.actorUserId },
      action: revision === 1 ? "neo.document.generated" : "neo.document.regenerated",
      subjectType: "neo_generated_document", subjectId: document.id,
      metadata: { kind: source.kind, serial: document.serial, versionId: version.id, revision,
        templateVersion: version.template_version, sha256: version.sha256 },
    });
    return metadata(document, version);
  });
}

async function locateVersion(db: AppDatabase, workspaceId: string, versionId: string) {
  const row = await db.queryOne<DocumentRow>(
    `SELECT d.id, d.kind, d.serial, d.instance_id, d.submission_id
     FROM neo_generated_documents d JOIN neo_generated_document_versions v
       ON v.workspace_id = d.workspace_id AND v.document_id = d.id
     WHERE d.workspace_id = $1 AND v.id = $2`, [identifier(workspaceId), identifier(versionId)],
  );
  if (!row) unavailable();
  return row;
}

async function sourceForDocument(db: AppDatabase, workspaceId: string, doc: DocumentRow) {
  if (doc.instance_id && doc.submission_id) {
    return await lockSubmission(db, workspaceId, { instanceId: doc.instance_id, submissionId: doc.submission_id });
  }
}

function checkRecipientDocument(doc: DocumentRow, submission?: Submission) {
  if (!submission || doc.kind === "checklist" || submission.programme_status === "archived"
    || (APPROVED_KINDS.has(doc.kind) && submission.status !== "approved")
    || (doc.kind === "statement" && ["draft", "withdrawn", "rejected"].includes(submission.status))) unavailable();
}

export async function issueNeoDocumentDownloadGrant(db: AppDatabase, actor: Actor, input: {
  versionId: string; expiresAt: string;
}) {
  return await db.transaction(async (tx) => {
    const doc = await locateVersion(tx, actor.workspaceId, input.versionId);
    const submission = await sourceForDocument(tx, actor.workspaceId, doc);
    await staffAccess(tx, actor, doc.kind, "document.review", submission);
    checkRecipientDocument(doc, submission);
    const now = new Date();
    const requestedExpiry = typeof input.expiresAt === "string" ? Date.parse(input.expiresAt) : NaN;
    if (!Number.isFinite(requestedExpiry) || requestedExpiry <= now.getTime()) {
      throw new NeoDocumentError("invalid_input", "Document grant expiry must be in the future.");
    }
    const expiresAt = new Date(Math.min(requestedExpiry, now.getTime() + DOCUMENT_GRANT_LIFETIME_MS)).toISOString();
    const grant = await issueNeoPublicAccessToken(tx, {
      workspaceId: actor.workspaceId, actorUserId: actor.actorUserId, now: now.toISOString(), expiresAt, maxUses: 1,
      scopeType: "generated_document_version", scopeRef: input.versionId, capabilities: ["document.download_own"],
    });
    await tx.execute(
      "INSERT INTO neo_generated_document_grants (workspace_id, version_id, grant_id) VALUES ($1,$2,$3)",
      [actor.workspaceId, input.versionId, grant.record.id],
    );
    return grant;
  });
}

export async function downloadNeoDocument(db: AppDatabase, input: { workspaceId: string; versionId: string } & (
  { actorUserId: string; token?: never } | { token: string; actorUserId?: never }
)) {
  const { workspaceId, versionId } = input;
  return await db.transaction(async (tx) => {
    const doc = await locateVersion(tx, workspaceId, versionId);
    const submission = await sourceForDocument(tx, workspaceId, doc);
    if (input.token !== undefined) {
      await lockActiveWorkspace(tx, workspaceId);
      checkRecipientDocument(doc, submission);
      const grant = await resolveNeoPublicAccessToken(tx, {
        token: input.token, workspaceId, scopeType: "generated_document_version", scopeRef: versionId,
        requiredCapability: "document.download_own", consume: true,
      });
      if (!await tx.queryOne(
        "SELECT 1 FROM neo_generated_document_grants WHERE workspace_id = $1 AND version_id = $2 AND grant_id = $3",
        [workspaceId, versionId, grant.id],
      )) unavailable();
    } else {
      await staffAccess(tx, { workspaceId, actorUserId: input.actorUserId }, doc.kind, "document.read", submission);
    }
    const version = await tx.queryOne<Version & { html: string }>(
      `SELECT ${VERSION_FIELDS}, html FROM neo_generated_document_versions WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, versionId],
    );
    if (!version || digest(version.html) !== version.sha256) unavailable();
    return {
      ...metadata(doc, version),
      body: version.html,
      contentType: "text/html; charset=utf-8",
      headers: {
        "Content-Disposition": `attachment; filename="neo-document-${identifier(version.id)}.html"`,
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      },
    };
  });
}
