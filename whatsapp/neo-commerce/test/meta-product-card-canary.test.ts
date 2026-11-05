import assert from "node:assert/strict";
import test from "node:test";

import { ProviderResponseError } from "../../../platform/neo-api/src/shared/durable-queue";
import { isMetaProductIndexDelay, sendMetaProductCardWhenIndexed } from "../src/meta-product-card-canary";

const retailerId = "WA-EXACT-SKU";

function indexDelayError(id = retailerId): ProviderResponseError {
  return new ProviderResponseError(
    "Meta WhatsApp send failed with HTTP 400",
    {
      error: {
        code: 131009,
        error_data: {
          details: `product not found for product_retailer_id, ${id}, in catalog_id, catalog-1`,
        },
      },
    },
    400,
  );
}

test("Meta product-card canary retries only the exact temporary product-index delay", async () => {
  let calls = 0;
  const waits: number[] = [];
  const result = await sendMetaProductCardWhenIndexed({
    productRetailerId: retailerId,
    send: async () => {
      calls += 1;
      if (calls < 3) throw indexDelayError();
      return { providerMessageId: "wamid.ready" };
    },
    wait: async (milliseconds) => { waits.push(milliseconds); },
  });

  assert.equal(result.delivery.providerMessageId, "wamid.ready");
  assert.equal(result.attempts, 3);
  assert.equal(result.waitedMs, 15_000);
  assert.deepEqual(waits, [5_000, 10_000]);
});

test("Meta product-card canary does not retry a different SKU or provider failure", async () => {
  assert.equal(isMetaProductIndexDelay(indexDelayError("WA-OTHER-SKU"), retailerId), false);
  assert.equal(isMetaProductIndexDelay(new Error("network failed"), retailerId), false);

  let waits = 0;
  await assert.rejects(
    () => sendMetaProductCardWhenIndexed({
      productRetailerId: retailerId,
      send: async () => { throw indexDelayError("WA-OTHER-SKU"); },
      wait: async () => { waits += 1; },
    }),
    /Meta WhatsApp send failed/,
  );
  assert.equal(waits, 0);
});

test("Meta product-card canary stops retrying when the bounded index window expires", async () => {
  const waits: number[] = [];
  await assert.rejects(
    () => sendMetaProductCardWhenIndexed({
      productRetailerId: retailerId,
      send: async () => { throw indexDelayError(); },
      wait: async (milliseconds) => { waits.push(milliseconds); },
      maxWaitMs: 12_000,
    }),
    /Meta WhatsApp send failed/,
  );
  assert.deepEqual(waits, [5_000, 7_000]);
});
