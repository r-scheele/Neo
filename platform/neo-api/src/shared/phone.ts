export function normalizeNigerianWhatsAppPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  const local = digits.startsWith("234") ? digits.slice(3) : digits.startsWith("0") ? digits.slice(1) : digits;

  if (!/^[789]\d{9}$/.test(local)) {
    throw new Error("Enter a valid Nigerian WhatsApp number.");
  }

  return `+234${local}`;
}
