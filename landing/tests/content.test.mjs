import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { CAPABILITIES, DEFAULT_ENTRY, EXAMPLES, MENU, STATUS, onWhatsApp, whatsappEntry, whatsappHref } from "../city/config.js";
import { MESSAGE_TYPES, SCENARIOS, validateScenarios } from "../city/scenarios.js";
import { BUSINESS_TYPES } from "../city/business.js";
import { routeIntent } from "../city/intent.js";

const html = readFileSync(new URL("../landing-parent.html", import.meta.url), "utf8");
const notFound = readFileSync(new URL("../landing-404.html", import.meta.url), "utf8");
const chatSource = readFileSync(new URL("../city/chat.js", import.meta.url), "utf8");

test("every scenario is complete, reachable and uses known message types", () => {
  assert.deepEqual(validateScenarios(SCENARIOS, CAPABILITIES), []);
});

test("every capability has a scenario and a public status", () => {
  for (const [id, capability] of Object.entries(CAPABILITIES)) {
    assert.ok(SCENARIOS[id], `${id} has no scenario`);
    assert.ok(STATUS[capability.status], `${id} has unknown status ${capability.status}`);
    assert.ok(capability.entry.length > 0 && capability.entry.length <= 120, `${id} entry message length`);
  }
});

test("menu items, examples and business types resolve to real capabilities", () => {
  for (const item of MENU) if (!["more", "activities"].includes(item.id)) assert.ok(CAPABILITIES[item.id], `menu ${item.id}`);
  for (const example of EXAMPLES) assert.equal(routeIntent(example).kind, "match", `example "${example}" must route`);
  for (const type of BUSINESS_TYPES) assert.ok(CAPABILITIES[type.capability], `business type ${type.id} -> ${type.capability}`);
});

test("the chat renderer registry covers every message type", () => {
  for (const type of MESSAGE_TYPES) {
    assert.match(chatSource, new RegExp(`\\b${type}\\s*[:(]`), `no renderer for ${type}`);
  }
});

test("the page names no feature and loads no sample chat until the owner has confirmed the feature works", () => {
  const structuredData = html.match(/<script type="application\/ld\+json">[\s\S]*?<\/script>/g) ?? [];
  assert.equal(html.match(/<script\b/g).length, structuredData.length, "structured data is the only script");
  // The exact words on the page, so any new claim has to be added here on purpose.
  const words = html.slice(html.indexOf("<body>")).replace(/<[^>]+>/g, "\n").split("\n").map((line) => line.trim()).filter(Boolean);
  assert.deepEqual(words, [
    "Skip to content", "Neo",
    "Get things done", "on WhatsApp.", "Message Neo", "__NEO_CHAT_NOTE__",
    "Questions",
    "What is Neo?", "An assistant you message on WhatsApp. Say what you need in your own words.",
    "Do I need an app?", "No. Neo works in WhatsApp.",
    "Neo Commerce Labs Ltd", "Privacy", "Terms", "Data deletion", "Docs",
  ]);
  for (const [, value] of html.matchAll(/<meta (?:name|property)="(?:og:)?description" content="([^"]*)"/g)) assert.equal(value, "Neo is an assistant you message on WhatsApp.");
});

test("the page uses one configured number and no hardcoded WhatsApp links", () => {
  assert.doesNotMatch(html, /wa\.me\/\d/);
  assert.doesNotMatch(html, /\+?234\s?\d{3}\s?\d{3}\s?\d{4}/);
  for (const placeholder of ["__NEO_CHAT_LINK__", "__NEO_CHAT_NOTE__", "__NEO_PARENT_ORIGIN__"]) {
    assert.ok(html.includes(placeholder), `${placeholder} placeholder missing`);
  }
});

test("FAQ structured data matches the visible questions and answers", () => {
  const block = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g) ?? [];
  const graphs = block.map((tag) => JSON.parse(tag.replace(/^<script[^>]*>/, "").replace(/<\/script>$/, "").replace(/__NEO_[A-Z_]+__/g, "https://example.test")));
  const faq = graphs.flatMap((graph) => graph["@graph"] ?? [graph]).find((node) => node["@type"] === "FAQPage");
  assert.ok(faq, "FAQPage JSON-LD present");
  const visible = [...html.matchAll(/<details><summary>([^<]+)<\/summary><p>([^<]+)<\/p><\/details>/g)].map((match) => ({ q: match[1], a: match[2] }));
  assert.deepEqual(faq.mainEntity.map((entry) => ({ q: entry.name, a: entry.acceptedAnswer.text })), visible);
});

test("WhatsApp links accept only plausible numbers and encode the entry message", () => {
  assert.equal(whatsappHref("+234 800 000 0000", "Hi Neo, I want to sell clothes."), "https://wa.me/2348000000000?text=Hi%20Neo%2C%20I%20want%20to%20sell%20clothes.");
  assert.equal(whatsappHref("", "Hi"), undefined);
  assert.equal(whatsappHref("1234", "Hi"), undefined);
  assert.equal(whatsappHref("12345678901234567", "Hi"), undefined);
  assert.equal(whatsappHref("javascript:alert(1)", "Hi"), undefined);
});

test("only capabilities Neo handles on WhatsApp today get their own entry message", () => {
  for (const [id, capability] of Object.entries(CAPABILITIES)) {
    const live = capability.status === "available" || capability.status === "beta";
    assert.equal(onWhatsApp(id), live, id);
    assert.equal(whatsappEntry(id), live ? capability.entry : DEFAULT_ENTRY, id);
  }
  assert.equal(whatsappEntry("unknown"), DEFAULT_ENTRY);
  assert.equal(onWhatsApp("toString"), false);
  assert.equal(whatsappEntry("toString"), DEFAULT_ENTRY);
});

test("the copy has no emoji, exclamation marks or stock marketing phrases", () => {
  const modules = ["config.js", "scenarios.js", "business.js", "main.js", "chat.js"].map((name) => readFileSync(new URL(`../city/${name}`, import.meta.url), "utf8"));
  const stock = /unlock the power|seamless|say goodbye to|revolutioni[sz]e|game.?changer|supercharge|effortless|cutting.edge|next.generation|world.class|elevate your|a world of possibilities/i;
  for (const source of [html, ...modules]) {
    assert.doesNotMatch(source, /\p{Extended_Pictographic}/u);
    assert.doesNotMatch(source, stock);
  }
  for (const [, value] of html.matchAll(/(?:aria-label|placeholder|alt|content)="([^"]*)"/g)) assert.doesNotMatch(value, /!/, value);
  const visibleText = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(visibleText, /!/);
});

test("every landing asset the page references exists", () => {
  const paths = new Set([...html.matchAll(/\/assets\/landing\/city\/([\w./-]+)/g)].map((match) => match[1]));
  assert.ok(paths.has("og-neo-city.jpg"));
  for (const path of paths) assert.ok(existsSync(new URL(`../city/${path}`, import.meta.url)), `${path} is referenced but missing`);
  const fonts = new Set([html, notFound].flatMap((page) => [...page.matchAll(/\/assets\/fonts\/([\w./-]+\.woff2)/g)].map((match) => match[1])));
  assert.equal(fonts.size, 2);
  for (const font of fonts) assert.ok(existsSync(new URL(`../../platform/neo-api/assets/fonts/${font}`, import.meta.url)), `font ${font} missing`);
});

test("the pages keep to the house rules that can be read from the source", () => {
  const modules = ["config.js", "scenarios.js", "business.js", "main.js", "chat.js"].map((name) => readFileSync(new URL(`../city/${name}`, import.meta.url), "utf8"));
  for (const source of [html, notFound, ...modules]) assert.doesNotMatch(source, /[·•]|&(?:middot|bull|#183|#8226|#x0*b7|#x2022);/i, "no middot labels");
  for (const source of modules) assert.doesNotMatch(source, /["'`]#(?:[0-9a-f]{3}|[0-9a-f]{6})["'`]/i, "colours come from the named tokens");
  const [parentCss, notFoundCss] = [html, notFound].map((page) => page.match(/<style>([\s\S]*?)<\/style>/)[1]);
  for (const css of [parentCss, notFoundCss]) {
    assert.doesNotMatch(css, /gradient|text-transform|border-(?:left|right|inline)|border-width|inset -?[3-6]px|infinite|transition: all/);
    assert.equal(css.match(/font-display: swap/g).length, css.match(/url\("\/assets\/fonts/g).length);
    for (const [, value] of css.matchAll(/font: ([^;]+);/g)) assert.match(value, /inherit$|var\(--(?:display|body)\)$/);
    assert.deepEqual(new Set([...css.matchAll(/font-family: ([^;]+);/g)].map((match) => match[1])), new Set(["Ojuju", '"Source Sans 3"', '"Neo fallback"', ...(css === parentCss ? ["var(--display)"] : [])]));
    assert.match(css, /--display: Ojuju, "Neo fallback",/);
    assert.match(css, /--body: "Source Sans 3", "Neo fallback",/);
    assert.match(css, css === parentCss ? /a:active, summary:active \{ opacity/ : /a:active \{ opacity/, "every control answers a press");
    assert.match(css, /prefers-reduced-motion: reduce/);
    const rules = css.slice(css.indexOf("}", css.indexOf(":root")));
    assert.doesNotMatch(rules, /#[0-9a-f]{3,8}\b|rgb|hsl/i, "colours come from the named tokens");
    assert.deepEqual([...rules.matchAll(/font(?:-weight)?: (\d+)/g)].map((match) => match[1]).filter((weight) => !["400", "700"].includes(weight)), []);
  }
  for (const page of [html, notFound]) assert.match(page, /<link rel="preload" href="\/assets\/fonts\/ojuju\/Ojuju\.woff2"/);
  const fallback = /@font-face \{ font-family: "Neo fallback";[^}]+\}/;
  assert.equal(notFoundCss.match(fallback)[0], parentCss.match(fallback)[0]);
  // The 404 page repeats a few tokens because it loads nothing else.
  const tokens = (css) => new Map([...css.matchAll(/(--[a-z-]+): (#[0-9a-f]{6}|[^;{}]*sans-serif);/g)].map((match) => [match[1], match[2]]));
  const shared = tokens(notFoundCss);
  assert.equal(shared.size, 7);
  shared.delete("--action-hover"); // only the 404 page has an ink button
  for (const [name, value] of shared) assert.equal(value, tokens(parentCss).get(name), `${name} differs on the 404 page`);
});
