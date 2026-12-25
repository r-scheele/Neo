import { defineProviderCapability } from "../src/shared/platform/domain-capability-contract";
import type { AppDatabase } from "../src/shared/db";
import { literalOptions } from "../src/shared/presentation/capability-presentation";
import type { CapabilityPresentationMetadata } from "../src/shared/presentation/capability-presentation";
import { createSandboxApprovals } from "./presentation-sandbox-approval";
import type { ApprovalExecution } from "./presentation-sandbox-approval";

/**
 * Second acceptance fixture: a tiny registration provider (full name, email, cohort, review,
 * submit). It reuses the exact same generic journey driver as the appointment fixture and
 * adds no WhatsApp-specific code, proving the driver is provider-independent.
 */

const isFullName = (value: unknown) => typeof value === "string" && value.length <= 100 && /^\p{L}[\p{L}\p{M}' .-]*[\p{L}\p{M}.]$/u.test(value);
const isEmail = (value: unknown) => typeof value === "string" && value.length <= 254 && /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(value);

const followUp = (id: `${string}.${string}`) => defineProviderCapability<Record<string, unknown>, Record<string, unknown>>({
  id,
  version: `${id}-v1`,
  ownerDomain: "registration",
  effect: "consequential",
  permissions: [id],
  policyVersion: `${id}-policy-v1`,
  resultSchemaVersion: `${id}-result-v1`,
  input: (value) => {
    const args = value as Record<string, unknown>;
    if (!isFullName(args.fullName) || !isEmail(args.email) || !["Football", "Academy"].includes(String(args.cohort))) throw new Error("invalid_arguments");
    return args;
  },
  output: (value) => value as Record<string, unknown>,
});

export const registrationContract = followUp("registration.submit");
export const registrationSubmitContract = followUp("registration.confirm");

export const registrationMetadata: CapabilityPresentationMetadata = {
  contract: registrationContract,
  title: "Register",
  body: "Review your registration and submit.",
  fields: [
    { key: "fullName", label: "What is your full name?", summaryLabel: "Full name", required: true, validate: isFullName },
    { key: "email", label: "What is your email address?", summaryLabel: "Email", required: true, validate: isEmail },
    { key: "cohort", label: "Which cohort?", summaryLabel: "Cohort", required: true, optionSource: literalOptions("Football", "Academy") },
  ],
  followUps: [
    { label: "Submit registration", contract: registrationSubmitContract },
  ],
};

/** Test-only executor: a registration is written only by claiming its approval. */
export function createSandboxRegistrationExecutor(db: AppDatabase) {
  const approvals = createSandboxApprovals(db, "registration", { submit: registrationSubmitContract });
  const registrations: Readonly<Record<string, unknown>>[] = [];
  return {
    requestApproval: approvals.request,
    execute: (input: ApprovalExecution) => approvals.execute(input, () => {}, (_type, payload) => {
      registrations.push(payload);
      return payload;
    }),
    registrations: () => registrations,
  };
}
