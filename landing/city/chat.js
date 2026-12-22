// Neo conversation preview: one WhatsApp-style dialog, opened from anywhere on the page.
//
// Rendering only ever uses textContent and a bounded registry of message types. No
// visitor text leaves the page; typed requests are routed by intent.js locally.

import { CAPABILITIES, EVENTS, EXAMPLES, MENU, STATUS, onWhatsApp, whatsappEntry, whatsappHref } from "./config.js";
import { MAX_INPUT, normalise, routeIntent } from "./intent.js";
import { SCENARIOS, fill, startStep } from "./scenarios.js";

const UNAVAILABLE_CHAT = "WhatsApp chat isn't open in this environment.";
const MAX_LOG = 120;

const SVG = "http://www.w3.org/2000/svg";
const ICONS = {
  shoe: "M3 15.5c0-1.2.6-2.1 1.6-2.4l3.2-1 2.4-3.6c.3-.4.8-.5 1.2-.3l1.2.7c.5.3 1.1.2 1.5-.2l.7-.7c.4-.4 1.1-.4 1.4.1l2.3 3.4c.4.6 1 1 1.7 1.1l2 .3c1.2.2 2 1.2 2 2.4v.9c0 .5-.4.9-.9.9H3.9c-.5 0-.9-.4-.9-.9v-.7Z",
  ticket: "M4 7.5A1.5 1.5 0 0 1 5.5 6h13A1.5 1.5 0 0 1 20 7.5v2a2.5 2.5 0 0 0 0 5v2a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 16.5v-2a2.5 2.5 0 0 0 0-5v-2Zm10 0v9",
  home: "M4 11 12 4l8 7v8.5a.5.5 0 0 1-.5.5H15v-5h-6v5H4.5a.5.5 0 0 1-.5-.5V11Z",
  check: "M5 12.5 10 17l9-10",
};

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "style") node.setAttribute("style", value);
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function icon(name, className = "icon") {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", className);
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

/** Time between two of Neo's messages in a step, in milliseconds. */
const MESSAGE_GAP = 160;

const naira = (value) => `₦${Number(value).toLocaleString("en-NG")}`;

export function statusBadge(capabilityId, { short = false } = {}) {
  const capability = capabilityId && Object.hasOwn(CAPABILITIES, capabilityId) ? CAPABILITIES[capabilityId] : undefined;
  const statusKey = capability?.status ?? "preview";
  const status = STATUS[statusKey] ?? STATUS.preview;
  return el("span", { class: `badge badge-${statusKey}`, title: status.note, text: short ? status.short : status.label });
}

/**
 * The bounded component registry. Every interface Neo "generates" in the preview is
 * one of these renderers fed with structured data; nothing renders arbitrary markup.
 */
export const RENDERERS = {
  text: (message, ctx) => el("p", { class: "msg-text", text: ctx.fill(message.text) }),
  list: (message, ctx) => el("div", { class: "msg-card msg-list" },
    el("p", { class: "msg-text", text: ctx.fill(message.text) }),
    el("ul", { role: "list" }, (message.rows ?? []).map((row) => el("li", {},
      el("button", { type: "button", class: "row-button", onclick: () => ctx.onRow?.(row) },
        el("strong", { text: row.label }), row.description ? el("span", { text: row.description }) : null))))),
  products: (message, ctx) => el("div", { class: "msg-products", role: "list" }, (message.items ?? []).map((item, index) => {
    const choice = ctx.choices?.[index];
    const body = [
      el("span", { class: "product-art", style: `--tone:${item.tone ?? "#eee"}` }, icon(ctx.capability === "events" ? "ticket" : "shoe", "product-icon")),
      el("strong", { text: item.name }),
      el("span", { class: "product-shop", text: item.shop }),
      el("span", { class: "product-price", text: naira(item.price) }),
      el("span", { class: "product-stock", text: item.stock }),
    ];
    return choice && ctx.live
      ? el("button", { type: "button", role: "listitem", class: "product", onclick: () => ctx.onChoice?.(choice), "aria-label": `${item.name}, ${naira(item.price)}, ${item.stock}. ${choice.label}` }, body)
      : el("div", { role: "listitem", class: "product" }, body);
  })),
  listings: (message, ctx) => el("div", { class: "msg-products msg-listings", role: "list" }, (message.items ?? []).map((item, index) => {
    const choice = ctx.choices?.[index];
    const body = [
      el("span", { class: "product-art listing-art", style: `--tone:${item.tone ?? "#eee"}` }, icon("home", "product-icon")),
      el("strong", { text: ctx.fill(item.title) }),
      el("span", { class: "product-shop", text: ctx.fill(item.area) }),
      el("span", { class: "product-price", text: item.price }),
      el("span", { class: "product-stock", text: item.detail }),
    ];
    return choice && ctx.live
      ? el("button", { type: "button", role: "listitem", class: "product", onclick: () => ctx.onChoice?.(choice), "aria-label": `${ctx.fill(item.title)}, ${item.price}. ${choice.label}` }, body)
      : el("div", { role: "listitem", class: "product" }, body);
  })),
  form: (message, ctx) => el("div", { class: "msg-card msg-form" },
    el("p", { class: "card-title", text: ctx.fill(message.title) }),
    el("dl", {}, (message.fields ?? []).map((field) => el("div", {}, el("dt", { text: field.label }), el("dd", { text: ctx.fill(field.value) }))))),
  builder: (message, ctx) => el("div", { class: "msg-card msg-builder" },
    el("p", { class: "card-title", text: ctx.fill(message.title) }),
    el("ol", {}, (message.blocks ?? []).map((block, index) => el("li", {},
      el("strong", { text: ctx.fill(block.label) }), el("span", { text: ctx.fill(block.detail) }))))),
  dashboard: (message, ctx) => el("div", { class: "msg-card msg-dashboard" },
    message.title ? el("p", { class: "card-title", text: ctx.fill(message.title) }) : null,
    message.stats?.length ? el("div", { class: "stats" }, message.stats.map((stat) => el("div", {}, el("strong", { text: ctx.fill(stat.value) }), el("span", { text: stat.label })))) : null,
    el("ul", { role: "list" }, (message.rows ?? []).map((row) => el("li", {}, el("span", { text: row.label }), el("span", { text: row.value }))))),
  payment: (message, ctx) => {
    const base = Number(ctx.data?.[message.amountKey] ?? message.amount ?? 0);
    const total = base + Number(message.extra ?? 0);
    return el("div", { class: "msg-card msg-payment" },
      el("p", { class: "card-title", text: message.label ?? "Amount" }),
      el("p", { class: "amount", text: naira(total) }),
      el("p", { class: "fine", text: "Sample checkout. No money moves." }));
  },
  timeline: (message, ctx) => el("div", { class: "msg-card msg-timeline" },
    el("p", { class: "card-title", text: ctx.fill(message.title) }),
    el("ol", {}, (message.items ?? []).map((item) => el("li", { class: `t-${item.state}` },
      el("span", { class: "t-dot", "aria-hidden": "true" }),
      el("span", { text: ctx.fill(item.label) }),
      el("span", { class: "visually-hidden", text: item.state === "done" ? " (done)" : item.state === "active" ? " (in progress)" : " (next)" }))))),
  link: (message) => el("p", { class: "msg-link" }, el("code", { text: message.path }), el("span", { text: message.label })),
  status: (message, ctx) => el("p", { class: `msg-status s-${message.state}` }, icon("check", "status-icon"), el("span", { text: ctx.fill(message.text) })),
};

export function renderMessage(message, ctx) {
  const renderer = RENDERERS[message.type];
  return renderer ? renderer(message, { fill: (text) => text, ...ctx }) : null;
}

/** Map typed text to one of the current buttons ("43" → "Size 43", "both" → "Both"). */
export function matchChoice(text, choices) {
  const words = (value) => normalise(value).replace(/\b(simulated|a|the|my|i|want|to|please)\b/g, " ").split(" ").filter(Boolean);
  const typed = words(text);
  if (typed.length === 0) return undefined;
  const hits = choices.filter((choice) => {
    const label = words(choice.label);
    return label.every((word) => typed.includes(word)) || typed.every((word) => label.includes(word));
  });
  return hits.length === 1 ? hits[0] : undefined;
}

export function createConversation({ store, root, whatsappNumber, track = () => {}, reducedMotion = () => false }) {
  const log = root.querySelector("[data-chat-log]");
  const choicesBox = root.querySelector("[data-chat-choices]");
  const title = root.querySelector("[data-chat-title]");
  const badge = root.querySelector("[data-chat-badge]");
  const cta = root.querySelector("[data-chat-cta]");
  const form = root.querySelector("[data-chat-form]");
  const input = root.querySelector("[data-chat-input]");
  let token = 0;
  let nextEntryId = 0;
  // True while Neo is posting a step, so a second click cannot post twice.
  let busy = false;

  const threads = () => store.get().threads;
  const thread = (id) => threads()[id];
  // Messages arrive one after another so they read in order; there is no pretend thinking time.
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, reducedMotion() ? 0 : ms));
  const ctxFor = (id) => {
    const current = thread(id) ?? {};
    const values = { ...(current.slots ?? {}), ...(current.data ?? {}) };
    return { fill: (text) => fill(text, values), data: current.data ?? {}, capability: id };
  };

  function writeThread(id, patch) {
    store.set((state) => ({ threads: { ...state.threads, [id]: { ...(state.threads[id] ?? { log: [], data: {}, slots: {} }), ...patch } } }));
  }

  function push(id, entry) {
    const current = thread(id) ?? { log: [] };
    const nextLog = [...current.log, { _id: ++nextEntryId, ...entry }];
    writeThread(id, { log: nextLog.length > MAX_LOG ? nextLog.slice(-MAX_LOG) : nextLog });
  }

  /**
   * Play Neo's messages for a step. `shown` records how many have been posted, so a step
   * interrupted by switching conversations resumes where it stopped instead of stalling.
   */
  async function playStep(id, stepId, from = 0) {
    const scenario = SCENARIOS[id];
    const step = scenario?.steps[stepId];
    if (!step) {
      busy = false;
      return;
    }
    const mine = ++token;
    writeThread(id, { stepId, shown: from, played: false, pendingNext: undefined, ...(from === 0 ? { aside: undefined } : {}) });
    busy = true;
    store.set({ status: "processing" });
    render();
    for (let index = from; index < step.neo.length; index += 1) {
      const message = step.neo[index];
      await delay(MESSAGE_GAP);
      if (mine !== token) return;
      push(id, { from: "neo", message });
      writeThread(id, { shown: index + 1 });
      render();
    }
    busy = false;
    writeThread(id, { played: true });
    if (step.done) {
      writeThread(id, { done: true });
      store.set({ status: "completed" });
      push(id, { from: "neo", message: { type: "done" } });
      track(EVENTS.demoCompleted, { capability: scenario.capability });
    } else {
      store.set({ status: "waiting" });
    }
    render();
  }

  async function choose(id, choice) {
    if (busy) return;
    // Busy from the click until Neo starts replying, so a double click or a simulated payment
    // delay cannot post twice or replay this conversation over one the visitor switched to.
    busy = true;
    const mine = token;
    push(id, { from: "user", text: choice.label });
    writeThread(id, { pendingNext: choice.next, ...(choice.set ? { data: { ...(thread(id)?.data ?? {}), ...choice.set } } : {}) });
    render();
    if (choice.pay) {
      store.set({ status: "processing" });
      await delay(MESSAGE_GAP * 2);
    }
    if (mine !== token) return;
    await playStep(id, choice.next);
  }

  /** Open (or resume) the conversation for a capability. */
  function open(capabilityId, { source = "navigation", slots = {}, entry, typed } = {}) {
    const scenario = capabilityId && Object.hasOwn(SCENARIOS, capabilityId) ? SCENARIOS[capabilityId] : undefined;
    if (!scenario) return;
    const existing = thread(capabilityId);
    const state = store.get();
    // Re-opening the conversation that is already on screen (a double click) must not
    // interrupt Neo mid-reply.
    const lastUser = [...(existing?.log ?? [])].reverse().find((item) => item.from === "user")?.text;
    const repeated = typed && !existing?.done && lastUser === String(typed).slice(0, MAX_INPUT);
    if (existing && (!typed || repeated) && state.active === capabilityId && state.panelOpen) return;
    token += 1;
    busy = false;
    store.set({ active: capabilityId, panelOpen: true });
    if (existing && !typed) {
      // The visitor left while Neo was answering or a simulated payment was processing.
      if (existing.pendingNext) {
        playStep(capabilityId, existing.pendingNext);
        return;
      }
      if (!existing.done && existing.played === false) {
        playStep(capabilityId, existing.stepId, existing.shown ?? 0);
        return;
      }
      render();
      if (!existing.done) store.set({ status: "waiting" });
      return;
    }
    const first = startStep(capabilityId, entry);
    const step = scenario.steps[first];
    if (!existing) track(EVENTS.demoStarted, { capability: capabilityId, source });
    writeThread(capabilityId, { log: existing?.log ?? [], slots: { ...(existing?.slots ?? {}), ...slots }, data: existing?.data ?? {}, done: false });
    const opener = typed ? String(typed).slice(0, MAX_INPUT) : step.user ? ctxFor(capabilityId).fill(step.user) : CAPABILITIES[capabilityId].title;
    push(capabilityId, { from: "user", text: opener });
    store.set({ status: "listening" });
    render();
    playStep(capabilityId, first);
  }

  function openMenu() {
    token += 1;
    busy = false;
    store.set({ active: "menu", panelOpen: true, status: "waiting" });
    if (!thread("menu")) {
      writeThread("menu", {
        log: [
          { _id: ++nextEntryId, from: "user", text: "Hi" },
          { _id: ++nextEntryId, from: "neo", message: { type: "text", text: "Hi, I'm Neo. What do you need today?" } },
          { _id: ++nextEntryId, from: "neo", message: { type: "menu" } },
        ],
      });
    }
    render();
  }

  function openActivities() {
    token += 1;
    busy = false;
    store.set({ active: "activities", panelOpen: true, status: "idle" });
    render();
  }

  function say(id, text, aside) {
    push(id, { from: "neo", message: { type: "text", text } });
    if (aside) writeThread(id, { aside });
    render();
  }

  /** Handle a request typed in the panel composer. */
  function handleText(raw) {
    const text = String(raw ?? "").trim().slice(0, MAX_INPUT);
    if (!text) return;
    const id = store.get().active ?? "menu";
    const current = thread(id);
    const step = SCENARIOS[id]?.steps[current?.stepId];
    if (step?.choices && !current?.done) {
      const choice = matchChoice(text, step.choices);
      if (choice) return void choose(id, choice);
    }
    const result = routeIntent(text);
    track(EVENTS.intent, { kind: result.kind, capability: result.capability ?? null, source: "chat" });
    const target = id === "activities" ? "menu" : id;
    if (target === "menu" && !thread("menu")) openMenu();
    if (result.kind === "match" && result.capability !== id) {
      open(result.capability, { source: "chat", slots: result.slots, entry: result.entry, typed: text });
      return;
    }
    push(target, { from: "user", text });
    store.set({ active: target });
    if (result.kind === "match") {
      say(target, "We're on that already. Pick an option below.");
    } else if (result.kind === "ambiguous") {
      say(target, result.prompt ?? "Which of these did you mean?", result.options.map((option) => ({ label: CAPABILITIES[option].title, capability: option })));
    } else if (result.kind === "greeting") {
      say(target, "Hi. What do you need?", MENU.filter((item) => CAPABILITIES[item.id]).slice(0, 3).map((item) => ({ label: item.label, capability: item.id })));
    } else if (result.kind === "unsupported") {
      say(target, `This preview doesn't cover ${result.topic}. Here's what I can show you instead.`, ["shop", "homes", "payments"].map((option) => ({ label: CAPABILITIES[option].title, capability: option })));
    } else {
      say(target, "I can't do that here. Try one of these:", EXAMPLES.slice(0, 3).map((example) => ({ label: example, example })));
    }
  }

  function runAside(item) {
    if (item.capability) return open(item.capability, { source: "chat" });
    if (item.example) {
      const result = routeIntent(item.example);
      if (result.kind === "match") open(result.capability, { source: "example", slots: result.slots, entry: result.entry, typed: item.example });
    }
  }

  function close() {
    token += 1;
    busy = false;
    store.set({ panelOpen: false, status: "idle" });
  }

  function renderMenu() {
    return el("div", { class: "msg-card msg-list" },
      el("ul", { role: "list" }, MENU.map((item) => el("li", {},
        el("button", {
          type: "button", class: "row-button",
          onclick: () => item.id === "activities" ? openActivities() : item.id === "more" ? renderMore() : open(item.id, { source: "menu" }),
        }, el("strong", { text: item.label }), CAPABILITIES[item.id] ? statusBadge(item.id) : null)))));
  }

  function renderMore() {
    push("menu", { from: "user", text: "Something else" });
    push("menu", { from: "neo", message: { type: "text", text: "You can also try these:" } });
    writeThread("menu", { aside: ["academy", "payments", "onboarding", "delivery", "competition"].map((option) => ({ label: CAPABILITIES[option].title, capability: option })) });
    render();
  }

  function renderActivities() {
    const entries = Object.entries(threads()).filter(([id]) => SCENARIOS[id] && thread(id).log.length > 0);
    const intro = el("p", { class: "msg-text", text: entries.length ? "Pick one to carry on." : "Nothing started yet." });
    const list = el("ul", { role: "list" }, entries.map(([id, item]) => {
      const steps = Object.keys(SCENARIOS[id].steps);
      const position = Math.max(1, steps.indexOf(item.stepId) + 1);
      return el("li", {}, el("button", { type: "button", class: "row-button", onclick: () => open(id, { source: "activities" }) },
        el("strong", { text: ctxFor(id).fill(SCENARIOS[id].title) }),
        el("span", { text: item.done ? "Completed" : `In progress · step ${position} of ${steps.length}` })));
    }));
    return [bubble("neo", el("div", { class: "msg-card msg-list" }, intro, list))];
  }

  function bubble(from, content) {
    return el("div", { class: `bubble from-${from}` }, content);
  }

  function renderDone(id) {
    const capability = CAPABILITIES[id];
    const live = onWhatsApp(id);
    const href = whatsappHref(whatsappNumber, whatsappEntry(id));
    return el("div", { class: "msg-card msg-done" },
      el("p", { class: "card-title" }, "That's how it works", statusBadge(id)),
      el("p", { class: "fine", text: live ? STATUS[capability.status].note : `${STATUS[capability.status].note} You can still message Neo to see what's ready today.` }),
      href
        ? el("a", { class: "button button-wa", href, target: "_blank", rel: "noopener", "data-wa": id, onclick: () => track(EVENTS.whatsapp, { capability: id, placement: "chat_done" }) }, live ? "Do this on WhatsApp" : "Message Neo on WhatsApp")
        : el("p", { class: "fine", text: UNAVAILABLE_CHAT }),
      el("button", { type: "button", class: "ghost-button", onclick: openMenu }, "Try something else"));
  }

  function render() {
    const state = store.get();
    // A modal <dialog>: the browser holds focus in it and keeps the page behind out of reach.
    if (state.panelOpen && !root.open) root.showModal();
    else if (!state.panelOpen && root.open) root.close();
    const id = state.active;
    const capability = id && Object.hasOwn(CAPABILITIES, id) ? CAPABILITIES[id] : undefined;
    title.textContent = capability ? capability.title : id === "activities" ? "Things you've started" : "Neo";
    badge.replaceChildren(capability ? statusBadge(id) : el("span", { class: "badge", text: "Preview" }));
    const live = Boolean(capability && onWhatsApp(id));
    const ctaKey = `${id}:${live}`;
    if (cta.dataset.key !== ctaKey) {
      cta.dataset.key = ctaKey;
      const href = whatsappHref(whatsappNumber, whatsappEntry(id));
      cta.replaceChildren(href
        ? el("a", { href, target: "_blank", rel: "noopener", class: "wa-link", "data-wa": id ?? "menu", onclick: () => track(EVENTS.whatsapp, { capability: id ?? "menu", placement: "chat_footer" }) }, live ? "Do this on WhatsApp instead" : "Message Neo on WhatsApp")
        : el("span", { class: "fine", text: UNAVAILABLE_CHAT }));
    }

    const previousFocus = root.contains(document.activeElement) ? document.activeElement : null;
    let choicesRebuilt = false;
    const restoreFocus = () => {
      // Focus parked on the log while Neo was replying moves on to the new choices.
      if (previousFocus === log && choicesRebuilt) return void choicesBox.querySelector("button")?.focus({ preventScroll: true });
      if (!previousFocus || previousFocus.isConnected) return;
      const next = choicesBox.querySelector("button") ?? log.querySelector(".bubble:last-child button");
      (next ?? log).focus({ preventScroll: true });
    };

    if (id === "activities") {
      syncLog("activities", [{ key: `activities:${Object.keys(threads()).join(",")}`, build: () => renderActivities()[0] }]);
      choicesBox.replaceChildren();
      restoreFocus();
      return;
    }
    const current = thread(id);
    if (!current) {
      syncLog(id, []);
      choicesBox.replaceChildren();
      restoreFocus();
      return;
    }
    const step = SCENARIOS[id]?.steps[current.stepId];
    const liveChoices = !busy && !current.done ? step?.choices ?? [] : [];
    const ctx = { ...ctxFor(id), choices: step?.choices, onChoice: (choice) => choose(id, choice), onRow: (row) => open(row.goto, { source: "chat" }) };
    let lastUserIndex = -1;
    for (let index = current.log.length - 1; index >= 0; index -= 1) {
      if (current.log[index].from === "user") {
        lastUserIndex = index;
        break;
      }
    }
    const items = current.log.map((entry, index) => {
      const entryKey = entry._id ?? index;
      if (entry.from === "user") return { key: `${entryKey}:user`, build: () => bubble("user", el("p", { class: "msg-text", text: entry.text })) };
      if (entry.message.type === "menu") return { key: `${entryKey}:menu`, build: () => bubble("neo", renderMenu()) };
      if (entry.message.type === "done") return { key: `${entryKey}:done`, build: () => bubble("neo", renderDone(id)) };
      const hasInteractiveCards = entry.message.type === "products" || entry.message.type === "listings";
      const live = hasInteractiveCards && index > lastUserIndex && liveChoices.length > 0;
      return { key: `${entryKey}:${entry.message.type}:${live ? "live" : "still"}`, build: () => bubble("neo", renderMessage(entry.message, { ...ctx, live })) };
    });
    const grew = syncLog(id, items);
    const choiceKey = JSON.stringify([id, current.stepId, current.done, busy, (current.aside ?? []).map((item) => item.label), liveChoices.map((choice) => choice.label)]);
    if (choicesBox.dataset.key !== choiceKey) {
      choicesBox.dataset.key = choiceKey;
      choicesRebuilt = true;
      const asideChoices = (current.aside ?? []).map((item) => {
        const hasCap = item.capability && Object.hasOwn(CAPABILITIES, item.capability);
        return hasCap
          ? el("button", { type: "button", class: "choice choice-option", onclick: () => runAside(item) }, el("span", { text: item.label }), statusBadge(item.capability, { short: true }))
          : el("button", { type: "button", class: "choice", onclick: () => runAside(item) }, item.label);
      });
      choicesBox.replaceChildren(...asideChoices, ...liveChoices.map((choice) => el("button", { type: "button", class: "choice", onclick: () => choose(id, choice) }, ctxFor(id).fill(choice.label))));
    }
    restoreFocus();
    if (grew) requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; });
  }

  /**
   * Bring the log in line with `items` ({ key, build }) without rebuilding what is already
   * there: unchanged bubbles keep focus and are not reinserted into the live region.
   * Returns true when anything changed.
   */
  function syncLog(threadId, items) {
    if (log.dataset.thread !== threadId) {
      log.dataset.thread = threadId;
      log.replaceChildren();
      choicesBox.dataset.key = "";
    }
    let changed = false;
    // When the history drops its oldest messages, keep the retained bubbles in place.
    const firstKey = items[0]?.key;
    if (firstKey && log.firstElementChild?.dataset.key !== firstKey) {
      const firstRetained = [...log.children].findIndex((node) => node.dataset.key === firstKey);
      for (let index = 0; index < firstRetained; index += 1) {
        log.firstElementChild.remove();
        changed = true;
      }
    }
    items.forEach((item, index) => {
      const existing = log.children[index];
      if (existing?.dataset.key === item.key) return;
      const node = item.build();
      node.dataset.key = item.key;
      if (existing) existing.replaceWith(node);
      else log.append(node);
      changed = true;
    });
    while (log.children.length > items.length) {
      log.lastElementChild.remove();
      changed = true;
    }
    return changed;
  }

  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    const value = input.value;
    input.value = "";
    handleText(value);
  });
  root.querySelector("[data-chat-close]")?.addEventListener("click", close);
  // Escape and the Android back gesture go through the store; a browser may also close the dialog outright.
  root.addEventListener("cancel", (event) => { event.preventDefault(); close(); });
  // The close event arrives late, so the visitor may have opened the conversation again by then.
  root.addEventListener("close", () => { if (!root.open && store.get().panelOpen) close(); });
  // Pressing the dimmed page closes it; a text selection that merely ends there does not.
  let pressedOutside = false;
  root.addEventListener("pointerdown", (event) => { pressedOutside = event.target === root; });
  root.addEventListener("click", (event) => { if (pressedOutside && event.target === root) close(); });
  root.querySelector("[data-chat-activities]")?.addEventListener("click", openActivities);

  return { open, openMenu, render };
}
