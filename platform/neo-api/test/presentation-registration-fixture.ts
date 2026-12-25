import { defineProviderCapability } from "../src/shared/platform/domain-capability-contract";
import { literalOptions } from "../src/shared/presentation/capability-presentation";
import type { CapabilityPresentationMetadata } from "../src/shared/presentation/capability-presentation";

/**
 * Second acceptance fixture: a tiny registration provider (full name, email, cohort, review,
 * submit). It reuses the exact same generic journey driver as the appointment fixture and
 * adds no WhatsApp-specific code, proving the driver is provider-independent.
 */

const followUp = (id: `${string}.${string}`) => defineProviderCapability<Record<string, unknown>, Record<string, unknown>>({
  id,
  version: `${id}-v1`,
  ownerDomain: "registration",
  effect: "consequential",
  permissions: [id],
  policyVersion: `${id}-policy-v1`,
  resultSchemaVersion: `${id}-result-v1`,
  input: (value) => value as Record<string, unknown>,
  output: (value) => value as Record<string, unknown>,
});

export const registrationContract = followUp("registration.submit");
export const registrationSubmitContract = followUp("registration.confirm");

export const registrationMetadata: CapabilityPresentationMetadata = {
  contract: registrationContract,
  title: "Register",
  body: "Review your registration and submit.",
  fields: [
    { key: "fullName", label: "What is your full name?", required: true },
    { key: "email", label: "What is your email address?", required: true },
    { key: "cohort", label: "Which cohort?", required: true, optionSource: literalOptions("Football", "Academy") },
  ],
  followUps: [
    { label: "Submit registration", contract: registrationSubmitContract },
  ],
};
