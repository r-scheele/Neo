import { envSourceFromDotEnv } from "../src/env";
import { createMetaWhatsAppProvider } from "../src/whatsapp";

const env = envSourceFromDotEnv();
const accessToken = required(env.META_WHATSAPP_ACCESS_TOKEN, "META_WHATSAPP_ACCESS_TOKEN");
const phoneNumberId = required(env.META_WHATSAPP_PHONE_NUMBER_ID, "META_WHATSAPP_PHONE_NUMBER_ID");
const graphApiVersion = env.META_GRAPH_API_VERSION?.trim() || "v25.0";
const response = await fetch(
  `https://graph.facebook.com/${graphApiVersion}/${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name,quality_rating,status`,
  { headers: { authorization: `Bearer ${accessToken}` } },
);
const payload = (await response.json()) as {
  error?: { message?: string };
  quality_rating?: string;
  status?: string;
  verified_name?: string;
};

if (!response.ok) {
  throw new Error(`Meta WhatsApp credential check failed with HTTP ${response.status}: ${payload.error?.message ?? "unknown error"}`);
}

console.log(`Meta WhatsApp connected: ${payload.verified_name ?? "unnamed"} · ${payload.status ?? "unknown"} · ${payload.quality_rating ?? "unknown quality"}`);

if (process.argv.includes("--send")) {
  const recipient = required(env.META_WHATSAPP_TEST_RECIPIENT_PHONE, "META_WHATSAPP_TEST_RECIPIENT_PHONE");
  const provider = createMetaWhatsAppProvider({ accessToken, appSecret: required(env.META_APP_SECRET, "META_APP_SECRET"), phoneNumberId, graphApiVersion });
  const delivery = await provider.sendMessage({
    toPhoneNumber: recipient,
    messageType: "text",
    body: `Neo live WhatsApp smoke test ${new Date().toISOString()}`,
  });
  console.log(`Meta WhatsApp test message accepted: ${delivery.providerMessageId}`);
}

function required(value: string | undefined, name: string): string {
  const result = value?.trim();
  if (!result) throw new Error(`${name} is required in .env.`);
  return result;
}
