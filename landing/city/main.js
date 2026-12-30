// Neo landing page controller.
//
// Loads after the static page has painted. Without this script the page is a complete,
// crawlable document with working WhatsApp links.

import { CAPABILITIES, EVENTS, whatsappEntry, whatsappHref } from "./config.js";
import { routeIntent } from "./intent.js";
import { INITIAL_STATE, createStore } from "./store.js";
import { createConversation, renderMessage, statusBadge } from "./chat.js";
import { BUSINESS_TYPES } from "./business.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const config = readConfig();
const params = new URLSearchParams(location.search);
const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
const reducedMotion = () => motionQuery.matches;
const store = createStore({ ...INITIAL_STATE });

function readConfig() {
  try {
    return JSON.parse($("#neo-config")?.textContent ?? "{}");
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- analytics
// Privacy: events carry ids and coarse buckets only. Typed text, phone numbers and
// form contents are never included. Without a configured sink events stay on the page
// (window.neoAnalytics) for tag managers or tests to read.
const ALLOWED_KEYS = new Set(["kind", "capability", "source", "placement", "type", "lcp", "area"]);
const MAX_ANALYTICS = 200;
window.neoAnalytics = window.neoAnalytics ?? [];
function track(name, props = {}) {
  const safe = {};
  for (const [key, value] of Object.entries(props)) {
    if (!ALLOWED_KEYS.has(key)) continue;
    if (typeof value === "number") safe[key] = Math.round(value);
    else if (typeof value === "string" && value.length <= 40 && /^[\w .:-]*$/.test(value)) safe[key] = value;
    else if (value === null) safe[key] = null;
  }
  const event = { event: name, ...safe, at: Date.now() };
  if (window.neoAnalytics.length >= MAX_ANALYTICS) window.neoAnalytics.splice(0, window.neoAnalytics.length - MAX_ANALYTICS + 1);
  window.neoAnalytics.push(event);
  window.dispatchEvent(new CustomEvent("neo:analytics", { detail: event }));
  if (config.analyticsEndpoint && navigator.sendBeacon) {
    try { navigator.sendBeacon(config.analyticsEndpoint, JSON.stringify(event)); } catch { /* best effort */ }
  }
}

addEventListener("error", (event) => {
  const area = String(event.filename ?? "").includes("/landing/") ? "landing" : "page";
  track(EVENTS.error, { area });
});
addEventListener("unhandledrejection", () => track(EVENTS.error, { area: "promise" }));

// ---------------------------------------------------------------- WhatsApp links
function upgradeWhatsAppLinks(root = document) {
  for (const link of $$("[data-wa]", root)) {
    const href = whatsappHref(config.whatsappNumber, whatsappEntry(link.dataset.wa));
    if (!href) {
      // No number in this environment: the link stays an ordinary link to #start, where the note says so.
      continue;
    }
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener";
    if (!link.dataset.tracked) {
      link.dataset.tracked = "1";
      link.addEventListener("click", () => track(EVENTS.whatsapp, { capability: link.dataset.wa || "general", placement: link.dataset.placement ?? "page" }));
    }
  }
}

// ---------------------------------------------------------------- conversation panel
const panel = $("#neo-panel");
let lastTrigger = null;
const chat = createConversation({ store, root: panel, whatsappNumber: config.whatsappNumber, track, reducedMotion });

panel.addEventListener("close", () => {
  if (panel.open) return; // opened again before this event arrived
  // The answer under the request box was about the conversation that just closed.
  heroResult?.replaceChildren();
  // Focus goes back to the control that opened it. A suggestion is hidden until focus is
  // back in its form, so go through the form's button.
  if (lastTrigger?.closest(".examples")) $("#intent-form button[type=submit]")?.focus({ preventScroll: true });
  lastTrigger?.focus({ preventScroll: true });
});
// Only conversation state redraws the dialog; a change of status does not.
let chatView = null;
store.subscribe((state) => {
  if (chatView && chatView.threads === state.threads && chatView.active === state.active && chatView.panelOpen === state.panelOpen) return;
  chatView = { threads: state.threads, active: state.active, panelOpen: state.panelOpen };
  chat.render();
});

// Rive status indicator, only when the published .riv exists (see rive/README.md).
let rive = null;
let riveMounting = null;
let riveFailed = false;
function mountRive() {
  if (!config.rive || rive || riveFailed) return;
  riveMounting ??= mountRiveOnce().finally(() => { riveMounting = null; });
}
async function mountRiveOnce() {
  const canvas = $("[data-rive-status]", panel);
  if (!canvas) return;
  try {
    const { mountRiveStatus } = await import("./rive-status.js");
    rive = await mountRiveStatus(canvas, { basePath: "/assets/landing/city", state: store.get().status });
    panel.classList.add("has-rive");
    store.subscribe((state) => rive?.setState(state.status));
  } catch {
    rive = null;
    riveFailed = true;
    panel.classList.remove("has-rive");
  }
}
store.subscribe((state) => {
  panel.dataset.status = state.status;
  if (state.panelOpen) mountRive();
});

// ---------------------------------------------------------------- intent routing (section 28)
const heroForm = $("#intent-form");
const heroInput = $("#intent-input");
const heroResult = $("#intent-result");

function resultNode(result, slot) {
  slot.replaceChildren();
  // Nothing typed: focus goes to the field, which shows the suggestions.
  if (result.kind === "empty") return;
  const line = document.createElement("p");
  line.className = "intent-line";
  if (result.kind === "match") {
    line.textContent = `Showing “${CAPABILITIES[result.capability].title}”`;
    if (result.matched.length) {
      const why = document.createElement("span");
      why.className = "why";
      why.textContent = ` because you mentioned “${result.matched.slice(0, 2).join("”, “")}”.`;
      line.append(why);
    }
    slot.append(line);
    return;
  }
  const messages = {
    ambiguous: result.prompt ?? "Which of these did you mean?",
    greeting: "Hi. Pick one or say what you need.",
    unsupported: `This preview doesn’t cover ${result.topic}. Try one of these:`,
    none: "I can’t do that here. Try one of these:",
  };
  line.textContent = messages[result.kind] ?? messages.none;
  slot.append(line);
  const options = result.kind === "ambiguous" ? result.options : ["homes", "shop", "competition", "payments"];
  if (options.length) {
    const list = document.createElement("div");
    list.className = "intent-options";
    for (const option of options) {
      if (!Object.hasOwn(CAPABILITIES, option)) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "choice choice-option";
      const label = document.createElement("span");
      label.textContent = CAPABILITIES[option].title;
      button.append(label, statusBadge(option, { short: true }));
      button.addEventListener("click", () => {
        // This button is replaced below, so focus returns to the input the visitor typed in.
        lastTrigger = heroInput;
        startCapability(option, { source: "clarify" });
        resultNode({ kind: "match", capability: option, matched: [], slots: {} }, slot);
      });
      list.append(button);
    }
    slot.append(list);
  }
}

function startCapability(capabilityId, { source, slots, entry, typed } = {}) {
  track(EVENTS.capability, { capability: capabilityId, source });
  chat.open(capabilityId, { source, slots, entry, typed });
}

function handleRequest(text, source, slot) {
  const result = routeIntent(text);
  track(EVENTS.intent, { kind: result.kind, capability: result.capability ?? null, source });
  resultNode(result, slot);
  // In a short window the answer would land below the fold.
  slot.scrollIntoView({ block: "nearest" });
  if (result.kind === "match") {
    startCapability(result.capability, { source, slots: result.slots, entry: result.entry, typed: text });
  } else if (result.kind === "greeting") {
    chat.openMenu();
  }
  return result;
}

// Suggestions show while the field has focus; pressing one must not take that focus away first (Safari).
$(".examples")?.addEventListener("pointerdown", (event) => event.preventDefault());
// On phones they then stay: closing them would move the page from under the next tap.
heroInput?.addEventListener("focus", () => $(".ask").classList.add("was-used"), { once: true });

heroForm?.addEventListener("submit", (event) => {
  event.preventDefault();
  lastTrigger = heroInput;
  const result = handleRequest(heroInput.value, "hero_typed", heroResult);
  if (result.kind === "empty") heroInput.focus();
});

for (const example of $$("[data-example]")) {
  example.addEventListener("click", () => {
    lastTrigger = example;
    heroInput.value = example.dataset.example;
    handleRequest(example.dataset.example, "example", heroResult);
  });
}

for (const trigger of $$("[data-demo]")) {
  trigger.addEventListener("click", () => {
    lastTrigger = trigger;
    startCapability(trigger.dataset.demo, { source: trigger.dataset.source ?? "section" });
  });
}

$$("[data-hero-cta]").forEach((link) => link.addEventListener("click", () => track(EVENTS.heroCta, { type: link.dataset.heroCta })));

// ---------------------------------------------------------------- business platform (section 11)
function mountBusiness() {
  const root = $("#platform-demo");
  if (!root) return;
  const tabs = $("[data-business-tabs]", root);
  const view = $("[data-business-view]", root);
  const select = (type, user) => {
    for (const button of $$("button", tabs)) {
      const selected = button.dataset.type === type.id;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    const question = Object.assign(document.createElement("p"), { className: "msg msg-you", textContent: type.ask });
    const dashboard = renderMessage({ type: "dashboard", stats: type.stats }, {});
    const footer = document.createElement("p");
    footer.className = "pb-foot";
    const tryIt = Object.assign(document.createElement("button"), { type: "button", className: "text-button", textContent: "Try it" });
    tryIt.setAttribute("aria-label", `Try it: ${type.label}`);
    tryIt.addEventListener("click", () => { lastTrigger = tryIt; startCapability(type.capability, { source: "platform" }); });
    const sample = Object.assign(document.createElement("span"), { className: "fine", textContent: "Sample figures" });
    footer.append(tryIt, statusBadge(type.capability, { short: true }), sample);
    view.replaceChildren(question, dashboard, footer);
    view.setAttribute("aria-label", `${type.label} example`);
    if (user) track(EVENTS.businessType, { type: type.id });
  };
  tabs.replaceChildren(...BUSINESS_TYPES.map((type) => {
    const button = document.createElement("button");
    button.type = "button";
    button.role = "tab";
    button.dataset.type = type.id;
    button.textContent = type.label;
    button.setAttribute("aria-controls", "platform-view");
    button.addEventListener("click", () => select(type, true));
    return button;
  }));
  tabs.addEventListener("keydown", (event) => {
    const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (!(event.key in keys) && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const buttons = $$("button", tabs);
    const index = buttons.indexOf(document.activeElement);
    const next = event.key === "Home" ? buttons[0] : event.key === "End" ? buttons.at(-1) : buttons[(index + keys[event.key] + buttons.length) % buttons.length];
    next.focus();
    next.click();
  });
  select(BUSINESS_TYPES[0], false);
}

// ---------------------------------------------------------------- start
function showAvailability() {
  for (const node of $$("[data-status-for]")) node.replaceChildren(statusBadge(node.dataset.statusFor, { short: true }));
}

function measureVitals() {
  try {
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      const last = entries[entries.length - 1];
      if (last) track(EVENTS.performance, { type: "lcp", lcp: last.startTime });
    }).observe({ type: "largest-contentful-paint", buffered: true });
  } catch { /* unsupported */ }
}

function start() {
  document.documentElement.classList.add("js");
  upgradeWhatsAppLinks();
  showAvailability();
  mountBusiness();
  measureVitals();
  track(EVENTS.view);
  // Deep links carry a capability id only, never visitor text.
  const demo = params.get("demo");
  if (demo && Object.hasOwn(CAPABILITIES, demo)) startCapability(demo, { source: "url" });
}

start();
