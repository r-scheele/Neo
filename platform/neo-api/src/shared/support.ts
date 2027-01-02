import { randomBytes } from "node:crypto";

import { type AuditActor, insertAuditLogAsync } from "./audit";
import { completeSupportHandoffShadowGoal } from "./conversation-shadow";
import type { AppDatabase } from "./db";
import { createSortableId } from "./domain";
import { withoutBoundChoiceState, type ChatMetadata } from "./commerce-conversation-contracts";

export type SupportCaseSeverity = "low" | "normal" | "high" | "urgent";
export type SupportCaseStatus = "open" | "assigned" | "closed";
export type SupportCaseSource = "whatsapp" | "admin" | "system";
export type SupportAutomationScope = "none" | "subject" | "conversation";

export type SupportTranscriptCheckpoint = {
  firstMessageId?: string;
  lastMessageId?: string;
  messageCount: number;
  capturedAt: string;
};

export type SupportResumeState = {
  roleContext: string;
  currentIntent?: string;
  state: string;
  metadata?: unknown;
  stateVersion: number;
};

export type SupportCaseRecord = {
  id: string;
  reference: string;
  chatSessionId: string;
  requesterUserId: string;
  status: SupportCaseStatus;
  reason: string;
  severity: SupportCaseSeverity;
  source: SupportCaseSource;
  automationScope: SupportAutomationScope;
  slaDueAt: string;
  transcriptCheckpoint: SupportTranscriptCheckpoint;
  resumeState: SupportResumeState;
  openedMessageEventId?: string;
  lastMessageEventId?: string;
  assignedAdminUserId?: string;
  resolutionNotes?: string;
  createdAt: string;
  updatedAt: string;
  assignedAt?: string;
  closedAt?: string;
};

export type SupportCaseEventRecord = {
  id: string;
  supportCaseId: string;
  eventType: "opened" | "message_received" | "assigned" | "scope_changed" | "resumed";
  actorType: "user" | "admin" | "system";
  actorId: string;
  messageEventId?: string;
  idempotencyKey: string;
  details: unknown;
  createdAt: string;
};

export type SupportQueueMessage = {
  id: string;
  direction: "inbound" | "outbound";
  body?: string;
  createdAt: string;
};

export type SupportQueueItem = {
  supportCase: SupportCaseRecord;
  requesterPhone: string;
  messages: SupportQueueMessage[];
};

type SupportCaseRow = {
  id: string;
  case_reference: string;
  chat_session_id: string;
  requester_user_id: string;
  status: SupportCaseStatus;
  reason: string;
  severity: SupportCaseSeverity;
  source: SupportCaseSource;
  automation_scope: SupportAutomationScope;
  sla_due_at: string;
  transcript_checkpoint_json: string;
  resume_state_json: string;
  opened_message_event_id: string | null;
  last_message_event_id: string | null;
  assigned_admin_user_id: string | null;
  resolution_notes: string | null;
  created_at: string;
  updated_at: string;
  assigned_at: string | null;
  closed_at: string | null;
};

type SupportCaseEventRow = {
  id: string;
  support_case_id: string;
  event_type: SupportCaseEventRecord["eventType"];
  actor_type: SupportCaseEventRecord["actorType"];
  actor_id: string;
  message_event_id: string | null;
  idempotency_key: string;
  details_json: string;
  created_at: string;
};

type SessionRow = {
  id: string;
  user_id: string | null;
  role_context: string;
  current_intent: string | null;
  state: string;
  metadata_json: string | null;
  state_version: number;
  automation_status: "active" | "paused";
};

const SLA_MS: Record<SupportCaseSeverity, number> = {
  low: 24 * 60 * 60 * 1000,
  normal: 8 * 60 * 60 * 1000,
  high: 2 * 60 * 60 * 1000,
  urgent: 30 * 60 * 1000,
};

// Asking for a human is an act aimed at somebody who answers for Neo; a word such as "person" alone is not one. This small grammar
// joins who is asked for with the ways of asking. Anything doubtful is left to the planner, which reads any wording and language.
// Every repeat is bounded, so a long message of repeated words stays cheap to check.
const YOUR = "(?:your|ur|una|(?:the )?neo(?:'s)?)(?: own)?";
const DESK = "(?:(?:(?:customer|technical|tech) (?:care|service|support)|customer relations|support|help ?desk)(?: (?:department|desk|unit))?)";
const WORKER = "(?:human(?: being)?|staff member|person|agent|rep|representative|operator|officer|advis[eo]r|staff|team|colleague|worker|member|people|ppl|employee|specialist|admin)s?";
const REAL = "(?:(?:real|live|actual|proper|human|customer care|customer service|customer support|support|technical support) ){1,3}";
/** Where one of Neo's people is: "at Neo", "in your office", "on this chat". Any other place means somebody else. */
const AT_NEO = `(?:at|in|into|from|for|of|on|with|behind) (?:${YOUR}|(?:the )?(?:neo|${DESK}|other end)|(?:this|the) (?:chat|app|conversation))\\b`;
/** A human, whoever they work for: "a real person", "a live agent". */
const HUMAN = `(?:(?:(?:an?|any|one|some|the) ){0,2}(?:${REAL}${WORKER}|human being|human))`;
/** Plainly one of Neo's people: "customer care", "your supervisor", "someone from your team". */
const NEO_STAFF = `(?:(?:(?:an?|any|one|some|the|${YOUR}) ){0,3}(?:customer (?:care|service|support)(?: ${WORKER})?|(?:live|human) support|(?:someone|somebody|anyone|anybody|one|${WORKER}|(?:duty )?(?:manager|supervisor)) (?:${AT_NEO}(?: ${DESK})?(?: (?:${WORKER}|office|side|end|company|department))?|of yours))|(?:an? (?:${REAL})?)?${YOUR} (?:${REAL})?(?:(?:${DESK}|duty|service|senior|complaints?|customer relations) )?(?:${WORKER}|manager|supervisor|boss|oga|service desk|complaints? (?:department|desk|unit|team))|neo support)`;
const NEO_PERSON = `(?:${NEO_STAFF}|${HUMAN})`;
/** What it is about, when that is Neo's to settle: "this", "my order". */
const ABOUT = "(?:(?:this|it)(?= ?(?:$|[^a-z0-9 ']|(?:please|pls|abeg|now|and|because)\\b))|(?:this|my) (?:order|issue|account|refund|payment|complaint|delivery|problem|case|chat|matter|complaint)\\b)";
/** Enough once the act is talking: "a person", "someone", "an agent", "support". */
const ANYBODY = `(?:${NEO_PERSON}|(?:an? |any |one )?(?:person|(?:agent|representative|rep|operator)(?! about))|someone|somebody(?! about (?!${ABOUT}|the\\b))|anyone|anybody|(?:(?:the|${YOUR}) ){0,2}${DESK})`;
const POLITE = "(?: (?:please|pls|plz|abeg|biko|jare|now|o+)){0,4}";
/** Somebody who can help or talk, and nothing more: "who can help me", not "who can fix my sink". */
const WHO_HELPS = "(?:(?:who|that|wey) )?(?:i )?(?:can|could|will|fit|go) (?:(?:follow|really) )?(?:help|assist|answer|attend to|talk|speak|chat|yarn|join|reply|respond)(?: (?:to|with))?(?: (?:me|us))?(?= ?(?:$|[^a-z0-9 ']|(?:please|pls|abeg|now|right|directly|here|today|instead)\\b))";
/** What the somebody is wanted for, and nothing more: "to help me", "to call me now", not "to help me rent a flat". */
const TO_HELP = `to (?:help|assist|attend to|take over|talk|speak|chat|call|ring|message|contact|answer|reply|respond|look into|sort|resolve)(?: (?:to|with))?(?: (?:me|us|this|it))?(?= ?(?:$|[^a-z0-9 ']|(?:please|pls|abeg|now|here|today|instead|asap|out|because|and)\\b|(?:with|about|for) ${ABOUT}))`;
/** What may follow somebody asked for. Anything else makes it a thing ("human hair") or another person ("a person I like"). */
const AFTER = `$|[^a-z0-9 ']|${AT_NEO}|${WHO_HELPS}|${TO_HELP}|(?:who|that|wey) (?:dey )?works? (?:for|at) (?:neo|una)|in (?:english|hausa|igbo|yoruba|pidgin)|(?:please|pls|plz|abeg|biko|jare|jor|o+|sir|ma|now|right now|(?:in |on )?here|there|today|directly|immediately|urgently|instead|asap)\\b(?! (?:to|in|for|now|tomorrow)\\b)|(?:available|not|urgent|this is|it'?s|it is|talk|yarn|chat|because (?:you|neo)|before (?:i|you)|online|on the line|come|i (?:can|could) (?:talk|speak|chat|explain))\\b|for an? (?:response|reply)\\b|for (?:help|goodness|god)\\b|(?:about|regarding|for|on) ${ABOUT}`;
/** Enough for "I need a human": a longer reason may be about other work, as in "because my maid left". */
const HUMAN_END = `(?= ?(?:${AFTER}))`;
const END = `(?= ?(?:${AFTER}|(?:about|regarding)\\b(?![^.!?;]* (?:at|with|from|in) (?!neo\\b|my\\b|your\\b|this\\b|the (?:app|chat)\\b))|(?:because|so|before|and|or|i|make|by)\\b))(?! i (?!have|am|was|need|want|paid)\\w+)`;
/** Neo's own people may be wanted in more ways: "your team on WhatsApp", "your staff for a reply". */
const STAFF_END = `(?:(?= (?:(?:on|via) whatsapp|privately|right away|quickly|to (?:step in|reply|respond|walk me|check|review|look (?:into|at)|explain|follow up)|on this)\\b)|${END})`;
const ASK_FOR = "(?:(?:send|give|show|share|drop)(?: me| us)?|need|nid|want|what(?:'s|s| is| be)|wetin (?:be|is|na)|(?:may|can|could) i (?:have|get))";
const CONTACT = "(?:phone|number|numba|line|e-?mail|contact)s?(?: address| details)?";
const NOT_ELSEWHERE = "(?! (?:at|in|from|for|of|on) (?!neo\\b))";
const CONTACT_END = "(?= ?(?:$|[^a-z0-9 ']|(?:please|pls|abeg|now|here|so|to|for|i|and|or|on|o+)\\b))";
const CALL = "(?:call|ring|phone|flash|message|contact|reach|reply|respond|answer|attend|take|handle|review|speak|talk|chat|join|enter|get back|pick up|step in|reach out to|look into|give)";
const MATTER = "(?:chat|conversation|matter|issue|case|complaint|problem|question|enquiry)";
/** What comes before an act when it is asked for: a new sentence, "please", "let me", "can I", "I want to". Also a question about the way
 *  there: "is there a number to". Past events have none of these. */
const START = "(?:^|[^a-z0-9' ] ?|\\b(?:and|but|so|then|just|please|pls|abeg|biko|kindly|now|neo|ok|okay|hi|hello|or|oya) )";
const ASKED = `(?<=${START}|\\b(?:let|make) (?:me|i|us|we|una) |\\bi fit |\\b(?:can|could|may|might|shall|will|would|do|fit|won't|can't) (?:i|you|u|we|una|neo)(?: (?:get to|go|fit|even|just|please|kindly))? |\\b(?:want|wan|wanna|need|prefer|like|love|possible|trying|demand|rather|wish|way|mind|help me|chance i could)(?: (?:you|una|u))?(?: to)? |\\b(?:where|how(?! many| long| much| often)|which|is there|(?:give|send) me|(?:may|can|could) i (?:have|get)|i fit get)\\b[^.!?;]{0,60} )`;
const I_WANT = `(?<=${START}|\\b(?:i|we|i'd|i'll|i would|really|still|only) )(?:want|wan|need|prefer|(?<=(?:i'd|would) )like|mean|asked for|dey find)(?: help from)?`;
const SUPPORT_REQUESTS = [
  // Talk to them, or be handed to them.
  `${ASKED}(?:speak|talk|chat|yarn|discuss|complain|explain|deal|continue|finish|get through|live chat|(?:lodge|make|file|raise|leave) (?:a|my) complaint|open a ticket|(?:have|get) a (?:word|chat|call)|(?:arrange|book|schedule) a (?:call|chat))(?: (?:it|this|that|through|directly|privately)){0,2} (?:to|with) ${ANYBODY}\\b${END}`,
  `${ASKED}(?:get|connect|connecting|transfer|forward|escalate|pass|hand|put|switch|link|take|carry|give|report|send|raise|hand) (?:me|us|(?:my|this|the) ${MATTER})(?: (?:over|through|directly|go|in touch)){0,2} (?:to|with|meet) (?:(?:${NEO_STAFF}|(?:(?:the|${YOUR}) ){0,2}${DESK})\\b${STAFF_END}|${ANYBODY}\\b${HUMAN_END})`,
  `${ASKED}(?:connect|transfer|forward|escalate|pass|hand|put|take|report|raise|get)(?: (?:it|this|that|over|through|directly|in touch)){0,3} to (?:${NEO_PERSON}|(?:${YOUR} )?${DESK})\\b${END}`,
  `\\b(?:follow ${ANYBODY} (?:talk|yarn|chat)|na ${NEO_PERSON} i (?:wan|want|need))\\b`,
  // Get, want or look for them.
  `(?:${I_WANT}|una get|${ASKED}(?:get|get me|give me|bring|put|find|send me|ask for|contact|reach|call|see|meet)) (?:${NEO_STAFF}\\b${STAFF_END}|${HUMAN}\\b${HUMAN_END})`,
  `\\b(?:is there|are there|any|do you have) (?:no )?${NEO_PERSON} (?:available|there|here|around|on duty|(?:online|i (?:can|could|fit) (?:talk|speak|chat)(?: this through)?(?: (?:to|with))?)${HUMAN_END}|${WHO_HELPS}|to (?:talk|speak|help|chat))`,
  `(?:${I_WANT}|${ASKED}(?:get me|give me|contact|reach)) (?:a )?(?:person|rep|representative)\\b${HUMAN_END}(?! ?, (?!not\\b))`,
  // Have them call, answer or take over.
  `\\b(?:let|make|can|could|may|ask|tell|get|have|want|need|like|prefer|(?:arrange|possible|like) for) (?:${NEO_PERSON}|(?<=\\b(?:get|have|let|want|need) )an? (?:supervisor|manager)) (?:${AT_NEO} )?(?:to |make (?:dem|them) |please |kindly )?${CALL}(?: (?:out|back|over|up|to|with|into|in)){0,2} (?:me|us|here|instead|my (?:\\w+ )?${MATTER}|this(?= (?:${MATTER}|decision|for me|and|now|please|pls|abeg)\\b| ?(?:$|[^a-z0-9 '])))\\b|\\b(?:let|make|have|get) ${NEO_PERSON} (?:to )?(?:take over|step in)(?= ?(?:$|[^a-z0-9 ']|(?:here|now|from here|please|pls|abeg|this|the chat)\\b))`,
  `\\b${NEO_STAFF} (?:should|must|needs? to) (?:\\w+ )?${CALL} (?:me|us)\\b(?! (?:when|once|if|after)\\b)`,
  // Ask for their number or address.
  `\\b${ASK_FOR} (?:(?:the|a|${YOUR}) ){0,2}${DESK} (?:${WORKER} )?${CONTACT}\\b${NOT_ELSEWHERE}${CONTACT_END}`,
  `\\b${ASK_FOR} (?:(?:the|a|any) )?(?:\\w+ )?${CONTACT} (?:for|of|to reach) (?:${YOUR} |the ){1,2}(?:${DESK}|${WORKER})\\b${NOT_ELSEWHERE}`,
  // Call on them by name.
  `^(?:(?:hi|hello|please|abeg) ){0,2}neo (?:team|staff|${DESK}),? (?:(?:please|pls|abeg) )?(?:answer|help|reply|respond|attend|come (?:and|to|in|here|help))\\b`,
  // Or the words alone: "customer care please", "Real person. Not bot." With a question mark they may ask what Neo is.
  `(?:^|[.!?] )(?:(?:hi|hello|please|pls|abeg|neo|an?) ){0,3}(?:(?:${REAL}${WORKER}|human being|staff member)${POLITE}|(?:operator|representative) (?:please|pls|abeg))(?= ?(?:$|[^a-z0-9 ',?]|, not))`,
  `^(?:(?:hi|hello|please|pls|abeg|neo|the|${YOUR}) ){0,3}(?:human|(?:(?:contact|call|reach) )?${DESK}(?: ${CONTACT})?|operator|representative)${POLITE}[^a-z0-9?]*$`,
].map((pattern) => new RegExp(pattern, "g"));
/** What just before the act shows it is refused, only possible, a reminder, or somebody else's: "I don't want to", "if I need to",
 *  "remind me to", "my brother asked to". Words after a colon or an opening quote may be quoted, so the planner reads those. */
const NOT_ASKED = new RegExp([
  `[:"\u201c\u2018]|(?:^| )'`,
  `\\b(?:how|why|where|which|what|who)\\b.* did\\b|^ ?so i (?:can|could) |^ ?suppose `,
  `\\b(?:remind|already|told|if|when|whenever|unless|might|no longer|(?:he|she|they|who|that) (?:let|made|helped) (?:me|us))\\b`,
  `\\b(?:am i|are we|(?:(?<!how )(?:do|must|would)|should) i(?: (?:need|have|want|wish) to)?|i will|i'll|had to|did you|stop|takes? to|better to|asks to|\\bhow (?:do|can|would|to) (?:i |you )?(?:ask|say)(?: to)?|asking (?!to\\b).*) $`,
  `\\b(?:(?:don|didn|doesn|wouldn|needn)'?t|do not|did not|does not|never|not|no|without)(?: (?:want|wan|need|wish|think|say|i|ask|asking|trying|like|have|having|going|to|let|your|for|you|u|una|neo|anybody|anyone)){0,6} $`,
  `\\b(?:don'?t|do not)\\b.* (?:or|and) $`,
  `\\b(?:my|our|his|her|their|a) \\w+ (?:asked|wants|wanted|told|said)\\b`,
  `\\b(?:he|she|they|people|customers|buyers|sellers|users)(?: \\w+)?(?: to)? $`,
  `\\b(?:him|her|them)(?: to)? $`,
].join("|"));

/** An unmistakable request to reach a human or support. Every other wording is left to the planner. */
export function isHumanSupportRequest(body: string | undefined): boolean {
  const text = (body ?? "").toLowerCase().replaceAll("\u2019", "'").replaceAll(/\s+/g, " ").trim();
  return SUPPORT_REQUESTS.some((pattern) => [...text.matchAll(pattern)].some(({ index }) =>
    !NOT_ASKED.test(text.slice(0, index).split(/[.,!?;]/).at(-1)!)));
}

export function supportSlaDueAt(severity: SupportCaseSeverity, now = new Date()): string {
  return new Date(now.getTime() + SLA_MS[severity]).toISOString();
}

export async function openSupportCase(
  db: AppDatabase,
  input: {
    chatSessionId: string;
    requesterUserId: string;
    reason: string;
    severity?: SupportCaseSeverity;
    source?: SupportCaseSource;
    automationScope?: SupportAutomationScope;
    messageEventId?: string;
    now?: string;
  },
): Promise<{ supportCase: SupportCaseRecord; duplicate: boolean }> {
  const reason = required(input.reason, "Support reason");
  const severity = input.severity ?? "normal";
  const source = input.source ?? "whatsapp";
  const requestedAutomationScope = input.automationScope ?? "conversation";
  const now = input.now ?? new Date().toISOString();

  return await db.withAdvisoryLock(`support-session:${input.chatSessionId}`, async () => await db.transaction(async (transaction) => {
    const session = await getSession(transaction, input.chatSessionId);
    if (session.user_id && session.user_id !== input.requesterUserId) {
      throw new Error("This support case must belong to the conversation user.");
    }

    const existing = await openSupportCaseForSession(transaction, session.id);
    if (existing) {
      const automationScope = broaderAutomationScope(existing.automationScope, requestedAutomationScope);
      if (input.messageEventId) {
        await recordSupportCaseMessage(transaction, {
          supportCaseId: existing.id,
          actorUserId: input.requesterUserId,
          messageEventId: input.messageEventId,
          now,
        });
      }
      if (automationScope !== existing.automationScope) {
        await transaction.execute(
          "UPDATE support_cases SET automation_scope = $1, updated_at = $2 WHERE id = $3 AND status IN ('open', 'assigned')",
          [automationScope, now, existing.id],
        );
        await insertSupportCaseEvent(transaction, {
          supportCaseId: existing.id,
          eventType: "scope_changed",
          actorType: source === "system" ? "system" : "user",
          actorId: input.requesterUserId,
          idempotencyKey: `support:${existing.id}:scope:${automationScope}`,
          details: { before: existing.automationScope, after: automationScope },
          now,
        });
        await insertAuditLogAsync(transaction, {
          actor: { actorType: source === "system" ? "system" : "user", actorId: input.requesterUserId },
          action: "support_case.scope_changed",
          entityType: "support_case",
          entityId: existing.id,
          before: { automationScope: existing.automationScope },
          after: { automationScope },
        });
      }
      await transaction.execute(
        "UPDATE chat_sessions SET automation_status = $1 WHERE id = $2",
        [automationStatusForScope(automationScope), session.id],
      );
      return { supportCase: await getSupportCase(transaction, existing.id), duplicate: true };
    }

    const transcriptCheckpoint = await buildTranscriptCheckpoint(transaction, session.id, now);
    const resumeState: SupportResumeState = {
      roleContext: session.role_context,
      currentIntent: session.current_intent ?? undefined,
      state: session.state,
      metadata: withoutBoundChoiceState(parseOptionalJson(session.metadata_json) as ChatMetadata | undefined),
      stateVersion: session.state_version,
    };
    const id = createSortableId(new Date(now));
    const reference = `NEO-SUP-${randomBytes(5).toString("hex").toUpperCase()}`;
    const inserted = await transaction.execute(
      `INSERT INTO support_cases (
        id, case_reference, chat_session_id, requester_user_id, status, reason, severity, source,
        automation_scope, sla_due_at, transcript_checkpoint_json, resume_state_json, opened_message_event_id,
        last_message_event_id, assigned_admin_user_id, resolution_notes, created_at, updated_at,
        assigned_at, closed_at
      ) VALUES ($1, $2, $3, $4, 'open', $5, $6, $7, $8, $9, $10, $11, $12, $13, NULL, NULL, $14, $15, NULL, NULL)
      ON CONFLICT DO NOTHING`,
      [id, reference, session.id, input.requesterUserId, reason, severity, source, requestedAutomationScope,
      supportSlaDueAt(severity, new Date(now)), JSON.stringify(transcriptCheckpoint), JSON.stringify(resumeState),
      input.messageEventId ?? null, input.messageEventId ?? transcriptCheckpoint.lastMessageId ?? null, now, now],
    );
    if (inserted.changes !== 1) {
      const duplicate = await openSupportCaseForSession(transaction, session.id);
      if (duplicate) return { supportCase: duplicate, duplicate: true };
      throw new Error("Support case could not be opened.");
    }

    await transaction.execute(
      "UPDATE chat_sessions SET user_id = COALESCE(user_id, $1), automation_status = $2 WHERE id = $3",
      [input.requesterUserId, automationStatusForScope(requestedAutomationScope), session.id],
    );
    const supportCase = await getSupportCase(transaction, id);
    await insertSupportCaseEvent(transaction, {
      supportCaseId: id,
      eventType: "opened",
      actorType: "user",
      actorId: input.requesterUserId,
      messageEventId: input.messageEventId,
      idempotencyKey: `support:${id}:opened`,
      details: { reason, severity, source, automationScope: requestedAutomationScope, transcriptCheckpoint, resumeState },
      now,
    });
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "user", actorId: input.requesterUserId },
      action: "support_case.opened",
      entityType: "support_case",
      entityId: id,
      before: null,
      after: supportCase,
    });
    return { supportCase, duplicate: false };
  }));
}

export async function recordSupportCaseMessage(
  db: AppDatabase,
  input: { supportCaseId: string; actorUserId: string; messageEventId: string; now?: string },
): Promise<SupportCaseRecord> {
  const now = input.now ?? new Date().toISOString();
  const supportCase = await getSupportCase(db, input.supportCaseId);
  if (supportCase.requesterUserId !== input.actorUserId) throw new Error("This message does not belong to the support case requester.");
  if (supportCase.status === "closed") throw new Error("This support case is already closed.");

  const message = await db.queryOne<{ chat_session_id: string }>("SELECT chat_session_id FROM message_events WHERE id = $1", [input.messageEventId]);
  if (!message || message.chat_session_id !== supportCase.chatSessionId) throw new Error("This message does not belong to the support conversation.");
  const checkpoint = await buildTranscriptCheckpoint(db, supportCase.chatSessionId, now);
  await db.execute(
    "UPDATE support_cases SET transcript_checkpoint_json = $1, last_message_event_id = $2, updated_at = $3 WHERE id = $4 AND status IN ('open', 'assigned')",
    [JSON.stringify(checkpoint), input.messageEventId, now, supportCase.id],
  );
  await insertSupportCaseEvent(db, {
    supportCaseId: supportCase.id,
    eventType: "message_received",
    actorType: "user",
    actorId: input.actorUserId,
    messageEventId: input.messageEventId,
    idempotencyKey: `support:${supportCase.id}:message:${input.messageEventId}`,
    details: { transcriptCheckpoint: checkpoint },
    now,
  });
  return await getSupportCase(db, supportCase.id);
}

export async function assignSupportCase(
  db: AppDatabase,
  input: { supportCaseId: string; adminUserId: string; actor: AuditActor; now?: string },
): Promise<SupportCaseRecord> {
  if (input.actor.actorType !== "admin" || input.actor.actorId !== input.adminUserId) throw new Error("Only the assigned admin can claim a support case.");
  const now = input.now ?? new Date().toISOString();
  return await db.withAdvisoryLock(`support-case:${input.supportCaseId}`, async () => await db.transaction(async (transaction) => {
    const before = await getSupportCase(transaction, input.supportCaseId);
    if (before.status === "closed") throw new Error("This support case is already closed.");
    if (before.assignedAdminUserId && before.assignedAdminUserId !== input.adminUserId) throw new Error("This support case is already owned by another admin.");
    if (before.status === "assigned") return before;
    const changed = await transaction.execute(
      "UPDATE support_cases SET status = 'assigned', assigned_admin_user_id = $1, assigned_at = $2, updated_at = $3 WHERE id = $4 AND status = 'open' AND assigned_admin_user_id IS NULL",
      [input.adminUserId, now, now, before.id],
    );
    if (changed.changes !== 1) throw new Error("Support case ownership changed; reload and try again.");
    const after = await getSupportCase(transaction, before.id);
    await insertSupportCaseEvent(transaction, {
      supportCaseId: after.id,
      eventType: "assigned",
      actorType: "admin",
      actorId: input.adminUserId,
      idempotencyKey: `support:${after.id}:assigned:${input.adminUserId}`,
      details: { assignedAdminUserId: input.adminUserId },
      now,
    });
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "support_case.assigned", entityType: "support_case", entityId: after.id, before, after });
    return after;
  }));
}

export async function resumeSupportCase(
  db: AppDatabase,
  input: { supportCaseId: string; adminUserId: string; actor: AuditActor; notes: string; now?: string },
): Promise<SupportCaseRecord> {
  if (input.actor.actorType !== "admin" || input.actor.actorId !== input.adminUserId) throw new Error("Only an admin can resume automation.");
  const notes = required(input.notes, "Resolution notes");
  const now = input.now ?? new Date().toISOString();
  return await db.withAdvisoryLock(`support-case:${input.supportCaseId}`, async () => await db.transaction(async (transaction) => {
    const before = await getSupportCase(transaction, input.supportCaseId);
    if (before.status === "closed") throw new Error("This support case is already closed.");
    if (before.status !== "assigned" || before.assignedAdminUserId !== input.adminUserId) {
      throw new Error("Claim this support case before resuming automation.");
    }
    const changed = await transaction.execute(
      "UPDATE support_cases SET status = 'closed', resolution_notes = $1, closed_at = $2, updated_at = $3 WHERE id = $4 AND status = 'assigned' AND assigned_admin_user_id = $5",
      [notes, now, now, before.id, input.adminUserId],
    );
    if (changed.changes !== 1) throw new Error("Support case changed; reload and try again.");
    await transaction.execute(
      `UPDATE support_case_subjects
       SET status = 'resolved', resolved_at = $1, updated_at = $2
       WHERE support_case_id = $3 AND status = 'pending'`,
      [now, now, before.id],
    );
    const blockingOpen = await transaction.queryOne<{ id: string }>(
      "SELECT id FROM support_cases WHERE chat_session_id = $1 AND status IN ('open', 'assigned') AND automation_scope = 'conversation' LIMIT 1",
      [before.chatSessionId],
    );
    if (!blockingOpen) {
      await transaction.execute("UPDATE chat_sessions SET automation_status = 'active' WHERE id = $1", [before.chatSessionId]);
    }
    const stillOpen = await transaction.queryOne<{ id: string }>(
      "SELECT id FROM support_cases WHERE chat_session_id = $1 AND status IN ('open', 'assigned') LIMIT 1",
      [before.chatSessionId],
    );
    if (!stillOpen) {
      await completeSupportHandoffShadowGoal(transaction, { chatSessionId: before.chatSessionId, now });
    }
    const after = await getSupportCase(transaction, before.id);
    await insertSupportCaseEvent(transaction, {
      supportCaseId: after.id,
      eventType: "resumed",
      actorType: "admin",
      actorId: input.adminUserId,
      idempotencyKey: `support:${after.id}:resumed`,
      details: { notes, resumeState: after.resumeState },
      now,
    });
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "support_case.resumed", entityType: "support_case", entityId: after.id, before, after });
    return after;
  }));
}

export async function openSupportCaseForSession(db: AppDatabase, chatSessionId: string): Promise<SupportCaseRecord | undefined> {
  const row = await db.queryOne<SupportCaseRow>(
    "SELECT * FROM support_cases WHERE chat_session_id = $1 AND status IN ('open', 'assigned') ORDER BY created_at DESC, id DESC LIMIT 1",
    [chatSessionId],
  );
  return row ? mapSupportCase(row) : undefined;
}

export async function supportCasesForQueue(db: AppDatabase): Promise<SupportCaseRecord[]> {
  const rows = await db.query<SupportCaseRow>(
    `SELECT * FROM support_cases
     ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'assigned' THEN 1 ELSE 2 END,
       CASE severity WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
       sla_due_at ASC, created_at ASC, id ASC
     LIMIT 100`,
  );
  return rows.map(mapSupportCase);
}

export async function supportQueueItems(db: AppDatabase): Promise<SupportQueueItem[]> {
  const items: SupportQueueItem[] = [];
  for (const supportCase of await supportCasesForQueue(db)) {
    const requester = await db.queryOne<{ phone_number: string }>("SELECT phone_number FROM users WHERE id = $1", [supportCase.requesterUserId]);
    if (!requester) throw new Error(`Support requester not found: ${supportCase.requesterUserId}`);
    const rows = await db.query<{ id: string; direction: "inbound" | "outbound"; body: string | null; created_at: string }>(
      `SELECT id, direction, body, created_at FROM message_events
       WHERE chat_session_id = $1 AND created_at <= $2
       ORDER BY created_at DESC, id DESC LIMIT 20`,
      [supportCase.chatSessionId, supportCase.transcriptCheckpoint.capturedAt],
    );
    items.push({
      supportCase,
      requesterPhone: requester.phone_number,
      messages: rows.reverse().map((row) => ({ id: row.id, direction: row.direction, body: row.body ?? undefined, createdAt: row.created_at })),
    });
  }
  return items;
}

export async function getSupportCase(db: AppDatabase, id: string): Promise<SupportCaseRecord> {
  const row = await db.queryOne<SupportCaseRow>("SELECT * FROM support_cases WHERE id = $1", [id]);
  if (!row) throw new Error(`Support case not found: ${id}`);
  return mapSupportCase(row);
}

export async function supportCaseEvents(db: AppDatabase, supportCaseId: string): Promise<SupportCaseEventRecord[]> {
  const rows = await db.query<SupportCaseEventRow>("SELECT * FROM support_case_events WHERE support_case_id = $1 ORDER BY created_at ASC, id ASC", [supportCaseId]);
  return rows.map((row) => ({
    id: row.id,
    supportCaseId: row.support_case_id,
    eventType: row.event_type,
    actorType: row.actor_type,
    actorId: row.actor_id,
    messageEventId: row.message_event_id ?? undefined,
    idempotencyKey: row.idempotency_key,
    details: JSON.parse(row.details_json) as unknown,
    createdAt: row.created_at,
  }));
}

async function insertSupportCaseEvent(
  db: AppDatabase,
  input: Omit<SupportCaseEventRecord, "id" | "createdAt"> & { now: string },
): Promise<void> {
  await db.execute(
    `INSERT INTO support_case_events (id, support_case_id, event_type, actor_type, actor_id, message_event_id, idempotency_key, details_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT DO NOTHING`,
    [createSortableId(new Date(input.now)), input.supportCaseId, input.eventType, input.actorType, input.actorId,
    input.messageEventId ?? null, input.idempotencyKey, JSON.stringify(input.details), input.now],
  );
}

async function getSession(db: AppDatabase, id: string): Promise<SessionRow> {
  const row = await db.queryOne<SessionRow>("SELECT * FROM chat_sessions WHERE id = $1", [id]);
  if (!row) throw new Error(`Chat session not found: ${id}`);
  return row;
}

async function buildTranscriptCheckpoint(db: AppDatabase, chatSessionId: string, capturedAt: string): Promise<SupportTranscriptCheckpoint> {
  const row = await db.queryOne<{ first_message_id: string | null; last_message_id: string | null; message_count: number }>(
    `SELECT
      (SELECT id FROM message_events WHERE chat_session_id = $1 ORDER BY created_at ASC, id ASC LIMIT 1) AS first_message_id,
      (SELECT id FROM message_events WHERE chat_session_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1) AS last_message_id,
      COUNT(*) AS message_count
     FROM message_events WHERE chat_session_id = $3`,
    [chatSessionId, chatSessionId, chatSessionId],
  );
  return {
    firstMessageId: row?.first_message_id ?? undefined,
    lastMessageId: row?.last_message_id ?? undefined,
    messageCount: row?.message_count ?? 0,
    capturedAt,
  };
}

function mapSupportCase(row: SupportCaseRow): SupportCaseRecord {
  return {
    id: row.id,
    reference: row.case_reference,
    chatSessionId: row.chat_session_id,
    requesterUserId: row.requester_user_id,
    status: row.status,
    reason: row.reason,
    severity: row.severity,
    source: row.source,
    automationScope: row.automation_scope,
    slaDueAt: row.sla_due_at,
    transcriptCheckpoint: JSON.parse(row.transcript_checkpoint_json) as SupportTranscriptCheckpoint,
    resumeState: JSON.parse(row.resume_state_json) as SupportResumeState,
    openedMessageEventId: row.opened_message_event_id ?? undefined,
    lastMessageEventId: row.last_message_event_id ?? undefined,
    assignedAdminUserId: row.assigned_admin_user_id ?? undefined,
    resolutionNotes: row.resolution_notes ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    assignedAt: row.assigned_at ?? undefined,
    closedAt: row.closed_at ?? undefined,
  };
}

function parseOptionalJson(value: string | null): unknown {
  return value ? JSON.parse(value) as unknown : undefined;
}

function required(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label} is required.`);
  return trimmed;
}

function broaderAutomationScope(left: SupportAutomationScope, right: SupportAutomationScope): SupportAutomationScope {
  const rank: Record<SupportAutomationScope, number> = { none: 0, subject: 1, conversation: 2 };
  return rank[right] > rank[left] ? right : left;
}

function automationStatusForScope(scope: SupportAutomationScope): SessionRow["automation_status"] {
  return scope === "conversation" ? "paused" : "active";
}
