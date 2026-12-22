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
  const international = digits.startsWith(rules.callingCode);
  if (text.startsWith("+") && !international) return { ok: false, reason: "invalid_phone" };
  const national = international ? digits.slice(rules.callingCode.length)
    : digits.startsWith(rules.trunkPrefix) ? digits.slice(rules.trunkPrefix.length) : digits;
  return rules.nationalMobile.test(national)
    ? { ok: true, e164: `+${rules.callingCode}${national}` }
    : { ok: false, reason: "invalid_phone" };
}

// Existing WhatsApp identities include older numbers outside the current mobile ranges.
const whatsAppIdentityRules = { ...nigerianMobileRules, nationalMobile: /^[789]\d{9}$/ };

export function normalizeNigerianWhatsAppPhone(value: string): string {
  const phone = parseLocalPhone(value, whatsAppIdentityRules);
  if (!phone.ok) throw new Error("Enter a valid Nigerian WhatsApp number.");
  return phone.e164;
}
