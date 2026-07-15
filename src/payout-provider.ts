import { createHmac } from "node:crypto";

import type { PayoutRecipientType } from "./domain";
import type { RuntimeEnv } from "./env";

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
  }): Promise<{ providerReference: string; status: "succeeded" }>;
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
    transfer?: (input: { amount: number; currency: "NGN"; idempotencyKey: string; ownerId: string; ownerType: PayoutRecipientType; recipientReference: string; traceId: string }) => Promise<{ providerReference: string; status: "succeeded" }> | { providerReference: string; status: "succeeded" };
    callbackSecret?: string;
    status?: PayoutTransferStatusResult | ((input: { idempotencyKey: string; providerReference?: string }) => Promise<PayoutTransferStatusResult> | PayoutTransferStatusResult);
    balance?: PayoutProviderBalance;
    hostedUrl?: (input: { callbackUrl: string; ownerId: string; ownerType: PayoutRecipientType }, providerReference: string) => string;
  } = {},
): PayoutProvider & { starts: string[]; checks: string[]; transfers: string[]; callbackSignature(rawBody: string): string } {
  const starts: string[] = [];
  const checks: string[] = [];
  const transfers: string[] = [];
  const transferResults = new Map<string, { providerReference: string; status: "succeeded" }>();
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
  return env.APP_ENV !== "production" && env.MOCK_IDENTITY_PROVIDER ? createMockPayoutProvider() : disabledPayoutProvider;
}
