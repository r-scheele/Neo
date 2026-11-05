import { ProviderResponseError } from "../../../platform/neo-api/src/shared/durable-queue";
import type { WhatsAppOutboundDelivery } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

type ProductCardRetryInput = {
  productRetailerId: string;
  send: (attempt: number) => Promise<WhatsAppOutboundDelivery>;
  wait?: (milliseconds: number) => Promise<void>;
  maxWaitMs?: number;
};

export async function sendMetaProductCardWhenIndexed(input: ProductCardRetryInput): Promise<{
  delivery: WhatsAppOutboundDelivery;
  attempts: number;
  waitedMs: number;
}> {
  const wait = input.wait ?? (async (milliseconds: number) => await new Promise((resolve) => setTimeout(resolve, milliseconds)));
  const maxWaitMs = input.maxWaitMs ?? 10 * 60_000;
  let attempt = 1;
  let waitedMs = 0;

  while (true) {
    try {
      return { delivery: await input.send(attempt), attempts: attempt, waitedMs };
    } catch (error) {
      if (!isMetaProductIndexDelay(error, input.productRetailerId) || waitedMs >= maxWaitMs) throw error;
      const delayMs = Math.min(5_000 * (2 ** Math.min(attempt - 1, 4)), maxWaitMs - waitedMs);
      await wait(delayMs);
      waitedMs += delayMs;
      attempt += 1;
    }
  }
}

export function isMetaProductIndexDelay(error: unknown, productRetailerId: string): boolean {
  if (!(error instanceof ProviderResponseError) || error.status !== 400) return false;
  const root = recordValue(error.response);
  const providerError = recordValue(root?.error);
  const code = providerError?.code;
  const details = stringValue(recordValue(providerError?.error_data)?.details)?.toLowerCase() ?? "";
  return code === 131009
    && details.includes("product not found")
    && details.includes(productRetailerId.toLowerCase());
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
