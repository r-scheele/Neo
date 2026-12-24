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

export const appointmentContract = defineProviderCapability<Record<string, unknown>, Record<string, unknown>>({
  id: "appointments.book",
  version: "appointments-book-v1",
  ownerDomain: "appointments",
  effect: "consequential",
  permissions: ["appointments.book"],
  policyVersion: "appointments-book-policy-v1",
  resultSchemaVersion: "appointments-book-result-v1",
  input: (value) => value as Record<string, unknown>,
  output: (value) => value as Record<string, unknown>,
});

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
    { key: "appointments.confirm", label: "Confirm appointment", effect: "consequential" },
    { key: "appointments.cancel", label: "Cancel appointment", effect: "consequential" },
    { key: "appointments.reschedule", label: "Reschedule", effect: "consequential" },
  ],
};
