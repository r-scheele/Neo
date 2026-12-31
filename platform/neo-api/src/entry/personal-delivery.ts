// Private web pages for a test delivery (#967) between two people who agreed to discuss an item (#960).
// Staging stops at a simulated quote. Only local and test fixtures can exercise booking.
import { createHash, randomUUID } from "node:crypto";

import { readItemInterest, withInterestBuyer } from "../commerce/item-interest";
import { resolveOwnerRoute } from "../commerce/owner-session";
import {
  closeDelivery, confirmDeliveryQuoteTerms, DeliveryUnavailableError, openDelivery, proposeDeliveryTerms,
  requestDeliveryQuotes, reviewDeliveryQuoteTerms, saveDeliveryPoint, viewDelivery,
} from "../commerce/personal-delivery";
import {
  cancelTestBooking, confirmDeliveryBooking, confirmTestBooking, listDeliveryBookings, reviewDeliveryBooking,
  reviewTestBooking, runDeliveryBooking, TEST_BOOKING_NOTICE,
} from "../commerce/personal-delivery-booking";
import { SANDBOX_COURIER, sandboxDeliveryDeps } from "../commerce/personal-delivery-sandbox";
import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";
import { interestServes, type InterestSite } from "./item-interest";
import { maskNeoWebCsrf } from "./neo-web-csrf";
import { neoProgrammeFormProof, readNeoProgrammeForm } from "./neo-programme-session";
import type { PageRequest, PageResponse } from "./personal-item-pages";

export const DELIVERY_PATH = "/interest/delivery";

const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" };
const escape = (value: string) => value.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const money = (kobo: number) => `₦${(kobo / 100).toLocaleString("en-NG")}`;
const NO_PRICE = "No price was agreed in this conversation, so delivery can't be arranged from it.";
const lagos = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", day: "numeric", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const localTime = (value: string) => escape(lagos.format(new Date(value)));
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// Every form names the arrangement it was shown for, so an old one cannot act on a newer arrangement.
type State = { exchangeId: string; arrangementId?: string; revision?: number } & (
  | { action: "terms" | "point" | "review-terms" | "quotes" | "close" }
  | { action: "review-booking" | "review-dispatch"; quoteId: string }
  | { action: "confirm-terms" | "confirm-booking" | "confirm-dispatch"; token: string }
  | { action: "cancel"; reference: string });

export async function deliveryResponse(db: AppDatabase, env: RuntimeEnv, method: string | undefined, query: URLSearchParams,
  site: InterestSite, request: PageRequest, shell: (title: string, body: string) => string, origin: string,
): Promise<PageResponse | undefined> {
  const secret = env.AUTH_SESSION_SECRET?.trim();
  if (!secret || !interestServes(env, site)) return;
  const quoteOnly = env.APP_ENV === "staging";
  if (quoteOnly ? !site.staging?.simulatedQuotes || origin !== new URL(env.APP_URL).origin : !site.testDelivery) return;
  const route = await resolveOwnerRoute(db, site.routes, env.APP_ENV);
  if (!route) return;
  const cookies = request.cookie?.split(";").map(s => s.trim()).filter(s => s.startsWith("neo_interest=")) ?? [];
  const token = cookies.length === 1 ? cookies[0].slice("neo_interest=".length) : "";
  const session = { route, token };
  const page = (title: string, body: string, status = 200): PageResponse => ({
    status, headers, contentType: "text/html; charset=utf-8",
    body: shell(title, `<style>
      .interest {max-width:620px;margin:auto;padding:26px 18px;display:grid;gap:18px;overflow-wrap:anywhere}
      .interest h1 {font-size:32px;letter-spacing:-.035em}.interest h2 {font-size:21px}
      .interest section {background:white;border:1px solid var(--line);border-radius:16px;padding:18px;display:grid;gap:14px}
      .interest form,.interest label {display:grid;gap:10px;min-width:0}
      .interest input,.interest select {padding:12px;width:100%;min-width:0;border:1px solid var(--line);border-radius:8px;font:inherit}
      .interest button {width:100%;margin:0}.interest a {color:var(--trust);font-weight:650}
      .interest p {line-height:1.5;margin:0}
    </style><main class="interest"><p class="eyebrow">${quoteOnly ? "Simulated delivery quote" : "Test delivery"}</p><h1>${title}</h1><p><strong>${quoteOnly
      ? "Simulation only. Use fictional details. No payment, booking or dispatch." : TEST_BOOKING_NOTICE}</strong></p>${body}</main>
    <script>addEventListener("pagehide",()=>document.querySelector(".interest")?.replaceChildren());
    addEventListener("pageshow",e=>{if(e.persisted)location.replace("/interest")})</script>`),
  });
  const signIn = () => page("Sign in first", '<p><a href="/interest">Sign in with your Neo number</a>, then open this delivery link again.</p>', 401);
  const deny = () => page("Unavailable", '<p><a href="/interest">Back to conversations</a></p>', 404);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return method === "GET" ? signIn() : deny();
  // Only resolves who is signed in. Every delivery operation checks that this person is one of the two.
  const userId = await withInterestBuyer(db, session, async (tx, actorId) => {
    if (site.staging) {
      const user = await tx.queryOne<{ phone_number: string }>("SELECT phone_number FROM users WHERE id=$1", [actorId]);
      if (!user || !site.staging.allows(user.phone_number)) return;
    }
    return actorId;
  });
  if (!userId) return !quoteOnly && method === "GET" ? signIn() : deny();
  const actor = { tenantId: route.tenantId, userId };
  const deps = sandboxDeliveryDeps(secret);
  // Confirmations are bound to this signed-in browser session.
  const sessionId = "web:" + createHash("sha256").update(token).digest("hex").slice(0, 32);
  const proof = (data: string) => neoProgrammeFormProof(secret, ["personal-delivery", route.tenantId, route.routeId, token, data]);
  let shownFor: { arrangementId: string; revision: number } | undefined;
  const form = (action: State, label: string, fields = "") => {
    const state: State = { ...shownFor, ...action };
    const data = Buffer.from(JSON.stringify(state)).toString("base64url");
    return `<form method="post" action="${DELIVERY_PATH}" autocomplete="off"><input type="hidden" name="state" value="${data}">
      <input type="hidden" name="csrf" value="${maskNeoWebCsrf(proof(data))}">${fields}<button class="primary" type="submit">${label}</button></form>`;
  };
  const here = (exchangeId: string) => `${DELIVERY_PATH}?conversation=${exchangeId}`;
  const back = (exchangeId: string) => `<p><a href="${here(exchangeId)}">Back to this delivery</a></p>`;
  const input = (label: string, name: string, type = "text", value = "") =>
    `<label>${label}<input name="${name}" type="${type}" required maxlength="300" value="${escape(value)}"></label>`;

  async function show(exchangeId: string): Promise<PageResponse> {
    const mine = quoteOnly ? [] : (await listDeliveryBookings(db, actor, 20)).filter(booking => booking.exchangeId === exchangeId);
    const booked = mine.map(booking => `<section><h2>Test booking ${booking.reference.slice(0, 8)}</h2>
      <p>Status: ${escape((booking.trackingStatus ?? booking.state).replaceAll("_", " "))}</p>
      <p>Delivery fee ${money(booking.feeKobo)}, paid by the ${booking.payer}.</p>
      ${["pending", "booked"].includes(booking.state) ? form({ action: "cancel", exchangeId, reference: booking.reference }, "Cancel test delivery") : ""}
    </section>`).join("");
    const conversation = `<p><a href="/interest?conversation=${exchangeId}">Back to the conversation</a></p>`;
    // A live booking stays visible and cancellable after the item sells or the conversation ends.
    if (mine.some(booking => !["not_booked", "cancelled"].includes(booking.state))) return page("Delivery", booked + conversation);
    const interest = await readItemInterest(db, session, exchangeId, site.mock);
    if (quoteOnly && (!interest?.item || interest.state !== "accepted" || !interest.amountKobo)) return deny();
    if (interest?.item?.fulfilment === "pickup") {
      return page("Delivery", "<section><p>The owner listed this item for pickup only, so delivery can't be arranged.</p></section>" + conversation);
    }
    // A connection without an amount is not an agreed price. The listed price is never assumed.
    if (interest?.item && interest.amountKobo === undefined) {
      return page("Delivery", `<section><p>${escape(NO_PRICE)}</p></section>` + conversation);
    }
    const { id } = await openDelivery(db, deps, actor, exchangeId);
    const view = await viewDelivery(db, deps, actor, id);
    shownFor = { arrangementId: id, revision: view.revision };
    const terms = view.terms;
    const point = view.myPoint;
    const addressForm = `<section><h2>${view.role === "owner" ? "Where to collect" : "Where to deliver"}</h2>
      <p>${quoteOnly ? "Only you see your test address and contact." : "Only you see your address and contact. The other person sees your area."}</p>
      ${form({ action: "point", exchangeId }, "Save my address", input("Area", "area", "text", point?.area)
        + input("Contact for the courier", "contact", "text", point?.contact) + input("Address", "address", "text", point?.address)
        + input("Directions", "directions", "text", point?.directions))}</section>`;
    const termsForm = `<section><h2>Parcel and collection</h2>
      ${terms ? `<p>Agreed item price ${money(terms.itemSubtotalKobo)}. ${terms.payer === "buyer" ? "Buyer" : "Owner"} pays delivery.
        ${terms.package.lengthCm}×${terms.package.widthCm}×${terms.package.heightCm} cm, ${terms.package.weightGrams} g.
        Collect ${localTime(terms.collectAfter)} to ${localTime(terms.collectBefore)} (Nigeria time).</p>` : "<p>Not set yet. Either person can fill this in.</p>"}
      ${form({ action: "terms", exchangeId }, "Save delivery terms",
        `<label>Who pays delivery<select name="payer"><option value="buyer">Buyer</option><option value="owner">Owner</option></select></label>`
        + input("Length (cm)", "lengthCm", "number") + input("Width (cm)", "widthCm", "number") + input("Height (cm)", "heightCm", "number")
        + input("Weight (grams)", "weightGrams", "number") + input("Collect after (Nigeria time)", "collectAfter", "datetime-local")
        + input("Collect before (Nigeria time)", "collectBefore", "datetime-local"))}</section>`;
    const ready = terms && view.areas.pickup && view.areas.destination;
    const priceLabel = quoteOnly ? "Get simulated quote" : "Get test prices";
    const approval = !ready ? "<section><p>Both addresses and the parcel details are needed before prices.</p></section>"
      : `<section><h2>${quoteOnly ? "Delivery details" : priceLabel}</h2><p>${quoteOnly ? "Both private addresses are saved." : `From ${escape(view.areas.pickup!)} to ${escape(view.areas.destination!)}.`}</p>
        ${view.approvedByBoth ? form({ action: "quotes", exchangeId }, priceLabel)
          : view.approvedByMe ? "<p>You approved. Waiting for the other person.</p>"
          : form({ action: "review-terms", exchangeId }, "Review and approve these details")}</section>`;
    const quotes = view.quotes.map(quote => `<section><h2>${money(quote.feeKobo)}</h2><p>${escape(quote.window)}</p>
      <p>Buyer pays ${money(quote.buyerKobo)} in total. Owner pays ${money(quote.ownerKobo)}. Simulated amounts.</p>
      ${quoteOnly ? `<p>Valid until ${localTime(quote.validUntil)} (Nigeria time).</p>` : form({ action: "review-booking", exchangeId, quoteId: quote.id }, "Approve this price")}
      ${!quoteOnly && view.role === "owner" ? form({ action: "review-dispatch", exchangeId, quoteId: quote.id }, "Book test delivery") : ""}</section>`).join("");
    return page("Delivery", `${interest?.item ? `<p>${escape(interest.item.name)}</p>` : ""}${booked}${termsForm}${addressForm}${approval}${quotes}
      ${form({ action: "close", exchangeId }, "Stop arranging delivery")}${conversation}`);
  }

  // Errors the person can act on are shown; anything else stays an error.
  const explain = (error: unknown, exchangeId: string) => {
    if (error instanceof DeliveryUnavailableError) return deny();
    if (error instanceof Error && /^(Enter|Choose|Both|That|This|These|The |We )/.test(error.message)) {
      return page("Not done", `<section><p>${escape(error.message)}</p></section>${back(exchangeId)}`, 409);
    }
    throw error;
  };

  if (method === "GET") {
    const exchangeId = query.get("conversation");
    if (query.size !== 1 || !exchangeId || !uuid.test(exchangeId)) return deny();
    try { return await show(exchangeId); } catch (error) { return explain(error, exchangeId); }
  }
  if (method !== "POST" || query.size || !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(request.contentType ?? "")
    || Buffer.byteLength(request.body) > 8192 || (request.fetchSite ? request.fetchSite !== "same-origin" : request.origin !== origin)) return deny();
  const data = new URLSearchParams(request.body).get("state");
  if (!data || !/^[a-zA-Z0-9_-]+$/.test(data)) return deny();
  const checked = readNeoProgrammeForm(request, proof(data));
  if ("error" in checked) return deny();
  // Signed by us for this session.
  const state = JSON.parse(Buffer.from(data, "base64url").toString()) as State;
  // Even an authentic booking form from another mode cannot enter the staging action handlers.
  if (quoteOnly && !["terms", "point", "review-terms", "confirm-terms", "quotes", "close"].includes(state.action)) return deny();
  const fields = checked.form;
  const exact = (...names: string[]) => fields.size === names.length + 2
    && ["state", "csrf", ...names].every(name => fields.getAll(name).length === 1);
  const value = (name: string) => fields.get(name)!;
  const { exchangeId } = state;
  const done = (): PageResponse => ({ status: 303, body: "", contentType: "text/plain; charset=utf-8",
    headers: { ...headers, Location: here(exchangeId) } });
  const review = (title: string, body: string, next: State) =>
    page(title, `<section>${body}${form(next, "Confirm")}</section>${back(exchangeId)}`);
  const termsNames = ["payer", "lengthCm", "widthCm", "heightCm", "weightGrams", "collectAfter", "collectBefore"];
  const pointNames = ["area", "contact", "address", "directions"];
  if (!exact(...(state.action === "terms" ? termsNames : state.action === "point" ? pointNames : []))) return deny();
  try {
    if (state.action === "cancel") {
      await cancelTestBooking(db, deps, actor, state.reference);
      return done();
    }
    const { arrangementId } = state;
    if (!arrangementId) return deny();
    // Stopping an arrangement that is already closed does nothing.
    if (state.action === "close") {
      await closeDelivery(db, actor, arrangementId);
      return { ...done(), headers: { ...headers, Location: `/interest?conversation=${exchangeId}` } };
    }
    // Read only: a form never starts an arrangement. Only opening the page does.
    const current = await viewDelivery(db, deps, actor, arrangementId).catch((error: unknown) => {
      if (!(error instanceof DeliveryUnavailableError)) throw error;
    });
    // Typed details must also match the version on screen, or they would overwrite a newer change.
    if (!current || ((quoteOnly || state.action === "terms" || state.action === "point") && current.revision !== state.revision)) {
      return page("Not done", `<section><p>This page was out of date, so nothing changed.</p></section>${back(exchangeId)}`, 409);
    }
    const id = arrangementId;
    shownFor = { arrangementId: id, revision: current.revision };
    switch (state.action) {
      case "terms": {
        // The price is the one both people agreed in the conversation, never a form field.
        const interest = await readItemInterest(db, session, exchangeId, site.mock);
        if (!interest?.item) return deny();
        if (interest.amountKobo === undefined) return page("Not done", `<section><p>${escape(NO_PRICE)}</p></section>${back(exchangeId)}`, 409);
        const at = (name: string) => /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value(name)) ? value(name) + "+01:00" : "";
        await proposeDeliveryTerms(db, deps, actor, id, {
          quantity: 1, itemSubtotalKobo: interest.amountKobo,
          payer: value("payer") === "owner" ? "owner" : "buyer",
          package: { lengthCm: Number(value("lengthCm")), widthCm: Number(value("widthCm")), heightCm: Number(value("heightCm")),
            weightGrams: Number(value("weightGrams")) },
          collectAfter: at("collectAfter"), collectBefore: at("collectBefore"), couriers: [SANDBOX_COURIER],
        });
        return done();
      }
      case "point":
        await saveDeliveryPoint(db, deps, actor, id,
          { area: value("area"), contact: value("contact"), address: value("address"), directions: value("directions") });
        return done();
      case "quotes":
        await requestDeliveryQuotes(db, deps, actor, id);
        return done();
      case "review-terms": {
        const shown = await reviewDeliveryQuoteTerms(db, deps, actor, id, sessionId);
        return review("Approve delivery details", `<p>${quoteOnly
          ? `Simulated quote for ${shown.terms.package.lengthCm}×${shown.terms.package.widthCm}×${shown.terms.package.heightCm} cm, ${shown.terms.package.weightGrams} g. Collection from ${localTime(shown.terms.collectAfter)} to ${localTime(shown.terms.collectBefore)} (Nigeria time).`
          : `From ${escape(shown.areas.pickup)} to ${escape(shown.areas.destination)}.`}
          Agreed item price ${money(shown.terms.itemSubtotalKobo)}. ${shown.terms.payer === "buyer" ? "Buyer" : "Owner"} pays delivery.
          Both addresses are used to get test prices.</p>`, { action: "confirm-terms", exchangeId, token: shown.token });
      }
      case "confirm-terms":
        await confirmDeliveryQuoteTerms(db, deps, actor, id, sessionId, state.token, randomUUID());
        return done();
      case "review-booking":
      case "review-dispatch": {
        const booking = state.action === "review-booking";
        const shown = await (booking ? reviewDeliveryBooking : reviewTestBooking)(db, deps, actor, id, state.quoteId, sessionId);
        return review(booking ? "Approve this price" : "Book test delivery",
          `<p>Delivery fee ${money(shown.feeKobo)}, paid by the ${shown.payer}. ${escape(shown.window)}.</p>`,
          { action: booking ? "confirm-booking" : "confirm-dispatch", exchangeId, token: shown.token });
      }
      case "confirm-booking":
        await confirmDeliveryBooking(db, deps, actor, id, sessionId, state.token, randomUUID());
        return done();
      case "confirm-dispatch": {
        const { reference } = await confirmTestBooking(db, deps, actor, id, sessionId, state.token, randomUUID());
        // Outside the confirmation transaction. If this process stops here, the worker pass finishes it.
        await runDeliveryBooking(db, deps, reference);
        return done();
      }
    }
  } catch (error) {
    return explain(error, exchangeId);
  }
}
