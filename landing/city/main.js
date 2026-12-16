// Neo city landing page controller.
//
// Loads after the static page has painted. Every feature degrades: without this
// script the page is a complete, crawlable document with working WhatsApp links;
// without WebGL2 (or on a slow or constrained device) the lightweight map offers
// the same districts, conversation and calls to action.

import { CAPABILITIES, DISTRICTS, EVENTS, STATUS, districtById, whatsappEntry, whatsappHref } from "./config.js";
import { routeIntent } from "./intent.js";
import { INITIAL_STATE, createStore } from "./store.js";
import { createConversation, renderMessage, statusBadge } from "./chat.js";
import { markerPoint, project, viewProjection, viewFor } from "./camera.js";
import { BUSINESS_TYPES } from "./business.js";
import { mountBuilder } from "./builder.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const config = readConfig();
const params = new URLSearchParams(location.search);
const capture = params.get("capture") === "poster";
const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");
const reducedMotion = () => capture || motionQuery.matches;
const store = createStore({ ...INITIAL_STATE });

/** District → the demonstration it opens when selected on the map. */
const DISTRICT_DEMO = { shopping: "shop", business: "payments", logistics: "delivery", stadium: "competition", events: "events", travel: "travel", academy: "academy", homes: "homes" };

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
const ALLOWED_KEYS = new Set(["kind", "capability", "district", "source", "placement", "mode", "reason", "type", "fps", "quality", "lcp", "cls", "area"]);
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
  window.neoAnalytics.push(event);
  window.dispatchEvent(new CustomEvent("neo:analytics", { detail: event }));
  if (config.analyticsEndpoint && navigator.sendBeacon) {
    try { navigator.sendBeacon(config.analyticsEndpoint, JSON.stringify(event)); } catch { /* best effort */ }
  }
}

addEventListener("error", (event) => {
  const area = String(event.filename ?? "").includes("/city/") ? "city" : "page";
  track(EVENTS.error, { area });
});
addEventListener("unhandledrejection", () => track(EVENTS.error, { area: "promise" }));

// ---------------------------------------------------------------- WhatsApp links
function upgradeWhatsAppLinks(root = document) {
  for (const link of $$("[data-wa]", root)) {
    const href = whatsappHref(config.whatsappNumber, whatsappEntry(link.dataset.wa));
    if (href) {
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener";
      link.removeAttribute("aria-disabled");
    }
    if (!link.dataset.tracked) {
      link.dataset.tracked = "1";
      link.addEventListener("click", () => track(EVENTS.whatsapp, { capability: link.dataset.wa || "general", placement: link.dataset.placement ?? "page" }));
    }
  }
}

// ---------------------------------------------------------------- conversation panel
const panel = $("#neo-panel");
let lastTrigger = null;
const chat = createConversation({
  store,
  root: panel,
  whatsappNumber: config.whatsappNumber,
  track,
  reducedMotion,
  onOpen: () => {
    document.body.classList.add("panel-open");
    // Move focus into the panel at every width; on desktop it is otherwise the last thing in the page.
    if (!panel.contains(document.activeElement)) $(".panel-head h2", panel)?.focus({ preventScroll: true });
  },
});

store.subscribe((state) => {
  document.body.classList.toggle("panel-open", state.panelOpen);
  // On single-column layouts the sheet covers the dimmed story, so take the story out of reach while it is open.
  const story = $(".story");
  if (story) story.inert = state.panelOpen && matchMedia("(max-width: 63.99em)").matches;
  if (!state.panelOpen && lastTrigger && document.activeElement && panel.contains(document.activeElement)) lastTrigger.focus({ preventScroll: true });
});
// Only conversation state redraws the panel; hover, scroll scenes and pulses do not.
let chatView = null;
store.subscribe((state) => {
  if (chatView && chatView.threads === state.threads && chatView.active === state.active && chatView.panelOpen === state.panelOpen) return;
  chatView = { threads: state.threads, active: state.active, panelOpen: state.panelOpen };
  chat.render();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && store.get().panelOpen) chat.close();
});

// Rive status indicator, only when the published .riv exists (see city/rive/README.md).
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
const finalForm = $("#final-intent-form");
const finalInput = $("#final-intent-input");
const finalResult = $("#final-intent-result");

function resultNode(result, slot) {
  slot.replaceChildren();
  const line = document.createElement("p");
  line.className = "intent-line";
  if (result.kind === "match") {
    const capability = CAPABILITIES[result.capability];
    const district = districtById(capability.district);
    line.append(Object.assign(document.createElement("span"), { className: "dot", style: `--c:${district.colour}` }));
    line.append(document.createTextNode(`${capability.title} · ${district.name}`));
    if (result.matched.length) {
      const why = document.createElement("span");
      why.className = "why";
      why.textContent = ` because you mentioned “${result.matched.slice(0, 2).join("”, “")}”`;
      line.append(why);
    }
    slot.append(line);
    return;
  }
  const messages = {
    ambiguous: result.prompt ?? "Which of these did you mean?",
    greeting: "Hi 👋 Here's what Neo can do. Pick one or tell me more.",
    unsupported: `Neo doesn't cover ${result.topic} in this preview. Try one of these instead:`,
    none: "I couldn't match that to something in this preview. Try one of these:",
    empty: "Tell Neo what you'd like to get done, or pick an example.",
  };
  line.textContent = messages[result.kind] ?? messages.none;
  slot.append(line);
  const options = result.kind === "ambiguous" ? result.options : result.kind === "empty" ? [] : ["homes", "shop", "competition", "payments"];
  if (options.length) {
    const list = document.createElement("div");
    list.className = "intent-options";
    for (const option of options) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "chip chip-choice";
      button.style.setProperty("--c", districtById(CAPABILITIES[option].district).colour);
      button.textContent = CAPABILITIES[option].title;
      button.addEventListener("click", () => {
        lastTrigger = button;
        startCapability(option, { source: "clarify" });
        resultNode({ kind: "match", capability: option, matched: [], slots: {} }, slot);
      });
      list.append(button);
    }
    slot.append(list);
  }
}

function bringCityIntoView() {
  const stage = $(".stage");
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  if (rect.bottom < innerHeight * 0.4 || rect.top > innerHeight * 0.6) {
    scrollTo({ top: scrollY + rect.top, behavior: reducedMotion() ? "auto" : "smooth" });
  }
}

/** The eight steps of section 28, in order. */
function startCapability(capabilityId, { source, slots, entry, typed } = {}) {
  const capability = CAPABILITIES[capabilityId];
  // 1–2. Capability identified; select its district.
  track(EVENTS.district, { district: capability.district, source });
  track(EVENTS.capability, { capability: capabilityId, source });
  // 3–4. Camera moves and the district lights up (the scene reacts to `focus`).
  store.set({ focus: capability.district, hover: null });
  // 5–8. Neo's conversation opens, shows the interface, completes the task and offers WhatsApp.
  chat.open(capabilityId, { source, slots, entry, typed });
}

function handleRequest(text, source, slot) {
  const result = routeIntent(text);
  track(EVENTS.intent, { kind: result.kind, capability: result.capability ?? null, source });
  resultNode(result, slot);
  if (result.kind === "match") {
    startCapability(result.capability, { source, slots: result.slots, entry: result.entry, typed: text });
  } else if (result.kind === "greeting") {
    chat.openMenu(source);
  }
  return result;
}

for (const [form, input, slot, source] of [[heroForm, heroInput, heroResult, "hero"], [finalForm, finalInput, finalResult, "final"]]) {
  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    lastTrigger = input;
    const value = input.value;
    const result = handleRequest(value, `${source}_typed`, slot);
    if (result.kind === "match" && source === "final") bringCityIntoView();
    if (result.kind === "empty") input.focus();
  });
}

for (const chip of $$("[data-example]")) {
  chip.addEventListener("click", () => {
    lastTrigger = chip;
    const slot = chip.closest("[data-intent-area]")?.querySelector("[data-intent-result]") ?? heroResult;
    const input = chip.closest("[data-intent-area]")?.querySelector("input");
    if (input) input.value = chip.dataset.example;
    handleRequest(chip.dataset.example, "example", slot);
    if (chip.closest("#start")) bringCityIntoView();
  });
}

for (const trigger of $$("[data-open-menu]")) {
  trigger.addEventListener("click", (event) => {
    event.preventDefault();
    lastTrigger = trigger;
    track(EVENTS.heroCta, { type: "preview" });
    chat.openMenu("cta");
  });
}

for (const trigger of $$("[data-demo]")) {
  trigger.addEventListener("click", () => {
    lastTrigger = trigger;
    startCapability(trigger.dataset.demo, { source: trigger.dataset.source ?? "section" });
  });
}

$$("[data-hero-cta]").forEach((link) => link.addEventListener("click", () => track(EVENTS.heroCta, { type: link.dataset.heroCta })));

// ---------------------------------------------------------------- district markers and map
const markerLayer = $("#city-markers");
const markers = new Map();
function buildMarkers() {
  markerLayer.replaceChildren();
  for (const district of DISTRICTS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "marker";
    button.tabIndex = -1;
    button.style.setProperty("--c", district.colour);
    button.dataset.district = district.id;
    const capability = CAPABILITIES[DISTRICT_DEMO[district.id]];
    button.setAttribute("aria-label", `${district.name}, ${district.kind}. ${capability.title}.`);
    const label = document.createElement("span");
    label.className = "marker-label";
    label.textContent = capability.short === "Payments" ? "Business" : district.kind.replace(" district", "").replace("School and academy", "Academy").replace("Football stadium", "Stadium");
    button.append(Object.assign(document.createElement("span"), { className: "marker-dot" }), label);
    button.addEventListener("click", () => {
      lastTrigger = button;
      selectDistrict(district.id, "map");
    });
    button.addEventListener("pointerenter", () => store.set({ hover: district.id }));
    button.addEventListener("pointerleave", () => store.get().hover === district.id && store.set({ hover: null }));
    button.addEventListener("focus", () => store.set({ hover: district.id }));
    button.addEventListener("blur", () => store.get().hover === district.id && store.set({ hover: null }));
    markerLayer.append(button);
    markers.set(district.id, button);
  }
}

function selectDistrict(id, source) {
  startCapability(DISTRICT_DEMO[id], { source });
}

// Story copy sits over the city. A district label that would land on top of it is tucked away
// (the district stays reachable from the intent box and the Explore list), unless it is in focus.
const OCCLUDERS = ".story :is(h1, h2, h3, p, .kicker, .button, .intent, .card, .chip)";
const TEXT_BLOCKS = new Set(["H1", "H2", "H3", "P"]);
let copyRects = [];
let measureQueued = false;
function measureCopy() {
  measureQueued = false;
  const rects = [];
  const range = document.createRange();
  for (const element of document.querySelectorAll(OCCLUDERS)) {
    const box = element.getBoundingClientRect();
    if (box.bottom < 0 || box.top > innerHeight || box.width === 0) continue;
    if (TEXT_BLOCKS.has(element.tagName)) {
      range.selectNodeContents(element);
      for (const line of range.getClientRects()) if (line.width > 0) rects.push(line);
    } else rects.push(box);
  }
  copyRects = rects;
  placeMarkers();
}
function queueMeasure() {
  if (measureQueued) return;
  measureQueued = true;
  requestAnimationFrame(measureCopy);
}
addEventListener("scroll", queueMeasure, { passive: true });
addEventListener("resize", queueMeasure, { passive: true });
document.fonts?.ready.then(queueMeasure);

function overlapsCopy(x, y, button) {
  const width = button.offsetWidth || 120;
  const height = (button.offsetHeight || 36) + 10;
  const pad = 6;
  const left = x - width / 2 - pad, right = x + width / 2 + pad, top = y - height - pad, bottom = y + pad;
  return copyRects.some((r) => r.left < right && r.right > left && r.top < bottom && r.bottom > top);
}

let projector = null;
function placeMarkers() {
  if (!projector) return;
  const state = store.get();
  for (const [id, button] of markers) {
    const point = projector(markerPoint(id));
    const focused = state.focus === id;
    button.hidden = !point.visible;
    button.style.transform = `translate3d(${point.x.toFixed(1)}px, ${point.y.toFixed(1)}px, 0)`;
    button.classList.toggle("is-focus", focused);
    button.classList.toggle("is-hover", state.hover === id);
    button.classList.toggle("is-tucked", !focused && point.visible && overlapsCopy(point.x, point.y, button));
  }
}
store.subscribe(placeMarkers);
queueMeasure();

/** Lightweight mode: project markers onto the poster using the same camera as the scene. */
function posterProjector() {
  const visual = $(".stage-visual");
  const poster = $(".poster img");
  return (point) => {
    const box = visual.getBoundingClientRect();
    const natural = poster?.naturalWidth ? poster.naturalWidth / poster.naturalHeight : 1.6;
    const scale = Math.max(box.width / natural, box.height);
    const drawnW = natural * scale, drawnH = scale;
    const view = viewFor(null, natural, { scene: "meet" });
    const { matrix } = viewProjection(view, natural);
    const p = project(matrix, point, drawnW, drawnH);
    return { x: p.x - (drawnW - box.width) / 2, y: p.y - (drawnH - box.height) / 2, visible: p.visible };
  };
}

// ---------------------------------------------------------------- render mode
const canvas = $("#city-canvas");
let city = null;
// The view the visitor (or the page) asked for most recently. It is set before scene.js
// finishes loading, so the toggle and late imports agree on what should be on screen.
let wantedMode = null;
let fullAttempt = 0;
const modeButton = $("#mode-toggle");

function preferredMode() {
  const forced = params.get("view");
  if (forced === "lite" || forced === "3d") return { mode: forced === "3d" ? "full" : "lite", reason: "url" };
  try {
    const saved = localStorage.getItem("neo-city-view");
    if (saved === "lite" || saved === "full") return { mode: saved, reason: "saved" };
  } catch { /* storage unavailable */ }
  const connection = navigator.connection;
  if (connection?.saveData) return { mode: "lite", reason: "save-data" };
  if (connection && /(^|-)2g$/.test(connection.effectiveType ?? "")) return { mode: "lite", reason: "slow-network" };
  if ((navigator.deviceMemory ?? 8) <= 1) return { mode: "lite", reason: "low-memory" };
  return { mode: "full", reason: "default" };
}

function qualityTier(QUALITY) {
  const memory = navigator.deviceMemory ?? 8;
  const cores = navigator.hardwareConcurrency ?? 8;
  const coarse = matchMedia("(pointer: coarse)").matches;
  if (params.get("quality") && QUALITY[params.get("quality")]) return QUALITY[params.get("quality")];
  if (memory <= 2 || cores <= 4) return QUALITY.low;
  if (coarse || innerWidth < 900) return QUALITY.medium;
  return QUALITY.high;
}

function setMode(mode, reason) {
  document.body.dataset.mode = mode;
  store.set({ mode });
  modeButton.textContent = mode === "full" ? "Use the light view" : "Show the 3D city";
  track(EVENTS.renderMode, { mode, reason });
}

async function enterFull(reason) {
  wantedMode = "full";
  const attempt = ++fullAttempt;
  try {
    const { createCity, QUALITY } = await import("./scene.js");
    // The visitor chose the light view (or asked again) while the renderer was loading.
    if (attempt !== fullAttempt || wantedMode !== "full") return;
    const quality = qualityTier(QUALITY);
    city?.destroy();
    city = createCity(canvas, {
      store,
      quality,
      reducedMotion,
      onFrame: placeMarkers,
      onPerformance: ({ fps, quality: tier, final }) => {
        track(EVENTS.performance, { fps, quality: tier, type: "fps" });
        // Still under 20 fps at the lowest resolution: the light view serves this device better.
        if (final && fps < 20 && !params.get("view")) {
          track(EVENTS.fallback, { reason: "slow-frames" });
          enterLite("slow-frames");
        }
      },
      onLost: (status) => {
        if (status === "failed") { track(EVENTS.fallback, { reason: "context-lost" }); enterLite("context-lost"); }
      },
    });
    projector = city.project;
    setMode("full", reason);
    const created = city;
    requestAnimationFrame(() => {
      // The visitor may have switched to the light view before this frame.
      if (city !== created || wantedMode !== "full") return;
      document.body.classList.add("city-live");
      placeMarkers();
    });
    if (capture) document.body.classList.add("capture");
  } catch (error) {
    console.warn("Neo city fell back to the light view:", error?.message ?? error);
    track(EVENTS.fallback, { reason: /WebGL2/.test(String(error?.message)) ? "no-webgl2" : "init-error" });
    enterLite("unsupported");
  }
}

function enterLite(reason) {
  wantedMode = "lite";
  fullAttempt += 1;
  city?.destroy();
  city = null;
  document.body.classList.remove("city-live");
  projector = posterProjector();
  setMode("lite", reason);
  placeMarkers();
}

modeButton?.addEventListener("click", () => {
  const next = wantedMode === "lite" ? "full" : "lite";
  try { localStorage.setItem("neo-city-view", next); } catch { /* ignore */ }
  if (next === "lite") enterLite("visitor");
  else enterFull("visitor");
});

addEventListener("resize", () => {
  if (store.get().mode === "lite") placeMarkers();
}, { passive: true });

// Registered once: the canvas outlives switches between the 3D and light views.
$("#city-canvas")?.addEventListener("cityselect", (event) => {
  if (store.get().mode === "full" && event.detail.district) selectDistrict(event.detail.district, "canvas");
});

// ---------------------------------------------------------------- scroll story
function observeScenes() {
  let userFocusAt = 0;
  store.subscribe((state) => { if (state.panelOpen) userFocusAt = performance.now(); });
  const blocks = $$("[data-focus]");
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const scene = entry.target.closest("[data-scene]")?.dataset.scene ?? "meet";
      const focus = entry.target.dataset.focus || null;
      const state = store.get();
      $$(".progress a").forEach((link) => link.classList.toggle("is-current", link.hash === `#${entry.target.closest("[data-scene]")?.id}`));
      if (state.panelOpen || performance.now() - userFocusAt < 800) {
        store.set({ scene });
        continue;
      }
      store.set({ scene, focus: focus === "none" ? null : focus });
    }
  }, { rootMargin: "-45% 0px -45% 0px" });
  blocks.forEach((block) => observer.observe(block));
}

// ---------------------------------------------------------------- business platform (section 11)
function mountBusiness() {
  const root = $("#platform-demo");
  if (!root) return;
  const tabs = $("[data-business-tabs]", root);
  const view = $("[data-business-view]", root);
  const select = (type, user) => {
    for (const button of $$("button", tabs)) button.setAttribute("aria-selected", String(button.dataset.type === type.id));
    const district = districtById(CAPABILITIES[type.capability].district);
    view.style.setProperty("--c", district.colour);
    const bubble = (from, text) => Object.assign(document.createElement("p"), { className: `pb-bubble from-${from}`, textContent: text });
    const conversation = document.createElement("div");
    conversation.className = "pb-chat";
    conversation.append(bubble("user", type.ask), bubble("neo", type.reply));
    const workflow = renderMessage({ type: "timeline", title: "Workflow", items: type.workflow.map((label, index) => ({ label, state: index < 2 ? "done" : index === 2 ? "active" : "todo" })) }, {});
    const form = renderMessage({ type: "form", ...type.form }, {});
    const dashboard = renderMessage({ type: "dashboard", ...type.dashboard, rows: [] }, {});
    const footer = document.createElement("div");
    footer.className = "pb-foot";
    const tryIt = Object.assign(document.createElement("button"), { type: "button", className: "button button-quiet", textContent: "Try it in the chat" });
    tryIt.addEventListener("click", () => { lastTrigger = tryIt; startCapability(type.capability, { source: "platform" }); });
    const sample = Object.assign(document.createElement("span"), { className: "fine", textContent: "Sample conversation and figures" });
    footer.append(statusBadge(type.capability), sample, tryIt);
    view.replaceChildren(conversation, form, workflow, dashboard, footer);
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
    if (!["ArrowRight", "ArrowLeft"].includes(event.key)) return;
    const buttons = $$("button", tabs);
    const index = buttons.indexOf(document.activeElement);
    const next = buttons[(index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length];
    next.focus();
    next.click();
  });
  select(BUSINESS_TYPES[0], false);
}

// ---------------------------------------------------------------- start
function showAvailability() {
  for (const node of $$("[data-status-for]")) node.replaceChildren(statusBadge(node.dataset.statusFor));
  for (const node of $$("[data-status-note]")) node.textContent = STATUS[CAPABILITIES[node.dataset.statusNote]?.status]?.note ?? "";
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
  buildMarkers();
  upgradeWhatsAppLinks();
  showAvailability();
  mountBusiness();
  const builder = $("#builder");
  if (builder) mountBuilder(builder, { track, reducedMotion, onStage: (stage) => { if (stage === "payment") store.set({ pulse: { district: "stadium", event: "payment", at: performance.now() } }); } });
  observeScenes();
  measureVitals();
  track(EVENTS.view, { mode: preferredMode().mode });
  const { mode, reason } = preferredMode();
  if (mode === "lite") {
    enterLite(reason);
  } else {
    projector = posterProjector();
    placeMarkers();
    wantedMode = "full";
    modeButton.textContent = "Use the light view";
    const go = () => { if (wantedMode === "full" && !city) enterFull(reason); };
    if (capture) go();
    else if ("requestIdleCallback" in window) requestIdleCallback(go, { timeout: 1200 });
    else setTimeout(go, 200);
  }
  // Deep links carry a capability id only, never visitor text.
  if (params.get("demo") && CAPABILITIES[params.get("demo")]) startCapability(params.get("demo"), { source: "url" });
}

start();
