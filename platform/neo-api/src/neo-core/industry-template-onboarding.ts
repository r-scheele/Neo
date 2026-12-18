import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import {
  claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation,
  defineDomainConfirmationRegistration, DOMAIN_CONFIRMATION_REGISTRATION_VERSION,
} from "../shared/platform/domain-confirmation";
import { compileNeoApplicationDraft } from "./application-definition";
import { createNeoApplicationDraft, publishNeoApplicationDefinition } from "./application-lifecycle";
import { sealNeoDocumentPolicy } from "./document-collection";
import { INDUSTRY_TEMPLATE_CONTRACT_VERSION, industryTemplateCatalogue, resolveIndustryTemplate } from "./industry-template-catalogue";
import { createNeoWorkspaceRole, listNeoProgrammeRoles } from "./membership";
import { createProgrammeInstance } from "./programme-runtime";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";
import { insertNeoCoreAuditLog } from "./workspace-audit";

type Actor = { workspaceId: string; actorUserId: string; sessionId: string };
type Facts = { key: string; version: number; packageDigest: string; paymentAmounts: number[] };
type ResolvedTemplate = NonNullable<ReturnType<typeof resolveIndustryTemplate>>;

export class IndustryTemplateError extends Error {
  constructor(readonly code: "invalid_input" | "unavailable" | "stale_preview" | "conflict", message: string) {
    super(message);
    this.name = "IndustryTemplateError";
  }
}

const KEY = /^[a-z][a-z0-9_-]{0,63}$/;
const registration = defineDomainConfirmationRegistration<"neo-industry-template", "instantiate", Facts>({
  schemaVersion: DOMAIN_CONFIRMATION_REGISTRATION_VERSION,
  domain: "neo-industry-template",
  actionContractVersion: "neo-industry-template-onboarding-v1",
  codecs: {
    instantiate: {
      payloadSchemaVersion: "neo-industry-template-review-v2",
      validate({ key, version, packageDigest, paymentAmounts }) {
        if (!validKey(key) || !validVersion(version) || !/^[a-f0-9]{64}$/.test(packageDigest) || !validPaymentAmounts(paymentAmounts)) {
          throw new IndustryTemplateError("invalid_input", "Invalid template review.");
        }
      },
    },
  },
});

export async function listIndustryTemplates(db: AppDatabase, actor: Actor) {
  await onboardingWorkspace(db, actor);
  return industryTemplateCatalogue();
}

export async function previewIndustryTemplate(
  db: AppDatabase, actor: Actor, { templateId, version, key, paymentAmounts }: {
    templateId: unknown; version: unknown; key: unknown; paymentAmounts: unknown;
  },
) {
  const workspace = await onboardingWorkspace(db, actor);
  if (!validKey(templateId) || !validVersion(version) || !validKey(key)) {
    throw new IndustryTemplateError("invalid_input", "Choose a template ID, version and lowercase application key.");
  }
  const template = requireTemplate(templateId, version);
  if (!validPaymentAmounts(paymentAmounts)) {
    throw new IndustryTemplateError("invalid_input", "Enter the payment amounts in minor units for this template.");
  }
  const compiled = configurePayments(template, paymentAmounts);
  const preview = {
    contractVersion: INDUSTRY_TEMPLATE_CONTRACT_VERSION, templateId, version, key, name: template.name,
    description: template.description, onboarding: template.onboarding, definition: compiled.definition,
    extension: template.extension, programmeStatus: "draft" as const,
  };
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  const { token } = await createDomainConfirmation(db, registration, {
    tenantId: workspace.workspaceId, actorId: workspace.actorUserId, sessionId: actor.sessionId,
    actionType: "instantiate", subjectType: "neo_industry_template", subjectId: templateId,
    payload: { key, version, paymentAmounts, packageDigest: packageDigest(template, compiled.digestSha256) },
    displayedSummary: `Publish ${template.name} (template version ${version}) and create draft programme ${key}.`,
    expiresAt, idempotencyKey: randomUUID(),
  });
  return { preview, confirm: { templateId, token }, expiresAt };
}

export async function instantiateIndustryTemplate(
  db: AppDatabase, actor: Actor, { templateId, token }: { templateId: unknown; token: unknown },
) {
  if (!validKey(templateId) || typeof token !== "string" || token.length > 512) {
    throw new IndustryTemplateError("invalid_input", "Use the confirmation returned by the template preview.");
  }
  return await db.transaction(async (tx) => {
    const scope = await onboardingWorkspace(tx, actor);
    const confirmation = await claimDomainConfirmation(tx, registration, {
      tenantId: scope.workspaceId, actorId: scope.actorUserId, sessionId: actor.sessionId,
      token, subjectId: templateId, confirmationEventId: randomUUID(),
    });
    const template = requireTemplate(templateId, confirmation.payload.version);
    const { key, version, paymentAmounts } = confirmation.payload;
    const compiled = configurePayments(template, paymentAmounts);
    if (packageDigest(template, compiled.digestSha256) !== confirmation.payload.packageDigest) {
      throw new IndustryTemplateError("stale_preview", "The template changed. Review it again.");
    }

    const { name, extension } = template;
    const draft = await createNeoApplicationDraft(tx, { ...scope, key, name, definition: compiled.definition });
    if (extension?.roles.length) {
      const roles = await listNeoProgrammeRoles(tx, scope);
      for (const desired of extension.roles) {
        const existing = roles.find(({ key }) => key === desired.key);
        if (!existing) {
          await createNeoWorkspaceRole(tx, { ...scope, ...desired });
        } else if (existing.name !== desired.name || !samePermissions(existing.permissions, desired.permissions)) {
          throw new IndustryTemplateError("conflict", "A workspace role conflicts with the template's review role.");
        }
      }
    }
    const published = await publishNeoApplicationDefinition(tx, { ...scope, definitionId: draft.id, expectedDigest: compiled.digestSha256 });
    const versionId = published.version.id;
    if (extension?.documentRules.length) {
      await sealNeoDocumentPolicy(tx, { ...scope, versionId, rules: extension.documentRules });
    }
    const programme = await createProgrammeInstance(tx, { ...scope, definitionId: draft.id, versionId, key, name });
    const result = { definitionId: draft.id, versionId, instanceId: programme.id, status: programme.status };
    await insertNeoCoreAuditLog(tx, scope.workspaceId, {
      actor: { actorType: "user", actorId: scope.actorUserId }, action: "neo.industry_template.instantiated",
      entityType: "neo_programme_instance", entityId: programme.id, before: null,
      after: { templateId, templateVersion: version, templateContractVersion: INDUSTRY_TEMPLATE_CONTRACT_VERSION,
        extensionContractVersion: extension?.contractVersion ?? null, definitionId: draft.id, versionId },
    });
    await completeDomainConfirmation(tx, registration, { tenantId: scope.workspaceId, id: confirmation.id, result });
    return result;
  });
}

async function onboardingWorkspace(db: AppDatabase, { workspaceId, actorUserId }: Actor) {
  const context = await resolveNeoCoreTenantContext(db, { workspaceId, actorUserId, permission: "programme.manage" });
  return { workspaceId: context.workspaceId, actorUserId: context.actorUserId };
}

function requireTemplate(templateId: string, version: number) {
  const template = resolveIndustryTemplate(templateId, version);
  if (!template) throw new IndustryTemplateError("unavailable", "This template version is unavailable for setup.");
  return template;
}

function packageDigest({ compiled, ...template }: ResolvedTemplate, definitionDigest: string) {
  return createHash("sha256").update(JSON.stringify([
    INDUSTRY_TEMPLATE_CONTRACT_VERSION, compiled.digestSha256, definitionDigest, template,
  ])).digest("hex");
}


const MAX_PAYMENT_MINOR_UNITS = 1_000_000_000_000;

function validPaymentAmounts(value: unknown): value is number[] {
  return Array.isArray(value) && value.length <= 400 && value.every((amount) =>
    Number.isSafeInteger(amount) && amount > 0 && amount <= MAX_PAYMENT_MINOR_UNITS);
}

function configurePayments(template: ResolvedTemplate, amounts: readonly number[]) {
  const definition = structuredClone(template.compiled.definition);
  const { capacity, payments } = definition;
  const required = payments.rules.reduce((count, rule) => count + (rule.instalments?.length ?? 1), 0);
  if (amounts.length !== required) {
    throw new IndustryTemplateError("invalid_input", "Enter one amount for each listed payment item.");
  }

  let next = 0;
  let total = 0;
  for (const rule of payments.rules) {
    if (rule.instalments) {
      for (const item of rule.instalments) item.amountMinorUnits = amounts[next++]!;
      rule.amountMinorUnits = rule.instalments.reduce((sum, item) => sum + item.amountMinorUnits, 0);
    } else {
      rule.amountMinorUnits = amounts[next++]!;
    }
    total += rule.amountMinorUnits;
  }
  if (capacity.maxAmountMinorUnits !== undefined) capacity.maxAmountMinorUnits = total * capacity.maxRecords;
  if (payments.rules.some(({ amountMinorUnits }) => amountMinorUnits > MAX_PAYMENT_MINOR_UNITS)
    || (capacity.maxAmountMinorUnits ?? 0) > MAX_PAYMENT_MINOR_UNITS) {
    throw new IndustryTemplateError("invalid_input", "The payment amounts exceed the supported limit.");
  }
  return compileNeoApplicationDraft(definition);
}

function validKey(value: unknown): value is string {
  return typeof value === "string" && KEY.test(value);
}

function validVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function samePermissions(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && right.every((permission) => left.includes(permission));
}
