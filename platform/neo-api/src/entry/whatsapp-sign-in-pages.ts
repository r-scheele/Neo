// The browser half of WhatsApp-confirmed sign-in, shared by /sell and /interest.

import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";

import { RESEND_WINDOW_MS, signInPhoneProof,
  verifyInterestChallenge, verifyOwnerChallenge, type OwnerRoute } from "../commerce/owner-session";
import { REQUEST_SECONDS, signInRequest, type WhatsAppSignInPurpose } from "../commerce/whatsapp-sign-in";
import type { AppDatabase } from "../shared/db";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import { maskNeoWebCsrf } from "./neo-web-csrf";
import { neoProgrammeFormProof, readNeoProgrammeForm } from "./neo-programme-session";
import type { PageRequest, PageResponse } from "./personal-item-pages";

/** The public Neo number the person messages. */
export type WhatsAppSignIn = { number: string };

type Context = {
  db: AppDatabase; secret: string; route: OwnerRoute; purpose: WhatsAppSignInPurpose; request: PageRequest;
  page(status: number, title: string, content: string, cookie?: string): PageResponse;
};

const FLOW = {
  personal_item_owner: { path: "/sell", cookie: "neo_owner_signin", table: "commerce_web_challenges", verify: verifyOwnerChallenge },
  item_interest: { path: "/interest", cookie: "neo_interest_signin", table: "item_interest_challenges", verify: verifyInterestChallenge },
} as const;

type Held = { id: string; started: number; phone: string; next: string };

const mac = (context: Context, data: string) => createHmac("sha256", context.secret)
  .update(JSON.stringify(["whatsapp-browser", context.purpose, context.route.tenantId, context.route.routeId, data]))
  .digest("base64url");

/** The challenge this browser started, if its cookie is one we signed for this purpose and route. */
function held(context: Context): { value: string; held: Held } | undefined {
  const name = FLOW[context.purpose].cookie;
  const value = context.request.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
  const [data, signature, ...rest] = value?.split(".") ?? [];
  if (!data || !signature || rest.length) return;
  const expected = Buffer.from(mac(context, data));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return;
  return { value: value!, held: JSON.parse(Buffer.from(data, "base64url").toString()) as Held };
}

const setCookie = (context: Context, value: string, seconds: number) =>
  `${FLOW[context.purpose].cookie}=${value}; HttpOnly; Secure; SameSite=Lax; Path=${FLOW[context.purpose].path}; Max-Age=${seconds}`;

function waitingPage(context: Context, number: string, request: string, cookie?: string): PageResponse {
  const text = "Sign in to Neo: " + request;
  return context.page(200, "Confirm in WhatsApp", `<h1>Confirm in WhatsApp</h1>
    <p>Send the message below to Neo from the number you entered. Neo replies with a link. Open it in this browser.</p>
    <p><a class="primary submit" href="https://wa.me/${number.replace(/\D/g, "")}?text=${encodeURIComponent(text)}">Open WhatsApp</a></p>
    <p><code>${text}</code></p>
    <p>No reply within a minute? Send “hello” to Neo first, then start again here.</p>`, cookie);
}

/** Prepares a request and sends nothing, so the page is the same for every number. */
export async function startWhatsAppSignIn(context: Context, input: {
  whatsApp: WhatsAppSignIn; phoneNumber: string; next: string; allows?(phone: string): boolean;
}): Promise<PageResponse | "invalid_phone_number" | "challenge_rate_limited"> {
  let phone: string;
  try { phone = normalizeNigerianWhatsAppPhone(input.phoneNumber); } catch { return "invalid_phone_number"; }
  // No account lookup, message or quota charge until a matching signed inbound.
  const phoneProof = signInPhoneProof(context.secret, phone);
  const current = held(context)?.held;
  const now = Date.now();
  // Check only this browser's signed draft. A phone-wide lookup would expose other browsers' activity.
  const reuse = current?.phone === phoneProof && current.next === input.next
    && now >= current.started && now - current.started < REQUEST_SECONDS * 1000
    && (now - current.started < RESEND_WINDOW_MS || !await context.db.queryOne(
      `SELECT 1 FROM ${FLOW[context.purpose].table} WHERE id = $1 AND created_at <= $2`,
      [current.id, new Date(now - RESEND_WINDOW_MS).toISOString()]));
  const start = reuse ? current : { id: randomUUID(), started: now, phone: phoneProof, next: input.next };
  const binding = input.allows && !input.allows(phone) ? randomUUID() : phoneProof;
  const request = signInRequest(context.secret, context.route, context.purpose, binding, start.id, start.started);
  if (reuse) return waitingPage(context, input.whatsApp.number, request);
  const data = Buffer.from(JSON.stringify(start)).toString("base64url");
  return waitingPage(context, input.whatsApp.number, request,
    setCookie(context, `${data}.${mac(context, data)}`, REQUEST_SECONDS));
}

/** GET signs nobody in. The link's secret stays in the address fragment, which the server never receives. */
export async function continueWhatsAppSignIn(context: Context, input: {
  method: "GET" | "POST"; origin: string; previousToken?: string;
}): Promise<PageResponse | { token: string; next: string }> {
  const { path } = FLOW[context.purpose];
  const browser = held(context);
  const again = (status: number, message: string) => context.page(status, "Sign in not completed",
    `<script>if(location.hash)history.replaceState(null,"",location.pathname)</script><h1>Sign in not completed</h1><p role="alert">${message}</p><p><a href="${path}">Start again</a></p>`);
  if (!browser) return again(403, "Open the link in the same browser where you asked to sign in, or start again.");
  const csrf = neoProgrammeFormProof(context.secret, ["whatsapp-continue", browser.value]);
  if (input.method === "GET") {
    return context.page(200, "Finish signing in", `<h1>Finish signing in</h1>
      <form method="post" action="${path}/continue" autocomplete="off">
      <input type="hidden" name="csrf" value="${maskNeoWebCsrf(csrf)}"><input type="hidden" name="link">
      <button class="primary submit" type="submit">Sign in</button></form>
      <script>if(location.hash.length>1){document.querySelector('input[name=link]').value=location.hash.slice(1);
      history.replaceState(null,"",location.pathname)}</script>`);
  }
  const { fetchSite, origin } = context.request;
  if (fetchSite ? fetchSite !== "same-origin" : origin !== input.origin) return again(403, "This page expired.");
  const read = readNeoProgrammeForm(context.request, csrf);
  if ("error" in read || [...read.form.keys()].join() !== "csrf,link") return again(403, "This page expired.");
  const [id, secret, ...rest] = read.form.get("link")!.split(".");
  if (id !== browser.held.id || !secret || rest.length) {
    return again(400, "That link is not for this browser. Open the newest link again, or start again.");
  }
  const session = await FLOW[context.purpose].verify(context.db, { route: context.route, secret: context.secret,
    challengeId: id, code: secret, previousToken: input.previousToken });
  if (!session) return again(400, "That link has been used or has expired.");
  return { token: session.token, next: browser.held.next };
}
