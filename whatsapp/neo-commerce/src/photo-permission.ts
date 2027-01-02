/** What a message says about Neo using this person's own photo. `unclear` means Neo keeps the photo back and asks. */
export type PhotoPermission = "clear" | "refused" | "unclear";

export const PHOTO_LEFT_OUT = "I left your photo out. If you want me to use it, send it again.";
export const PHOTO_QUESTION = "Should I use your photo for this? I won’t look at it unless you say yes.";
export const USE_PHOTO = "Use my photo", LEAVE_PHOTO_OUT = "Leave it out";

const set = (words: string) => new Set(words.split(" "));
const PHOTO = set("photo photos foto fotos pic pics pix picture pictures image images snap snaps snapshot snapshots selfie selfies screenshot screenshots attachment attachments");
// “that” and “this” count only when no thing is named after them: “don't use that”, not “don't use that site”.
const IT = set("it am them em"), POINTS = set("this that these those dis dat"), AFTER_POINTING = set("one ones please pls abeg o for in to with at or and nor when if again now anymore any just thing through into by from out anywhere no not is are was were isn't aren't wasn't weren't should must may can");
const THE = set("my the this that these those dis dat d our any all of");
const NOT = set("not no never cannot can't cant don't dont dnt won't wont mustn't shouldn't neither nor nobody none nothing without stop avoid refrain refuse");
/** Words that may come before the first word that matters in a clause. */
const LEAD = set("please pls plz abeg biko ok okay neo hey hi hello and so or because then no nah nope well actually sorry wait just kindly make you u una must should can could may will would now also even only from to am");
// What makes the next clause a request of its own: “no navy, make it cream”.
const REQUEST = set("find search show get use using check look see compare help give i i'm na tell make try change go want need");

const UNWILLING = set("want like give allow permit let authorise authorize consent agree need"), FORBIDDEN = set("allowed permitted authorised authorized supposed");
// Between the “don't” and the photo, these mean it is not simply about doing something to the photo: “anything like my photo”, “buy it”.
const ABOUT_ITEMS = set("like than as in on for from me us find finding get have know think be is are was worry rush mind vex panic hesitate buy order pay sell add make");
const EXCLUDE = set("ignore forget skip exclude omit disregard delete remove discard erase drop hide scrap bin comot commot ignoring excluding omitting skipping");
const SET_ASIDE = set("leave keep take put cut set"), ASIDE = set("out aside off away private alone");

// What a clause about an item and its seller doesn't say. With one of these it may be about what is done with the photo.
const ABOUT_USE = set("you your yours u una anyone anybody people neo why let should must use using used open scan share sharing shared allow being permission reason right own");
const SAID_OF_IT = set("find finding found know see seen get got sell sells selling afford like likes");
const DONE_TO_IT = /\p{L}{2,}(?:ed|wn|en|nt)$/u;
const USE = set("use using check see view open read scan");
// Words that come just before a photo someone wants Neo to go by. Any other word before it makes Neo ask.
const GOES_BY = set("use using check see view open read scan look at like in from on for as than match compare is find identify describe dey sent send");
const RELUCTANT = set("mine private personal confidential secret mistake wrong permission consent hate dislike uncomfortable against object illegal rather prefer regret careful withdraw withdrawing revoke");
const SAID = set("words word text typed wrote said description");
// What people ask for an item, so “buy it” isn't about the photo; “bin it” may be.
const KNOWN = set("find use check buy order add sell send get show see track like want do try open search compare take give look read view pay describe identify have need love is was know and i scan make");
const NO = set("no not never don't dont nope nah none nothing"), POLITE = set("please pls abeg thanks thank you o do"), FIRM = set("absolutely definitely certainly hell way of course allowed dare ever");

// The only typed answers that let Neo use a photo it has asked about: these phrases, whole, and nothing else. Kept apart from every list above on purpose.
const YES = "(?:yes|yeah|yep|yup|sure|go ahead|(?:and |you can )?use (?:it|am|(?:my|the|this|that) (?:photo|picture|pic|image)))";
const ONLY_YES = new RegExp(`^${YES}(?: ${YES})*$`), COURTESY = /\b(?:please|pls|abeg|ok|okay|thanks|thank you)\b/g;

const isNot = (word: string | undefined) => word !== undefined && (NOT.has(word) || word.endsWith("n't"));
const isMark = (word: string | undefined) => word === "." || word === ",";

/** Words in lower case, with `,` for a pause and `.` for the end of a sentence. */
function wordsOf(body: string): string[] {
  const said = body.toLowerCase().replace(/[\u2018\u2019\u02bc`]/g, "'")
    .replace(/\b(?:one|ones|thing|file) (?:(?:that|which) )?i (?:just )?(?:sent|send|shared|posted|uploaded)\b/g, "photo")
    .replace(/\b(?:don t|do n't|do nt|do not)\b/g, "don't").replace(/\bno ?one\b/g, "nobody").replace(/\b(it|that|this)'s\b/g, "$1 is")
    .replace(/\bi (?:said|beg(?: you)?|repeat|mean(?: it)?)\b/g, ",");
  const words: string[] = [];
  for (const [token] of said.matchAll(/[\p{L}\p{N}][\p{L}\p{N}']*|[^\s\p{L}\p{N}]/gu)) {
    const word = /^[.!?;]$/.test(token) || ["but", "however", "then"].includes(token) ? "." : /^[\p{L}\p{N}]/u.test(token) ? token : ",";
    if (!isMark(word) || (words.length && !isMark(words.at(-1)))) words.push(word);
    else if (word === "." && words.length) words[words.length - 1] = ".";
  }
  return words;
}

/**
 * Reads a message once, and only for whether the person lets Neo use their photo. It can only hold the photo back.
 *
 * - `refused`: an order not to, such as “don't … my photo” or “don't … it”, whatever the verb.
 * - `unclear`: any other “not” that reaches the photo, or a photo named in a way not known to ask for it.
 * - `clear`: neither, or the “not” is plainly about an item, such as “nobody sells the one in my photo”.
 *
 * `named` says the message names a photo. `answer` is the button a typed answer to `PHOTO_QUESTION` stands for, if it is one.
 */
export function readPhotoWords(body: string | undefined): { permission: PhotoPermission; named: boolean; answer?: typeof USE_PHOTO | typeof LEAVE_PHOTO_OUT } {
  const words = wordsOf(body ?? ""), plain = words.filter((word) => !isMark(word));
  const permission = permissionIn(words, plain);
  // Only a whole message answers the question. “Don't use it, and stop my apartment search” runs as its own message, which clears the photo too.
  const yes = ONLY_YES.test((body ?? "").toLowerCase().replace(COURTESY, " ").replace(/[.,!\s]+/g, " ").trim());
  return { permission, named: words.some((word) => PHOTO.has(word)), answer: yes ? USE_PHOTO : permission === "refused" && plain.length <= 6 ? LEAVE_PHOTO_OUT : undefined };
}

export const photoPermission = (body: string | undefined): PhotoPermission => readPhotoWords(body).permission;

function permissionIn(words: string[], plain: string[]): PhotoPermission {
  const size = words.length;
  const pauses = (at: number) => at >= size || isMark(words[at]);
  const isPhoto = (at: number) => PHOTO.has(words[at] ?? "") && words[at - 1] !== "another";
  const isIt = (at: number) => IT.has(words[at] ?? "") ? words[at - 1] !== "i"
    : POINTS.has(words[at] ?? "") && (pauses(at + 1) || AFTER_POINTING.has(words[at + 1]!));
  /** Where the photo ends when it starts here: “my photo”, “the old shoe picture”. */
  const photo = (at: number): number | undefined => {
    let next = at;
    while (next < at + 3 && THE.has(words[next] ?? "")) next++;
    if (isPhoto(next)) return next + 1;
    if (next > at) for (let extra = 1; extra <= 2; extra++) {
      const between = words[next + extra - 1];
      if (!between || isMark(between) || GOES_BY.has(between) || isNot(between)) return undefined;
      if (isPhoto(next + extra)) return next + extra + 1;
    }
    return undefined;
  };
  const object = (at: number) => isIt(at) ? at + 1 : photo(at);
  /** Nothing but polite words, “you must”, “abeg make you” and the like comes before this in its clause. */
  const startsClause = (at: number, afterNo = true) => {
    let back = at - 1;
    while (back >= 0 && back > at - 7 && LEAD.has(words[back]!) && (afterNo || !isNot(words[back]))) back--;
    return back < 0 || isMark(words[back]) || ["and", "so", "because"].includes(words[back + 1]!);
  };
  /** “No.”, “no thanks”, “don't”, “absolutely not” */
  const onlyNo = (said: string[]) => said.length <= 4 && said.some((word) => NO.has(word)) && said.every((word) => NO.has(word) || POLITE.has(word) || FIRM.has(word));
  if (onlyNo(plain)) return "refused";

  const named = words.some((_, at) => isPhoto(at));
  // “Use my photo”, “find the shoe in it”: said outright, with no “not” before it in the clause. So is a “yes”.
  const asked = ["yes", "yeah", "yep", "yup", "sure"].includes(plain[0] ?? "") || words.some((word, at) => {
    const found = word === "in";
    if (!(found || USE.has(word) || (word === "at" && words[at - 1] === "look")) || object(at + 1) === undefined) return false;
    for (let back = word === "at" ? at - 1 : at; back >= Math.max(0, at - 5) && !isMark(words[back]) && !isNot(words[back]); back--) {
      if (found ? words[back] === "find" && startsClause(back, false) : startsClause(back, false) || ["when", "while"].includes(words[back]!)) return true;
    }
    return false;
  });

  // First, set aside each “not” that is plainly no objection.
  const settled = new Array<boolean>(size).fill(false);
  const settle = (from: number, to: number | undefined) => { if (to !== undefined) settled.fill(true, from, to); };
  const atBreak = (after: number | undefined) => after !== undefined && (pauses(after) || ["and", "when", "while", "because", "please", "abeg", "o"].includes(words[after]!)) ? after : undefined;
  const isOrder = (at: number) => NOT.has(words[at]!) && !["none", "nothing"].includes(words[at]!) && (startsClause(at) || ["you", "u", "una", "make", "let"].includes(words[at - 1] ?? "")) && !["why", "did", "do", "have", "can", "could", "would", "will"].includes(words[at - 2] ?? "");
  const clauseEnd = (at: number) => { let end = at + 1; while (!pauses(end) && !isNot(words[end])) end++; return end; };
  /** “I can't find it”, “nobody sells the one in my photo”, “not the red one in my photo”; not “don't find the one in my photo”. */
  const aboutItem = (at: number) => {
    const next = words[at + 1] ?? "", toYou = words[at]!.endsWith("n't") && next === "you", end = clauseEnd(at), cannot = ["can't", "cant", "cannot", "nobody"].includes(words[at]!);
    if (!toYou && isOrder(at) && (["you", "u", "una", "make", "let"].includes(words[at - 1] ?? "") || !(cannot || ["be", "as", "the", "a", "more", "less", "shop", "seller", "way"].includes(next)))) return false;
    if (words.slice(toYou ? at + 2 : at + 1, end).some((word) => ABOUT_USE.has(word))) return false;
    let to = at + 1;
    while (to < end && object(to) === undefined) to++;
    if (to === end || words.slice(to, end).some((word) => DONE_TO_IT.test(word))) return false;
    // “I don't want the red bag in my photo”, but not “I don't want the child in my photo online”
    if ((UNWILLING.has(next) || ["have", "ok", "okay", "happy", "comfortable"].includes(next)) && photo(to) !== undefined && photo(to)! < end) return false;
    const before = words[to - 1]!;
    // “find it”, “like this one”, “match my photo”
    if (photo(to) === undefined ? SAID_OF_IT.has(before) || (toYou && before === "have") : ["match", "matches"].includes(before)) return toYou || cannot || (!isOrder(at) && (!UNWILLING.has(next) || next === before));
    // “the one in my photo”, “the red bag for the picture”: a thing, and the photo only says which
    return ["in", "on", "for", "dey"].includes(before) && !/(?:ed|ing)$/.test(words[to - 2]!) && to - 3 >= at && words.slice(Math.max(at, to - 4), to - 1).some((word) => THE.has(word) || ["one", "ones", "what"].includes(word));
  };
  for (let at = 0; at < size; at++) {
    if (!isNot(words[at])) continue;
    const next = words[at + 1] ?? "";
    // “don't ignore my photo”, “don't leave it out”, “don't forget to use it”
    if (["ignore", "forget", "skip", "exclude", "omit", "disregard", "miss", "overlook"].includes(next)) settle(at, atBreak(object(at + 2)));
    if (next === "leave") settle(at, words[at + 2] === "out" ? atBreak(object(at + 3)) : words[object(at + 2) ?? size] === "out" ? atBreak(object(at + 2)! + 1) : undefined);
    if (["forget", "hesitate"].includes(next) && words[at + 2] === "to" && !isNot(words[at + 3])) settle(at, at + 3);
    // “why don't you use my photo?”
    if (words[at - 1] === "why" && USE.has(words[next === "you" ? at + 2 : at + 1] ?? "")) settle(at, at + 2);
    if (aboutItem(at)) settle(at, clauseEnd(at));
  }

  /** The photo this “not” reaches: in its clause, or past a comma while a list goes on or no new request starts. The next “not” has its own reach. */
  const reached = (at: number): number | undefined => {
    const narrow = ["not", "no", "none", "nothing", "without"].includes(words[at]!) && !FORBIDDEN.has(words[at + 1] ?? "");
    for (let to = at + 1; to < size && words[to] !== "." && !isNot(words[to]); to++) {
      if (words[to] === ",") {
        const listGoesOn = ["or", "nor"].includes(words[to + 1] ?? "") || ["or", "and", "nor", ","].includes(words[to + 2] ?? "");
        const request = REQUEST.has(words[to + 1] ?? "") || (LEAD.has(words[to + 1] ?? "") && REQUEST.has(words[to + 2] ?? ""));
        if ((narrow && to === at + 1) || (to > at + 1 && !listGoesOn && (narrow || request))) return undefined;
      } else if (object(to) !== undefined) return to;
    }
    return undefined;
  };
  let refused = false, unclear = false;
  // “Absolutely not. That's my son.”
  for (let from = 0, to = 0; to <= size; to++) if (pauses(to)) {
    const clause = words.slice(from, to);
    if (onlyNo(clause) && clause.some((word) => FIRM.has(word))) unclear = true;
    from = to + 1;
  }
  for (let at = 0; at < size; at++) {
    const word = words[at]!, next = words[at + 1] ?? "";
    if (settled[at]) continue;
    if (isNot(word)) {
      const to = reached(at), before = words[at - 1] ?? "";
      const between = to === undefined ? [] : words.slice(at + 1, to).filter((each) => !isMark(each));
      const unwilling = ["i", "we"].includes(before) && UNWILLING.has(next);
      if (to !== undefined) unclear = true;
      // “no need to send more pictures” may be about other pictures
      if (to !== undefined && !["a", "an", "more", "extra"].includes(words[to - 1]!)) {
        if (unwilling) {
          // “I don't want my photo used”, “I don't want it shown”, “I can't let you copy it”; not “I don't want it in red”
          refused ||= next !== "like" && isPhoto(photo(at + 2)! - 1) || (to === at + 2 && DONE_TO_IT.test(words[to + 1] ?? ""))
            || (between.length > 1 && !(between[1] === "to" && photo(to) === undefined) && !between.slice(1).some((each) => ABOUT_ITEMS.has(each)));
        } else if (["no", "not", "without"].includes(word) && !["is", "was", "there"].includes(before) && photo(to) !== undefined && between.every((each) => ["with", "from", "by", "using"].includes(each))) {
          refused = true; // “no photos”, “in words, not with my photo”
        } else if ((isOrder(at) && !(word === "no" && next === "be") && !(next === "you" && words[at + 2] !== "dare")) || FORBIDDEN.has(next) || word === "without") {
          refused ||= between.length > 0 && !between.some((each) => ABOUT_ITEMS.has(each));
        }
      }
      // “Don't. That's mine.”, “don't share”
      if (["don't", "dont", "dnt", "never"].includes(word)) {
        if (pauses(at + 1)) startsClause(at) ? refused = true : unclear = true;
        else if (pauses(at + 2) && startsClause(at) && !ABOUT_ITEMS.has(next)) unclear = true;
      }
      // “my photo no dey for this”, “that is not yours to use”; not “this is not my size”
      for (let back = at - 1; back >= Math.max(0, at - 3) && !isMark(words[back]); back--) {
        if (isPhoto(back)) refused ||= ["must", "should", "may", "can"].includes(words[back + 1]?.replace(/n't$/, "") ?? "");
        if (isIt(back) && startsClause(back)) for (let rest = at + 1; !pauses(rest) && rest < at + 8; rest++) if (ABOUT_USE.has(words[rest]!) || words[rest] === "for" || rest > at + 3) unclear = true;
      }
    } else if ((EXCLUDE.has(word) || SET_ASIDE.has(word)) && startsClause(at)) {
      const early = ASIDE.has(next), after = object(early ? at + 2 : at + 1);
      if (after !== undefined) {
        unclear = true;
        refused ||= EXCLUDE.has(word) || early || ASIDE.has(words[after] ?? "") || (word === "leave" && atBreak(after) !== undefined);
      } else if (reached(at) !== undefined) unclear = true;
    } else if (word === "instead" && next === "of" && photo(words[at + 2] === "using" ? at + 3 : at + 2) !== undefined) refused = true;
    else if (RELUCTANT.has(word) && (named || words.slice(Math.max(0, at - 4), at).some((_, index) => isIt(Math.max(0, at - 4) + index)))) unclear = true;
    else if (named && word === "who" && ["said", "told", "gave", "asked", "allowed"].includes(next)) unclear = true;
    else if (["only", "just"].includes(word) && words.slice(Math.max(0, at - 2), at + 6).some((near) => SAID.has(near))) unclear = true;
    else if (isPhoto(at) && !goesBy(words, at)) unclear = true;
    // “No. That's my wife.”
    else if (word === "my" && words[at - 1] === "is" && isIt(at - 2) && isNot(plain[0])) unclear = true;
    // “bin it”, and nothing else
    else if (plain.length <= 4 && IT.has(next) && pauses(at + 2) && startsClause(at) && !LEAD.has(word) && !KNOWN.has(word)) unclear = true;
  }
  // “Use my photo but don't share it” and “yes, but don't keep it” say both.
  return refused && !asked ? "refused" : refused || unclear ? "unclear" : "clear";
}

/** The words just before the photo ask Neo to go by it, or the photo “shows” something. */
function goesBy(words: string[], at: number): boolean {
  let back = at - 1;
  while (back >= Math.max(0, at - 3) && !isMark(words[back]) && !["with", "to"].includes(words[back]!) && !GOES_BY.has(words[back]!)) back--;
  const before = words[back] ?? "", earlier = words.slice(Math.max(0, back - 4), back);
  if (before === "with") return earlier.some((word) => ["find", "search", "check", "look", "shop", "compare", "do"].includes(word));
  if (before === "to") return ["similar", "close", "closest", "compared"].includes(words[back - 1] ?? "");
  if (before === "like") return !["i", "i'd", "we", "we'd", "would"].includes(words[back - 1] ?? "");
  if (before === "from") return words[back - 1] !== "away";
  return GOES_BY.has(before) || ["show", "shows"].includes(words[at + 1] ?? "");
}
