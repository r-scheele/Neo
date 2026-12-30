import { defineProviderCapability } from "../src/shared/platform/domain-capability-contract";
import type { AppDatabase } from "../src/shared/db";
import { literalOptions } from "../src/shared/presentation/capability-presentation";
import type { CapabilityPresentationMetadata, PresentationField } from "../src/shared/presentation/capability-presentation";
import { createSandboxApprovals } from "./presentation-sandbox-approval";
import type { ApprovalExecution, ApprovalRequest } from "./presentation-sandbox-approval";

/**
 * Acceptance fixture: a fake appointment provider with three journeys (book, cancel,
 * reschedule) expressed entirely as capability presentation metadata. It contains NO
 * WhatsApp-specific code. This file is the only appointment-specific code in the repository.
 */

export function isCalendarDate(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

const followUp = (id: `${string}.${string}`, keys: readonly string[]) => defineProviderCapability<Record<string, unknown>, Record<string, unknown>>({
  id,
  version: `${id}-v1`,
  ownerDomain: "appointments",
  effect: "consequential",
  permissions: [id],
  policyVersion: `${id}-policy-v1`,
  resultSchemaVersion: `${id}-result-v1`,
  input: (value) => {
    const args = value as Record<string, unknown>;
    if (Object.keys(args).length !== keys.length || keys.some((key) => typeof args[key] !== "string" || args[key] === "")) throw new Error("invalid_arguments");
    if (keys.includes("date") && !isCalendarDate(args.date)) throw new Error("invalid_date");
    return args;
  },
  output: (value) => value as Record<string, unknown>,
});

const BOOK_KEYS = ["service", "location", "date", "time"] as const;
const TARGET_KEYS = ["bookingId", "bookingVersion", "service", "location", "currentDate", "currentTime"] as const;

export const appointmentContract = followUp("appointments.book", BOOK_KEYS);
export const appointmentConfirmContract = followUp("appointments.confirm", BOOK_KEYS);
export const appointmentCancelContract = followUp("appointments.cancel", TARGET_KEYS);
export const appointmentRescheduleContract = followUp("appointments.reschedule", [...TARGET_KEYS, "date", "time"]);

const serviceField: PresentationField = { key: "service", label: "Which service do you need?", summaryLabel: "Service", required: true, optionSource: literalOptions("Consultation", "Follow-up") };
const locationField: PresentationField = {
  key: "location",
  label: "Which location?",
  summaryLabel: "Location",
  required: true,
  optionSource: { options: [{ value: "clinic-downtown", label: "Downtown Clinic" }, { value: "clinic-northside", label: "Northside Clinic" }] },
};
const dateField: PresentationField = { key: "date", label: "Which date? (for example 2026-12-30)", summaryLabel: "Date", required: true, validate: isCalendarDate };
const timeField: PresentationField = {
  key: "time",
  label: "Which time slot?",
  summaryLabel: "Time",
  required: true,
  optionSource: { options: [{ value: "09:00", label: "9:00 AM" }, { value: "10:30", label: "10:30 AM" }] },
};
/** Server-supplied from the booking record when the journey starts (see `bookingTarget`); never typed. */
const targetFields: readonly PresentationField[] = [
  serviceField,
  locationField,
  { ...dateField, key: "currentDate", summaryLabel: "Current date" },
  { ...timeField, key: "currentTime", summaryLabel: "Current time" },
  { key: "bookingId", label: "Booking", required: true },
  { key: "bookingVersion", label: "Booking version", required: true },
];

export const appointmentMetadata: CapabilityPresentationMetadata = {
  contract: appointmentContract,
  title: "Book appointment",
  body: "Review your appointment and confirm it.",
  fields: [serviceField, locationField, dateField, timeField],
  followUps: [{ label: "Confirm appointment", contract: appointmentConfirmContract }],
};

export const appointmentCancelMetadata: CapabilityPresentationMetadata = {
  contract: appointmentCancelContract,
  title: "Cancel appointment",
  body: "Cancel this booked appointment?",
  fields: targetFields,
  followUps: [{ label: "Cancel appointment", contract: appointmentCancelContract }],
};

export const appointmentRescheduleMetadata: CapabilityPresentationMetadata = {
  contract: appointmentRescheduleContract,
  title: "Reschedule appointment",
  body: "Review the new date and time.",
  fields: [...targetFields, { ...dateField, summaryLabel: "New date" }, { ...timeField, summaryLabel: "New time" }],
  followUps: [{ label: "Reschedule appointment", contract: appointmentRescheduleContract }],
};

/** Test-only sandbox executor. Every write goes through the platform confirmation flow. */
export type SandboxAppointment = Readonly<{
  id: string;
  ownerId: string;
  version: string;
  service: string;
  location: string;
  date: string;
  time: string;
  state: "booked" | "cancelled";
}>;

/** The initial values of a cancel or reschedule journey, read from the booking record. */
export function bookingTarget(booking: SandboxAppointment): Record<(typeof TARGET_KEYS)[number], string> {
  return {
    bookingId: booking.id, bookingVersion: booking.version, service: booking.service,
    location: booking.location, currentDate: booking.date, currentTime: booking.time,
  };
}

export function createSandboxAppointmentExecutor(db: AppDatabase) {
  const approvals = createSandboxApprovals(db, "appointments", {
    book: appointmentConfirmContract,
    cancel: appointmentCancelContract,
    reschedule: appointmentRescheduleContract,
  });
  const appointments = new Map<string, SandboxAppointment>();
  let sequence = 0;
  let writes = 0;

  /** The booking a request targets, only if it is the actor's and still exactly what was shown. */
  function currentBooking(args: Readonly<Record<string, unknown>>, actorId: string): SandboxAppointment {
    const booking = appointments.get(String(args.bookingId));
    if (!booking || booking.ownerId !== actorId) throw new Error("booking_not_found");
    if (booking.state !== "booked" || Object.entries(bookingTarget(booking)).some(([key, value]) => args[key] !== value)) {
      throw new Error("booking_stale");
    }
    return booking;
  }

  return {
    async requestApproval(input: ApprovalRequest): Promise<string> {
      if (input.action.id !== appointmentConfirmContract.id) currentBooking(input.action.args, input.actorId);
      return approvals.request(input);
    },

    execute(input: ApprovalExecution): Promise<SandboxAppointment> {
      return approvals.execute(
        input,
        (type, args) => { if (type !== "book") currentBooking(args, input.actorId); },
        (type, args) => {
          let next: SandboxAppointment;
          if (type === "book") {
            next = {
              id: `appt-${++sequence}`, ownerId: input.actorId, version: "1", state: "booked",
              service: String(args.service), location: String(args.location), date: String(args.date), time: String(args.time),
            };
          } else {
            const booking = currentBooking(args, input.actorId);
            const version = String(Number(booking.version) + 1);
            next = type === "cancel"
              ? { ...booking, version, state: "cancelled" }
              : { ...booking, version, date: String(args.date), time: String(args.time) };
          }
          appointments.set(next.id, next);
          writes += 1;
          return next;
        },
      );
    },

    get(id: string): SandboxAppointment | undefined {
      return appointments.get(id);
    },
    writeCount(): number {
      return writes;
    },
  };
}
