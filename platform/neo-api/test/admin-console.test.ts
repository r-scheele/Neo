import "./support/block-network";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test from "node:test";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createMerchant, createUser, getMerchant } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";

const env: RuntimeEnv = {
  APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/neo_test",
  RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
  MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, AUTH_SESSION_SECRET: "admin-console-session-secret",
};
const LONG_NAME = "Oluwaseun & Adebayo-Nwachukwu International Fashion, Fabrics and Household Essentials Enterprises (Nigeria) Limited";
const ROLES = ["super_admin", "ops_admin", "support_admin"] as const;
/** Runs in the page, so it is source text rather than a compiled function. */
const LAYOUT_PROBLEMS = `(() => {
  const shown = (element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
  const controls = [...document.querySelectorAll("main input:not([type=hidden]), main select, main textarea, main button, main summary")].filter(shown);
  return {
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ...(document.documentElement.scrollWidth > document.documentElement.clientWidth ? { wide: [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1).slice(0, 12).map((e) => e.tagName + "." + e.className + " " + Math.round(e.getBoundingClientRect().width)) } : {}),
    unnamed: controls.filter((control) => !(control.labels && control.labels.length) && !control.getAttribute("aria-label") && !control.textContent.trim()).length,
    // A radio or checkbox is reached through its label.
    small: controls.filter((control) => ((control.matches("[type=radio],[type=checkbox]") && control.closest("label")) || control).getBoundingClientRect().height < 40).length,
  };
})()`;

type Console = {
  db: AppDatabase;
  base: string;
  merchantId: string;
  cookies: Record<(typeof ROLES)[number], string>;
  get: (path: string, role?: (typeof ROLES)[number]) => Promise<{ status: number; body: string; headers: Headers }>;
  post: (path: string, fields: Record<string, string>, cookie?: string) => Promise<{ status: number; body: string; headers: Headers }>;
};

async function withConsole(run: (console_: Console) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  await runMigrations(db);
  const server = createAppServer({ db, env });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookies = {} as Console["cookies"];
    for (const [index, role] of ROLES.entries()) {
      const user = await createUser(db, { phoneNumber: `+23480900011${index}0`, roles: [role], name: `${role} ${LONG_NAME}` });
      const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, user.phoneNumber)).token);
      cookies[role] = adminSessionCookie(session, env.AUTH_SESSION_SECRET!).split(";")[0]!;
    }
    const owner = await createUser(db, { phoneNumber: "+2348090002200", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: LONG_NAME, category: "fashion", whatsappNumber: owner.phoneNumber });
    const read = async (response: Response) => ({ status: response.status, body: await response.text(), headers: response.headers });
    await run({
      db, base, cookies, merchantId: merchant.id,
      get: async (path, role) => read(await fetch(base + path, { headers: { accept: "text/html", ...(role ? { cookie: cookies[role] } : {}) }, redirect: "manual" })),
      post: async (path, fields, cookie = cookies.super_admin) => read(await fetch(base + path, {
        method: "POST", headers: { accept: "text/html", cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields), redirect: "manual",
      })),
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  }
}

const navLinks = (body: string) => [...(/<nav id="admin-nav"[\s\S]*?<\/nav>/.exec(body)?.[0] ?? "").matchAll(/href="([^"]+)"/g)].map((match) => match[1]!);
const csrf = (body: string) => /name="csrfToken" value="([^"]+)"/.exec(body)![1]!;

test("every role is offered only admin pages that open for it, and every offered page opens", async () => {
  await withConsole(async ({ get }) => {
    const offered: Record<string, string[]> = {};
    for (const role of ROLES) {
      const home = await get("/admin", role);
      offered[role] = navLinks(home.body);
      assert.ok(offered[role]!.length >= 3, role);
      for (const href of offered[role]!) {
        const page = await get(href, role);
        assert.equal(page.status, 200, `${role} ${href}`);
        assert.match(page.body, /<body class="neo-admin">/, href);
        assert.match(page.body, /<h1>/, href);
        assert.match(page.body, new RegExp(`href="${href}" aria-current="page"`), href);
      }
    }
    assert.deepEqual(offered.support_admin, ["/admin", "/admin/support", "/admin/disputes"]);
    assert.ok(offered.super_admin!.includes("/admin/provider-registry"));
    assert.ok(!offered.ops_admin!.includes("/admin/provider-registry"));

    const refused = await get("/admin/verification", "support_admin");
    assert.equal(refused.status, 403);
    assert.match(refused.body, /You can't do that here/);
    assert.deepEqual(navLinks(refused.body), offered.support_admin, "a refusal keeps a way back");
  });
});

test("a consequential action is reviewed first, and a failure keeps what was typed", async () => {
  await withConsole(async ({ db, get, post, merchantId }) => {
    const queue = await get("/admin/verification", "super_admin");
    const fields = { csrfToken: csrf(queue.body), merchantId, decision: "suspend", note: "Documents do not match <the shop>." };

    const review = await post("/admin/verification", fields);
    assert.equal(review.status, 200);
    assert.match(review.body, /Suspend [^<]*Essentials Enterprises[^<]*\?/);
    assert.match(review.body, /Documents do not match &lt;the shop&gt;\./);
    assert.equal((await getMerchant(db, merchantId)).verificationStatus, "unverified");

    const confirmation = /name="confirmation" value="([^"]+)"/.exec(review.body)![1]!;
    // A made-up confirmation, or one for other details, only brings the review back.
    for (const attempt of [{ ...fields, confirmation: "yes" }, { ...fields, note: "Something else.", confirmation }]) {
      const again = await post("/admin/verification", attempt);
      assert.equal(again.status, 200);
      assert.match(again.body, /The record changed since that review/);
    }
    assert.equal((await getMerchant(db, merchantId)).verificationStatus, "unverified");

    const done = await post("/admin/verification", { ...fields, confirmation });
    assert.equal(done.status, 303);
    assert.equal(done.headers.get("location"), "/admin/verification?done=shop-suspend");
    assert.equal((await getMerchant(db, merchantId)).verificationStatus, "suspended");
    assert.match((await get("/admin/verification?done=shop-suspend", "super_admin")).body, /role="status">Shop suspended\./);
    assert.doesNotMatch((await get("/admin/verification?done=<script>", "super_admin")).body, /role="status"/);

    // The record has moved on, so the same confirmation cannot run a second time.
    const replayed = await post("/admin/verification", { ...fields, confirmation });
    assert.equal(replayed.status, 200);
    assert.match(replayed.body, /The record changed since that review/);

    const failed = await post("/admin/verification", { ...fields, decision: "nonsense" });
    assert.equal(failed.status, 400);
    assert.match(failed.body, /class="form-error" role="alert"/);
    assert.match(failed.body, />Documents do not match &lt;the shop&gt;\.<\/textarea>/);
  });
});

test("sign-in returns to the page asked for, and sign-out ends the session", async () => {
  await withConsole(async ({ base, get, post, cookies }) => {
    const signedOut = await get("/admin/disputes");
    assert.match(signedOut.body, /name="next" value="\/admin\/disputes"/);
    const claim = await fetch(`${base}/admin/claim`, { method: "POST", body: new URLSearchParams({ phoneNumber: "+2348090001100", next: "/admin/disputes" }) });
    assert.equal(claim.status, 202);
    assert.match(claim.headers.get("set-cookie") ?? "", /neo_admin_next=\/admin\/disputes;.*Path=\/admin/);
    const outside = await fetch(`${base}/admin/claim`, { method: "POST", body: new URLSearchParams({ phoneNumber: "+2348090001100", next: "https://example.com/admin/x" }) });
    assert.match(outside.headers.get("set-cookie") ?? "", /neo_admin_next=\/admin;/);

    const home = await get("/admin", "super_admin");
    assert.equal((await post("/admin/sign-out", {}, cookies.super_admin)).status, 403);
    const out = await post("/admin/sign-out", { csrfToken: csrf(home.body) });
    assert.equal(out.status, 303);
    assert.match(out.headers.get("set-cookie") ?? "", /neo_admin_session=;.*Max-Age=0/);
    assert.match((await get("/admin", "super_admin")).body, /Sign in to Neo admin/);
  });
});

test("admin pages fit phones to wide screens and every control is named and reachable", {
  skip: !process.env.NEO_BROWSER_FIXTURE_EVIDENCE && "Set NEO_BROWSER_FIXTURE_EVIDENCE to run Chromium.",
}, async () => {
  const { chromium } = await import("@playwright/test");
  await withConsole(async ({ base, get, cookies }) => {
    const evidence = join(process.env.NEO_BROWSER_FIXTURE_EVIDENCE!, "admin-console");
    mkdirSync(evidence, { recursive: true });
    const paths = navLinks((await get("/admin", "super_admin")).body);
    const browser = await chromium.launch();
    try {
      for (const width of [320, 360, 390, 430, 768, 1024, 1280, 1920]) {
        const context = await browser.newContext({ viewport: { width, height: 844 } });
        const [name, value] = cookies.super_admin.split("=");
        await context.addCookies([{ name: name!, value: value!, url: base }]);
        const page = await context.newPage();
        for (const path of paths) {
          await page.goto(base + path);
          const problems = await page.evaluate(LAYOUT_PROBLEMS);
          assert.deepEqual(problems, { overflow: 0, unnamed: 0, small: 0 }, `${width}px ${path}`);
          if (width === 390 || width === 1280) await page.screenshot({ path: join(evidence, `${path.replaceAll("/", "_").slice(1)}-${width}.png`), fullPage: true });
        }
        if (width < 900) {
          await page.goto(`${base}/admin`);
          assert.equal(await page.locator("#admin-nav").isVisible(), false);
          const menu = page.getByRole("button", { name: /^Menu/ });
          // The menu reports opening and closing on a later turn.
          const settled = (open: boolean) => page.waitForFunction(`document.querySelector("main").inert === ${open}`);
          await menu.click();
          await settled(true);
          const focused = () => page.evaluate<string>("document.activeElement.textContent.trim()");
          assert.equal(await focused(), "Close menu", "focus moves into the open menu");
          await page.keyboard.press("Escape");
          await settled(false);
          assert.match(await focused(), /Overview$/, "focus returns to the menu button");
          await menu.click();
          await settled(true);
          await page.getByRole("link", { name: "Support", exact: true }).click();
          assert.equal(new URL(page.url()).pathname, "/admin/support");
        }
        await context.close();
      }
    } finally {
      await browser.close();
    }
  });
});
