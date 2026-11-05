import { createHash } from "node:crypto";

import { createBuyerCheckoutFlowSession } from "../../../whatsapp/neo-commerce/src/buyer-checkout-flow";
import { findUserByPhoneNumber } from "../src/commerce/commerce";
import { openDatabase, type AppDatabase } from "../src/shared/db";
import { readEnv, type RuntimeEnv } from "../src/shared/env";
import { normalizeNigerianWhatsAppPhone } from "../src/shared/phone";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";

type CanaryOptions = {
  confirmedFlowId: string;
  confirmedRecipient: string;
  query: string;
};

type CommerceCounts = {
  carts: number;
  orders: number;
  payments: number;
  pendingActions: number;
  shipmentQuotes: number;
  shipments: number;
  inventoryReservations: number;
};

const env = readEnv();
const options = parseCommand(process.argv.slice(2));
const result = await runCanary(env, options);
console.log(JSON.stringify(result, null, 2));

async function runCanary(runtime: RuntimeEnv, input: CanaryOptions) {
  if (runtime.APP_ENV !== "production") throw new Error("The buyer-checkout Flow canary runs only inside the production deployment.");
  if (runtime.WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED) throw new Error("Disable global buyer-checkout Flow entry before running the draft canary.");

  const recipient = normalizeNigerianWhatsAppPhone(input.confirmedRecipient);
  const configuredRecipient = normalizeNigerianWhatsAppPhone(required(runtime.META_WHATSAPP_TEST_RECIPIENT_PHONE, "META_WHATSAPP_TEST_RECIPIENT_PHONE"));
  if (recipient !== configuredRecipient) throw new Error("The confirmed recipient must exactly match META_WHATSAPP_TEST_RECIPIENT_PHONE.");
  if (!(runtime.CLOSED_BETA_PHONE_NUMBERS ?? []).includes(recipient)) throw new Error("The configured Flow canary recipient must be in CLOSED_BETA_PHONE_NUMBERS.");

  const flowId = required(runtime.META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID, "META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID");
  if (input.confirmedFlowId !== flowId) throw new Error("The confirmed Flow ID must exactly match META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID.");
  const flow = await readFlow(runtime, flowId);
  if (flow.status !== "DRAFT") throw new Error(`The canary requires a DRAFT Flow; Meta reports ${flow.status}.`);
  if (flow.validationErrors !== 0) throw new Error(`The canary requires zero Flow validation errors; Meta reports ${flow.validationErrors}.`);

  const db = openDatabase(required(runtime.DATABASE_URL, "DATABASE_URL"));
  try {
    const user = await findUserByPhoneNumber(db, recipient);
    if (!user) throw new Error("The configured canary recipient does not have a Neo user record.");
    const session = await db.queryOne<{ id: string; user_id: string | null; automation_status: string }>(
      `SELECT id, user_id, automation_status FROM chat_sessions
       WHERE conversation_identity = $1 ORDER BY last_message_at DESC, id DESC LIMIT 1`,
      [`whatsapp:${recipient}`],
    );
    if (!session || session.user_id !== user.id) throw new Error("The configured canary recipient does not have a bound WhatsApp session.");
    if (session.automation_status !== "active") throw new Error("The canary refuses to interrupt a support-paused WhatsApp session.");
    const pending = await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM pending_actions WHERE chat_session_id = $1 AND status IN ('awaiting_confirmation', 'confirmed', 'executing')",
      [session.id],
    );
    if (Number(pending?.count ?? 0) !== 0) throw new Error("The canary refuses to interrupt an active confirmation or execution.");

    const before = await commerceCounts(db);
    const launch = await createBuyerCheckoutFlowSession(db, {
      actorUserId: user.id,
      chatSessionId: session.id,
      query: input.query,
      tokenSecret: required(runtime.AUTH_SESSION_SECRET, "AUTH_SESSION_SECRET"),
    });
    const provider = createMetaWhatsAppProviderFromEnv(runtime);
    let delivery;
    try {
      delivery = await provider.sendMessage({
        toPhoneNumber: recipient,
        messageType: "interactive",
        body: `Neo Commerce buyer checkout device canary for “${input.query}”.`,
        interactive: {
          type: "flow",
          body: `Neo Commerce buyer checkout device canary for “${input.query}”.`,
          footerText: "Draft test only. No order or payment is created.",
          buttonText: "View options",
          flowId,
          flowToken: launch.flowToken,
          screen: launch.startScreen,
          flowAction: "data_exchange",
          flowMode: "draft",
        },
        commandContext: {
          commandId: `buyer-checkout-flow-canary:${launch.session.id}`,
          idempotencyKey: `buyer-checkout-flow-canary:${launch.session.id}`,
          attempt: 1,
          timeoutMs: 10_000,
          traceId: `buyer-checkout-flow-canary:${launch.session.id}`,
        },
      });
    } catch (error) {
      await failFlowSession(db, launch.session.id, "canary_send_failed");
      throw error;
    }
    const after = await commerceCounts(db);
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      await failFlowSession(db, launch.session.id, "canary_commerce_count_changed");
      throw new Error("Commerce write counts changed during the Flow canary; investigate before continuing.");
    }

    return {
      live: true,
      flowStatus: flow.status,
      validationErrors: flow.validationErrors,
      flowIdHash: hash(flowId),
      recipientHash: hash(recipient),
      providerMessageIdHash: hash(delivery.providerMessageId),
      flowSessionIdHash: hash(launch.session.id),
      startScreen: launch.startScreen,
      matchCount: launch.matchCount,
      sellerCount: launch.sellerCount,
      expiresAt: launch.session.expiresAt,
      globalBuyerCheckoutEnabled: false,
      commerceWritesUnchanged: true,
      commerceCounts: after,
    };
  } finally {
    await db.close();
  }
}

async function failFlowSession(db: AppDatabase, sessionId: string, errorCode: string): Promise<void> {
  const now = new Date().toISOString();
  await db.execute(
    "UPDATE whatsapp_flow_sessions SET status = 'failed', last_error_code = $1, updated_at = $2 WHERE id = $3 AND status IN ('open', 'review_ready')",
    [errorCode, now, sessionId],
  );
}

async function commerceCounts(db: AppDatabase): Promise<CommerceCounts> {
  const count = async (table: string, where = "") => Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} ${where}`))?.count ?? 0);
  return {
    carts: await count("carts"),
    orders: await count("orders"),
    payments: await count("payments"),
    pendingActions: await count("pending_actions"),
    shipmentQuotes: await count("shipment_quotes"),
    shipments: await count("shipments"),
    inventoryReservations: await count("inventory_ledger", "WHERE type = 'order_reserved'"),
  };
}

async function readFlow(runtime: RuntimeEnv, flowId: string): Promise<{ status: string; validationErrors: number }> {
  const version = runtime.META_GRAPH_API_VERSION ?? "v25.0";
  const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(flowId)}?fields=id,status,validation_errors`, {
    headers: { authorization: `Bearer ${required(runtime.META_WHATSAPP_ACCESS_TOKEN, "META_WHATSAPP_ACCESS_TOKEN")}` },
    signal: AbortSignal.timeout(10_000),
  });
  const payload = await response.json() as { status?: unknown; validation_errors?: unknown; error?: { message?: unknown } };
  if (!response.ok) throw new Error(`Meta Flow inspection failed with HTTP ${response.status}: ${safeText(payload.error?.message)}`);
  return { status: safeText(payload.status), validationErrors: Array.isArray(payload.validation_errors) ? payload.validation_errors.length : 0 };
}

function parseCommand(argv: string[]): CanaryOptions {
  const args = new Map<string, string>();
  for (const argument of argv) {
    const index = argument.indexOf("=");
    if (!argument.startsWith("--") || index < 3) throw new Error(usage());
    const name = argument.slice(2, index);
    if (!["confirm-flow-id", "confirm-recipient", "query"].includes(name) || args.has(name)) throw new Error(usage());
    args.set(name, argument.slice(index + 1));
  }
  return {
    confirmedFlowId: required(args.get("confirm-flow-id"), "--confirm-flow-id"),
    confirmedRecipient: required(args.get("confirm-recipient"), "--confirm-recipient"),
    query: boundedQuery(required(args.get("query"), "--query")),
  };
}

function boundedQuery(value: string): string {
  const query = value.trim().replace(/\s+/g, " ");
  if (query.length < 2 || query.length > 120) throw new Error("--query must contain 2 to 120 characters.");
  return query;
}

function required(value: string | undefined, label: string): string {
  const text = value?.trim();
  if (!text) throw new Error(`${label} is required.`);
  return text;
}

function safeText(value: unknown): string {
  return typeof value === "string" ? value.slice(0, 300) : "unknown response";
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function usage(): string {
  return "Usage: npm run meta:buyer-checkout:canary -- --confirm-flow-id=<id> --confirm-recipient=<phone> --query=<catalogue query>";
}
