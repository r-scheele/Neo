import { expect, test } from "@playwright/test";
import { deriveHomesMobileAuthCode, HOMES_MOBILE_DEFAULT_ROUTE_ID, HOMES_MOBILE_DEFAULT_TENANT_ID } from "../src/homes/homes-mobile-auth";

test("buyer can complete checkout and the seller can accept the paid order", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("lab-buyer-input").fill("I need black loafers size 42");
  await page.getByTestId("lab-send-buyer").click();
  const buyer = page.getByTestId("lab-buyer-messages");
  await buyer.getByRole("button", { name: "View options" }).last().click();
  await page.getByRole("dialog", { name: "WhatsApp choices" }).getByRole("button", { name: "1. Black Leather Loafers" }).click();
  await buyer.locator(".message.outbound").filter({ hasText: "You selected" }).last().getByRole("button", { name: "View options" }).click();

  const flow = page.getByTestId("lab-flow-screen");
  await expect(flow).toContainText("Products from this shop");
  await flow.locator('input[type="radio"]').first().check();
  await flow.locator('input[name="quantity"]').fill("1");
  await flow.getByRole("button", { name: "Add to cart" }).click();
  await expect(flow).toContainText("Your cart is ready to review");
  await flow.locator('input[value="checkout"]').check();
  await flow.getByRole("button", { name: "Continue" }).click();
  await expect(flow).toContainText("Where should this order be delivered?");
  await flow.locator('input[name="recipient_name"]').fill("Neo Lab Buyer");
  await flow.locator('input[name="line1"]').fill("10 Adeola Odeku Street");
  await flow.locator('input[name="city"]').fill("Victoria Island");
  await flow.locator('input[name="state"]').fill("Lagos");
  await flow.getByRole("button", { name: "Continue" }).click();
  await expect(flow).toContainText("Step 2 of 4");
  await flow.getByRole("button", { name: "Continue" }).click();
  await expect(flow).toContainText("How would you like to pay?");
  await flow.getByRole("button", { name: "Continue" }).click();
  await expect(flow).toContainText("Review your checkout");
  await flow.getByRole("button", { name: "Review in WhatsApp" }).click();
  await expect(buyer.getByRole("button", { name: "Pay Now" })).toBeVisible();
  await buyer.getByRole("button", { name: "Pay Now" }).click();
  await expect(buyer).toContainText(/awaiting payment/i);
  await page.getByTestId("lab-payment-confirm").click();
  const seller = page.getByTestId("lab-seller-messages");
  await expect(seller).toContainText(/payment confirmed|prepare the order/i);
  await page.getByTestId("lab-seller-input").fill("What orders do I have today?");
  await page.getByTestId("lab-send-seller").click();
  await seller.getByRole("button", { name: "Choose order" }).last().click();
  await page.getByRole("dialog", { name: "WhatsApp choices" }).getByRole("button", { name: /^1\. Black Leather Loafers/ }).click();
  await expect(seller).toContainText(/review order|accept order/i);
  await seller.getByRole("button", { name: "Accept order" }).click();
  await seller.getByRole("button", { name: "Confirm acceptance" }).click();
  await expect(seller).toContainText(/is accepted|mark preparing/i);
  await expect(buyer).toContainText(/accepted|preparing/i);
  await expect(page.getByTestId("lab-debug")).toContainText('"flow"');
});

test("seller can test out-of-order product facts, photo review, and exact publication boundaries", async ({ page }) => {
  await page.goto("/");
  const seller = page.getByTestId("lab-seller-messages");
  const runStep = async (step: string) => {
    await page.getByTestId("lab-product-step").selectOption(step);
    await page.getByTestId("lab-run-product-step").click();
  };

  await runStep("start");
  await expect(seller).toContainText(/what should buyers call it/i);
  await runStep("stock");
  await runStep("description");
  await runStep("category");
  await runStep("price");
  await expect(seller).toContainText(/still need the product name|what should buyers call it/i);
  await runStep("photo");
  await expect(seller.getByRole("button", { name: "Use this photo" })).toBeVisible();
  await seller.getByRole("button", { name: "Use this photo" }).click();
  await runStep("name");

  const publish = seller.getByRole("button", { name: "Publish", exact: true }).last();
  await expect(publish).toBeVisible();
  await publish.click();
  const confirmPublish = seller.getByRole("button", { name: "Confirm publish", exact: true }).last();
  await expect(confirmPublish).toBeVisible();
  await confirmPublish.click();
  await expect(seller).toContainText(/is now published/i);

  await page.getByTestId("lab-inspector-filter").selectOption("state");
  const inspector = page.getByTestId("lab-debug");
  await expect(inspector).toContainText('"productDrafts"');
  await expect(inspector).toContainText('"readyForReview": true');
  await expect(inspector).not.toContainText("Elim Table Water");
});

test("an impatient seller can publish an exact product and the buyer can complete its full checkout", async ({ page }) => {
  await page.goto("/");
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/api/reset") && response.request().method() === "POST"),
    page.getByTestId("lab-reset").click(),
  ]);

  const seller = page.getByTestId("lab-seller-messages");
  const sellerProductImages = seller.locator(".message.outbound img");
  const sellerInput = page.getByTestId("lab-seller-input");
  const expectImageCountToIncrease = async (locator: ReturnType<typeof seller.locator>, before: number) => {
    await expect.poll(async () => await locator.count()).toBeGreaterThan(before);
    await expect.poll(async () => await locator.last().evaluate((image) => image instanceof HTMLImageElement ? image.naturalWidth : 0)).toBeGreaterThan(0);
  };
  const sendSeller = async (text: string) => {
    await sellerInput.fill(text);
    await Promise.all([
      page.waitForResponse((response) => response.url().endsWith("/api/messages") && response.request().method() === "POST"),
      page.getByTestId("lab-send-seller").click(),
    ]);
  };
  await sendSeller("abeg i wan sell product now now");
  await expect(seller).toContainText(/what should buyers call it/i);
  await sendSeller("Title: Plugged Clear Protective Phone Case. Category: phone accessories. Description: clear protective phone case. Price: ₦7,500. Stock: 12.");
  const publish = seller.getByRole("button", { name: "Publish", exact: true }).last();
  await expect(publish).toBeVisible();
  await page.getByTestId("lab-product-step").selectOption("photo");
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/api/media") && response.request().method() === "POST"),
    page.getByTestId("lab-run-product-step").click(),
  ]);
  const usePhoto = seller.getByRole("button", { name: "Use this photo", exact: true }).last();
  await expect(usePhoto).toBeVisible();
  await usePhoto.click();
  await expect(publish).toBeVisible();

  await sendSeller("publish am now now why all this");
  await expect(seller).toContainText(/Nothing has been published/i);
  await expect(publish).toBeVisible();
  await publish.click();
  const confirmPublish = seller.getByRole("button", { name: "Confirm publish", exact: true }).last();
  await expect(confirmPublish).toBeVisible();
  await sendSeller("confirm publish na");
  await expect(confirmPublish).toBeVisible();
  await confirmPublish.click();
  await expect(seller).toContainText(/Plugged Clear Protective Phone Case is now published/i);
  await expectImageCountToIncrease(sellerProductImages, 0);

  const buyer = page.getByTestId("lab-buyer-messages");
  const buyerProductImages = buyer.locator(".message.outbound img");
  await page.getByTestId("lab-buyer-input").fill("where this Plugged Clear Protective Phone Case abeg i need am now");
  await page.getByTestId("lab-send-buyer").click();
  await expect(buyer).toContainText(/You’re looking for Plugged Clear Protective Phone Case/i);
  await buyer.getByRole("button", { name: "View options" }).last().click();
  const exactProduct = page.getByRole("dialog", { name: "WhatsApp choices" }).getByRole("button", { name: /^1\. Plugged Clear Prot/ });
  await expect(exactProduct).toBeVisible();
  const buyerImagesBeforeSelection = await buyerProductImages.count();
  await exactProduct.click();
  await expectImageCountToIncrease(buyerProductImages, buyerImagesBeforeSelection);
  await buyer.locator(".message.outbound").filter({ hasText: "You selected" }).last().getByRole("button", { name: "View options" }).click();

  const flow = page.getByTestId("lab-flow-screen");
  await expect(flow).toContainText("Products from this shop");
  await flow.locator('input[type="radio"]').first().check();
  await flow.locator('input[name="quantity"]').fill("1");
  await flow.getByRole("button", { name: "Add to cart" }).click();
  await expect(flow).toContainText("Your cart is ready to review");
  await flow.locator('input[value="checkout"]').check();
  await flow.getByRole("button", { name: "Continue" }).click();
  await expect(flow).toContainText("Where should this order be delivered?");
  await flow.locator('input[name="recipient_name"]').fill("Tunde");
  await flow.locator('input[name="line1"]').fill("12 Admiralty Way");
  await flow.locator('input[name="city"]').fill("Lekki");
  await flow.locator('input[name="state"]').fill("Lagos");
  await flow.locator('input[name="landmark"]').fill("Near the gate");
  await flow.locator('[name="delivery_instructions"]').fill("Call me, no waste time abeg");
  await flow.getByRole("button", { name: "Continue" }).click();
  await expect(flow).toContainText("Step 2 of 4");
  await flow.getByRole("button", { name: "Continue" }).click();
  await expect(flow).toContainText("How would you like to pay?");
  await flow.getByRole("button", { name: "Continue" }).click();
  await expect(flow).toContainText("Review your checkout");
  const buyerImagesBeforeCheckoutReview = await buyerProductImages.count();
  await flow.getByRole("button", { name: "Review in WhatsApp" }).click();
  await expectImageCountToIncrease(buyerProductImages, buyerImagesBeforeCheckoutReview);
  await expect(buyer).toContainText("Total: NGN 10,000.00");
  await expect(buyer).not.toContainText(/Total: NGN 10,000\.00 NGN/);

  await page.getByTestId("lab-buyer-input").fill("pay now now abeg");
  await page.getByTestId("lab-send-buyer").click();
  await expect(buyer).toContainText(/Use the action-specific button below/i);
  await buyer.getByRole("button", { name: "Pay Now", exact: true }).last().click();
  await expect(buyer).toContainText(/awaiting payment/i);
  const buyerImagesBeforePayment = await buyerProductImages.count();
  const sellerImagesBeforePayment = await sellerProductImages.count();
  await page.getByTestId("lab-payment-confirm").click();
  await expectImageCountToIncrease(buyerProductImages, buyerImagesBeforePayment);
  await expectImageCountToIncrease(sellerProductImages, sellerImagesBeforePayment);
  const viewOrders = seller.getByRole("button", { name: "View orders", exact: true }).last();
  await expect(viewOrders).toBeVisible();
  await viewOrders.click();
  await expect(seller).not.toContainText(/NEO-\d{8}-[A-Z0-9]+/);
  const sellerImagesBeforeOrderDetail = await sellerProductImages.count();
  await seller.getByRole("button", { name: "Choose order" }).last().click();
  await page.getByRole("dialog", { name: "WhatsApp choices" }).getByRole("button", { name: /^1\. Plugged Clear Prot/ }).click();
  await expectImageCountToIncrease(sellerProductImages, sellerImagesBeforeOrderDetail);
  await seller.getByRole("button", { name: "Accept order" }).click();
  const sellerImagesBeforeAcceptance = await sellerProductImages.count();
  const buyerImagesBeforeAcceptance = await buyerProductImages.count();
  await seller.getByRole("button", { name: "Confirm acceptance" }).click();
  await expectImageCountToIncrease(sellerProductImages, sellerImagesBeforeAcceptance);
  await expectImageCountToIncrease(buyerProductImages, buyerImagesBeforeAcceptance);
  await expect(seller).toContainText(/is accepted|mark preparing/i);
  await expect(buyer).toContainText(/accepted|preparing/i);
  await expect(seller).toContainText("Plugged Clear Protective Phone Case");
  await expect(seller).not.toContainText(/NEO-\d{8}-[A-Z0-9]+/);

  let sellerImagesBeforeAction = await sellerProductImages.count();
  let buyerImagesBeforeAction = await buyerProductImages.count();
  await seller.getByRole("button", { name: "Mark preparing", exact: true }).last().click();
  await expectImageCountToIncrease(sellerProductImages, sellerImagesBeforeAction);
  await expectImageCountToIncrease(buyerProductImages, buyerImagesBeforeAction);
  await expect(seller).toContainText(/Plugged Clear Protective Phone Case is now being prepared/i);

  sellerImagesBeforeAction = await sellerProductImages.count();
  buyerImagesBeforeAction = await buyerProductImages.count();
  await seller.getByRole("button", { name: "Mark ready", exact: true }).last().click();
  await expectImageCountToIncrease(sellerProductImages, sellerImagesBeforeAction);
  await expectImageCountToIncrease(buyerProductImages, buyerImagesBeforeAction);
  await expect(seller).toContainText(/Plugged Clear Protective Phone Case is ready for dispatch/i);

  sellerImagesBeforeAction = await sellerProductImages.count();
  await seller.getByRole("button", { name: "Request dispatch", exact: true }).last().click();
  await expectImageCountToIncrease(sellerProductImages, sellerImagesBeforeAction);
  await expect(seller).toContainText(/Dispatch quote request for Plugged Clear Protective Phone Case is queued/i);
  await expect(seller).toContainText(/courier quote is not available yet/i);
  await expect(seller).toContainText("Plugged Clear Protective Phone Case");
  await expect(seller.getByRole("button", { name: "Confirm dispatch", exact: true })).toHaveCount(0);
  await expect(seller).not.toContainText(/NEO-\d{8}-[A-Z0-9]+/);
});

test("Homes reviews costs through the app API, publishes through chat, and requires mutual consent before introduction", async ({ page, request }) => {
  await page.goto("/");
  await page.getByTestId("lab-scenario").selectOption("homes");
  await page.getByTestId("lab-select-scenario").click();
  await expect(page.getByTestId("lab-brand")).toContainText("Neo Homes Lab");
  await expect(page.getByTestId("lab-brand-mark")).toHaveAttribute("src", "/assets/brand/neo/neo-mark.png");
  const mover = page.getByTestId("lab-homes-mover-messages");
  const seeker = page.getByTestId("lab-homes-seeker-messages");
  const moverSend = async (text: string, expectedReply?: RegExp) => {
    await page.getByTestId("lab-homes-mover-input").fill(text);
    await page.getByTestId("lab-send-homes-mover").click();
    if (expectedReply) await expect(mover).toContainText(expectedReply, { timeout: 8_000 });
  };
  const seekerSend = async (text: string, expectedReply?: RegExp) => {
    await page.getByTestId("lab-homes-seeker-input").fill(text);
    await page.getByTestId("lab-send-homes-seeker").click();
    if (expectedReply) await expect(seeker).toContainText(expectedReply, { timeout: 8_000 });
  };

  await moverSend("I’m moving out", /Share the property's WhatsApp location/i);
  await page.getByTestId("lab-share-location-homes-mover").click();
  await expect(mover).toContainText(/What type of home is it/i, { timeout: 8_000 });
  for (const [answer, expectedReply] of [
    ["2 bed", /What is the rent and period/i],
    ["3.2m annual", /How many years of rent/i],
    ["1 year", /Add each charge with its amount/i],
    ["no fees", /When is it available/i],
    ["2026-09-15", /What area can Neo show/i],
    ["Gwarinpa", /Send a private interior/i],
  ] as const) await moverSend(answer, expectedReply);
  await page.getByTestId("lab-attach-media-homes-mover").click();
  await expect(mover).toContainText(/Now send a private exterior/i, { timeout: 8_000 });
  await page.getByTestId("lab-attach-media-homes-mover").click();
  await expect(mover).toContainText(/review its itemised Total package/i, { timeout: 8_000 });
  await expect(mover.getByRole("button", { name: "Confirm publish" })).toHaveCount(0);

  // Cost review is an explicit app handoff, not a WhatsApp-only publication flow.
  const appUrl = `http://127.0.0.1:${process.env.PLAYWRIGHT_LAB_APP_PORT ?? 4200}`;
  const challengeResponse = await request.post(`${appUrl}/api/homes/auth/challenge`, { data: { phone: "+2348090000111", mode: "whatsapp_code" } });
  expect(challengeResponse.status()).toBe(200);
  const challenge = await challengeResponse.json();
  // The loopback lab queues delivery and does not expose template codes in its snapshot.
  const code = deriveHomesMobileAuthCode("neo-whatsapp-lab-session-secret", HOMES_MOBILE_DEFAULT_TENANT_ID, HOMES_MOBILE_DEFAULT_ROUTE_ID, "+2348090000111", challenge.challengeId);
  const verifiedResponse = await request.post(`${appUrl}/api/homes/auth/verify`, {
    headers: { "x-roam-platform": "native" },
    data: { challengeId: challenge.challengeId, code },
  });
  expect(verifiedResponse.status()).toBe(200);
  const verified = await verifiedResponse.json();
  expect(verified.session.canonicalPhone).toBe("+2348090000111");
  const headers = { authorization: `Bearer ${verified.token}`, "x-roam-platform": "native" };
  const listingsResponse = await request.get(`${appUrl}/api/homes/listings`, { headers });
  expect(listingsResponse.status()).toBe(200);
  const { listings } = await listingsResponse.json();
  expect(listings).toHaveLength(1);
  const costUrl = `${appUrl}/api/homes/rental-costs/listings/${listings[0].id}`;
  const costsResponse = await request.get(costUrl, { headers });
  expect(costsResponse.status()).toBe(200);
  const { input, listingVersion } = await costsResponse.json();
  expect(input.charges).toEqual([]);
  const reviewResponse = await request.post(`${costUrl}/review`, { headers, data: {
    expectedVersion: listingVersion, requestKey: `lab-cost-review:${listings[0].id}`,
    costs: { ...input, enteredTotalPackage: "3.2m", otherChargesConfirmed: true },
  } });
  expect(reviewResponse.status()).toBe(200);
  const { review } = await reviewResponse.json();
  expect(review.breakdown).toMatchObject({ complete: true, totalPackageMinorUnits: 320000000, calculatedTotalPackageMinorUnits: 320000000, errors: [], unknowns: [] });
  const confirmedResponse = await request.post(`${costUrl}/confirm`, { headers, data: { reviewId: review.id, digest: review.digest, confirmed: true } });
  expect(confirmedResponse.status()).toBe(200);
  expect((await confirmedResponse.json()).review.confirmedListingVersion).toBe(listingVersion + 1);
  await moverSend("resume");
  await expect(mover.getByRole("button", { name: "Confirm publish" })).toBeVisible({ timeout: 8_000 });
  await mover.getByRole("button", { name: "Confirm publish" }).click();
  await expect(mover).toContainText(/listing is published/i);
  await moverSend("share listing photos with matched renters");
  await mover.getByRole("button", { name: "Confirm permission" }).click();
  await expect(mover).toContainText(/Permission recorded for approved photos only/i);

  for (const [answer, expectedReply] of [
    ["I need a place", /What type of apartment do you need/i],
    ["2 bed", /Which area do you want/i],
    ["Gwarinpa", /What is your budget/i],
    ["₦3.5m rent a year", /When do you need it/i],
  ] as const) await seekerSend(answer, expectedReply);
  await seeker.getByRole("button", { name: "Just looking", exact: true }).click();
  await expect(seeker).toContainText(/These available apartments fit the details you supplied/i, { timeout: 8_000 });
  await expect(seeker).toContainText(/Rent: ₦3,200,000 a year/i);
  await expect(seeker).toContainText(/save this request.*matching WhatsApp alerts/i);
  await expect(seeker.getByRole("button", { name: "I'm interested", exact: true })).toHaveCount(0);
  await seeker.getByRole("button", { name: "Enable match alerts", exact: true }).click();
  await expect(seeker).toContainText(/Confirm this action/i, { timeout: 8_000 });
  await expect(seeker.getByRole("button", { name: "Activate search", exact: true })).toBeVisible();
  await seeker.getByRole("button", { name: "Activate search", exact: true }).click();
  await expect(seeker).toContainText(/One apartment matches your search/i, { timeout: 8_000 });

  await seeker.getByRole("button", { name: "I'm interested" }).click();
  await seeker.getByRole("button", { name: "Confirm interest" }).click();
  const coverPhoto = seeker.getByRole("img", { name: "Image sent by Neo" }).last();
  await expect(coverPhoto).toBeVisible({ timeout: 8_000 });
  await expect.poll(() => coverPhoto.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(mover.getByRole("button", { name: "Review consent" })).toBeVisible({ timeout: 8_000 });
  await mover.getByRole("button", { name: "Review consent" }).click();
  await mover.getByRole("button", { name: "Confirm sharing" }).click();
  await expect(mover).toContainText(/Both people consented/i, { timeout: 8_000 });
  await expect(seeker).toContainText(/Both people consented/i, { timeout: 8_000 });
  await expect(page.getByTestId("lab-debug")).toContainText('"introductions"');
});

test("Lab controls select an isolated scenario, filter sanitized evidence, inject a retry, and reset", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("lab-scenario").selectOption("commerce");
  await page.waitForTimeout(900);
  await expect(page.getByTestId("lab-scenario")).toHaveValue("commerce");
  await page.getByTestId("lab-select-scenario").click();
  await expect(page.getByTestId("lab-brand")).toContainText("Neo Commerce Lab");
  await expect(page.getByTestId("lab-brand-mark")).toHaveAttribute("src", "/assets/brand/neo/neo-mark.png");
  await page.getByTestId("lab-conversation").selectOption("buyer");
  await expect(page.getByTestId("lab-seller-messages")).toBeHidden();
  await page.getByTestId("lab-failure").selectOption("queue_retry");
  await page.getByTestId("lab-arm-failure").click();
  await page.getByTestId("lab-buyer-input").fill("Hello Neo");
  await page.getByTestId("lab-send-buyer").click();
  await page.getByTestId("lab-inspector-filter").selectOption("error");
  await expect(page.getByTestId("lab-debug")).toContainText("queue_retry");
  await expect(page.getByTestId("lab-debug")).toContainText("retry");
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/api/reset") && response.request().method() === "POST"),
    page.getByTestId("lab-reset").click(),
  ]);
  await expect(page.getByTestId("lab-debug")).not.toContainText("queue_retry");
});

test("test worlds expose only their associated participant controls", async ({ page }) => {
  const enabledParticipants = () => page.getByTestId("lab-conversation").locator("option:not(:disabled)").allTextContents();
  const selectScenario = async (scenario: "commerce" | "homes") => {
    await page.getByTestId("lab-scenario").selectOption(scenario);
    await Promise.all([
      page.waitForResponse((response) => response.url().endsWith("/api/scenario") && response.request().method() === "POST"),
      page.getByTestId("lab-select-scenario").click(),
    ]);
  };
  const resetLab = async () => {
    await Promise.all([
      page.waitForResponse((response) => response.url().endsWith("/api/reset") && response.request().method() === "POST"),
      page.getByTestId("lab-reset").click(),
    ]);
  };

  await page.goto("/");
  await resetLab();
  await expect(page.getByTestId("lab-scenario")).toHaveValue("commerce");
  expect(await enabledParticipants()).toEqual(["All Commerce", "Buyer", "Seller"]);
  await expect(page.getByTestId("lab-buyer-messages")).toBeVisible();
  await expect(page.getByTestId("lab-product-step")).toBeVisible();
  await expect(page.getByTestId("lab-share-location-homes-mover")).toBeHidden();
  await expect(page.getByTestId("lab-payment-confirm")).toBeVisible();

  await selectScenario("commerce");
  await expect(page.getByTestId("lab-brand")).toContainText("Neo Commerce Lab");
  expect(await enabledParticipants()).toEqual(["All Commerce", "Buyer", "Seller"]);
  await expect(page.getByTestId("lab-buyer-messages")).toBeVisible();
  await expect(page.getByTestId("lab-product-step")).toBeVisible();
  await expect(page.getByTestId("lab-share-location-homes-mover")).toBeHidden();
  await expect(page.getByTestId("lab-payment-confirm")).toBeVisible();

  await page.getByTestId("lab-conversation").selectOption("seller");
  await selectScenario("homes");
  await expect(page.getByTestId("lab-brand")).toContainText("Neo Homes Lab");
  await expect(page.getByTestId("lab-conversation")).toHaveValue("all");
  expect(await enabledParticipants()).toEqual(["All Homes", "Homes mover", "Homes seeker", "Homes seeker B"]);
  await expect(page.getByTestId("lab-buyer-messages")).toBeHidden();
  await expect(page.getByTestId("lab-product-step")).toBeHidden();
  await expect(page.getByTestId("lab-share-location-homes-mover")).toBeVisible();
  await expect(page.getByTestId("lab-payment-confirm")).toBeHidden();

  await resetLab();
  await expect(page.getByTestId("lab-scenario")).toHaveValue("commerce");
  expect(await enabledParticipants()).toEqual(["All Commerce", "Buyer", "Seller"]);
  await expect(page.getByTestId("lab-buyer-messages")).toBeVisible();
  await expect(page.getByTestId("lab-share-location-homes-mover")).toBeHidden();
  await expect(page.getByTestId("lab-payment-confirm")).toBeVisible();
});
