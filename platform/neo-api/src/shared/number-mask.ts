/** Six or more digits, however they are spaced. */
const LONG_NUMBER = /\p{Nd}(?:[\s.,:•*()+_\/\p{Pd}-]*\p{Nd}){5,}/gu;
const GROUPED = /^[1-9][0-9]{0,2}(?:,[0-9]{3})+(?:\.[0-9]{1,2})?$/;
const PLAIN = /^[1-9][0-9]*(?:\.[0-9]{1,2})?$/;

const SYMBOL = /[₦$£€]\s?$/u;
const LETTER_SIGN = /(?<![\p{L}\p{Nd}])(?:NGN|USD|N)\s?$/iu;
const NAMED = /^\s?(?:naira|ngn|usd|dollars?)(?!\p{L})/iu;
/** A number with no sign and no commas is a sum only straight after one of these words. */
const MONEY_WORDS = /(?<!\p{L})(?:budget|price|costs?|rent|spend|afford)(?: (?:is|of|was|now|na|to))*[ :=*#-]{0,3}$/iu;
/** These lead to other things too, so the number must also be a round figure: "a phone for 150000". */
const LIMIT_WORDS = /(?<!\p{L})(?:for|under|up to|at (?:most|least)|maximum|max|minimum|min|(?:no|not) more than|less than|between|make it|(?:increase|raise|reduce|lower) (?:it|(?:my|the) budget) to)[ :#]{1,3}$/iu;
const NEXT_SUM = /^ ?(?:and|or|to|[,\/\p{Pd}-]) ?$/iu;

const PRIVATE = String.raw`(?:codes?|otp|pin|token|password|account|acct|a\/c|id|bvn|nin|passport|licen[cs]e|policy|meter|number|ref|reference|tracking|wallet|whatsapp)`;
/** The label may stand a few words or a line away: "your code is below:", "Order number: *N482913*". */
const PRIVATE_BEFORE = new RegExp(String.raw`(?<!\p{L})(?:${PRIVATE}(?!\p{L})[^\p{Nd}.!?;,]{0,40}|(?:no|order)[\s:#.*-]{0,4})$`, "iu");
const PRIVATE_AFTER = new RegExp(String.raw`^[\s*()-]{0,4}(?:(?:is|was|na|as)\s{1,3}(?:\p{L}+\s{1,3}){0,4}|(?:\p{L}+\s)?)${PRIVATE}(?!\p{L})`, "iu");

type Piece = { text: string; at: number; end: number; digits: number; sum: boolean };

/**
 * Replaces long numbers with "[number]": phones, accounts, cards, IDs, order numbers and codes. A sum of money stays,
 * so a budget somebody stated is not lost. Hiding is the default: a number stays only when it is written as money.
 */
export function maskLongNumbers(text: string): string {
  let bareSumEnd = -1;
  return text.replace(LONG_NUMBER, (run: string, start: number) => {
    const before = text.slice(Math.max(0, start - 60), start);
    const after = text.slice(start + run.length, start + run.length + 60);
    const inList = bareSumEnd >= 0 && NEXT_SUM.test(text.slice(bareSumEnd, start).slice(0, 8));
    const pieces = readPieces(run, before, after, inList);
    let shown = "";
    let from = 0;
    for (const { at, end } of pieces.filter(({ sum }) => sum)) {
      // What lies between two sums is judged on its own: "2" in "₦350,000, 2 bedrooms" stays, a phone number goes.
      shown += run.slice(from, at).replace(LONG_NUMBER, "[number]") + run.slice(at, end);
      from = end;
    }
    const last = pieces.at(-1);
    bareSumEnd = last?.sum && last.end === run.length && PLAIN.test(last.text) ? start + run.length : -1;
    return from ? shown + run.slice(from).replace(LONG_NUMBER, "[number]") : "[number]";
  });
}

/** Splits a run into its numbers and marks the sums of money. */
function readPieces(run: string, before: string, after: string, inList: boolean): Piece[] {
  // Digits outside 0-9 and a dialling "+" are never money here.
  if (/[^\P{Nd}0-9]/u.test(run) || /\+[\s(]*$/.test(before)) return [];
  const pieces: Piece[] = [...run.matchAll(/[0-9]+(?:[.,][0-9]+)*/g)].map(({ 0: text, index: at }) =>
    ({ text, at, end: at + text.length, digits: text.replace(/[^0-9]/g, "").length, sum: false }));
  const symbol = SYMBOL.test(before);
  const letterSign = LETTER_SIGN.test(before);
  // "₦150,000" is a sum whatever stands around it, unless it is as long as an account number and labelled as one.
  const labelled = PRIVATE_BEFORE.test(before) || PRIVATE_AFTER.test(after) || !symbol && !letterSign && /\p{L}$/u.test(before);
  const worded = MONEY_WORDS.test(before);
  const limited = LIMIT_WORDS.test(before) || inList;
  const attached = /^\p{L}/u.test(after) && !NAMED.test(after);

  pieces.forEach((piece, i) => {
    const grouped = GROUPED.test(piece.text);
    if (!i && symbol && grouped) { piece.sum = piece.digits < 10 || piece.digits < 13 && !labelled; return; }
    if (labelled || !grouped && (!PLAIN.test(piece.text) || piece.digits < 6)) return;
    const named = i === pieces.length - 1 && NAMED.test(after);
    const signed = !i && (symbol || letterSign) || named;
    const round = piece.text.endsWith("000");
    const next = i > 0 && pieces[i - 1]!.sum && round && /^\s?[,\/\p{Pd}-]\s?$/u.test(run.slice(pieces[i - 1]!.end, piece.at));
    // Ten digits is an account number and "N12345678" a passport number, so plain figures stay shorter than that.
    if (!grouped && !(signed ? piece.digits <= (symbol && !i || named ? 9 : 7) : piece.digits <= 7 && (next || !i && (worded || round && limited)))) return;
    piece.sum = piece.digits < 10;
  });

  // Digits set apart by only a space, dot or dash may be one number, as in "20 12345000". Together they are not a sum
  // when they start with 0 or make ten digits. "128" in "250,000 128GB" belongs to its own word.
  pieces.forEach((piece, i) => {
    if (!piece.sum || !i && symbol) return;
    let digits = piece.digits;
    let first = piece;
    const joined = (left: Piece, right: Piece) => !/,\s|\n|\s[+\/\p{Pd}-]\s/u.test(run.slice(left.end, right.at));
    for (let j = i - 1; j >= 0 && !pieces[j]!.sum && joined(pieces[j]!, pieces[j + 1]!); j -= 1) digits += (first = pieces[j]!).digits;
    for (let j = i + 1; j < pieces.length && !pieces[j]!.sum && joined(pieces[j - 1]!, pieces[j]!); j += 1) if (!attached || j < pieces.length - 1) digits += pieces[j]!.digits;
    if (digits > piece.digits && digits >= 10 || first.text.startsWith("0")) piece.sum = false;
  });
  return pieces;
}
