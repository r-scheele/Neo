/**
 * PINs, passwords, passcodes and card codes a person types must not reach a hosted model or be stored.
 * Typed text fails closed: a message that names one of these is withheld whole unless it is plainly a question or a
 * description made of everyday words. Matching a value out of free wording leaked too often to be relied on.
 */
export const REDACTED_SECRET = "[REDACTED SECRET]";
export const WITHHELD_MESSAGE = "[REDACTED SECRET: message mentioning a password or PIN]";
// For a message that also carries an identity number or one-time code, so the existing identity notice still applies.
export const WITHHELD_IDENTITY_MESSAGE = "[REDACTED SECRET: message mentioning an OTP, password or PIN]";

/** The whole message was withheld. No model may see the turn, not even the notice that replaced it. */
export function isWithheldMessage(text: string | undefined): boolean {
  return text === WITHHELD_MESSAGE || text === WITHHELD_IDENTITY_MESSAGE;
}

const SECRET_TERM = /(?<![\p{L}])(?:(?:my)?pins?(?:\s*code)?|p(?:\.\s*|\s+)i(?:\.\s*|\s+)n|c\.\s*v\.\s*v|(?:my)?(?:pass[\s\p{Pd}]*(?:word|wrd|code|phrase)|pas+word|passward|passwrd)s?|pwd|pw|cvv2?|cvc2?|otp|(?:security|card|atm|secret)\s+(?:code|number)|(?:three|3)\s+digits?\s+(?:at|on|behind)\b|the\s+code\s+(?:is|na)|(?:seed|recovery)[\s\p{Pd}]*phrase|api[\s\p{Pd}_]*key|(?:access|auth|refresh|secret)[\s\p{Pd}_]*(?:token|key)|client[\s\p{Pd}_]*secret|log[\s-]?in(?:\s+details)?\s*(?:is\b|na\b|[:=]))(?![\p{L}])/iu;
// “my code is 4821” names no kind of code; it counts only beside a number.
const OWN_CODE = /\bmy\s+code\b/iu;
// Pins that are places or things.
const OTHER_PIN = /\b(?:location|map|drop(?:ped|ping)?(?:\s+a)?|put\s+a|lapel|hair|safety|bobby|drawing|rolling|push|bowling)\s+pins?\b|\bpins?[\s-]+(?:badges?|oak|striped)\b/giu;
// Every word a harmless mention may use. Anything else beside a secret's name could be the secret.
const EVERYDAY = new Set((
  "a about abeg account after again all already also am an and any anyone anymore app are around as ask asking at atm away " +
  "back badge bank be bearer because been before being believe best better between blank blocked brother budget but buy by " +
  "call can can't cannot card carefully chance change changed changing check choose code come correct could couldn't create " +
  "dashboard date day days dey didn't different disappeared do does doesn't doing don done don't down during e each email " +
  "enter error even ever every example expire expired expires fail failed failing fails field fine first fix for forget " +
  "forgot forgotten from get gets getting give go going good got had has hasn't have haven't having he hello help her here " +
  "hi him his how i i'm if in incorrect instead into invalid is isn't issue it its it's just keep keeps kindly know last " +
  "later let like link locked log logged login long longer look lost make manage manager matter may me mean message might " +
  "mine minute missing mistake mobile money more morning must my na need needed needs neo never new next night no not note " +
  "nothing now number of off ok okay old on once one only open option options or order other our out over own page password " +
  "passwords passcode passphrase pass word phone pin pins code please pls policy possible private problem properly protect " +
  "protected question quickly reach reason receive received recover recovery rejected refused declined remember remind " +
  "reminder remove request require required requirement requires rule rules reset resetting right router safe safely same " +
  "say says screen secure security see seed send sent set setting settings share shared sharing she shop should show since " +
  "sir so some someone something sorry still stolen stop stopped store strong support sure tell than thank thanks that " +
  "that's the their them then there these they thing this time to today told tomorrow tonight too try trying two " +
  "understand unable until up update us use used user using verify very via wahala wait want was way we weak website well " +
  "were what what's when where whether which who why wifi will with without won't work worked working works would wouldn't " +
  "write wrong yes yesterday yet you your " +
  "monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september " +
  "october november december am pm naira ngn price under below paid pay cost costs buy sell item items i've you're " +
  "phrase api key token cvv cvc otp pwd what is ready characters character letters numbers digits minimum least " +
  "seems seem resolve letting iphone bought " +
  "road street avenue close flights flight rice arrived suit striped delivery address removed looked had without"
).split(/\s+/));
// Numbers that are plainly something else, taken out before looking for a value.
const OTHER_NUMBERS: readonly RegExp[] = [
  /\bNEO-[\w-]+/giu,
  /(?:₦|\$|\bNGN\b|\bN(?=\s?\p{Nd}))\s?\p{Nd}[\p{Nd},.]*(?:\s?(?:k|m)\b)?/giu,
  /(?<![\p{Nd},])\p{Nd}{1,3}(?:,\p{Nd}{3})+(?![\p{Nd},])/gu,
  /\b\p{Nd}{1,2}[\/.]\p{Nd}{1,2}[\/.](?:19|20)\p{Nd}{2}\b|\b(?:19|20)\p{Nd}{2}-\p{Nd}{2}-\p{Nd}{2}\b/gu,
  /\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+(?:19|20)\p{Nd}{2}\b/giu,
  /-?\p{Nd}{1,3}\.\p{Nd}{3,}\s*,\s*-?\p{Nd}{1,3}\.\p{Nd}{3,}/gu,
  /\b(?:budget|price|under|below|paid)\s+(?:(?:is|of|na)\s+)?\p{Nd}+\s?(?:k|m|naira)?\b/giu,
  /\b(?:for|pay)\s+\p{Nd}+\s?(?:k|m|naira)\b/giu,
  /\b\p{Nd}+\s?(?:gb|tb|mb|mah|hz)\b/giu,
];
const DIGIT_WORD = String.raw`(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)`;
// Three or more digits, spaced or separated in any way, or spelled out.
const VALUE = new RegExp(String.raw`\p{Nd}(?:[\s.,\/*_|\p{Pd}]{0,4}\p{Nd}){2}|(?<!\p{L})(?:${DIGIT_WORD}[\s\p{Pd},]+){2,}${DIGIT_WORD}(?!\p{L})`, "iu");
// “my password for the bank app is …” states the value, whatever shape it has: a phone number, a price or a date.
// Commas end the statement, so “I forgot my PIN, budget is 150000” is not one.
const STATED_NUMBER = new RegExp(`${SECRET_TERM.source}(?:\\s+[\\p{L}'’]+){0,6}?(?:\\s*(?:(?<!\\p{L})(?:is|na|be|ni|now)(?!\\p{L})|[:=]))+\\s*(?:(?:the|my|number)\\s+)*[+₦$(]*\\p{Nd}`, "iu");
const MARKERS = [WITHHELD_IDENTITY_MESSAGE, WITHHELD_MESSAGE, REDACTED_SECRET];

// Field names whose value is a secret in pasted or structured data. Protocol ids and the flow token are not among them.
const KEY = String.raw`(?:pin|card_?pin|password|passcode|pwd|cvv2?|cvc2?|security_?code|otp|access_?token|refresh_?token|client_?secret|secret(?:_?key)?|api_?key)`;
const UNSET = String.raw`(?!\[REDACTED)`;
const pattern = (source: string) => new RegExp(source, "giu");
// A field already cut says nothing more, so a second pass leaves it alone.
const CUT_FIELD = pattern(String.raw`["'\\]*${KEY}["'\\]*\s*:\s*["'\\]*\[REDACTED SECRET\]`);

const ONE_TIME_CODE = String.raw`(?:verification|confirmation|activation|authentication|login|log[\s-]in|sign[\s-]?in|one[\s-]time)\s+code`;
// What may stand between the label and its number. An order, a price or a call to make is about another number.
const CODE_GAP = String.raw`(?:(?!\b(?:order|budget|price|call|phone|number|since|neo-))[^\p{Nd}₦$.,!?]){0,30}`;
// Four to ten digits, so a whole phone number beside these words is left alone.
const CODE_DIGITS = String.raw`(?<!\p{Nd}[ \p{Pd}]?)\p{Nd}(?:[ \p{Pd}]?\p{Nd}){3,9}(?![ \p{Pd}]?\p{Nd})`;

// Forms with an exact shape are cut out precisely.
const PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [pattern(String.raw`("${KEY}"\s*:\s*")${UNSET}(?:\\.|[^"\\\r\n])+`), `$1${REDACTED_SECRET}`],
  [pattern(String.raw`(\\"${KEY}\\"\s*:\s*\\")${UNSET}[^"\r\n]+?(?=\\")`), `$1${REDACTED_SECRET}`],
  [pattern(String.raw`('${KEY}'\s*:\s*')${UNSET}[^'\r\n]+`), `$1${REDACTED_SECRET}`],
  [pattern(String.raw`(["']${KEY}["']\s*:\s*)\p{Nd}+`), `$1${REDACTED_SECRET}`],
  [pattern(String.raw`([?&#](?:access_token|token|secret|password|pwd|api_?key)=)${UNSET}[^&\s#]+`), `$1${REDACTED_SECRET}`],
  [pattern(String.raw`(:\/\/[^\/\s:@]+:)${UNSET}[^\/\s@]+(?=@)`), `$1${REDACTED_SECRET}`],
  [/(\b[Bb]earer\s+)(?=[\w.-]*(?:\d|[a-z][A-Z]))[\w.-]{6,}/gu, `$1${REDACTED_SECRET}`],
  [/\b(?:sk|pk|rk)[_-](?:live|test)[_-][\w-]{8,}/gu, REDACTED_SECRET],
  [pattern(String.raw`(\b${ONE_TIME_CODE}\b${CODE_GAP})${CODE_DIGITS}`), `$1${REDACTED_SECRET}`],
  [pattern(String.raw`${CODE_DIGITS}(?=\s+(?:is|na|as)\s+(?:\p{L}+\s+){0,3}${ONE_TIME_CODE}\b)`), REDACTED_SECRET],
  [pattern(String.raw`(?<![\p{Nd}])(?:\p{Nd}{4}[ \p{Pd}]){3}\p{Nd}{1,7}(?!\p{Nd})`), REDACTED_SECRET],
  [pattern(String.raw`(\bcard\b(?:[\s:=]|\b(?:number|no|is|na)\b)*)\p{Nd}{13,19}(?!\p{Nd})`), `$1${REDACTED_SECRET}`],
];

// True when a message names a secret and holds anything that could be one.
function mayDisclose(text: string): boolean {
  const named = MARKERS.reduce((value, marker) => value.split(marker).join(" "), text.replace(CUT_FIELD, " ")).replace(OTHER_PIN, " ");
  const term = SECRET_TERM.test(named);
  if (!term && !OWN_CODE.test(named)) return false;
  if (STATED_NUMBER.test(named)) return true;
  const rest = OTHER_NUMBERS.reduce((value, other) => value.replace(other, " "), named.replace(/’/g, "'"));
  if (VALUE.test(rest)) return true;
  if (!term) return false;
  // A run of symbols, or any word outside the everyday list, may be the value itself.
  if (/(?<!\S)[^\p{L}\p{N}\s]*[@#$%^&*]{2,}[^\p{L}\p{N}\s]*(?!\S)/u.test(rest)) return true;
  return (rest.toLowerCase().match(/[\p{L}\p{M}\p{Nd}]+(?:'\p{L}+)*/gu) ?? [])
    .some(word => !/^\p{Nd}{1,2}(?:st|nd|rd|th|am|pm|k)?$/u.test(word) && !EVERYDAY.has(word));
}

export function redactSecrets(text: string): string {
  const cut = PATTERNS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), text);
  return mayDisclose(cut) ? WITHHELD_MESSAGE : cut;
}

const SECRET_KEY = new RegExp(`^${KEY}$`, "i");

/** Every string inside a value about to leave Neo, and any value held under a secret field name. */
export function redactSecretsDeep<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value) as T;
  if (Array.isArray(value)) return value.map(redactSecretsDeep) as T;
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, SECRET_KEY.test(key) && (typeof item === "string" || typeof item === "number") ? REDACTED_SECRET : redactSecretsDeep(item)])) as T;
}
