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
    const each = before.quantity > 1 ? " each" : "";
    if (changes.includes("price")) add("price", [`Old price: ${naira(before.unitPrice)}${each}`, `New price: ${naira(current.variant.price)}${each}`], before.unitPrice);
    if (reviewed && changes.includes("option")) add("option", oldAndNew("option", options(reviewed, { variantName: current.variant.name, variantAttributes: current.variant.attributes })));
    if (changes.includes("name")) add("name", oldAndNew("name", fromDifference(before.productTitle, current.product.title, 80)));
    if (reviewed && changes.includes("description")) add("description", oldAndNew("description", fromDifference(reviewed.description, current.product.description, 100, true)));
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
  if (shop) {
    const [oldName, newName] = fromDifference(buyerFacingStoreName(shop.before.reviewed!.storeName), buyerFacingStoreName(shop.current.storeName), 60);
    const verified = (yes: boolean) => yes ? " (verified)" : " (not verified)";
    facts.push({ kind: "shop", lines: oldAndNew("shop", [oldName + verified(shop.before.reviewed!.sellerVerified), newName + verified(shop.current.merchantVerificationStatus === "verified")]) });
  }
  const old = input.before.deliveryQuote;
  const delivery: string[] = [];
  if (old.fee !== input.quote.fee) delivery.push(`Old delivery fee: ${naira(old.fee)}`, `New delivery fee: ${naira(input.quote.fee)}`);
  if (old.service !== input.quote.service) delivery.push(...oldAndNew("delivery service", fromDifference(old.service, input.quote.service, 60)));
  if (old.promisedDeliveryWindow !== input.quote.promisedDeliveryWindow) delivery.push(...oldAndNew("delivery timing", fromDifference(old.promisedDeliveryWindow, input.quote.promisedDeliveryWindow, 60)));
  if (old.pickupAddressId !== input.quote.pickupAddressId) delivery.push("Old pickup: previously reviewed seller pickup", "New pickup: seller pickup updated");
  if (old.provider !== input.quote.provider) delivery.push("The courier changed.");
  if (delivery.length) facts.push({ kind: "delivery", lines: delivery });
  if (input.before.total !== input.total) facts.push({ kind: "total", lines: [`Old total: ${naira(input.before.total)}`, `New total: ${naira(input.total)}`], was: input.before.total });
  return facts;
}

/**
 * The review a buyer pays from: what changed, then the order. Always fits one WhatsApp button message.
 * Names are shortened first, then the address and the delivery service. What then still does not fit is counted, with the items it is about.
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
  const compose = (shown: PendingOrderChange[], width: number, listed = items.length, whole = { address: false, service: false }) => {
    const unlisted = changes.filter((change) => change.kind === "price" && change.item! > listed);
    const omitted = omittedLine([...unlisted, ...rest.filter((change) => !shown.includes(change))], items.length);
    return intro + [
      ...(changes.length ? ["Your checkout changed. Check it before you pay.", ...changeLines(shown, (item) => `Item ${item}:`, items.length > 1), ...(omitted ? [omitted] : []), ""] : []),
      shortSummary(payload, items, changes, width, listed, whole),
    ].join("\n");
  };
  let best: { body: string; shown: PendingOrderChange[] } | undefined;
  for (const width of [60, 40, 28, 20, 16]) {
    const shown: PendingOrderChange[] = [];
    if (compose(shown, width).length > LIMIT) continue;
    // Stops at the first that does not fit, so a picture is never shown in place of a name.
    while (shown.length < rest.length && compose(rest.slice(0, shown.length + 1), width).length <= LIMIT) shown.push(rest[shown.length]!);
    if (!best || shown.length > best.shown.length) best = { body: compose(shown, width), shown };
  }
  if (best) for (const whole of [{ address: true, service: true }, { address: true, service: false }, { address: false, service: true }]) for (const width of [60, 40, 28, 20, 16]) {
    const body = compose(best.shown, width, items.length, whole);
    if (body.length <= LIMIT) return body;
  }
  for (let listed = items.length - 1; !best && listed >= 0; listed--) {
    const body = compose([], 16, listed);
    if (body.length <= LIMIT) best = { body, shown: [] };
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

function shortSummary(payload: PendingPlaceOrderPayload, items: PendingPlaceOrderItem[], changes: PendingOrderChange[], width: number, listed: number, whole: { address: boolean; service: boolean }): string {
  const was = (kind: "price" | "total", item: number | undefined, quantity: number) => {
    const before = changes.find((change) => change.kind === kind && change.item === item)?.was;
    return before === undefined ? "" : ` (was ${naira(before * quantity).replace("NGN ", "")})`;
  };
  const unlisted = items.slice(listed);
  const { recipientName, line1, city, state } = payload.stagedAddress;
  const { service, promisedDeliveryWindow } = payload.deliveryQuote;
  return [
    "🛒 Order summary",
    ...items.slice(0, listed).map((item, index) => `${items.length > 1 ? `${index + 1}. ` : ""}${item.quantity} × ${short(item.productTitle, width)}: ${naira(item.unitPrice * item.quantity)}${was("price", index + 1, item.quantity)}`),
    ...(unlisted.length ? [`and ${unlisted.length} more ${unlisted.length === 1 ? "item" : "items"}: ${naira(unlisted.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0))}`] : []),
    `Delivery: ${whole.service ? oneLine(`${service} · ${promisedDeliveryWindow}`) : short(promisedDeliveryWindow, 30)}, ${naira(payload.deliveryFee)}`,
    `To: ${whole.address ? oneLine(`${recipientName}, ${line1}, ${city}, ${state}`) : `${short(recipientName, 20)}, ${short(`${line1}, ${city}`, 40)}`}`,
    `Total by bank transfer: ${naira(payload.total)}${was("total", undefined, 1)}`,
    `Quote expires ${expiry(payload.expiresAt)}. Nothing is ordered until you tap Pay Now.`,
  ].join("\n");
}

function changeLines(changes: PendingOrderChange[], heading: (item: number) => string, cart: boolean): string[] {
  const lines: string[] = [];
  for (const item of [...new Set(changes.map((change) => change.item))].sort((left, right) => (left ?? Infinity) - (right ?? Infinity))) {
    if (cart) lines.push(item === undefined ? "Whole order:" : heading(item));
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

/** The two lines of a change. Texts that read the same are never shown as old and new. */
function oldAndNew(what: string, [before, now]: [string, string]): string[] {
  const seen = (text: string) => text.normalize("NFC").replace(/\p{Default_Ignorable_Code_Point}/gu, "");
  return seen(before) === seen(now) ? [`The ${what} changed in a part that is not shown here.`] : [`Old ${what}: ${before}`, `New ${what}: ${now}`];
}

/** Both texts in at most `limit` characters. When the first difference comes late, they start at the word before it. */
function fromDifference(before: string | undefined, now: string | undefined, limit: number, saysMore = false): [string, string] {
  const [left, right] = [oneLine(before ?? ""), oneLine(now ?? "")];
  let start = 0;
  if (Math.max(left.length, right.length) > limit) {
    while (left[start] !== undefined && left[start] === right[start]) start += 1;
    const word = left.lastIndexOf(" ", start - 1) + 1;
    start = start <= limit / 2 ? 0 : start - word <= limit / 2 ? word : start - Math.floor(limit / 4);
    if (/[\uDC00-\uDFFF]/.test(left[start] ?? "")) start -= 1;
  }
  // A small change early in a description must not hide a bigger one after the part that fits.
  let same = 0;
  while (same < Math.min(left.length, right.length) - start && left.at(-1 - same) === right.at(-1 - same)) same += 1;
  const from = (text: string) => {
    const shown = start ? `…${short(text.slice(start), limit - 1)}` : short(text, limit) || "none";
    return saysMore && text.length - same > start + limit - 2 && shown.endsWith("…") ? `${shown} (more changed)` : shown;
  };
  return [from(left), from(right)];
}

type Option = { variantName: string; variantAttributes: Record<string, unknown> };

/** Only what differs: a buyer must not have to look for the size between the parts that stayed the same. */
function options(before: Option, now: Option): [string, string] {
  const text = (value: unknown): string => Array.isArray(value) ? value.join(", ") : value && typeof value === "object" ? JSON.stringify(value) : String(value);
  const [old, current] = [before, now].map(({ variantName, variantAttributes }) => new Map([["", variantName], ...Object.entries(variantAttributes ?? {}).map(([key, value]): [string, string] => [key, text(value)])]));
  const parts = [...new Set([...old!.keys(), ...current!.keys()])].filter((key) => old!.get(key) !== current!.get(key)).map((key) => {
    const values = fromDifference(old!.get(key), current!.get(key), 30);
    // "not given" and not "none": the option can still be there under its name.
    return [old!, current!].map((side, index) => `${key ? `${short(key, 20)}: ` : ""}${side.has(key) ? values[index] : "not given"}`);
  });
  const more = parts.length > 3 ? ` · and ${parts.length - 2} more` : "";
  const line = (index: number) => parts.slice(0, more ? 2 : 3).map((part) => part[index]).join(" · ") + more;
  return [line(0), line(1)];
}

/** One line, never cut inside an emoji. */
function short(value: string, limit: number): string {
  const line = oneLine(value);
  return line.length <= limit ? line : `${line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function naira(amountMinor: number): string {
  return `NGN ${(amountMinor / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function expiry(expiresAt: string): string {
  return new Intl.DateTimeFormat("en-NG", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Africa/Lagos" }).format(new Date(expiresAt));
}
