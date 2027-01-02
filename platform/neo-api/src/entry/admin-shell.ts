/**
 * The one layout, navigation and component set for every Neo admin page. A page supplies its
 * content; nothing under /admin writes its own document, colours or type.
 */
import type { AdminSessionContext } from "../commerce/admin-auth";
import type { UserRole } from "../shared/domain";
import { TYPOGRAPHY_CSS } from "../shared/typography";

export type AdminViewer = AdminSessionContext & {
  /** True where this deployment serves the personal item review pages. */
  personalItems?: boolean;
  /** Session-bound form token. */
  csrfToken?: string;
};

const EVERYONE: readonly UserRole[] = ["super_admin", "ops_admin", "support_admin"];
const OPS: readonly UserRole[] = ["super_admin", "ops_admin"];
const SUPER: readonly UserRole[] = ["super_admin"];

type NavItem = { key: string; href: string; label: string; roles: readonly UserRole[]; personalItems?: boolean };

/** Order and roles follow the route gates; a role is never offered a page that refuses it. */
const NAV: Array<{ group: string; items: NavItem[] }> = [
  { group: "", items: [{ key: "overview", href: "/admin", label: "Overview", roles: EVERYONE }] },
  {
    group: "Support and reviews",
    items: [
      { key: "support", href: "/admin/support", label: "Support", roles: EVERYONE },
      { key: "disputes", href: "/admin/disputes", label: "Order disputes", roles: EVERYONE },
      { key: "privacy", href: "/admin/privacy", label: "Privacy requests", roles: OPS },
      { key: "personal-items", href: "/admin/personal-items", label: "Personal item reviews", roles: SUPER, personalItems: true },
      { key: "personal-access", href: "/admin/personal-items/access", label: "Reviewer access", roles: SUPER, personalItems: true },
    ],
  },
  {
    group: "Payments and payouts",
    items: [
      { key: "reconciliation", href: "/admin/reconciliation", label: "Payments and receipts", roles: OPS },
      { key: "payout-verification", href: "/admin/payout-verification", label: "Payout accounts", roles: OPS },
      { key: "payout-execution", href: "/admin/payout-execution", label: "Payout transfers", roles: OPS },
      { key: "financial-reconciliation", href: "/admin/financial-reconciliation", label: "Settlement checks", roles: OPS },
      { key: "payment-adjustments", href: "/admin/payment-adjustments", label: "Refunds and chargebacks", roles: OPS },
    ],
  },
  {
    group: "Shops",
    items: [
      { key: "verification", href: "/admin/verification", label: "Shop verification", roles: OPS },
      { key: "risk", href: "/admin/risk", label: "Risk holds", roles: OPS },
    ],
  },
  {
    group: "System",
    items: [
      { key: "costs", href: "/admin/operating-costs", label: "Operating costs", roles: OPS },
      { key: "queues", href: "/admin/operations/queues", label: "System health", roles: OPS },
      { key: "conversation-quality", href: "/admin/conversation-quality", label: "Conversation quality", roles: OPS },
      { key: "conversation-traces", href: "/admin/conversation-traces", label: "Conversation history", roles: OPS },
      { key: "providers", href: "/admin/provider-registry", label: "Provider registry", roles: SUPER },
    ],
  },
];

const ROLE_LABEL: Partial<Record<UserRole, string>> = { super_admin: "Super admin", ops_admin: "Operations", support_admin: "Support" };

export function escapeAdmin(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

/** Keeps the country code and last four digits, which is enough to match a caller to a record. */
export function maskPhone(value: string): string {
  const compact = value.replace(/[^+\d]/g, "");
  if (compact.length < 8) return value;
  return `${compact.slice(0, compact.startsWith("+") ? 4 : 3)} ••• ${compact.slice(-4)}`;
}

function navHtml(viewer: AdminViewer, active: string): { links: string; current: string } {
  let current = "Menu";
  const links = NAV.map(({ group, items }) => {
    const allowed = items.filter((item) => item.roles.includes(viewer.role) && (item.roles !== SUPER || viewer.session.role === "super_admin") && (!item.personalItems || viewer.personalItems));
    if (!allowed.length) return "";
    return `${group ? `<p class="nav-group">${group}</p>` : ""}${allowed.map((item) => {
      if (item.key === active) current = item.label;
      return `<a href="${item.href}"${item.key === active ? ' aria-current="page"' : ""}>${item.label}</a>`;
    }).join("")}`;
  }).join("");
  return { links, current };
}

const TONES: Array<[string, RegExp]> = [
  ["bad", /fail|reject|suspend|block|held|critical|conflict|dead|revoked|unavailable|overdue/i],
  ["warn", /pending|open|reconcil|monitor|request|escalat|review|queued|assigned|processing|acknowledged|waiting|unverified|stale|out of date|cooling|retry/i],
  ["good", /verified|paid|confirmed|resolved|approved|completed|balanced|eligible|succeeded|available|delivered/i],
];
const tone = (label: string) => TONES.find(([, pattern]) => pattern.test(label))?.[0] ?? "plain";
/** A status reads by its words; the colour only repeats them. */
const toned = (body: string) => body.replace(/<span class="order-status">([^<]*)<\/span>/g, (_, label: string) => `<span class="order-status ${tone(label)}">${label}</span>`);

export type AdminPageOptions = {
  /** Browser tab title. */
  title: string;
  /** Page content; it starts with the page's own heading. */
  body: string;
  viewer?: AdminViewer;
  active?: string;
  /** False for a page whose content policy refuses scripts. */
  script?: boolean;
};

export function adminPage(options: AdminPageOptions): string {
  const { viewer, active = "" } = options;
  const nav = viewer ? navHtml(viewer, active) : undefined;
  const signOut = viewer?.csrfToken
    ? `<form method="post" action="/admin/sign-out"><input type="hidden" name="csrfToken" value="${escapeAdmin(viewer.csrfToken)}"><button class="link" type="submit">Sign out</button></form>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${escapeAdmin(options.title)} · Neo admin</title>
  <meta name="theme-color" content="#ffffff">
  <link rel="icon" type="image/png" href="/assets/brand/neo/neo-mark.png">
  <style>${TYPOGRAPHY_CSS}${ADMIN_CSS}</style>
</head>
<body class="neo-admin${viewer ? "" : " signed-out"}">
<a class="skip" href="#content">Skip to content</a>
<header class="topbar">
  <a class="brand" href="/admin"><img src="/assets/brand/neo/neo-mark.png" alt="" width="28" height="28"><span>Neo <small>Admin</small></span></a>
  ${nav ? `<button class="menu" type="button" popovertarget="admin-nav" aria-label="Menu, current page ${escapeAdmin(nav.current)}">☰ <span>${escapeAdmin(nav.current)}</span></button>
  <div class="who"><span>${escapeAdmin(viewer!.user.name ?? maskPhone(viewer!.user.phoneNumber))} · ${ROLE_LABEL[viewer!.role] ?? "Staff"}</span>${signOut}</div>` : ""}
</header>
${nav ? `<nav id="admin-nav" popover aria-label="Admin"><button class="close" type="button" popovertarget="admin-nav" popovertargetaction="hide">Close menu</button>${nav.links}</nav>` : ""}
<main id="content">
${toned(options.body)}
</main>
${nav && options.script !== false ? `<script>${ADMIN_SCRIPT}</script>` : ""}
</body>
</html>`;
}

// Without it every page still works: this stops a second submit and keeps keyboard focus inside the open phone menu.
const ADMIN_SCRIPT = `document.addEventListener("submit",function(e){var f=e.target;if(f.method!=="post")return;if(f.dataset.sent){e.preventDefault();return}f.dataset.sent="1"});
window.addEventListener("pageshow",function(){document.querySelectorAll("form[data-sent]").forEach(function(f){delete f.dataset.sent})});
var nav=document.getElementById("admin-nav");nav.addEventListener("toggle",function(e){var open=e.newState==="open";
document.querySelectorAll(".topbar,main,.skip").forEach(function(x){x.inert=open});
(open?nav.querySelector(".close"):document.querySelector(".menu")).focus()});`;

/** A browser asks for HTML; a zero weight refuses it. */
export const prefersHtml = (accept: string | undefined) => /text\/html(?![^,]*;\s*q=0(\.0*)?\s*(,|;|$))/.test(accept ?? "");

/** What staff read after an action. Only these keys can be shown, so a link cannot inject a message. */
const DONE: Record<string, string> = {
  "shop-approve": "Shop approved. A WhatsApp update to the shop was queued.",
  "shop-reject": "Shop verification rejected. A WhatsApp update to the shop was queued.",
  "shop-suspend": "Shop suspended. A WhatsApp update to the shop was queued.",
  "payout-account": "Payout account decision recorded.",
  "transfer-poll": "Transfer status checked. The latest evidence is shown below.",
  "transfer-reopen": "Payout returned to the normal checks. No money was sent.",
  "transfer-paid": "Transfer recorded as paid.",
  "transfer-failed": "Transfer recorded as failed.",
  "balance": "Provider balance checked.",
  "case-acknowledge": "Case acknowledged.",
  "case-resolve": "Case resolved.",
  "refund-poll": "Refund status checked.",
  "refund-queued": "Refund queued for the payment provider. It is not complete until the provider confirms it.",
  "payment": "Decision recorded.",
  "dispute": "Dispute updated. Messages to the buyer and the shop were queued.",
  "privacy": "Privacy request updated. Its current state is shown below.",
  "support-assign": "The case is assigned to you.",
  "support-resume": "Case closed.",
};

export function adminDoneMessage(code: string | null | undefined): string {
  const message = code ? DONE[code] : undefined;
  return message ? `<p class="success" role="status">${message}</p>` : "";
}

const words = (key: string) => {
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

/** A readable view of a diagnostic record, for tools whose source of truth is JSON. Nothing is invented. */
const lagos = new Intl.DateTimeFormat("en-NG", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos" });
/** Codes as words, instants in Lagos time and millisecond ages as durations. */
function plain(value: unknown, name: string): string {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number" && /ms$/i.test(name)) return value < 60_000 ? `${Math.round(value / 1000)} seconds` : value < 3_600_000 ? `${Math.round(value / 60_000)} minutes` : `${Math.round(value / 3_600_000)} hours`;
  const text = String(value);
  if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(text)) return `${lagos.format(new Date(text))} (Lagos)`;
  return /^[a-z]+(_[a-z]+)+$/.test(text) ? words(text) : text;
}

export function adminData(value: unknown, name = ""): string {
  if (value === null || value === undefined) return `<span class="muted">Not available</span>`;
  if (Array.isArray(value)) {
    if (!value.length) return `<span class="muted">None</span>`;
    if (!value.every((row) => row && typeof row === "object" && !Array.isArray(row))) return `<ul>${value.map((row) => `<li>${adminData(row, name)}</li>`).join("")}</ul>`;
    const columns = [...new Set(value.flatMap((row) => Object.keys(row as object)))];
    return `<div class="table-wrap" tabindex="0" role="region" aria-label="Table"><table><thead><tr>${columns.map((column) => `<th scope="col">${escapeAdmin(words(column.replace(/Ms$/, "")))}</th>`).join("")}</tr></thead>
      <tbody>${value.map((row) => `<tr>${columns.map((column) => `<td>${adminData((row as Record<string, unknown>)[column], column)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  }
  if (typeof value === "object") {
    return `<dl class="facts">${Object.entries(value).map(([key, entry]) => `<div><dt>${escapeAdmin(words(key.replace(/Ms$/, "")))}</dt><dd>${adminData(entry, key)}</dd></div>`).join("")}</dl>`;
  }
  return escapeAdmin(plain(value, name));
}

export type AdminReview = {
  viewer: AdminViewer;
  active: string;
  heading: string;
  /** Exactly what is about to happen, in plain words. */
  effect: string;
  action: string;
  /** Everything the confirmed request must repeat. */
  fields: URLSearchParams;
  confirm: string;
  danger?: boolean;
  /** Signed by the server; the action runs only with it. */
  confirmation: string;
  /** An earlier confirmation no longer matched. */
  outdated?: boolean;
};

/** Fields staff recognise, in the order they are listed on the review page. */
const REVIEW_LABELS: Record<string, string> = {
  note: "Note", notes: "Notes", reason: "Reason", resolution: "Resolution note", merchantResponse: "Seller response",
  paymentId: "Payment", amount: "Refund amount (NGN)", merchantAmount: "Merchant share", creatorAmount: "Creator share",
  courierAmount: "Courier share", neoAmount: "Neo share", providerReference: "Provider reference",
};

/** The second step for a consequential action. Nothing changes until this form is posted. */
export function adminReviewPage(review: AdminReview): string {
  const hidden = [...review.fields]
    .filter(([name]) => name !== "csrfToken" && name !== "confirmation")
    .map(([name, value]) => `<input type="hidden" name="${escapeAdmin(name)}" value="${escapeAdmin(value)}">`).join("");
  const shown = Object.entries(REVIEW_LABELS)
    .filter(([name]) => review.fields.get(name)?.trim())
    .map(([name, label]) => `<div><dt>${label}</dt><dd>${escapeAdmin(review.fields.get(name)!.trim())}</dd></div>`).join("");
  return adminPage({
    title: review.heading, viewer: review.viewer, active: review.active,
    body: `<header class="page-head"><h1>${escapeAdmin(review.heading)}</h1></header>
<section class="seller-panel review">
  ${review.outdated ? `<p class="error" role="alert">The record changed since that review, or the review expired. Check it again before confirming.</p>` : ""}
  <p>${escapeAdmin(review.effect)}</p>
  ${shown ? `<dl>${shown}</dl>` : ""}
  <form method="post" action="${escapeAdmin(review.action)}">
    <input type="hidden" name="csrfToken" value="${escapeAdmin(review.viewer.csrfToken ?? "")}">${hidden}<input type="hidden" name="confirmation" value="${escapeAdmin(review.confirmation)}">
    <div class="actions"><button class="${review.danger ? "danger" : "primary"}" type="submit">${escapeAdmin(review.confirm)}</button><a class="secondary button" href="${escapeAdmin(review.action)}">Cancel</a></div>
  </form>
</section>`,
  });
}

/**
 * Puts what staff typed back into the form they submitted after a failed action. The form is the one
 * whose hidden record fields all match the request, so no other record on the page is filled in.
 */
export function refillForm(html: string, submitted: URLSearchParams): string {
  return html.replace(/<form\b[^>]*method="post"[\s\S]*?<\/form>/g, (form) => {
    const hidden = [...form.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)]
      .filter(([, name]) => name !== "csrfToken" && name !== "csrf");
    if (hidden.some(([, name, value]) => escapeAdmin(submitted.get(name!) ?? "") !== value)) return form;
    return form
      .replace(/<textarea\b([^>]*\bname="([^"]+)"[^>]*)>[\s\S]*?<\/textarea>/g, (field, attributes: string, name: string) =>
        submitted.has(name) ? `<textarea${attributes}>${escapeAdmin(submitted.get(name)!)}</textarea>` : field)
      .replace(/<input\b(?![^>]*type="(?:hidden|checkbox|radio|submit)")([^>]*\bname="([^"]+)"[^>]*)>/g, (field, attributes: string, name: string) =>
        submitted.has(name) ? `<input${attributes.replace(/\svalue="[^"]*"/, "")} value="${escapeAdmin(submitted.get(name)!)}">` : field)
      .replace(/<input type="checkbox" name="([^"]+)" value="([^"]*)"/g, (field, name: string, value: string) =>
        escapeAdmin(submitted.get(name) ?? "") === value ? `${field} checked` : field)
      .replace(/<select\b[^>]*\bname="([^"]+)"[\s\S]*?<\/select>/g, (field, name: string) =>
        submitted.has(name) ? field.replace(/\sselected/g, "").replace(`value="${escapeAdmin(submitted.get(name)!)}"`, (match) => `${match} selected`) : field);
  });
}

const ADMIN_CSS = `
:root{color-scheme:light;--ink:#1d1d1f;--muted:#5f6561;--line:#e3e6e4;--paper:#f7f8f7;--panel:#fff;--accent:#176b45;--accent-soft:#eaf4ee;--danger:#a3261b;--danger-soft:#fdf0ee;--warn:#8a5200;--radius:10px}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-padding-top:76px}
body{margin:0;background:var(--paper);color:var(--ink);font:400 .9375rem/1.5 var(--neo-font-sans);display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:auto 1fr}
h1,h2,h3,p,dl,dd,pre,figure,form{margin:0}
h1{font-size:clamp(1.5rem,1.3rem + .8vw,1.875rem);line-height:1.2;letter-spacing:var(--neo-tracking-heading);font-weight:600}
h2{font-size:1.1875rem;line-height:1.3;letter-spacing:var(--neo-tracking-heading);font-weight:600}
h3{font-size:1.0625rem;line-height:1.35;font-weight:600}
strong,b,th,legend{font-weight:600}
h1,h2,h3,p,li,dd,td,th,a,strong,span,summary,legend,label{overflow-wrap:anywhere}
a{color:var(--accent);text-underline-offset:2px}
:focus-visible{outline:3px solid #11858a;outline-offset:2px}
.skip{position:absolute;left:-999px}.skip:focus{left:8px;top:8px;z-index:20;background:var(--panel);padding:10px}
.topbar{display:flex;align-items:center;gap:12px;padding:8px 16px;background:var(--panel);border-bottom:1px solid var(--line);min-width:0}
.brand{display:inline-flex;flex:none;align-items:center;gap:8px;min-height:44px;color:var(--ink);text-decoration:none;font-weight:600;font-size:1.0625rem}
.brand small{font-weight:400;color:var(--muted);font-size:.9375rem}
.who{margin-left:auto;white-space:nowrap;display:flex;align-items:center;gap:12px;color:var(--muted);font-size:.8125rem;min-width:0}
.who form{margin:0;flex:none}.who>span{min-width:0;overflow:hidden;text-overflow:ellipsis}
.menu{display:inline-flex;align-items:center;gap:8px;flex:0 1 auto;min-width:0}
.menu span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
nav[popover]{position:fixed;inset:0 auto 0 0;width:min(300px,86vw);height:100%;margin:0;padding:12px 10px 32px;border:0;border-right:1px solid var(--line);background:var(--panel);overflow-y:auto;box-shadow:0 0 40px rgb(0 0 0 / .18)}
nav[popover]::backdrop{background:rgb(0 0 0 / .35)}
.close{width:100%;margin-bottom:8px}
nav a{display:flex;align-items:center;min-height:44px;padding:8px 10px;border-radius:8px;color:var(--ink);text-decoration:none}
nav a:hover{background:var(--paper)}
nav a[aria-current="page"]{background:var(--accent-soft);color:var(--accent);font-weight:600}
.nav-group{margin:16px 10px 4px;color:var(--muted);font-size:.75rem;font-weight:600;text-transform:uppercase;letter-spacing:.05em}
main{width:100%;max-width:1200px;min-width:0;margin:0 auto;padding:20px 16px 48px}
main>*+*,.seller-main>*+*{margin-top:16px}
.seller-shell,.seller-main,.page-shell{min-width:0}
.page-head,.seller-topline{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:12px}
.seller-topline>div:first-child{min-width:min(100%,20rem);flex:1}
.eyebrow{color:var(--muted);font-size:.75rem;font-weight:600;text-transform:uppercase;letter-spacing:.05em;margin-bottom:4px}
.lede{margin-top:6px;color:var(--muted);max-width:68ch}
.seller-status{display:none}
.muted,.section-head p{color:var(--muted)}
.muted{margin-top:8px}
.seller-panel,.checkout-panel,.summary{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:16px;min-width:0}
.seller-panel>*+*,.checkout-panel>*+*,.seller-order-card>*+*{margin-top:12px}
.seller-panel .seller-panel{border-radius:8px}
.section-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:8px 16px}
.section-head>div{min-width:0;flex:1 1 14rem}
.seller-metrics{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(min(100%,8rem),1fr))}
.seller-metrics article{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:12px 14px;min-width:0}
.seller-metrics span{display:block;color:var(--muted);font-size:.8125rem}
.seller-metrics strong{display:block;margin-top:4px;font-size:1.375rem;font-variant-numeric:tabular-nums}
.seller-order-list{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}
.order-status{display:inline-block;border:1px solid var(--line);border-radius:999px;background:var(--paper);color:var(--muted);padding:3px 10px;font-size:.8125rem;font-weight:600}
.order-status.good{background:var(--accent-soft);border-color:#bfdccb;color:#11583a}.order-status.warn{background:#fff4e0;border-color:#e9c58a;color:var(--warn)}.order-status.bad{background:var(--danger-soft);border-color:#e7b4ae;color:var(--danger)}
.order-status-strip{display:flex;flex-wrap:wrap;gap:4px 20px;border-top:1px solid var(--line);padding-top:10px;color:var(--muted);font-size:.875rem}
.seller-order-items p{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 12px;border-top:1px solid var(--line);padding:8px 0;color:var(--muted)}
.seller-order-items strong{color:var(--ink)}
.empty{background:var(--panel);border:1px dashed var(--line);border-radius:var(--radius);padding:20px 16px;color:var(--muted)}
.error,.form-error,.success{border:1px solid;border-radius:8px;padding:12px 14px}
.error,.form-error{border-color:#e7b4ae;background:var(--danger-soft);color:var(--danger)}
.success{border-color:#a9d3b9;background:var(--accent-soft);color:#11583a}
.checkout-form,.catalogue-form{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;max-width:44rem}
label{display:grid;gap:6px;font-weight:600;font-size:.875rem;min-width:0}
label.consent,.consent{display:flex;gap:10px;align-items:flex-start;font-weight:400}
input,select,textarea{width:100%;max-width:100%;min-height:44px;border:1px solid #858d88;border-radius:8px;padding:10px 12px;background:#fff;color:var(--ink);font:400 1rem/1.4 var(--neo-font-sans)}
textarea{min-height:88px;resize:vertical}
input[type=checkbox],input[type=radio]{width:20px;height:20px;min-height:0;flex:none;margin:2px 0 0;accent-color:var(--accent)}
fieldset{border:0;margin:0;padding:0;display:grid;gap:8px}
button,.button,.primary,.secondary,.danger{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:9px 16px;border-radius:8px;border:1px solid #c9cfcb;background:#fff;color:var(--ink);font:600 .9375rem/1.3 var(--neo-font-sans);text-decoration:none;cursor:pointer}
.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.danger{background:var(--danger);border-color:var(--danger);color:#fff}
button.link{border:0;background:none;color:var(--accent);padding:0 4px}
.actions,.inline-actions{display:flex;flex-wrap:wrap;gap:10px}
details>summary{cursor:pointer;min-height:44px;display:flex;align-items:center;gap:6px;font-weight:600}
details>summary::before{content:"▸";color:var(--muted)}details[open]>summary::before{content:"▾"}
.table-wrap{overflow-x:auto;max-width:100%;-webkit-overflow-scrolling:touch}
table{width:100%;border-collapse:collapse;font-size:.875rem}
th,td{text-align:left;vertical-align:top;padding:10px 12px 10px 0;border-bottom:1px solid var(--line)}
th{color:var(--muted);font-size:.8125rem}
.table-wrap td,.table-wrap th{overflow-wrap:normal;min-width:7rem}
pre{overflow:auto;max-width:100%;max-height:28rem;padding:12px;border:1px solid var(--line);border-radius:8px;background:var(--paper);font:.8125rem/1.5 var(--neo-font-mono);white-space:pre-wrap;overflow-wrap:anywhere}
ol,ul{margin:0;padding-left:20px}
.facts{display:grid;gap:8px}.facts>div{display:grid;grid-template-columns:minmax(0,14rem) minmax(0,1fr);gap:4px 16px;border-top:1px solid var(--line);padding-top:8px}.facts dt{color:var(--muted)}
.facts .facts{margin-top:4px}
@media (max-width:599px){.facts>div{grid-template-columns:minmax(0,1fr)}}
.review dl{display:grid;gap:10px}.review dt{color:var(--muted);font-size:.8125rem}.review dd{white-space:pre-wrap}
.seller-panel td a,.seller-order-items a,.seller-order-card p a{display:inline-flex;align-items:center;min-height:44px}
.signed-out main{max-width:30rem;padding-top:32px}
.seller-auth{display:grid;grid-template-columns:minmax(0,1fr);gap:16px}
.summary>*+*{margin-top:12px}.summary form{display:grid;grid-template-columns:minmax(0,1fr);gap:12px}.summary dl{display:grid;grid-template-columns:minmax(6rem,auto) minmax(0,1fr);gap:6px 16px}.summary dt{color:var(--muted)}
.message-list{display:grid;gap:10px;list-style:none;padding:0}.message-list li{border-top:1px solid var(--line);padding-top:10px}.summary img{max-width:100%;max-height:280px;border-radius:8px;border:1px solid var(--line)}
.actions>details{flex:1 1 14rem;min-width:0}
.costs>*+*{margin-top:16px}
.costs>form,.costs>section{background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:16px;min-width:0}
.costs>section>*+*,.costs>form>*+*{margin-top:12px}
.costs fieldset{min-inline-size:0;grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr));align-items:end}
.costs fieldset label:has(input[type=radio]){display:flex;align-items:center;min-height:44px;gap:8px}
.totals{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,14rem),1fr));gap:8px}
.totals div{background:var(--paper);border-radius:8px;padding:10px 12px}.totals dt{color:var(--muted);font-size:.8125rem}.totals dd{font-size:1.0625rem;font-variant-numeric:tabular-nums}
.table{overflow-x:auto;max-width:100%}.costs table{min-width:44rem}
code{font-family:var(--neo-font-mono);font-size:.875rem}
.warning{background:#fff6e8;border:1px solid #e9bc73;color:var(--warn);border-radius:8px;padding:12px 14px}
tr.high-cost td{background:var(--danger-soft)}tr.negative td{color:var(--danger);font-weight:600}
@media (max-width:899px){
  .topbar{position:sticky;top:0;z-index:10}
  nav[popover]:not(:popover-open){display:none}
  .who{flex:none}
  .who span{display:none}
  .topbar{padding:8px 12px;gap:8px}
  .actions>button,.actions>.button,.checkout-form>button,.catalogue-form>button{flex:1 1 9rem}
}
@media (max-width:419px){.brand small{display:none}}
@media (min-width:900px){
  body:not(.signed-out){grid-template-columns:248px minmax(0,1fr)}
  .topbar{grid-column:1/-1;position:sticky;top:0;z-index:10;padding:8px 20px}
  .menu,.close{display:none}
  nav[popover]{display:block;position:sticky;top:61px;inset:auto;width:auto;height:calc(100dvh - 61px);box-shadow:none;padding:12px 10px 32px;align-self:start}
  nav a{min-height:36px;padding:6px 10px}
  main{padding:28px 32px 64px}
  .signed-out main{padding-top:48px}
}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important;scroll-behavior:auto!important}}
`;
