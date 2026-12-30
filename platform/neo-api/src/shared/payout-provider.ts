import { createHash, createHmac } from "node:crypto";

import type { PayoutRecipientType } from "./domain";
import { isRemoteDeployedEnv, type RuntimeEnv } from "./env";
import { sendOnce } from "./send-once";

export type HostedPayoutVerificationStart = {
  hostedUrl: string;
  hostedUrlExpiresAt: string;
  providerReference: string;
};

export type HostedPayoutVerificationResult =
  | { status: "pending" }
  | { status: "rejected"; reason: string }
  | {
      status: "approved";
      accountName: string;
      accountNumberLast4: string;
      bankName: string;
      recipientReference: string;
    };

export type PayoutTransferProviderStatus = "pending" | "succeeded" | "failed" | "not_found" | "unknown";

export type PayoutTransferProviderEvent = {
  eventId: string;
  status: Exclude<PayoutTransferProviderStatus, "not_found" | "unknown">;
  providerReference?: string;
  idempotencyKey?: string;
  amount: number;
  currency: "NGN";
  occurredAt: string;
  rawPayload?: unknown;
};

export type PayoutTransferStatusResult = {
  status: PayoutTransferProviderStatus;
  providerReference?: string;
  amount?: number;
  currency?: "NGN";
  observedAt: string;
  rawPayload?: unknown;
};

export type PayoutProviderBalance = {
  currency: "NGN";
  available: number;
  pending: number;
  providerReference?: string;
  observedAt: string;
};

export type PayoutProvider = {
  name: string;
  transferLimits: { currency: "NGN"; minimum: number; maximum: number };
  startHostedVerification(input: {
    callbackUrl: string;
    idempotencyKey: string;
    ownerId: string;
    ownerType: PayoutRecipientType;
    destination?: { accountName: string; accountNumber: string; bankCode: string; bankName: string };
  }): Promise<HostedPayoutVerificationStart>;
  getHostedVerification(input: {
    ownerId: string;
    ownerType: PayoutRecipientType;
    providerReference: string;
  }): Promise<HostedPayoutVerificationResult>;
  createTransfer(input: {
    amount: number;
    currency: "NGN";
    idempotencyKey: string;
    ownerId: string;
    ownerType: PayoutRecipientType;
    recipientReference: string;
    traceId: string;
  }): Promise<{ providerReference: string; status: "pending" | "succeeded" }>;
  verifyTransferCallback(rawBody: string, signature?: string): boolean;
  parseTransferCallback(rawBody: string): PayoutTransferProviderEvent;
  getTransferStatus(input: { idempotencyKey: string; providerReference?: string }): Promise<PayoutTransferStatusResult>;
  getBalance(): Promise<PayoutProviderBalance>;
};

export class PayoutTransferRejectedError extends Error {
  constructor(message: string) { super(message); this.name = "PayoutTransferRejectedError"; }
}

export function createMockPayoutProvider(
  options: {
    result?: HostedPayoutVerificationResult | ((input: { ownerId: string; ownerType: PayoutRecipientType; providerReference: string }) => HostedPayoutVerificationResult);
    transfer?: (input: { amount: number; currency: "NGN"; idempotencyKey: string; ownerId: string; ownerType: PayoutRecipientType; recipientReference: string; traceId: string }) => Promise<{ providerReference: string; status: "pending" | "succeeded" }> | { providerReference: string; status: "pending" | "succeeded" };
    callbackSecret?: string;
    status?: PayoutTransferStatusResult | ((input: { idempotencyKey: string; providerReference?: string }) => Promise<PayoutTransferStatusResult> | PayoutTransferStatusResult);
    balance?: PayoutProviderBalance;
    hostedUrl?: (input: { callbackUrl: string; ownerId: string; ownerType: PayoutRecipientType }, providerReference: string) => string;
  } = {},
): PayoutProvider & { starts: string[]; checks: string[]; transfers: string[]; callbackSignature(rawBody: string): string } {
  const starts: string[] = [];
  const checks: string[] = [];
  const transfers: string[] = [];
  const transferResults = new Map<string, { providerReference: string; status: "pending" | "succeeded" }>();
  const references = new Map<string, { ownerId: string; ownerType: PayoutRecipientType }>();
  const callbackSecret = options.callbackSecret ?? "mock-payout-callback-secret";

  return {
    name: "mock-hosted",
    transferLimits: { currency: "NGN", minimum: 100, maximum: 100_000_000_00 },
    starts,
    checks,
    transfers,
    callbackSignature(rawBody) { return createHmac("sha256", callbackSecret).update(rawBody).digest("hex"); },
    async startHostedVerification(input) {
      starts.push(input.idempotencyKey);
      const providerReference = `verify_${input.idempotencyKey}`;
      references.set(providerReference, { ownerId: input.ownerId, ownerType: input.ownerType });
      return {
        providerReference,
        hostedUrl: options.hostedUrl?.(input, providerReference) ?? `https://verify.example.test/session/${encodeURIComponent(providerReference)}`,
        hostedUrlExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      };
    },
    async getHostedVerification(input) {
      checks.push(input.providerReference);
      const owner = references.get(input.providerReference);
      if (!owner || owner.ownerId !== input.ownerId || owner.ownerType !== input.ownerType) {
        throw new Error("Hosted verification does not belong to this payout owner.");
      }
      return typeof options.result === "function"
        ? options.result(input)
        : options.result ?? {
            status: "approved",
            accountName: "NEO VERIFIED RECIPIENT",
            accountNumberLast4: "4242",
            bankName: "Test Bank",
            recipientReference: `RCP_mock_${input.providerReference}`,
          };
    },
    async createTransfer(input) {
      transfers.push(input.idempotencyKey);
      const existing = transferResults.get(input.idempotencyKey);
      if (existing) return existing;
      const result = options.transfer
        ? await options.transfer(input)
        : { providerReference: `TRF_mock_${input.idempotencyKey}`, status: "succeeded" as const };
      transferResults.set(input.idempotencyKey, result);
      return result;
    },
    verifyTransferCallback(rawBody, signature) {
      return Boolean(signature) && signature === createHmac("sha256", callbackSecret).update(rawBody).digest("hex");
    },
    parseTransferCallback(rawBody) {
      const payload = JSON.parse(rawBody) as Partial<PayoutTransferProviderEvent>;
      if (!payload.eventId || !["pending", "succeeded", "failed"].includes(payload.status ?? "") || !Number.isSafeInteger(payload.amount) || Number(payload.amount) <= 0 || payload.currency !== "NGN" || !payload.occurredAt || !Number.isFinite(Date.parse(payload.occurredAt))) {
        throw new Error("Malformed payout transfer callback.");
      }
      if (!payload.providerReference && !payload.idempotencyKey) throw new Error("Payout callback requires a provider reference or idempotency key.");
      return { ...payload, amount: Number(payload.amount), rawPayload: payload } as PayoutTransferProviderEvent;
    },
    async getTransferStatus(input) {
      if (typeof options.status === "function") return await options.status(input);
      if (options.status) return options.status;
      const result = transferResults.get(input.idempotencyKey);
      return result
        ? { ...result, amount: undefined, currency: undefined, observedAt: new Date().toISOString() }
        : { status: "not_found", observedAt: new Date().toISOString() };
    },
    async getBalance() {
      return options.balance ?? { currency: "NGN", available: 1_000_000_00, pending: 0, providerReference: "BAL_mock", observedAt: new Date().toISOString() };
    },
  };
}

export const disabledPayoutProvider: PayoutProvider = {
  name: "disabled",
  transferLimits: { currency: "NGN", minimum: 0, maximum: 0 },
  async startHostedVerification() {
    throw new Error("Payout verification is not configured for this environment.");
  },
  async getHostedVerification() {
    throw new Error("Payout verification is not configured for this environment.");
  },
  async createTransfer() {
    throw new Error("Payout transfers are not configured for this environment.");
  },
  verifyTransferCallback() { return false; },
  parseTransferCallback() { throw new Error("Payout callbacks are not configured for this environment."); },
  async getTransferStatus() { throw new Error("Payout reconciliation is not configured for this environment."); },
  async getBalance() { throw new Error("Payout balance lookup is not configured for this environment."); },
};

export function createPayoutProviderFromEnv(env: RuntimeEnv): PayoutProvider {
  if (env.CLOSED_BETA_PROVIDER_WRITES_ENABLED && env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED) {
    return createMockPayoutProvider({
      hostedUrl: (input, providerReference) => {
        const url = new URL(input.callbackUrl);
        url.searchParams.set("sandbox", "approved");
        url.searchParams.set("reference", providerReference.slice(-12));
        return url.toString();
      },
    });
  }
  if (env.APP_ENV === "staging") return disabledPayoutProvider;
  if ((env.PAYOUT_PROVIDER ?? "paystack") === "paystack" && env.PAYSTACK_SECRET_KEY) {
    return createPaystackPayoutProvider({ secretKey: env.PAYSTACK_SECRET_KEY });
  }
  return !isRemoteDeployedEnv(env) && env.MOCK_IDENTITY_PROVIDER ? createMockPayoutProvider() : disabledPayoutProvider;
}

export function createPaystackPayoutProvider(config: { secretKey: string; baseUrl?: string; timeoutMs?: number }): PayoutProvider {
  const secretKey = required(config.secretKey, "Paystack secret key");
  const baseUrl = (config.baseUrl?.trim() || "https://api.paystack.co").replace(/\/$/, "");
  const timeoutMs = config.timeoutMs ?? 10_000;
  const request = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await (path === "/transfer" ? sendOnce : fetch)(`${baseUrl}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${secretKey}`, ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });
    const payload = await response.json().catch(() => undefined) as { status?: boolean; message?: string; data?: T } | undefined;
    if (!response.ok || !payload?.status || payload.data === undefined) {
      const message = payload?.message ?? `Paystack payout request failed (${response.status}).`;
      // For transfer initiation, only a returned terminal transfer status proves rejection.
      const error = path !== "/transfer" && response.status >= 400 && response.status < 500
        ? new PayoutTransferRejectedError(message) : new Error(message);
      throw Object.assign(error, { status: response.status });
    }
    return payload.data;
  };
  const recipient = async (reference: string) => await request<{
    recipient_code?: string; name?: string; type?: string; currency?: string; active?: boolean;
    details?: { account_name?: string; account_number?: string; bank_name?: string; bank_code?: string };
  }>(`/transferrecipient/${encodeURIComponent(reference)}`);

  return {
    name: "paystack",
    transferLimits: { currency: "NGN", minimum: 100_00, maximum: 10_000_000_00 },
    async startHostedVerification(input) {
      const destination = input.destination;
      if (!destination) throw new Error("A confirmed Nigerian payout account is required before Paystack recipient creation.");
      const data = await request<{
        recipient_code?: string; name?: string; details?: { account_name?: string; account_number?: string; bank_name?: string };
      }>("/transferrecipient", {
        method: "POST",
        body: JSON.stringify({
          type: "nuban",
          name: destination.accountName,
          account_number: destination.accountNumber,
          bank_code: destination.bankCode,
          currency: "NGN",
          metadata: { neo_owner_type: input.ownerType, neo_owner_id_hash: createHash("sha256").update(input.ownerId).digest("hex") },
        }),
      });
      const providerReference = required(data.recipient_code, "Paystack recipient code");
      const callback = new URL(input.callbackUrl);
      callback.searchParams.set("provider", "paystack");
      callback.searchParams.set("reference", providerReference);
      return { providerReference, hostedUrl: callback.toString(), hostedUrlExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString() };
    },
    async getHostedVerification(input) {
      const data = await recipient(input.providerReference);
      const details = data.details;
      if (!data.active || data.currency !== "NGN" || data.type !== "nuban" || !details?.account_name || !details.account_number || !details.bank_name) {
        return { status: "rejected", reason: "Paystack did not return an active Nigerian bank recipient." };
      }
      return {
        status: "approved",
        accountName: details.account_name,
        accountNumberLast4: details.account_number.slice(-4),
        bankName: details.bank_name,
        recipientReference: required(data.recipient_code, "Paystack recipient code"),
      };
    },
    async createTransfer(input) {
      const reference = paystackTransferReference(input.idempotencyKey);
      const data = await request<{ reference?: string; status?: string; transfer_code?: string }>("/transfer", {
        method: "POST",
        body: JSON.stringify({ source: "balance", amount: input.amount, recipient: input.recipientReference, reference, reason: `Neo ${input.ownerType} payout`, currency: input.currency }),
      });
      const status = paystackTransferStatus(data.status);
      if (status === "failed") throw new PayoutTransferRejectedError("Paystack rejected the payout transfer.");
      // Paystack's initiate endpoint can report `success` while the transfer is
      // merely queued. Only a signed terminal callback or verify read may settle it.
      return { providerReference: required(data.reference ?? reference, "Paystack transfer reference"), status: "pending" };
    },
    verifyTransferCallback(rawBody, signature) {
      return Boolean(signature) && signature === createHmac("sha512", secretKey).update(rawBody).digest("hex");
    },
    parseTransferCallback(rawBody) {
      const payload = JSON.parse(rawBody) as { event?: string; data?: { reference?: string; transfer_code?: string; amount?: number; currency?: string; status?: string; createdAt?: string; updatedAt?: string } };
      const data = payload.data;
      if (!data?.reference || !Number.isSafeInteger(data.amount) || Number(data.amount) <= 0 || data.currency !== "NGN") throw new Error("Malformed Paystack payout callback.");
      const callbackStatus = payload.event === "transfer.success" ? "succeeded" : payload.event === "transfer.failed" || payload.event === "transfer.reversed" ? "failed" : payload.event === "transfer.pending" ? "pending" : undefined;
      if (!callbackStatus) throw new Error("Unsupported Paystack payout callback event.");
      return {
        eventId: `${payload.event}:${data.reference}:${data.updatedAt ?? data.createdAt ?? "unknown"}`,
        status: callbackStatus,
        providerReference: data.reference,
        idempotencyKey: undefined,
        amount: Number(data.amount),
        currency: "NGN",
        occurredAt: validTimestamp(data.updatedAt ?? data.createdAt),
        rawPayload: payload,
      };
    },
    async getTransferStatus(input) {
      const reference = input.providerReference ?? paystackTransferReference(input.idempotencyKey);
      try {
        const data = await request<{ reference?: string; amount?: number; currency?: string; status?: string; updatedAt?: string; createdAt?: string }>(`/transfer/verify/${encodeURIComponent(reference)}`);
        const status = paystackTransferStatus(data.status);
        return { status, providerReference: data.reference ?? reference, amount: data.amount, currency: data.currency === "NGN" ? "NGN" : undefined, observedAt: validTimestamp(data.updatedAt ?? data.createdAt) };
      } catch (error) {
        if (error instanceof PayoutTransferRejectedError && /not found/i.test(error.message)) return { status: "not_found", observedAt: new Date().toISOString() };
        throw error;
      }
    },
    async getBalance() {
      const balances = await request<Array<{ currency?: string; balance?: number }>>("/balance");
      const ngn = balances.find((item) => item.currency === "NGN");
      if (!ngn || !Number.isSafeInteger(ngn.balance) || Number(ngn.balance) < 0) throw new Error("Paystack did not return a valid NGN payout balance.");
      return { currency: "NGN", available: Number(ngn.balance), pending: 0, observedAt: new Date().toISOString() };
    },
  };
}

function paystackTransferReference(idempotencyKey: string): string {
  return `neo-${createHash("sha256").update(required(idempotencyKey, "Payout idempotency key")).digest("hex").slice(0, 40)}`;
}

function paystackTransferStatus(value: string | undefined): PayoutTransferProviderStatus {
  if (["success", "successful", "succeeded"].includes(value ?? "")) return "succeeded";
  if (["failed", "reversed"].includes(value ?? "")) return "failed";
  if (["pending", "processing", "otp", "received"].includes(value ?? "")) return "pending";
  return "unknown";
}

function validTimestamp(value: string | undefined): string {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : new Date().toISOString();
}

function required(value: string | undefined, label: string): string {
  const result = value?.trim();
  if (!result) throw new Error(`${label} is required.`);
  return result;
}
