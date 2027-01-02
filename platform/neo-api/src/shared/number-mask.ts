/** Six or more digits, however they are spaced. */
const LONG_NUMBER = /\p{Nd}(?:[\s.,:•*()+_\/\p{Pd}-]*\p{Nd}){5,}/gu;
const GROUPED = /^[1-9][0-9]{0,2}(?:,[0-9]{3})+(?:\.[0-9]{1,2})?$/;
const PLAIN = /^[1-9][0-9]*(?:\.[0-9]{1,2})?$/;
/** Between two numbers, these show that they are two: a new line, a full stop or comma with a space, a plus after a space. */
const APART = /\n|[.,]\s|\s\+/u;

/** The marker must touch the amount or stand one space away. On another line it belongs to something else. */
const SIGN = String.raw`(?:[₦$£€]|(?<![\p{L}\p{Nd}])(?:NGN|USD))`;
const SIGN_BEFORE = new RegExp(String.raw`${SIGN}[ \u00a0]?$`, "iu");
/** In "5,000 NGN 482913" the marker may belong to the number before it, as in "482913 naira 5,000" to the one after. */
const SIGN_UNCLEAR = new RegExp(String.raw`\p{Nd}{3}[ \u00a0]?(?:[₦$£€]|NGN|USD)[ \u00a0]$`, "iu");
const NAIRA_AFTER = /^[ \u00a0]?naira(?![\p{L}\p{Nd}]|[ \u00a0][1-9](?:\p{Nd}{0,2},\p{Nd}|\p{Nd}{3}))/iu;

const PRIVATE = String.raw`(?:codes?|otp|pin|token|password|account|acct|a\/c|id|bvn|nin|passport|number|no|ref|reference)`;
const PRIVATE_BEFORE = new RegExp(String.raw`(?<!\p{L})${PRIVATE}(?: for \p{L}+)?(?: (?:is|na|was|below))*[\s:#.*=-]*${SIGN}?[ \u00a0]?$`, "iu");
const PRIVATE_AFTER = new RegExp(String.raw`^(?: ?naira)?[ *]{0,3}(?:\(|(?:is|was|na|as) )(?:[\p{L}-]+ ){0,5}${PRIVATE}(?!\p{L})`, "iu");

type Piece = { text: string; at: number; end: number; digits: number };

/**
 * Replaces long numbers with "[number]": phones, accounts, cards, IDs, order numbers and codes. Only an amount marked
 * with ₦, $, £, €, NGN or USD in front, or "naira" after it, stays, so a budget stated that way is not lost.
 */
export function maskLongNumbers(text: string): string {
  return text.replace(LONG_NUMBER, (run: string, start: number) => {
    const before = text.slice(Math.max(0, start - 60), start);
    const after = text.slice(start + run.length, start + run.length + 60);
    let shown = "";
    let from = 0;
    for (const { at, end } of markedAmounts(run, before, after)) {
      shown += hideBeside(run.slice(from, at)) + run.slice(at, end);
      from = end;
    }
    return from ? shown + hideBeside(run.slice(from)) : "[number]";
  });
}

/** Beside an amount, "2" in "₦350,000, 2 bedrooms" stays, and a phone number or anything else with four digits goes. */
function hideBeside(text: string): string {
  return text.replace(LONG_NUMBER, "[number]").replace(/\p{Nd}(?:[.,]?\p{Nd}){3,}/gu, "[number]");
}

/** A run holds no currency sign or letter, so only its first number can have a sign and only its last can have "naira". */
function markedAmounts(run: string, before: string, after: string): Piece[] {
  if (/[^\P{Nd}0-9]/u.test(run)) return [];
  const pieces: Piece[] = [...run.matchAll(/[0-9]+(?:[.,][0-9]+)*/g)].map(({ 0: text, index: at }) =>
    ({ text, at, end: at + text.length, digits: (GROUPED.test(text) ? text.replace(/\.00$/, "") : text).replace(/[^0-9]/g, "").length }));
  const first = pieces[0]!;
  const last = pieces.at(-1)!;
  const signed = SIGN_BEFORE.test(before) && !SIGN_UNCLEAR.test(before) && !PRIVATE_BEFORE.test(before);
  const named = NAIRA_AFTER.test(after) && !(first === last && PRIVATE_BEFORE.test(before));
  const labelledAfter = PRIVATE_AFTER.test(after);
  return pieces.filter((piece) => (piece === first && signed || piece === last && named)
    && !(piece === last && labelledAfter)
    // Ten digits is an account number.
    && piece.digits < 10 && (GROUPED.test(piece.text) || PLAIN.test(piece.text))
    && standsAlone(piece, run, pieces, after));
}

/** "₦803,123 4567" may be one phone number, so an amount with more digits right beside it stays only in clear cases. */
function standsAlone(amount: Piece, run: string, pieces: Piece[], after: string): boolean {
  const index = pieces.indexOf(amount);
  const apart = (i: number) => APART.test(run.slice(pieces[i - 1]!.end, pieces[i]!.at));
  let from = index;
  let to = index + 1;
  while (from > 0 && !apart(from)) from -= 1;
  while (to < pieces.length && !apart(to)) to += 1;
  const beside = [...pieces.slice(from, index), ...pieces.slice(index + 1, to)];
  // "128" in "₦250,000 128GB" belongs to the letters after it.
  if (to === pieces.length && amount !== pieces.at(-1) && /^(?:GB|TB|kg|cm|ml)(?!\p{L})/iu.test(after)) beside.pop();
  if (!beside.length) return true;
  const digits = beside.reduce((total, piece) => total + piece.digits, 0);
  // A whole phone or account number, the other end of a range, or a small count such as "2 bags".
  if (beside[0]!.text.startsWith("0") && digits > 9 && digits < 14) return true;
  if (beside.length === 1 && GROUPED.test(amount.text) && GROUPED.test(beside[0]!.text)) return true;
  return digits < 3 && amount.digits + digits < 10 && (GROUPED.test(amount.text) || amount.digits > 5);
}
