import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { CAPABILITIES, DEFAULT_ENTRY, EXAMPLES, MENU, STATUS, onWhatsApp, whatsappEntry, whatsappHref } from "../city/config.js";
import { MESSAGE_TYPES, SCENARIOS, validateScenarios } from "../city/scenarios.js";
import { BUSINESS_TYPES } from "../city/business.js";
import { routeIntent } from "../city/intent.js";

const html = readFileSync(new URL("../landing-parent.html", import.meta.url), "utf8");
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
  for (const example of EXAMPLES) {
    assert.equal(routeIntent(example).kind, "match", `example "${example}" must route`);
    assert.ok(html.includes(`data-example="${example}"`), `example "${example}" missing from the hero`);
  }
  for (const type of BUSINESS_TYPES) assert.ok(CAPABILITIES[type.capability], `business type ${type.id} -> ${type.capability}`);
});

test("the chat renderer registry covers every message type", () => {
  for (const type of MESSAGE_TYPES) {
    assert.match(chatSource, new RegExp(`\\b${type}\\s*[:(]`), `no renderer for ${type}`);
  }
});

test("the page uses one configured number and no hardcoded WhatsApp links", () => {
  assert.doesNotMatch(html, /wa\.me\/\d/);
  assert.doesNotMatch(html, /\+?234\s?\d{3}\s?\d{3}\s?\d{4}/);
  for (const placeholder of ["__NEO_CHAT_HREF__", "__NEO_CONFIG_JSON__", "__NEO_PARENT_ORIGIN__"]) {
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

test("static no-JS availability badges match config.js", () => {
  const badges = [...html.matchAll(/data-status-for="([^"]+)">\s*<span class="badge badge-([^"]+)">([^<]+)<\/span>/g)];
  assert.ok(badges.length >= 3, "expected static status badges");
  for (const [, id, statusKey, label] of badges) {
    assert.ok(Object.hasOwn(CAPABILITIES, id), `unknown static status capability ${id}`);
    assert.equal(statusKey, CAPABILITIES[id].status, `${id} static badge class`);
    assert.equal(label, STATUS[CAPABILITIES[id].status].short, `${id} static badge label`);
  }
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

test("free-text inputs have no name, so a form submitted without JavaScript never puts typed words in the URL", () => {
  const inputs = [...html.matchAll(/<input\b[^>]*>/g)].map((match) => match[0]);
  assert.ok(inputs.length >= 2);
  for (const input of inputs) assert.doesNotMatch(input, /\bname=/, input);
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
  assert.ok(paths.has("main.js") && paths.has("og-neo-city.jpg"));
  for (const path of paths) assert.ok(existsSync(new URL(`../city/${path}`, import.meta.url)), `${path} is referenced but missing`);
  const font = html.match(/\/assets\/fonts\/([\w./-]+\.woff2)/)?.[1];
  assert.ok(font && existsSync(new URL(`../../platform/neo-api/assets/fonts/${font}`, import.meta.url)), `font ${font} missing`);
});
