import { splitPreferenceRequest } from "../../../platform/neo-api/src/neo-core/assistant-preferences";
import type { ConversationHistory } from "../../../platform/neo-api/src/shared/conversation-about-neo";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { withinDeadline } from "../../../platform/neo-api/src/shared/deadline";
import { modelTokens } from "../../../platform/neo-api/src/shared/model-tokens";
import { isWithheldMessage } from "../../../platform/neo-api/src/shared/secret-redaction";

/** How much of a chat one model call may carry. A call may hold 200,000 tokens; the rest is for instructions, the message and tool results. */
export const HISTORY_TOKEN_CEILING = 160_000;
const PAGE = 500;
/** How long reading a chat may take. It takes well under 100 ms even for 50,000 messages. */
const READ_MS = 2_000;
/** What a second try gets when a model call with the whole chat failed. */
const RETRY_MESSAGES = 30, RETRY_TOKENS = 10_000;

/** One message's share of a request, with the JSON around it. */
export const messageTokens = (text: string) => modelTokens(`{"from":"person","text":${JSON.stringify(text)}},`);
/** What a decision record keeps about the history a model was given: its size, never its words. */
export const historySize = (history: ConversationHistory | undefined) => ({
  messages: history?.recent.length ?? 0, tokens: history?.recent.reduce((sum, { text }) => sum + messageTokens(text), 0) ?? 0, ...(history?.olderLeftOut ? { olderLeftOut: true } : {}),
});
/** The latest messages only, for a second try that has to be quick. The model is told older ones were left out. */
export const latestHistory = (history: ConversationHistory): ConversationHistory | undefined => {
  let tokens = 0, from = history.recent.length;
  while (from > 0 && history.recent.length - from < RETRY_MESSAGES && (tokens += messageTokens(history.recent[from - 1]!.text)) <= RETRY_TOKENS) from -= 1;
  return from ? { recent: history.recent.slice(from), olderLeftOut: true } : undefined;
};

/**
 * Plans with the whole chat, in `limitMs` at most. When that fails, or has not answered after `slowMs`, the latest messages are tried
 * beside it and the first answer is used. Whatever is still running is then stopped. A chat short enough to be sent whole gets one try.
 */
export async function withShorterTry<T>(history: ConversationHistory | undefined, attempt: (history: ConversationHistory | undefined, signal: AbortSignal) => Promise<T>, limitMs: number, slowMs = limitMs / 2): Promise<T> {
  return withinDeadline((signal) => {
    const shorter = history && latestHistory(history);
    const whole = attempt(history, signal);
    return shorter ? withinDeadline(() => whole, slowMs).catch(() => Promise.any([whole, attempt(shorter, signal)])) : whole;
  }, limitMs);
}

/**
 * Everything said in this person's chat since their account was made, oldest first. Only the newest part is read when the chat is
 * larger than one model call can carry. Undefined when the chat is not theirs, their account is not active, or nothing was said.
 *
 * PostgreSQL ends a slow read itself: a turn holds one connection, so a query left running would keep the reply waiting. The read is
 * rolled back, never committed: after a lost connection the worker retries a message only while its turn has saved nothing.
 */
export async function readConversationHistory(db: AppDatabase, chatSessionId: string, phoneNumber: string, ceiling = HISTORY_TOKEN_CEILING): Promise<ConversationHistory | undefined> {
  const done = new Error("The chat was read."), endsAt = performance.now() + READ_MS;
  let history: ConversationHistory | undefined;
  await db.transaction(async (tx) => {
    history = await readMessages(tx, chatSessionId, phoneNumber, ceiling, async () => {
      await tx.execute(`SET LOCAL statement_timeout = ${Math.max(1, Math.ceil(endsAt - performance.now()))}`);
    });
    throw done;
  }, { requireTopLevel: true }).catch((error) => { if (error !== done) throw error; });
  return history;
}

async function readMessages(db: AppDatabase, chatSessionId: string, phoneNumber: string, ceiling: number, beforeQuery: () => Promise<void>): Promise<ConversationHistory | undefined> {
  await beforeQuery();
  const owner = await db.queryOne<{ created_at: string }>(
    `SELECT users.created_at FROM chat_sessions JOIN users ON users.id = chat_sessions.user_id
     WHERE chat_sessions.id = $1 AND users.phone_number = $2 AND users.identity_state = 'active'`,
    [chatSessionId, phoneNumber],
  );
  if (!owner) return undefined;
  // Messages kept from before this account, such as under a legal hold, belong to nobody now. An account is stamped with the time
  // of its first message, so nothing older is its own. Accounts stamped before this rule came a moment later, and that one message of theirs is not read.
  type Row = { id: string; direction: string; body: string; created_at: string };
  const newest: Row[] = [];
  // Neo's replies carry their message's timestamp and no other link to it. So when a message is hidden from models, every reply
  // of that moment is hidden too, even one that answered another message.
  const hidden = new Set<string>();
  let tokens = 0, olderLeftOut = false;
  for (let last: Row | undefined; !olderLeftOut;) {
    await beforeQuery();
    const page: Row[] = await db.query<Row>(
      `SELECT id, direction, body, created_at FROM message_events
       WHERE chat_session_id = $1 AND created_at >= $2 AND body IS NOT NULL AND (created_at, id) < ($3, $4)
       ORDER BY created_at DESC, id DESC LIMIT ${PAGE}`,
      [chatSessionId, owner.created_at, last?.created_at ?? "9999", last?.id ?? ""],
    );
    for (const row of page) {
      // No model sees a saved-preference command, so what was asked for and later forgotten can't come back from here.
      const preference = row.direction === "inbound" ? splitPreferenceRequest(row.body) : undefined;
      if (preference || (row.direction === "inbound" && isWithheldMessage(row.body))) hidden.add(row.created_at);
      const body = preference ? preference.rest : isWithheldMessage(row.body) ? undefined : row.body;
      if (!body) continue;
      tokens += messageTokens(body);
      // The message a reply answers may be past this point, so the whole moment is left out.
      if (tokens > ceiling) { olderLeftOut = true; hidden.add(row.created_at); break; }
      newest.push({ ...row, body });
    }
    last = page.at(-1);
    if (page.length < PAGE) break;
  }
  const recent = newest.reverse().filter((row) => row.direction === "inbound" || !hidden.has(row.created_at))
    .map((row) => ({ from: row.direction === "inbound" ? "person" as const : "neo" as const, text: row.body }));
  if (olderLeftOut) console.warn(`Chat history reached the ${ceiling}-token ceiling; ${recent.length} newest messages were read.`);
  return recent.length ? { recent, ...(olderLeftOut ? { olderLeftOut: true as const } : {}) } : undefined;
}
