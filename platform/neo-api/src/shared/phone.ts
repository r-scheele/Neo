export type PhoneRules = {
  callingCode: string;
  trunkPrefix: string;
  nationalMobile: RegExp;
};

export const nigerianMobileRules: PhoneRules = {
  callingCode: "234",
  trunkPrefix: "0",
  nationalMobile: /^(?:70[1-8]|7[12]\d|80[1-9]|81[0-8]|90[1-9]|91[1-6])\d{7}$/,
};

export function parseLocalPhone(value: string, rules: PhoneRules):
  { ok: true; e164: string } | { ok: false; reason: "invalid_phone" | "phone_extension" } {
  const text = value.trim();
  if (/(?:\bext\.?|x|#|;ext=)\s*\d+$/i.test(text)) return { ok: false, reason: "phone_extension" };
  if (text.length > 40 || !/^\+?(?:\d|\(\d+\))(?:[ .-]?(?:\d|\(\d+\)))*$/.test(text)) {
    return { ok: false, reason: "invalid_phone" };
  }
  const digits = text.replace(/\D/g, "");
  if (text.startsWith("+") && !digits.startsWith(rules.callingCode)) return { ok: false, reason: "invalid_phone" };
  const e164 = canonicalFromDigits(digits, rules);
  return e164 ? { ok: true, e164 } : { ok: false, reason: "invalid_phone" };
}

function canonicalFromDigits(digits: string, rules: PhoneRules): string | undefined {
  const national = digits.startsWith(rules.callingCode) ? digits.slice(rules.callingCode.length)
    : digits.startsWith(rules.trunkPrefix) ? digits.slice(rules.trunkPrefix.length) : digits;
  return rules.nationalMobile.test(national) ? `+${rules.callingCode}${national}` : undefined;
}

// Stored WhatsApp identity callers retain their original normalization contract for Nigerian numbers.
// A "+" number outside 234 is another country's and is kept as written; without "+" a number is read as Nigerian.
const whatsAppIdentityRules = { ...nigerianMobileRules, nationalMobile: /^[789]\d{9}$/ };

export function normalizeNigerianWhatsAppPhone(value: string): string {
  // "+44 (0)7700 900123" writes the trunk zero that is not dialled from abroad.
  const text = value.trim().replace(/^(\+[\d ]+?)[ -]?\(0\)/, "$1");
  const digits = text.replace(/\D/g, "");
  const foreign = text.startsWith("+") && !digits.startsWith(whatsAppIdentityRules.callingCode);
  const canonical = foreign
    ? (/^\+(?:\d|\(\d+\))(?:[ .-]?(?:\d|\(\d+\)))*$/.test(text) && /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : undefined)
    : canonicalFromDigits(digits, whatsAppIdentityRules);
  if (!canonical) throw new Error("Enter a valid WhatsApp number. Outside Nigeria, start with + and the country code.");
  return canonical;
}
