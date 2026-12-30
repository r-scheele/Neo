import { randomUUID } from "node:crypto";

import { adminSessionContext } from "../commerce/admin-auth";
import {
  addDescriptionChunk, addImage, APPROVED_PAGE, canReviewPhoto, changeFaults, clearDescription, createSubmission, decideReview, listSubmissions,
  proposedFacts, PublicationError, readSubmission, removeImage, requestReview, reviewQueue,
  type PersonalImageProcessor, type Submission,
} from "../commerce/owner-publication";
import type { PersonalItemFacts } from "../commerce/personal-items";
import { withCommerceOwner, type CommerceOwner, type OwnerRoute } from "../commerce/owner-session";
import type { AppDatabase } from "../shared/db";
import { canonicalOwnerFromCommerceSession, type CanonicalParticipantContext } from "../shared/identity";
import { findPrivateUpload, type UploadStorage } from "../shared/uploads";
import { maskNeoWebCsrf } from "./neo-web-csrf";
import { neoProgrammeFormProof, readNeoProgrammeForm } from "./neo-programme-session";

// Owner item pages under /sell and staff review under /admin/personal-items. Both exist only in
// the local or test composition that serves /sell. Nothing here publishes or sends anything.

export type PersonalImages = { processor: PersonalImageProcessor; storage: UploadStorage };
export type PageRequest = {
  body: string; rawBody?: Buffer; contentType?: string; cookie?: string; origin?: string; fetchSite?: string; formProof?: string;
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
  busy: "Someone else is working on this. Open the queue and try again.",
};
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

function basics(form: URLSearchParams): Partial<PersonalItemFacts> {
  const text = (name: string) => form.get(name)?.trim() || undefined;
  const whole = (name: string) => {
    const value = text(name);
    if (value === undefined) return undefined;
    if (!/^[0-9]{1,9}$/.test(value)) throw new PublicationError("invalid");
    return Number(value);
  };
  const price = /^([0-9]{1,9})(?:[.]([0-9]{1,2}))?$/.exec(text("price")?.replace(/,/g, "") ?? "");
  if (!price || !["yes", "no"].includes(form.get("offers") ?? "")) throw new PublicationError("invalid");
  const facts = {
    name: text("name"), condition: text("condition") as PersonalItemFacts["condition"], area: text("area"),
    priceKobo: Number(price[1]) * 100 + Number((price[2] ?? "").padEnd(2, "0")), quantity: whole("quantity"),
    acceptsOffers: form.get("offers") === "yes", fulfilment: text("fulfilment") as PersonalItemFacts["fulfilment"],
    durationDays: whole("days"), model: text("model"), variant: text("variant"), size: text("size"),
    storageGB: whole("storageGB"), batteryHealthPercent: whole("battery"),
  };
  return Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined));
}

const field = (label: string, name: string, extra = "required maxlength=\"80\"") => `<label>${label} <input name="${name}" ${extra}></label>`;
const choice = (label: string, name: string, options: [string, string][]) =>
  `<label>${label} <select name="${name}" required>${options.map(([value, text]) => `<option value="${value}">${text}</option>`).join("")}</select></label>`;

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
    ${field("Item name", "name")}
    ${choice("Condition", "condition", [["used", "Used"], ["new", "New"], ["refurbished", "Refurbished"]])}
    ${field("Area (no address)", "area")}
    ${field("Price in naira", "price", "required inputmode=\"decimal\" maxlength=\"12\"")}
    ${field("Quantity", "quantity", "required inputmode=\"numeric\" maxlength=\"6\" value=\"1\"")}
    ${choice("Accept offers", "offers", [["no", "No"], ["yes", "Yes"]])}
    ${choice("Handover", "fulfilment", [["pickup", "Pickup"], ["delivery", "Delivery"], ["either", "Either"]])}
    ${field("Days to list", "days", "required inputmode=\"numeric\" maxlength=\"3\" value=\"30\"")}
    ${field("Model (optional)", "model", "maxlength=\"80\"")}
    ${field("Colour or variant (optional)", "variant", "maxlength=\"80\"")}
    ${field("Size (optional)", "size", "maxlength=\"10\"")}
    ${field("Storage in GB (optional)", "storageGB", "inputmode=\"numeric\" maxlength=\"5\"")}
    ${field("Battery health % (optional)", "battery", "inputmode=\"numeric\" maxlength=\"3\"")}
    <button class="primary submit" type="submit">Save item</button></form>
    ${input.signOut}`);
}

const summary = (facts: PersonalItemFacts) => `<dl>${[
  ["Name", facts.name], ["Condition", facts.condition], ["Area", facts.area],
  ["Price", naira(facts.priceKobo)], ["Quantity", facts.quantity], ["Offers", facts.acceptsOffers ? "Yes" : "No"],
  ["Handover", facts.fulfilment], ["Days listed", facts.durationDays], ["Model", facts.model], ["Variant", facts.variant],
  ["Size", facts.size], ["Storage (GB)", facts.storageGB], ["Battery (%)", facts.batteryHealthPercent],
  ["Faults", facts.faults?.join(", ") || "None listed"],
].filter(([, value]) => value !== undefined).map(([label, value]) => `<dt>${label}</dt><dd>${escape(value)}</dd>`).join("")}</dl>`;

function status(item: Submission) {
  const review = item.review;
  const current = review?.current ? review : undefined;
  if (current?.decision === "approved") return "Staff approved this. It is not published: confirming publication is not available yet.";
  if (current?.decision === "pending") return "Waiting for staff review. Nothing is public.";
  if (review?.decision === "rejected") return `Staff did not approve this${review.reason ? `: ${review.reason}` : "."} Nothing is public.`;
  if (review?.decision === "revoked") return "The approval was withdrawn. Ask for a new review. Nothing new will be public until then.";
  return "Private draft. Nothing is public.";
}

function itemPage(input: { item: Submission; token: string; secret: string; images?: PersonalImages; shell: Shell; status?: number; error?: string }) {
  const { item } = input;
  const base = `/sell/items/${item.reference}`;
  const proof = (action: string) => neoProgrammeFormProof(input.secret, ["personal-item", action, input.token, item.reference, String(item.revision)]);
  const form = (action: string, inner: string, className = "checkout-form") => `<form class="${className}" method="post" action="${base}/${action}">
    ${hidden("csrf", maskNeoWebCsrf(proof(action)))}${hidden("revision", item.revision)}${inner}</form>`;
  const button = (label: string) => `<button class="primary submit" type="submit">${label}</button>`;
  const draft = item.state === "draft";
  const waiting = item.review?.current && ["pending", "approved"].includes(item.review.decision);
  return page(input.shell, input.status ?? 200, "Your item", `
    <p><a href="/sell">All your items</a></p><h1>${escape(item.facts.name)}</h1>
    ${input.error ? `<p class="error" role="alert">${escape(input.error)}</p>` : ""}
    <p role="status">${escape(status(item))}</p>
    <section class="summary"><h2>What buyers would see</h2>${summary(proposedFacts(item))}</section>
    <section class="summary"><h2>Photos</h2>
    ${item.imageIds.map((_, index) => `<figure><img src="${base}/photo/${index}" alt="Item photo ${index + 1}">${draft && input.images
      ? form("remove-photo", hidden("index", index) + button("Remove photo"), "") : ""}</figure>`).join("")}
    ${!input.images ? `<p>Photos cannot be added yet.</p>` : draft ? `<label>Photo (JPEG, PNG or WebP, up to 5 MB)
      <input type="file" id="photo" accept="image/jpeg,image/png,image/webp"></label><p class="error" role="alert" id="photo-error" hidden></p>
      <script>document.getElementById("photo").addEventListener("change", async event => {
        const file = event.target.files[0]; if (!file) return;
        const response = await fetch(${JSON.stringify(base + "/media")}, { method: "POST", body: file,
          headers: { "content-type": file.type, "x-neo-form-proof": ${JSON.stringify(maskNeoWebCsrf(proof("media")))} } }).catch(() => undefined);
        if (response && response.ok) return location.reload();
        const message = response && response.status === 400 ? await response.text() : ${JSON.stringify(MESSAGES.image)};
        const notice = document.getElementById("photo-error"); notice.hidden = false; notice.textContent = message;
      });</script>` : ""}</section>
    ${draft ? `<section class="summary"><h2>Faults</h2><ul>${(item.facts.faults ?? []).map((fault, index) =>
      `<li>${escape(fault)} ${form("remove-fault", hidden("index", index) + `<button type="submit" aria-label="Remove ${escape(fault)}">Remove</button>`, "")}</li>`).join("")}</ul>
      ${form("faults", field("One fault (for example Scratched back)", "fault") + button("Add fault"), "")}</section>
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
  faults: ["fault"], "remove-fault": ["index"], description: ["index", "text"], "clear-description": [],
  review: ["textOnly"], "remove-photo": ["index"],
};

/** Owner item routes below /sell. Every operation rechecks the session under the participant lock. */
export async function ownerItemResponse(db: AppDatabase, input: {
  method: "GET" | "POST"; path: string; route: OwnerRoute; token: string | undefined; secret: string; origin: string;
  images?: PersonalImages; request: PageRequest; shell: Shell;
}): Promise<PageResponse | undefined> {
  const match = /^\/sell\/items(?:\/([0-9a-f-]{36})(?:\/([a-z-]+)(?:\/([0-9]))?)?)?$/.exec(input.path);
  if (!match) return undefined;
  const [, reference, action, photo] = match;
  const { request, shell, secret, images, method } = input;
  const refused = () => page(shell, 403, "Page expired", `<h1>This page expired</h1><p><a href="/sell">Start again</a></p>`);
  const signIn = () => method === "GET" ? redirect("/sell") : refused();
  if (!input.token) return signIn();
  const token = input.token;
  const run = <T>(work: (tx: AppDatabase, userId: string, context: CanonicalParticipantContext) => Promise<T>) =>
    withCommerceOwner(db, { route: input.route, token }, async (tx: AppDatabase, owner: CommerceOwner) => {
      const context = await canonicalOwnerFromCommerceSession(tx, { tenantId: input.route.tenantId, sessionId: owner.sessionId });
      return work(tx, owner.userId, context!);
    });
  const show = async (code?: string) => {
    const shown = await run((tx, userId) => readSubmission(tx, userId, reference!));
    if (!shown) return signIn();
    return itemPage({ item: shown.value, token, secret, images, shell,
      ...(code ? { status: 400, error: MESSAGES[code] } : {}) });
  };

  try {
    if (method === "GET") {
      if (!reference) return redirect("/sell");
      if (!action) return await show();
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
      if (!open?.value || !request.rawBody) return refused();
      const saved = await addImage(db, images, { ...open.value, reference,
        file: { data: request.rawBody, contentType: request.contentType ?? "" } },
      async work => Boolean(await run(work)));
      return saved ? { status: 204, contentType: "text/plain; charset=utf-8", body: "", headers: HEADERS } : refused();
    }
    if (!action || !Object.hasOwn(ACTIONS, action)) return undefined;
    const revision = Number(new URLSearchParams(request.body).get("revision"));
    const form = readForm(request, neoProgrammeFormProof(secret, ["personal-item", action, token, reference, String(revision)]),
      ["revision", ...ACTIONS[action]!]);
    if (!form) return refused();
    const index = Number(form.get("index") ?? -1);
    const done = await run(async (tx, userId, context) => {
      if (action === "faults") await changeFaults(tx, context, userId, reference, revision, { add: form.get("fault") ?? "" });
      else if (action === "remove-fault") await changeFaults(tx, context, userId, reference, revision, { remove: index });
      else if (action === "description") await addDescriptionChunk(tx, context, userId, reference, revision, index,
        (form.get("text") ?? "").replace(/\r\n/g, "\n"));
      else if (action === "clear-description") await clearDescription(tx, context, userId, reference, revision);
      else if (action === "review") await requestReview(tx, userId, reference, revision, form.get("textOnly") === "yes");
      else if (images) await removeImage(tx, userId, reference, revision, index);
      return true;
    });
    return done ? redirect(`/sell/items/${reference}`) : refused();
  } catch (error) {
    const code = errorCode(error);
    if (!code) throw error;
    if (action === "media") return { status: 400, contentType: "text/plain; charset=utf-8", body: MESSAGES[code]!, headers: HEADERS };
    if (reference && code !== "unavailable") return await show(code);
    return page(shell, code === "unavailable" ? 404 : 400, "Sell an item",
      `<h1>Sell an item</h1><p class="error" role="alert">${MESSAGES[code]}</p><p><a href="/sell">Back to your items</a></p>`);
  }
}

async function image(storage: UploadStorage, upload: { storageKey: string; contentType: string }): Promise<PageResponse> {
  const object = await storage.get(upload.storageKey);
  return { status: 200, contentType: upload.contentType, body: object, headers: { ...HEADERS, "X-Content-Type-Options": "nosniff" } };
}

export async function staffReviewResponse(db: AppDatabase, input: {
  method: "GET" | "POST"; path: string; secret: string; origin: string; images?: PersonalImages; request: PageRequest; shell: Shell;
}): Promise<PageResponse | undefined> {
  const photo = /^\/admin\/personal-items\/media\/([0-9a-f-]{36})$/.exec(input.path);
  const older = /^\/admin\/personal-items\/approved\/([1-9][0-9]{0,3})$/.exec(input.path);
  if (input.path !== "/admin/personal-items" && !((photo || older) && input.method === "GET")) return undefined;
  const approvedPage = Number(older?.[1] ?? 1);
  const { shell, request, secret } = input;
  const operator = { cookie: request.cookie, secret };
  const staff = await adminSessionContext(db, request.cookie, secret);
  const entries = staff && await reviewQueue(db, operator, approvedPage);
  if (!staff || !entries) return page(shell, 403, "Sign in required", `<h1>Sign in required</h1><p>Step up as an admin first.</p>`);
  if (photo) {
    const upload = input.images && await canReviewPhoto(db, operator, photo[1]!)
      && await findPrivateUpload(db, photo[1]!);
    return upload ? image(input.images!.storage, upload) : page(shell, 404, "Not found", "<h1>Not found</h1>");
  }
  const proof = (id: string) => neoProgrammeFormProof(secret, ["personal-review", staff.session.id, id]);
  const queue = async (status: number, error?: string) => {
    const current = status === 200 ? entries : await reviewQueue(db, operator) ?? [];
    const more = current.filter(entry => entry.decision === "approved").length === APPROVED_PAGE;
    return page(shell, status, "Personal item review", `<h1>Personal item review</h1>
      ${error ? `<p class="error" role="alert">${error}</p>` : ""}
      ${current.length ? "" : "<p>Nothing to review.</p>"}
      ${current.map(entry => `<section class="summary"><h2>${escape(entry.facts.name)} (${entry.decision})</h2>${summary(entry.facts)}
        ${(entry.facts.imageIds ?? []).map((id, index) => `<img src="/admin/personal-items/media/${id}" alt="Proposed photo ${index + 1}">`).join("")}
        <form method="post" action="/admin/personal-items">${hidden("csrf", maskNeoWebCsrf(proof(entry.id)))}${hidden("reviewId", entry.id)}
        <label>Reason (shown to the owner) <input name="reason" maxlength="200"></label>
        ${(entry.decision === "pending" ? [["approved", "Approve"], ["rejected", "Reject"]] : [["revoked", "Withdraw approval"]])
          .map(([value, label]) => `<button class="primary submit" type="submit" name="decision" value="${value}">${label}</button>`).join("")}
        </form></section>`).join("")}
      ${approvedPage > 1 ? `<p><a href="/admin/personal-items">Back to waiting reviews</a></p>` : ""}
      ${more ? `<p><a href="/admin/personal-items/approved/${approvedPage + 1}">Older approvals</a></p>` : ""}`);
  };
  if (input.method === "GET") return queue(200);
  const reviewId = new URLSearchParams(request.body).get("reviewId") ?? "";
  const form = !crossSite(input.origin, request) && readForm(request, proof(reviewId), ["reviewId", "decision", "reason"]);
  const decision = form ? form.get("decision") : null;
  if (!form || !(decision === "approved" || decision === "rejected" || decision === "revoked")) return queue(403, "This page expired.");
  try {
    await decideReview(db, operator, { reviewId, decision, reason: form.get("reason") ?? undefined });
    return redirect("/admin/personal-items");
  } catch (error) {
    const code = errorCode(error);
    if (!code) throw error;
    return queue(code === "denied" ? 403 : 409, MESSAGES[code]);
  }
}
