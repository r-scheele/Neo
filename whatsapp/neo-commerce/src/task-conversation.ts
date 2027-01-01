import { createHash } from "node:crypto";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { resolveCanonicalParticipant, type CanonicalParticipantContext } from "../../../platform/neo-api/src/shared/identity";
import { DOMAIN_CONFIRMATION_REGISTRATION_VERSION, PlatformDomainConfirmationError, claimDomainConfirmation,
  completeDomainConfirmation, createDomainConfirmation, defineDomainConfirmationRegistration, findOpenDomainConfirmation,
  verifyDomainConfirmationDigests } from "../../../platform/neo-api/src/shared/platform/domain-confirmation";
import { getNotificationPermission, getNotificationPreferences, syncNotificationInbox } from "../../../platform/neo-api/src/shared/notifications/preferences";
import { grantReminderPermission } from "../../../platform/neo-api/src/shared/notifications/reminders";
import type { ReminderLinks } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { NeoTaskError } from "../../../platform/neo-api/src/neo-core/tasks";
import { DEFAULT_NEO_TASK_ZONE, resolveNeoTaskWallTime } from "../../../platform/neo-api/src/neo-core/task-wake-rules";
import { createReminder, listReminders, rescheduleReminder, cancelReminder, pauseReminder, resumeReminder,
  completeReminder, snoozeReminder, reminderTargetsCurrent, type Reminder } from "../../../platform/neo-api/src/neo-core/reminders";
import { reminderRequest, localDay, type Timing } from "./reminder-request";

type Turn = { tenantId: string; routeId: string; userId: string; now: string; text?: string; choiceId?: string };
type Input = Turn & { context: CanonicalParticipantContext; eventId: string; timezone?: string; deliveryAvailableAt?: (dueAt: string) => Promise<boolean>;
  /** Filled with the ids this turn resolved to, for the send guard. A general list or answer resolves to none. */
  links?: ReminderLinks };
type Reply = { outcome?: "completed" | "cancelled" | "expired"; body: string; choices?: { id: string; title: string; description?: string }[] };
type Target = { reminderId: string; expectedVersion: number };
type Action = "save" | "change" | "discard" | "select" | "cancel" | "pause" | "resume" | "done" | "snooze" | "next";
type Option = { title: string; action: Action; target?: Target; description?: string };
type Draft = { options: Option[]; text?: string; date?: string; when?: Timing; zone: string; target?: Target; page?: number; activeOnly?: boolean };
const registration = defineDomainConfirmationRegistration<"reminder-chat", "review", Draft>({
  schemaVersion: DOMAIN_CONFIRMATION_REGISTRATION_VERSION, domain: "reminder-chat", actionContractVersion: "reminder-chat-v1",
  codecs: { review: { payloadSchemaVersion: "reminder-chat-v1", validate(p) {
    if (!p.zone || !Array.isArray(p.options) || !p.options.length || p.options.length > 10 || (p.text?.length ?? 0) > 240)
      throw new NeoTaskError("invalid", "Invalid reminder review");
  } } },
});
const askDate = { body: "Which date? Send the reminder again with a future date in YYYY-MM-DD format and a time, like 5pm." };
const stale = { outcome: "expired" as const, body: "That reminder option is no longer available. Type Show my reminders to check." };
const movedOn = { outcome: "expired" as const, body: "That reminder changed after you opened it, so your new time was not saved. Type Show my reminders to check it." };
const discard: Option = { action: "discard", title: "Cancel" };
// “Can you remind me” opens a reminder only when a time follows; “…when Arsenal play” is a question.
const polite = /^(?:(?:please|abeg) )?can you (?:please )?(?=remind me (?:in \w+ (?:mins?|minutes?|hours?|days?|weeks?)|at \d{1,2}(?::\d\d)?(?:\s*[ap]m)?|tomorrow|today|daily|every|\d{4}-)\b)/i;
const opening = /^(?:(?:please|abeg) )?(?:remind me\b|every .{1,70}remind me\b|daily.{0,30}remind me\b|remember to ask me\b)/i;
const start = { test: (s: string) => opening.test(s.replace(polite, "")) };
const changeTime = /^change that reminder to (?:in )?([a-z]+|\d{1,5}) (mins?|minutes?|hours?|days?|weeks?)$/i;
const manageOne = /^(?:pause|resume|cancel|stop|reschedule|change|complete|snooze)(?: only)?(?: my| the| this| that)? reminder$/i;
const manage = { test: (s: string) => manageOne.test(s) || /^(?:(?:show|list|manage|view)(?: me)? )?(?:my )?reminders?$/i.test(s) };
const pending = /^(?:what['’]s waiting for my approval|what is waiting for my approval|pending reminders?|show pending reminders?)$/i;
const memory = /^(?:what do you remember about me|forget this|stop everything)$/i;
const normal = (s?: string) => (s ?? "").trim().replace(/[.?!]+$/, "").toLowerCase();
const scope = (t: Turn) => ({ tenantId: t.tenantId, actorId: t.userId, subjectId: t.routeId,
  sessionId: createHash("sha256").update(JSON.stringify([t.userId, t.tenantId, t.routeId])).digest("hex"), actionType: "review" as const });
async function current(db: AppDatabase, t: Turn) {
  const open = await findOpenDomainConfirmation(db, registration, scope(t));
  if (open && open.confirmation.expiresAt > t.now && verifyDomainConfirmationDigests(open.confirmation)) return open;
}
const reviewChoiceId = (id: string, index: number) => "rt:" + id + ":" + index;

/** A delayed rejection must never offer typed actions from a different review or task version. */
export async function reminderFallbackText(db: AppDatabase, tenantId: string, routeId: string | undefined,
  phone: string, body: string, choices: { id: string; title: string }[]): Promise<string> {
  const owner = await db.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number=$1 AND identity_state='active'", [phone]);
  if (!owner || !routeId) return stale.body;
  const actor = { tenantId, routeId, userId: owner.id, now: new Date().toISOString() };
  const review = (await current(db, actor))?.confirmation;
  if (!review || review.displayedSummary !== body || review.payload.options.length !== choices.length ||
      !choices.every(({ id, title }, i) => id === reviewChoiceId(review.id, i)
        && title === review.payload.options[i].title && typed(review.payload, normal(title)) === review.payload.options[i])) {
    return choices[0]?.title === "Confirm reminder"
      ? "That reminder option is no longer available. Type Show pending reminders to check." : stale.body;
  }
  const { target, options } = review.payload;
  const targets = target ? [target] : options.flatMap(o => o.target ? [o.target] : []);
  if (!await reminderTargetsCurrent(db, actor, targets)) return stale.body;
  return [body, "Options:", ...options.map(o => "- " + o.title), "Reply with one of these options."].join("\n");
}

export async function reminderReviewCancel(db: AppDatabase, actor: Turn): Promise<string | undefined> {
  const review = (await current(db, actor))?.confirmation;
  if (!review) return;
  const index = review.payload.options.findIndex(option => option.action === "discard");
  return index < 0 ? undefined : reviewChoiceId(review.id, index);
}

function typed(d: Draft, s: string) {
  return d.options.find(o => normal(o.title) === s || ((s === "cancel" || s === "cancel review") && o.action === "discard"));
}
const timeReply = /^(?:in |at |tomorrow|today|daily|every |on the |(?:on )?(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\d{1,2}(?::\d\d|\s*[ap]m)|\d{4}-)/i;
export async function taskConversationIntent(db: AppDatabase, input: Partial<Turn> & Pick<Turn,"tenantId"|"routeId">): Promise<boolean> {
  if (input.choiceId) return input.choiceId.startsWith("rt:");
  const s = normal(input.text);
  if (start.test(s) || changeTime.test(s) || manage.test(s) || pending.test(s) || memory.test(s)) return true;
  if (!input.userId || !s) return false;
  const d = (await current(db, { ...input, userId: input.userId, now: input.now ?? new Date().toISOString() }))?.confirmation.payload;
  return !!d && (!!typed(d, s) || (d.text !== undefined && !d.when && timeReply.test(s)) ||
    (!d.text && !d.target && d.page === undefined && /^to /.test(s)));
}

function display(at: string, now: string, zone: string) {
  const day = localDay(at, zone);
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: zone, timeStyle: "short" }).format(new Date(at));
  return (day === localDay(now, zone) ? "Today" : day) + " at " + clock + " (" + zone + ")";
}
export function describe(r: Reminder, now: string, zone: string) {
  const state = r.state === "sent" ? "accepted by provider, delivery unconfirmed"
    : r.state === "unconfirmed" ? "delivery unconfirmed"
    : r.state === "unable" ? "could not send" : r.state === "scheduled" ? "saved" : r.state;
  const previous = r.state === "scheduled" && r.lastSend === "unconfirmed" ? ", last delivery unconfirmed" : "";
  return r.text + " · " + state + previous + (r.nextDueAt ? " · " + display(r.nextDueAt, now, zone) : "");
}
function repeatDate(r: Reminder) {
  if (!r.anchorLocal) return;
  if (r.repeat === "monthly") return "on the " + Number(r.anchorLocal.slice(8, 10)) + " of every month";
  if (r.repeat === "weekly") return "every " + new Intl.DateTimeFormat("en", { weekday: "long", timeZone: "UTC" })
    .format(new Date(r.anchorLocal.slice(0, 10) + "T00:00Z"));
  if (r.repeat === "daily") return "daily";
}
const targetOf = (r: Reminder) => ({ reminderId: r.id, expectedVersion: r.version });
const unsafe = /\b(?:otp|password|passcode|pin|cvv|secret key)\b|(?:\d[ -]?){13,19}/i;

export async function taskConversation(db: AppDatabase, input: Input): Promise<Reply | undefined> {
  if (!await taskConversationIntent(db, input)) return;
  const { context, routeId, tenantId, now, userId, eventId, choiceId } = input;
  if (context?.claim?.kind !== "verified_entry" || context.domain !== "commerce" || context.tenantId !== tenantId ||
      context.routeId !== routeId || (await resolveCanonicalParticipant(db, context))?.userId !== userId) return stale;
  const actor = { context, routeId, now };
  const preferences = await getNotificationPreferences(db, userId);
  const zone = input.timezone ?? preferences.timezone ?? DEFAULT_NEO_TASK_ZONE;
  const text = input.text?.trim() ?? "";
  const s = normal(text);
  const bound = scope(input);
  const { on, made } = input.links ?? { on: [], made: [] };
  async function deliveryNote(at?: string) {
    if (preferences.optedOut) return "\nYou stopped notifications. This reminder cannot message you.";
    try {
      if (at && await input.deliveryAvailableAt?.(at)) return "";
    } catch { /* A failed check must not imply that WhatsApp can deliver. */ }
    return "\nWhatsApp delivery is unavailable for this time. You can still save and manage the reminder.";
  }
  const requestKey = bound.sessionId + ":" + eventId;
  const render = (body: string, draft: Draft, id: string): Reply => ({
    body, choices: draft.options.map(({ title, description }, i) => ({ id: reviewChoiceId(id, i), title, description })),
  });
  async function show(body: string, draft: Draft): Promise<Reply> {
    const { confirmation } = await createDomainConfirmation(db, registration, {
      ...bound, payload: draft, displayedSummary: body, now, expiresAt: new Date(Date.parse(now) + 15 * 60000).toISOString(),
      idempotencyKey: requestKey,
    });
    made.push(confirmation.id);
    if (draft.target) on.push(draft.target.reminderId);
    return render(body, draft, confirmation.id);
  }
  async function review(d: Omit<Draft, "options">, replacing = false): Promise<Reply> {
    if (!d.text || /^(?:this|that|it|about this)$/i.test(d.text))
      return show("What should I remind you about? Reply “to call my landlord”, for example.", { ...d, text: undefined, options: [discard] });
    if (d.text.length > 240 || unsafe.test(d.text)) return Promise.resolve({ body: "Use a short description without passwords, codes or card numbers. Nothing was saved." });
    if (!d.when) return show("What time? Reply “at 10am” or “in 5 minutes”.", { ...d, options: [discard] });
    const at = d.when.kind === "once" ? d.when.at : resolveNeoTaskWallTime(d.when.local, d.zone);
    if (Date.parse(at) <= Date.parse(now)) return show("That time has passed. Choose a future time.", { ...d, when: undefined, options: [discard] });
    const cadence = d.when.kind === "once" ? "One-time" : d.when.kind;
    const notice = replacing ? "This replaces your previous unsaved reminder.\n" : "";
    return show(notice + d.text + "\n" + display(at, now, d.zone) + "\n" + cadence + " reminder\n“Confirm reminder” saves it and allows WhatsApp task updates." + await deliveryNote(at),
      { ...d, options: [{ title: "Confirm reminder", action: "save" }, { title: "Change time", action: "change" }, discard] });
  }
  const activeReminders = async () => (await listReminders(db, actor)).filter(r => r.state === "scheduled" || r.state === "paused");
  async function list(page = 0, activeOnly = false, rowsForEdit?: Reminder[]): Promise<Reply> {
    const all = rowsForEdit ?? (activeOnly ? await activeReminders() : await listReminders(db, actor));
    if (activeOnly && !all.length) return { body: "No active reminders to change." };
    const rows = all.slice(page * 9, page * 9 + 9);
    // Asked to act on one reminder, and there is only this one.
    if (all.length === 1 && !choiceId && (manageOne.test(s) || changeTime.test(s))) on.push(all[0].id);
    const notice = s === "stop everything" ? "Nothing stopped yet. Select a reminder to cancel. Other tasks and alerts are separate.\n" : "";
    if (!rows.length) return { body: notice + "No reminders here. Try “Remind me in 2 minutes to drink water”." };
    const options: Option[] = rows.map((r, i) => ({ title: "Reminder " + (i + 1), description: r.text.slice(0, 60), action: "select", target: targetOf(r) }));
    if (all.length > page * 9 + rows.length) options.push({ title: "More reminders", action: "next" });
    return show(notice + "Your reminders\n" + rows.map((r,i) => (i+1) + ". " + describe({ ...r, text: r.text.slice(0, 46) }, now, zone).slice(0, 98)).join("\n") + "\nChoose a reminder or type Reminder 1.", { zone, options, page, activeOnly });
  }
  await db.execute("SAVEPOINT reminder_turn");
  try {
    const open = await current(db, input);
    const c = open?.confirmation;
    const d = c?.payload;
    const due = choiceId?.match(/^rt:due:(done|snooze|reschedule):([^:]+):(\d+)$/);
    if (!choiceId && start.test(s)) {
      if (/[.!?,;]\s*never\s*mind$/i.test(s)) return { body: "Nothing was saved." };
      if (unsafe.test(text)) return { body: "Leave out passwords, codes and card numbers. Nothing was saved." };
      if (/\bbefore\b.*\b(match|game|kickoff)\b/i.test(s)) return { body: "I need a verified kickoff time before I can schedule that. No reminder was saved." };
      const request = reminderRequest(text.replace(polite, "").replace(/^(please|abeg) /i, "").replace(/^remember to ask me/i, "remind me"), now, zone);
      if (request.needsDate) return askDate;
      if (!request.text && request.date && d?.text && !d.target) {
        request.text = d.text;
        on.push(c!.id);
      }
      return await review({ ...request, zone }, !!d?.text && !!d.when && !d.target);
    }
    const change = !choiceId && changeTime.exec(s);
    if (change) {
      if (d && d.page === undefined && !d.target) {
        on.push(c!.id);
        return { body: "You have a new reminder in review. Finish it or type Cancel before changing a saved reminder." };
      }
      const active = await activeReminders();
      const [r] = active;
      if (active.length !== 1 || r.state !== "scheduled" || r.repeat !== "once" ||
          (d?.target && (d.target.reminderId !== r.id || d.target.expectedVersion !== r.version))) return await list(0, true, active);
      const { when } = reminderRequest("in " + change[1] + " " + change[2], now, r.zone);
      return await review({ zone: r.zone, target: targetOf(r), text: r.text, when });
    }
    if (!choiceId && manage.test(s) && !(d && typed(d,s))) return await list();
    if (!choiceId && pending.test(s)) {
      if (!c || !d || d.page !== undefined || (d.text === undefined && !d.when && !d.date)) return { body: "No reminder is waiting for confirmation." };
      on.push(c.id);
      return render(c.displayedSummary, d, c.id);
    }
    if (!choiceId && memory.test(s) && !(s === "forget this" && c && d?.page === undefined && d?.options.some(o => o.action === "discard"))) {
      const reminders = (await listReminders(db, actor)).filter(r => r.state !== "done" && r.state !== "cancelled");
      if (s === "stop everything") return await list();
      const summary = reminders.length ? reminders.length + " current reminder(s). Type Show my reminders." : "No current reminders.";
      const review = c && d?.text ? " One reminder review is open. Type Forget this to discard it." : "";
      return { body: summary + review + " Type My activity for searches and other tasks. This excludes long-term profile preferences." };
    }
    const selected = choiceId ? d?.options.find((_, i) => choiceId === reviewChoiceId(c!.id, i)) : d && typed(d, s);
    const action = due ? (due[1] === "reschedule" ? "change" : due[1]) : !choiceId && s === "forget this" ? "discard" : selected?.action;
    // Words left at this point answer the open question. A tap does only when the button is its own.
    if (c && (selected || !choiceId)) on.push(c.id);
    if (!action && !choiceId && d) {
      if (!d.text && /^to /i.test(text)) return await review({ ...d, text: text.slice(3).trim() });
      if (d.text && !d.when && timeReply.test(s)) {
        const { target } = d;
        if (target && !(await listReminders(db, actor)).some(x => x.id === target.reminderId && x.version === target.expectedVersion)) return movedOn;
        const parsed = reminderRequest((d.date && /^(?:at |\d{1,2}\s*(?::|am|pm))/i.test(text) ? d.date + " " : "") + text, now, d.zone);
        if (parsed.needsDate) return askDate;
        if (parsed.text) return { body: "Please send just the new time, for example “tomorrow at 10am”." };
        return await review({ ...d, when: parsed.when, date: parsed.when ? parsed.date : parsed.date ?? d.date });
      }
    }
    if (!action || (!due && (!open || !d))) return stale;
    if (action === "save" && d?.when) {
      const dueAt = d.when.kind === "once" ? d.when.at : resolveNeoTaskWallTime(d.when.local, d.zone);
      if (Date.parse(dueAt) <= Date.parse(now)) return await show("That time has passed. What time should I use instead?",
        { ...d, when: undefined, options: [discard] });
    }
    const target = due ? { reminderId: due[2], expectedVersion: Number(due[3]) } : selected?.target ?? d?.target;
    if (target) on.push(target.reminderId);
    const r = target && (await listReminders(db, actor)).find(x => x.id === target.reminderId && x.version === target.expectedVersion);
    // Closing a question changes no reminder, so it still works when the reminder it was about has moved on.
    if (target && !r && action !== "discard") return stale;
    if (due && r?.nextDueAt && r.repeat !== "once" && Date.parse(r.nextDueAt) <= Date.parse(now)) return stale;
    if (action === "next") return await list((d?.page ?? 0) + 1, d?.activeOnly);
    if (action === "select" && r) {
      if (r.state === "done" || r.state === "cancelled") return { body: describe(r, now, zone) };
      return await show(describe(r, now, zone), { zone, target, options: [
        { title: "Done", action: "done" },
        ...(r.state === "paused" ? [] : [{ title: "Snooze 15 mins", action: "snooze" as const }]),
        { title: "Reschedule", action: "change" },
        r.state === "paused" ? { title: "Resume reminder", action: "resume" } : { title: "Pause reminder", action: "pause" },
        { title: "Cancel reminder", action: "cancel" },
      ] });
    }
    if (action === "change") return await review({ zone: r?.zone ?? d?.zone ?? zone, target, text: r?.text ?? d?.text, date: r && (due || !d?.when) ? repeatDate(r) : d?.date });
    if (action === "discard" && s === "forget this" && !choiceId) {
      await db.execute("DELETE FROM platform_pending_confirmations WHERE id=$1 AND domain='reminder-chat' AND actor_id=$2 AND status='awaiting_confirmation'", [c!.id, userId]);
      return { body: "Discarded this reminder review. Saved reminders are unchanged.", outcome: "cancelled" };
    }
    return await db.transaction(async tx => {
      const requestId = due ? eventId : open!.confirmation.id;
      if (!due) await claimDomainConfirmation(tx, registration, { ...bound, token: open!.token, confirmationEventId: eventId, now });
      let result: Reply;
      if (action === "discard") result = { body: "Review cancelled. No reminder was changed." };
      else if (action === "save" && d?.when && d.text) {
        const note = await deliveryNote(d.when.kind === "once" ? d.when.at : resolveNeoTaskWallTime(d.when.local, d.zone));
        const saved = target ? await rescheduleReminder(tx, actor, { ...target, when: d.when })
          : await createReminder(tx, actor, { requestId, text: d.text, when: d.when, zone: d.zone });
        if (!target) made.push(saved.id);
        const granted = await grantReminderPermission(tx, userId, { routeId, eventId });
        const acknowledgement = granted && !note && d.when.kind === "once" && saved.nextDueAt
          ? "Reminder saved for " + display(saved.nextDueAt, now, d.zone).replace(/^Today/, "today") + "."
          : "Reminder saved.\n" + describe(saved, now, d.zone) + (granted ? note : "\nTask notifications are stopped. No message will be sent.");
        result = { body: acknowledgement };
      } else if (target && r) {
        const args = { ...target, requestId };
        const changed = action === "snooze" ? await snoozeReminder(tx, actor, { ...args, minutes: 15 })
          : action === "cancel" ? await cancelReminder(tx, actor, args)
          : action === "done" ? await completeReminder(tx, actor, args)
          : action === "pause" ? await pauseReminder(tx, actor, args)
          : await resumeReminder(tx, actor, args);
        // Snoozing a repeating reminder makes a copy.
        if (changed.id !== target.reminderId) made.push(changed.id);
        let note = changed.nextDueAt ? await deliveryNote(changed.nextDueAt) : "";
        if (changed.nextDueAt && (action === "snooze" || action === "resume")) {
          while (!await syncNotificationInbox(tx, userId, context.phoneNumber));
          note = (await getNotificationPermission(tx, userId, "purpose", "task_updates"))?.granted
            ? note : "\nTask notifications are stopped. No message will be sent.";
        }
        result = { body: describe(changed, now, zone) + note };
      } else throw new NeoTaskError("invalid", "Incomplete reminder");
      if (!due) await completeDomainConfirmation(tx, registration, { tenantId, id: requestId, now, result: { action } });
      return { ...result, outcome: action === "discard" || action === "cancel" ? "cancelled" as const : "completed" as const };
    });
  } catch (error) {
    await db.execute("ROLLBACK TO SAVEPOINT reminder_turn");
    if (error instanceof PlatformDomainConfirmationError) return stale;
    if (error instanceof NeoTaskError) return error.code === "invalid" ? { body: "I couldn't schedule that. Please check the time and try again." } : stale;
    throw error;
  } finally {
    await db.execute("RELEASE SAVEPOINT reminder_turn");
  }
}
