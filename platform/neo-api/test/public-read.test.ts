import assert from "node:assert/strict";
import type { LookupAddress } from "node:dns";
import dns from "node:dns/promises";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import type net from "node:net";
import test, { type TestContext } from "node:test";
import tls from "node:tls";

import { createPublicReader, type PublicReadPolicy } from "../src/neo-core/public-read";

const HOST = "image.neo.test";
const URL_BASE = `https://${HOST}`;
const PUBLIC_V4 = "93.184.216.34";
const FIXED_NOW = Date.parse("2026-12-23T10:00:00.000Z");
const cert = readFileSync(new URL("./fixtures/guarded-https/synthetic-cert.pem", import.meta.url));
const key = readFileSync(new URL("./fixtures/guarded-https/synthetic-key.pem", import.meta.url));

const policy: PublicReadPolicy = {
  allowedHosts: [HOST],
  idleTimeoutMs: 1_000,
  totalTimeoutMs: 2_000,
  maxResponseBytes: 64 * 1024,
  maxTextChars: 2_000,
  maxLinks: 5,
  maxFeedEntries: 3,
  maxJsonLdBlocks: 2,
  maxJsonLdChars: 4_000,
};

function reader(overrides: Partial<PublicReadPolicy> = {}) {
  return createPublicReader({ ...policy, ...overrides }, { now: () => FIXED_NOW });
}

function stubDns(t: TestContext, answer: (hostname: string) => LookupAddress[] | Promise<LookupAddress[]>) {
  const lookup = t.mock.method(dns, "lookup", async (hostname: string, options: { all?: boolean }) => {
    assert.equal(options.all, true);
    return answer(hostname);
  });
  t.after(() => lookup.mock.restore());
  return lookup;
}

type Listener = (req: IncomingMessage, res: ServerResponse, calls: number) => void | Promise<void>;

const dialStates = new WeakMap<TestContext, { port: number }>();

function dialState(t: TestContext): { port: number } {
  const existing = dialStates.get(t);
  if (existing) return existing;
  const state = { port: 0 };
  const connect = tls.connect;
  t.mock.method(tls, "connect", (options: tls.ConnectionOptions & { lookup: net.LookupFunction }) => {
    assert.equal(options.host, HOST);
    assert.equal(options.servername, HOST);
    const pinned = options.lookup;
    assert.equal(typeof pinned, "function");
    return connect({
      ...options, port: state.port, ca: cert,
      lookup: (hostname, lookupOptions, callback) => {
        pinned(hostname, lookupOptions, (error, address, family) => {
          if (error) return callback(error, "", 0);
          const all = typeof lookupOptions === "object" && lookupOptions.all === true;
          if (all && Array.isArray(address) && address.length === 1 && address[0]?.address === PUBLIC_V4) {
            return callback(null, [{ address: "127.0.0.1", family: 4 }]);
          }
          if (!all && address === PUBLIC_V4) return callback(null, "127.0.0.1", 4);
          return callback(new Error("unexpected pinned address"), "", 0);
        });
      },
    });
  });
  dialStates.set(t, state);
  return state;
}

async function serve(t: TestContext, listener: Listener, dnsAnswer?: () => LookupAddress[]) {
  let calls = 0;
  const server = https.createServer({ cert, key }, (req, res) => {
    calls += 1;
    try {
      void Promise.resolve(listener(req, res, calls)).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  dialState(t).port = port;
  const lookup = stubDns(t, dnsAnswer ?? (() => [{ address: PUBLIC_V4, family: 4 }]));
  return { server, calls: () => calls, lookup };
}

function html(res: ServerResponse, status: number, headers: Record<string, string>, body: string) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
  res.end(body);
}

test("reads a permitted public page into bounded untrusted fields", async (t) => {
  const page = `<!doctype html><html><head>
    <title>  Graduate &amp; Remote Jobs  </title>
    <meta name="description" content="Curated Nigerian opportunities">
    <link rel="canonical" href="/jobs?page=1#top">
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"JobPosting","title":"Engineer","url":"https://external.example/jobs/1"}</script>
    <script>window.secret = "DO_NOT_EXTRACT";</script>
    <style>.secret-style{color:red}</style>
    </head><body>
    <header><h1>Open roles</h1></header>
    <main><p>Apply before <strong>31 January</strong>.</p>
    <p>Second paragraph with &lt;script&gt; text.</p>
    <form><input value="DO_NOT_EXTRACT_FORM"></form>
    <a href="/jobs/1#apply">Engineer role</a>
    <a href="https://external.example/out">External</a>
    <a href="http://${HOST}/insecure">Insecure</a>
    <a href="javascript:alert(1)">Bad</a>
    <a href="https://${HOST}/jobs/1">Engineer duplicate</a>
    <a href="https://${HOST}/jobs/2">Second role</a>
    <a href="https://${HOST}/jobs/3">Third role</a>
    <a href="https://${HOST}/jobs/4">Fourth role</a>
    <a href="https://${HOST}/jobs/5">Fifth role</a>
    <a href="https://${HOST}/jobs/6">Sixth role</a>
    </main></body></html>`;
  const fixture = await serve(t, (_req, res) => {
    html(res, 200, { etag: '"v1"', "last-modified": "Wed, 23 Dec 2026 09:00:00 GMT" }, page);
  });
  const result = await reader({ maxLinks: 2 }).readPage({ url: `${URL_BASE}/jobs` });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.url, `${URL_BASE}/jobs`);
  assert.equal(result.fetchedAt, new Date(FIXED_NOW).toISOString());
  assert.equal(result.etag, '"v1"');
  assert.equal(result.lastModified, "Wed, 23 Dec 2026 09:00:00 GMT");
  assert.match(result.contentHash, /^[0-9a-f]{64}$/);
  assert.equal(result.value.title, "Graduate & Remote Jobs");
  assert.equal(result.value.description, "Curated Nigerian opportunities");
  assert.equal(result.value.canonicalUrl, `${URL_BASE}/jobs?page=1`);
  assert.deepEqual(result.value.links, [`${URL_BASE}/jobs/1`, `${URL_BASE}/jobs/2`]);
  assert.equal(result.value.jsonLd.length, 1);
  assert.equal((result.value.jsonLd[0] as { "@type": string })["@type"], "JobPosting");
  assert.match(result.value.text, /Open roles/);
  assert.match(result.value.text, /Apply before 31 January\./);
  assert.match(result.value.text, /Second paragraph with <script> text\./);
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /DO_NOT_EXTRACT|secret-style|DO_NOT_EXTRACT_FORM/);
  assert.equal(fixture.calls(), 1);
});

test("conditional requests return not_modified and preserve validators without reading a body", async (t) => {
  const seen: Array<{ etag?: string; ifNoneMatch?: string; ifModifiedSince?: string }> = [];
  const fixture = await serve(t, (req, res, calls) => {
    seen.push({
      etag: res.getHeader("etag") as string | undefined,
      ifNoneMatch: req.headers["if-none-match"] as string | undefined,
      ifModifiedSince: req.headers["if-modified-since"] as string | undefined,
    });
    if (calls === 2) {
      res.writeHead(304, { etag: '"v1"', "last-modified": "Wed, 23 Dec 2026 09:00:00 GMT" });
      res.end();
      return;
    }
    html(res, 200, { etag: '"v1"', "last-modified": "Wed, 23 Dec 2026 09:00:00 GMT" }, "<p>Price 12</p>");
  });
  const publicReader = reader();
  const first = await publicReader.readPage({ url: `${URL_BASE}/jobs/1` });
  assert.equal(first.status, "ok");
  assert.equal(first.status === "ok" ? first.value.text : undefined, "Price 12");
  const second = await publicReader.readPage({
    url: `${URL_BASE}/jobs/1`, etag: '"v1"', lastModified: "Wed, 23 Dec 2026 09:00:00 GMT",
  });
  assert.equal(second.status, "not_modified");
  if (second.status !== "not_modified") return;
  assert.equal(second.url, `${URL_BASE}/jobs/1`);
  assert.equal(second.etag, '"v1"');
  assert.equal(second.lastModified, "Wed, 23 Dec 2026 09:00:00 GMT");
  assert.equal(second.fetchedAt, new Date(FIXED_NOW).toISOString());
  assert.equal("value" in second, false);
  assert.equal("contentHash" in second, false);
  assert.equal(seen[1]?.ifNoneMatch, '"v1"');
  assert.equal(seen[1]?.ifModifiedSince, "Wed, 23 Dec 2026 09:00:00 GMT");
  assert.equal(fixture.calls(), 2);
});

test("content fingerprints are stable for equal extracted content and change with content", async (t) => {
  const bodies = new Map([
    ["/jobs/1", "<title>Same</title><p>Price   12</p>"],
    ["/jobs/2", "<title>Same</title><p>Price 12</p>"],
    ["/jobs/3", "<title>Same</title><p>Price 13</p>"],
  ]);
  await serve(t, (req, res) => {
    html(res, 200, {}, bodies.get(req.url ?? "") ?? "");
  });
  const publicReader = reader();
  const first = await publicReader.readPage({ url: `${URL_BASE}/jobs/1` });
  const same = await publicReader.readPage({ url: `${URL_BASE}/jobs/2` });
  const changed = await publicReader.readPage({ url: `${URL_BASE}/jobs/3` });
  assert.equal(first.status, "ok");
  assert.equal(same.status, "ok");
  assert.equal(changed.status, "ok");
  if (first.status !== "ok" || same.status !== "ok" || changed.status !== "ok") return;
  assert.equal(first.contentHash, same.contentHash);
  assert.equal(first.value.contentHash, same.value.contentHash);
  assert.notEqual(first.contentHash, changed.contentHash);
});

test("denials, rate limits, redirects and server failures are classified with one request and no retry", async (t) => {
  const fixture = await serve(t, (req, res) => {
    switch (req.url) {
      case "/denied": html(res, 403, {}, "PRIVATE_DENIAL_BODY"); break;
      case "/unauthorised": html(res, 401, {}, "PRIVATE_AUTH_BODY"); break;
      case "/limited": html(res, 429, { "retry-after": "120" }, "LIMITED_BODY"); break;
      case "/limited-date": html(res, 429, { "retry-after": "Wed, 23 Dec 2026 10:05:00 GMT" }, ""); break;
      case "/limited-cap": html(res, 429, { "retry-after": "99999999" }, ""); break;
      case "/redirect": html(res, 302, { location: `${URL_BASE}/target` }, ""); break;
      case "/error": html(res, 503, {}, "SERVER_ERROR_BODY"); break;
      case "/target": html(res, 200, {}, "<p>must not be requested</p>"); break;
      case "/unsolicited-304": res.writeHead(304, { etag: '"v1"' }); res.end(); break;
      case "/pdf": res.writeHead(200, { "content-type": "application/pdf" }); res.end("%PDF-SECRET"); break;
      default: html(res, 404, {}, "MISSING_BODY");
    }
  });
  const publicReader = reader();
  const denied = await publicReader.readPage({ url: `${URL_BASE}/denied` });
  assert.deepEqual(denied, { status: "denied", url: `${URL_BASE}/denied`, httpStatus: 403 });
  assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_DENIAL_BODY/);
  assert.deepEqual(await publicReader.readPage({ url: `${URL_BASE}/unauthorised` }),
    { status: "denied", url: `${URL_BASE}/unauthorised`, httpStatus: 401 });
  assert.deepEqual(await publicReader.readPage({ url: `${URL_BASE}/limited` }),
    { status: "rate_limited", url: `${URL_BASE}/limited`, httpStatus: 429, retryAfterMs: 120_000 });
  assert.deepEqual(await publicReader.readPage({ url: `${URL_BASE}/limited-date` }),
    { status: "rate_limited", url: `${URL_BASE}/limited-date`, httpStatus: 429, retryAfterMs: 300_000 });
  assert.deepEqual(await publicReader.readPage({ url: `${URL_BASE}/limited-cap` }),
    { status: "rate_limited", url: `${URL_BASE}/limited-cap`, httpStatus: 429, retryAfterMs: 86_400_000 });
  const redirected = await publicReader.readPage({ url: `${URL_BASE}/redirect` });
  assert.deepEqual(redirected, {
    status: "failed", url: `${URL_BASE}/redirect`, code: "redirect", sendState: "may_have_been_sent",
  });
  const unsolicited = await publicReader.readPage({ url: `${URL_BASE}/unsolicited-304` });
  assert.deepEqual(unsolicited, {
    status: "failed", url: `${URL_BASE}/unsolicited-304`, code: "redirect", sendState: "may_have_been_sent",
  });
  const failed = await publicReader.readPage({ url: `${URL_BASE}/error` });
  assert.deepEqual(failed, {
    status: "failed", url: `${URL_BASE}/error`, code: "http_error", sendState: "may_have_been_sent", httpStatus: 503,
  });
  const wrongType = await publicReader.readPage({ url: `${URL_BASE}/pdf` });
  assert.deepEqual(wrongType, {
    status: "failed", url: `${URL_BASE}/pdf`, code: "content_type", sendState: "may_have_been_sent",
  });
  const missing = await publicReader.readPage({ url: `${URL_BASE}/missing` });
  assert.deepEqual(missing, {
    status: "failed", url: `${URL_BASE}/missing`, code: "http_error", sendState: "may_have_been_sent", httpStatus: 404,
  });
  assert.equal(fixture.calls(), 10);
  assert.doesNotMatch(JSON.stringify([denied, redirected, unsolicited, failed, wrongType, missing]), /PRIVATE_|SERVER_ERROR_BODY|%PDF-SECRET/);
});

test("policy refuses unsafe or unapproved destinations before DNS or socket work", async (t) => {
  const fixture = await serve(t, (_req, res) => html(res, 200, {}, "<p>never reached</p>"));
  const publicReader = reader();
  const inputs = [
    `http://${HOST}/jobs`,
    `${URL_BASE}:8443/jobs`,
    `https://user:secret@${HOST}/jobs`,
    "https://other.neo.test/jobs",
    "https://127.0.0.1/jobs",
    "https://[::1]/jobs",
    "not-a-url",
    `https://${HOST}/${"a".repeat(2_100)}`,
  ];
  for (const url of inputs) {
    const result = await publicReader.readPage({ url });
    assert.deepEqual(result, { status: "failed", url: "", code: "policy", sendState: "not_sent" });
  }
  for (const request of [
    { url: `${URL_BASE}/jobs`, etag: '"v1"\r\nx-injected: yes' },
    { url: `${URL_BASE}/jobs`, lastModified: "Wed, 23 Dec 2026\r\nx-injected: yes" },
  ]) {
    assert.deepEqual(await publicReader.readPage(request),
      { status: "failed", url: `${URL_BASE}/jobs`, code: "policy", sendState: "not_sent" });
  }
  assert.equal(fixture.lookup.mock.callCount(), 0);
  assert.equal(fixture.calls(), 0);
});

test("private DNS answers, oversized bodies and malformed inputs fail safely without retrying", async (t) => {
  const privateDns = await serve(t, (_req, res) => html(res, 200, {}, "<p>must not connect</p>"),
    () => [{ address: "127.0.0.1", family: 4 }]);
  const privateResult = await reader().readPage({ url: `${URL_BASE}/jobs` });
  assert.deepEqual(privateResult, { status: "failed", url: `${URL_BASE}/jobs`, code: "dns", sendState: "not_sent" });
  assert.equal(privateDns.calls(), 0);
  privateDns.lookup.mock.restore();

  const mixed = await serve(t, (_req, res) => html(res, 200, {}, "<p>must not connect</p>"),
    () => [{ address: PUBLIC_V4, family: 4 }, { address: "10.0.0.1", family: 4 }]);
  const mixedResult = await reader().readPage({ url: `${URL_BASE}/jobs` });
  assert.deepEqual(mixedResult, { status: "failed", url: `${URL_BASE}/jobs`, code: "dns", sendState: "not_sent" });
  assert.equal(mixed.calls(), 0);

  const oversized = await serve(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<p>${"x".repeat(200)}</p>`);
  });
  const bigResult = await reader({ maxResponseBytes: 128 }).readPage({ url: `${URL_BASE}/jobs` });
  assert.deepEqual(bigResult, {
    status: "failed", url: `${URL_BASE}/jobs`, code: "response_size", sendState: "may_have_been_sent",
  });
  assert.equal(oversized.calls(), 1);
  assert.doesNotMatch(JSON.stringify(bigResult), /93\.184\.216\.34|xxxxx/);
});

test("extraction limits bound text, links, JSON-LD and rejects an invalid policy", async (t) => {
  for (const invalid of [
    { allowedHosts: [] },
    { allowedHosts: ["127.0.0.1"] },
    { allowedHosts: [HOST], maxTextChars: 1 },
    { allowedHosts: [HOST], totalTimeoutMs: 50 },
  ]) {
    assert.throws(() => createPublicReader({ ...policy, ...invalid }), /Invalid public read policy\./);
  }
  const longText = "word ".repeat(400);
  const bigJsonLd = JSON.stringify({ "@context": "https://schema.org", payload: "y".repeat(1_000) });
  const page = `<title>Title</title>
    <script type="application/ld+json">${bigJsonLd}</script>
    <script type="application/ld+json">{"ok":true}</script>
    <script type="application/ld+json">{"too":"many"}</script>
    <p>${longText}</p>
    <a href="/a">a</a><a href="/b">b</a><a href="/c">c</a>`;
  await serve(t, (_req, res) => html(res, 200, {}, page));
  const result = await reader({
    maxTextChars: 128, maxLinks: 1, maxJsonLdBlocks: 1, maxJsonLdChars: 100,
  }).readPage({ url: `${URL_BASE}/jobs` });
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(Array.from(result.value.text).length <= 128, true);
  assert.deepEqual(result.value.links, [`${URL_BASE}/a`]);
  assert.equal(result.value.jsonLd.length, 1);
  assert.equal("payload" in (result.value.jsonLd[0] as object), false);

  const hostile = `<script type="application/ld+json">{"@type":"Thing","__proto__":{"polluted":true},"constructor":{"prototype":{"alsoPolluted":true}}}</script><p>safe</p>`;
  await serve(t, (_req, res) => html(res, 200, {}, hostile));
  const hostileResult = await reader().readPage({ url: `${URL_BASE}/hostile` });
  assert.equal(hostileResult.status, "ok");
  if (hostileResult.status !== "ok") return;
  const probe: Record<string, unknown> = {};
  assert.equal(probe.polluted, undefined);
  assert.equal(probe.alsoPolluted, undefined);
  assert.equal(Object.hasOwn(hostileResult.value.jsonLd[0] as object, "__proto__"), true);
  assert.match(JSON.stringify(hostileResult.value.jsonLd[0]), /"__proto__":\{"polluted":true\}/);

  await serve(t, (_req, res) => html(res, 200, {},
    "<script>" + "İ".repeat(1_000) + "</script>" + "<b>".repeat(300) + "</b>".repeat(300)));
  const unicodeRaw = await reader().readPage({ url: `${URL_BASE}/unicode-raw` });
  assert.deepEqual(unicodeRaw, {
    status: "failed", url: `${URL_BASE}/unicode-raw`, code: "limit", sendState: "may_have_been_sent",
  });
  await serve(t, (_req, res) => html(res, 200, {}, "<div></x>".repeat(300)));
  const unmatchedClose = await reader().readPage({ url: `${URL_BASE}/unmatched-close` });
  assert.deepEqual(unmatchedClose, {
    status: "failed", url: `${URL_BASE}/unmatched-close`, code: "limit", sendState: "may_have_been_sent",
  });
  await serve(t, (_req, res) => html(res, 200, {}, "<frame>".repeat(300)));
  const frameDepth = await reader().readPage({ url: `${URL_BASE}/frame-depth` });
  assert.deepEqual(frameDepth, {
    status: "failed", url: `${URL_BASE}/frame-depth`, code: "limit", sendState: "may_have_been_sent",
  });
  await serve(t, (_req, res) => html(res, 200, {}, "<!--x-->".repeat(5_000) + "<p>ok</p>"));
  const commentFlood = await reader().readPage({ url: `${URL_BASE}/comment-flood` });
  assert.equal(commentFlood.status, "ok");
  if (commentFlood.status !== "ok") return;
  assert.equal(commentFlood.value.text, "ok");
  await serve(t, (_req, res) => html(res, 200, {}, "<div>".repeat(300) + "deep" + "</div>".repeat(300)));
  const deepResult = await reader().readPage({ url: `${URL_BASE}/deep` });
  assert.deepEqual(deepResult, {
    status: "failed", url: `${URL_BASE}/deep`, code: "limit", sendState: "may_have_been_sent",
  });
  await serve(t, (_req, res) => html(res, 200, {}, "<template>".repeat(300) + "deep" + "</template>".repeat(300)));
  const templateDeep = await reader().readPage({ url: `${URL_BASE}/template-deep` });
  assert.deepEqual(templateDeep, {
    status: "failed", url: `${URL_BASE}/template-deep`, code: "limit", sendState: "may_have_been_sent",
  });
  await serve(t, (_req, res) => html(res, 200, {},
    `<template><a href="/hidden">hidden</a><script type="application/ld+json">{"hidden":true}</script></template>
     <p>Visible</p><a href="/visible">visible</a>`));
  const templateResult = await reader().readPage({ url: `${URL_BASE}/template` });
  assert.equal(templateResult.status, "ok");
  if (templateResult.status !== "ok") return;
  assert.deepEqual(templateResult.value.links, [`${URL_BASE}/visible`]);
  assert.equal(templateResult.value.jsonLd.length, 0);
  assert.equal(templateResult.value.text, "Visible\nvisible");

  let nested: Record<string, unknown> = { value: "leaf" };
  for (let depth = 0; depth < 30; depth += 1) nested = { next: nested };
  const deepJson = JSON.stringify(nested);
  await serve(t, (_req, res) => html(res, 200, {},
    `<script type="application/ld+json">${deepJson}</script><p>deep</p>`));
  const deepJsonResult = await reader().readPage({ url: `${URL_BASE}/deep-json` });
  assert.equal(deepJsonResult.status, "ok");
  if (deepJsonResult.status !== "ok") return;
  assert.equal(deepJsonResult.value.jsonLd.length, 1);
  assert.match(deepJsonResult.contentHash, /^[0-9a-f]{64}$/);

  await serve(t, (_req, res) => html(res, 200, {}, `<div title="${"<x>".repeat(500)}`));
  const unclosedQuote = await reader().readPage({ url: `${URL_BASE}/unclosed-quote` });
  assert.deepEqual(unclosedQuote, {
    status: "failed", url: `${URL_BASE}/unclosed-quote`, code: "malformed", sendState: "may_have_been_sent",
  });
  await serve(t, (_req, res) => html(res, 200, {}, "<div title=x"));
  const unclosedTag = await reader().readPage({ url: `${URL_BASE}/unclosed-tag` });
  assert.deepEqual(unclosedTag, {
    status: "failed", url: `${URL_BASE}/unclosed-tag`, code: "malformed", sendState: "may_have_been_sent",
  });
  await serve(t, (_req, res) => html(res, 200, {}, "<!<div>".repeat(500)));
  const malformedDeclaration = await reader().readPage({ url: `${URL_BASE}/malformed-declaration` });
  assert.deepEqual(malformedDeclaration, {
    status: "failed", url: `${URL_BASE}/malformed-declaration`, code: "malformed", sendState: "may_have_been_sent",
  });
  await serve(t, (_req, res) => html(res, 200, {}, `<div title="${">" + "<x>".repeat(500)}"x>`));
  const quoteMismatch = await reader().readPage({ url: `${URL_BASE}/quote-mismatch` });
  assert.deepEqual(quoteMismatch, {
    status: "failed", url: `${URL_BASE}/quote-mismatch`, code: "malformed", sendState: "may_have_been_sent",
  });
  await serve(t, (_req, res) => html(res, 200, {},
    `<!-->` + "<div>".repeat(300) + "deep" + "</div>".repeat(300) + `-->`));
  const shortCommentDeep = await reader().readPage({ url: `${URL_BASE}/short-comment-deep` });
  assert.deepEqual(shortCommentDeep, {
    status: "failed", url: `${URL_BASE}/short-comment-deep`, code: "limit", sendState: "may_have_been_sent",
  });
  await serve(t, (_req, res) => html(res, 200, {},
    `<!--x--!>` + "<div>".repeat(300) + "deep" + "</div>".repeat(300) + `-->`));
  const bangCommentDeep = await reader().readPage({ url: `${URL_BASE}/bang-comment-deep` });
  assert.deepEqual(bangCommentDeep, {
    status: "failed", url: `${URL_BASE}/bang-comment-deep`, code: "limit", sendState: "may_have_been_sent",
  });
  await serve(t, (_req, res) => html(res, 200, {},
    `<style_>` + "<div>".repeat(300) + "deep" + "</div>".repeat(300) + `</style>`));
  const rawPrefixDeep = await reader().readPage({ url: `${URL_BASE}/raw-prefix-deep` });
  assert.deepEqual(rawPrefixDeep, {
    status: "failed", url: `${URL_BASE}/raw-prefix-deep`, code: "limit", sendState: "may_have_been_sent",
  });

  await serve(t, (_req, res) => html(res, 200, {}, "< ".repeat(10_000)));
  const manyLessThan = await reader({ maxTextChars: 128 }).readPage({ url: `${URL_BASE}/less-than` });
  assert.equal(manyLessThan.status, "ok");
  if (manyLessThan.status !== "ok") return;
  assert.equal(Array.from(manyLessThan.value.text).length <= 128, true);

  const mutablePolicy = { ...policy, maxLinks: 1, maxTextChars: 128 };
  const fixedReader = createPublicReader(mutablePolicy, { now: () => FIXED_NOW });
  mutablePolicy.maxLinks = 99;
  mutablePolicy.maxTextChars = 100_000;
  await serve(t, (_req, res) => html(res, 200, {}, `<p>${longText}</p><a href="/a">a</a><a href="/b">b</a>`));
  const fixedResult = await fixedReader.readPage({ url: `${URL_BASE}/fixed` });
  assert.equal(fixedResult.status, "ok");
  if (fixedResult.status !== "ok") return;
  assert.deepEqual(fixedResult.value.links, [`${URL_BASE}/a`]);
  assert.equal(Array.from(fixedResult.value.text).length <= 128, true);
});

test("reads RSS 2.0, Atom 1.0 and JSON Feed 1.1 into normalized bounded entries", async (t) => {
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel>
    <title>Neo &amp; Jobs &constructor;</title><link>https://${HOST}/</link><description>Feed</description>
    <item><guid>job-1</guid><link>https://${HOST}/jobs/1</link><title>Engineer</title>
      <description><![CDATA[<p>Role &amp; details</p>]]></description>
      <pubDate>Wed, 23 Dec 2026 09:00:00 GMT</pubDate></item>
    <item><title>External only</title><link>https://external.example/jobs/2</link><description>External</description></item>
  </channel></rss>`;
  const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">
    <title>Neo Atom</title><link rel="alternate" href="https://${HOST}/"/>
    <entry><id>urn:neo:1</id><title>Atom job</title><link rel="alternate" href="/jobs/atom-1"/>
      <summary>Summary text</summary><published>2026-12-23T09:00:00Z</published><updated>2026-12-23T10:00:00Z</updated></entry>
  </feed>`;
  const jsonFeed = {
    version: "https://jsonfeed.org/version/1.1",
    title: "Neo JSON Feed",
    home_page_url: `https://${HOST}/`,
    items: [
      { id: "json-1", url: `/jobs/json-1`, title: "JSON job", summary: "JSON summary", date_published: "2026-12-23T09:00:00Z", date_modified: "2026-12-23T10:00:00Z" },
      { id: "json-2", url: `https://${HOST}/jobs/json-2`, title: "HTML summary", content_html: "<p>HTML <strong>summary</strong></p>" },
      { id: "json-3", url: "https://external.example/jobs/3", title: "External", content_html: "Role &amp; details &hellip;" },
    ],
  };
  await serve(t, (req, res) => {
    if (req.url === "/feed.xml") { res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" }); res.end(rss); }
    else if (req.url === "/atom.xml") { res.writeHead(200, { "content-type": "application/atom+xml; charset=utf-8" }); res.end(atom); }
    else if (req.url === "/feed.json") { res.writeHead(200, { "content-type": "application/feed+json; charset=utf-8" }); res.end(JSON.stringify(jsonFeed)); }
    else { res.writeHead(404); res.end(); }
  });
  const publicReader = reader();

  const rssResult = await publicReader.readFeed({ url: `${URL_BASE}/feed.xml` });
  assert.equal(rssResult.status, "ok");
  if (rssResult.status !== "ok") return;
  assert.equal(rssResult.value.format, "rss");
  assert.equal(rssResult.value.title, "Neo & Jobs &constructor;");
  assert.equal(rssResult.value.siteUrl, `${URL_BASE}/`);
  assert.equal(rssResult.value.entries.length, 2);
  assert.deepEqual(rssResult.value.entries[0], {
    id: "job-1", url: `${URL_BASE}/jobs/1`, title: "Engineer", summary: "Role & details",
    publishedAt: "2026-12-23T09:00:00.000Z", updatedAt: null, contentHash: rssResult.value.entries[0]!.contentHash,
  });
  assert.equal(rssResult.value.entries[1]?.url, null);
  assert.equal(rssResult.value.contentHash, rssResult.contentHash);
  assert.match(rssResult.value.entries[0]!.contentHash, /^[0-9a-f]{64}$/);

  const atomResult = await publicReader.readFeed({ url: `${URL_BASE}/atom.xml` });
  assert.equal(atomResult.status, "ok");
  if (atomResult.status !== "ok") return;
  assert.equal(atomResult.value.format, "atom");
  assert.equal(atomResult.value.title, "Neo Atom");
  assert.equal(atomResult.value.siteUrl, `${URL_BASE}/`);
  assert.equal(atomResult.value.entries.length, 1);
  assert.equal(atomResult.value.entries[0]?.url, `${URL_BASE}/jobs/atom-1`);
  assert.equal(atomResult.value.entries[0]?.title, "Atom job");
  assert.equal(atomResult.value.entries[0]?.summary, "Summary text");
  assert.equal(atomResult.value.entries[0]?.publishedAt, "2026-12-23T09:00:00.000Z");
  assert.equal(atomResult.value.entries[0]?.updatedAt, "2026-12-23T10:00:00.000Z");

  const jsonResult = await publicReader.readFeed({ url: `${URL_BASE}/feed.json` });
  assert.equal(jsonResult.status, "ok");
  if (jsonResult.status !== "ok") return;
  assert.equal(jsonResult.value.format, "jsonfeed");
  assert.equal(jsonResult.value.title, "Neo JSON Feed");
  assert.equal(jsonResult.value.siteUrl, `${URL_BASE}/`);
  assert.equal(jsonResult.value.entries.length, 3);
  assert.equal(jsonResult.value.entries[0]?.url, `${URL_BASE}/jobs/json-1`);
  assert.equal(jsonResult.value.entries[0]?.publishedAt, "2026-12-23T09:00:00.000Z");
  assert.equal(jsonResult.value.entries[1]?.summary, "HTML summary");
  assert.equal(jsonResult.value.entries[2]?.url, null);
  assert.equal(jsonResult.value.entries[2]?.summary, "Role & details …");
});

test("malformed, wrong-format and oversized feeds fail closed", async (t) => {
  const validXml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Neo</title><item><guid>1</guid><title>One</title></item></channel></rss>`;
  const tooMany = `<?xml version="1.0"?><rss version="2.0"><channel><title>Neo</title>
    <item><guid>1</guid></item><item><guid>2</guid></item><item><guid>3</guid></item><item><guid>4</guid></item>
  </channel></rss>`;
  const jsonTooMany = JSON.stringify({
    version: "https://jsonfeed.org/version/1.1", title: "Too many",
    items: [1, 2, 3, 4].map((id) => ({ id: String(id), title: "Job" })),
  });
  await serve(t, (req, res) => {
    switch (req.url) {
      case "/malformed.xml": res.writeHead(200, { "content-type": "application/rss+xml" }); res.end("<rss><channel>"); break;
      case "/wrong.xml": res.writeHead(200, { "content-type": "application/xml" }); res.end("<document/>"); break;
      case "/malformed.json": res.writeHead(200, { "content-type": "application/feed+json" }); res.end("{not json"); break;
      case "/bad-version.json": res.writeHead(200, { "content-type": "application/feed+json" });
        res.end(JSON.stringify({ version: "https://jsonfeed.org/version/2", items: [] })); break;
      case "/wrong.json": res.writeHead(200, { "content-type": "application/json" }); res.end(validXml); break;
      case "/too-many.xml": res.writeHead(200, { "content-type": "application/rss+xml" }); res.end(tooMany); break;
      case "/too-many.json": res.writeHead(200, { "content-type": "application/feed+json" }); res.end(jsonTooMany); break;
      case "/doctype.xml": res.writeHead(200, { "content-type": "application/rss+xml" });
        res.end(`<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss version="2.0"><channel><title>&xxe;</title></channel></rss>`); break;
      case "/mismatch.xml": res.writeHead(200, { "content-type": "application/rss+xml" });
        res.end(`<rss version="2.0"><channel><title>broken</channel></rss>`); break;
      case "/bad-version.xml": res.writeHead(200, { "content-type": "application/rss+xml" });
        res.end(`<rss version="0.91"><channel></channel></rss>`); break;
      case "/bad-namespace.xml": res.writeHead(200, { "content-type": "application/atom+xml" });
        res.end(`<feed><title>not Atom</title></feed>`); break;
      case "/unclosed-quote.json": res.writeHead(200, { "content-type": "application/feed+json" });
        res.end(JSON.stringify({ version: "https://jsonfeed.org/version/1.1", title: "Bad",
          items: [{ id: "1", content_html: `<div title="${"<x>".repeat(500)}` }] })); break;
      case "/element-flood.xml": res.writeHead(200, { "content-type": "application/rss+xml" });
        res.end(`<rss version="2.0"><channel><title>Flood</title>${"<x/>".repeat(10_001)}</channel></rss>`); break;
      case "/html.html": res.writeHead(200, { "content-type": "text/html" }); res.end("<p>not a feed</p>"); break;
      default: res.writeHead(404); res.end();
    }
  });
  const publicReader = reader();
  for (const [path, code] of [
    ["/malformed.xml", "malformed"],
    ["/wrong.xml", "malformed"],
    ["/malformed.json", "malformed"],
    ["/bad-version.json", "malformed"],
    ["/wrong.json", "malformed"],
    ["/too-many.xml", "limit"],
    ["/too-many.json", "limit"],
    ["/doctype.xml", "malformed"],
    ["/mismatch.xml", "malformed"],
    ["/bad-version.xml", "malformed"],
    ["/bad-namespace.xml", "malformed"],
    ["/unclosed-quote.json", "malformed"],
    ["/element-flood.xml", "limit"],
    ["/html.html", "content_type"],
  ] as const) {
    const result = await publicReader.readFeed({ url: `${URL_BASE}${path}` });
    assert.deepEqual(result, {
      status: "failed", url: `${URL_BASE}${path}`, code, sendState: "may_have_been_sent",
    }, path);
  }
});


test("self-closing non-void tags stay inert, implied head closes and Atom text stays literal", async (t) => {
  await serve(t, (_req, res) => html(res, 200, {},
    `<script/>window.secret = "DO_NOT_EXTRACT";</script>
     <style/>.secret-style{color:red}</style>
     <textarea/>DO_NOT_EXTRACT_FORM</textarea>
     <template/><a href="/hidden">hidden</a><script type="application/ld+json">{"hidden":true}</script></template>
     <p>Visible</p>`));
  const selfClosing = await reader().readPage({ url: `${URL_BASE}/self-closing` });
  assert.equal(selfClosing.status, "ok");
  if (selfClosing.status !== "ok") return;
  assert.equal(selfClosing.value.text, "Visible");
  assert.deepEqual(selfClosing.value.links, []);
  assert.equal(selfClosing.value.jsonLd.length, 0);

  await serve(t, (_req, res) => html(res, 200, {},
    `<html><head><title>T</title><meta name="description" content="D"><body><p>Hello <b>world</b></p><a href="/x">x</a></body></html>`));
  const implicitHead = await reader().readPage({ url: `${URL_BASE}/implicit-head` });
  assert.equal(implicitHead.status, "ok");
  if (implicitHead.status !== "ok") return;
  assert.equal(implicitHead.value.title, "T");
  assert.equal(implicitHead.value.text, "Hello world\nx");
  assert.deepEqual(implicitHead.value.links, [`${URL_BASE}/x`]);

  await serve(t, (req, res) => {
    if (req.url !== "/atom-text.xml") { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": "application/atom+xml" });
    res.end(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry>
      <id>1</id><title>E</title><summary type="text">Use &lt;script&gt; tags</summary>
      <content type="text">Compare a &lt; b</content></entry></feed>`);
  });
  const atomText = await reader().readFeed({ url: `${URL_BASE}/atom-text.xml` });
  assert.equal(atomText.status, "ok");
  if (atomText.status !== "ok") return;
  assert.equal(atomText.value.entries[0]?.summary, "Use <script> tags");
});


test("head template/text, foreign and XHTML self-closing, optional end tags and Atom MIME types", async (t) => {
  await serve(t, (_req, res) => html(res, 200, {},
    `<head><title>T</title><template><p>SECRET_TEXT</p><a href="/hidden">x</a>
     <script type="application/ld+json">{"hidden":true}</script></template></head>
     <body><p>Visible</p><a href="/visible">v</a></body>`));
  const headTemplate = await reader().readPage({ url: `${URL_BASE}/head-template` });
  assert.equal(headTemplate.status, "ok");
  if (headTemplate.status !== "ok") return;
  assert.equal(headTemplate.value.text, "Visible\nv");
  assert.deepEqual(headTemplate.value.links, [`${URL_BASE}/visible`]);
  assert.equal(headTemplate.value.jsonLd.length, 0);

  await serve(t, (_req, res) => html(res, 200, {}, `<head><title>T</title>HEAD_BODY_TEXT</body>`));
  const headText = await reader().readPage({ url: `${URL_BASE}/head-text` });
  assert.equal(headText.status, "ok");
  if (headText.status !== "ok") return;
  assert.equal(headText.value.text, "HEAD_BODY_TEXT");

  await serve(t, (_req, res) => html(res, 200, {},
    `<svg>${'<path d="M0 0"/>'.repeat(300)}</svg><p>Visible</p>`));
  const svg = await reader().readPage({ url: `${URL_BASE}/svg` });
  assert.equal(svg.status, "ok");
  if (svg.status !== "ok") return;
  assert.equal(svg.value.text, "Visible");

  await serve(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/xhtml+xml" });
    res.end(`<?xml version="1.0"?>
      <html xmlns="http://www.w3.org/1999/xhtml"><head><title>T</title></head><body>
      <script src="a.js"/><p>HiddenText</p><script>window.secret</script><p>Visible</p></body></html>`);
  });
  const xhtml = await reader().readPage({ url: `${URL_BASE}/xhtml` });
  assert.equal(xhtml.status, "ok");
  if (xhtml.status !== "ok") return;
  assert.match(xhtml.value.text, /^HiddenText\s+Visible$/);

  await serve(t, (_req, res) => html(res, 200, {},
    `<ul>${"<li>item".repeat(300)}</ul><p>${"para".repeat(300)}`));
  const optional = await reader().readPage({ url: `${URL_BASE}/optional` });
  assert.equal(optional.status, "ok");
  if (optional.status !== "ok") return;
  assert.match(optional.value.text, /item\s+item/);

  await serve(t, (req, res) => {
    if (req.url !== "/atom-mime.xml") { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": "application/atom+xml" });
    res.end(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry>
      <id>1</id><title>E</title>
      <summary type="text/html">&lt;p&gt;Hello &lt;b&gt;world&lt;/b&gt;&lt;/p&gt;</summary>
      </entry><entry><id>2</id><title>E2</title>
      <summary type="application/xhtml+xml"><div xmlns="http://www.w3.org/1999/xhtml"><script>secret</script><p>Xhtml <b>text</b></p></div></summary>
      </entry></feed>`);
  });
  const atomMime = await reader().readFeed({ url: `${URL_BASE}/atom-mime.xml` });
  assert.equal(atomMime.status, "ok");
  if (atomMime.status !== "ok") return;
  assert.equal(atomMime.value.entries[0]?.summary, "Hello world");
  assert.equal(atomMime.value.entries[1]?.summary, "Xhtml text");
});

test("template scopes stay inert, block floods keep text, comment/attribute/namespace edges", async (t) => {
  await serve(t, (_req, res) => html(res, 200, {},
    `<p>before<template><div>SECRET_TEXT</div><a href="/hidden">hidden</a>
     <script type="application/ld+json">{"hidden":true}</script></template><p>Visible</p>`));
  const templateScope = await reader().readPage({ url: `${URL_BASE}/template-scope` });
  assert.equal(templateScope.status, "ok");
  if (templateScope.status !== "ok") return;
  assert.doesNotMatch(templateScope.value.text, /SECRET_TEXT|hidden/);
  assert.match(templateScope.value.text, /before/);
  assert.match(templateScope.value.text, /Visible/);
  assert.deepEqual(templateScope.value.links, []);
  assert.equal(templateScope.value.jsonLd.length, 0);

  await serve(t, (_req, res) => html(res, 200, {}, `${"<p></p>".repeat(8_193)}<p>Hello</p>`));
  const blockFlood = await reader().readPage({ url: `${URL_BASE}/block-flood` });
  assert.equal(blockFlood.status, "ok");
  if (blockFlood.status !== "ok") return;
  assert.equal(blockFlood.value.text, "Hello");

  await serve(t, (_req, res) => html(res, 200, {}, `<!-- ---><p>Visible</p><!-- end --><div @click="x" 1foo="y">Attrs</div>`));
  const edges = await reader().readPage({ url: `${URL_BASE}/edges` });
  assert.equal(edges.status, "ok");
  if (edges.status !== "ok") return;
  assert.match(edges.value.text, /^Visible\s+Attrs$/);

  await serve(t, (_req, res) => html(res, 200, {}, `<svg/><math/><p>Visible</p>`));
  const foreign = await reader().readPage({ url: `${URL_BASE}/foreign-root` });
  assert.equal(foreign.status, "ok");
  if (foreign.status !== "ok") return;
  assert.equal(foreign.value.text, "Visible");


  await serve(t, (_req, res) => html(res, 200, {},
    `<div><template></div>SECRET_TEXT<a href="/hidden">hidden</a>
     <script type="application/ld+json">{"hidden":true}</script></template><p>Visible</p>`));
  const closingTemplate = await reader().readPage({ url: `${URL_BASE}/closing-template` });
  assert.equal(closingTemplate.status, "ok");
  if (closingTemplate.status !== "ok") return;
  assert.doesNotMatch(closingTemplate.value.text, /SECRET_TEXT|hidden/);
  assert.match(closingTemplate.value.text, /Visible/);
  assert.deepEqual(closingTemplate.value.links, []);
  assert.equal(closingTemplate.value.jsonLd.length, 0);

  await serve(t, (_req, res) => html(res, 200, {}, `${"<p></p>".repeat(16_384)}<p>Hello</p>`));
  const closingFlood = await reader({ maxResponseBytes: 2_000_000 }).readPage({ url: `${URL_BASE}/closing-block` });
  assert.equal(closingFlood.status, "ok");
  if (closingFlood.status !== "ok") return;
  assert.equal(closingFlood.value.text, "Hello");

  await serve(t, (_req, res) => html(res, 200, {}, `${"<p> </p>".repeat(8_190)}<p>Hello</p>`));
  const whitespaceFlood = await reader({ maxResponseBytes: 2_000_000 }).readPage({ url: `${URL_BASE}/whitespace-block` });
  assert.equal(whitespaceFlood.status, "ok");
  if (whitespaceFlood.status !== "ok") return;
  assert.equal(whitespaceFlood.value.text, "Hello");


  await serve(t, (_req, res) => html(res, 200, {}, `<select>${"<optgroup><option>".repeat(300)}</select><p>Visible</p>`));
  const optgroups = await reader().readPage({ url: `${URL_BASE}/optgroups` });
  assert.equal(optgroups.status, "ok");
  if (optgroups.status !== "ok") return;
  assert.match(optgroups.value.text, /Visible/);

  await serve(t, (_req, res) => html(res, 200, {}, `<div><template>${"<div>".repeat(254)}${"</p>".repeat(50_000)}`));
  const blockedClosings = await reader({ maxResponseBytes: 2_000_000 }).readPage({ url: `${URL_BASE}/blocked-closings` });
  assert.equal(blockedClosings.status, "failed");
  if (blockedClosings.status !== "failed") return;
  assert.equal(blockedClosings.code, "limit");

  await serve(t, (req, res) => {
    if (req.url !== "/atom-prefixed.xml") { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": "application/atom+xml" });
    res.end(`<?xml version="1.0"?><atom:feed xmlns:atom="http://www.w3.org/2005/Atom">
      <atom:title>T</atom:title><atom:entry><atom:id>1</atom:id>
      <atom:title type="html">&lt;b&gt;Hi&lt;/b&gt;</atom:title>
      <atom:summary type="html">Use &lt;script&gt; tags</atom:summary></atom:entry></atom:feed>`);
  });
  const prefixed = await reader().readFeed({ url: `${URL_BASE}/atom-prefixed.xml` });
  assert.equal(prefixed.status, "ok");
  if (prefixed.status !== "ok") return;
  assert.equal(prefixed.value.entries[0]?.title, "Hi");
  assert.equal(prefixed.value.entries[0]?.summary, null);
});

test("reads bounded plain JSON and refuses other types, malformed bodies and oversized structures", async (t) => {
  const body = JSON.stringify({ jobs: [{ id: 1, title: "Nurse \u2013 Lagos" }], total: 1 });
  const deep = `${"[".repeat(40)}${"]".repeat(40)}`;
  await serve(t, (req, res) => {
    const json = { "content-type": "application/json; charset=utf-8", etag: '"v1"' };
    switch (req.url) {
      case "/jobs": assert.equal(req.headers.accept, "application/json"); res.writeHead(200, json).end(body); break;
      case "/reordered": res.writeHead(200, json).end(JSON.stringify({ total: 1, jobs: [{ title: "Nurse \u2013 Lagos", id: 1 }] })); break;
      case "/malformed": res.writeHead(200, json).end("{not json"); break;
      case "/nodes": res.writeHead(200, json).end(`[${"0,".repeat(100_000)}0]`); break;
      case "/deep": res.writeHead(200, json).end(deep); break;
      case "/feed": res.writeHead(200, { "content-type": "application/feed+json" }).end(body); break;
      case "/html": html(res, 200, {}, "<p>Sign in</p>"); break;
      case "/denied": res.writeHead(403, json).end(body); break;
      default: res.writeHead(404).end();
    }
  });
  const publicReader = reader({ maxResponseBytes: 512 * 1024 });
  const read = await publicReader.readJson({ url: `${URL_BASE}/jobs` });
  assert.ok(read.status === "ok");
  assert.deepEqual(read.value, JSON.parse(body));
  assert.equal(read.bytes, Buffer.byteLength(body));
  assert.equal(read.etag, '"v1"');
  const reordered = await publicReader.readJson({ url: `${URL_BASE}/reordered` });
  assert.equal(reordered.status === "ok" && reordered.contentHash, read.contentHash);
  for (const [path, code] of [
    ["/malformed", "malformed"], ["/nodes", "limit"], ["/deep", "limit"], ["/feed", "content_type"], ["/html", "content_type"],
  ] as const) {
    assert.deepEqual(await publicReader.readJson({ url: `${URL_BASE}${path}` }), {
      status: "failed", url: `${URL_BASE}${path}`, code, sendState: "may_have_been_sent",
    }, path);
  }
  assert.equal((await publicReader.readJson({ url: `${URL_BASE}/denied` })).status, "denied");
});
