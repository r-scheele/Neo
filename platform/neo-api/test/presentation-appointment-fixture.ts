import { defineProviderCapability, isCapabilityAction } from "../src/shared/platform/domain-capability-contract";
import type { CapabilityEffect } from "../src/shared/platform/domain-capability-contract";
import {
  claimDomainConfirmation,
  completeDomainConfirmation,
  createDomainConfirmation,
  defineDomainConfirmationRegistration,
  readBoundDomainConfirmation,
} from "../src/shared/platform/domain-confirmation";
import type { AppDatabase } from "../src/shared/db";
import { literalOptions } from "../src/shared/presentation/capability-presentation";
import type { CapabilityPresentationMetadata, PresentationField } from "../src/shared/presentation/capability-presentation";
import type { InteractionAction } from "../src/shared/presentation/interaction";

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
const TARGET_KEYS = ["bookingId", "bookingVersion"] as const;

export const appointmentContract = followUp("appointments.book", BOOK_KEYS);
export const appointmentConfirmContract = followUp("appointments.confirm", BOOK_KEYS);
export const appointmentCancelContract = followUp("appointments.cancel", TARGET_KEYS);
export const appointmentRescheduleContract = followUp("appointments.reschedule", [...TARGET_KEYS, "date", "time"]);

const dateField: PresentationField = { key: "date", label: "Which date? (for example 2026-12-30)", required: true, validate: isCalendarDate };
const timeField: PresentationField = {
  key: "time",
  label: "Which time slot?",
  required: true,
  optionSource: { options: [{ value: "09:00", label: "9:00 AM" }, { value: "10:30", label: "10:30 AM" }] },
};
/** Server-supplied from the booking record when the journey starts; never typed by the participant. */
const targetFields: readonly PresentationField[] = [
  { key: "bookingId", label: "Which booking?", required: true },
  { key: "bookingVersion", label: "Which booking version?", required: true },
];

export const appointmentMetadata: CapabilityPresentationMetadata = {
  contract: appointmentContract,
  title: "Book appointment",
  body: "Review your appointment and confirm it.",
  fields: [
    { key: "service", label: "Which service do you need?", required: true, optionSource: literalOptions("Consultation", "Follow-up") },
    {
      key: "location",
      label: "Which location?",
      required: true,
      optionSource: { options: [{ value: "clinic-downtown", label: "Downtown Clinic" }, { value: "clinic-northside", label: "Northside Clinic" }] },
    },
    dateField,
    timeField,
  ],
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
  fields: [...targetFields, dateField, timeField],
  followUps: [{ label: "Reschedule appointment", contract: appointmentRescheduleContract }],
};

/**
 * Test-only sandbox executor. Every write goes through the platform confirmation flow: the
 * approval is created for the exact reviewed values, then claimed once by the same actor and
 * session. Only the stored payload is executed.
 */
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

type ApprovalScope = Readonly<{ actorId: string; sessionId: string; subjectId: string; now: string }>;

const CONTRACTS = {
  book: appointmentConfirmContract,
  cancel: appointmentCancelContract,
  reschedule: appointmentRescheduleContract,
};
type ActionType = keyof typeof CONTRACTS;

const codec = (action: ActionType) => ({
  payloadSchemaVersion: `appointments-${action}-payload-v1` as const,
  validate: (payload: Record<string, unknown>) => { CONTRACTS[action].input(payload); },
});

const registration = defineDomainConfirmationRegistration({
  schemaVersion: "neo-domain-confirmation-registration-v1",
  domain: "appointments",
  actionContractVersion: "appointments-actions-v1",
  codecs: { book: codec("book"), cancel: codec("cancel"), reschedule: codec("reschedule") },
});

function actionType(action: InteractionAction): ActionType {
  const found = (Object.keys(CONTRACTS) as ActionType[]).find((key) => CONTRACTS[key].id === action.id);
  if (!found) throw new Error("unapproved_action");
  return found;
}

const sorted = (value: Record<string, unknown>) => JSON.stringify(Object.keys(value).sort().map((key) => [key, value[key]]));

export function createSandboxAppointmentExecutor(db: AppDatabase) {
  const appointments = new Map<string, SandboxAppointment>();
  let sequence = 0;
  let writes = 0;

  function currentBooking(args: Record<string, unknown>, actorId: string): SandboxAppointment {
    const booking = appointments.get(String(args.bookingId));
    if (!booking || booking.ownerId !== actorId) throw new Error("booking_not_found");
    if (booking.version !== args.bookingVersion || booking.state !== "booked") throw new Error("booking_stale");
    return booking;
  }

  return {
    /** Called when the review is presented; the token stays in server-side conversation state. */
    async requestApproval(input: ApprovalScope & { action: InteractionAction; expiresAt: string; offerId: string }): Promise<string> {
      const type = actionType(input.action);
      const payload = { ...input.action.args };
      if (type !== "book") currentBooking(payload, input.actorId);
      const { token } = await createDomainConfirmation(db, registration, {
        tenantId: "sandbox", actionType: type, actorId: input.actorId, subjectId: input.subjectId, sessionId: input.sessionId,
        payload, displayedSummary: CONTRACTS[type].id, expiresAt: input.expiresAt, idempotencyKey: input.offerId, now: input.now,
      });
      return token;
    },

    async execute(input: ApprovalScope & { token: string; eventId: string; action: InteractionAction; effect: CapabilityEffect }): Promise<SandboxAppointment> {
      if (!isCapabilityAction(input.effect)) throw new Error("unapproved_action");
      const scope = { tenantId: "sandbox", token: input.token, actorId: input.actorId, subjectId: input.subjectId, sessionId: input.sessionId };
      const type = actionType(input.action);
      const stored = await readBoundDomainConfirmation(db, registration, scope);
      if (stored.actionType !== type || sorted(stored.payload) !== sorted({ ...input.action.args })) throw new Error("unapproved_action");
      const claimed = await claimDomainConfirmation(db, registration, { ...scope, confirmationEventId: input.eventId, now: input.now });
      const args = claimed.payload;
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
      await completeDomainConfirmation(db, registration, { tenantId: "sandbox", id: claimed.id, result: { appointmentId: next.id }, now: input.now });
      return next;
    },

    get(id: string): SandboxAppointment | undefined {
      return appointments.get(id);
    },
    writeCount(): number {
      return writes;
    },
  };
}
