/**
 * Private product requests in chat (#976 phase A). Deterministic: no model, provider or alert.
 * The caller resolves the participant and route on the server, handles STOP, support and safety first,
 * and runs `handleSavedRequestTurn` in its own transaction beside inbound deduplication and the reply.
 */
import { isDeepStrictEqual } from "node:util";

import {
  approveDemandReview, changeDemandRequest, createDemandRequest, DemandRequestError, discardDemandReview, editDemandRequest,
  getDemandRequest, getDemandReview, listDemandRequests, openDemandReview, silenceDemandRequest,
  type DemandRequest, type DemandRequirements, type DemandReview,
} from "../../../platform/neo-api/src/neo-core/demand-requests";
import { parseNigerianPriceConstraint } from "../../../platform/neo-api/src/commerce/commerce-language";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";

export type SavedRequestControl = { id: string; title: string };
export type SavedRequestReply = {
  replyText: string;
  controls: SavedRequestControl[];
  /** The one review the next typed message may answer. */
  prompt?: string;
};

const CONTROL = /^saved-request:(?:(page|pick):([1-9]\d?)|(confirm|discard|show|edit|pause|resume|cancel|fulfil|silence|offer):([0-9a-f-]{36})(?::([1-9]\d{0,8}))?)$/;
const SAVE = /^\s*save\s+(?:a\s+|this\s+)?request\s*(?::|for\b)/i;
const LIST = /^\s*(?:(?:show|list)\s+)?(?:my\s+(?:saved\s+)?|saved\s+)requests\s*[.!?]?$/i;
const CANCEL = /^\s*cancel\s+(?:my\s+|the\s+)?(?:saved\s+)?request\s*[.!?]?$/i;
const SILENCE = /^\s*(?:stop|turn off)\s+(?:my\s+)?(?:saved\s+)?request\s+alerts\s*[.!?]?$/i;

export function savedRequestProduct(body: string): string | undefined {
  return SAVE.test(body) ? parseRequestDetails(body.replace(SAVE, ""), "product").requirements.product : undefined;
}

/**
 * Pure: whether this turn belongs to saved requests. `controlId` is only ever a tap the caller resolved from a
 * control Neo sent to this chat. The same id typed, quoted or forwarded is `untrusted` and changes nothing.
 * With an open prompt any other typed text answers it; the caller first keeps commands that belong elsewhere.
 */
export function savedRequestIntent(input: { body?: string; controlId?: string; forwarded?: boolean; prompt?: string }):
  "control" | "untrusted" | "save" | "list" | "cancel" | "silence" | "details" | undefined {
  if (input.controlId) return input.forwarded ? "untrusted" : CONTROL.test(input.controlId) ? "control" : undefined;
  const body = input.body?.trim() ?? "";
  if (body.startsWith("saved-request:")) return "untrusted";
  if (input.forwarded) return undefined;
  if (SAVE.test(body)) return "save";
  if (LIST.test(body)) return "list";
  if (CANCEL.test(body)) return "cancel";
  if (SILENCE.test(body)) return "silence";
  // A typed button word is not a detail and not a tap: it must not act, or withdraw what is being shown.
  if (input.prompt && /^(?:yes|no|ok(?:ay)?|confirm|save|keep|discard|cancel)[.!]*$/i.test(body)) return "untrusted";
  return input.prompt && body ? "details" : undefined;
}

/** Kobo from a written amount, without binary fractions. A bare number is refused as ambiguous. */
export function parseNaira(text: string): number | undefined {
  const match = /^(₦|ngn\s?|n(?=\d))?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,3}))?\s?(k|m)?(\s?naira)?$/i.exec(text.trim());
  if (!match) return undefined;
  const [, mark, whole, fraction = "", unit, word] = match;
  if (!mark && !unit && !word) return undefined;
  const scale = unit?.toLowerCase() === "m" ? 8 : unit ? 5 : 2;
  if (fraction.length > (unit ? 3 : 2)) return undefined;
  const kobo = BigInt(whole!.replace(/,/g, "") + fraction.padEnd(scale, "0"));
  return kobo > 0n && kobo <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(kobo) : undefined;
}

/**
 * Details separated by commas or semicolons. Each part must be one understood detail in full, so a condition
 * that cannot be saved is reported and never dropped into a broader request.
 */
export function parseRequestDetails(text: string, first: "product" | "detail"): { requirements: DemandRequirements; unsupported: string[] } {
  const parts = text.split(/[;\n]|,(?!\d{3}(?!\d))/).map((part) => part.trim().replace(/[.!]+$/, "")).filter(Boolean);
  const requirements: DemandRequirements = {};
  const unsupported: string[] = [];
  const product = first === "product" ? parts.shift() : undefined;
  if (product) requirements.product = product;
  const set = <K extends keyof DemandRequirements>(key: K, value: DemandRequirements[K], part: string) => {
    if (requirements[key] === undefined) requirements[key] = value; else unsupported.push(part);
  };
  for (const part of parts) {
    let match: RegExpExecArray | null;
    if ((match = /^(\d{1,6})\s?(gb|tb)$/i.exec(part))) set("storageGb", Number(match[1]) * (match[2]!.toLowerCase() === "tb" ? 1024 : 1), part);
    else if ((match = /^size\s+(.+)$/i.exec(part))) set("size", match[1]!, part);
    else if ((match = /^(new|used|refurbished|any)(?: condition)?$/i.exec(part))) set("condition", match[1]!.toLowerCase() as "new", part);
    else if (/^(?:no (?:price )?limit|any price)$/i.test(part)) set("priceCeiling", null, part);
    else if ((match = /^(under|below|less than|max|maximum|at most|up to)\s+(.+)$/i.exec(part)) && parseNaira(match[2]!) !== undefined) {
      const boundary = /under|below|less/i.test(match[1]!) ? "below" : "at_most";
      set("priceCeiling", { amountMinor: parseNaira(match[2]!)!, currency: "NGN", boundary }, part);
    } else if ((match = /^within\s+(\d{1,3})\s?km\s+of\s+(.+)$/i.exec(part))) {
      set("location", { area: match[2]!, flexibility: "within_radius", radiusKm: Number(match[1]) }, part);
    } else if ((match = /^(.+?)\s+only$/i.exec(part))) set("location", { area: match[1]!.replace(/^in\s+/i, ""), flexibility: "this_area" }, part);
    else if ((match = /^anywhere(?:\s+(?:from|around|near)\s+(.+))?$/i.exec(part))) {
      set("location", { area: match[1] ?? "Anywhere", flexibility: "anywhere" }, part);
    } else unsupported.push(part.slice(0, 120));
  }
  return { requirements, unsupported: unsupported.slice(0, 10) };
}

type SearchDetails = { requirements: DemandRequirements; unsupported: string[]; around?: string };

/**
 * One search that found nothing, as request details. `words` is what the buyer typed and `query` is what was
 * searched, which may carry a cap Neo formatted itself. The buyer's own words and limit win. The query supplies
 * the product only when those words do not name it (a follow-up such as "make it under 300k").
 */
export function searchDetails(query: string, words?: string): SearchDetails {
  const searched = readSearch(query);
  if (!words) return searched;
  const typed = readSearch(words);
  const tokens = (value = ""): string[] => value.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const named = tokens(words);
  const priceCeiling = typed.requirements.priceCeiling === undefined ? searched.requirements.priceCeiling : typed.requirements.priceCeiling;
  const found = searched.requirements.product && tokens(searched.requirements.product).every((token) => named.includes(token))
    ? typed : { ...searched, unsupported: [...new Set([...searched.unsupported, ...typed.unsupported])] };
  return { ...found, requirements: { ...found.requirements, ...(priceCeiling !== undefined ? { priceCeiling } : {}) } };
}

/**
 * Only a price, one storage size, a stated condition and a closing "around X" are taken out. Every other word
 * stays in the product, so nothing is widened.
 */
function readSearch(query: string): SearchDetails {
  const requirements: DemandRequirements = {};
  const unsupported: string[] = [];
  // The search drops commas, so "₦200,000" arrives as "₦200 000". Only an amount after a price mark is rejoined.
  let text = query.trim().replace(/\s+/g, " ").replace(
    /((?:₦|\bngn|\bn(?=\d)|\b(?:under|below|less than|maximum|max|at most|up to|not more than|budget|between|and|from))\s?\d{1,3})((?: \d{3})+)(?![\w.])/gi,
    (_, head: string, groups: string) => head + groups.replace(/ /g, ""));
  const unlimited = /\b(?:at\s+)?(?:any price|no (?:price )?limit|no budget)\b/i;
  if (unlimited.test(text)) {
    requirements.priceCeiling = null;
    text = text.replace(unlimited, " ").trim();
  }
  const ceilings: { naira: number; boundary: "below" | "at_most" }[] = [];
  for (let price = parseNigerianPriceConstraint(text); price; price = parseNigerianPriceConstraint(text)) {
    // "Max" is part of many product names, so it is never taken out. That can only make the request narrower.
    const start = price.start + (/^max\b/i.exec(price.matchedText)?.[0].length ?? 0);
    const before = /(?:\b(?:under|below|less than|maximum|at most|up to|not more than))?\W*$/i.exec(text.slice(0, start))![0];
    // Without a clear "at most", the limit is exclusive.
    const boundary = /\b(?:maximum|at most|up to|not more than)\b/i.test(before + price.matchedText) ? "at_most" : "below";
    if (price.minimumPriceNaira !== undefined) unsupported.push("a minimum price");
    if (price.maximumPriceNaira !== undefined) ceilings.push({ naira: price.maximumPriceNaira, boundary });
    text = `${text.slice(0, start - before.length)} ${text.slice(price.end)}`.replace(/\s+/g, " ").trim();
  }
  if (ceilings.length) {
    // Mixed limits keep the strictest: the lowest amount, and exclusive if any wording of it is.
    const lowest = Math.min(...ceilings.map((ceiling) => ceiling.naira));
    const exclusive = ceilings.some((ceiling) => ceiling.naira === lowest && ceiling.boundary === "below");
    requirements.priceCeiling = { amountMinor: lowest * 100, currency: "NGN", boundary: exclusive ? "below" : "at_most" };
  }
  const sizes = [...text.matchAll(/\b(\d{1,4})\s?(gb|tb)\b/gi)];
  if (sizes.length === 1) {
    requirements.storageGb = Number(sizes[0]![1]) * (sizes[0]![2]!.toLowerCase() === "tb" ? 1024 : 1);
    text = text.replace(sizes[0]![0], " ");
  }
  const condition = /\b(brand new|used|refurbished)\b/i.exec(text);
  if (condition) {
    requirements.condition = condition[1]!.toLowerCase() === "brand new" ? "new" : condition[1]!.toLowerCase() as "used";
    text = text.replace(condition[0], " ");
  }
  // Removing a detail leaves its commas behind.
  text = text.replace(/\s+/g, " ").replace(/(?:\s*[,;])+(?=\s*[,;])/g, "").replace(/\s+(?=[,;])/g, "").replace(/[,;.!?\s]+$/, "");
  const around = /\s(?:around|near)\s+([^,;]{2,60})$/i.exec(text);
  if (around) text = text.slice(0, around.index);
  const product = text.replace(/^how about (?:this |that )?(.+) instead$/i, "$1")
    .replace(/^(?:(?:please|pls|abeg|hi|hello|can you|could you|help me)[\s,]+)*/i, "").replace(/^(?:(?:find|get|show)\s+(?:me\s+)?|i\s+(?:want|need)\s+|(?:i(?:'|’| a)m\s+)?looking\s+for\s+)?(?:(?:an?|the|some)\s+)?/i, "")
    .replace(/[\s,;]+$/, "");
  if (product) requirements.product = product;
  return { requirements, unsupported, ...(around ? { around: around[1]!.trim() } : {}) };
}

const naira = (kobo: number) => `₦${Math.floor(kobo / 100).toLocaleString("en-NG")}${kobo % 100 ? `.${String(kobo % 100).padStart(2, "0")}` : ""}`;
const until = (iso: string) => new Intl.DateTimeFormat("en-NG", { timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));

function describe(value: DemandRequirements): string {
  const { location, priceCeiling } = value;
  return [
    value.product,
    value.variant,
    value.storageGb && `${value.storageGb}GB`,
    value.size && `size ${value.size}`,
    value.condition && (value.condition === "any" ? "any condition" : value.condition),
    location && (location.flexibility === "anywhere" ? "anywhere" : location.flexibility === "this_area" ? `${location.area} only`
      : `within ${location.radiusKm}km of ${location.area}`),
    priceCeiling === null ? "no price limit" : priceCeiling && `${priceCeiling.boundary === "below" ? "below" : "at most"} ${naira(priceCeiling.amountMinor)}`,
  ].filter(Boolean).join(", ");
}

const ASK = {
  product: "the item", condition: "condition (new, used, refurbished or any)",
  location: "area (“Tanke only”, “within 5km of Tanke” or “anywhere”)",
  priceCeiling: "price (“under ₦370,000”, “at most ₦370,000” or “no limit”)",
} as const;
const reply = (replyText: string, controls: SavedRequestControl[] = [], prompt?: string): SavedRequestReply =>
  ({ replyText, controls, ...(prompt ? { prompt } : {}) });
const control = (action: string, id: string, title: string, version?: number): SavedRequestControl =>
  ({ id: `saved-request:${action}:${id}${version ? `:${version}` : ""}`, title });
const open = (request: DemandRequest) => request.state === "draft" || request.state === "active" || request.state === "paused";
const ALERTS = { none: "off", each_match: "each match", daily_digest: "daily summary" } as const;
const alerting = (value: DemandRequirements) => (value.notify ?? "none") !== "none";
const alerts = (value: DemandRequirements) => `Alerts: ${ALERTS[value.notify ?? "none"]}.`;

function actions(request: DemandRequest): SavedRequestControl[] {
  const { id, version, state } = request;
  if (!open(request)) return [];
  return [
    control("edit", id, "Edit", version),
    ...(state === "active" ? [control("pause", id, "Pause", version)] : state === "paused" ? [control("resume", id, "Resume", version)] : []),
    ...(state === "draft" ? [] : [control("fulfil", id, "Mark found", version)]),
    ...(alerting(request.requirements) ? [control("silence", id, "Alerts off", version)] : []),
    control("cancel", id, "Cancel request", version),
  ];
}

const summary = (request: DemandRequest) =>
  `${describe(request.requirements)}\nStatus: ${request.state}. ${alerts(request.requirements)} Expires ${until(request.expiresAt)}.`;

type Turn = {
  participantId: string; tenantId: string; routeBinding: string; inboundEventId: string;
  body?: string; controlId?: string; forwarded?: boolean; prompt?: string; now?: number;
  /** The current search that found nothing, and the id of the button shown with it. */
  offer?: { id: string; query: string; words?: string };
};

const STALE = "That option is out of date, so nothing changed. Send “my requests” to see the current ones.";

/** Returns undefined when the turn is not about saved requests. Only request errors become replies. */
export async function handleSavedRequestTurn(tx: AppDatabase, turn: Turn): Promise<SavedRequestReply | undefined> {
  const intent = savedRequestIntent(turn);
  if (!intent) return undefined;
  if (intent === "untrusted") return reply("Use the buttons above to choose. Nothing changed.", [], turn.prompt);
  try {
    return await dispatch(tx, turn, intent, turn.now ?? Date.now());
  } catch (error) {
    if (!(error instanceof DemandRequestError)) throw error;
    return reply(error.code === "conflict" || error.code === "not_found" ? STALE : error.message);
  }
}

const scope = (turn: Turn) => ({ tenantId: turn.tenantId, routeBinding: turn.routeBinding });

/** Shows a draft for approval. The next typed message may add to it. */
async function review(tx: AppDatabase, turn: Turn, request: DemandRequest, now: number): Promise<SavedRequestReply> {
  const held = await openDemandReview(tx, turn.participantId,
    { ...scope(turn), action: "confirm", requestId: request.id, expectedVersion: request.version }, now);
  const missing = request.missing.map((field) => ASK[field]);
  return reply(
    // Confirming saves it silent, whatever an older draft carried.
    `Private request, not saved yet:\n${describe(request.requirements)}\nExpires ${until(request.expiresAt)}. Alerts: off.`
      + (alerting(request.requirements) ? " Confirming turns off its earlier alert choice." : "")
      + (missing.length ? `\nStill needed: ${missing.join("; ")}. Reply with them, separated by commas.` : "\nConfirm to save it."),
    [...(missing.length ? [] : [control("confirm", held.id, "Confirm")]), control("discard", held.id, "Discard")],
    held.id,
  );
}

async function replacement(tx: AppDatabase, turn: Turn, request: DemandRequest, requirements: DemandRequirements, now: number): Promise<SavedRequestReply> {
  const held = await openDemandReview(tx, turn.participantId,
    { ...scope(turn), action: "replace", requestId: request.id, expectedVersion: request.version, requirements }, now);
  return reply(`Change to:\n${describe(requirements)}\nNow saved:\n${describe(request.requirements)}\n`
    + `${alerting(request.requirements) ? "Alerts will be off after this change. " : ""}Nothing changes until you confirm.`,
  [control("confirm", held.id, "Confirm"), control("discard", held.id, "Discard")], held.id);
}

const ASKED = {
  pause: "Pause this request?", resume: "Resume this request?", cancel: "Cancel this request?", fulfil: "Mark this request as found?",
} as const;
const DONE = { confirm: "Saved privately.", replace: "Saved privately.", pause: "Paused.", resume: "Resumed.", cancel: "Cancelled.", fulfil: "Marked found." } as const;

/** A change of state names its request and waits for confirmation. */
async function proposal(tx: AppDatabase, turn: Turn, request: DemandRequest, action: keyof typeof ASKED, now: number): Promise<SavedRequestReply> {
  const held = await openDemandReview(tx, turn.participantId,
    { ...scope(turn), action, requestId: request.id, expectedVersion: request.version }, now);
  const silences = (action === "pause" || action === "resume") && alerting(request.requirements);
  return reply(`${ASKED[action]}\n${describe(request.requirements)}\n`
    + `${silences ? "Alerts will be off after this change. " : ""}Nothing changes until you confirm.`,
  [control("confirm", held.id, "Confirm"), control("discard", held.id, "Keep")]);
}

/** A WhatsApp list holds ten rows: nine requests and the way to the rest. */
function listing(requests: DemandRequest[], kind: "page" | "pick", page: number): SavedRequestReply {
  const pages = Math.ceil(requests.length / 9);
  const current = Math.min(page, pages);
  const first = (current - 1) * 9;
  const shown = requests.slice(first, first + 9);
  return reply(
    `${kind === "pick" ? "Which request should I cancel?" : "Your saved requests:"}${pages > 1 ? ` (page ${current} of ${pages})` : ""}\n`
      + shown.map((request, index) => `${first + index + 1}. ${describe(request.requirements).slice(0, 80)} (${request.state}${alerting(request.requirements) ? ", alerts on" : ""})`).join("\n"),
    [
      ...shown.map((request, index) => kind === "pick"
        ? control("cancel", request.id, `Cancel ${first + index + 1}`, request.version)
        : control("show", request.id, `Open ${first + index + 1}`, request.version)),
      ...(pages > 1 ? [{ id: `saved-request:${kind}:${current === pages ? 1 : current + 1}`, title: current === pages ? "First page" : "More" }] : []),
    ],
  );
}

const openRequests = async (tx: AppDatabase, turn: Turn, now: number) =>
  (await listDemandRequests(tx, turn.participantId, now)).filter(open);

async function answer(tx: AppDatabase, turn: Turn, now: number): Promise<SavedRequestReply> {
  const held: DemandReview | undefined = await getDemandReview(tx, turn.participantId, turn.prompt!, turn.routeBinding, now);
  if (!held) return reply("That prompt has closed, so nothing changed. Send “my requests” to see your requests.");
  if (!held.requestId) {
    return reply("Nothing was saved. Send the whole request again, starting with “Save request:”.",
      [control("discard", held.id, "Discard")], held.id);
  }
  const request = await getDemandRequest(tx, turn.participantId, held.requestId, now);
  const base = (held.action === "replace" ? held.proposal
    : held.action === "incomplete" ? (held.proposal as { requirements: DemandRequirements }).requirements
      : request.requirements) as DemandRequirements;
  const { requirements, unsupported } = parseRequestDetails(turn.body!, "detail");
  if (unsupported.length) {
    // The earlier confirmation no longer says what was asked, so it is withdrawn.
    const paused = await openDemandReview(tx, turn.participantId, {
      ...scope(turn), action: "incomplete", requestId: request.id, expectedVersion: request.version, requirements: base, unsupported,
    }, now);
    return reply(`I can’t save these conditions yet: ${unsupported.join("; ")}.\nNothing changed. Send only details I listed, or tap Discard.`,
      [control("discard", paused.id, "Discard")], paused.id);
  }
  const next = { ...base, ...requirements };
  if (request.state !== "draft") return await replacement(tx, turn, request, next, now);
  return await review(tx, turn, await editDemandRequest(tx, turn.participantId, request.id,
    { requirements: next, expectedVersion: held.expectedVersion! }, now), now);
}

/** Keeps what was asked as a draft under review. Nothing is saved until Confirm. */
async function propose(tx: AppDatabase, turn: Turn, { requirements, unsupported }: { requirements: DemandRequirements; unsupported: string[] },
  now: number): Promise<SavedRequestReply> {
  const { participantId } = turn;
  if (unsupported.length) {
    const held = await openDemandReview(tx, participantId, { ...scope(turn), action: "incomplete", requirements, unsupported }, now);
    return reply(`I can’t save these conditions yet: ${unsupported.join("; ")}.\nNothing was saved. Send the request again without them only if that still suits you.`,
      [control("discard", held.id, "Discard")], held.id);
  }
  const { request, duplicate } = await createDemandRequest(tx, participantId, { requirements, sourceKey: turn.inboundEventId }, now);
  if (!duplicate) return await review(tx, turn, request, now);
  if (request.state !== "draft") return reply(`You already have this request.\n${summary(request)}`, actions(request));
  // The same want with a new budget or radius updates the unsaved draft, so the review shows what was just asked.
  const next = { ...request.requirements, ...requirements, notify: request.requirements.notify };
  // Stored JSON does not keep key order, so compare values.
  return await review(tx, turn, !isDeepStrictEqual(next, request.requirements)
    ? await editDemandRequest(tx, participantId, request.id, { requirements: next, expectedVersion: request.version }, now)
    : request, now);
}

async function dispatch(tx: AppDatabase, turn: Turn, intent: "control" | "save" | "list" | "cancel" | "silence" | "details",
  now: number): Promise<SavedRequestReply> {
  const { participantId, routeBinding } = turn;
  if (intent === "control") {
    const [, listKind, page, action, id, version] = CONTROL.exec(turn.controlId!)!;
    if (listKind) {
      const requests = await openRequests(tx, turn, now);
      return requests.length ? listing(requests, listKind as "page" | "pick", Number(page)) : reply("You have no open saved requests.");
    }
    if (action === "confirm") {
      const held = await getDemandReview(tx, participantId, id!, routeBinding, now);
      const request = await approveDemandReview(tx, participantId, id!, routeBinding, now);
      // A paused or resumed request keeps its buttons to hand.
      return reply(`${DONE[held!.action as keyof typeof DONE]}\n${summary(request)}`,
        held!.action === "pause" || held!.action === "resume" ? actions(request) : []);
    }
    if (action === "discard") {
      const { draftCancelled } = await discardDemandReview(tx, participantId, id!, routeBinding, now);
      return reply(draftCancelled ? "Discarded. That unsaved draft is gone." : "Discarded. Your saved requests are unchanged.");
    }
    if (action === "offer") {
      // Only the button of the search on screen: a newer search replaces the id.
      if (turn.offer?.id !== id) return reply("That search has moved on, so nothing was saved. Search again to get a new button.");
      const { around, ...parsed } = searchDetails(turn.offer.query, turn.offer.words);
      if (!parsed.requirements.product) return reply("Send it like this: Save request: iPhone 13, 128GB, used, Tanke only, under ₦370,000");
      const shown = await propose(tx, turn, parsed, now);
      return around && shown.prompt && !parsed.unsupported.length
        ? { ...shown, replyText: `${shown.replyText}\nYou wrote “around ${around}”. Choose “${around} only”, “within 5km of ${around}” (any distance) or “anywhere”.` }
        : shown;
    }
    if (!version) return reply(STALE);
    const request = await getDemandRequest(tx, participantId, id!, now);
    if (action === "show") return reply(summary(request), actions(request));
    // Turning alerts off needs no current version: a late tap still wins over an older screen.
    if (action === "silence") {
      const quiet = await silenceDemandRequest(tx, participantId, id!, turn.inboundEventId, now);
      return reply(summary(quiet), actions(quiet));
    }
    if (request.version !== Number(version) || !open(request)) return reply(STALE);
    if (action === "edit") {
      if (request.state === "draft") return await review(tx, turn, request, now);
      const asked = await replacement(tx, turn, request, request.requirements, now);
      return reply(`Editing:\n${describe(request.requirements)}\nReply with only the details to change, separated by commas.`,
        asked.controls.filter((item) => item.title === "Discard"), asked.prompt);
    }
    return await proposal(tx, turn, request, action as keyof typeof ASKED, now);
  }

  if (intent === "save") {
    const parsed = parseRequestDetails(turn.body!.trim().replace(SAVE, ""), "product");
    if (!parsed.requirements.product) return reply("Send it like this: Save request: iPhone 13, 128GB, used, Tanke only, under ₦370,000");
    return await propose(tx, turn, parsed, now);
  }

  if (intent === "details") return await answer(tx, turn, now);

  const requests = await openRequests(tx, turn, now);
  if (!requests.length) return reply("You have no open saved requests.");
  if (intent === "silence") {
    for (const request of requests) await silenceDemandRequest(tx, participantId, request.id, `${turn.inboundEventId}:${request.id}`, now);
    return reply("Alerts are off for your saved requests. The requests are still saved.");
  }
  if (requests.length > 1) return listing(requests, intent === "cancel" ? "pick" : "page", 1);
  const [only] = requests;
  return intent === "list" ? reply(summary(only!), actions(only!)) : await proposal(tx, turn, only!, "cancel", now);
}
