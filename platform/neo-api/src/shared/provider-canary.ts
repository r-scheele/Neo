import { configuredWhatsAppCertificationTarget } from "./whatsapp-routing";
import { createHash, randomUUID } from "node:crypto";

import { isRemoteDeployedEnv, type RuntimeEnv } from "./env";
import { createPaymentProviderFromEnv, type PaymentProvider } from "./payments";
import {
  providerCertificationTargetsFromEnv,
  requiredCertificationChecks,
  type ProviderCertificationCheck,
  type ProviderCertificationCheckName,
  type ProviderCertificationTarget,
} from "./provider-certification";
import { createLogisticsProviderFromEnv, type LogisticsProvider } from "./shipments";
import { createMinioCanaryStorageFromEnv, type MinioCanaryStorage } from "./uploads";
import { createMetaWhatsAppProviderFromEnv } from "./whatsapp-provider";
import { type WhatsAppProvider } from "./whatsapp-contracts";

export const AUTOMATED_CANARY_CAPABILITIES = ["whatsapp", "meta_catalogue", "payment", "refund", "logistics", "object_storage", "identity"] as const;
export type AutomatedCanaryCapability = (typeof AUTOMATED_CANARY_CAPABILITIES)[number];

export type ProviderCanaryLogisticsAddress = {
  id: string;
  recipientName: string;
  phoneNumber: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  country: "NG";
  landmark?: string;
  latitude?: number;
  longitude?: number;
};

export type ProviderCanaryLogisticsFixture = {
  live: true;
  environment: string;
  provider: "kwik" | "sendbox";
  label: string;
  pickup: ProviderCanaryLogisticsAddress;
  delivery: ProviderCanaryLogisticsAddress;
  totalValue: number;
  weightKg: number;
};

export type ProviderCanaryOperatorObservations = {
  live: true;
  target: ProviderCertificationTarget;
  reviewedBy: string;
  sourceReference: string;
  checks: ProviderCertificationCheck[];
};

export type ProviderCanaryOptions = {
  capability: AutomatedCanaryCapability;
  confirmedEnvironment: string;
  confirmedProvider?: string;
  sendWhatsAppMessage?: boolean;
  confirmedRecipient?: string;
  initializePayment?: boolean;
  customerEmail?: string;
  customerPhone?: string;
  amount?: number;
  executeRefund?: boolean;
  providerReference?: string;
  providerTransactionId?: string;
  refundReason?: string;
  quoteShipment?: boolean;
  logisticsFixture?: ProviderCanaryLogisticsFixture;
  exerciseObjectStorage?: boolean;
  operatorObservations?: ProviderCanaryOperatorObservations;
};

export type ProviderCanaryEvidence = {
  live: true;
  capability: AutomatedCanaryCapability;
  target: ProviderCertificationTarget;
  startedAt: string;
  completedAt: string;
  checks: ProviderCertificationCheck[];
  summary: {
    readyToRecord: boolean;
    passed: number;
    failed: number;
    externalActions: string[];
  };
};

export type ProviderCanaryCommand = {
  options: Omit<ProviderCanaryOptions, "operatorObservations">;
  outputPath: string;
  observationsFile?: string;
  logisticsFixtureFile?: string;
  overwrite: boolean;
};

type CredentialProbeInput = {
  credential: "current" | "invalid";
  timeoutMs: number;
};

export type ProviderCanaryDependencies = {
  now?: () => Date;
  metaCredentialProbe?: (input: CredentialProbeInput & { capability: "whatsapp" | "meta_catalogue" }) => Promise<unknown>;
  paymentCredentialProbe?: (input: CredentialProbeInput & { provider: "paystack" | "flutterwave" }) => Promise<unknown>;
  logisticsCredentialProbe?: (input: CredentialProbeInput & { provider: "kwik" | "sendbox" }) => Promise<unknown>;
  paymentProvider?: PaymentProvider;
  logisticsProvider?: LogisticsProvider;
  objectStorage?: MinioCanaryStorage;
  objectStorageCredentialProbe?: (input: CredentialProbeInput) => Promise<unknown>;
  identityCredentialProbe?: (input: CredentialProbeInput) => Promise<unknown>;
  whatsappProvider?: WhatsAppProvider;
};

const MANUAL_EVIDENCE = {
  callback_routing: "A reviewed deployed callback-route observation is required.",
  callback_signature: "A reviewed valid/invalid deployed signature observation is required.",
  duplicate_delivery: "A reviewed duplicate callback or command observation is required.",
  retry: "A reviewed provider-command retry observation is required.",
  ambiguous_outcome: "A reviewed ambiguous command outcome is required; the canary will not manufacture one.",
  reconciliation: "A reviewed durable reconciliation observation is required.",
  provider_outage: "A reviewed provider outage or controlled fault observation is required.",
  rollback: "A reviewed deployment or credential rollback observation is required.",
} satisfies Partial<Record<ProviderCertificationCheckName, string>>;

const CANARY_VALUE_FLAGS = new Set([
  "confirm-live", "output", "confirm-provider", "confirm-recipient", "customer-email", "customer-phone", "amount",
  "provider-reference", "provider-transaction-id", "reason", "observations-file", "logistics-fixture",
]);
const CANARY_BOOLEAN_FLAGS = new Set(["send-message", "initialize-payment", "execute-refund", "quote-shipment", "exercise-object-storage", "overwrite"]);

export function parseProviderCanaryCommand(argv: string[]): ProviderCanaryCommand {
  const positional = argv.filter((value) => !value.startsWith("--"));
  if (positional.length !== 1 || !AUTOMATED_CANARY_CAPABILITIES.includes(positional[0] as AutomatedCanaryCapability)) {
    throw new Error(`Capability must be one of: ${AUTOMATED_CANARY_CAPABILITIES.join(", ")}.\n${providerCanaryUsage()}`);
  }
  const args = new Map<string, string>();
  for (const argument of argv.filter((value) => value.startsWith("--"))) {
    const index = argument.indexOf("=");
    const name = argument.slice(2, index === -1 ? undefined : index);
    const value = index === -1 ? "true" : argument.slice(index + 1);
    if (!CANARY_VALUE_FLAGS.has(name) && !CANARY_BOOLEAN_FLAGS.has(name)) throw new Error(`Unknown canary option: --${name}.\n${providerCanaryUsage()}`);
    if (args.has(name)) throw new Error(`Duplicate canary option: --${name}.`);
    if (CANARY_VALUE_FLAGS.has(name) && index === -1) throw new Error(`--${name} requires a value using --${name}=<value>.`);
    if (CANARY_BOOLEAN_FLAGS.has(name) && value !== "true") throw new Error(`--${name} is a boolean flag and does not accept a value.`);
    args.set(name, value);
  }
  const capability = positional[0] as AutomatedCanaryCapability;
  if ((args.has("quote-shipment") || args.has("logistics-fixture")) && capability !== "logistics") throw new Error(`Logistics canary options require the logistics capability.\n${providerCanaryUsage()}`);
  if (args.has("quote-shipment") && !args.has("logistics-fixture")) throw new Error(`--quote-shipment requires --logistics-fixture=<path>.\n${providerCanaryUsage()}`);
  if (args.has("logistics-fixture") && !args.has("quote-shipment")) throw new Error(`--logistics-fixture requires --quote-shipment.\n${providerCanaryUsage()}`);
  if (args.has("exercise-object-storage") && capability !== "object_storage") throw new Error(`--exercise-object-storage requires the object_storage capability.\n${providerCanaryUsage()}`);
  return {
    options: {
      capability,
      confirmedEnvironment: commandRequiredArg(args, "confirm-live"),
      confirmedProvider: args.get("confirm-provider"),
      sendWhatsAppMessage: args.has("send-message"),
      confirmedRecipient: args.get("confirm-recipient"),
      initializePayment: args.has("initialize-payment"),
      customerEmail: args.get("customer-email"),
      customerPhone: args.get("customer-phone"),
      amount: commandOptionalInteger(args.get("amount"), "--amount"),
      executeRefund: args.has("execute-refund"),
      providerReference: args.get("provider-reference"),
      providerTransactionId: args.get("provider-transaction-id"),
      refundReason: args.get("reason"),
      quoteShipment: args.has("quote-shipment"),
      exerciseObjectStorage: args.has("exercise-object-storage"),
    },
    outputPath: commandRequiredArg(args, "output"),
    observationsFile: args.get("observations-file"),
    logisticsFixtureFile: args.get("logistics-fixture"),
    overwrite: args.has("overwrite"),
  };
}

export function providerCanaryUsage(): string {
  return [
    "Usage:",
    "  npm run providers:canary -- <whatsapp|meta_catalogue|payment|refund|logistics|object_storage|identity> --confirm-live=<environment> --output=<path>",
    "  WhatsApp action: --send-message --confirm-recipient=<phone>",
    "  Payment action: --initialize-payment --confirm-provider=<provider> --customer-email=<email> [--amount=10000]",
    "  Refund action: --execute-refund --confirm-provider=<provider> --provider-reference=<reference> --provider-transaction-id=<id> --reason=<reason> [--amount=10000]",
    "  Logistics quote: --quote-shipment --confirm-provider=<kwik|sendbox> --logistics-fixture=<path>",
    "  Object storage: --exercise-object-storage --confirm-provider=minio",
    "  Reviewed observations: --observations-file=<path>",
    "  Existing output replacement requires --overwrite",
    "",
    "This command contacts live providers but never books a courier, creates a bucket, opens the database, records certification, or enables a capability.",
  ].join("\n");
}

export async function runProviderCanary(
  env: RuntimeEnv,
  options: ProviderCanaryOptions,
  dependencies: ProviderCanaryDependencies = {},
): Promise<ProviderCanaryEvidence> {
  if (!AUTOMATED_CANARY_CAPABILITIES.includes(options.capability)) throw new Error(`Unsupported automated canary capability: ${options.capability}.`);
  const target = canaryTargets(env)[options.capability];
  if (["mock", "manual", "disabled"].includes(target.provider)) throw new Error(`Cannot run a live canary for disabled provider ${target.provider}.`);
  assertExplicitCanaryTarget(env, options.capability, target);
  if (options.confirmedEnvironment !== target.environment) throw new Error(`Confirmed environment must exactly match ${target.environment}.`);
  if (options.confirmedProvider && options.confirmedProvider !== target.provider) throw new Error(`Confirmed provider must exactly match ${target.provider}.`);

  const now = dependencies.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const checks = new Map<ProviderCertificationCheckName, ProviderCertificationCheck>();
  for (const name of requiredCertificationChecks(options.capability)) checks.set(name, failedCheck(name, manualReason(name), startedAt));
  const externalActions: string[] = [];

  if (options.capability === "whatsapp" || options.capability === "meta_catalogue") {
    const probe = dependencies.metaCredentialProbe ?? metaCredentialProbeFromEnv(env);
    const credentialsReady = await runCredentialProbes(checks, now, (input) => probe({ ...input, capability: options.capability as "whatsapp" | "meta_catalogue" }));
    if (options.capability === "whatsapp" && options.sendWhatsAppMessage) {
      const recipient = requiredText(options.confirmedRecipient, "Confirmed WhatsApp canary recipient", 40);
      if (!env.META_WHATSAPP_TEST_RECIPIENT_PHONE || recipient !== env.META_WHATSAPP_TEST_RECIPIENT_PHONE) {
        throw new Error("Confirmed WhatsApp recipient must exactly match META_WHATSAPP_TEST_RECIPIENT_PHONE.");
      }
      // It sends outside the send guard, so the staging reminder test could not count what it costs. Its spend is separate.
      if (env.STAGING_REMINDER_SENDS) throw new Error("A canary send is refused while STAGING_REMINDER_SENDS is set. Leave it set until the reminder test's hour is over.");
      if (!credentialsReady) {
        addActionEvidence(checks, "retry", now, { observation: "Canary send was skipped because current credential validation or recovery failed." });
      } else {
        const provider = dependencies.whatsappProvider ?? createMetaWhatsAppProviderFromEnv(env);
        externalActions.push("attempted_one_whatsapp_test_message");
        try {
          const delivery = await provider.sendMessage({
            toPhoneNumber: recipient,
            messageType: "text",
            body: `Neo provider canary ${target.environment} ${now().toISOString()}`,
          });
          addActionEvidence(checks, "retry", now, {
            observation: "Provider accepted one explicitly confirmed canary send; command retry remains unproven.",
            providerMessageReferenceHash: hashReference(delivery.providerMessageId),
          });
        } catch (error) {
          addActionEvidence(checks, "retry", now, { observation: "The explicitly confirmed canary send failed.", error: safeError(error) });
        }
      }
    }
  } else if (options.capability === "payment" || options.capability === "refund") {
    if (target.provider !== "paystack" && target.provider !== "flutterwave") throw new Error(`Unsupported payment canary provider: ${target.provider}.`);
    const probe = dependencies.paymentCredentialProbe ?? paymentCredentialProbeFromEnv(env);
    const credentialsReady = await runCredentialProbes(checks, now, (input) => probe({ ...input, provider: target.provider as "paystack" | "flutterwave" }));
    const provider = dependencies.paymentProvider ?? createPaymentProviderFromEnv(env);
    if (options.capability === "payment" && options.initializePayment) {
      requireProviderConfirmation(options.confirmedProvider, target.provider);
      const amount = canaryAmount(options.amount);
      const customerEmail = requiredEmail(options.customerEmail);
      if (!credentialsReady) {
        addActionEvidence(checks, "retry", now, { observation: "Hosted-checkout initialization was skipped because current credential validation or recovery failed." });
      } else {
        const reference = `neo-canary-${target.environment}-${randomUUID()}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 100);
        externalActions.push("attempted_one_hosted_checkout_initialization");
        try {
          const result = await provider.initiatePayment({
            orderId: reference,
            orderNumber: reference,
            amount,
            currency: "NGN",
            method: "payment_link",
            callbackUrl: target.callbackUrl,
            customerEmail,
            customerPhone: options.customerPhone,
            commandId: reference,
            idempotencyKey: reference,
            timeoutMs: 10_000,
            traceId: reference,
          });
          addActionEvidence(checks, "retry", now, {
            observation: "Provider created one explicitly confirmed hosted-checkout canary; command retry remains unproven.",
            providerReferenceHash: hashReference(result.providerReference),
            checkoutUrlReturned: Boolean(result.checkoutUrl),
          });
        } catch (error) {
          addActionEvidence(checks, "retry", now, { observation: "The explicitly confirmed hosted-checkout initialization failed.", error: safeError(error) });
        }
      }
    }
    if (options.capability === "refund" && options.executeRefund) {
      requireProviderConfirmation(options.confirmedProvider, target.provider);
      if (!provider.createRefund || !provider.getRefundStatus) throw new Error(`${target.provider} does not expose the required refund canary contract.`);
      const amount = canaryAmount(options.amount);
      const idempotencyKey = `neo-refund-canary-${target.environment}-${randomUUID()}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 120);
      const providerReference = requiredText(options.providerReference, "Refunded payment provider reference", 160);
      const providerTransactionId = requiredText(options.providerTransactionId, "Refunded payment provider transaction id", 160);
      const reason = requiredText(options.refundReason, "Refund canary reason", 200);
      if (!credentialsReady) {
        addActionEvidence(checks, "retry", now, { observation: "Refund creation was skipped because current credential validation or recovery failed." });
      } else {
        externalActions.push("attempted_one_exact_refund_canary");
        try {
          const result = await provider.createRefund({
            providerTransactionId,
            providerReference,
            amount,
            currency: "NGN",
            reason,
            idempotencyKey,
            callbackUrl: target.callbackUrl,
            timeoutMs: 10_000,
            traceId: idempotencyKey,
          });
          const status = await provider.getRefundStatus({ providerReference: result.providerReference, idempotencyKey, timeoutMs: 10_000 });
          const amountMatched = status.amount === undefined || status.amount === amount;
          const currencyMatched = status.currency === undefined || status.currency === "NGN";
          const terminalStatus = status.status === "succeeded" || status.status === "failed";
          setCheck(checks, "reconciliation", amountMatched && currencyMatched && terminalStatus ? "passed" : "failed", now, {
            observation: "The exact canary refund was read back through the provider status contract.",
            providerReferenceHash: hashReference(status.providerReference),
            status: status.status,
            amountMatched,
            currencyMatched,
            terminalStatus,
          });
          addActionEvidence(checks, "retry", now, {
            observation: "Refund creation and one status read completed; duplicate command delivery remains unproven.",
            providerReferenceHash: hashReference(result.providerReference),
          });
        } catch (error) {
          setCheck(checks, "reconciliation", "failed", now, { observation: "The explicitly confirmed refund or its status read failed.", error: safeError(error) });
          addActionEvidence(checks, "retry", now, { observation: "The explicitly confirmed refund or its status read failed.", error: safeError(error) });
        }
      }
    }
  } else if (options.capability === "logistics") {
    if (target.provider !== "kwik" && target.provider !== "sendbox") throw new Error(`Unsupported logistics canary provider: ${target.provider}.`);
    const probe = dependencies.logisticsCredentialProbe ?? logisticsCredentialProbeFromEnv(env);
    const credentialsReady = await runCredentialProbes(checks, now, (input) => probe({ ...input, provider: target.provider as "kwik" | "sendbox" }));
    if (options.quoteShipment) {
      requireProviderConfirmation(options.confirmedProvider, target.provider);
      const fixture = validateLogisticsFixture(options.logisticsFixture, target);
      if (!credentialsReady) {
        addActionEvidence(checks, "retry", now, { observation: "The designated logistics quote was skipped because current credential validation or recovery failed." });
      } else {
        const provider = dependencies.logisticsProvider ?? createLogisticsProviderFromEnv(env);
        const reference = `neo-logistics-canary-${target.environment}-${randomUUID()}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 100);
        externalActions.push("attempted_one_designated_logistics_quote");
        try {
          const quote = await provider.quoteShipment({
            orderId: reference,
            orderNumber: reference,
            pickup: fixture.pickup,
            delivery: fixture.delivery,
            currency: "NGN",
            totalValue: fixture.totalValue,
            weightKg: fixture.weightKg,
          });
          if (quote.currency !== "NGN" || !Number.isSafeInteger(quote.fee) || quote.fee < 0 || !quote.promisedDeliveryWindow.trim()) {
            throw new Error("The logistics provider returned an invalid canary quote contract.");
          }
          addActionEvidence(checks, "retry", now, {
            observation: "The provider returned one explicitly confirmed quote; booking, booking retry, and cleanup remain unproven and were not attempted.",
            fixtureFingerprint: hashReference(JSON.stringify(fixture)),
            providerReferenceHash: hashReference(quote.providerReference),
            fee: quote.fee,
            currency: quote.currency,
            deliveryWindowPresent: true,
          });
        } catch (error) {
          addActionEvidence(checks, "retry", now, { observation: "The explicitly confirmed logistics quote failed; no booking was attempted.", error: safeError(error) });
        }
      }
    }
  } else if (options.capability === "object_storage") {
    const probe = dependencies.objectStorageCredentialProbe ?? objectStorageCredentialProbeFromEnv(env);
    const credentialsReady = await runCredentialProbes(checks, now, probe, { attemptTimeout: false });
    if (options.exerciseObjectStorage) {
      requireProviderConfirmation(options.confirmedProvider, target.provider);
      if (!credentialsReady) {
        addActionEvidence(checks, "retry", now, { observation: "The object-storage lifecycle was skipped because current credential validation or recovery failed." });
      } else {
        const storage = dependencies.objectStorage ?? createMinioCanaryStorageFromEnv(env);
        await runObjectStorageLifecycle(checks, externalActions, storage, target, now);
      }
    }
  } else {
    if (target.provider !== "dojah") throw new Error(`Unsupported identity canary provider: ${target.provider}.`);
    const probe = dependencies.identityCredentialProbe ?? identityCredentialProbeFromEnv(env);
    await runCredentialProbes(checks, now, probe);
  }

  mergeOperatorObservations(checks, target, options.operatorObservations, now);
  const completedAt = now().toISOString();
  const ordered = requiredCertificationChecks(options.capability).map((name) => checks.get(name)!);
  const futureObservation = ordered.find((check) => Date.parse(check.observedAt) > Date.parse(completedAt));
  if (futureObservation) throw new Error(`Canary observation cannot be in the future: ${futureObservation.name}.`);
  const evidenceStartedAt = new Date(Math.min(Date.parse(startedAt), ...ordered.map((check) => Date.parse(check.observedAt)))).toISOString();
  const passed = ordered.filter((check) => check.status === "passed").length;
  return {
    live: true,
    capability: options.capability,
    target,
    startedAt: evidenceStartedAt,
    completedAt,
    checks: ordered.map((check) => ({ ...check, evidence: sanitizeCanaryEvidence(check.evidence) })),
    summary: { readyToRecord: passed === ordered.length, passed, failed: ordered.length - passed, externalActions },
  };
}

function canaryTargets(env: RuntimeEnv) {
  const targets = providerCertificationTargetsFromEnv(env, {
    whatsapp: env.MOCK_WHATSAPP_PROVIDER ? "mock" : "meta",
    payment: env.MOCK_PAYMENT_PROVIDER ? "mock" : env.PAYMENT_PROVIDER ?? "paystack",
    logistics: env.MOCK_LOGISTICS_PROVIDER ? "mock" : env.LOGISTICS_PROVIDER ?? "kwik",
    identity: env.MOCK_NIN_PROVIDER ? "mock" : env.NIN_PROVIDER ?? "dojah",
    payout: isRemoteDeployedEnv(env) ? "disabled" : "mock-hosted",
  });
  targets.whatsapp = configuredWhatsAppCertificationTarget(env, targets.whatsapp);
  return targets;
}

function assertExplicitCanaryTarget(env: RuntimeEnv, capability: AutomatedCanaryCapability, target: ProviderCertificationTarget): void {
  const environment = env.PROVIDER_CERTIFICATION_ENVIRONMENT?.trim();
  if (!environment) throw new Error("Live provider canaries require an explicit PROVIDER_CERTIFICATION_ENVIRONMENT deployment label.");
  if (["local", "test", "development"].includes(environment.toLowerCase())) throw new Error("Live provider canaries require a deployed certification environment, not a local or test label.");
  const credentialVersion = capability === "whatsapp" || capability === "meta_catalogue"
    ? env.META_CREDENTIAL_VERSION
    : capability === "payment" || capability === "refund"
      ? env.PAYMENT_CREDENTIAL_VERSION
      : capability === "logistics"
        ? env.LOGISTICS_CREDENTIAL_VERSION
        : capability === "identity"
          ? env.IDENTITY_CREDENTIAL_VERSION
          : env.UPLOAD_CREDENTIAL_VERSION;
  if (!credentialVersion?.trim() || credentialVersion.trim() === "unversioned") {
    throw new Error(`Live ${capability} canaries require an explicit non-secret credential-version label.`);
  }
  if (target.environment !== environment || target.credentialVersion !== credentialVersion.trim()) {
    throw new Error("The live canary target does not match the explicit deployment and credential-version labels.");
  }
}

async function runCredentialProbes(
  checks: Map<ProviderCertificationCheckName, ProviderCertificationCheck>,
  now: () => Date,
  probe: (input: CredentialProbeInput) => Promise<unknown>,
  options: { attemptTimeout?: boolean } = {},
): Promise<boolean> {
  let initialPassed = false;
  try {
    const initial = await probe({ credential: "current", timeoutMs: 10_000 });
    initialPassed = true;
    setCheck(checks, "credential_validation", "passed", now, { observation: "Current credential completed a safe provider account read.", result: safeProbeSummary(initial) });
  } catch (error) {
    setCheck(checks, "credential_validation", "failed", now, { observation: "Current credential did not complete the safe provider account read.", error: safeError(error) });
  }
  try {
    await probe({ credential: "invalid", timeoutMs: 10_000 });
    addActionEvidence(checks, "credential_rotation", now, { observation: "The deliberately invalid credential was unexpectedly accepted; a real reviewed credential rotation remains required." });
  } catch (error) {
    addActionEvidence(checks, "credential_rotation", now, { observation: "A deliberately invalid credential was rejected without mutation; this does not replace a real reviewed credential rotation.", error: safeError(error) });
  }
  if (options.attemptTimeout !== false) {
    try {
      await probe({ credential: "current", timeoutMs: 1 });
      setCheck(checks, "timeout", "failed", now, { observation: "The one-millisecond safe-read probe completed before timeout; timeout handling was not observed." });
    } catch (error) {
      setCheck(checks, "timeout", isTimeoutError(error) ? "passed" : "failed", now, { observation: isTimeoutError(error) ? "A safe provider read was cancelled by the canary timeout." : "The timeout probe failed for a non-timeout reason.", error: safeError(error) });
    }
  }
  let recoveryPassed = false;
  try {
    const recovered = await probe({ credential: "current", timeoutMs: 10_000 });
    recoveryPassed = true;
    setCheck(checks, "recovery", "passed", now, { observation: "The current credential completed a safe provider read after negative probes.", result: safeProbeSummary(recovered) });
  } catch (error) {
    setCheck(checks, "recovery", "failed", now, { observation: "The current credential did not recover after negative probes.", error: safeError(error) });
  }
  return initialPassed && recoveryPassed;
}

function metaCredentialProbeFromEnv(env: RuntimeEnv) {
  const current = requiredText(env.META_WHATSAPP_ACCESS_TOKEN, "Meta access token", 4_000);
  const version = env.META_GRAPH_API_VERSION?.trim() || "v25.0";
  return async (input: CredentialProbeInput & { capability: "whatsapp" | "meta_catalogue" }) => {
    const objectId = input.capability === "whatsapp"
      ? requiredText(env.META_WHATSAPP_PHONE_NUMBER_ID, "Meta WhatsApp phone number id", 120)
      : requiredText(env.META_COMMERCE_CATALOG_ID, "Meta Commerce catalogue id", 120);
    const fields = input.capability === "whatsapp" ? "id,display_phone_number,verified_name,quality_rating" : "id,name";
    const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(objectId)}?fields=${encodeURIComponent(fields)}`, {
      headers: { authorization: `Bearer ${input.credential === "current" ? current : "invalid-provider-canary-credential"}` },
      signal: AbortSignal.timeout(input.timeoutMs),
    });
    const payload = await response.json().catch(() => undefined) as { id?: string; error?: { type?: string } } | undefined;
    if (!response.ok || !payload?.id) throw providerProbeError("Meta", response.status, payload?.error?.type);
    return { accountIdPresent: true, httpStatus: response.status };
  };
}

function paymentCredentialProbeFromEnv(env: RuntimeEnv) {
  const provider = env.PAYMENT_PROVIDER ?? "paystack";
  if (provider === "paystack") {
    const current = requiredText(env.PAYSTACK_SECRET_KEY, "Paystack secret key", 4_000);
    return async (input: CredentialProbeInput) => {
      const response = await fetch("https://api.paystack.co/balance", { headers: { authorization: `Bearer ${input.credential === "current" ? current : "invalid-provider-canary-credential"}` }, signal: AbortSignal.timeout(input.timeoutMs) });
      const payload = await response.json().catch(() => undefined) as { status?: boolean; data?: unknown[]; message?: string } | undefined;
      if (!response.ok || !payload?.status || !Array.isArray(payload.data)) throw providerProbeError("Paystack", response.status, payload?.message);
      return { balanceContractPresent: true, httpStatus: response.status };
    };
  }
  if (provider === "flutterwave") {
    const current = requiredText(env.FLUTTERWAVE_SECRET_KEY, "Flutterwave secret key", 4_000);
    return async (input: CredentialProbeInput) => {
      const response = await fetch("https://api.flutterwave.com/v3/balances/NGN", { headers: { authorization: `Bearer ${input.credential === "current" ? current : "invalid-provider-canary-credential"}` }, signal: AbortSignal.timeout(input.timeoutMs) });
      const payload = await response.json().catch(() => undefined) as { status?: string; data?: unknown; message?: string } | undefined;
      if (!response.ok || payload?.status !== "success" || !payload.data) throw providerProbeError("Flutterwave", response.status, payload?.message);
      return { balanceContractPresent: true, httpStatus: response.status };
    };
  }
  throw new Error(`Unsupported payment canary provider: ${provider}.`);
}

function identityCredentialProbeFromEnv(env: RuntimeEnv) {
  const appId = requiredText(env.DOJAH_APP_ID, "Dojah app id", 1_000);
  const privateKey = requiredText(env.DOJAH_PRIVATE_KEY, "Dojah private key", 4_000);
  const baseUrl = env.DOJAH_API_BASE_URL?.trim() || "https://api.dojah.io";
  return async (input: CredentialProbeInput) => {
    // Dojah publishes this synthetic NIN for integration tests. No returned identity
    // fields are logged or persisted by the canary.
    const query = new URLSearchParams({ nin: "70123456789" });
    const response = await fetch(new URL(`/api/v1/kyc/nin?${query}`, baseUrl), {
      headers: {
        AppId: appId,
        Authorization: input.credential === "current" ? privateKey : "invalid-provider-canary-credential",
      },
      signal: AbortSignal.timeout(input.timeoutMs),
    });
    const payload = await response.json().catch(() => undefined) as { entity?: unknown; error?: string; message?: string } | undefined;
    if (!response.ok || !payload?.entity) throw providerProbeError("Dojah", response.status, payload?.error ?? payload?.message);
    return { identityContractPresent: true, httpStatus: response.status };
  };
}

function logisticsCredentialProbeFromEnv(env: RuntimeEnv) {
  const provider = env.LOGISTICS_PROVIDER ?? "kwik";
  if (provider === "kwik") {
    const baseUrl = requiredText(env.KWIK_API_BASE_URL, "Kwik API base URL", 2_000);
    const clientId = requiredText(env.KWIK_CLIENT_ID, "Kwik client id", 1_000);
    const clientSecret = requiredText(env.KWIK_CLIENT_SECRET, "Kwik client secret", 4_000);
    return async (input: CredentialProbeInput & { provider: "kwik" | "sendbox" }) => {
      if (input.provider !== "kwik") throw new Error("The configured logistics provider changed during the canary.");
      const response = await fetch(new URL("vendor_login", `${baseUrl}/`), {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          domain_name: new URL(baseUrl).hostname,
          email: input.credential === "current" ? clientId : "invalid-provider-canary-client",
          password: input.credential === "current" ? clientSecret : "invalid-provider-canary-secret",
          api_login: 1,
        }),
        signal: AbortSignal.timeout(input.timeoutMs),
      });
      const payload = await response.json().catch(() => undefined) as { status?: number | boolean; data?: { access_token?: string; vendor_details?: { vendor_id?: number; user_id?: number } } } | undefined;
      const rejectedStatus = payload?.status === false || payload?.status === 100 || payload?.status === 101 || payload?.status === 404;
      if (!response.ok || rejectedStatus || !payload?.data?.access_token || !payload.data.vendor_details) throw providerProbeError("Kwik", response.status, rejectedStatus ? "credential" : undefined);
      return { vendorContractPresent: true, httpStatus: response.status };
    };
  }
  if (provider === "sendbox") {
    const baseUrl = requiredText(env.SENDBOX_API_BASE_URL, "Sendbox API base URL", 2_000);
    const apiKey = requiredText(env.SENDBOX_API_KEY, "Sendbox API key", 4_000);
    return async (input: CredentialProbeInput & { provider: "kwik" | "sendbox" }) => {
      if (input.provider !== "sendbox") throw new Error("The configured logistics provider changed during the canary.");
      const response = await fetch(new URL("shipping/shipments", `${baseUrl}/`), {
        headers: { Accept: "application/json", Authorization: input.credential === "current" ? apiKey : "invalid-provider-canary-credential" },
        signal: AbortSignal.timeout(input.timeoutMs),
      });
      const payload = await response.json().catch(() => undefined);
      if (!response.ok || (!Array.isArray(payload) && (!payload || typeof payload !== "object"))) throw providerProbeError("Sendbox", response.status, undefined);
      return { shipmentListContractPresent: true, httpStatus: response.status };
    };
  }
  throw new Error(`Unsupported logistics canary provider: ${provider}.`);
}

function objectStorageCredentialProbeFromEnv(env: RuntimeEnv) {
  return async (input: CredentialProbeInput) => {
    const storage = createMinioCanaryStorageFromEnv(env, input.credential);
    const exists = await withTimeout(storage.bucketExists(), input.timeoutMs);
    if (!exists) {
      const error = new Error("The configured MinIO bucket does not exist; the canary will not create it.");
      error.name = "BucketMissingError";
      throw error;
    }
    return { bucketContractPresent: true };
  };
}

async function runObjectStorageLifecycle(
  checks: Map<ProviderCertificationCheckName, ProviderCertificationCheck>,
  externalActions: string[],
  storage: MinioCanaryStorage,
  target: ProviderCertificationTarget,
  now: () => Date,
): Promise<void> {
  const key = `provider-canary/${target.environment}/${randomUUID()}.txt`;
  const data = Buffer.from(`Neo object-storage canary ${randomUUID()}`, "utf8");
  const checksum = createHash("sha256").update(data).digest("hex");
  let putAttempted = false;
  externalActions.push("attempted_one_object_storage_put_read_retry_remove_lifecycle");
  try {
    if (await storage.objectExists(key)) throw new Error("The generated object-storage canary key already exists.");
    putAttempted = true;
    await storage.put(key, { contentType: "text/plain", data });
    const firstRead = await storage.get(key);
    if (createHash("sha256").update(firstRead).digest("hex") !== checksum) throw new Error("The first object-storage canary checksum did not match.");
    await storage.put(key, { contentType: "text/plain", data });
    const retryRead = await storage.get(key);
    if (createHash("sha256").update(retryRead).digest("hex") !== checksum) throw new Error("The retried object-storage canary checksum did not match.");
    const evidence = {
      observation: "A unique synthetic object was written, read with a matching checksum, and safely replayed at the same key.",
      objectKeyHash: hashReference(key),
      checksum: checksum.slice(0, 16),
      byteSize: data.byteLength,
    };
    setCheck(checks, "duplicate_delivery", "passed", now, evidence);
    setCheck(checks, "retry", "passed", now, evidence);
  } catch (error) {
    setCheck(checks, "duplicate_delivery", "failed", now, { observation: "The synthetic object write/read/replay lifecycle failed.", error: safeError(error) });
    setCheck(checks, "retry", "failed", now, { observation: "The synthetic object write/read/replay lifecycle failed.", error: safeError(error) });
  } finally {
    if (putAttempted) {
      try {
        await storage.remove(key);
        const remains = await storage.objectExists(key);
        if (remains) {
          setCheck(checks, "rollback", "failed", now, {
            observation: "The synthetic canary object still exists after cleanup.",
            objectKeyHash: hashReference(key),
            objectRemains: true,
          });
        } else {
          addActionEvidence(checks, "rollback", now, {
            observation: "The synthetic canary object was removed and confirmed absent; a reviewed deployment or credential rollback remains required.",
            objectKeyHash: hashReference(key),
            objectRemains: false,
          });
        }
      } catch (error) {
        setCheck(checks, "rollback", "failed", now, { observation: "The synthetic canary object cleanup could not be proven.", objectKeyHash: hashReference(key), error: safeError(error) });
      }
    }
  }
}

function validateLogisticsFixture(
  fixture: ProviderCanaryLogisticsFixture | undefined,
  target: ProviderCertificationTarget,
): ProviderCanaryLogisticsFixture {
  if (!fixture || typeof fixture !== "object" || fixture.live !== true) throw new Error("The logistics fixture must declare live=true.");
  if (fixture.environment !== target.environment || fixture.provider !== target.provider) throw new Error("The logistics fixture must match the exact canary environment and provider.");
  const label = requiredText(fixture.label, "Logistics fixture label", 120);
  if (!Number.isSafeInteger(fixture.totalValue) || fixture.totalValue < 100 || fixture.totalValue > 1_000_000) throw new Error("Logistics fixture totalValue must be between 100 and 1000000 NGN minor units.");
  if (!Number.isFinite(fixture.weightKg) || fixture.weightKg < 0.1 || fixture.weightKg > 20) throw new Error("Logistics fixture weightKg must be between 0.1 and 20.");
  return {
    live: true,
    environment: fixture.environment,
    provider: fixture.provider,
    label,
    pickup: validateLogisticsAddress(fixture.pickup, "pickup"),
    delivery: validateLogisticsAddress(fixture.delivery, "delivery"),
    totalValue: fixture.totalValue,
    weightKg: fixture.weightKg,
  };
}

function validateLogisticsAddress(address: ProviderCanaryLogisticsAddress, label: string): ProviderCanaryLogisticsAddress {
  if (!address || typeof address !== "object") throw new Error(`Logistics ${label} address is required.`);
  const phoneNumber = requiredText(address.phoneNumber, `Logistics ${label} phone number`, 40);
  if (!/^\+234\d{10}$/.test(phoneNumber)) throw new Error(`Logistics ${label} phone number must use canonical Nigerian international format.`);
  if (address.country !== "NG") throw new Error(`Logistics ${label} country must be NG.`);
  if (address.latitude !== undefined && (!Number.isFinite(address.latitude) || address.latitude < -90 || address.latitude > 90)) throw new Error(`Logistics ${label} latitude is invalid.`);
  if (address.longitude !== undefined && (!Number.isFinite(address.longitude) || address.longitude < -180 || address.longitude > 180)) throw new Error(`Logistics ${label} longitude is invalid.`);
  return {
    id: requiredText(address.id, `Logistics ${label} id`, 120),
    recipientName: requiredText(address.recipientName, `Logistics ${label} recipient name`, 120),
    phoneNumber,
    line1: requiredText(address.line1, `Logistics ${label} address line`, 240),
    line2: address.line2 ? requiredText(address.line2, `Logistics ${label} address line 2`, 240) : undefined,
    city: requiredText(address.city, `Logistics ${label} city`, 120),
    state: requiredText(address.state, `Logistics ${label} state`, 120),
    country: "NG",
    landmark: address.landmark ? requiredText(address.landmark, `Logistics ${label} landmark`, 240) : undefined,
    latitude: address.latitude,
    longitude: address.longitude,
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(() => {
          const error = new Error("Provider canary timeout.");
          error.name = "TimeoutError";
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function mergeOperatorObservations(
  checks: Map<ProviderCertificationCheckName, ProviderCertificationCheck>,
  target: ProviderCertificationTarget,
  observations: ProviderCanaryOperatorObservations | undefined,
  now: () => Date,
): void {
  if (!observations) return;
  if (observations.live !== true) throw new Error("Operator observations must declare live=true.");
  if (targetKey(observations.target) !== targetKey(target)) throw new Error("Operator observations do not match the exact canary target.");
  const reviewedBy = requiredText(observations.reviewedBy, "Operator observation reviewer", 120);
  const sourceReference = requiredText(observations.sourceReference, "Operator observation source reference", 240);
  const seen = new Set<string>();
  for (const check of observations.checks) {
    if (!checks.has(check.name)) throw new Error(`Operator observation does not apply to this capability: ${check.name}.`);
    if (seen.has(check.name)) throw new Error(`Duplicate operator observation: ${check.name}.`);
    seen.add(check.name);
    setCheck(checks, check.name, check.status, now, {
      source: "operator-reviewed",
      reviewedBy,
      sourceReference,
      observedAt: check.observedAt,
      observation: sanitizeCanaryEvidence(check.evidence),
    }, check.observedAt);
  }
}

function failedCheck(name: ProviderCertificationCheckName, reason: string, observedAt: string): ProviderCertificationCheck {
  return { name, status: "failed", evidence: { source: "canary", manualRequired: true, reason }, observedAt };
}

function setCheck(
  checks: Map<ProviderCertificationCheckName, ProviderCertificationCheck>,
  name: ProviderCertificationCheckName,
  status: "passed" | "failed",
  now: () => Date,
  evidence: unknown,
  observedAt = now().toISOString(),
): void {
  if (!checks.has(name)) return;
  checks.set(name, { name, status, evidence: sanitizeCanaryEvidence({ source: "canary", ...objectEvidence(evidence) }), observedAt: validTimestamp(observedAt) });
}

function addActionEvidence(checks: Map<ProviderCertificationCheckName, ProviderCertificationCheck>, name: ProviderCertificationCheckName, now: () => Date, evidence: unknown): void {
  const current = checks.get(name);
  setCheck(checks, name, "failed", now, { ...(objectEvidence(current?.evidence)), ...objectEvidence(evidence), manualRequired: true });
}

function sanitizeCanaryEvidence(value: unknown, key = "evidence"): unknown {
  if (/secret|token|password|authorization|signature|api.?key|access.?key|private.?key|checkout.?url/i.test(key)) return "[REDACTED]";
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeCanaryEvidence(item));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 100).map(([childKey, child]) => [childKey, sanitizeCanaryEvidence(child, childKey)]));
  if (typeof value === "string") {
    if (/^\s*Bearer\s+\S+/i.test(value) || /^(?:sk_(?:live|test)|FLWSECK|EA[A-Za-z0-9]{20,})/i.test(value)) return "[REDACTED]";
    return value.slice(0, 1_000);
  }
  return typeof value === "number" || typeof value === "boolean" || value === null ? value : String(value ?? "").slice(0, 1_000);
}

function safeProbeSummary(value: unknown): unknown {
  return sanitizeCanaryEvidence(value);
}

function safeError(error: unknown): { name: string; category: string } {
  const name = error instanceof Error ? error.name : "Error";
  return { name: name.slice(0, 80), category: isTimeoutError(error) ? "timeout" : "provider_rejected_or_unavailable" };
}

function isTimeoutError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  return name === "AbortError" || name === "TimeoutError" || /timeout/i.test(name);
}

function providerProbeError(provider: string, status: number, detail: string | undefined): Error {
  const error = new Error(`${provider} credential probe failed with HTTP ${status}.`);
  error.name = status === 401 || status === 403 ? "CredentialRejectedError" : detail === "timeout" ? "TimeoutError" : "ProviderProbeError";
  return error;
}

function manualReason(name: ProviderCertificationCheckName): string {
  return MANUAL_EVIDENCE[name as keyof typeof MANUAL_EVIDENCE] ?? "This check was not proven by the safe automated canary.";
}

function objectEvidence(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : { value };
}

function hashReference(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function targetKey(target: ProviderCertificationTarget): string {
  return JSON.stringify([target.environment, target.capability, target.provider, target.adapterVersion, target.credentialVersion, target.callbackUrl ?? null]);
}

function canaryAmount(value: number | undefined): number {
  const amount = value ?? 10_000;
  if (!Number.isSafeInteger(amount) || amount < 100 || amount > 10_000) throw new Error("Canary amount must be between 100 and 10000 NGN minor units.");
  return amount;
}

function requireProviderConfirmation(value: string | undefined, provider: string): void {
  if (value !== provider) throw new Error(`External provider action requires --confirm-provider=${provider}.`);
}

function requiredEmail(value: string | undefined): string {
  const email = requiredText(value, "Canary customer email", 200).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Canary customer email is invalid.");
  return email;
}

function requiredText(value: string | undefined, label: string, maxLength: number): string {
  const normalized = value?.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  if (normalized.length > maxLength) throw new Error(`${label} must be at most ${maxLength} characters.`);
  return normalized;
}

function validTimestamp(value: string): string {
  if (!Number.isFinite(Date.parse(value))) throw new Error("Canary observation timestamp is invalid.");
  return new Date(value).toISOString();
}

function commandRequiredArg(args: Map<string, string>, name: string): string {
  const value = args.get(name)?.trim();
  if (!value) throw new Error(`--${name} is required.\n${providerCanaryUsage()}`);
  return value;
}

function commandOptionalInteger(value: string | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${label} must be an integer.`);
  return parsed;
}
