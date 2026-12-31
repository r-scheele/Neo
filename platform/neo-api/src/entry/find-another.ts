import { randomUUID } from "node:crypto";
import { withInterestBuyer } from "../commerce/item-interest";
import { resolveOwnerRoute } from "../commerce/owner-session";
import { servedItemSite, lookupPublicReference, resolvePublicItem, type PublicItemSite } from "../commerce/public-item";
import { approveDemandReview, createDemandRequest, DemandRequestError, discardDemandReview, openDemandReview } from "../neo-core/demand-requests";
import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";
import { interestResponse, type InterestSite } from "./item-interest";
import { maskNeoWebCsrf } from "./neo-web-csrf";
import { neoProgrammeFormProof, readNeoProgrammeForm } from "./neo-programme-session";
import { escapeHtml } from "./neo-programme-pages";
import type { PageRequest, PageResponse } from "./personal-item-pages";

export const FIND_ANOTHER = "/interest/find-another";

export async function buyerRoute(db: AppDatabase, site: PublicItemSite, interest: InterestSite | undefined, environment: string) {
  if (!servedItemSite(site) || interest?.links?.lookupPublicReference !== lookupPublicReference
    || interest.links.resolvePublicItem !== resolvePublicItem || typeof interest.delivery?.deliver !== "function") return;
  const route = await resolveOwnerRoute(db, interest.routes, environment);
  return route?.tenantId === site.tenantId ? route : undefined;
}

const again = `<a href="${FIND_ANOTHER}">Start again</a>`;
const criteria = `<label>Item<input name="product" required maxlength="120"></label>
  <label>Condition<select name="condition" required><option value="">Choose a condition</option>
  <option value="new">New</option><option value="used">Used</option><option value="refurbished">Refurbished</option>
  <option value="any">Any condition</option></select></label>
  <label>Area only<input name="area" required maxlength="120"></label>
  <label>Maximum price (₦)<input name="price" required inputmode="numeric" pattern="[1-9][0-9]{0,12}"></label>`;

export async function findAnotherResponse(db: AppDatabase, env: RuntimeEnv, site: PublicItemSite, interest: InterestSite,
  method: string, request: PageRequest, shell: (title: string, body: string) => string): Promise<PageResponse | undefined> {
  const secret = env.AUTH_SESSION_SECRET;
  const route = await buyerRoute(db, site, interest, env.APP_ENV);
  if (!route || !secret) return;
  const cookies = request.cookie?.split(";").map(c => c.trim()).filter(c => c.startsWith("neo_interest="));
  const token = cookies?.length === 1 ? cookies[0].slice("neo_interest=".length) : "";
  const page = (title: string, body: string, status = 200): PageResponse => ({
    status, contentType: "text/html; charset=utf-8", headers: {
      "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow",
    },
    body: shell(title, `<main class="seller-auth"><section><div><p class="eyebrow">Private request</p><h1>${title}</h1>
      ${body}</div></section></main>
      <script>addEventListener("pagehide",()=>document.querySelector("main")?.replaceChildren());
      addEventListener("pageshow",e=>{if(e.persisted)location.replace("${FIND_ANOTHER}")})</script>`),
  });
  const deny = () => page("Request unavailable", again, 403);
  const proof = (action: string, id: string) => neoProgrammeFormProof(secret,
    ["find-another", route.tenantId, route.routeId, token, action, id]);
  const form = (action: string, id: string, label: string, fields = "") =>
    `<form class="checkout-form" method="post" action="${FIND_ANOTHER}" autocomplete="off">
      <input type="hidden" name="action" value="${action}"><input type="hidden" name="id" value="${id}">
      <input type="hidden" name="csrf" value="${maskNeoWebCsrf(proof(action, id))}">
      ${fields}<button class="primary submit" type="submit">${label}</button></form>`;
  const signIn = () => interestResponse(db, env, "GET", new URLSearchParams(), interest, request, shell, site.origin, true);
  if (method === "GET") {
    if (!token || !await withInterestBuyer(db, { route, token }, async () => true)) return signIn();
    return page("Find another", `<p>Enter what you want. You’ll review the details before saving. Alerts stay off.</p>
      ${form("review", randomUUID(), "Review request", criteria)}`);
  }
  if (!token || method !== "POST" || (request.fetchSite ? request.fetchSite !== "same-origin" : request.origin !== site.origin)
    || Buffer.byteLength(request.body) > 8192) return deny();
  const input = new URLSearchParams(request.body);
  const action = input.get("action") ?? "";
  const id = input.get("id") ?? "";
  const keys = ["action", "id", "csrf", ...(action === "review" ? ["product", "condition", "area", "price"] : [])];
  if (!["review", "confirm", "cancel"].includes(action) || !/^[a-f0-9-]{36}$/.test(id)
    || input.size !== keys.length || !keys.every(k => input.has(k)) || "error" in readNeoProgrammeForm(request, proof(action, id))) return deny();

  const routeBinding = "find-another:" + neoProgrammeFormProof(secret, [route.tenantId, route.routeId, token]).toString("hex");
  try {
    return await withInterestBuyer(db, { route, token }, async (tx, buyer) => {
      if (action === "cancel") {
        await discardDemandReview(tx, buyer, id, routeBinding);
        return page("Draft discarded", again);
      }
      if (action === "confirm") {
        await approveDemandReview(tx, buyer, id, routeBinding);
        return page("Saved privately", "<p>Alerts are off. No one has been contacted.</p>");
      }
      const price = input.get("price")!;
      if (!/^[1-9][0-9]{0,12}$/.test(price)) return page("Enter a whole naira amount", again, 400);
      const { request: draft, duplicate } = await createDemandRequest(tx, buyer, {
        sourceKey: "find-another:" + id, requirements: {
          product: input.get("product"), condition: input.get("condition"),
          location: { area: input.get("area"), flexibility: "this_area" },
          priceCeiling: { amountMinor: Number(price) * 100, currency: "NGN", boundary: "at_most" },
        },
      });
      if (duplicate) return page("No new request", `<p>This request already exists or the form was used. Nothing changed.</p>${again}`);
      const review = await openDemandReview(tx, buyer, { tenantId: route.tenantId, routeBinding, action: "confirm",
        requestId: draft.id, expectedVersion: draft.version });
      const details = draft.requirements;
      return page("Review your request", `<p>${escapeHtml(details.product!)} · ${details.condition === "any" ? "any condition" : details.condition}</p>
        <p>${escapeHtml(details.location!.area)} only · at most ₦${Number(price).toLocaleString("en-NG")}</p>
        <p>Expires ${new Date(draft.expiresAt).toLocaleDateString("en-GB", { timeZone: "Africa/Lagos", dateStyle: "medium" })}. Alerts stay off.</p>
        ${form("confirm", review.id, "Confirm")}${form("cancel", review.id, "Discard")}`);
    }) ?? deny();
  } catch (error) {
    if (!(error instanceof DemandRequestError)) throw error;
    if (error.code === "invalid_input") return page("Check your details", `<p>Use a product name and area without contact details.</p>${again}`, 400);
    if (error.code === "limit") return page("Too many open requests", "<p>Close an existing request first.</p>", 409);
    return deny();
  }
}
