import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { startWhatsAppLab } from "../src/shared/whatsapp-lab";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { type WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { openDatabase } from "../src/shared/db";
import { confirmFixtureRentalCosts } from "./homes-rental-cost-fixture";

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

  const buyerState = () => lab.db.queryOne(
    `SELECT users.roles_json, chat_sessions.role_context, (SELECT count(*) FROM merchants) AS merchants,
       (SELECT count(*) FROM stores) AS stores FROM chat_sessions JOIN users ON users.id = chat_sessions.user_id
       WHERE users.phone_number = $1`, ["+2348090000102"],
  );
  const beforeSale = await buyerState();
  assert.equal(beforeSale?.role_context, "buyer");
  const sale = await post("/api/messages", { phoneNumber: "+2348090000102", text: "I want to start selling" });
  assert.equal(sale.response.status, 200);
  state = await snapshot();
  assert.match(state.outbound.at(-1)?.body ?? "", /Personal listings.*prepare privately/);
  for (const text of ["Actually ₦215,000", "Publish", "Cancel"]) {
    const response = await post("/api/messages", { phoneNumber: "+2348090000102", text });
    assert.equal(response.response.status, 200);
    state = await snapshot();
    assert.match(state.outbound.at(-1)?.body ?? "", /Nothing was listed/);
    assert.doesNotMatch(state.outbound.at(-1)?.body ?? "", /215,000|https?:/);
  }
  assert.deepEqual(await lab.db.query("SELECT reference FROM neo_personal_items"), []);
  assert.deepEqual(await buyerState(), beforeSale);

  const countBeforeInvalidReply = state.inbound.length;
  const invalidReply = await post("/api/interactions", { outboundId: results.id, actionId: "not-a-choice" });
  assert.equal(invalidReply.response.status, 500);
  assert.equal((await snapshot()).inbound.length, countBeforeInvalidReply, "a reply absent from the actual message cannot reach the signed webhook");
  const selection = await post("/api/interactions", { outboundId: results.id, actionId: resultAction });
  assert.equal(selection.response.status, 200);
  state = await snapshot();
  const launch = state.outbound.at(-1)!;
  assert.equal(launch.interactive?.type, "flow", JSON.stringify(launch));
  const conversations = await (await fetch(`${lab.url}/api/conversations`)).json() as { messages: Array<{ kind: string; displayBody: string }> };
  const selectedRow = (results.interactive!.sections as Array<{ rows: Array<{ id: string; title: string }> }>).flatMap(section => section.rows).find(row => row.id === resultAction)!;
  assert.equal(conversations.messages.filter(message => message.kind === "interactive").at(-1)?.displayBody, selectedRow.title);
  const roomAsset = await fetch(`${lab.url}/assets/lab/sample-room.jpg`);
  assert.equal(roomAsset.headers.get("content-type"), "image/jpeg");
  assert.equal(Buffer.from(await roomAsset.arrayBuffer()).subarray(0, 2).toString("hex"), "ffd8");
  const videoAsset = await fetch(`${lab.url}/assets/lab/video-codec-fixture.mp4`);
  assert.equal(videoAsset.headers.get("content-type"), "video/mp4");
  assert.equal(Buffer.from(await videoAsset.arrayBuffer()).subarray(4, 8).toString(), "ftyp");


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
  const resultAction = (result.interactive?.sections as Array<{ rows: Array<{ id: string }> }>)[0]!.rows[0]!.id;
  await post("/api/interactions", { outboundId: result.id, actionId: resultAction });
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
  assert.equal(afterFailure.queues.outbox.retry, 1);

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


test("WhatsApp Lab retains actually delivered Homes photos and videos after link expiry, and purges them on reset", { timeout: 90_000 }, async (context) => {
  const lab = await startWhatsAppLab({ databaseUrl: labDatabaseUrl("neo_lab_media_retention"), appPort: 4320, port: 4321 });
  context.after(async () => await lab.close());
  const supplier = "+2348090000111", renter = "+2348090000112";
  type Message = { id: string; toPhoneNumber: string; messageType: string; body?: string; mediaUrl?: string; mediaPreviewUrl?: string; interactive?: { type: string; buttons?: Array<{ id: string; title: string }>; sections?: Array<{ rows: Array<{ id: string; title: string }> }> } };
  const snapshot = async () => await (await fetch(`${lab.url}/api/snapshot`)).json() as { outbound: Message[] };
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${lab.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.text());
  };
  const text = async (phoneNumber: string, value: string) => await post("/api/messages", { phoneNumber, text: value });
  const choose = async (phoneNumber: string, title: string) => {
    const message = (await snapshot()).outbound.filter(message => message.toPhoneNumber === phoneNumber).at(-1)!;
    const choice = message.interactive?.buttons?.find(button => button.title === title);
    assert.ok(choice, JSON.stringify(message));
    await post("/api/interactions", { outboundId: message.id, actionId: choice.id });
  };
  await text(supplier, "I'm moving out of my apartment");
  await text(supplier, "Gwarinpa, Abuja");
  await post("/api/locations", { phoneNumber: supplier, latitude: 9.0765, longitude: 7.3986, name: "Gwarinpa, Abuja" });
  for (const value of ["Two-bedroom flat", "₦3.5m annual", "1 year upfront", "No more fees", new Date().toISOString().slice(0, 10)]) await text(supplier, value);
  await post("/api/media", { phoneNumber: supplier, mediaType: "video", caption: "walkthrough" });
  await post("/api/media", { phoneNumber: supplier, mediaType: "image", caption: "outside" });
  // This media fixture uses the canonical cost service; the browser test covers the app API handoff.
  const db = openDatabase(labDatabaseUrl("neo_lab_media_retention"));
  try {
    const listing = await db.queryOne<{ id: string; owner_participant_id: string; conversation_identity: string }>(
      `SELECT l.id, l.owner_participant_id, l.conversation_identity FROM homes_listings l
       JOIN homes_participants p ON p.id=l.owner_participant_id AND p.tenant_id=l.tenant_id
       WHERE l.tenant_id=$1 AND p.canonical_phone=$2`, ["neo-homes", supplier]);
    assert.ok(listing);
    await confirmFixtureRentalCosts(db, { tenantId: "neo-homes", listingId: listing.id, ownerParticipantId: listing.owner_participant_id,
      conversationIdentity: listing.conversation_identity, actorId: supplier }, new Date().toISOString());
  } finally { await db.close(); }
  await text(supplier, "resume");
  await choose(supplier, "Confirm publish");
  for (const kind of ["photos", "videos"]) {
    await text(supplier, `share listing ${kind} with matched renters`);
    await choose(supplier, "Confirm permission");
  }
  for (const value of ["I need a two-bedroom flat around Gwarinpa, nothing pass ₦4m", "Annual rent", "This month", "Notify me"]) await text(renter, value);
  await choose(renter, "Activate search");
  await text(renter, "my options");
  const choices = (await snapshot()).outbound.filter(message => message.toPhoneNumber === renter).at(-1)!;
  const row = choices.interactive?.sections?.flatMap(section => section.rows)[0];
  assert.ok(row, JSON.stringify(choices));
  await post("/api/interactions", { outboundId: choices.id, actionId: row.id });
  const preview = (await snapshot()).outbound.filter(message => message.toPhoneNumber === renter).at(-1)!;
  assert.equal(preview.messageType, "image");
  assert.match(preview.body!, /Here's a two-bedroom flat in Gwarinpa/);
  assert.deepEqual(preview.interactive?.buttons?.map(button => button.title), ["See photos", "View costs", "More actions"]);
  await choose(renter, "See photos");
  await choose(renter, "Watch video");
  const firstVideo = (await snapshot()).outbound.filter(message => message.toPhoneNumber === renter).at(-1)!;
  assert.match(firstVideo.body!, /video 1 of 1.*part 1 of 1/);
  await choose(renter, "Replay part");
  const replay = (await snapshot()).outbound.filter(message => message.toPhoneNumber === renter).at(-1)!;
  assert.equal(replay.messageType, "video", JSON.stringify(replay));
  assert.equal(new URL(replay.mediaUrl!).pathname, new URL(firstVideo.mediaUrl!).pathname);
  assert.deepEqual(replay.interactive?.buttons, firstVideo.interactive?.buttons);
  const costs = preview.interactive!.buttons!.find(button => button.title === "View costs")!;
  await post("/api/interactions", { outboundId: preview.id, actionId: costs.id });
  assert.match((await snapshot()).outbound.filter(message => message.toPhoneNumber === renter).at(-1)!.body!, /₦3,500,000/);
  const more = preview.interactive!.buttons!.find(button => button.title === "More actions")!;
  await post("/api/interactions", { outboundId: preview.id, actionId: more.id });
  const actions = (await snapshot()).outbound.filter(message => message.toPhoneNumber === renter).at(-1)!;
  assert.equal(actions.interactive?.type, "list");
  const save = actions.interactive!.sections!.flatMap(section => section.rows).find(row => row.title === "Save home")!;
  assert.ok(save);
  await post("/api/interactions", { outboundId: actions.id, actionId: save.id });
  assert.match((await snapshot()).outbound.filter(message => message.toPhoneNumber === renter).at(-1)!.body!, /saved/i);
  const delivered = (await snapshot()).outbound.filter(message => message.toPhoneNumber === renter && message.mediaPreviewUrl);
  assert.ok(delivered.some(message => message.messageType === "image"), "standard mode delivers the actual photo");
  assert.ok(delivered.some(message => message.messageType === "video"), "tour delivers the validated MP4");
  const originalFetch = globalThis.fetch;
  const wireMessages: any[] = [];
  globalThis.fetch = (async (url, init) => {
    if (String(url).startsWith("https://graph.facebook.com/")) {
      wireMessages.push(JSON.parse(await new Response(init?.body).text()));
      return new Response(JSON.stringify({ messages: [{ id: "wamid.local-media-parity" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return originalFetch(url, init);
  }) as typeof fetch;
  try {
    const meta = createMetaWhatsAppProvider({ appSecret: "local-secret", accessToken: "local-token", phoneNumberId: "local-phone" });
    for (const message of delivered) {
      await meta.sendMessage({ toPhoneNumber: renter, messageType: message.messageType, body: message.body, mediaUrl: message.mediaUrl, interactive: message.interactive } as WhatsAppOutboundMessage);
      const wire = wireMessages.at(-1);
      assert.equal(wire.type, "interactive");
      assert.equal(wire.interactive.body.text, message.body, "production Meta uses the exact conversational lab caption");
      assert.equal(wire.interactive.header[message.messageType].link, message.mediaUrl);
      assert.deepEqual(wire.interactive.action.buttons.map((button: any) => button.reply), message.interactive!.buttons, "production Meta uses every exact home-bound lab action");
    }
  } finally { globalThis.fetch = originalFetch; }
  const originalBytes = new Map<string, Buffer>();
  for (const message of delivered) {
    assert.match(message.mediaPreviewUrl!, /^\/api\/captured-media\/[a-f0-9-]{36}$/);
    const original = await fetch(message.mediaUrl!);
    assert.equal(original.status, 200);
    originalBytes.set(message.id, Buffer.from(await original.arrayBuffer()));
    const received = await fetch(`${lab.url}${message.mediaPreviewUrl}`);
    assert.equal(received.status, 200);
    assert.equal(received.headers.get("cache-control"), "private, no-store");
    assert.equal(received.headers.get("content-type"), message.messageType === "video" ? "video/mp4" : "image/jpeg");
    assert.deepEqual(Buffer.from(await received.arrayBuffer()), originalBytes.get(message.id));
  }
  const originalClock = Date.now;
  try {
    Date.now = () => originalClock() + 6 * 60_000;
    for (const message of delivered) {
      assert.equal((await fetch(message.mediaUrl!)).status, 404, "original production proof expires");
      const received = await fetch(`${lab.url}${message.mediaPreviewUrl}`);
      assert.equal(received.status, 200, "received attachment survives expiry");
      assert.deepEqual(Buffer.from(await received.arrayBuffer()), originalBytes.get(message.id));
    }
  } finally { Date.now = originalClock; }
  await lab.db.execute("UPDATE homes_listings SET matched_media_permission=FALSE,matched_video_permission=FALSE WHERE tenant_id='neo-homes'");
  for (const message of delivered) {
    assert.equal((await fetch(message.mediaUrl!)).status, 404, "revocation prevents a new production fetch");
    const received = await fetch(`${lab.url}${message.mediaPreviewUrl}`);
    assert.equal(received.status, 200, "revocation cannot recall an already delivered attachment");
    assert.deepEqual(Buffer.from(await received.arrayBuffer()), originalBytes.get(message.id));
  }
  assert.equal((await fetch(`${lab.url}/api/captured-media/00000000-0000-4000-8000-000000000000`)).status, 404);
  await lab.reset();
  for (const message of delivered) assert.equal((await fetch(`${lab.url}${message.mediaPreviewUrl}`)).status, 404, "reset purges retained private bytes");
});

test("WhatsApp Lab replays the engine-rendered Homes move-in offer: buttons, typed equivalent, stale tap, and free text", { timeout: 90_000 }, async (context) => {
  const lab = await startWhatsAppLab({ databaseUrl: labDatabaseUrl("neo_lab_homes_offer"), appPort: 4322, port: 4323 });
  context.after(async () => await lab.close());

  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${lab.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { response, payload };
  };
  type Outbound = { id: string; toPhoneNumber: string; messageType: string; body?: string; interactive?: { type: string; buttons?: Array<{ id: string; title: string }>; sections?: Array<{ rows: Array<{ id: string; title: string }> }> } };
  const snapshot = async () => await (await fetch(`${lab.url}/api/snapshot`)).json() as { inbound: Array<{ fromPhoneNumber: string; kind: string; displayBody: string }>; outbound: Outbound[] };
  const lastOutbound = async (phone: string) => (await snapshot()).outbound.filter((message) => message.toPhoneNumber === phone).at(-1)!;
  const text = async (phone: string, value: string) => {
    const result = await post("/api/messages", { phoneNumber: phone, text: value });
    assert.equal(result.response.status, 200, JSON.stringify(result.payload));
  };

  const renter = "+2348090000112";

  // Reach the move-in date step: buttons rendered by the shared presentation engine.
  await text(renter, "I need a two-bedroom flat around Gwarinpa, nothing pass ₦4m");
  await text(renter, "Annual rent");
  const moveIn = await lastOutbound(renter);
  assert.equal(moveIn.interactive?.type, "button", JSON.stringify(moveIn));
  assert.deepEqual(moveIn.interactive.buttons!.map((button) => button.title), ["Immediately", "This month", "Just looking"]);

  // A tapped choice resolves and advances with no model work.
  const thisMonth = moveIn.interactive.buttons!.find((button) => button.title === "This month")!;
  assert.equal((await post("/api/interactions", { outboundId: moveIn.id, actionId: thisMonth.id })).response.status, 200);

  // A stale tap on the same (now superseded) control id recovers accurately and performs nothing.
  assert.equal((await post("/api/interactions", { outboundId: moveIn.id, actionId: thisMonth.id })).response.status, 200);
  const afterStale = await lastOutbound(renter);
  assert.match(afterStale.body ?? "", /no longer available|expired|not recognised|not belong/i);

  // A typed equivalent (bare number "2") resolves on a fresh seeker draft.
  const renterB = "+2348090000113";
  await text(renterB, "I need a studio flat around Wuse, nothing pass ₦2m");
  await text(renterB, "Monthly rent");
  const moveInB = await lastOutbound(renterB);
  assert.equal(moveInB.interactive?.type, "button", JSON.stringify(moveInB));
  await text(renterB, "2");
  assert.match((await lastOutbound(renterB)).body ?? "", /match|available|notify/i);

  // Free text falls through to today's behaviour unchanged (no offer-rejection reply).
  await text(renterB, "forget that");
  const afterFreeText = await lastOutbound(renterB);
  assert.doesNotMatch(afterFreeText.body ?? "", /no longer available|expired|not recognised|not belong/i);

  // Transcript captured for the report (synthetic data only).
  const transcript = await snapshot();
  console.log("HOMES_OFFER_TRANSCRIPT=" + JSON.stringify({ inbound: transcript.inbound, outbound: transcript.outbound }, null, 2));
});

test("WhatsApp Lab renders the engine consent offer and a tap consents, with a stale tap safe", { timeout: 90_000 }, async (context) => {
  const lab = await startWhatsAppLab({ databaseUrl: labDatabaseUrl("neo_lab_homes_consent"), appPort: 4324, port: 4325 });
  context.after(async () => await lab.close());

  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${lab.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { response, payload };
  };
  type Outbound = { id: string; toPhoneNumber: string; messageType: string; body?: string; interactive?: { type: string; buttons?: Array<{ id: string; title: string }> } };
  const snapshot = async () => await (await fetch(`${lab.url}/api/snapshot`)).json() as { inbound: Array<{ fromPhoneNumber: string; kind: string; displayBody: string }>; outbound: Outbound[] };
  const lastOutbound = async (phone: string) => (await snapshot()).outbound.filter((message) => message.toPhoneNumber === phone).at(-1)!;
  const text = async (phone: string, value: string) => {
    const result = await post("/api/messages", { phoneNumber: phone, text: value });
    assert.equal(result.response.status, 200, JSON.stringify(result.payload));
  };

  const renter = "+2348090000112";
  await text(renter, "I need a two-bedroom flat around Gwarinpa, nothing pass ₦4m");
  await text(renter, "Annual rent");
  await text(renter, "This month");

  const consent = await lastOutbound(renter);
  assert.deepEqual(consent.interactive?.buttons?.map((button) => button.title), ["Enable match alerts", "No alerts"], JSON.stringify(consent));
  assert.ok(consent.interactive!.buttons!.every((button) => /^[0-9a-f]{32}\.\d{1,}\.[0-9a-f]{12}$/.test(button.id)), "consent buttons are engine-rendered control ids");

  const accept = consent.interactive!.buttons!.find((button) => button.title === "Enable match alerts")!;
  assert.equal((await post("/api/interactions", { outboundId: consent.id, actionId: accept.id })).response.status, 200);
  const review = await lastOutbound(renter);
  assert.match(review.body ?? "", /Confirm this action|Confirm/i, "consent opens the existing activation review");

  // A stale accept tap on the now-superseded control id must not change anything.
  assert.equal((await post("/api/interactions", { outboundId: consent.id, actionId: accept.id })).response.status, 200);
  const afterStale = await lastOutbound(renter);
  assert.match(afterStale.body ?? "", /no longer available|expired|not recognised|not belong/i);

  const transcript = await snapshot();
  console.log("HOMES_CONSENT_TRANSCRIPT=" + JSON.stringify({ inbound: transcript.inbound, outbound: transcript.outbound }, null, 2));
});

test("WhatsApp Lab keeps a private Tanke request through signed messages, taps and a role switch", { timeout: 90_000 }, async (context) => {
  const lab = await startWhatsAppLab({ databaseUrl: labDatabaseUrl("neo_lab_saved_requests"), appPort: 4326, port: 4327 });
  context.after(async () => await lab.close());

  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${lab.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.clone().text());
  };
  type Outbound = { id: string; toPhoneNumber: string; body?: string; interactive?: { type: string; buttons?: Array<{ id: string; title: string }>; sections?: Array<{ rows: Array<{ id: string; title: string }> }> } };
  const buyer = "+2348090000102";
  const last = async (phone = buyer) => {
    const snapshot = await (await fetch(`${lab.url}/api/snapshot`)).json() as { outbound: Outbound[] };
    return snapshot.outbound.filter((message) => message.toPhoneNumber === phone).at(-1)!;
  };
  const text = async (value: string, eventId?: string) => await post("/api/messages", { phoneNumber: buyer, text: value, ...(eventId ? { eventId } : {}) });
  const tap = async (message: Outbound, title: string) => {
    const choices = message.interactive?.buttons ?? message.interactive?.sections?.flatMap((section) => section.rows) ?? [];
    const choice = choices.find((item) => item.title === title);
    assert.ok(choice, `no “${title}” in ${JSON.stringify(message)}`);
    await post("/api/interactions", { outboundId: message.id, actionId: choice.id });
  };
  const requests = async () => await lab.db.query<{ state: string; requirements: { notify: string }; version: number }>(
    "SELECT state, requirements, version FROM neo_demand_requests");

  await text("Save request: iPhone 13, 128GB, used, within 5km of Tanke, under ₦370,000", "tanke-1");
  const review = await last();
  assert.match(review.body ?? "", /not saved yet/);
  await text("Save request: iPhone 13, 128GB, used, within 5km of Tanke, under ₦370,000", "tanke-1");
  assert.equal((await requests()).length, 1);
  assert.equal((await requests())[0]!.state, "draft");

  await tap(review, "Confirm");
  assert.match((await last()).body ?? "", /^Saved privately\./);
  await tap(review, "Confirm");
  assert.deepEqual((await requests()).map((row) => [row.state, row.requirements.notify, row.version]), [["active", "none", 2]]);

  await text("View orders", "tanke-role");
  await post("/api/messages", { phoneNumber: "+2348090000101", text: "my requests" });
  assert.match((await last("+2348090000101")).body ?? "", /no open saved requests/);

  await text("my requests");
  await tap(await last(), "Pause");
  assert.match((await last()).body ?? "", /^Pause this request\?/);
  await tap(await last(), "Confirm");
  assert.match((await last()).body ?? "", /Status: paused\. Alerts: off/);
  await tap(await last(), "Resume");
  assert.match((await last()).body ?? "", /^Resume this request\?/);
  await tap(await last(), "Confirm");
  assert.match((await last()).body ?? "", /Status: active\. Alerts: off/);
  await tap(await last(), "Edit");
  await text("under ₦400,000");
  await tap(await last(), "Confirm");
  assert.match((await last()).body ?? "", /below ₦400,000/);
  await text("my requests");
  const listed = await last();
  await text("cancel request");
  const ending = await last();
  assert.match(ending.body ?? "", /^Cancel this request\?/);
  const [row] = await lab.db.query<{ id: string; version: number }>("SELECT id, version FROM neo_demand_requests");
  await text(`saved-request:cancel:${row!.id}:${row!.version}`);
  assert.match((await last()).body ?? "", /Use the buttons above/);
  await tap(listed, "Cancel request");
  assert.match((await last()).body ?? "", /out of date/);
  assert.equal((await requests())[0]!.state, "active");
  await tap(ending, "Confirm");
  assert.match((await last()).body ?? "", /^Cancelled\./);
  await tap(ending, "Confirm");
  assert.equal((await requests())[0]!.state, "cancelled");

  for (const table of ["neo_notification_intents", "neo_notification_permissions", "buyer_saved_intents"]) {
    assert.equal((await lab.db.queryOne<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`))!.count, 0, table);
  }

  // STOP needs no review and wins over a pending control; the opt-out is durable and a later confirmation keeps it.
  await text("Save request: Galaxy S23, used, anywhere, no limit");
  await tap(await last(), "Confirm");
  await text("my requests");
  await tap(await last(), "Pause");
  const pending = await last();
  await text("STOP");
  const optedOut = async () => (await lab.db.queryOne<{ opted_out: boolean }>(
    "SELECT preferences.opted_out FROM neo_notification_preferences preferences JOIN users ON users.id = preferences.participant_id WHERE users.phone_number = $1",
    [buyer]))?.opted_out;
  assert.equal(await optedOut(), true);
  await tap(pending, "Confirm");
  assert.equal(await optedOut(), true);
  assert.ok((await requests()).every((row) => row.requirements.notify === "none"));
});

test("WhatsApp Lab offers to keep a search that found nothing, and saves only on confirmation", { timeout: 90_000 }, async (context) => {
  const lab = await startWhatsAppLab({ databaseUrl: labDatabaseUrl("neo_lab_save_offer"), appPort: 4328, port: 4329 });
  context.after(async () => await lab.close());

  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${lab.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.clone().text());
  };
  type Choice = { id: string; title: string };
  type Outbound = { id: string; toPhoneNumber: string; body?: string; interactive?: { buttons?: Choice[]; sections?: Array<{ rows: Choice[] }> } };
  const buyer = "+2348090000102";
  const last = async () => {
    const snapshot = await (await fetch(`${lab.url}/api/snapshot`)).json() as { outbound: Outbound[] };
    return snapshot.outbound.filter((message) => message.toPhoneNumber === buyer).at(-1)!;
  };
  const text = async (value: string) => await post("/api/messages", { phoneNumber: buyer, text: value });
  const choices = (message: Outbound) => message.interactive?.buttons ?? message.interactive?.sections?.flatMap((section) => section.rows) ?? [];
  const tap = async (message: Outbound, title: string) => {
    const choice = choices(message).find((item) => item.title === title);
    assert.ok(choice, `no “${title}” in ${JSON.stringify(message)}`);
    await post("/api/interactions", { outboundId: message.id, actionId: choice.id });
  };
  const count = async (table: string) => (await lab.db.queryOne<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`))!.count;
  const silentTables = async () => {
    for (const table of ["neo_notification_intents", "neo_notification_permissions", "buyer_saved_intents"]) assert.equal(await count(table), 0, table);
  };

  await text("Find me an iPhone 13, 128GB, below ₦370k around Tanke.");
  const older = await last();
  assert.match(older.body ?? "", /couldn’t find/);
  assert.ok(choices(older).some((item) => item.title === "Deals"), "the old routes stay");
  assert.ok(choices(older).some((item) => item.title === "Save request"), JSON.stringify(older));
  assert.equal(await count("neo_demand_requests"), 0);

  // A newer search retires the earlier button, and typing its title is not a tap.
  await text("Find me a PlayStation 5 under ₦200,000");
  const newer = await last();
  await tap(older, "Save request");
  assert.equal(await count("neo_demand_requests"), 0);
  await text("Find me an iPhone 13, 128GB, below ₦370k around Tanke.");
  const offer = await last();
  await text("Save request");
  assert.equal(await count("neo_demand_requests"), 0);
  await tap(newer, "Save request");
  assert.equal(await count("neo_demand_requests"), 0);

  await text("Find me an iPhone 13, 128GB, below ₦370k around Tanke.");
  await tap(await last(), "Save request");
  const review = await last();
  assert.match(review.body ?? "", /not saved yet:\niPhone 13, 128GB, below ₦370,000\n/);
  assert.match(review.body ?? "", /Still needed: condition.*area/);
  assert.match(review.body ?? "", /You wrote “around Tanke”/);
  assert.ok(!choices(review).some((item) => item.title === "Confirm"));
  const rows = async () => await lab.db.query<{ state: string; requirements: Record<string, unknown> }>("SELECT state, requirements FROM neo_demand_requests");
  assert.deepEqual((await rows()).map((row) => row.state), ["draft"]);
  assert.equal((await rows())[0]!.requirements.location, undefined);

  await text("used, within 5km of Tanke");
  await tap(await last(), "Confirm");
  assert.match((await last()).body ?? "", /^Saved privately\./);
  const [saved] = await rows();
  assert.equal(saved!.state, "active");
  assert.equal(saved!.requirements.notify, "none");
  assert.deepEqual(saved!.requirements.priceCeiling, { amountMinor: 37_000_000, currency: "NGN", boundary: "below" });
  await silentTables();

  await tap(offer, "Save request");
  assert.equal(await count("neo_demand_requests"), 1);

  // The search text loses the comma in ₦200,000; the draft must not lose the thousands.
  await text("Find me a PlayStation 5 under ₦200,000");
  await tap(await last(), "Save request");
  assert.match((await last()).body ?? "", /not saved yet:\nPlayStation 5, below ₦200,000\n/);

  // An inclusive limit stays inclusive, though the search adds its own "under".
  await tap(await last(), "Discard");
  await text("Find me a Nintendo Switch, at most ₦400,000");
  await tap(await last(), "Save request");
  assert.match((await last()).body ?? "", /not saved yet:\nNintendo Switch, at most ₦400,000\n/);
  await silentTables();
});

test("WhatsApp Lab separates home searches, new products and genuine budget refinements", { timeout: 90_000 }, async (context) => {
  const lab = await startWhatsAppLab({ databaseUrl: labDatabaseUrl("neo_lab_context_0535"), appPort, port });
  context.after(async () => await lab.close());
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${lab.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.clone().text());
  };
  type Outbound = { id: string; toPhoneNumber: string; body?: string; interactive?: { type: string; buttons?: Array<{ id: string; title: string }>; sections?: Array<{ rows: Array<{ id: string; title: string }> }> } };
  const buyer = "+2348090000102";
  const last = async (phone = buyer) => {
    const snapshot = await (await fetch(`${lab.url}/api/snapshot`)).json() as { outbound: Outbound[] };
    return snapshot.outbound.filter((message) => message.toPhoneNumber === phone).at(-1)!;
  };
  const text = async (value: string, eventId?: string) => await post("/api/messages", { phoneNumber: buyer, text: value, ...(eventId ? { eventId } : {}) });
  const tap = async (message: Outbound, title: string) => {
    const choices = message.interactive?.buttons ?? message.interactive?.sections?.flatMap((section) => section.rows) ?? [];
    const choice = choices.find((item) => item.title === title);
    assert.ok(choice, `no “${title}” in ${JSON.stringify(message)}`);
    await post("/api/interactions", { outboundId: message.id, actionId: choice.id });
  };
  const ask = async (value: string) => {
    const before = (await last())?.id;
    await text(value);
    const result = await last();
    assert.ok(result && result.id !== before, value);
    context.diagnostic(JSON.stringify([value, result.body]));
    return result;
  };
  const draft = async (message: Outbound) => {
    await tap(message, "Save request");
    const review = await last();
    const row = await lab.db.queryOne<{ requirements: { product: string; priceCeiling?: unknown; notify: string } }>(
      "SELECT requirements FROM neo_demand_requests WHERE state='draft'");
    assert.ok(row);
    context.diagnostic(JSON.stringify(row.requirements));
    await tap(review, "Discard");
    return row.requirements;
  };
  const housing = async (value: string, area: string) => {
    const response = await ask(value);
    assert.equal(response.body, `I can’t check rentals around ${area} here yet. I haven’t saved this home search.`);
    assert.doesNotMatch(response.body ?? "", /stock|₦/);
    assert.equal(response.interactive, undefined);
    assert.equal(await lab.db.queryOne("SELECT 1 FROM neo_demand_requests WHERE state='draft'"), undefined);
  };
  await housing("Save a request for an apartment in Tanke", "Tanke");
  await housing("Save request: apartment, Tanke only, under ₦500k", "Tanke");
  await housing("Find me an apartment in Tanke.", "Tanke");
  await text("iPhone");
  await housing("2-bed in Gwarinpa", "Gwarinpa");
  await post("/api/reset", {});
  await housing("Find me an apartment in Tanke.", "Tanke");
  assert.match((await ask("iPhone under 1.2m")).body ?? "", /iPhone under ₦1,200,000/i);
  await housing("2-bed in Gwarinpa", "Gwarinpa");
  const consoleSearch = await ask("Find me a PlayStation 5");
  assert.doesNotMatch(consoleSearch.body ?? "", /₦|under/);
  assert.deepEqual(await draft(consoleSearch), { product: "PlayStation 5", notify: "none" });
  assert.match((await ask("iPhone under 1.2m")).body ?? "", /iPhone under ₦1,200,000/i);
  const unlimited = await ask("Find me a PlayStation 5 at any price");
  assert.doesNotMatch(unlimited.body ?? "", /widened|under|₦|any price/i);
  assert.deepEqual(await draft(unlimited), { product: "PlayStation 5", notify: "none", priceCeiling: null });
  const capped = await ask("Find me a PlayStation 5, at most ₦400,000");
  assert.match(capped.body ?? "", /at most ₦400,000/);
  assert.equal(capped.body?.match(/₦/g)?.length, 1);
  assert.deepEqual((await draft(capped)).priceCeiling, { amountMinor: 40000000, currency: "NGN", boundary: "at_most" });
  const phone = await ask("Find me an iPhone 13, 128GB, below ₦370k around Tanke.");
  assert.equal(phone.body?.match(/₦/g)?.length, 1);
  const storage = await ask("only 256GB");
  assert.match(storage.body ?? "", /iPhone 13.*256GB.*under ₦370,000/i);
  assert.doesNotMatch(storage.body ?? "", /128GB/);
  const refined = await ask("make it under 300k");
  assert.match(refined.body ?? "", /iPhone 13.*under ₦300,000/i);
  assert.deepEqual((await draft(refined)).priceCeiling, { amountMinor: 30000000, currency: "NGN", boundary: "below" });
  for (const table of ["neo_notification_intents", "neo_notification_permissions", "buyer_saved_intents"]) {
    assert.equal(await lab.db.queryOne(`SELECT 1 FROM ${table}`), undefined);
  }
});
