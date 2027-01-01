import { NEO_FONT_SANS } from "../shared/typography";
import type { AppDatabase } from "../shared/db";
import { buyerRoute, FIND_ANOTHER } from "./find-another";
import type { InterestSite } from "./item-interest";
import { servedItemSite, readPublicItem, type PublicItemSite } from "../commerce/public-item";
import { escapeHtml } from "./neo-programme-pages";
import type { WebResponse } from "./web";

const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const css = `
* { box-sizing:border-box }
body { margin:0; background:#f5f5ef; color:#163833; font:1rem/1.5 ${NEO_FONT_SANS} }
main { width:min(100% - 32px, 640px); margin:clamp(24px,7vh,76px) auto; overflow-wrap:anywhere }
header { display:flex; align-items:center; justify-content:space-between; margin-bottom:20px }
b { font-size:26px; font-weight:600; letter-spacing:-.01em }
article { background:white; border:1px solid #dce3dc; padding:clamp(20px,5vw,40px); border-radius:22px }
h1 { font-size:clamp(26px,5vw,36px); font-weight:600; letter-spacing:-.01em; line-height:1.15; margin:12px 0 }
strong { display:block; color:#08745b; font-size:clamp(24px,5vw,32px); font-weight:600; letter-spacing:-.01em }
dl { margin:24px 0 12px }
div { display:grid; grid-template-columns:36% 1fr; border-top:1px solid #e4e9e6; padding:12px 0; gap:12px }
dd { margin:0; font-weight:600 }
dt,small,header span { color:#506762 }
small { display:block; font-size:.9rem }
a { display:inline-block; background:#155c4d; color:white; padding:12px 18px; border-radius:10px }
`;
const script = `
const clear = () => document.querySelector("article")?.remove();
const refresh = () => { clear(); location.reload(); };
addEventListener("pagehide", clear);
addEventListener("pageshow", event => { if (event.persisted) refresh(); });
document.addEventListener("visibilitychange", () => document.hidden ? clear() : refresh());
const lifetime = Number(document.querySelector("article")?.dataset.lifetime);
if (lifetime) setTimeout(refresh, Math.max(0, Math.min(lifetime - performance.now(), 2147483647)));
`;

function page(status: number, content: string, until?: Date): WebResponse {
  // Count from navigation start using elapsed time. A skewed device clock cannot extend access.
  const lifetime = until && until.getTime() - Date.now();
  if (lifetime !== undefined && lifetime <= 0) return unavailable();
  return { status, headers, contentType: "text/html; charset=utf-8", body: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Item on Neo</title><meta property="og:title" content="Item on Neo"><meta name="robots" content="noindex,nofollow">
<link rel="stylesheet" href="/i/item.css"><script defer src="/i/item.js"></script></head>
<body><main><header><b>Neo</b><span>Personal listing</span></header>
<article data-lifetime="${lifetime ?? ""}">${content}</article></main></body></html>` };
}

const unavailable = () => page(404, "<h1>Listing unavailable</h1>");

export async function publicItemResponse(db: AppDatabase, site: PublicItemSite, method: string, path: string,
  interest: InterestSite | undefined, environment: string): Promise<WebResponse> {
  if (method !== "GET" || !servedItemSite(site)) return unavailable();
  if (path === "/i/item.css") return { status: 200, contentType: "text/css", headers, body: css };
  if (path === "/i/item.js") return { status: 200, contentType: "text/javascript", headers, body: script };
  const route = /^\/i\/([a-f0-9]{32})(?:\/v\/([1-9]\d{0,9}))?$/.exec(path);
  if (!route || Number(route[2]) > 2147483647) return unavailable();
  const alias = route[1]!;
  try {
    const view = await db.transaction(tx => readPublicItem(tx, site.tenantId, alias, route[2] ? Number(route[2]) : undefined));
    if (!view) return unavailable();
    if (view.state === "changed") return page(200, `<h1>This listing has changed</h1><p>Check the latest details before deciding.</p><a href="/i/${alias}">View current listing</a>`, view.validUntil);
    const buyer = await buyerRoute(db, site, interest, environment);
    if (view.state !== "current") {
      const status = view.state === "sold" ? "This item has sold" : "This listing has expired";
      return page(200, `<h1>${status}</h1>${buyer ? `<p><a href="${FIND_ANOTHER}">Find another</a></p>` : ""}`, view.validUntil);
    }
    const { item } = view;
    // The interest route accepts versions of up to nine digits.
    const connect = buyer && item.version <= 999_999_999;
    const price = BigInt(item.priceKobo);
    const specs = [item.model !== item.name && item.model, item.variant, item.size, item.storageGB && item.storageGB + " GB",
      item.batteryHealthPercent !== undefined && item.batteryHealthPercent + "% battery health"].filter(Boolean).join(" · ");
    const row = (title: string, value: string) => value ? `<div><dt>${title}</dt><dd>${escapeHtml(value)}</dd></div>` : "";
    const expires = new Date(item.expiresAt).toLocaleString("en-GB", { timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short" });
    return page(200, `<small>${escapeHtml(item.area)} · ${escapeHtml(item.condition)}</small>
      <h1>${escapeHtml(item.name)}</h1><strong>₦${(price / 100n).toLocaleString("en-NG")}.${String(price % 100n).padStart(2,"0")}</strong>
      <dl>${row("Details", specs)}${row("Faults", item.faults.join(", ") || "None reported")}
      ${row("Quantity", String(item.quantity))}${row("Collection", item.fulfilment === "either" ? "Pickup or delivery" : item.fulfilment)}
      ${row("Expires", expires + " WAT")}</dl><small>Availability can change. Any delivery fee is separate.</small>
      ${connect ? `<p><a href="/interest?alias=${alias}&amp;version=${item.version}">Ask to connect</a></p>` : ""}`, view.validUntil);
  } catch {
    return page(503, "<h1>Try again shortly</h1>");
  }
}
