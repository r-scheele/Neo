import { envSourceFromDotEnv } from "../src/shared/env";

const source = envSourceFromDotEnv();
const required = [
  "META_WHATSAPP_ACCESS_TOKEN",
  "META_WHATSAPP_BUSINESS_ACCOUNT_ID",
  "META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID",
] as const;
const missing = required.filter((key) => !source[key]?.trim());

if (missing.length > 0) {
  console.log(JSON.stringify({
    status: "skipped",
    reason: "Meta DRAFT Flow validation requires configured credentials and an exact DRAFT buyer-checkout Flow.",
    missing,
  }));
} else {
  // The existing protected command rejects a non-DRAFT Flow, uploads only the
  // canonical asset, and never publishes as part of validation.
  process.argv = [...process.argv.slice(0, 2), "--validate-buyer-checkout"];
  await import("./meta-commerce-setup");
}
