import { splitPreferenceRequest } from "../../../platform/neo-api/src/neo-core/assistant-preferences";
import { withinDeadline, type ConversationHistory } from "../../../platform/neo-api/src/shared/conversation-about-neo";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { modelTokens } from "../../../platform/neo-api/src/shared/model-tokens";
import { isWithheldMessage } from "../../../platform/neo-api/src/shared/secret-redaction";

/** How much of a chat one model call may carry. A call may hold 200,000 tokens; the rest is for instructions, the message and tool results. */
export const HISTORY_TOKEN_CEILING = 160_000;
const PAGE = 500;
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
  const shorter = history && latestHistory(history);
  return withinDeadline((signal) => {
    const whole = attempt(history, signal);
    return shorter ? withinDeadline(() => whole, slowMs).catch(() => Promise.any([whole, attempt(shorter, signal)])) : whole;
  }, limitMs);
}

type Said = ConversationHistory["recent"][number];
/**
 * What was said in this person's chat since their account was made, up to `until`, newest first and one moment at a time. Every
 * model that gets old messages gets them from here, so the rules about whose they are and what stays hidden are the same.
 * Nothing comes when the chat is not theirs or their account is not active.
 */
async function* ownMoments(db: AppDatabase, chatSessionId: string, phoneNumber: string, until = "9999"): AsyncGenerator<{ at: string; said: Said[] }> {
  const owner = await db.queryOne<{ created_at: string }>(
    `SELECT users.created_at FROM chat_sessions JOIN users ON users.id = chat_sessions.user_id
     WHERE chat_sessions.id = $1 AND users.phone_number = $2 AND users.identity_state = 'active'`,
    [chatSessionId, phoneNumber],
  );
  if (!owner) return;
  // Messages kept from before this account, such as under a legal hold, belong to nobody now. An account is stamped with the time
  // of its first message, so nothing older is its own. Accounts stamped before this rule came a moment later, and that one message of theirs is not read.
  type Row = { id: string; direction: string; body: string; created_at: string };
  let moment: { at: string; said: Said[]; hidden: boolean } | undefined;
  // Neo's replies carry their message's timestamp and no other link to it. So when a message is hidden from models, every reply
  // of that moment is hidden too, even one that answered another message.
  const finished = () => moment && { at: moment.at, said: moment.hidden ? moment.said.filter(({ from }) => from === "person") : moment.said };
  for (let last: Row | undefined, more = true; more;) {
    const page: Row[] = await db.query<Row>(
      `SELECT id, direction, body, created_at FROM message_events
       WHERE chat_session_id = $1 AND created_at >= $2 AND created_at <= $3 AND body IS NOT NULL AND (created_at, id) < ($4, $5)
       ORDER BY created_at DESC, id DESC LIMIT ${PAGE}`,
      [chatSessionId, owner.created_at, until, last?.created_at ?? "9999", last?.id ?? ""],
    );
    for (const row of page) {
      if (moment?.at !== row.created_at) {
        const done = finished();
        if (done) yield done;
        moment = { at: row.created_at, said: [], hidden: false };
      }
      const from = row.direction === "inbound" ? "person" : "neo", withheld = isWithheldMessage(row.body);
      // No model sees a saved-preference command, so what was asked for and later forgotten can't come back from here.
      const preference = from === "person" ? splitPreferenceRequest(row.body) : undefined;
      if (from === "person" && (preference || withheld)) moment!.hidden = true;
      const text = preference ? preference.rest : withheld ? undefined : row.body;
      if (text) moment!.said.push({ from, text });
    }
    last = page.at(-1);
    more = page.length === PAGE;
  }
  const done = finished();
  if (done) yield done;
}

/**
 * The whole chat, oldest first. Only the newest part is read when it is larger than one model call can carry. Undefined when there is nothing to read.
 */
export async function readConversationHistory(db: AppDatabase, chatSessionId: string, phoneNumber: string, ceiling = HISTORY_TOKEN_CEILING): Promise<ConversationHistory | undefined> {
  const newest: Said[] = [];
  let tokens = 0, olderThan: string | undefined;
  for await (const { at, said } of ownMoments(db, chatSessionId, phoneNumber)) {
    tokens += said.reduce((sum, { text }) => sum + messageTokens(text), 0);
    // A reply and its message share a moment, so they are kept or left out together.
    if (tokens > ceiling) { olderThan = at; break; }
    newest.push(...said);
  }
  const recent = newest.reverse();
  if (olderThan) console.warn(`Chat history reached the ${ceiling}-token ceiling; ${recent.length} newest messages were read.`);
  return recent.length ? { recent, ...(olderThan ? { olderLeftOut: true as const, olderThan } : {}) } : undefined;
}

/** What one search may return. Four of them still fit beside the fullest chat. */
const FOUND_MESSAGES = 20, FOUND_TOKENS = 5_000, NEXT_LETTERS = 300;
export type FoundMessage = Said & { at: string; next?: Said[] };
/**
 * Searches the part of the chat a model was not given, for messages that hold any of these words. Rare words count for more, and a
 * newer message wins a tie. Each comes with the two messages after it, because people often correct themselves at once.
 */
export async function searchOlderHistory(db: AppDatabase, chatSessionId: string, phoneNumber: string, olderThan: string, query: string, clean: (text: string) => string): Promise<FoundMessage[]> {
  const words = [...new Set(query.toLowerCase().match(/\p{N}+|[\p{L}\p{M}]{3,}/gu) ?? [])].slice(0, 12);
  if (!words.length) return [];
  const uses = new Map<string, number>(), matches: (FoundMessage & { words: string[] })[] = [];
  let later: Said[] = [];
  for await (const { at, said } of ownMoments(db, chatSessionId, phoneNumber, olderThan)) for (const message of said) {
    // Only what may be shown is searched, so a masked phone number or link can't be confirmed by looking for it.
    const shown = { from: message.from, text: clean(message.text) }, text = shown.text.toLowerCase();
    const held = words.filter((word) => text.includes(word));
    for (const word of held) uses.set(word, (uses.get(word) ?? 0) + 1);
    if (held.length) matches.push({ ...shown, at, ...(later.length ? { next: later } : {}), words: held });
    later = [{ ...shown, text: Array.from(shown.text).slice(0, NEXT_LETTERS).join("") }, ...later].slice(0, 2);
  }
  const score = (match: { words: string[] }) => match.words.reduce((sum, word) => sum + 1 / uses.get(word)!, 0);
  // The list is newest first and the sort keeps that order between equals.
  const best = matches.map((match) => ({ match, score: score(match) })).sort((a, b) => b.score - a.score).slice(0, FOUND_MESSAGES);
  let room = FOUND_TOKENS;
  return best.map(({ match: { words: _, ...message } }) => message).filter((message) => {
    const size = messageTokens(JSON.stringify(message));
    if (size > room) return false;
    room -= size;
    return true;
  });
}
