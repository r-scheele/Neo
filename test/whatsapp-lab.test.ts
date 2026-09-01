import assert from "node:assert/strict";
import test from "node:test";

import { startWhatsAppLab } from "../src/whatsapp-lab";

const testPostgresUrl = process.env.NEO_TEST_POSTGRES_URL
  ?? process.env.POSTGRES_DATABASE_URL
  ?? "postgresql://neo:neo@127.0.0.1:5432/neo_test";

function labDatabaseUrl(databaseName: string): string {
  const url = new URL(testPostgresUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

const databaseUrl = labDatabaseUrl("neo_lab_test");
const appPort = 4300;
const port = 4301;

test("WhatsApp Lab runs the signed buyer checkout path and keeps confirmation/payment boundaries", async (context) => {
  const lab = await startWhatsAppLab({ databaseUrl, appPort, port });
  context.after(async () => await lab.close());

  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${lab.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { response, payload: await response.json() as Record<string, unknown> };
  };
  const snapshot = async () => await (await fetch(`${lab.url}/api/snapshot`)).json() as {
    inbound: Array<Record<string, unknown>>;
    outbound: Array<{ id: string; toPhoneNumber: string; body?: string; interactive?: Record<string, unknown> }>;
    catalogueProducts: Array<{ retailerId: string; title: string; imageUrl?: string }>;
    flow: Array<{ status: number; responseScreen?: string }>;
    orders: Array<{ status: string; buyerStatus: string }>;
  };

  const first = await post("/api/messages", { phoneNumber: "+2348090000102", text: "I need black loafers size 42", eventId: "lab-buyer-search-1" });
  assert.equal(first.response.status, 200, JSON.stringify(first.payload));
  assert.equal((first.payload.payload as Record<string, unknown>).duplicate, false);

  const duplicate = await post("/api/messages", { phoneNumber: "+2348090000102", text: "I need black loafers size 42", eventId: "lab-buyer-search-1" });
  assert.equal(duplicate.response.status, 200);
  assert.equal((duplicate.payload.payload as Record<string, unknown>).duplicate, true);

  let state = await snapshot();
  assert.ok(state.catalogueProducts.some((product) => product.title === "Black Leather Loafers"
    && product.imageUrl === "https://shop.withneo.app/assets/seed/catalogue/category-03/product-01.webp"), "Lab catalogue cards must pair the visible loafer title with the matching footwear image");
  const results = state.outbound.at(-1)!;
  assert.equal(results.interactive?.type, "list");
  const resultAction = ((results.interactive?.sections as Array<{ rows: Array<{ id: string }> }>)[0]?.rows[0]?.id);
  assert.ok(resultAction);

  const selection = await post("/api/interactions", { outboundId: results.id, actionId: resultAction });
  assert.equal(selection.response.status, 200);
  state = await snapshot();
  const launch = state.outbound.at(-1)!;
  assert.equal(launch.interactive?.type, "flow", JSON.stringify(launch));

  const opened = await post("/api/flows/open", { outboundId: launch.id });
  assert.equal(opened.response.status, 200);
  const flowId = opened.payload.flowId as string;
  let flowResponse = opened.payload.response as { screen: string; data: Record<string, unknown> };
  assert.equal(flowResponse.screen, "PRODUCTS_ENTRY");
  const productVariantId = (flowResponse.data.products as Array<{ id: string }>)[0]?.id;
  assert.ok(productVariantId);

  const exchange = async (data: Record<string, unknown>) => {
    const result = await post("/api/flows/exchange", { flowId, action: "data_exchange", data });
    assert.equal(result.response.status, 200);
    flowResponse = result.payload.response as { screen: string; data: Record<string, unknown> };
  };
  await exchange({ product_variant_id: productVariantId, quantity: "1" });
  assert.equal(flowResponse.screen, "CART");
  await exchange({ cart_action: "checkout" });
  assert.equal(flowResponse.screen, "ADDRESS");
  const address = {
    recipient_name: "Neo Lab Buyer",
    line1: "10 Adeola Odeku Street",
    line2: "",
    city: "Victoria Island",
    state: "Lagos",
    country: "Nigeria",
    landmark: "",
    delivery_window: "earliest_available",
    delivery_instructions: "",
  };
  await exchange(address);
  assert.equal(flowResponse.screen, "DELIVERY");
  await exchange(address);
  assert.equal(flowResponse.screen, "PAYMENT");
  await exchange({ ...address, payment_method: "bank_transfer" });
  assert.equal(flowResponse.screen, "REVIEW");
  assert.equal(typeof flowResponse.data.result_digest, "string");

  const complete = await post("/api/flows/complete", { flowId });
  assert.equal(complete.response.status, 200);
  state = await snapshot();
  assert.doesNotMatch(JSON.stringify(state.inbound), /wft1\./, "the sanitized Lab snapshot must not expose signed Flow tokens nested in response_json");
  const confirmation = state.outbound.at(-1)!;
  const payNow = (confirmation.interactive?.buttons as Array<{ id: string; title: string }>).find((button) => button.title === "Pay Now");
  assert.ok(payNow, "Flow completion must return the exact Pay Now confirmation boundary");

  const paymentStart = await post("/api/interactions", { outboundId: confirmation.id, actionId: payNow.id });
  assert.equal(paymentStart.response.status, 200);
  state = await snapshot();
  assert.match(state.outbound.at(-1)?.body ?? "", /awaiting payment|will confirm your payment/i);
  assert.deepEqual(state.orders.map((order) => ({ status: order.status, buyerStatus: order.buyerStatus })), [{ status: "payment_pending", buyerStatus: "Awaiting payment" }]);

  const paid = await post("/api/payments/confirm", {});
  assert.equal(paid.response.status, 200, JSON.stringify(paid.payload));
  state = await snapshot();
  assert.ok(state.outbound.some((message) => message.toPhoneNumber === "+2348090000101" && /payment confirmed|prepare the order/i.test(message.body ?? "")), "authoritative payment callback must notify the seller");
  assert.ok(state.flow.every((entry) => entry.status === 200), "every encrypted Flow exchange must validate against the canonical asset");

  const buyerOutboundCount = state.outbound.filter((message) => message.toPhoneNumber === "+2348090000102").length;
  const sellerOutboundCount = state.outbound.filter((message) => message.toPhoneNumber === "+2348090000101").length;
  const sellerOrders = await post("/api/messages", { phoneNumber: "+2348090000101", text: "View orders" });
  assert.equal(sellerOrders.response.status, 200);
  state = await snapshot();
  const sellerMessages = state.outbound.filter((message) => message.toPhoneNumber === "+2348090000101");
  assert.equal(state.outbound.filter((message) => message.toPhoneNumber === "+2348090000102").length, buyerOutboundCount, "seller read must not alter the buyer conversation");
  assert.equal(sellerMessages.length, sellerOutboundCount + 1);
  assert.match(sellerMessages.at(-1)?.body ?? "", /order|prepare/i);
  const sellerList = sellerMessages.at(-1)!;
  const sellerOrderAction = ((sellerList.interactive?.sections as Array<{ rows: Array<{ id: string }> }>)[0]?.rows[0]?.id);
  assert.ok(sellerOrderAction, "seller order list must expose a real list-reply action");
  const sellerDetail = await post("/api/interactions", { outboundId: sellerList.id, actionId: sellerOrderAction });
  assert.equal(sellerDetail.response.status, 200);
  state = await snapshot();
  assert.match(state.outbound.filter((message) => message.toPhoneNumber === "+2348090000101").at(-1)?.body ?? "", /review order|accept order/i);

  const buyerTracking = await post("/api/messages", { phoneNumber: "+2348090000102", text: "Track order" });
  assert.equal(buyerTracking.response.status, 200);
  state = await snapshot();
  const buyerTrackingBody = state.outbound.filter((message) => message.toPhoneNumber === "+2348090000102").at(-1)?.body ?? "";
  assert.match(buyerTrackingBody, /Black Leather Loafers|NEO-/);
  assert.doesNotMatch(buyerTrackingBody, /seller order|shop-owner/i);
});

test("WhatsApp Lab refuses a Flow mutation without the required current form data", async (context) => {
  const lab = await startWhatsAppLab({ databaseUrl: labDatabaseUrl("neo_lab_invalid"), appPort: 4302, port: 4303 });
  context.after(async () => await lab.close());

  const post = async (path: string, body: unknown) => await fetch(`${lab.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await post("/api/messages", { phoneNumber: "+2348090000102", text: "I need black loafers size 42" });
  const state = await (await fetch(`${lab.url}/api/snapshot`)).json() as { outbound: Array<{ id: string; interactive?: Record<string, unknown> }> };
  const result = state.outbound.at(-1)!;
  await post("/api/interactions", { outboundId: result.id, actionId: "1" });
  const afterSelection = await (await fetch(`${lab.url}/api/snapshot`)).json() as { outbound: Array<{ id: string; interactive?: Record<string, unknown> }> };
  const opened = await post("/api/flows/open", { outboundId: afterSelection.outbound.at(-1)!.id });
  const { flowId } = await opened.json() as { flowId: string };
  const invalid = await post("/api/flows/exchange", { flowId, action: "data_exchange", data: { quantity: "1" } });
  assert.equal(invalid.status, 500);
  assert.match((await invalid.json() as { error: string }).error, /Flow endpoint rejected request/i);
});

test("WhatsApp Lab keeps the browser and Flow session aligned across cart back navigation", async (context) => {
  const lab = await startWhatsAppLab({ databaseUrl: labDatabaseUrl("neo_lab_back"), appPort: 4304, port: 4305 });
  context.after(async () => await lab.close());

  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${lab.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { response, payload: await response.json() as Record<string, unknown> };
  };
  const snapshot = async () => await (await fetch(`${lab.url}/api/snapshot`)).json() as {
    outbound: Array<{ id: string; interactive?: Record<string, unknown> }>;
  };

  await post("/api/messages", { phoneNumber: "+2348090000102", text: "I need black loafers size 42" });
  let state = await snapshot();
  const result = state.outbound.at(-1)!;
  const resultAction = ((result.interactive?.sections as Array<{ rows: Array<{ id: string }> }>)[0]?.rows[0]?.id);
  assert.ok(resultAction);
  await post("/api/interactions", { outboundId: result.id, actionId: resultAction });
  state = await snapshot();
  const opened = await post("/api/flows/open", { outboundId: state.outbound.at(-1)!.id });
  const flowId = opened.payload.flowId as string;
  const openedResponse = opened.payload.response as { data: { products: Array<{ id: string }> } };
  const productVariantId = openedResponse.data.products[0]?.id;
  assert.ok(productVariantId);

  const exchange = async (action: "data_exchange" | "BACK", data: Record<string, unknown>) => {
    const result = await post("/api/flows/exchange", { flowId, action, data });
    assert.equal(result.response.status, 200, JSON.stringify(result.payload));
    return result.payload.response as { screen: string; data: Record<string, unknown> };
  };
  assert.equal((await exchange("data_exchange", { product_variant_id: productVariantId, quantity: "1" })).screen, "CART");
  assert.equal((await exchange("BACK", {})).screen, "PRODUCTS");
  const shop = await exchange("BACK", {});
  assert.equal(shop.screen, "SHOP");
  assert.equal(Object.hasOwn(shop.data, "flow_session_id"), false);
  const shopId = (shop.data.shops as Array<{ id: string }>)[0]?.id;
  assert.ok(shopId);
  assert.equal((await exchange("data_exchange", { shop_id: shopId })).screen, "PRODUCTS");
  assert.equal((await exchange("data_exchange", { product_variant_id: productVariantId, quantity: "1" })).screen, "CART");
});

test("WhatsApp Lab refuses a duplicate port before it can reset the running Lab database", async (context) => {
  const databaseUrl = labDatabaseUrl("neo_lab_port_guard");
  const lab = await startWhatsAppLab({ databaseUrl, appPort: 4306, port: 4307 });
  context.after(async () => await lab.close());

  const posted = await fetch(`${lab.url}/api/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phoneNumber: "+2348090000102", text: "I need black loafers size 42" }),
  });
  assert.equal(posted.status, 200);
  const before = await (await fetch(`${lab.url}/api/snapshot`)).json() as { inbound: unknown[]; sessions: unknown[] };
  assert.equal(before.inbound.length, 1);
  assert.equal(before.sessions.length, 1);

  await assert.rejects(
    () => startWhatsAppLab({ databaseUrl, appPort: 4306, port: 4307 }),
    /port 4306 is already in use/i,
  );

  const after = await (await fetch(`${lab.url}/api/snapshot`)).json() as { inbound: unknown[]; sessions: unknown[] };
  assert.equal(after.inbound.length, 1);
  assert.equal(after.sessions.length, 1);
});

test("WhatsApp Lab scenario, reset, evidence filters, and faults operate through the real queue", async (context) => {
  const lab = await startWhatsAppLab({ databaseUrl: labDatabaseUrl("neo_lab_controls"), appPort: 4310, port: 4311 });
  context.after(async () => await lab.close());
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${lab.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { response, payload: await response.json() as Record<string, unknown> };
  };

  assert.equal((await post("/api/scenario", { scenario: "commerce" })).response.status, 200);
  assert.equal((await post("/api/failures", { failure: "queue_retry" })).response.status, 200);
  const inbound = await post("/api/messages", { phoneNumber: "+2348090000102", text: "Hello Neo" });
  assert.equal(inbound.response.status, 200, JSON.stringify(inbound.payload));
  const afterFailure = await (await fetch(`${lab.url}/api/snapshot`)).json() as {
    scenario: string;
    diagnostics: { armedFailure: string; failures: Array<{ failure: string; status: string }> };
    queues: { outbox: Record<string, number> };
    lifecycle: Array<{ code: string }>;
  };
  assert.equal(afterFailure.scenario, "commerce");
  assert.equal(afterFailure.diagnostics.armedFailure, "none");
  assert.deepEqual(afterFailure.diagnostics.failures.map((failure) => ({ failure: failure.failure, status: failure.status })), [
    { failure: "queue_retry", status: "armed" },
    { failure: "queue_retry", status: "consumed" },
  ]);
  assert.equal(afterFailure.lifecycle.some((event) => event.code === "queue.retry_scheduled"), true);

  const reset = await post("/api/reset", {});
  assert.equal(reset.response.status, 200, JSON.stringify(reset.payload));
  const afterReset = await (await fetch(`${lab.url}/api/snapshot`)).json() as { scenario: string; inbound: unknown[]; outbound: unknown[]; diagnostics: { failures: unknown[] } };
  assert.equal(afterReset.scenario, "commerce");
  assert.deepEqual(afterReset.inbound, []);
  assert.deepEqual(afterReset.outbound, []);
  assert.deepEqual(afterReset.diagnostics.failures, []);
});

test("WhatsApp Lab refuses a second process using the same database even with different ports", async (context) => {
  const databaseUrl = labDatabaseUrl("neo_lab_database_guard");
  const lab = await startWhatsAppLab({ databaseUrl, appPort: 4312, port: 4313 });
  context.after(async () => await lab.close());
  await assert.rejects(
    () => startWhatsAppLab({ databaseUrl, appPort: 4314, port: 4315 }),
    /database is already in use/i,
  );
});

test("WhatsApp Lab exposes its separate, capture-only Homes route in provider health", async (context) => {
  const lab = await startWhatsAppLab({ databaseUrl: labDatabaseUrl("neo_lab_health"), appPort: 4308, port: 4309 });
  context.after(async () => await lab.close());

  const page = await fetch(lab.url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Test the conversation\.<\/h2>[\s\S]*Real messages, images, actions, and Flows\./);
  assert.match(html, /data-testid="lab-brand-mark" src="\/assets\/brand\/neo\/neo-mark\.png"/);
  assert.match(html, /class="debug" aria-labelledby="evidence-title"/);
  assert.match(html, /class="neo-web neo-lab"/);
  assert.match(html, /href="\/assets\/web\/neo-web-system\.css(?:\?[^\"]*)?"/);
  assert.match(html, /class="flow-appbar"/);
  assert.match(html, /\/api\/conversations/);

  const brandMark = await fetch(`${lab.url}/assets/brand/neo/neo-mark.png`);
  assert.equal(brandMark.status, 200);
  assert.equal(brandMark.headers.get("content-type"), "image/png");
  assert.ok((await brandMark.arrayBuffer()).byteLength > 1_000);

  const designSystem = await fetch(`${lab.url}/assets/web/neo-web-system.css`);
  assert.equal(designSystem.status, 200);
  assert.match(designSystem.headers.get("content-type") ?? "", /text\/css/);
  assert.match(await designSystem.text(), /--neo-commerce:\s*#ef5b24/);

  const geist = await fetch(`${lab.url}/assets/fonts/geist/Geist-Variable.woff2`);
  assert.equal(geist.status, 200);
  assert.equal(geist.headers.get("content-type"), "font/woff2");
  assert.ok((await geist.arrayBuffer()).byteLength > 50_000);

  const media = await fetch(`${lab.url}/api/media`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phoneNumber: "+2348090000101", mediaType: "image", caption: "product photo" }),
  });
  assert.equal(media.status, 200);
  const conversation = await (await fetch(`${lab.url}/api/conversations`)).json() as { messages: Array<{ displayBody: string; mediaPreviewUrl?: string }> };
  assert.ok(conversation.messages.some((message) => message.displayBody === "product photo" && message.mediaPreviewUrl === "/assets/lab/sample-product.webp"));
  const sampleImage = await fetch(`${lab.url}/assets/lab/sample-product.webp`);
  assert.equal(sampleImage.status, 200);
  assert.equal(sampleImage.headers.get("content-type"), "image/webp");

  const response = await fetch(`${lab.appUrl}/health/providers`);
  assert.equal(response.status, 200);
  const health = await response.json() as {
    whatsappRoutes: Array<{ routeId: string; domain: string; brandName: string; providerBound: boolean; displayPhoneNumberConfigured: boolean }>;
    operationalClosure: { qualified: boolean };
  };
  assert.deepEqual(health.whatsappRoutes.map((route) => ({ routeId: route.routeId, domain: route.domain, brandName: route.brandName, providerBound: route.providerBound, displayPhoneNumberConfigured: route.displayPhoneNumberConfigured })), [
    { routeId: "commerce-primary", domain: "commerce", brandName: "Neo Commerce", providerBound: true, displayPhoneNumberConfigured: true },
    { routeId: "homes-primary", domain: "homes", brandName: "Neo Homes", providerBound: true, displayPhoneNumberConfigured: true },
  ]);
  assert.equal(health.operationalClosure.qualified, false);
});

test("WhatsApp Lab keeps exact Homes coordinates out of the sanitized inspector payload", async (context) => {
  const lab = await startWhatsAppLab({
    databaseUrl: labDatabaseUrl("neo_lab_location_privacy"),
    appPort: 4308,
    port: 4309,
  });
  context.after(async () => await lab.close());

  const response = await fetch(`${lab.url}/api/locations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ phoneNumber: "+2348090000111", latitude: 9.0765, longitude: 7.3986, name: "Gwarinpa, Abuja" }),
  });
  assert.equal(response.status, 200);
  const snapshot = await (await fetch(`${lab.url}/api/snapshot`)).json() as { inbound: unknown[] };
  const serialized = JSON.stringify(snapshot.inbound);
  assert.doesNotMatch(serialized, /9\.0765|7\.3986|\+2348090000111|Gwarinpa, Abuja/);
  assert.match(serialized, /\[private\]/);
  assert.match(serialized, /\[redacted\]/);
});

test("WhatsApp Lab exercises every seller product input through the real runtime and exposes only draft completeness", async (context) => {
  const lab = await startWhatsAppLab({
    databaseUrl: labDatabaseUrl("neo_lab_product_creation"),
    appPort: 4316,
    port: 4317,
  });
  context.after(async () => await lab.close());
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${lab.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { response, payload: await response.json() as Record<string, unknown> };
  };
  const snapshot = async () => await (await fetch(`${lab.url}/api/snapshot`)).json() as {
    productDrafts: Array<{ step: string; fieldsPresent: string[]; fieldsMissing: string[]; pendingPhotoReview: boolean; readyForReview: boolean }>;
    outbound: Array<{ id: string; body?: string; interactive?: { buttons?: Array<{ id: string; title: string }> } }>;
  };
  const seller = "+2348090000101";

  for (const text of [
    "Add product",
    "Stock: 30 packs",
    "Description: 50cl bottled table water",
    "Category: drinks",
    "Price: ₦1,000",
  ]) {
    const result = await post("/api/messages", { phoneNumber: seller, text });
    assert.equal(result.response.status, 200, JSON.stringify(result.payload));
  }
  let state = await snapshot();
  assert.deepEqual(state.productDrafts[0]?.fieldsPresent, ["category", "description", "price", "stock"]);
  assert.deepEqual(state.productDrafts[0]?.fieldsMissing, ["title"]);
  assert.equal(state.productDrafts[0]?.readyForReview, false);

  const media = await post("/api/media", { phoneNumber: seller, mediaType: "image", caption: "product photo" });
  assert.equal(media.response.status, 200, JSON.stringify(media.payload));
  state = await snapshot();
  assert.equal(state.productDrafts[0]?.pendingPhotoReview, true);
  const photoReview = state.outbound.at(-1)!;
  const usePhoto = photoReview.interactive?.buttons?.find((button) => button.title === "Use this photo");
  assert.ok(usePhoto, "the real product image path must require an explicit photo decision");
  assert.equal((await post("/api/interactions", { outboundId: photoReview.id, actionId: usePhoto.id })).response.status, 200);

  assert.equal((await post("/api/messages", { phoneNumber: seller, text: "Elim Table Water 50cl" })).response.status, 200);
  state = await snapshot();
  assert.deepEqual(state.productDrafts[0]?.fieldsPresent, ["title", "category", "description", "price", "stock", "imageUrl"]);
  assert.deepEqual(state.productDrafts[0]?.fieldsMissing, []);
  assert.equal(state.productDrafts[0]?.readyForReview, true);
  assert.match(state.outbound.at(-1)?.body ?? "", /buyers will see|price|stock/i);
  assert.doesNotMatch(
    JSON.stringify(state.productDrafts),
    /Elim Table Water 50cl|30 packs|50cl bottled table water|Category: drinks|Price: ₦1,000|product photo/i,
    "the inspector must expose completeness without replaying seller content",
  );
});
