// Neo city landing page controller.
//
// Loads after the static page has painted. Every feature degrades: without this
// script the page is a complete, crawlable document with working WhatsApp links;
// without WebGL2 (or on a slow or constrained device) the lightweight map offers
// the same districts, conversation and calls to action.

import { CAPABILITIES, DISTRICTS, EVENTS, whatsappEntry, whatsappHref } from "./config.js";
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

/** Where focus goes when the panel closes: the control that opened it, or the place it belongs to. */
function returnFocus(state) {
  const target = lastTrigger?.isConnected ? lastTrigger : $(`.places [data-district="${state.focus}"]`) ?? heroInput;
  target?.focus({ preventScroll: true });
}

/**
 * The panel opens beside (wide) or under (narrow) the city, so the city must be in view, not the title above it.
 * When the city is not sticky (phones held sideways) the panel fills the screen and there is nothing to bring up.
 */
const wideLayout = matchMedia("(min-width: 64em)");
function bringCityIntoView() {
  const visual = $(".stage-visual");
  if (!visual || getComputedStyle(visual).position !== "sticky") return;
  const band = $(".stage").getBoundingClientRect().top;
  const header = $(".site-header")?.getBoundingClientRect().height ?? 0;
  if (band <= header) return;
  scrollBy({ top: band - header, behavior: reducedMotion() ? "auto" : "smooth" });
}

let wasOpen = false;
store.subscribe((state) => {
  if (state.panelOpen === wasOpen) return;
  wasOpen = state.panelOpen;
  if (state.panelOpen) bringCityIntoView();
  document.body.classList.toggle("panel-open", state.panelOpen);
  // While the conversation is open, the page it covers is out of reach. The page heading stays
  // in the accessibility tree (it has nothing to focus); the header and the city stay usable.
  for (const node of $$(".hero > :not(h1), .story > *, main > .section, .site-footer")) node.inert = state.panelOpen;
  if (!state.panelOpen && panel.contains(document.activeElement)) returnFocus(state);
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

function resultNode(result, slot) {
  slot.replaceChildren();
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
    greeting: "Hi. Here's what Neo can do. Pick one or tell me more.",
    unsupported: `This preview doesn't cover ${result.topic}. Try one of these instead:`,
    none: "I can't help with that in this preview. Try one of these:",
    empty: "Type what you need, or pick an example.",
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
      button.className = "choice";
      button.textContent = CAPABILITIES[option].title;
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

// ---------------------------------------------------------------- district markers and places
// The map shows a small dot per district and one street-sign label: the district under the
// pointer or keyboard focus, otherwise the one in view. The list of places beside the map is
// the keyboard and screen-reader route to the same districts.
const markerLayer = $("#city-markers");
const markers = new Map();
const places = $$(".places [data-district]");

function hoverHandlers(element, id) {
  element.addEventListener("pointerenter", () => store.set({ hover: id }));
  element.addEventListener("pointerleave", () => store.get().hover === id && store.set({ hover: null }));
  element.addEventListener("focus", () => store.set({ hover: id }));
  element.addEventListener("blur", () => store.get().hover === id && store.set({ hover: null }));
}

function buildMarkers() {
  markerLayer.replaceChildren();
  for (const district of DISTRICTS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "marker";
    button.tabIndex = -1;
    button.dataset.district = district.id;
    const label = document.createElement("span");
    label.className = "marker-label";
    label.textContent = district.name;
    button.append(label);
    button.addEventListener("click", () => {
      lastTrigger = button;
      selectDistrict(district.id, "map");
    });
    hoverHandlers(button, district.id);
    markerLayer.append(button);
    markers.set(district.id, button);
  }
  for (const place of places) {
    place.addEventListener("click", () => {
      lastTrigger = place;
      selectDistrict(place.dataset.district, "places");
    });
    hoverHandlers(place, place.dataset.district);
  }
}

function selectDistrict(id, source) {
  startCapability(DISTRICT_DEMO[id], { source });
}

let projector = null;
function placeMarkers() {
  if (!projector) return;
  const state = store.get();
  const active = state.hover ?? state.focus;
  for (const [id, button] of markers) {
    const point = projector(markerPoint(id));
    button.hidden = !point.visible;
    button.style.transform = `translate3d(${point.x.toFixed(1)}px, ${point.y.toFixed(1)}px, 0)`;
    button.classList.toggle("is-active", active === id);
  }
}
store.subscribe(placeMarkers);

let currentPlace;
store.subscribe((state) => {
  if (state.focus === currentPlace) return;
  currentPlace = state.focus;
  for (const place of places) place.setAttribute("aria-current", String(state.focus === place.dataset.district));
});

/** Lightweight mode: project markers onto the poster using the same camera as the scene. */
function posterProjector() {
  const visual = $(".city-frame");
  const poster = $(".poster");
  // Before the image has loaded, its width and height attributes give the same ratio.
  return (point) => {
    const box = visual.getBoundingClientRect();
    const natural = poster.naturalWidth ? poster.naturalWidth / poster.naturalHeight : poster.width / poster.height;
    const scale = Math.max(box.width / natural, box.height);
    const drawnW = natural * scale, drawnH = scale;
    const view = viewFor(null, natural);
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
  modeButton.textContent = mode === "full" ? "Show a still image" : "Show the 3D city";
  track(EVENTS.renderMode, { mode, reason });
}

/** Below this frame rate at the lowest resolution, the still image serves the device better. */
const MIN_FPS = 20;
/** The 3D city starts once the page is idle, and at the latest after this long. */
const CITY_START_TIMEOUT_MS = 1200;
const CITY_START_FALLBACK_MS = 200;

async function enterFull(reason) {
  wantedMode = "full";
  const attempt = ++fullAttempt;
  try {
    const { createCity, QUALITY } = await import("./scene.js");
    // The visitor chose the still image (or asked again) while the renderer was loading.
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
        if (final && fps < MIN_FPS && !params.get("view")) {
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
      // The visitor may have switched to the still image before this frame.
      if (city !== created || wantedMode !== "full") return;
      document.body.classList.add("city-live");
      placeMarkers();
    });
    if (capture) document.body.classList.add("capture");
  } catch (error) {
    console.warn("Neo city fell back to the still image:", error?.message ?? error);
    track(EVENTS.fallback, { reason: /WebGL2/.test(String(error?.message)) ? "no-webgl2" : "init-error" });
    enterLite("unsupported");
    // This device cannot draw the 3D city, so do not offer it.
    modeButton.hidden = true;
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

// Registered once: the canvas outlives switches between the 3D city and the still image.
$("#city-canvas")?.addEventListener("cityselect", (event) => {
  if (store.get().mode !== "full" || !event.detail.district) return;
  // The canvas is not focusable, so closing the panel returns focus to the matching place.
  lastTrigger = null;
  selectDistrict(event.detail.district, "canvas");
});
$(".poster")?.addEventListener("load", () => placeMarkers());

// ---------------------------------------------------------------- scroll story
/** After the visitor opens a conversation, scrolling does not move the camera away for this long. */
const SCROLL_GRACE_MS = 800;

function observeScenes() {
  let userFocusAt = 0;
  store.subscribe((state) => { if (state.panelOpen) userFocusAt = performance.now(); });
  const blocks = $$("[data-focus]");
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const scene = entry.target.dataset.scene ?? "meet";
      const focus = entry.target.dataset.focus || null;
      const state = store.get();
      if (state.panelOpen || performance.now() - userFocusAt < SCROLL_GRACE_MS) {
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
  const bubble = (from, text) => Object.assign(document.createElement("p"), { className: `msg msg-${from}`, textContent: text });
  const select = (type, user) => {
    for (const button of $$("button", tabs)) {
      const selected = button.dataset.type === type.id;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    const conversation = document.createElement("div");
    conversation.className = "pb-chat";
    conversation.append(bubble("you", type.ask), bubble("neo", type.reply));
    const flow = document.createElement("ol");
    flow.className = "pb-flow";
    flow.setAttribute("aria-label", "What happens next");
    flow.append(...type.workflow.map((label) => Object.assign(document.createElement("li"), { textContent: label })));
    const dashboard = renderMessage({ type: "dashboard", ...type.dashboard, rows: [] }, {});
    const footer = document.createElement("p");
    footer.className = "pb-foot";
    const tryIt = Object.assign(document.createElement("button"), { type: "button", className: "text-button", textContent: "Try this conversation" });
    tryIt.addEventListener("click", () => { lastTrigger = tryIt; startCapability(type.capability, { source: "platform" }); });
    const sample = Object.assign(document.createElement("span"), { className: "fine", textContent: "Sample figures" });
    footer.append(tryIt, statusBadge(type.capability), sample);
    view.replaceChildren(conversation, flow, dashboard, footer);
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
  const orient = () => tabs.setAttribute("aria-orientation", wideLayout.matches ? "vertical" : "horizontal");
  orient();
  wideLayout.addEventListener("change", orient);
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
  for (const node of $$("[data-status-for]")) node.replaceChildren(statusBadge(node.dataset.statusFor));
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
  if (builder) mountBuilder(builder, { track, onStage: (stage) => { if (stage === "payment") store.set({ pulse: { district: "stadium", event: "payment", at: performance.now() } }); } });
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
    modeButton.textContent = "Show a still image";
    const go = () => { if (wantedMode === "full" && !city) enterFull(reason); };
    if (capture) go();
    else if ("requestIdleCallback" in window) requestIdleCallback(go, { timeout: CITY_START_TIMEOUT_MS });
    else setTimeout(go, CITY_START_FALLBACK_MS);
  }
  // Deep links carry a capability id only, never visitor text.
  if (params.get("demo") && CAPABILITIES[params.get("demo")]) startCapability(params.get("demo"), { source: "url" });
}

start();
