import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import { servedItemSite, type PublicItemSite } from "../commerce/public-item";
import { randomBytes, randomUUID } from "node:crypto";

import { continueWhatsAppSignIn, startWhatsAppSignIn, type WhatsAppSignIn } from "./whatsapp-sign-in-pages";
import {
  issueOwnerChallenge,
  OWNER_SESSION_TTL_MS,
  OwnerSessionError,
  resolveOwnerRoute,
  revokeOwnerSession,
  verifyOwnerChallenge,
  withCommerceOwner,
  type OwnerChallengeDelivery,
} from "../commerce/owner-session";
import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import { maskNeoWebCsrf } from "./neo-web-csrf";
import { stagingPersonalItemsOn } from "./staging-personal-items";
import { neoProgrammeFormProof, readNeoProgrammeForm } from "./neo-programme-session";
import {
  ownerHome, ownerItemResponse, returnReference, staffReviewResponse, type PageRequest, type PageResponse, type PersonalImages,
} from "./personal-item-pages";

// Private owner sign-in at /sell. It exists only where a local or test composition supplies a
// mock delivery adapter. A forwarded sign-in address carries no item, owner or session.

/** Without `images` there is no decoder, so no photo can be added. */
export type OwnerSessionComposition = { delivery: OwnerChallengeDelivery; routes: readonly ChannelRoute[]; images?: PersonalImages;
  /** Set once a public item page serves approved versions; it shows the sold-status choice. */
  links?: boolean;
  /** Set where no code template is available: sign-in is confirmed by the person's own WhatsApp message. */
  whatsApp?: WhatsAppSignIn;
  /** Set only by the staging composition. Only these numbers may use the pages. */
  staging?: { allows(phone: string): boolean } };

type Request = PageRequest;
type Response = PageResponse;
type Shell = (title: string, body: string) => string;

const SESSION_COOKIE = "neo_owner_session";
const NONCE_COOKIE = "neo_owner_nonce";
const NONCE_SECONDS = 60 * 60;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
// The shared form styles space a button or error below a field. These forms can start with one.
const STYLE = `<style>.seller-auth .checkout-form > .error:first-child { margin: 0 0 14px; }
.seller-auth .checkout-form > input[type="hidden"] + .submit { margin-top: 0; }
.seller-auth .checkout-form + p { margin-top: 14px; }</style>`;
const HEADERS = { "Cache-Control": "private, no-store", "Referrer-Policy": "same-origin", "X-Robots-Tag": "noindex, nofollow" };

export async function ownerSessionResponse(db: AppDatabase, env: RuntimeEnv, origin: string, method: "GET" | "POST",
  path: string, composition: OwnerSessionComposition, request: Request, shell: Shell, publicItems?: PublicItemSite): Promise<Response | undefined> {
  const secret = env.AUTH_SESSION_SECRET;
  const { staging } = composition;
  const open = staging ? stagingPersonalItemsOn(env)
    : (env.APP_ENV === "local" || env.APP_ENV === "test") && env.MOCK_WHATSAPP_PROVIDER;
  if (!open || !secret) return undefined;
  const items = path === "/sell/items" || path.startsWith("/sell/items/");
  const staff = path === "/admin/personal-items" || path.startsWith("/admin/personal-items/");
  // One way in at a time: where WhatsApp confirms sign-in, no typed code is accepted.
  const signIn = composition.whatsApp ? "/sell/continue" : "/sell/verify";
  // The named reviewer's pages exist only in the staging composition with the setting.
  const reviewerId = staging ? env.STAGING_PERSONAL_REVIEWER_USER_ID : undefined;
  const review = Boolean(reviewerId) && (path === "/sell/review" || path.startsWith("/sell/review/"));
  if (!items && !staff && !review && !(method === "GET" ? ["/sell", ...(composition.whatsApp ? [signIn] : [])]
    : ["/sell/start", "/sell/signout", "/sell/verify", signIn]).includes(path)) return undefined;
  const route = await resolveOwnerRoute(db, composition.routes, env.APP_ENV);
  if (!route) return undefined;

  const shared = { method, path, secret, origin, images: composition.images, request, shell };
  if (staff) return staffReviewResponse(db, { ...shared, tenantId: route.tenantId });
  let token = cookie(request.cookie, SESSION_COOKIE);
  if (staging && token) {
    const signedIn = await withCommerceOwner(db, { route, token }, async (_tx, owner) => owner.canonicalPhone);
    if (signedIn && !staging.allows(signedIn.value)) token = undefined;
  }
  if (review) return staffReviewResponse(db, { ...shared, tenantId: route.tenantId, reviewer: { userId: reviewerId!, token, route } });
  if (items) {
    const shareSite = composition.links && publicItems && servedItemSite(publicItems)
      && publicItems.tenantId === route.tenantId && publicItems.origin === origin ? publicItems : undefined;
    return ownerItemResponse(db, { ...shared, route, token, links: !!shareSite, shareSite });
  }
  const asked = returnReference(request.cookie);
  const landing = asked ? `/sell/items/${asked}` : "/sell";
  const existingNonce = cookie(request.cookie, NONCE_COOKIE);
  const nonce = existingNonce ?? randomBytes(32).toString("base64url");
  const formProof = (...purpose: string[]) => neoProgrammeFormProof(secret, ["commerce-owner", ...purpose]);
  const csrf = (...purpose: string[]) => `<input type="hidden" name="csrf" value="${maskNeoWebCsrf(formProof(...purpose))}">`;
  const page = (status: number, title: string, content: string, headers: Record<string, string> = {}): Response => ({
    status, contentType: "text/html; charset=utf-8",
    body: shell(title, `${STYLE}<main><section class="seller-auth"><div><p class="eyebrow">Sell an item</p>${content}</div></section></main>`),
    headers: { ...HEADERS, ...headers },
  });
  const whatsApp: Parameters<typeof startWhatsAppSignIn>[0] = { db, secret, route, purpose: "personal_item_owner", request,
    page: (status, title, content, held) => page(status, title, `</div><div>${content}`, held ? { "Set-Cookie": held } : {}) };
  if (composition.whatsApp && path === "/sell/verify") {
    return page(404, "Page not found", `<h1>Page not found</h1><p class="lede"><a href="/sell">Start again</a></p>`);
  }
  if (path === "/sell/continue") {
    const done = await continueWhatsAppSignIn(whatsApp, { method, origin, previousToken: token });
    if ("status" in done) return done;
    return { status: 303, contentType: "text/plain; charset=utf-8", body: "",
      headers: { ...HEADERS, Location: landing, "Set-Cookie": setCookie(SESSION_COOKIE, done.token, OWNER_SESSION_TTL_MS / 1000) } };
  }
  const notice = (message?: string) => message ? `<p class="error" role="alert">${message}</p>` : "";
  const phonePage = (status = 200, error?: string) => page(status, "Sign in to sell", `
    <h1>Sign in to sell</h1>
    <p class="lede">Use the WhatsApp number you use with Neo. You do not need a shop.</p>
    </div><div><form class="checkout-form" method="post" action="/sell/start">${notice(error)}${csrf("start", nonce)}
    <label>WhatsApp number <input name="phoneNumber" type="tel" autocomplete="tel" inputmode="tel" maxlength="32" required></label>
    <button class="primary submit" type="submit">${composition.whatsApp ? "Continue with WhatsApp" : "Get a code"}</button></form>`,
  existingNonce ? {} : { "Set-Cookie": setCookie(NONCE_COOKIE, nonce, NONCE_SECONDS) });
  const codePage = (challengeId: string, status = 200, error?: string) => page(status, "Enter your code", `
    <h1>Enter your code</h1>
    <p class="lede">If that number has a Neo account, a 6-digit code was prepared for it. It lasts 10 minutes.</p>
    </div><div><form class="checkout-form" method="post" action="/sell/verify">${notice(error)}${csrf("verify", nonce, challengeId)}
    <input type="hidden" name="challengeId" value="${challengeId}">
    <label>6-digit code <input name="code" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required></label>
    <button class="primary submit" type="submit">Sign in</button></form><p><a href="/sell">Start again</a></p>`);

  if (method === "GET") {
    const signedIn = await withCommerceOwner(db, { route, token }, async (_tx, owner) => owner.canonicalPhone);
    if (!signedIn) return phonePage();
    const signOut = `<form class="checkout-form" method="post" action="/sell/signout">${csrf("signout", token!)}
      <button class="primary submit" type="submit">Sign out</button></form>`;
    return await ownerHome(db, { route, token: token!, secret, ending: signedIn.value.slice(-4), signOut, shell }) ?? phonePage();
  }

  const refused = () => page(403, "Page expired", `<h1>This page expired</h1><p class="lede"><a href="/sell">Start again</a></p>`);
  if (request.fetchSite ? request.fetchSite !== "same-origin" : Boolean(request.origin) && request.origin !== origin) return refused();
  const fields = new URLSearchParams(request.body);
  const challengeId = fields.get("challengeId") ?? "";
  const [proof, allowed] = path === "/sell/start" ? [existingNonce && formProof("start", existingNonce), ["csrf", "phoneNumber"]]
    : path === "/sell/verify" ? [existingNonce && formProof("verify", existingNonce, challengeId), ["csrf", "challengeId", "code"]]
      : [token && formProof("signout", token), ["csrf"]];
  const read = readNeoProgrammeForm(request, proof || undefined);
  if ("error" in read || [...read.form.keys()].some(key => !allowed.includes(key) || read.form.getAll(key).length !== 1)
    || allowed.some(key => !read.form.has(key))) return refused();

  if (path === "/sell/signout") {
    await revokeOwnerSession(db, { token: token! });
    return { status: 303, contentType: "text/plain; charset=utf-8", body: "",
      headers: { ...HEADERS, Location: "/sell", "Set-Cookie": setCookie(SESSION_COOKIE, "", 0) } };
  }
  if (path === "/sell/start") {
    if (composition.whatsApp) {
      const started = await startWhatsAppSignIn(whatsApp,
        { whatsApp: composition.whatsApp, phoneNumber: read.form.get("phoneNumber")!, next: "", allows: staging?.allows });
      if (typeof started !== "string") return started;
      return started === "invalid_phone_number" ? phonePage(400, "Enter a valid WhatsApp number.")
        : phonePage(429, "A sign-in was started recently. Wait a few minutes, then try again.");
    }
    if (staging) {
      let phone: string;
      try { phone = normalizeNigerianWhatsAppPhone(read.form.get("phoneNumber")!); }
      catch { return phonePage(400, "Enter a valid WhatsApp number."); }
      // An unlisted number gets the same form and nothing is stored.
      if (!staging.allows(phone)) return codePage(randomUUID());
    }
    try {
      const issued = await issueOwnerChallenge(db, { route, secret, delivery: composition.delivery, phoneNumber: read.form.get("phoneNumber")! });
      return codePage(issued.challengeId);
    } catch (error) {
      if (!(error instanceof OwnerSessionError)) throw error;
      // A wait message would set a listed number apart from an unlisted one.
      if (staging && error.code === "challenge_rate_limited") return codePage(randomUUID());
      return error.code === "invalid_phone_number" ? phonePage(400, "Enter a valid WhatsApp number.")
        : phonePage(429, "A code was requested recently. Wait a few minutes, then try again.");
    }
  }
  if (!/^[0-9a-f-]{36}$/.test(challengeId)) return refused();
  const session = await verifyOwnerChallenge(db, { route, secret, challengeId, code: read.form.get("code")!, previousToken: token });
  if (!session) return codePage(challengeId, 400, "That code did not work. Check it, or start again for a new one.");
  return { status: 303, contentType: "text/plain; charset=utf-8", body: "",
    headers: { ...HEADERS, Location: landing, "Set-Cookie": setCookie(SESSION_COOKIE, session.token, OWNER_SESSION_TTL_MS / 1000) } };
}

function cookie(header: string | undefined, name: string): string | undefined {
  const value = header?.split(";").map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1);
  return value && TOKEN.test(value) ? value : undefined;
}

const setCookie = (name: string, value: string, seconds: number) =>
  `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/sell; Max-Age=${seconds}`;
