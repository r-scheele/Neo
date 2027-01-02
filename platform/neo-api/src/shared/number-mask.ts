/** Six or more digits, however they are spaced. */
const LONG_NUMBER = /\p{Nd}(?:[\s.,:•*()+_\/\p{Pd}-]*\p{Nd}){5,}/gu;
const PIECE = /[0-9]+(?:[.,][0-9]+)*/g;
const GROUPED = /^[1-9][0-9]{0,2}(?:,[0-9]{3})+(?:\.[0-9]{1,2})?$/;
const PLAIN = /^[1-9][0-9]*(?:\.[0-9]{1,2})?$/;

const SYMBOL = /[₦$£€]\s?$/u;
/** "N12345678" is how a passport number looks, so a letter sign covers a plain number of at most seven digits. */
const LETTER_SIGN = /(?<![\p{L}\p{Nd}])(?:NGN|USD|N)\s?$/iu;
const NAMED = /^\s?(?:naira|ngn|usd|dollars?)(?!\p{L})/iu;
/** Words that can only lead to a sum. A number with no sign and no commas needs one of them. */
const MONEY_WORDS = /(?<!\p{L})(?:budget|price|cost|costs|rent|spend|afford|under|below|up to|at most|at least|maximum|max|minimum|min|(?:no|not) more than|less than|between|make it|(?:increase|raise|reduce|lower) (?:it|(?:my|the) budget) to)(?:\s+(?:is|of|was|now|na|to))*\s*[:=-]?\s*$/iu;
/** "For" leads to many things, so only a round figure after it is a sum: "a phone for 150000". */
const FOR_ROUND = /(?<!\p{L})for\s$/iu;
const NEXT_SUM = /^(?:\s*(?:and|or|to|[,\/\p{Pd}-])\s*)+$/iu;

const PRIVATE = String.raw`(?:codes?|otp|pin|token|password|account|acct|a\/c|id|bvn|nin|passport|licen[cs]e|policy|meter|number|no|ref|reference|order|tracking|whatsapp)`;
const PRIVATE_BEFORE = new RegExp(String.raw`(?<!\p{L})${PRIVATE}[\s:#.=-]{0,4}(?:(?:is|was|na)\s{1,3})?(?:NGN|USD|N)?\s?$`, "iu");
/** A code is often a few words away: "your OTP for Neo is 482,913". */
const CODE_BEFORE = /(?<!\p{L})(?:codes?|otp|bvn|nin|passport)(?!\p{L})[^.,;\n]{0,40}$/iu;
const PRIVATE_AFTER = new RegExp(String.raw`^\s{0,3}(?:is|was|na)\s{1,3}(?:(?:your|my|the|a|one|time|neo|verification|security|login|bank|order|phone)\s{1,3}){0,4}${PRIVATE}(?!\p{L})`, "iu");

type Piece = { text: string; at: number; end: number; digits: number };

/**
 * Replaces long numbers with "[number]": phones, accounts, cards, IDs, order numbers and codes. A sum of money stays,
 * so a budget somebody stated is not lost. Hiding is the default: a number stays only when it is written as money.
 */
export function maskLongNumbers(text: string): string {
  let keptTo = -1;
  return text.replace(LONG_NUMBER, (run: string, start: number) => {
    const before = text.slice(Math.max(0, start - 60), start);
    const after = text.slice(start + run.length, start + run.length + 80);
    const kept = keptSums(run, before, after, keptTo >= 0 && start - keptTo < 12 && NEXT_SUM.test(text.slice(keptTo, start)));
    if (!kept.length) return "[number]";
    let shown = "";
    let from = 0;
    for (const { text: sum, at, end } of [...kept, { text: "", at: run.length, end: run.length }]) {
      // What lies between two sums is judged on its own: "2" in "₦350,000, 2 bedrooms" stays, a phone number goes.
      shown += run.slice(from, at).replace(LONG_NUMBER, "[number]") + sum;
      from = end;
    }
    if (kept.at(-1)!.end === run.length) keptTo = start + run.length;
    return shown;
  });
}

function keptSums(run: string, before: string, after: string, continues: boolean): Piece[] {
  const symbol = SYMBOL.test(before);
  // Digits outside 0-9, a dialling "+", a letter in front or a word such as "code" mean the number is not a sum.
  if (/[^\P{Nd}0-9]/u.test(run) || /\+[\s(]*$/.test(before)) return [];
  const pieces: Piece[] = [...run.matchAll(PIECE)].map(({ 0: piece, index }) =>
    ({ text: piece, at: index, end: index + piece.length, digits: piece.replace(/[^0-9]/g, "").length }));
  const first = pieces[0]!;
  const last = pieces.at(-1)!;
  const plainlyMoney = symbol && GROUPED.test(first.text);
  if (!plainlyMoney && ([PRIVATE_BEFORE, CODE_BEFORE].some((label) => label.test(before)) || PRIVATE_AFTER.test(after))) return [];
  const letterSign = LETTER_SIGN.test(before);
  if (!symbol && !letterSign && /\p{L}$/u.test(before)) return [];
  const named = NAMED.test(after);
  const worded = MONEY_WORDS.test(before) || continues;

  const isSum = (piece: Piece) => {
    const signed = piece === first && (symbol || letterSign) || piece === last && named;
    // Ten digits is the length of an account number, so billions need a currency sign.
    if (GROUPED.test(piece.text)) return piece.digits <= (symbol && piece === first ? 14 : 9);
    if (!PLAIN.test(piece.text) || piece.digits < 6) return false;
    return signed ? piece.digits <= (symbol || named ? 9 : 7) : piece.digits <= 7 && (worded || piece === first && FOR_ROUND.test(before) && piece.text.endsWith("000"));
  };
  const sums = pieces.filter(isSum);
  // Digits set apart by only a space, dot or dash may be one number: "20 12345000", "803 123,000". Ten or more, or a
  // leading 0, is how phones, accounts and IDs look.
  const joined = (left: Piece, right: Piece) => !/,\s|\n|\s[+\/\p{Pd}-]\s/u.test(run.slice(left.end, right.at));
  const others = pieces.filter((piece) => !sums.includes(piece));
  if (others.some((piece) => piece.text.startsWith("0") && piece !== last)) return [];
  return sums.filter((sum) => {
    const at = pieces.indexOf(sum);
    let digits = sum.digits;
    for (let i = at; i > 0 && joined(pieces[i - 1]!, pieces[i]!) && !sums.includes(pieces[i - 1]!); i -= 1) digits += pieces[i - 1]!.digits;
    for (let i = at; i < pieces.length - 1 && joined(pieces[i]!, pieces[i + 1]!) && !sums.includes(pieces[i + 1]!); i += 1) digits += pieces[i + 1]!.digits;
    // After "₦150,000 " a whole phone number is hidden by itself, so the amount can stay.
    return digits === sum.digits || digits < 10 || plainlyMoney && sum === first && digits - sum.digits >= 6;
  });
}
