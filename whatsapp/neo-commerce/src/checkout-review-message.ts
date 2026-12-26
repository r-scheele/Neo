import { buyerFacingStoreName } from "../../../platform/neo-api/src/commerce/buyer-facing-store";
import type { CatalogueSearchResult } from "../../../platform/neo-api/src/commerce/catalog";
import { firstImage, type ReviewedItemChange } from "../../../platform/neo-api/src/commerce/checkout-review";
import { WHATSAPP_PRESENTATION_LIMITS } from "../../../platform/neo-api/src/shared/presentation/limits";
import type { PendingOrderChange, PendingPlaceOrderItem, PendingPlaceOrderPayload } from "../../../platform/neo-api/src/shared/pending-actions";

const LIMIT = WHATSAPP_PRESENTATION_LIMITS.body;
/** What a message keeps first when not everything fits. Price and total are in the summary itself. */
const ORDER_OF_IMPORTANCE: PendingOrderChange["kind"][] = ["total", "price", "delivery", "option", "name", "shop", "details", "description", "picture", "stock"];

/** Old and new values of everything that changed since the last review. Kept in the new review, so its Pay Now button is never sent without them. */
export function checkoutReviewChanges(input: {
  before: PendingPlaceOrderPayload;
  items: Array<{ before: PendingPlaceOrderItem; current: CatalogueSearchResult; changes: ReviewedItemChange[] }>;
  /** A shop edit that cannot be named, because the older review does not hold the shop's name. */
  shopEdited: boolean;
  quote: PendingPlaceOrderPayload["deliveryQuote"];
  total: number;
  pictureUrl: (stored: string | undefined) => string | undefined;
}): PendingOrderChange[] {
  const facts: PendingOrderChange[] = [];
  input.items.forEach(({ before, current, changes }, index) => {
    const add = (kind: PendingOrderChange["kind"], lines: string[], was?: number) => facts.push({ kind, item: index + 1, lines, ...(was === undefined ? {} : { was }) });
    const reviewed = before.reviewed;
    if (changes.includes("price")) add("price", [`Old price: ${naira(before.unitPrice)}`, `New price: ${naira(current.variant.price)}`], before.unitPrice);
    if (reviewed && changes.includes("option")) add("option", [`Old option: ${option(reviewed.variantName, reviewed.variantAttributes)}`, `New option: ${option(current.variant.name, current.variant.attributes)}`]);
    if (changes.includes("name")) add("name", [`Old name: ${short(before.productTitle, 80)}`, `New name: ${short(current.product.title, 80)}`]);
    if (changes.includes("description")) add("description", [`New description: ${short(current.product.description ?? "", 120) || "none"}`]);
    if (changes.includes("picture")) {
      const url = input.pictureUrl(firstImage(current));
      add("picture", [url && url.length <= 200 ? `New picture: ${url}` : firstImage(current) ? "New picture." : "The picture was removed."]);
    }
    if (changes.includes("stock")) add("stock", [`Old stock: ${before.availableForSale}`, `New stock: ${current.availableForSale}`]);
    if (changes.includes("other")) add("details", ["The product details were updated since your last review."]);
  });
  if (input.shopEdited) facts.push({ kind: "shop", lines: ["The shop details were updated since your last review."] });
  // One order has one shop: say it once.
  const shop = input.items.find((item) => item.before.reviewed && item.changes.includes("shop"));
  if (shop) facts.push({ kind: "shop", lines: [`Old shop: ${shopName(shop.before.reviewed!.storeName, shop.before.reviewed!.sellerVerified)}`, `New shop: ${shopName(shop.current.storeName, shop.current.merchantVerificationStatus === "verified")}`] });
  const old = input.before.deliveryQuote;
  const delivery: string[] = [];
  if (old.fee !== input.quote.fee) delivery.push(`Old delivery fee: ${naira(old.fee)}`, `New delivery fee: ${naira(input.quote.fee)}`);
  if (old.service !== input.quote.service) delivery.push(`Old delivery service: ${short(old.service, 60)}`, `New delivery service: ${short(input.quote.service, 60)}`);
  if (old.promisedDeliveryWindow !== input.quote.promisedDeliveryWindow) delivery.push(`Old delivery timing: ${short(old.promisedDeliveryWindow, 60)}`, `New delivery timing: ${short(input.quote.promisedDeliveryWindow, 60)}`);
  if (old.pickupAddressId !== input.quote.pickupAddressId) delivery.push("Old pickup: previously reviewed seller pickup", "New pickup: seller pickup updated");
  if (old.provider !== input.quote.provider) delivery.push("The courier changed.");
  if (delivery.length) facts.push({ kind: "delivery", lines: delivery });
  if (input.before.total !== input.total) facts.push({ kind: "total", lines: [`Old total: ${naira(input.before.total)}`, `New total: ${naira(input.total)}`], was: input.before.total });
  return facts;
}

/**
 * The review a buyer pays from: what changed, then the order. Always fits one WhatsApp button message.
 * Names are shortened first. What then still does not fit is counted, with the items it is about.
 */
export function checkoutReviewBody(payload: PendingPlaceOrderPayload, prefix?: string): string {
  const intro = prefix ? `${short(prefix, 300)}\n\n` : "";
  const changes = payload.changes ?? [];
  const items = pendingOrderItems(payload);
  const full = [
    ...(prefix ? [prefix, ""] : []),
    ...(changes.length ? ["Important checkout details changed. Please review the updated checkout before continuing to payment.", ...changeLines(changes, (item) => `${item}. ${short(items[item - 1]?.productTitle ?? "", 80)}`, items.length > 1), "The old continue action is disabled.", ""] : []),
    fullSummary(payload, items, changes.length > 0 && items.length > 1),
  ].join("\n");
  if (full.length <= LIMIT) return full;

  // Price and total move into the order lines: that is the shortest way to say old and new.
  const inOrderLines = new Set(["price", "total"]);
  const rest = changes.filter((change) => !inOrderLines.has(change.kind)).sort((left, right) => ORDER_OF_IMPORTANCE.indexOf(left.kind) - ORDER_OF_IMPORTANCE.indexOf(right.kind));
  const compose = (shown: PendingOrderChange[], width: number, listed = items.length) => {
    const unlisted = changes.filter((change) => change.kind === "price" && change.item! > listed);
    const omitted = omittedLine([...unlisted, ...rest.filter((change) => !shown.includes(change))], items.length);
    return intro + [
      ...(changes.length ? ["Your checkout changed. Check it before you pay.", ...changeLines(shown, (item) => `Item ${item}:`, items.length > 1), ...(omitted ? [omitted] : []), ""] : []),
      shortSummary(payload, items, changes, width, listed),
    ].join("\n");
  };
  let best: { body: string; shown: number } | undefined;
  for (const width of [60, 40, 28, 20, 16]) {
    const shown: PendingOrderChange[] = [];
    if (compose(shown, width).length > LIMIT) continue;
    // Stops at the first that does not fit, so a picture is never shown in place of a name.
    while (shown.length < rest.length && compose(rest.slice(0, shown.length + 1), width).length <= LIMIT) shown.push(rest[shown.length]!);
    if (!best || shown.length > best.shown) best = { body: compose(shown, width), shown: shown.length };
  }
  for (let listed = items.length - 1; !best && listed >= 0; listed--) {
    const body = compose([], 16, listed);
    if (body.length <= LIMIT) best = { body, shown: 0 };
  }
  if (!best) throw new Error("The checkout review does not fit a WhatsApp message.");
  return best.body;
}

export function pendingOrderItems(payload: PendingPlaceOrderPayload): PendingPlaceOrderItem[] {
  return payload.items?.length ? payload.items : [{
    productId: payload.productId,
    productVariantId: payload.productVariantId,
    productTitle: payload.productTitle,
    quantity: payload.quantity,
    unitPrice: payload.priceVersion.unitPrice,
    variantUpdatedAt: payload.priceVersion.variantUpdatedAt,
    availableForSale: payload.stockVersion.availableForSale,
  }];
}

function fullSummary(payload: PendingPlaceOrderPayload, items: PendingPlaceOrderItem[], numbered: boolean): string {
  const address = [payload.stagedAddress.line1, payload.stagedAddress.city, payload.stagedAddress.state].join(", ");
  return [
    "🛒 Order summary",
    "",
    ...items.map((item, index) => `${numbered ? `${index + 1}. ` : ""}${item.quantity} × ${item.productTitle}: ${naira(item.unitPrice * item.quantity)}`),
    ...(items.length > 1 ? [`Items subtotal: ${naira(payload.subtotal)}`] : []),
    "",
    "Delivery",
    `${payload.deliveryQuote.service} · ${payload.deliveryQuote.promisedDeliveryWindow}`,
    naira(payload.deliveryFee),
    "",
    `Deliver to: ${payload.stagedAddress.recipientName}, ${address}`,
    "",
    "Payment",
    "Bank transfer",
    "",
    `Total: ${naira(payload.total)}`,
    `Quote expires ${expiry(payload.expiresAt)}.`,
    "No order, stock reservation, or payment request exists until you tap Pay Now.",
  ].join("\n");
}

function shortSummary(payload: PendingPlaceOrderPayload, items: PendingPlaceOrderItem[], changes: PendingOrderChange[], width: number, listed: number): string {
  const was = (kind: "price" | "total", item: number | undefined, quantity: number) => {
    const before = changes.find((change) => change.kind === kind && change.item === item)?.was;
    return before === undefined ? "" : ` (was ${naira(before * quantity).replace("NGN ", "")})`;
  };
  const unlisted = items.slice(listed);
  return [
    "🛒 Order summary",
    ...items.slice(0, listed).map((item, index) => `${items.length > 1 ? `${index + 1}. ` : ""}${item.quantity} × ${short(item.productTitle, width)}: ${naira(item.unitPrice * item.quantity)}${was("price", index + 1, item.quantity)}`),
    ...(unlisted.length ? [`and ${unlisted.length} more ${unlisted.length === 1 ? "item" : "items"}: ${naira(unlisted.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0))}`] : []),
    `Delivery: ${short(payload.deliveryQuote.promisedDeliveryWindow, 30)}, ${naira(payload.deliveryFee)}`,
    `To: ${short(payload.stagedAddress.recipientName, 20)}, ${short(`${payload.stagedAddress.line1}, ${payload.stagedAddress.city}`, 40)}`,
    `Total by bank transfer: ${naira(payload.total)}${was("total", undefined, 1)}`,
    `Quote expires ${expiry(payload.expiresAt)}. Nothing is ordered until you tap Pay Now.`,
  ].join("\n");
}

function changeLines(changes: PendingOrderChange[], heading: (item: number) => string, cart: boolean): string[] {
  const lines: string[] = [];
  for (const item of [...new Set(changes.map((change) => change.item))].sort((left, right) => (left ?? Infinity) - (right ?? Infinity))) {
    if (cart && item !== undefined) lines.push(heading(item));
    for (const change of changes) if (change.item === item) lines.push(...change.lines);
  }
  return lines;
}

function omittedLine(changes: PendingOrderChange[], itemCount: number): string | undefined {
  if (!changes.length) return undefined;
  const parts = ORDER_OF_IMPORTANCE.flatMap((kind) => {
    const omitted = changes.filter((change) => change.kind === kind);
    if (!omitted.length) return [];
    const label = kind === "details" ? "other details" : kind;
    const items = omitted.flatMap((change) => change.item ?? []);
    if (!items.length || itemCount === 1) return [label];
    return [`${label} (${items.length === itemCount ? "all items" : itemRanges(items)})`];
  });
  return `${changes.length} more ${changes.length === 1 ? "change" : "changes"} not shown here: ${parts.join(", ")}.`;
}

/** "item 3", "items 1-4, 7", or only the count when the list gets long. */
function itemRanges(items: number[]): string {
  const ranges: Array<[number, number]> = [];
  for (const item of [...items].sort((left, right) => left - right)) {
    const last = ranges.at(-1);
    if (last && last[1] === item - 1) last[1] = item;
    else ranges.push([item, item]);
  }
  const text = ranges.map(([from, to]) => from === to ? `${from}` : `${from}-${to}`).join(", ");
  return text.length > 24 ? `${items.length} items` : `${items.length === 1 ? "item" : "items"} ${text}`;
}

function option(name: string, attributes: Record<string, unknown>): string {
  return short([name, ...Object.entries(attributes).map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : value && typeof value === "object" ? JSON.stringify(value) : value}`)].join(" · "), 80);
}

function shopName(name: string, verified: boolean): string {
  return `${short(buyerFacingStoreName(name), 60)}${verified ? " (verified)" : " (not verified)"}`;
}

/** One line, never cut inside an emoji. */
function short(value: string, limit: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length <= limit ? line : `${line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

function naira(amountMinor: number): string {
  return `NGN ${(amountMinor / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function expiry(expiresAt: string): string {
  return new Intl.DateTimeFormat("en-NG", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Africa/Lagos" }).format(new Date(expiresAt));
}
