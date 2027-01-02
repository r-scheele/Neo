/** Six or more digits, however they are spaced. */
const LONG_NUMBER = /\p{Nd}(?:[\s.,:•*()+_\/\p{Pd}-]*\p{Nd}){5,}/gu;
const GROUPED = /^[1-9][0-9]{0,2}(?:,[0-9]{3})+(?:\.[0-9]{1,2})?$/;
const PLAIN = /^[1-9][0-9]*(?:\.[0-9]{1,2})?$/;
const ROUND = /000(?:\.00)?$/;
/** Between two numbers, these show that they are two: a comma with a space, a new line, a spaced dash or plus. */
const APART = /,\s|\n|\s[+\/\p{Pd}-]\s/u;

const SIGN = /(?:[₦$£€]|(?<![\p{L}\p{Nd}])(?:NGN|USD))\s?$/iu;
/** "N482913" is also how an order, staff or passport number looks, so after "N" a plain number must be a round figure. */
const LETTER_N = /(?<![\p{L}\p{Nd}])N\s?$/iu;
const NAMED = /^\s?(?:naira|ngn|usd|dollars?)(?!\p{L})/iu;
const MONEY = String.raw`(?<!\p{L})(?:budget|price|costs?|rent|salary|spend|afford)`;
/** "An ID card costs 150,000": the word right before the number outranks a label further off. */
const MONEY_NEXT = new RegExp(String.raw`${MONEY}(?: (?:is|of|was|now|na|to))*[ :=*#-]{0,3}$`, "iu");
/** A number with no sign and no commas is a sum only after one of these: "my budget for a phone is 150000". */
const MONEY_WORDS = new RegExp(String.raw`${MONEY}(?:(?: \p{L}+){0,5} (?:is|of|was|now|na|to))?[ :=*#-]{0,3}$`, "iu");
/** These lead to other things too, so the number must also be a round figure: "a phone for 150000". */
const LIMIT_WORDS = /(?<!\p{L})(?:for|under|up to|at (?:most|least)|maximum|max|minimum|min|(?:no|not) more than|less than|between|make it|(?:increase|raise|reduce|lower) (?:it|(?:my|the) budget) to)[ :#]{1,3}$/iu;
const NEXT_SUM = /^ ?(?:and|or|to|[,\/\p{Pd}-]) ?$/iu;

const PRIVATE = String.raw`(?:codes?|otp|pin|token|password|account|acct|a\/c|id|bvn|nin|passport|licen[cs]e|policy|meter|number(?! one)|invoice|(?:order|phone|serial|staff) no|ref|reference|tracking|wallet|whatsapp)`;
/** The label may stand a few words or a line away: "your code is below:", "Order number: *N482913*". */
const PRIVATE_BEFORE = new RegExp(String.raw`(?<!\p{L})(?:${PRIVATE}(?!\p{L})(?:[^\p{Nd}.!?;,]{0,40}|\.[\s#*]{1,3})|(?:no|order)(?: (?:is|na|below))*[\s:#.*=-]{0,4})$`, "iu");
const PRIVATE_AFTER = new RegExp(String.raw`^[ *]{0,3}(?:\(|(?:is|was|na|as) )(?:[\p{L}-]+ ){0,5}${PRIVATE}(?!\p{L})`, "iu");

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
    const inList = bareSumEnd >= 0 && start - bareSumEnd < 6 && NEXT_SUM.test(text.slice(bareSumEnd, start));
    const sums = findSums(run, before, after, inList);
    let shown = "";
    let from = 0;
    for (const { at, end } of sums) {
      // What lies between two sums is judged on its own: "2" in "₦350,000, 2 bedrooms" stays, a phone number goes.
      shown += run.slice(from, at).replace(LONG_NUMBER, "[number]") + run.slice(at, end);
      from = end;
    }
    const last = sums.at(-1);
    bareSumEnd = last?.end === run.length && PLAIN.test(last.text) ? start + run.length : -1;
    return last ? shown + run.slice(from).replace(LONG_NUMBER, "[number]") : "[number]";
  });
}

function findSums(run: string, before: string, after: string, inList: boolean): Piece[] {
  // Digits outside 0-9 and a dialling "+" are never money here.
  if (/[^\P{Nd}0-9]/u.test(run) || /\+[\s(]*$/.test(before)) return [];
  const pieces: Piece[] = [...run.matchAll(/[0-9]+(?:[.,][0-9]+)*/g)].map(({ 0: text, index: at }) =>
    ({ text, at, end: at + text.length, digits: text.replace(/\.00$/, "").replace(/[^0-9]/g, "").length, sum: false }));
  const sign = SIGN.test(before);
  const letterN = LETTER_N.test(before);
  const words = before.replace(LETTER_N, "").replace(SIGN, "");
  const labelled = PRIVATE_BEFORE.test(words) && !MONEY_NEXT.test(words) || PRIVATE_AFTER.test(after);
  const attached = !sign && !letterN && /\p{L}$/u.test(before);
  const worded = MONEY_WORDS.test(before);
  const limited = LIMIT_WORDS.test(before) || inList;

  pieces.forEach((piece, i) => {
    const first = i === 0;
    const grouped = GROUPED.test(piece.text);
    if (!grouped && (!PLAIN.test(piece.text) || piece.digits < 6)) return;
    // Ten digits is an account number, so longer sums need a sign, commas and no label.
    if (first && sign) { piece.sum = piece.digits < 10 || grouped && piece.digits < 13 && !labelled; return; }
    if (piece.digits > 9 || labelled || attached) return;
    if (grouped || i === pieces.length - 1 && NAMED.test(after)) { piece.sum = true; return; }
    const previous = pieces[i - 1];
    const range = previous?.sum && /^\s?[,\/\p{Pd}-]\s?$/u.test(run.slice(previous.end, piece.at));
    piece.sum = piece.digits < 8 && (first && worded || ROUND.test(piece.text) && Boolean(range || first && (limited || letterN)));
  });

  // Numbers set apart by only a space, dot or dash may be one number, as in "20 12345000". Such a group holds no sum when
  // part of it is not money and it starts with 0 or has ten digits. Only "₦150,000" stands on its own.
  const sums: Piece[] = [];
  for (let from = 0, to = 1; from < pieces.length; from = to, to += 1) {
    while (to < pieces.length && !APART.test(run.slice(pieces[to - 1]!.end, pieces[to]!.at))) to += 1;
    const group = pieces.slice(from, to);
    // "128" in "250,000 128GB" belongs to the word after it.
    if (group.length > 1 && to === pieces.length && /^\p{L}/u.test(after) && !group.at(-1)!.sum) group.pop();
    const oneNumber = group.some(({ sum }) => !sum) && (group.some(({ text }) => text.startsWith("0")) || group.reduce((total, { digits }) => total + digits, 0) > 9);
    sums.push(...group.filter((piece) => piece.sum && (!oneNumber || piece === pieces[0] && sign && GROUPED.test(piece.text))));
  }
  return sums;
}
