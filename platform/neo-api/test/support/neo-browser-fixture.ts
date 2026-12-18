import { randomBytes } from "node:crypto";
import { createServer, type RequestListener, type Server } from "node:http";
import { join } from "node:path";

import { chromium } from "@playwright/test";

import type { NeoBrowserFixtureAdapter } from "../../src/neo-core/browser-runtime";

async function listen(port: number, handler: RequestListener): Promise<Server> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}

export async function createBrowserFixture(
  binding: { workspaceId: string; origin: string; credentialRef: string },
  evidenceDir: string,
): Promise<NeoBrowserFixtureAdapter & {
  submissions(): number; deniedOriginRequests(): number; enableRedirect(): void; revokeCredential(): void; close(): Promise<void>;
}> {
  const secret = randomBytes(32).toString("hex");
  const stored = new Set<string>();
  let submitted = 0;
  let denied = 0;
  let redirect = false;
  let revoked = false;
  const deny = await listen(9482, (_request, response) => {
    denied++;
    response.writeHead(403).end();
  });
  const fixture = await listen(9481, (request, response) => {
    if (request.headers["x-fixture-authorization"] !== secret || revoked) {
      response.writeHead(403).end();
      return;
    }
    const url = new URL(request.url!, binding.origin);
    const run = url.searchParams.get("run") ?? "";
    if (!/^[0-9a-f-]{36}$/.test(run)) {
      response.writeHead(400).end();
      return;
    }
    response.setHeader("Content-Security-Policy", "default-src 'none'; form-action 'self'; style-src 'unsafe-inline'");
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    if (request.method === "GET" && url.pathname === "/form") {
      if (redirect) {
        response.writeHead(302, { Location: "http://127.0.0.1:9482/denied" }).end();
        return;
      }
      response.end(`<!doctype html><html lang="en"><title>Neo synthetic fixture</title>
        <h1>Local browser fixture</h1><p><a href="/document?run=${run}">Synthetic document</a></p>
        <form method="post" action="/submit?run=${run}"><label>Reference <input name="reference" required></label>
        <button>Submit fixture</button></form></html>`);
    } else if (request.method === "GET" && url.pathname === "/document") {
      response.end("<!doctype html><title>Synthetic document</title><h1>Fixture instructions</h1><p>Submit the synthetic reference.</p>");
    } else if (request.method === "POST" && url.pathname === "/submit") {
      let body = "";
      request.setEncoding("utf8").on("data", (part: string) => {
        body += part;
        if (body.length > 128) request.destroy();
      }).on("end", () => {
        if (body !== "reference=synthetic-reference") {
          response.writeHead(422).end();
          return;
        }
        submitted++;
        stored.add(run);
        response.end("<!doctype html><title>Fixture submit</title><h1>Fixture submitted</h1>");
      });
    } else if (request.method === "GET" && url.pathname === "/receipt" && stored.has(run)) {
      response.end(`<!doctype html><html lang="en"><title>Neo verification receipt</title>
        <style>body{font:1rem/1.6 system-ui;margin:3rem auto;max-width:42rem;padding:0 1rem;color:#152737}
        main{background:#eff7f4;padding:1.5rem;border:1px solid #bccfc5;border-radius:.5rem} code{overflow-wrap:anywhere}</style>
        <main><h1>Fixture submission verified</h1><p>The local fixture recorded one synthetic submission.</p>
        <p>Receipt <code data-receipt>${run}</code></p></main></html>`);
    } else {
      response.writeHead(404).end();
    }
  }).catch((error: unknown) => {
    deny.close();
    throw error;
  });
  const browser = await chromium.launch().catch((error: unknown) => {
    fixture.close();
    deny.close();
    throw error;
  });

  return {
    async execute({ workspaceId, origin, credentialRef, phase, runId, signal, enabled }) {
      // Synthetic vault grant: all dimensions must match before the credential can be used.
      if (workspaceId !== binding.workspaceId || origin !== binding.origin || credentialRef !== binding.credentialRef
        || revoked || signal.aborted || !enabled()) return false;
      const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
      const close = () => { void context.close().catch(() => undefined); };
      signal.addEventListener("abort", close, { once: true });
      try {
        const form = `${origin}/form?run=${runId}`;
        const submit = `${origin}/submit?run=${runId}`;
        const receipt = `${origin}/receipt?run=${runId}`;
        const documentUrl = `${origin}/document?run=${runId}`;
        let deniedRequest = false;
        await context.route("**/*", async (route) => {
          const request = route.request();
          const allowed = request.method() === "GET"
            ? (phase === "verify" ? [receipt] : phase === "inspect" ? [form, documentUrl] : [form]).includes(request.url())
            : phase === "submit" && request.method() === "POST" && request.url() === submit;
          if (!allowed || signal.aborted || !enabled() || revoked) {
            deniedRequest = true;
            await route.abort();
            return;
          }
          const result = await route.fetch({
            maxRedirects: 0, maxRetries: 0, timeout: 2_500,
            headers: { ...request.headers(), "x-fixture-authorization": secret },
          });
          if (result.status() >= 300 && result.status() < 400) {
            deniedRequest = true;
            await route.abort();
            return;
          }
          await route.fulfill({ response: result });
        });
        const page = await context.newPage();
        page.setDefaultTimeout(2_500);
        await page.goto(phase === "verify" ? receipt : form);
        if (phase === "inspect") {
          await page.getByRole("heading", { name: "Local browser fixture" }).waitFor();
          await page.getByRole("link", { name: "Synthetic document" }).click();
          await page.getByRole("heading", { name: "Fixture instructions" }).waitFor();
        } else if (phase === "submit") {
          await page.getByRole("textbox", { name: "Reference" }).fill("synthetic-reference");
          await page.getByRole("button", { name: "Submit fixture" }).click();
          await page.getByRole("heading", { name: "Fixture submitted" }).waitFor();
        } else {
          await page.getByRole("heading", { name: "Fixture submission verified" }).waitFor();
          if (await page.locator("[data-receipt]").textContent() !== runId) return false;
          for (const width of [390, 1280]) {
            await page.setViewportSize({ width, height: 600 });
            const overflow = await page.evaluate<number>("document.documentElement.scrollWidth - document.documentElement.clientWidth");
            if (overflow > 0) throw new Error("Fixture receipt overflows.");
            await page.screenshot({ path: join(evidenceDir, `fixture-receipt-${width}.png`) });
          }
        }
        return !deniedRequest && !signal.aborted && enabled();
      } finally {
        signal.removeEventListener("abort", close);
        await context.close();
      }
    },
    submissions: () => submitted,
    deniedOriginRequests: () => denied,
    enableRedirect: () => { redirect = true; },
    revokeCredential: () => { revoked = true; },
    async close() {
      try {
        await browser.close();
      } finally {
        await Promise.all([fixture, deny].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
      }
    },
  };
}
