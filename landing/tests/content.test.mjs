import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { CAPABILITIES, DEFAULT_ENTRY, DISTRICTS, EXAMPLES, MENU, STATUS, onWhatsApp, whatsappEntry, whatsappHref } from "../city/config.js";
import { MESSAGE_TYPES, SCENARIOS, validateScenarios } from "../city/scenarios.js";
import { BUSINESS_TYPES } from "../city/business.js";
import { routeIntent } from "../city/intent.js";

const html = readFileSync(new URL("../landing-parent.html", import.meta.url), "utf8");
const chatSource = readFileSync(new URL("../city/chat.js", import.meta.url), "utf8");

test("every scenario is complete, reachable and uses known message types", () => {
  assert.deepEqual(validateScenarios(SCENARIOS, CAPABILITIES), []);
});

test("every capability has a scenario, a known district and a public status", () => {
  const districtIds = new Set(DISTRICTS.map((district) => district.id));
  for (const [id, capability] of Object.entries(CAPABILITIES)) {
    assert.ok(SCENARIOS[id], `${id} has no scenario`);
    assert.ok(districtIds.has(capability.district), `${id} points to unknown district ${capability.district}`);
    assert.ok(STATUS[capability.status], `${id} has unknown status ${capability.status}`);
    assert.ok(capability.entry.length > 0 && capability.entry.length <= 120, `${id} entry message length`);
  }
});

test("each district is reachable from a capability and named on the page", () => {
  for (const district of DISTRICTS) {
    assert.ok(Object.values(CAPABILITIES).some((capability) => capability.district === district.id), `${district.id} has no capability`);
    assert.ok(html.includes(district.name), `${district.name} is not on the page`);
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

test("FAQ structured data matches the visible questions", () => {
  const block = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g) ?? [];
  const graphs = block.map((tag) => JSON.parse(tag.replace(/^<script[^>]*>/, "").replace(/<\/script>$/, "").replace(/__NEO_[A-Z_]+__/g, "https://example.test")));
  const faq = graphs.flatMap((graph) => graph["@graph"] ?? [graph]).find((node) => node["@type"] === "FAQPage");
  assert.ok(faq, "FAQPage JSON-LD present");
  const visible = [...html.matchAll(/<details><summary>([^<]+)<\/summary>/g)].map((match) => match[1]);
  assert.deepEqual(faq.mainEntity.map((entry) => entry.name), visible);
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
});

test("free-text inputs have no name, so a form submitted without JavaScript never puts typed words in the URL", () => {
  const inputs = [...html.matchAll(/<input\b[^>]*>/g)].map((match) => match[0]);
  assert.ok(inputs.length >= 2);
  for (const input of inputs) assert.doesNotMatch(input, /\bname=/, input);
});

test("the copy has no emoji, exclamation marks or stock marketing phrases", () => {
  const modules = ["config.js", "scenarios.js", "business.js", "builder.js", "main.js", "chat.js"].map((name) => readFileSync(new URL(`../city/${name}`, import.meta.url), "utf8"));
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
  assert.ok(paths.has("main.js") && paths.has("poster.jpg"));
  for (const path of paths) assert.ok(existsSync(new URL(`../city/${path}`, import.meta.url)), `${path} is referenced but missing`);
  const font = html.match(/\/assets\/fonts\/([\w./-]+\.woff2)/)?.[1];
  assert.ok(font && existsSync(new URL(`../../platform/neo-api/assets/fonts/${font}`, import.meta.url)), `font ${font} missing`);
});

test("the list of places beside the map covers every district once", () => {
  const listed = [...html.matchAll(/<button type="button" data-district="(\w+)"><span class="place">([^<]+)<\/span>/g)].map((match) => [match[1], match[2]]);
  assert.deepEqual(listed.map(([id]) => id).sort(), DISTRICTS.map((district) => district.id).sort());
  for (const [id, name] of listed) assert.equal(name, DISTRICTS.find((district) => district.id === id).name, id);
});
