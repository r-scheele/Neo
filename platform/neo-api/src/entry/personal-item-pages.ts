import { adminPage, refillForm } from "./admin-shell";
import { changeReviewGrant, listReviewers, REVIEW_GRANT_HOURS, ReviewGrantError } from "../commerce/personal-review-grants";
import { randomUUID } from "node:crypto";

import { cardControls, cardSource } from "./item-card";
import { approvedItemLink, publicItemLink, type PublicItemSite } from "../commerce/public-item";
import { adminSessionContext, sessionCsrfToken } from "../commerce/admin-auth";
import {
  addDescriptionChunk, addImage, APPROVED_PAGE, canReviewPhoto, changeDetails, lapsedChatDraft, changeFaults, clearDescription, createSubmission, decideReview,
  discardPrice, isApprovedPublication, listSubmissions, namedReviewerSignIn, proposedFacts, proposePrice, PublicationError, readSubmission, removeImage,
  requestReview, reviewQueue, type Operator, type PersonalImageProcessor, type StagingReviewer, type Submission,
} from "../commerce/owner-publication";
import { decide, OWNER_ACTIONS, pendingDecision, prepareDecision, type Decision, type OwnerAction } from "../commerce/owner-decision";
import { readPersonalItem, type PersonalItemFacts } from "../commerce/personal-items";
import { withCommerceOwner, type CommerceOwner, type OwnerRoute } from "../commerce/owner-session";
import type { AppDatabase } from "../shared/db";
import { canonicalOwnerFromCommerceSession, type CanonicalParticipantContext } from "../shared/identity";
import { findPrivateUpload, type UploadStorage } from "../shared/uploads";
import { maskNeoWebCsrf } from "./neo-web-csrf";
import { neoProgrammeFormProof, readNeoProgrammeForm } from "./neo-programme-session";
import { ProviderCertificationRequiredError } from "../shared/provider-certification";

// Owner item pages under /sell and staff review under /admin/personal-items. Both exist only in
// the local or test composition that serves /sell. Nothing here sends anything: publishing makes an
// approved item available to matching. Copying also requires a matching local public site.

export type PersonalImages = { processor: PersonalImageProcessor; storage: UploadStorage };
/** Runs `use` with the photo body, unless this owner or the server has too many uploads in hand. */
export type WithOwnerPhoto = <T>(ownerId: string, use: (data: Buffer) => Promise<T>) => Promise<{ value: T } | { retryAfterSeconds: number }>;
export type PageRequest = {
  body: string; withPhoto?: WithOwnerPhoto; contentType?: string; cookie?: string; origin?: string; fetchSite?: string; formProof?: string;
};
export type PageResponse = { status: number; contentType: string; body: string | Buffer; headers: Record<string, string> };
type Shell = (title: string, body: string) => string;

const HEADERS = { "Cache-Control": "private, no-store", "Referrer-Policy": "same-origin", "X-Robots-Tag": "noindex, nofollow" };
const STYLE = `<style>.personal { max-width: 640px; margin: 0 auto; padding: 24px 16px; display: grid; gap: 16px; }
.personal form { display: grid; gap: 10px; } .personal input:not([type=checkbox]):not([type=radio]), .personal select, .personal textarea { width: 100%; padding: 10px; }
.personal dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 0; } .personal dd { margin: 0; overflow-wrap: anywhere; }
.personal .submit { margin-top: 0; } .personal .error { margin: 0; } .personal ul { margin: 0; padding-left: 18px; }
.personal section > * + * { margin-top: 12px; } .personal li form { display: inline; } .personal img { max-width: 100%; height: auto; border-radius: 8px; }</style>`;

const escape = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const hidden = (name: string, value: unknown) => `<input type="hidden" name="${name}" value="${escape(value)}">`;
const naira = (kobo: number) => "₦" + (kobo / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 });

const MESSAGES: Record<string, string> = {
  stale: "This item changed. Check it and try again.",
  changed_key: "That form was already used with other details. Start again.",
  too_long: "The description is too long. It can hold 2000 characters.",
  invalid: "Check the details. Use short words only, with no phone numbers or addresses.",
  image: "Add a JPEG, PNG or WebP photo up to 5 MB, or choose to continue without photos.",
  unavailable: "That item is not available.",
  photo_limit: "This item has had too many photo uploads to add another.",
  denied: "You cannot decide this review.",
  approval: "Staff need to approve this first. Send it for review.",
  busy: "Someone else is working on this. Open the queue and try again.",
};
// Storage that may not be written to is not the seller's mistake, and the reason stays in the server's configuration.
const PHOTOS_OFF = "Photos cannot be added right now. Your item is saved. Try again later, or continue without photos.";
const PHOTOS_BUSY = "Too many photo uploads. Please retry shortly.";
// The item service reports these as plain errors.
function errorCode(error: unknown): string | undefined {
  if (error instanceof PublicationError) return error.code;
  const message = error instanceof Error ? error.message : "";
  return message === "Stale draft." ? "stale" : message === "Invalid or private personal item details." ? "invalid" : undefined;
}

const page = (shell: Shell, status: number, title: string, content: string): PageResponse => ({
  status, contentType: "text/html; charset=utf-8", headers: HEADERS,
  body: shell(title, `${STYLE}<main class="personal">${content}</main>`),
});
const redirect = (location: string): PageResponse =>
  ({ status: 303, contentType: "text/plain; charset=utf-8", body: "", headers: { ...HEADERS, Location: location } });

const RETURN_SECONDS = 10 * 60;
const returnCookie = (reference: string, seconds: number) =>
  `neo_owner_return=${reference}; HttpOnly; Secure; SameSite=Lax; Path=/sell; Max-Age=${seconds}`;
/** The item the person asked for before signing in. */
export const returnReference = (header: string | undefined) =>
  /(?:^|;)\s*neo_owner_return=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:;|$)/.exec(header ?? "")?.[1];
const crossSite = (origin: string, request: PageRequest) =>
  request.fetchSite ? request.fetchSite !== "same-origin" : Boolean(request.origin) && request.origin !== origin;

function readForm(request: PageRequest, proof: Buffer, allowed: string[]) {
  const read = readNeoProgrammeForm(request, proof);
  if ("error" in read) return undefined;
  const keys = [...read.form.keys()];
  return keys.some(key => !["csrf", ...allowed].includes(key) || read.form.getAll(key).length !== 1) ? undefined : read.form;
}

const FIELDS = ["creationKey", "name", "condition", "area", "price", "quantity", "offers", "fulfilment", "days",
  "model", "variant", "size", "storageGB", "battery"];

function kobo(value: string | null | undefined): number {
  const price = /^([0-9]{1,9})(?:[.]([0-9]{1,2}))?$/.exec(value?.trim().replace(/,/g, "") ?? "");
  if (!price) throw new PublicationError("invalid");
  return Number(price[1]) * 100 + Number((price[2] ?? "").padEnd(2, "0"));
}

// A saved draft may stay unfinished: an empty answer is then no answer. A new item needs them all.
function basics(form: URLSearchParams, partial = false): Partial<PersonalItemFacts> {
  const text = (name: string) => form.get(name)?.trim() || undefined;
  const whole = (name: string) => {
    const value = text(name);
    if (value === undefined) return undefined;
    if (!/^[0-9]{1,9}$/.test(value)) throw new PublicationError("invalid");
    return Number(value);
  };
  const offers = form.get("offers") ?? "";
  if (!["yes", "no", ...(partial ? [""] : [])].includes(offers)) throw new PublicationError("invalid");
  const facts = {
    name: text("name"), condition: text("condition") as PersonalItemFacts["condition"], area: text("area"),
    priceKobo: partial && !text("price") ? undefined : kobo(text("price")), quantity: whole("quantity"),
    acceptsOffers: offers ? offers === "yes" : undefined, fulfilment: text("fulfilment") as PersonalItemFacts["fulfilment"],
    durationDays: whole("days"), model: text("model"), variant: text("variant"), size: text("size"),
    storageGB: whole("storageGB"), batteryHealthPercent: whole("battery"),
  };
  return Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined));
}

const field = (label: string, name: string, extra = "required maxlength=\"80\"") => `<label>${label} <input name="${name}" ${extra}></label>`;
const choice = (label: string, name: string, options: [string, string][]) =>
  `<label>${label} <select name="${name}" required>${options.map(([value, text]) => `<option value="${value}">${text}</option>`).join("")}</select></label>`;

/**
 * The structured fields, filled with what is already saved. A new item starts on the first choice and
 * needs each answer. A saved draft that never had one starts empty, and only its name is required.
 */
function detailFields(facts: Partial<PersonalItemFacts>, fresh = false) {
  const filled = (value: unknown) => value === undefined ? "" : ` value="${escape(value)}"`;
  const select = (label: string, name: string, options: [string, string][], chosen?: string) =>
    choice(label, name, fresh ? options : [["", "Choose"], ...options])
      .replace(`value="${chosen}"`, `value="${chosen}" selected`);
  const fields = [
    field("Item name", "name", `required maxlength="80"${filled(facts.name)}`),
    select("Condition", "condition", [["used", "Used"], ["new", "New"], ["refurbished", "Refurbished"]], facts.condition),
    field("Area (no address)", "area", `required maxlength="80"${filled(facts.area)}`),
    field("Price in naira", "price", `required inputmode="decimal" maxlength="12"${filled(facts.priceKobo && facts.priceKobo / 100)}`),
    field("Quantity", "quantity", `required inputmode="numeric" maxlength="6"${filled(facts.quantity)}`),
    select("Accept offers", "offers", [["no", "No"], ["yes", "Yes"]],
      facts.acceptsOffers === undefined ? undefined : facts.acceptsOffers ? "yes" : "no"),
    select("Handover", "fulfilment", [["pickup", "Pickup"], ["delivery", "Delivery"], ["either", "Either"]], facts.fulfilment),
    field("Days to list", "days", `required inputmode="numeric" maxlength="3"${filled(facts.durationDays)}`),
    field("Model (optional)", "model", `maxlength="80"${filled(facts.model)}`),
    field("Colour or variant (optional)", "variant", `maxlength="80"${filled(facts.variant)}`),
    field("Size (optional)", "size", `maxlength="10"${filled(facts.size)}`),
    field("Storage in GB (optional)", "storageGB", `inputmode="numeric" maxlength="5"${filled(facts.storageGB)}`),
    field("Battery health % (optional)", "battery", `inputmode="numeric" maxlength="3"${filled(facts.batteryHealthPercent)}`),
  ].join("\n    ");
  if (fresh) return fields;
  const [name, ...rest] = fields.split("\n    ");
  return [name, ...rest.map(html => html.replace(" required", ""))].join("\n    ");
}

/** The list and new item form on the signed-in /sell page. */
export async function ownerHome(db: AppDatabase, input: {
  route: OwnerRoute; token: string; secret: string; ending: string; signOut: string; shell: Shell;
}): Promise<PageResponse | undefined> {
  const items = await withCommerceOwner(db, input, async (tx, owner) => listSubmissions(tx, owner.userId));
  if (!items) return undefined;
  const key = randomUUID();
  const csrf = maskNeoWebCsrf(neoProgrammeFormProof(input.secret, ["personal-item", "create", input.token, key]));
  return page(input.shell, 200, "Sell an item", `
    <p class="eyebrow">Sell an item</p><h1>Your items</h1>
    <p class="muted">Signed in with the number ending ${escape(input.ending)}.</p>
    ${items.value.length ? `<ul>${items.value.map(item =>
      `<li><a href="/sell/items/${item.reference}">${escape(item.name ?? "Unnamed item")}</a> (${escape(item.state)})</li>`).join("")}</ul>`
      : `<p>You have no items yet.</p>`}
    <form class="checkout-form" method="post" action="/sell/items"><h2>Add an item</h2>
    ${hidden("csrf", csrf)}${hidden("creationKey", key)}
    ${detailFields({ quantity: 1, durationDays: 30 }, true)}
    <button class="primary submit" type="submit">Save item</button></form>
    ${input.signOut}`);
}

const summary = (facts: PersonalItemFacts) => `<dl>${[
  ["Name", facts.name], ["Condition", facts.condition], ["Area", facts.area],
  ["Price", facts.priceKobo === undefined ? undefined : naira(facts.priceKobo)], ["Quantity", facts.quantity],
  ["Offers", facts.acceptsOffers === undefined ? undefined : facts.acceptsOffers ? "Yes" : "No"],
  ["Handover", facts.fulfilment], ["Days listed", facts.durationDays], ["Model", facts.model], ["Variant", facts.variant],
  ["Size", facts.size], ["Storage (GB)", facts.storageGB], ["Battery (%)", facts.batteryHealthPercent],
  ["Faults", facts.faults ? facts.faults.join(", ") || "None listed" : "Not answered"],
].filter(([, value]) => value !== undefined).map(([label, value]) => `<dt>${label}</dt><dd>${escape(value)}</dd>`).join("")}</dl>`;

const NO_LINK = " Link sharing isn’t available here.";
const CLOSED: Partial<Record<Submission["state"], string>> = {
  sold: "Marked as sold. Buyers do not see it.", withdrawn: "Withdrawn. Buyers do not see it.",
  expired: "This listing has expired. Buyers do not see it.",
};

function status(item: Submission, visible: boolean, links?: boolean) {
  const review = item.review;
  const current = review?.current ? review : undefined;
  const reason = review?.reason ? `: ${review.reason}` : ".";
  const closed = CLOSED[item.state];
  if (closed) return closed;
  if (item.proposedPriceKobo) {
    const price = naira(item.proposedPriceKobo);
    const unchanged = "The published price has not changed.";
    if (current?.decision === "approved") return `Staff approved the new price ${price}. Review and confirm it to change the price. ${unchanged}`;
    if (current?.decision === "pending") return `The new price ${price} is waiting for staff review. ${unchanged}`;
    return `Staff did not approve the new price ${price}${reason} ${unchanged}`;
  }
  if (item.state === "published" && visible) return "Published. Neo can match it with buyers." + (links ? "" : NO_LINK);
  if (current?.decision === "pending") return "Waiting for staff review. Nothing is public.";
  if (current?.decision === "approved") {
    if (item.state === "published") return "Staff approved this again. Pause it, then resume it, to show it to buyers.";
    return item.state === "paused" ? "Paused. Buyers do not see it." : "Staff approved this. Nothing is public until you publish it.";
  }
  if (review?.decision === "rejected") return `Staff did not approve this${reason} Nothing is public.`;
  if (review?.decision === "revoked") return "The approval was withdrawn. Ask for a new review. Nothing new will be public until then.";
  if (item.state === "published") return "Buyers do not see this right now. Ask for a new staff review.";
  if (item.state === "paused") return "Paused. Buyers do not see it.";
  return "Private draft. Nothing is public.";
}

type View = {
  item: Submission; visible: boolean; token: string; secret: string; images?: PersonalImages; links?: boolean; shell: Shell;
  canShare?: boolean; status?: number; error?: string; notice?: string;
};

const button = (label: string, kind = "primary") => `<button class="${kind} submit" type="submit">${label}</button>`;
// Every action form is bound to this session, item and revision.
const itemProof = ({ item, token, secret }: View, action: string) =>
  neoProgrammeFormProof(secret, ["personal-item", action, token, item.reference, String(item.revision)]);
const itemForm = (view: View, action: string, inner: string, className = "checkout-form") =>
  `<form class="${className}" method="post" action="/sell/items/${view.item.reference}/${action}">
    ${hidden("csrf", maskNeoWebCsrf(itemProof(view, action)))}${hidden("revision", view.item.revision)}${inner}</form>`;

// Publish, price change and the actions on a listed item. Each leads to its own confirmation.
function manage(view: View) {
  const { item } = view;
  const prepare = (action: OwnerAction, label: string, inner = "", kind = "secondary", className = "") =>
    itemForm(view, "prepare", hidden("action", action) + inner + button(label, kind), className);
  const approved = item.review?.current && item.review.decision === "approved";
  if (item.state === "draft") {
    return approved ? prepare("publish", "Review and publish", view.links
      ? `<label><input type="checkbox" name="allowStatus" value="yes"> If it sells or expires, a shared link may say so for up to 7 days</label>`
      : "", "primary", "checkout-form") : "";
  }
  if (item.state !== "published" && item.state !== "paused") return "";
  return `<section class="summary"><h2>Manage</h2>
    ${item.proposedPriceKobo && approved ? prepare("price", "Review new price", "", "primary") : ""}
    ${item.proposedPriceKobo ? itemForm(view, "discard-price", button("Discard new price", "secondary"), "") : ""}
    ${item.state === "published" ? prepare("pause", "Pause") : prepare("resume", "Resume", "", "primary")}
    ${prepare("sold", "Mark as sold")}${prepare("withdraw", "Withdraw")}
    ${itemForm(view, "price", field("New price in naira", "price", "required inputmode=\"decimal\" maxlength=\"12\"")
      + button("Send new price for review", "secondary"), "")}
  </section>`;
}

function itemPage(input: View) {
  const { item } = input;
  const base = `/sell/items/${item.reference}`;
  const form = (action: string, inner: string, className?: string) => itemForm(input, action, inner, className);
  const draft = item.state === "draft";
  const waiting = item.review?.current && ["pending", "approved"].includes(item.review.decision);
  return page(input.shell, input.status ?? 200, "Your item", `
    <p><a href="/sell">All your items</a></p><h1>${escape(item.facts.name)}</h1>
    ${input.error ? `<p class="error" role="alert">${escape(input.error)}</p>` : ""}
    ${input.notice ? `<p role="alert">${escape(input.notice)}</p>` : ""}
    <p role="status">${escape(status(item, input.visible, input.links))}</p>
    ${manage(input)}
    ${input.canShare ? `<a href="${base}/share">Share</a>` : ""}
    <section class="summary"><h2>${item.state === "published" ? "What buyers see" : "What buyers would see"}</h2>
    ${summary(draft ? proposedFacts(item) : item.facts)}</section>
    ${draft ? `<section class="summary"><h2>Item details</h2>
    ${form("details", detailFields(item.facts) + button("Save details", "secondary"))}</section>` : ""}
    <section class="summary"><h2>Photos</h2>
    ${item.imageIds.map((_, index) => `<figure><img src="${base}/photo/${index}" alt="Item photo ${index + 1}">${draft && input.images
      ? form("remove-photo", hidden("index", index) + button("Remove photo"), "") : ""}</figure>`).join("")}
    ${!input.images ? `<p>Photos cannot be added yet.</p>` : draft ? `<label>Photo (JPEG, PNG or WebP, up to 5 MB)
      <input type="file" id="photo" accept="image/jpeg,image/png,image/webp"></label><p class="error" role="alert" id="photo-error" hidden></p>
      <script>document.getElementById("photo").addEventListener("change", async event => {
        const file = event.target.files[0]; if (!file) return;
        const response = await fetch(${JSON.stringify(base + "/media")}, { method: "POST", body: file,
          headers: { "content-type": file.type, "x-neo-form-proof": ${JSON.stringify(maskNeoWebCsrf(itemProof(input, "media")))} } }).catch(() => undefined);
        if (response && response.ok) return location.reload();
        const message = response && response.status === 400 ? await response.text()
          : { 429: ${JSON.stringify(PHOTOS_BUSY)}, 503: ${JSON.stringify(PHOTOS_OFF)} }[response?.status] || ${JSON.stringify(MESSAGES.image)};
        const notice = document.getElementById("photo-error"); notice.hidden = false; notice.textContent = message;
      });</script>` : ""}</section>
    ${draft ? `<section class="summary"><h2>Faults</h2><ul>${(item.facts.faults ?? []).map((fault, index) =>
      `<li>${escape(fault)} ${form("remove-fault", hidden("index", index) + `<button type="submit" aria-label="Remove ${escape(fault)}">Remove</button>`, "")}</li>`).join("")}</ul>
      ${form("faults", field("One fault (for example Scratched back)", "fault") + button("Add fault"), "")}
      ${item.facts.faults ? "" : `<p>Not answered yet. Add each fault, or say there are none.</p>${form("no-faults", button("No faults", "secondary"), "")}`}</section>
    <section class="summary"><h2>Private description</h2><p>Staff and buyers do not see this.</p>
      ${item.facts.description ? `<p>${escape(item.facts.description)}</p>${form("clear-description", button("Clear description"), "")}` : ""}
      ${form("description", hidden("index", item.chunks.length)
        + `<label>${item.chunks.length ? "Add more" : "Description"} (up to 400 characters at a time) <textarea name="text" maxlength="400" rows="4" required></textarea></label>`
        + button("Save description"), "")}</section>` : ""}
    ${["draft", "published", "paused"].includes(item.state) && !waiting ? form("review",
      (item.imageIds.length ? "" : `<label><input type="checkbox" name="textOnly" value="yes" required> Continue without photos</label>`)
      + button(item.review ? "Ask for review again" : "Send for staff review")) : ""}`);
}

const ACTIONS: Record<string, string[]> = {
  details: FIELDS.filter(name => name !== "creationKey"),
  faults: ["fault"], "no-faults": [], "remove-fault": ["index"], description: ["index", "text"], "clear-description": [],
  review: ["textOnly"], "remove-photo": ["index"], price: ["price"], "discard-price": [], prepare: ["action", "allowStatus"],
};

const QUESTIONS: Record<OwnerAction, { title: string; button: string; detail: string; done: string }> = {
  publish: { title: "Publish this item?", button: "Publish", done: "You published this item.",
    detail: "Neo can then match it with buyers looking for one. They see only what is shown here. Your number, private description and address stay private." },
  price: { title: "Change the price?", button: "Change price", done: "You changed the price.",
    detail: "Buyers will see the item with this price. Until you confirm, they see the old one." },
  pause: { title: "Pause this item?", button: "Pause", done: "You paused this item.",
    detail: "Buyers stop seeing it until you resume it." },
  resume: { title: "Resume this item?", button: "Resume", done: "You resumed this item.",
    detail: "Buyers can see it again as shown here." },
  withdraw: { title: "Withdraw this item?", button: "Withdraw", done: "You withdrew this item.",
    detail: "Buyers stop seeing it. You cannot bring it back." },
  sold: { title: "Mark this item as sold?", button: "Mark as sold", done: "You marked this item as sold.",
    detail: "Buyers stop seeing it. You cannot bring it back." },
};
const day = (date: Date) => date.toLocaleDateString("en-NG", { dateStyle: "long", timeZone: "Africa/Lagos" });
const decideProof = (secret: string, token: string, reference: string, review: string) =>
  neoProgrammeFormProof(secret, ["personal-item", "decide", token, reference, review]);

function confirmPage(input: {
  reference: string; pending: NonNullable<Awaited<ReturnType<typeof pendingDecision>>>; token: string; secret: string; links?: boolean; shell: Shell;
}) {
  const { reference, pending } = input;
  const question = QUESTIONS[pending.action];
  const facts = pending.facts as PersonalItemFacts;
  const base = `/sell/items/${reference}`;
  const expiry = pending.expiresAt ? `Listed until ${day(pending.expiresAt)}.`
    : `Listed for ${facts.durationDays} days, until ${day(new Date(Date.now() + facts.durationDays * 86_400_000))}.`;
  return page(input.shell, 200, question.title, `
    <p><a href="${base}">Edit or go back</a></p><h1>${question.title}</h1>
    <p>${question.detail}${pending.action === "publish" && !input.links ? NO_LINK : ""}</p><p>${expiry}</p>
    <section class="summary"><h2>What buyers see</h2>${summary(facts)}
    ${(facts.imageIds ?? []).map((_, index) => `<img src="${base}/photo/${index}" alt="Item photo ${index + 1}">`).join("")}</section>
    <form class="checkout-form" method="post" action="${base}/decide">
    ${hidden("csrf", maskNeoWebCsrf(decideProof(input.secret, input.token, reference, pending.token)))}${hidden("review", pending.token)}
    <button class="primary submit" type="submit" name="choice" value="confirm">${question.button}</button>
    <button class="secondary submit" type="submit" name="choice" value="cancel">Cancel</button></form>`);
}

/** Owner item routes below /sell. Every operation rechecks the session under the participant lock. */
export async function ownerItemResponse(db: AppDatabase, input: {
  method: "GET" | "POST"; path: string; route: OwnerRoute; token: string | undefined; secret: string; origin: string;
  images?: PersonalImages; links?: boolean; shareSite?: PublicItemSite; request: PageRequest; shell: Shell;
}): Promise<PageResponse | undefined> {
  const match = /^\/sell\/items(?:\/([0-9a-f-]{36})(?:\/([a-z-]+)(?:\/([0-9]))?)?)?$/.exec(input.path);
  if (!match) return undefined;
  const [, reference, action, photo] = match;
  const { request, shell, secret, images, method } = input;
  const refused = () => page(shell, 403, "Page expired", `<h1>This page expired</h1><p><a href="/sell">Start again</a></p>`);
  const signIn = () => {
    if (method !== "GET") return refused();
    const back = redirect("/sell");
    // Only the reference is kept, so signing in returns to this item. It is read again as that owner.
    if (reference) back.headers["Set-Cookie"] = returnCookie(reference, RETURN_SECONDS);
    return back;
  };
  if (!input.token) return signIn();
  const token = input.token;
  const run = <T>(work: (tx: AppDatabase, userId: string, context: CanonicalParticipantContext) => Promise<T>) =>
    withCommerceOwner(db, { route: input.route, token }, async (tx: AppDatabase, owner: CommerceOwner) => {
      const context = await canonicalOwnerFromCommerceSession(tx, { tenantId: input.route.tenantId, sessionId: owner.sessionId });
      return work(tx, owner.userId, context!);
    });
  const link = input.shareSite && publicItemLink(input.shareSite);
  // Being told there is no such item ends the wish to return to it after sign-in.
  const gone = (response: PageResponse) => {
    if (method === "GET" && returnReference(request.cookie)) response.headers = { ...response.headers, "Set-Cookie": returnCookie("", 0) };
    return response;
  };
  const show = async (code?: string, decision?: Decision) => {
    const shown = await run(async (tx, userId, context) => {
      const item = await readSubmission(tx, userId, reference!);
      const { version } = await readPersonalItem(tx, context, reference!);
      const visible = item.state === "published" && await isApprovedPublication(tx, reference!, version);
      return { item, visible, canShare: visible && !!link && !!await link(tx, reference!, version) };
    });
    if (!shown) return signIn();
    const response = itemPage({ ...shown.value, token, secret, images, links: input.links, shell,
      ...(code ? { status: 400, error: MESSAGES[code] } : {}),
      ...(decision ? { notice: decision.outcome === "confirmed" ? QUESTIONS[decision.action].done : "Cancelled. Nothing changed." } : {}) });
    if (method === "GET" && returnReference(request.cookie)) response.headers = { ...response.headers, "Set-Cookie": returnCookie("", 0) };
    return response;
  };

  try {
    // Checked before every read and post, including a form that was on screen when the draft lapsed.
    if (reference && (await run((tx, userId) => lapsedChatDraft(tx, userId, reference)))?.value) {
      throw new PublicationError("unavailable");
    }
    if (action === "share" && reference && photo === undefined) {
      if (!link || !input.shareSite) return undefined;
      if (method === "POST" && (request.origin !== input.origin || crossSite(input.origin, request))) return refused();
      const site = input.shareSite;
      const card = method === "POST" && new URLSearchParams(request.body).get("card");
      const readShare = () => run(async (tx, userId, context) => {
        const { revision } = await readSubmission(tx, userId, reference);
        const { version, facts } = await readPersonalItem(tx, context, reference);
        const current = await approvedItemLink(tx, site, reference, version);
        if (!current) return;
        const { url, alias } = current;
        const cardProof = neoProgrammeFormProof(secret, ["item-card", token, reference, String(revision), url]);
        if (card) {
          if (!images || (card !== "prepare" && card !== "check")) return;
          const fields = readForm(request, cardProof, card === "check" ? ["card", "alias", "version"] : ["card"]);
          if (!fields || (card === "check" && (fields.get("alias") !== alias || fields.get("version") !== String(version)))) return;
          const source = await cardSource(tx, facts.imageIds?.[0], current.item, current);
          if (source) return { source, target: { alias, version } };
          return;
        }
        const proof = neoProgrammeFormProof(secret, ["copy-link", token, reference, String(revision), url]);
        if (method === "POST") {
          if (!readForm(request, proof, [])) return;
          return { status: 200, contentType: "text/plain; charset=utf-8", body: url, headers: HEADERS };
        }
        return page(shell, 200, "Share this item", `<h1>Share this item</h1>
          <p>Anyone with the link can open the public listing. Neo can’t recall copies you share.</p>
          <form id="copy-link" method="post">${hidden("csrf", maskNeoWebCsrf(proof))}
            <button class="primary" type="submit" disabled>Copy link</button></form>
          <p role="status" id="copy-result"></p>
          ${images && facts.imageIds?.length ? cardControls(maskNeoWebCsrf(cardProof)) : ""}
          <a href="/sell">All your items</a>
          <script>
          const form = document.getElementById("copy-link"), button = form.querySelector("button");
          const result = document.getElementById("copy-result");
          button.disabled = false;
          form.onsubmit = async event => {
            event.preventDefault();
            button.disabled = true;
            result.textContent = "Checking the listing…";
            try {
              const response = await fetch(location.pathname, {method:"POST", body:new URLSearchParams(new FormData(form)),
                cache:"no-store", redirect:"error"});
              const url = await response.text();
              if (!response.ok || document.hidden || !url.startsWith(location.origin + "/i/")) throw Error();
              await navigator.clipboard.writeText(url);
              result.textContent = "Link copied.";
            } catch {
              result.textContent = "Couldn’t copy the link. Reopen your item and try again.";
            } finally { button.disabled = false; }
          };
          addEventListener("pagehide", () => form.remove());
          addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
          </script>`);
      });
      const unavailable = { status: 403, contentType: "text/plain; charset=utf-8", body: "Link unavailable.", headers: HEADERS };
      const checked = (await readShare())?.value;
      if (!checked) return unavailable;
      if (!("source" in checked) || !checked.source) return checked;
      const { source, target } = checked;
      const json = (data: object) => ({ status: 200, contentType: "application/json", headers: HEADERS, body: JSON.stringify(data) });
      if (card === "check") return json({ remaining: source.until - Date.now() });
      // Don't hold database locks while reading storage. Revalidate before releasing bytes.
      const data = await images!.storage.get(source.upload.storageKey).catch(() => undefined);
      if (!data || data.length !== source.upload.byteSize) return unavailable;
      const again = (await readShare())?.value;
      if (!again || !("source" in again) || !again.source || again.source.upload.storageKey !== source.upload.storageKey) return unavailable;
      return json({ target, text: again.source.text, remaining: again.source.until - Date.now(),
        type: source.upload.contentType, photo: data.toString("base64") });
    }
    if (method === "GET") {
      if (!reference) return redirect("/sell");
      if (!action) return await show();
      if (action === "confirm" && photo === undefined) {
        const found = await run((tx, userId, context) => pendingDecision(tx, context, userId, reference));
        if (!found) return signIn();
        return found.value ? confirmPage({ reference, pending: found.value, token, secret, links: input.links, shell }) : redirect(`/sell/items/${reference}`);
      }
      if (action !== "photo" || photo === undefined || !images) return undefined;
      const found = await run(async (tx, userId) => {
        const item = await readSubmission(tx, userId, reference);
        return findPrivateUpload(tx, item.imageIds[Number(photo)] ?? "");
      });
      return found?.value ? image(images.storage, found.value) : page(shell, 404, "Not found", "<h1>Not found</h1>");
    }
    if (crossSite(input.origin, request)) return refused();
    if (!reference) {
      const creationKey = new URLSearchParams(request.body).get("creationKey") ?? "";
      const form = readForm(request, neoProgrammeFormProof(secret, ["personal-item", "create", token, creationKey]), FIELDS);
      if (!form) return refused();
      const created = await run((tx, userId, context) => createSubmission(tx, context, userId, creationKey, basics(form)));
      return created ? redirect(`/sell/items/${created.value}`) : refused();
    }
    if (photo !== undefined) return undefined;
    if (action === "media") {
      if (!images) return undefined;
      const open = await run(async (tx, userId) => {
        const item = await readSubmission(tx, userId, reference);
        const read = readNeoProgrammeForm({ body: new URLSearchParams({ csrf: request.formProof ?? "" }).toString(),
          contentType: "application/x-www-form-urlencoded" },
        neoProgrammeFormProof(secret, ["personal-item", "media", token, reference, String(item.revision)]));
        return "error" in read ? undefined : { userId, revision: item.revision };
      });
      if (!open?.value || !request.withPhoto) return refused();
      const upload = await request.withPhoto(open.value.userId, data => addImage(db, images, { ...open.value!, reference,
        file: { data, contentType: request.contentType ?? "" } },
      async work => Boolean(await run(work))));
      if ("retryAfterSeconds" in upload) {
        return { status: 429, contentType: "text/plain; charset=utf-8", body: PHOTOS_BUSY,
          headers: { ...HEADERS, "Retry-After": String(upload.retryAfterSeconds) } };
      }
      return upload.value ? { status: 204, contentType: "text/plain; charset=utf-8", body: "", headers: HEADERS } : refused();
    }
    if (action === "decide") {
      const review = new URLSearchParams(request.body).get("review") ?? "";
      const form = readForm(request, decideProof(secret, token, reference, review), ["review", "choice"]);
      const choice = form ? form.get("choice") : null;
      if (choice !== "confirm" && choice !== "cancel") return refused();
      const decided = await run((tx, userId, context) => decide(tx, context, userId, reference, review, choice));
      return decided ? await show(undefined, decided.value) : refused();
    }
    if (!action || !Object.hasOwn(ACTIONS, action)) return undefined;
    const revision = Number(new URLSearchParams(request.body).get("revision"));
    const form = readForm(request, neoProgrammeFormProof(secret, ["personal-item", action, token, reference, String(revision)]),
      ["revision", ...ACTIONS[action]!]);
    if (!form) return refused();
    const index = Number(form.get("index") ?? -1);
    const done = await run(async (tx, userId, context) => {
      if (action === "details") await changeDetails(tx, context, userId, reference, revision,
        // An emptied box removes that detail. Staff review still needs the complete set.
        { condition: undefined, area: undefined, priceKobo: undefined, quantity: undefined, acceptsOffers: undefined,
          fulfilment: undefined, durationDays: undefined, model: undefined, variant: undefined, size: undefined,
          storageGB: undefined, batteryHealthPercent: undefined, ...basics(form, true) });
      else if (action === "faults") await changeFaults(tx, context, userId, reference, revision, { add: form.get("fault") ?? "" });
      else if (action === "no-faults") await changeFaults(tx, context, userId, reference, revision, { none: true });
      else if (action === "remove-fault") await changeFaults(tx, context, userId, reference, revision, { remove: index });
      else if (action === "description") await addDescriptionChunk(tx, context, userId, reference, revision, index,
        (form.get("text") ?? "").replace(/\r\n/g, "\n"));
      else if (action === "clear-description") await clearDescription(tx, context, userId, reference, revision);
      else if (action === "review") await requestReview(tx, userId, reference, revision, form.get("textOnly") === "yes");
      else if (action === "price") await proposePrice(tx, userId, reference, revision, kobo(form.get("price")));
      else if (action === "discard-price") await discardPrice(tx, userId, reference, revision);
      else if (action === "prepare") {
        const wanted = OWNER_ACTIONS.find(name => name === form.get("action"));
        if (!wanted || (form.has("allowStatus") && (!link || wanted !== "publish"))) throw new PublicationError("invalid");
        await prepareDecision(tx, context, userId, reference, revision, wanted, form.get("allowStatus") === "yes");
      }
      else if (images) await removeImage(tx, userId, reference, revision, index);
      return true;
    });
    return done ? redirect(`/sell/items/${reference}${action === "prepare" ? "/confirm" : ""}`) : refused();
  } catch (error) {
    // The upload's transaction has rolled back and its reserved rows are swept.
    if (action === "media" && error instanceof ProviderCertificationRequiredError) {
      return { status: 503, contentType: "text/plain; charset=utf-8", body: PHOTOS_OFF, headers: HEADERS };
    }
    const code = errorCode(error);
    if (!code) throw error;
    if (action === "media") return { status: 400, contentType: "text/plain; charset=utf-8", body: MESSAGES[code]!, headers: HEADERS };
    if (reference && code !== "unavailable") return await show(code);
    const refusal = page(shell, code === "unavailable" ? 404 : 400, "Sell an item",
      `<h1>Sell an item</h1><p class="error" role="alert">${MESSAGES[code]}</p><p><a href="/sell">Back to your items</a></p>`);
    return code === "unavailable" ? gone(refusal) : refusal;
  }
}

async function image(storage: UploadStorage, upload: { storageKey: string; contentType: string }): Promise<PageResponse> {
  const object = await storage.get(upload.storageKey);
  return { status: 200, contentType: upload.contentType, body: object, headers: { ...HEADERS, "X-Content-Type-Options": "nosniff" } };
}

const REVIEW_ACCESS_PATH = "/admin/personal-items/access";
const DECIDED = { approved: "Item approved.", rejected: "Item rejected.", revoked: "Approval withdrawn." } as const;

function staffDenied(view: (status: number, title: string, content: string) => PageResponse, signedIn: boolean, reason: string): PageResponse {
  const heading = signedIn ? "You don't have access to this page" : "Sign in required";
  return view(403, heading, `<h1>${heading}</h1><p class="error" role="alert">${reason}</p><p><a class="secondary button" href="${signedIn ? "/admin" : "/admin/claim?next=/admin/personal-items"}">${signedIn ? "Back to overview" : "Sign in"}</a></p>`);
}

/** A super admin gives or removes review access. The tenant is the configured route's, never the form's. */
async function reviewAccessResponse(db: AppDatabase, input: {
  method: "GET" | "POST"; secret: string; origin: string; tenantId: string; request: PageRequest; shell: Shell;
}): Promise<PageResponse> {
  const { shell, request, secret, tenantId } = input;
  const operator = { cookie: request.cookie, secret };
  const staff = await adminSessionContext(db, request.cookie, secret);
  const viewer = staff && { ...staff, personalItems: true, csrfToken: sessionCsrfToken(staff.session.id, secret) };
  const view = (status: number, title: string, content: string): PageResponse => ({
    status, contentType: "text/html; charset=utf-8", headers: HEADERS, body: adminPage({ title, viewer, active: "personal-access", body: content }),
  });
  const denied = () => staffDenied(view, Boolean(staff), "Only super admins can manage reviewer access.");
  if (!staff) return denied();
  const proof = (userId: string, action: string) => neoProgrammeFormProof(secret, ["personal-review-grant", staff.session.id, userId, action]);
  const list = async (status: number, error?: string) => {
    const reviewers = await listReviewers(db, operator, tenantId);
    if (!reviewers) return denied();
    return view(status, "Reviewer access", `<h1>Reviewer access</h1>
      ${error ? `<p class="error" role="alert">${error}</p>` : ""}
      <p>Access lets a super admin review personal items for ${REVIEW_GRANT_HOURS} hours. Nobody reviews their own item.</p>
      ${reviewers.map((reviewer) => {
        const action = reviewer.grantedUntil ? "revoke" : "grant";
        return `<section class="seller-panel"><h2>Number ending ${escape(reviewer.ending)}${reviewer.userId === staff.user.id ? " (you)" : ""}</h2>
          <p>${reviewer.grantedUntil ? `Access until ${escape(reviewer.grantedUntil.toISOString().slice(0, 16).replace("T", " "))} UTC` : "No access"}</p>
          <form method="post" action="${REVIEW_ACCESS_PATH}">${hidden("csrf", maskNeoWebCsrf(proof(reviewer.userId, action)))}
          ${hidden("userId", reviewer.userId)}${hidden("action", action)}
          <details><summary>${action === "grant" ? "Give access" : "Remove access"}</summary>
          <button class="${action === "grant" ? "primary" : "danger"} submit" type="submit">${action === "grant" ? `Give access for ${REVIEW_GRANT_HOURS} hours` : "Remove access"}</button></details></form></section>`;
      }).join("")}
      <p><a href="/admin/personal-items">Back to reviews</a></p>`);
  };
  if (input.method === "GET") return list(200);
  const sent = new URLSearchParams(request.body);
  const userId = sent.get("userId") ?? "", action = sent.get("action");
  if ((action !== "grant" && action !== "revoke") || crossSite(input.origin, request)
    || !readForm(request, proof(userId, action), ["userId", "action"])) return list(403, "This page expired.");
  try {
    await changeReviewGrant(db, operator, { tenantId, userId, action });
    return redirect(REVIEW_ACCESS_PATH);
  } catch (error) {
    if (!(error instanceof ReviewGrantError)) throw error;
    return error.code === "denied" ? denied() : list(409, "That account or its access changed. Check the list.");
  }
}

export async function staffReviewResponse(db: AppDatabase, input: {
  method: "GET" | "POST"; path: string; secret: string; origin: string; tenantId: string; images?: PersonalImages; request: PageRequest; shell: Shell;
  /** Set only for the named staging reviewer's pages at /sell/review. They never reach the access page. */
  reviewer?: StagingReviewer;
}): Promise<PageResponse | undefined> {
  const named = input.reviewer;
  const base = named ? "/sell/review" : "/admin/personal-items";
  if (!named && input.path === REVIEW_ACCESS_PATH) return reviewAccessResponse(db, input);
  const rest = input.path.startsWith(`${base}/`) ? input.path.slice(base.length) : "";
  const photo = /^\/media\/([0-9a-f-]{36})$/.exec(rest);
  const older = /^\/approved\/([1-9][0-9]{0,3})$/.exec(rest);
  const done = /^\/decided\/(approved|rejected|revoked)$/.exec(rest);
  if (input.path !== base && !((photo || older || done) && input.method === "GET")) return undefined;
  const decided = done && !named ? DECIDED[done[1] as keyof typeof DECIDED] : "";
  const approvedPage = Number(older?.[1] ?? 1);
  const { shell, request, secret } = input;
  const operator: Operator = named ? { reviewer: named } : { cookie: request.cookie, secret };
  // What a form proof is bound to: the admin session, or the reviewer's own sign-in.
  const issued = named && await namedReviewerSignIn(db, named);
  const staff = named ? undefined : await adminSessionContext(db, request.cookie, secret);
  const sessionKey = named ? issued && `${named.token}:${issued}` : staff?.session.id;
  const view = (status: number, title: string, content: string): PageResponse => named ? page(shell, status, title, content) : {
    status, contentType: "text/html; charset=utf-8", headers: HEADERS,
    body: adminPage({ title, viewer: staff && { ...staff, personalItems: true, csrfToken: sessionCsrfToken(staff.session.id, secret) }, active: "personal-items", body: content }),
  };
  const entries = sessionKey ? await reviewQueue(db, operator, approvedPage) : undefined;
  if (!sessionKey || !entries) return named
    ? page(shell, 403, "Sign in required", `<h1>Sign in required</h1><p>To review, <a href="/sell">sign out and sign in with WhatsApp again</a>.</p>`)
    : staffDenied(view, Boolean(staff), "Reviewing personal items needs current reviewer access. A super admin can give it.");
  if (photo) {
    const upload = input.images && await canReviewPhoto(db, operator, photo[1]!)
      && await findPrivateUpload(db, photo[1]!);
    return upload ? image(input.images!.storage, upload) : view(404, "Not found", "<h1>Not found</h1>");
  }
  const proof = (id: string) => neoProgrammeFormProof(secret, ["personal-review", sessionKey, id]);
  const queue = async (status: number, error?: string) => {
    const current = status === 200 ? entries : await reviewQueue(db, operator) ?? [];
    const more = current.filter(entry => entry.decision === "approved").length === APPROVED_PAGE;
    return view(status, "Personal item review", `<h1>Personal item reviews</h1>
      ${decided ? `<p class="success" role="status">${decided}</p>` : ""}
      ${error ? `<p class="error" role="alert">${error}</p>` : ""}
      ${named ? "" : `<p><a href="${REVIEW_ACCESS_PATH}">Reviewer access</a></p>`}
      ${current.length ? "" : "<p>Nothing to review.</p>"}
      ${current.map(entry => `<section class="summary seller-panel"><h2>${escape(entry.facts.name)} (${entry.decision})</h2>
        ${entry.publishedPriceKobo ? `<p>Price change. Published now at ${naira(entry.publishedPriceKobo)}.</p>` : ""}${summary(entry.facts)}
        ${(entry.facts.imageIds ?? []).map((id, index) => `<img src="${base}/media/${id}" alt="Proposed photo ${index + 1}">`).join("")}
        <form method="post" action="${base}">${hidden("csrf", maskNeoWebCsrf(proof(entry.id)))}${hidden("reviewId", entry.id)}
        <label>Reason (optional, shown to the owner) <textarea name="reason" rows="2" maxlength="200"></textarea></label>
        <div class="actions">${entry.decision === "pending" ? `<details><summary>Approve</summary><p class="muted">The item is recorded as approved with the facts shown above.</p><button class="primary submit" type="submit" name="decision" value="approved">Approve item</button></details>` : ""}
        <details><summary>${entry.decision === "pending" ? "Reject" : "Withdraw approval"}</summary>
          <p class="muted">${entry.decision === "pending" ? "The owner is told the item was not approved." : "This removes the approval, including any other waiting or current approval for the same item."}</p>
          <button class="danger submit" type="submit" name="decision" value="${entry.decision === "pending" ? "rejected" : "revoked"}">${entry.decision === "pending" ? "Reject item" : "Withdraw approval"}</button></details></div>
        </form></section>`).join("")}
      ${approvedPage > 1 ? `<p><a href="${base}">Back to waiting reviews</a></p>` : ""}
      ${more ? `<p><a href="${base}/approved/${approvedPage + 1}">Older approvals</a></p>` : ""}`);
  };
  if (input.method === "GET") return queue(200);
  const reviewId = new URLSearchParams(request.body).get("reviewId") ?? "";
  const form = !crossSite(input.origin, request) && readForm(request, proof(reviewId), ["reviewId", "decision", "reason"]);
  const decision = form ? form.get("decision") : null;
  if (!form || !(decision === "approved" || decision === "rejected" || decision === "revoked")) return queue(403, "This page expired.");
  try {
    await decideReview(db, operator, { reviewId, decision, reason: form.get("reason") ?? undefined });
    return redirect(named ? base : `${base}/decided/${decision}`);
  } catch (error) {
    const code = errorCode(error);
    if (!code) throw error;
    const failed = await queue(code === "denied" ? 403 : 409, MESSAGES[code]);
    return { ...failed, body: refillForm(String(failed.body), new URLSearchParams(request.body)) };
  }
}
