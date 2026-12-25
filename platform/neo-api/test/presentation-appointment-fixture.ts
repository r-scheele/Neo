import { defineProviderCapability, isCapabilityAction } from "../src/shared/platform/domain-capability-contract";
import type { CapabilityEffect } from "../src/shared/platform/domain-capability-contract";
import { literalOptions } from "../src/shared/presentation/capability-presentation";
import type { CapabilityPresentationMetadata } from "../src/shared/presentation/capability-presentation";
import type { InteractionAction } from "../src/shared/presentation/interaction";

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

/**
 * Test-only sandbox executor: the capability/approval boundary for the fixture. It executes
 * ONLY a resolved consequential action whose id matches a declared appointment contract and
 * whose args carry the collected values. It never imports WhatsApp code and never calls a
 * provider — the sandbox "books" into an in-memory map so the journey is provable end-to-end.
 */
export type SandboxAppointment = Readonly<{
  id: string;
  service: string;
  location: string;
  date: string;
  time: string;
  state: "booked";
}>;

export type SandboxBookingOutcome =
  | { status: "booked"; appointment: SandboxAppointment }
  | { status: "cancelled" }
  | { status: "reschedule"; field: "date" };

export type SandboxAppointmentExecutor = {
  execute(choice: { action: InteractionAction; effect: CapabilityEffect }): SandboxBookingOutcome;
  get(id: string): SandboxAppointment | undefined;
};

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`Missing ${label}.`);
  return value.trim();
}

export function createSandboxAppointmentExecutor(): SandboxAppointmentExecutor {
  const appointments = new Map<string, SandboxAppointment>();
  let sequence = 0;
  return {
    execute(choice) {
      // The approval boundary: only a consequential action reaches the executor.
      if (!isCapabilityAction(choice.effect)) throw new Error("unapproved_action");
      const args = choice.action.args as Record<string, unknown>;
      switch (choice.action.id) {
        case appointmentConfirmContract.id: {
          const id = `appt-${++sequence}`;
          const appointment: SandboxAppointment = {
            id,
            service: requireString(args.service, "service"),
            location: requireString(args.location, "location"),
            date: requireString(args.date, "date"),
            time: requireString(args.time, "time"),
            state: "booked",
          };
          appointments.set(id, appointment);
          return { status: "booked", appointment };
        }
        case appointmentCancelContract.id:
          // Cancelling at review aborts the booking; nothing has been written.
          return { status: "cancelled" };
        case appointmentRescheduleContract.id:
          return { status: "reschedule", field: "date" };
        default:
          throw new Error("unapproved_action");
      }
    },
    get(id) {
      return appointments.get(id);
    },
  };
}
