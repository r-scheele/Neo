import { createHash } from "node:crypto";
import { chmod, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { envSourceFromDotEnv, hasStagingEnvironmentMarkers } from "../src/shared/env";
import { normalizeNigerianWhatsAppPhone } from "../src/shared/phone";

const env = envSourceFromDotEnv();
const requestedPhone = argument("--phone");
const addPhone = process.argv.includes("--add-phone");
const requestSms = process.argv.includes("--request-sms");
const verifySms = process.argv.includes("--verify-sms");
if ((addPhone || requestSms || verifySms) && (env.APP_ENV?.trim() === "staging" || hasStagingEnvironmentMarkers(env))) {
  throw new Error("Meta Homes provisioning mutations are unavailable in staging.");
}
const disabledRouteConfigPath = argument("--write-disabled-route-config");
const disabledRouteEnvironment = disabledRouteConfigPath ? routeEnvironment(argument("--route-environment")) : undefined;
const homesCredentialVersion = disabledRouteConfigPath
  ? routeCredentialVersion(argument("--homes-credential-version"))
  : "homes-meta-unconfigured";

if (!requestedPhone) {
  throw new Error("Usage: npm run brand:meta:homes:provision -- --phone=<Nigerian-number> [--add-phone] [--request-sms|--verify-sms] [--write-disabled-route-config=/tmp/neo-homes-route.json --route-environment=production --homes-credential-version=homes-meta-YYYY-MM-x]");
}

if (requestSms && verifySms) {
  throw new Error("Request a verification code and verify a verification code in separate runs.");
}
if (disabledRouteConfigPath && (addPhone || requestSms || verifySms)) {
  throw new Error("--write-disabled-route-config is read-only and cannot be combined with a Meta phone mutation.");
}

const normalizedPhone = normalizeNigerianWhatsAppPhone(requestedPhone);
const { countryCode, localNumber } = nigeriaPhoneParts(normalizedPhone);
const token = required(env.META_WHATSAPP_ACCESS_TOKEN, "META_WHATSAPP_ACCESS_TOKEN");
const businessAccountId = required(env.META_WHATSAPP_BUSINESS_ACCOUNT_ID, "META_WHATSAPP_BUSINESS_ACCOUNT_ID");
const version = env.META_GRAPH_API_VERSION?.trim() || "v25.0";

const registered = await graph(`/${encodeURIComponent(businessAccountId)}/phone_numbers?${new URLSearchParams({
  fields: "id,display_phone_number,verified_name,code_verification_status",
}).toString()}`, { token, version });
const registeredPhones = phoneRows(registered);
const existing = registeredPhones.find((item) => matchesPhone(item.display_phone_number, normalizedPhone));

if (existing && addPhone) {
  throw new Error("The supplied number is already attached to this WhatsApp business account. Refusing to create a duplicate; rerun only with --request-sms if a new verification code is intended.");
}

let phoneNumberId = existing?.id;
let action = "READ_ONLY";
if (!phoneNumberId && addPhone) {
  const created = await graph(`/${encodeURIComponent(businessAccountId)}/phone_numbers`, {
    token,
    version,
    method: "POST",
    form: {
      cc: countryCode,
      phone_number: localNumber,
      verified_name: "Neo Homes",
    },
  });
  phoneNumberId = stringField(created, "id", "Meta Homes phone-number ID");
  action = "PHONE_ATTACHED";
}

if (!phoneNumberId) {
  throw new Error("The supplied number is not attached to this WhatsApp business account. Rerun with --add-phone after confirming it is a fresh number dedicated to Neo Homes.");
}

if (requestSms) {
  await graph(`/${encodeURIComponent(phoneNumberId)}/request_code`, {
    token,
    version,
    method: "POST",
    form: {
      messaging_product: "whatsapp",
      code_method: "SMS",
      language: "en_US",
    },
  });
  action = action === "PHONE_ATTACHED" ? "PHONE_ATTACHED_AND_SMS_REQUESTED" : "SMS_REQUESTED";
}

if (verifySms) {
  const code = await readSmsCode();
  await graph(`/${encodeURIComponent(phoneNumberId)}/verify_code`, {
    token,
    version,
    method: "POST",
    form: { code },
  });
  action = "SMS_VERIFIED";
}

const status = await graph(`/${encodeURIComponent(phoneNumberId)}?fields=verified_name,status,quality_rating,code_verification_status`, { token, version });
const verificationStatus = typeof status.code_verification_status === "string" ? status.code_verification_status : undefined;
const numberStatus = typeof status.status === "string" ? status.status : undefined;
const qualityRating = typeof status.quality_rating === "string" ? status.quality_rating : undefined;

if (disabledRouteConfigPath) {
  const commercePhoneNumberId = required(env.META_WHATSAPP_PHONE_NUMBER_ID, "META_WHATSAPP_PHONE_NUMBER_ID");
  const commerce = registeredPhones.find((item) => item.id === commercePhoneNumberId);
  if (!commerce?.display_phone_number) {
    throw new Error("The configured Commerce phone number was not returned by this WhatsApp business account. Refusing to replace the implicit Commerce route.");
  }
  const routeConfig = JSON.stringify([
    {
      routeId: "commerce-primary",
      businessAccountId,
      phoneNumberId: commercePhoneNumberId,
      tenantId: "neo",
      domain: "commerce",
      environment: disabledRouteEnvironment,
      eventContractVersion: "neo-commerce-provider-events-v1",
      turnContractVersion: "neo-commerce-whatsapp-turn-v1",
      displayPhoneNumber: normalizeNigerianWhatsAppPhone(commerce.display_phone_number),
      credentialProfileId: "commerce-meta-primary",
      credentialVersion: "commerce-meta-unversioned",
      featureProfileId: "commerce-whatsapp-primary",
      templateProfileId: "commerce-templates-primary",
      flowProfileId: "commerce-flows-primary",
      evidenceProfileId: "commerce-release-primary",
      enabled: true,
    },
    {
      routeId: "homes-primary",
      businessAccountId,
      phoneNumberId,
      tenantId: "neo-homes",
      domain: "homes",
      environment: disabledRouteEnvironment,
      eventContractVersion: "neo-homes-provider-events-v1",
      turnContractVersion: "neo-homes-whatsapp-turn-v1",
      displayPhoneNumber: normalizedPhone,
      credentialProfileId: "homes-meta-primary",
      credentialVersion: homesCredentialVersion,
      featureProfileId: "homes-whatsapp-primary",
      templateProfileId: "homes-templates-primary",
      flowProfileId: "homes-flows-primary",
      evidenceProfileId: "homes-release-primary",
      enabled: false,
    },
  ]);
  const targetPath = temporaryRouteConfigPath(disabledRouteConfigPath);
  await writeFile(targetPath, routeConfig, { encoding: "utf8", mode: 0o600 });
  await chmod(targetPath, 0o600);
}

console.log(JSON.stringify({
  schemaVersion: "neo-meta-homes-phone-provision-v1",
  action,
  brand: "Neo Homes",
  displayNameRequested: "Neo Homes",
  phoneSha256: sha256(normalizedPhone),
  phoneNumberIdSha256: sha256(phoneNumberId),
  businessAccountIdSha256: sha256(businessAccountId),
  verificationStatus,
  numberStatus,
  qualityRating,
  ...(disabledRouteConfigPath ? { disabledRouteConfigWritten: true, homesCredentialVersion } : {}),
  nextAction: requestSms
    ? "Enter the one-time SMS code directly in WhatsApp Manager for this exact Neo Homes number. Do not paste an OTP or registration PIN into chat, source control, or a shell command. Then create a separate Homes credential profile, disabled route, and protected release evidence."
    : verifySms
      ? "Verification was submitted through Meta. Confirm the returned code-verification status before creating a separate Homes credential profile, disabled route, and protected release evidence."
      : action === "READ_ONLY" && verificationStatus === "VERIFIED" && numberStatus === "PENDING"
        ? "SMS verification is complete, but Meta still reports this number as PENDING. Keep the separate Homes route disabled until Meta reports CONNECTED and exact release qualification evidence is recorded."
      : action === "READ_ONLY"
      ? "Read-only status only. Enter the one-time SMS code directly in WhatsApp Manager when it is available; do not paste it into chat, source control, or a shell command."
      : "No SMS was requested. Use --request-sms only when the number owner is ready to enter the code directly in WhatsApp Manager.",
}, null, 2));

function phoneRows(payload: Record<string, unknown>): Array<{ id: string; display_phone_number?: string }> {
  if (!Array.isArray(payload.data)) return [];
  return payload.data.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    return typeof record.id === "string" && record.id.trim()
      ? [{ id: record.id, ...(typeof record.display_phone_number === "string" ? { display_phone_number: record.display_phone_number } : {}) }]
      : [];
  });
}

function nigeriaPhoneParts(value: string): { countryCode: string; localNumber: string } {
  if (!value.startsWith("+234")) throw new Error("Neo Homes provisioning currently requires a Nigerian number.");
  return { countryCode: "234", localNumber: value.slice(4) };
}

function matchesPhone(candidate: string | undefined, expected: string): boolean {
  if (!candidate) return false;
  try {
    return normalizeNigerianWhatsAppPhone(candidate) === expected;
  } catch {
    return false;
  }
}

async function graph(path: string, input: {
  token: string;
  version: string;
  method?: "GET" | "POST";
  form?: Record<string, string>;
}): Promise<Record<string, unknown>> {
  const response = await fetch(`https://graph.facebook.com/${input.version}${path}`, {
    method: input.method ?? "GET",
    headers: { authorization: `Bearer ${input.token}` },
    body: input.form ? new URLSearchParams(input.form) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json() as Record<string, unknown>;
  if (!response.ok) {
    const error = payload.error;
    const message = error && typeof error === "object" && "message" in error && typeof error.message === "string"
      ? error.message
      : `Meta Graph request failed (${response.status}).`;
    throw new Error(message);
  }
  return payload;
}

function argument(name: string): string | undefined {
  const value = process.argv.find((item) => item.startsWith(`${name}=`));
  return value?.slice(name.length + 1).trim() || undefined;
}

function required(value: string | undefined, label: string): string {
  const result = value?.trim();
  if (!result) throw new Error(`${label} is required.`);
  return result;
}

function stringField(value: Record<string, unknown>, key: string, label: string): string {
  const result = value[key];
  if (typeof result !== "string" || !result.trim()) throw new Error(`${label} was not returned by Meta.`);
  return result;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function temporaryRouteConfigPath(value: string): string {
  const target = resolve(value);
  if (!target.startsWith("/tmp/")) {
    throw new Error("--write-disabled-route-config must write beneath /tmp.");
  }
  return target;
}

function routeEnvironment(value: string | undefined): "local" | "test" | "production" {
  if (value === "local" || value === "test" || value === "production") return value;
  throw new Error("--write-disabled-route-config requires --route-environment=local, test, or production.");
}

function routeCredentialVersion(value: string | undefined): string {
  const version = value?.trim() || "homes-meta-unconfigured";
  if (/^homes-meta-(?:unconfigured|\d{4}-\d{2}-[a-z0-9]+)$/.test(version)) return version;
  throw new Error("--homes-credential-version must be homes-meta-unconfigured or homes-meta-YYYY-MM-x.");
}

async function readSmsCode(): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("--verify-sms requires an interactive terminal so the SMS code is never passed as a command argument.");
  }

  process.stdout.write("Enter the Neo Homes SMS verification code: ");
  process.stdin.setRawMode?.(true);
  process.stdin.resume();

  try {
    const code = await new Promise<string>((resolve, reject) => {
      let value = "";
      const onData = (chunk: Buffer) => {
        for (const character of chunk.toString("utf8")) {
          if (character === "\r" || character === "\n") {
            cleanup();
            process.stdout.write("\n");
            resolve(value);
            return;
          }
          if (character === "\u0003") {
            cleanup();
            reject(new Error("SMS verification was cancelled."));
            return;
          }
          if (character === "\u007f") {
            value = value.slice(0, -1);
            continue;
          }
          if (/\d/.test(character) && value.length < 12) value += character;
        }
      };
      const cleanup = () => process.stdin.off("data", onData);
      process.stdin.on("data", onData);
    });
    if (!/^\d{6,12}$/.test(code)) throw new Error("The SMS verification code must contain 6 to 12 digits.");
    return code;
  } finally {
    process.stdin.setRawMode?.(false);
    process.stdin.pause();
  }
}
