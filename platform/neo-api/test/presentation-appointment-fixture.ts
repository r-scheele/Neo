import { defineProviderCapability } from "../src/shared/platform/domain-capability-contract";
import { literalOptions } from "../src/shared/presentation/capability-presentation";
import type { CapabilityPresentationMetadata } from "../src/shared/presentation/capability-presentation";

/**
 * Acceptance fixture: a fake appointment provider (service, location, date, time, review,
 * confirm, cancel, reschedule) expressed entirely as capability presentation metadata.
 * It contains NO WhatsApp-specific code; the shared presentation engine turns this metadata
 * into interactions, renders them, and resolves replies. This file is the only
 * appointment-specific code in the repository.
 */

const followUp = (id: `${string}.${string}`) => defineProviderCapability<Record<string, unknown>, Record<string, unknown>>({
  id,
  version: `${id}-v1`,
  ownerDomain: "appointments",
  effect: "consequential",
  permissions: [id],
  policyVersion: `${id}-policy-v1`,
  resultSchemaVersion: `${id}-result-v1`,
  input: (value) => value as Record<string, unknown>,
  output: (value) => value as Record<string, unknown>,
});

export const appointmentContract = followUp("appointments.book");
export const appointmentConfirmContract = followUp("appointments.confirm");
export const appointmentCancelContract = followUp("appointments.cancel");
export const appointmentRescheduleContract = followUp("appointments.reschedule");

export const appointmentMetadata: CapabilityPresentationMetadata = {
  contract: appointmentContract,
  title: "Book appointment",
  body: "Review your appointment and choose what happens next.",
  fields: [
    { key: "service", label: "Which service do you need?", required: true, optionSource: literalOptions("Consultation", "Follow-up") },
    {
      key: "location",
      label: "Which location?",
      required: true,
      optionSource: { options: [{ value: "clinic-downtown", label: "Downtown Clinic" }, { value: "clinic-northside", label: "Northside Clinic" }] },
    },
    { key: "date", label: "Which date? (for example 2026-12-30)", required: true },
    {
      key: "time",
      label: "Which time slot?",
      required: true,
      optionSource: { options: [{ value: "09:00", label: "9:00 AM" }, { value: "10:30", label: "10:30 AM" }] },
    },
  ],
  followUps: [
    { label: "Confirm appointment", contract: appointmentConfirmContract },
    { label: "Cancel appointment", contract: appointmentCancelContract },
    { label: "Reschedule", contract: appointmentRescheduleContract },
  ],
};
