import type { CapabilityPresentationMetadata } from "../src/shared/presentation/capability-presentation";

/**
 * Acceptance fixture: a fake appointment provider (service, location, date, time, review,
 * confirm, cancel, reschedule) expressed entirely as capability presentation metadata.
 * It contains NO WhatsApp-specific code; the shared presentation engine turns this metadata
 * into interactions, renders them, and resolves replies. This file is the only
 * appointment-specific code in the repository.
 */

export const APPOINTMENT_OPERATION = "appointments.book";

export const APPOINTMENT_FIELD_ORDER = ["service", "location", "date", "time"] as const;
export type AppointmentFieldKey = (typeof APPOINTMENT_FIELD_ORDER)[number];

export const APPOINTMENT_REVIEW_FOLLOW_UPS = ["confirm", "cancel", "reschedule"] as const;

export const appointmentMetadata: CapabilityPresentationMetadata = {
  operationId: APPOINTMENT_OPERATION,
  effect: "consequential",
  title: "Book appointment",
  body: "Review your appointment and choose what happens next.",
  fields: [
    {
      key: "service",
      label: "Which service do you need?",
      required: true,
      optionSource: { kind: "literal", options: ["Consultation", "Follow-up"] },
    },
    {
      key: "location",
      label: "Which location?",
      required: true,
      optionSource: {
        kind: "values",
        options: [
          { value: "clinic-downtown", label: "Downtown Clinic" },
          { value: "clinic-northside", label: "Northside Clinic" },
        ],
      },
    },
    { key: "date", label: "Which date? (for example 2026-12-30)", required: true },
    {
      key: "time",
      label: "Which time slot?",
      required: true,
      optionSource: {
        kind: "values",
        options: [
          { value: "09:00", label: "9:00 AM" },
          { value: "10:30", label: "10:30 AM" },
        ],
      },
    },
  ],
  followUps: [
    { key: "appointments.confirm", label: "Confirm appointment", effect: "consequential" },
    { key: "appointments.cancel", label: "Cancel", effect: "consequential" },
    { key: "appointments.reschedule", label: "Reschedule", effect: "consequential" },
  ],
};
