import { expect, test } from "@playwright/test";

test("buyer can complete checkout and the seller can accept the paid order", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("lab-buyer-input").fill("I need black loafers size 42");
  await page.getByTestId("lab-send-buyer").click();
  const buyer = page.getByTestId("lab-buyer-messages");
  await expect(buyer.getByRole("button", { name: "1. Black Leather Loafers" })).toBeVisible();
  await buyer.getByRole("button", { name: "1. Black Leather Loafers" }).click();
  await expect(buyer.getByRole("button", { name: "View options" })).toBeVisible();
  await buyer.getByRole("button", { name: "View options" }).click();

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
  await seller.getByRole("button", { name: /^1\. NEO-/ }).click();
  await expect(seller).toContainText(/review order|accept order/i);
  await seller.getByRole("button", { name: "Accept order" }).click();
  await seller.getByRole("button", { name: "Confirm acceptance" }).click();
  await expect(seller).toContainText(/is accepted|mark preparing/i);
  await expect(buyer).toContainText(/accepted|preparing/i);
  await expect(page.getByTestId("lab-debug")).toContainText('"flow"');
});

test("Homes publishes a mover's listing, finds it for an eligible seeker, and requires mutual consent before introduction", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("lab-scenario").selectOption("homes");
  await page.getByTestId("lab-select-scenario").click();
  await expect(page.getByTestId("lab-brand")).toContainText("Neo Homes Lab");
  await expect(page.getByTestId("lab-brand-mark")).toHaveAttribute("src", "/assets/brand/homes/neo-homes-mark.png");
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
    ["3.2m annual", /Are there associated fees/i],
    ["no fees", /When is it available/i],
    ["2026-09-15", /What area can Neo show/i],
    ["Gwarinpa", /Send a private interior/i],
  ] as const) await moverSend(answer, expectedReply);
  await page.getByTestId("lab-attach-media-homes-mover").click();
  await expect(mover).toContainText(/Now send a private exterior/i, { timeout: 8_000 });
  await page.getByTestId("lab-attach-media-homes-mover").click();
  await expect(mover.getByRole("button", { name: "Confirm publish" })).toBeVisible({ timeout: 8_000 });
  await mover.getByRole("button", { name: "Confirm publish" }).click();
  await expect(mover).toContainText(/listing is published/i);

  for (const [answer, expectedReply] of [
    ["I need a place", /What type of home do you need/i],
    ["2 bed", /Which area do you want/i],
    ["Gwarinpa", /What is your maximum rent/i],
    ["3.5m annual", /Should disclosed fees fit inside/i],
    ["include fees", /When can you move/i],
    ["2026-09-01 to 2026-09-30", /Any useful limit/i],
    ["skip", /Do you prefer standard or instant/i],
    ["standard", /May Neo Homes notify you/i],
    ["Yes, notify me", /Confirm this action/i],
  ] as const) await seekerSend(answer, expectedReply);
  await expect(seeker.getByRole("button", { name: "Confirm" })).toBeVisible();
  await seeker.getByRole("button", { name: "Confirm" }).click();
  await expect(seeker).toContainText(/Neo Homes found a relevant listing/i, { timeout: 8_000 });

  await seeker.getByRole("button", { name: "I'm interested" }).click();
  await seeker.getByRole("button", { name: "Confirm interest" }).click();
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
  await page.getByTestId("lab-select-scenario").click();
  await expect(page.getByTestId("lab-brand")).toContainText("Neo Commerce Lab");
  await expect(page.getByTestId("lab-brand-mark")).toHaveAttribute("src", "/assets/brand/commerce/neo-commerce-mark.png");
  await page.getByTestId("lab-conversation").selectOption("buyer");
  await expect(page.getByTestId("lab-seller-messages")).toBeHidden();
  await page.getByTestId("lab-failure").selectOption("queue_retry");
  await page.getByTestId("lab-arm-failure").click();
  await page.getByTestId("lab-buyer-input").fill("Hello Neo");
  await page.getByTestId("lab-send-buyer").click();
  await page.getByTestId("lab-inspector-filter").selectOption("error");
  await expect(page.getByTestId("lab-debug")).toContainText("queue_retry");
  await expect(page.getByTestId("lab-debug")).toContainText("retry");
  await page.getByTestId("lab-reset").click();
  await expect(page.getByTestId("lab-debug")).not.toContainText("queue_retry");
});
