import { continueWhatsAppSignIn, startWhatsAppSignIn, type WhatsAppSignIn } from "./whatsapp-sign-in-pages";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  interestInbox, interestSafety, itemDecision, readInterestListing, readItemInterest, verifyItemContact,
  type InterestChoice, type InterestLink, type MockContactVerifier,
} from "../commerce/item-interest";
import {
  issueInterestChallenge, verifyInterestChallenge, revokeInterestSession, OWNER_SESSION_TTL_MS,
  OwnerSessionError, resolveOwnerRoute,
} from "../commerce/owner-session";
import type { PublicPersonalItem } from "../commerce/personal-items";
import type { AppDatabase } from "../shared/db";
import type { RuntimeEnv } from "../shared/env";
import { maskNeoWebCsrf } from "./neo-web-csrf";
import { neoProgrammeFormProof, readNeoProgrammeForm } from "./neo-programme-session";
import type { OwnerSessionComposition } from "./owner-publication";
import type { PageRequest, PageResponse } from "./personal-item-pages";

export type InterestSite = Pick<OwnerSessionComposition, "delivery" | "routes"> & {
  links?: Omit<InterestLink, "alias">;
  mock?: MockContactVerifier;
  staging?: { allows(phone: string): boolean; simulatedQuotes?: true };
  /** Local and test only: serves the test delivery pages at /interest/delivery. */
  testDelivery?: boolean;
  /** Set where no code template is available: sign-in is confirmed by the person's own WhatsApp message. */
  whatsApp?: WhatsAppSignIn;
};

const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" };
const escape = (v: string) => v.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const money = (kobo: number) => `₦${Math.floor(kobo / 100).toLocaleString("en-NG")}.${String(kobo % 100).padStart(2, "0")}`;
const id = /^[0-9a-f-]{36}$/;
const inbox = '<a href="/interest">Back to conversations</a>';
const terms = "<p>This starts a discussion. No payment, order or reservation is made.</p>";
const price = '<label>Offer in naira<input name="amount" required inputmode="decimal" maxlength="17" placeholder="320000"></label>';
const labels = {
  create: "Ask to connect", counter: "Counteroffer", accept: "Agree to discuss", decline: "Decline",
  end: "End conversation", share: "Share contact details", revoke: "Revoke contact access",
  block: "Block this person", unblock: "Unblock this person", report: "Report privately", outcome: "Save private outcome",
};
type Target = { alias: string; version: number };
type State =
  | { action: "start"; target?: Target; findAnother?: true }
  | { action: "verify"; target?: Target; findAnother?: true; challenge: string }
  | { action: "signout" }
  | { action: "contact"; exchangeId: string }
  | { action: "create"; target: Target; offer: boolean; amountKobo?: number; receipt?: string }
  | { action: Exclude<InterestChoice["action"], "create">; exchangeId: string; amountKobo?: number; reason?: string; outcome?: string; receipt?: string };

function summary(item: PublicPersonalItem) {
  return `<h2>${escape(item.name)}</h2><p>${money(item.priceKobo)} · ${escape(item.condition)} · ${escape(item.area)} · ${escape(item.fulfilment)}</p>
    <p>Known faults · ${escape(item.faults.join(", ") || "None listed")}</p>`;
}

function cookie(name: string, value: string, seconds: number) {
  return `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/interest; Max-Age=${seconds}`;
}

export function interestServes(env: RuntimeEnv, site: InterestSite): boolean {
  if (!env.AUTH_SESSION_SECRET?.trim()) return false;
  if (env.APP_ENV === "local" || env.APP_ENV === "test") return env.MOCK_WHATSAPP_PROVIDER && !site.staging;
  if (env.APP_ENV !== "staging" || env.STAGING_PERSONAL_ITEMS_ENABLED !== true
    || env.MOCK_WHATSAPP_PROVIDER !== false || !site.staging || site.mock || !URL.canParse(env.APP_URL)) return false;
  const url = new URL(env.APP_URL);
  return url.protocol === "https:" && !url.username && !url.password;
}

export async function interestResponse(db: AppDatabase, env: RuntimeEnv, method: string | undefined, query: URLSearchParams,
  site: InterestSite, request: PageRequest, shell: (title: string, body: string) => string, origin: string, findAnother?: true,
  continuing?: true): Promise<PageResponse | undefined> {
  const secret = env.AUTH_SESSION_SECRET;
  if (!secret || !interestServes(env, site) || (site.staging && new URL(env.APP_URL).origin !== origin)) return;
  const route = await resolveOwnerRoute(db, site.routes, env.APP_ENV);
  if (!route) return;
  function read(name: string) {
    const matches = request.cookie?.split(";").map(s => s.trim()).filter(s => s.startsWith(name + "="));
    const value = matches?.length === 1 && matches[0].slice(name.length + 1);
    return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : "";
  }
  const token = read("neo_interest");
  const session = { route, token };
  const nonce = read("neo_interest_nonce") || randomBytes(32).toString("base64url");
  const page = (title: string, body: string, status = 200, extra: Record<string, string> = {}): PageResponse => ({
    status, headers: { ...headers, ...extra }, contentType: "text/html; charset=utf-8",
    body: shell(title, `<style>
      .interest {max-width:620px;margin:auto;padding:26px 18px;display:grid;gap:18px;overflow-wrap:anywhere}
      .interest h1 {font-size:32px;letter-spacing:-.035em}.interest h2 {font-size:21px}
      .interest section {background:white;border:1px solid var(--line);border-radius:16px;padding:18px;display:grid;gap:14px}
      .interest form,.interest label,.interest details[open] {display:grid;gap:10px}
      .interest input,.interest select {padding:12px;width:100%;min-width:0;border:1px solid var(--line);border-radius:8px;font:inherit}
      .interest button {width:100%;margin:0}.interest a,.interest summary {color:var(--trust);font-weight:650;cursor:pointer}
      .interest p {line-height:1.5;margin:0}.interest form,.interest section {min-width:0}
    </style><main class="interest"><p class="eyebrow">Private conversations</p><h1>${title}</h1>${body}</main>
    <script>addEventListener("pagehide",()=>document.querySelector(".interest")?.replaceChildren());
    addEventListener("pageshow",e=>{if(e.persisted)location.replace("/interest")})</script>`),
  });
  const deny = () => page("Unavailable", inbox, 404);
  const whatsApp: Parameters<typeof startWhatsAppSignIn>[0] = { db, secret, route, purpose: "item_interest", request,
    page: (status, _title, content, held) => page("Private sign-in", `<section>${content.replace(/<h1>.*?<\/h1>/, "")}</section>`,
      status, held ? { "Set-Cookie": held } : {}) };
  // A staging allowlist can shrink after a challenge or a session was issued.
  if (site.staging && token) {
    const signed = await db.queryOne<{ canonical_phone: string }>(
      "SELECT canonical_phone FROM item_interest_sessions WHERE tenant_id=$1 AND route_id=$2 AND token_digest=$3 AND revoked_at IS NULL AND expires_at>clock_timestamp()",
      [route.tenantId, route.routeId, createHash("sha256").update(token).digest("hex")]);
    if (signed && !site.staging.allows(signed.canonical_phone)) return deny();
  }
  const redirect = (location: string, setCookie?: string): PageResponse => ({
    status: 303, body: "", contentType: "text/plain; charset=utf-8",
    headers: { ...headers, Location: location, ...(setCookie && { "Set-Cookie": setCookie }) },
  });
  const proof = (state: string, login: boolean) => neoProgrammeFormProof(secret,
    ["item-interest", route.tenantId, route.routeId, login ? "login" : "session", login ? nonce : token, state]);
  const form = (state: State, label: string, fields = "") => {
    const data = Buffer.from(JSON.stringify(state)).toString("base64url");
    const login = state.action === "start" || state.action === "verify";
    return `<form method="post" action="/interest" autocomplete="off">
      <input type="hidden" name="state" value="${data}"><input type="hidden" name="csrf" value="${maskNeoWebCsrf(proof(data, login))}">
      ${fields}<button class="primary" type="submit">${label}</button></form>`;
  };
  const signIn = (target?: Target) => page(findAnother ? "Sign in to find another item" : "Sign in to connect", `<p>Use your Neo WhatsApp number. It stays private.</p>
    <section>${form({ action: "start", target, findAnother }, site.whatsApp ? "Continue with WhatsApp" : "Get a code", '<label>WhatsApp number<input name="phone" type="tel" required maxlength="32"></label>')}</section>`,
    200, { "Set-Cookie": cookie("neo_interest_nonce", nonce, 3600) });
  // Only the server can request this handoff. Never carry a destination or search terms.
  if (findAnother) return method === "GET" && !query.size ? signIn() : deny();
  if (continuing) {
    if (!site.whatsApp || (method !== "GET" && method !== "POST") || query.size) return deny();
    const done = await continueWhatsAppSignIn(whatsApp, { method, origin, previousToken: token || undefined });
    if ("status" in done) return done;
    return redirect("/interest" + done.next, cookie("neo_interest", done.token, OWNER_SESSION_TTL_MS / 1000));
  }
  const linkFor = (target: Target) => site.links && { ...site.links, alias: target.alias };
  if (method === "GET") {
    const alias = query.get("alias");
    const version = query.get("version");
    const exchangeId = query.get("conversation");
    const after = query.get("after");
    if (alias !== null) {
      if (query.size !== 2 || !/^[a-f0-9]{32}$/.test(alias) || !version || !/^[1-9]\d{0,8}$/.test(version) || !site.links) return deny();
      const target = { alias, version: Number(version) };
      if (!token) return signIn(target);
      const item = await readInterestListing(db, session, linkFor(target)!, target.version);
      if (!item) return deny();
      return page("Contact the owner", `<section>${summary(item)}${terms}
        <p>The owner sees your request and any price you offer. Your number stays private.</p>
        ${form({ action: "create", target, offer: false }, labels.create)}
        ${item.acceptsOffers ? form({ action: "create", target, offer: true }, "Make an offer", price) : ""}</section>${inbox}`);
    }
    if (exchangeId !== null) {
      if (query.size !== 1 || !id.test(exchangeId)) return deny();
      const row = await readItemInterest(db, session, exchangeId, site.mock);
      const button = (action: Exclude<InterestChoice["action"], "create">, fields = "") =>
        form({ action, exchangeId }, labels[action], fields);
      const report = button("report", '<label>Reason<select name="reason"><option value="fraud">Fraud</option><option value="abuse">Abuse</option><option value="unsafe">Unsafe</option><option value="misleading">Misleading</option></select></label>');
      if (!row?.item) {
        const safety = await interestSafety(db, session, exchangeId);
        if (!safety) return deny();
        return page("Conversation unavailable", `<section>${report}${button(safety.canUnblock ? "unblock" : "block")}
          ${safety.canRevoke ? button("revoke") : ""}</section>${inbox}`);
      }
      const reply = row.recipient ? `${button("accept")}${row.item.acceptsOffers && row.revision < 5 ? button("counter", price) : ""}${button("decline")}`
        : "<p>Waiting for a reply.</p>";
      const contacts = !site.mock ? `<p>Contact sharing is unavailable.</p>${row.verified ? button("revoke") : ""}` : `<section><h2>Contact details</h2>
        ${row.contact ? `<p>Approved contact · ${escape(row.contact)}</p>` : row.readyToShare ? button("share")
          : row.verified ? "<p>Waiting for the other person.</p>" : "<p>Both people must verify and approve before either contact is shown.</p>"}
        ${row.verified ? button("revoke") : ""}
        <details><summary>${row.verified ? "Change contact" : "Verify a contact"}</summary>
        <p>Changing your contact removes both approvals.</p>
        ${form({ action: "contact", exchangeId }, "Verify contact", '<label>Contact number with country code<input type="tel" required name="contact"></label><label>Test code<input required name="code" inputmode="numeric"></label>')}</details></section>`;
      const quote = site.staging?.simulatedQuotes && row.state === "accepted" && row.amountKobo && row.item.fulfilment !== "pickup"
        ? `<section><a href="/interest/delivery?conversation=${exchangeId}">Simulate delivery quote</a>
          <p>Test only. No payment or courier booking.</p></section>` : "";
      return page("Conversation", `<section>${summary(row.item)}<p>Reference · ${exchangeId.slice(0, 8)}</p>
        <p>${row.amountKobo ? "Proposed price · " + money(row.amountKobo) : "Request to connect"}</p>${terms}
        ${row.state === "pending" ? reply : "<p>You both agreed to discuss.</p>"}</section>${quote}${row.state === "accepted" ? contacts : ""}
        <section><details><summary>Outcome and safety</summary>
        ${button("outcome", `<label>Private outcome<select name="outcome">${row.owner ? '<option value="sold">Sold</option>' : '<option value="bought">Bought</option>'}<option value="no_deal">No deal</option></select></label>`)}
        ${report}
        ${button("block")}${button("end")}</details></section>${inbox}`);
    }
    if (query.size && (query.size !== 1 || !after || !id.test(after))) return deny();
    const result = token && await interestInbox(db, session, after ?? undefined);
    if (!result) return signIn();
    return page("Your conversations", `${result.entries.map(e => `<section><a href="/interest?conversation=${e.exchangeId}">${escape(e.item!.name)} · ${e.exchangeId.slice(0, 8)}</a>
      <p>${e.state === "accepted" ? "Agreed to discuss" : e.recipient ? "Your turn" : "Waiting for a reply"}</p></section>`).join("") || "<p>No current conversations on this page.</p>"}
      ${result.nextCursor ? `<a href="/interest?after=${result.nextCursor}">Next</a>` : ""}
      ${form({ action: "signout" }, "Sign out")}`);
  }
  if (method !== "POST" || query.size || !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(request.contentType ?? "")
    || Buffer.byteLength(request.body) > 8192 || (request.fetchSite ? request.fetchSite !== "same-origin" : request.origin !== origin)) return deny();
  const data = new URLSearchParams(request.body).get("state");
  if (!data || !/^[a-zA-Z0-9_-]+$/.test(data)) return deny();
  // Parse only a state we signed. Login and private operations use separate bindings.
  const login = readNeoProgrammeForm(request, proof(data, true));
  const checked = "error" in login && token ? readNeoProgrammeForm(request, proof(data, false)) : login;
  if ("error" in checked) return deny();
  const state: State = JSON.parse(Buffer.from(data, "base64url").toString());
  const fields = checked.form;
  const exact = (...names: string[]) => fields.size === names.length + 2 &&
    ["state", "csrf", ...names].every(key => fields.getAll(key).length === 1);
  if (state.action === "start" || state.action === "verify") {
    if ("error" in login) return deny();
    if (state.action === "start" && site.whatsApp) {
      if (!exact("phone")) return deny();
      const next = state.findAnother ? "/find-another" : state.target ? `?alias=${state.target.alias}&version=${state.target.version}` : "";
      const started = await startWhatsAppSignIn(whatsApp,
        { whatsApp: site.whatsApp, phoneNumber: fields.get("phone")!, next, allows: site.staging?.allows });
      return typeof started !== "string" ? started : page("Check your number", `<p>Check the number or wait a few minutes and try again.</p>${inbox}`,
        started === "invalid_phone_number" ? 400 : 429);
    }
    // One way in at a time: where WhatsApp confirms sign-in, no typed code is accepted.
    if (site.whatsApp) return deny();
    if (state.action === "start") {
      if (!exact("phone")) return deny();
      let allowed = true;
      if (site.staging) {
        let phone: string;
        try { phone = normalizeNigerianWhatsAppPhone(fields.get("phone")!); } catch { return deny(); }
        allowed = site.staging.allows(phone);
      }
      let challengeId: string | undefined;
      try {
        if (allowed) ({ challengeId } = await issueInterestChallenge(db, { route, secret, delivery: site.delivery, phoneNumber: fields.get("phone")! }));
      } catch (error) {
        if (!(error instanceof OwnerSessionError)) throw error;
        if (!site.staging || error.code !== "challenge_rate_limited") {
          return page("Check your number", `<p>Check the number or wait a few minutes and try again.</p>${inbox}`, 400);
        }
      }
      // Give unlisted and rate-limited numbers the same form without issuing another code.
      return page("Enter your code", `<p>If this number has a Neo account, its code lasts 10 minutes.</p><section>
        ${form({ action: "verify", challenge: challengeId ?? randomUUID(), target: state.target, findAnother: state.findAnother }, "Sign in",
          '<label>6-digit code<input name="code" required inputmode="numeric" pattern="[0-9]{6}"></label>')}</section>`);
    }
    if (!exact("code")) return deny();
    if (site.staging) {
      const user = await db.queryOne<{ phone_number: string }>(
        `SELECT u.phone_number FROM item_interest_challenges c JOIN users u ON u.id=c.user_id
         WHERE c.id=$1 AND c.tenant_id=$2 AND c.route_id=$3`, [state.challenge, route.tenantId, route.routeId]);
      if (!user || !site.staging.allows(user.phone_number)) return deny();
    }
    const signed = await verifyInterestChallenge(db, { route, secret, challengeId: state.challenge, code: fields.get("code")!, previousToken: token });
    if (!signed) return deny();
    const next = state.findAnother ? "/find-another" : state.target ? `?alias=${state.target.alias}&version=${state.target.version}` : "";
    return redirect("/interest" + next, cookie("neo_interest", signed.token, OWNER_SESSION_TTL_MS / 1000));
  }
  if (!token || !("error" in login)) return deny();
  if (state.action === "signout") {
    if (!exact()) return deny();
    await revokeInterestSession(db, { token });
    return redirect("/interest", cookie("neo_interest", "", 0));
  }
  if (state.action === "contact") {
    if (!exact("contact", "code") || !await verifyItemContact(db, session, state.exchangeId, fields.get("contact")!, fields.get("code")!, site.mock)) return deny();
    return redirect("/interest?conversation=" + state.exchangeId);
  }
  const amount = state.action === "counter" || (state.action === "create" && state.offer);
  if (state.receipt) {
    if (!exact()) return deny();
  } else if (amount) {
    const value = fields.get("amount") ?? "";
    if (!exact("amount") || !/^\d{1,14}(?:\.\d{1,2})?$/.test(value)) return deny();
    const [whole, fraction = ""] = value.split(".");
    state.amountKobo = Number(whole + fraction.padEnd(2, "0"));
  } else if (state.action === "report") {
    if (!exact("reason")) return deny();
    state.reason = fields.get("reason")!;
  } else if (state.action === "outcome") {
    if (!exact("outcome")) return deny();
    state.outcome = fields.get("outcome")!;
  } else if (!exact()) return deny();
  let choice: InterestChoice;
  let link: InterestLink | undefined;
  if (state.action === "create") {
    link = linkFor(state.target);
    if (!link) return deny();
    const item = await readInterestListing(db, session, link, state.target.version);
    if (!item) return deny();
    choice = { action: "create", version: item.version, reference: item.reference, amountKobo: state.amountKobo };
  } else {
    const { receipt, ...decision } = state;
    choice = decision;
  }
  const result = await itemDecision(db, session, choice, state.receipt, site.mock, link);
  if (!result) return deny();
  if (result.status === "existing") return redirect("/interest?conversation=" + result.exchangeId);
  if (result.status === "recorded") {
    return page("Decision saved", (state.action === "block" ? form({ action: "unblock", exchangeId: state.exchangeId }, labels.unblock) : "") + inbox);
  }
  const note = state.action === "report" ? `Private report · ${escape(state.reason!)}. The other person will not receive it.`
    : state.action === "outcome" ? `${escape(state.outcome!.replace("_", " "))}. This does not change the listing.`
    : state.action === "share" ? `You will share ${escape(result.contact!)} with the other person in this conversation once you both agree. They may keep it after you revoke access.`
    : state.action === "block" ? "This ends all conversations between you and this person."
    : state.action === "revoke" ? "Both contact approvals will be removed."
    : state.action === "end" || state.action === "decline" ? "This closes the conversation."
    : state.action === "unblock" ? "Closed conversations stay closed." : "";
  return page("Review your decision", `<section><h2>${labels[state.action]}</h2>
    ${result.itemName ? `<p>${escape(result.itemName)}</p>` : ""}
    ${state.action !== "create" ? `<p>Reference · ${state.exchangeId.slice(0, 8)}</p>` : ""}
    ${result.amountKobo ? `<p>Proposed price · ${money(result.amountKobo)}</p>` : ""}
    ${note ? `<p>${note}</p>` : terms}
    ${form({ ...state, receipt: result.token }, "Confirm")}</section>${inbox}`);
}
