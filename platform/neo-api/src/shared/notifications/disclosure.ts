import type { AppDatabase } from "../db";
import { guardOutboundDisclosure } from "../platform/outbound-disclosure";
import { reminderId, type NotificationIntent } from "./contract";
import { isJobReportBody, isJobReportValue, type JobReportCopy } from "./job-report";

// Everything a proactive notification may say. Any other string could carry personal data.
const COPY = {
  item: "A matching item is available. Check availability on Neo.",
  reminderDue: "You have a reminder.",
  property: "A home matching your saved search is available. Reply \u201cAny updates on the apartment?\u201d to see it.",
  actionRequired: "A Neo task needs your input.", completed: "A Neo task update is ready.",
  noChange: "There is no change to your Neo task.", started: "A Neo task started.",
};
const MATCHES = /^You have \d{1,3} matching items\. Check availability on Neo\.$/;
const BUNDLE = /^You have \d{1,3} Neo updates\. Open Neo to see them\.$/;
const PARAMETER = /^(?:\d{1,6}|started|completed|no_change|review|provide_input)$/;

/** What a template send is recorded as: the reminder's own words stay out of it. */
export const REMINDER_DUE = COPY.reminderDue;

/** Handled by the reminder conversation, which checks the owner and the version again. Titles fit WhatsApp's 20 characters. */
const REMINDER_ACTIONS = [["done", "Done"], ["snooze", "Snooze 15 mins"], ["reschedule", "Reschedule"]] as const;

/** The buttons on a due reminder, each naming that reminder and its version. */
export function reminderActions(intent: NotificationIntent) {
  return intent.eventType !== "reminder" ? []
    : REMINDER_ACTIONS.map(([key, title]) => ({ key: key as string, title, id: `rt:due:${key}:${reminderId(intent)}:${intent.data.version}` }));
}

export function notificationBody(intents: readonly NotificationIntent[], report?: JobReportCopy) {
  const [first] = intents;
  if (first?.eventType === "reminder") return `Reminder: ${first.data.text}`;
  if (first?.eventType === "item_match") return intents.length === 1 ? COPY.item
    : `You have ${intents.length} matching items. Check availability on Neo.`;
  if (first?.eventType === "property_match") return COPY.property;
  return report && intents.length === 1 ? report.body
    : intents.length > 1 ? `You have ${intents.length} Neo updates. Open Neo to see them.`
    : first.eventType === "task_action_required" ? COPY.actionRequired
    : first.data.phase === "completed" ? COPY.completed
    : first.data.phase === "no_change" ? COPY.noChange : COPY.started;
}

/** A string outside the closed copy is declared as an unclassified field, which the disclosure guard refuses. */
export function guardNotificationContent(db: AppDatabase, input: {
  eventId: string; tenantId: string; participantId: string; body?: string; parameters: readonly string[];
  /** The recipient's own reminder, returned to them alone. Only this exact body is allowed beyond the closed copy. */
  ownReminder?: string;
}) {
  const subjectKey = `user:${input.participantId}` as const;
  const body = input.body !== undefined && input.body !== input.ownReminder && !MATCHES.test(input.body) && !BUNDLE.test(input.body) && !isJobReportBody(input.body) && !Object.values(COPY).includes(input.body) ? [input.body] : [];
  const unclassified = [...body, ...input.parameters.filter((value) => !PARAMETER.test(value) && !isJobReportValue(value))];
  return guardOutboundDisclosure(db, {
    eventId: input.eventId, purpose: "proactive_notification", recipient: { tenantId: input.tenantId, subjectKey },
    fields: unclassified.map(() => ({ tenantId: input.tenantId, subjectKey, kind: "unclassified" as const })),
  });
}
