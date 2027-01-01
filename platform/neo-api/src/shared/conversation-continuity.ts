export const TURN_TARGET_KINDS = ["home_search", "reminder", "item_request", "listing", "product_variant"] as const;
export type TurnTargetKind = typeof TURN_TARGET_KINDS[number];
export type TurnPointer = { kind: TurnTargetKind; id: string };
export type TurnTarget = TurnPointer & { revision: number | string };
export type TurnCandidate = TurnTarget & { label: string; state: string; updatedAt?: string };
type StoredPointer = TurnPointer & { revision?: TurnTarget["revision"] };

type TurnReference =
  | { type: "none" | "focus" | "quoted"; kind?: TurnTargetKind }
  | { type: "named"; kind?: TurnTargetKind; hint: string }
  | { type: "ordinal"; kind?: TurnTargetKind; ordinal: number }
  | { type: "recent"; kind?: TurnTargetKind; from: string; to: string }
  | { type: "selected"; target: TurnTarget };

export type TurnGoal = {
  operation: "none" | "start" | "switch" | "list" | "continue" | "show" | "revise" | "pause" | "resume" | "cancel" | "complete";
  reference: TurnReference;
};

type Frame = { messageId?: string; target?: StoredPointer; targets: StoredPointer[]; at: string };
export type TurnContinuityState = {
  sessionId: string;
  actorUserId: string;
  tenantId: string;
  routeId: string;
  focus?: Frame;
  recent: Frame[];
};
export type ContinuityBinding = Pick<TurnContinuityState, "sessionId" | "actorUserId" | "tenantId" | "routeId"> & { now: string };

const MAX_FRAMES = 8;
const MAX_RESULTS = 10;
const RETENTION_MS = 3 * 86_400_000;

export type TurnOutcome = {
  capability: string;
  outcome: "shown" | "changed" | "closed" | "switched" | "unrelated" | "failed";
  target?: TurnTarget;
  targets?: readonly TurnTarget[];
  /** Verified inbound provider id (or the verified provider id of the displayed reply). */
  messageId?: string;
};

export type TurnResolution =
  | { status: "resolved"; target: TurnTarget }
  | { status: "ambiguous"; options: string[] }
  | { status: "none" | "stale" };

const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 240;
const same = (left: TurnPointer, right: TurnPointer) => left.kind === right.kind && left.id === right.id;
const sameVersion = (ref: StoredPointer, candidate: TurnCandidate) => same(ref, candidate)
  && (ref.kind === "listing" || ref.revision === candidate.revision);

function pointer(value: unknown): value is StoredPointer {
  if (!value || typeof value !== "object" || !("kind" in value) || !("id" in value)) return false;
  return TURN_TARGET_KINDS.some(kind => kind === value.kind) && nonempty(value.id)
    && (value.kind === "listing" || ("revision" in value && (nonempty(value.revision) || Number.isSafeInteger(value.revision))));
}

function liveFrame(frame: Frame | undefined, now: number): frame is Frame {
  if (!frame || typeof frame.at !== "string" || !Array.isArray(frame.targets) || !frame.targets.length || frame.targets.length > MAX_RESULTS
    || !frame.targets.every(pointer) || (frame.target !== undefined && !pointer(frame.target))
    || (frame.messageId !== undefined && !nonempty(frame.messageId))) return false;
  const at = Date.parse(frame.at);
  return at <= now && at > now - RETENTION_MS;
}

export function boundContinuity(binding: ContinuityBinding, stored: TurnContinuityState | undefined): TurnContinuityState {
  const { sessionId, actorUserId, tenantId, routeId, now } = binding;
  const time = Date.parse(now);
  if (!stored || stored.sessionId !== sessionId || stored.actorUserId !== actorUserId
    || stored.tenantId !== tenantId || stored.routeId !== routeId) return { sessionId, actorUserId, tenantId, routeId, recent: [] };
  return {
    sessionId, actorUserId, tenantId, routeId,
    focus: liveFrame(stored.focus, time) ? stored.focus : undefined,
    recent: Array.isArray(stored.recent) ? stored.recent.slice(0, MAX_FRAMES).filter(frame => liveFrame(frame, time)) : [],
  };
}

/** Save pointers only. Mutable records and displayed labels stay in their owning domains. */
export function recordBoundOutcome(binding: ContinuityBinding, previous: TurnContinuityState | undefined, outcome: TurnOutcome): TurnContinuityState {
  const state = boundContinuity(binding, previous);
  if (outcome.outcome === "failed" || outcome.outcome === "unrelated") return state;
  if (outcome.outcome === "closed") {
    const target = outcome.target;
    if (target && state.focus && state.focus.targets.length === 1
      && same(state.focus.target ?? state.focus.targets[0]!, target)) delete state.focus;
    // Keep positions in old result frames. Removing one would make "the second" mean a different record.
    return state;
  }
  const source = outcome.targets?.length ? outcome.targets : outcome.target ? [outcome.target] : [];
  const save = ({ kind, id, revision }: StoredPointer): StoredPointer => kind === "listing" ? { kind, id } : { kind, id, revision };
  const targets = source.filter(pointer).slice(0, MAX_RESULTS).map(save);
  if (!targets.length) {
    if (outcome.outcome === "switched") delete state.focus;
    return state;
  }
  const target = outcome.target && pointer(outcome.target) ? save(outcome.target) : undefined;
  const frame: Frame = { at: binding.now, targets, target, ...(nonempty(outcome.messageId) ? { messageId: outcome.messageId } : {}) };
  return { ...state, focus: frame, recent: [frame, ...state.recent.filter(previousFrame =>
    !frame.messageId || previousFrame.messageId !== frame.messageId)].slice(0, MAX_FRAMES) };
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function result(candidates: readonly TurnCandidate[]): TurnResolution {
  if (candidates.length > 1) return { status: "ambiguous", options: candidates.slice(0, 3).map(({ label }) => label) };
  const candidate = candidates[0];
  if (!candidate) return { status: "none" };
  const { kind, id, revision } = candidate;
  return { status: "resolved", target: { kind, id, revision } };
}

export function resolveBoundTarget(input: {
  goal: TurnGoal;
  state: TurnContinuityState;
  candidates: readonly TurnCandidate[];
  quotedMessageId?: string;
}): TurnResolution {
  const { goal, state, quotedMessageId } = input;
  const reference = goal.reference;
  if (["none", "start", "list"].includes(goal.operation)) return { status: "none" };
  let candidates = "kind" in reference && reference.kind
    ? input.candidates.filter(candidate => candidate.kind === reference.kind)
    : input.candidates;
  if (reference.type === "selected") {
    const selected = candidates.find(candidate => same(candidate, reference.target) && candidate.revision === reference.target.revision);
    return selected ? result([selected]) : { status: "stale" };
  }
  if (reference.type === "named") {
    const hint = normalize(reference.hint.slice(0, 80));
    candidates = hint ? candidates.filter(candidate => {
      const label = normalize(candidate.label);
      return (" " + label + " ").includes(" " + hint + " ");
    }) : [];
  }
  if (reference.type === "recent") {
    const from = Date.parse(reference.from);
    const to = Date.parse(reference.to);
    if (!(from < to)) return { status: "none" };
    const frames = quotedMessageId ? state.recent.filter(frame => frame.messageId === quotedMessageId) : state.recent;
    const historical = frames.filter(frame => from <= Date.parse(frame.at) && Date.parse(frame.at) < to)
      .flatMap(frame => frame.target ? [frame.target] : frame.targets)
      .filter(ref => !reference.kind || reference.kind === ref.kind);
    // A later turn within the same window can supersede an earlier revision of the same record.
    const latest = historical.filter((ref, index) => historical.findIndex(prior => same(prior, ref)) === index);
    if (latest.some(ref => !candidates.some(candidate => sameVersion(ref, candidate)))) return { status: "stale" };
    const dated = candidates.map(candidate => {
      const observed = frames.filter(frame => frame.target ? sameVersion(frame.target, candidate)
        : frame.targets.some(ref => sameVersion(ref, candidate))).map(frame => Date.parse(frame.at));
      return { candidate, times: [Date.parse(candidate.updatedAt ?? ""), ...observed].filter(Number.isFinite) };
    });
    const matching = dated.filter(({ times }) => !times.length || times.some(at => from <= at && at < to));
    if (matching.some(({ times }) => !times.length)) {
      return { status: "ambiguous", options: matching.slice(0, 3).map(({ candidate }) => candidate.label) };
    }
    candidates = matching.map(({ candidate }) => candidate);
  }
  if (quotedMessageId || reference.type === "quoted") {
    const frame = quotedMessageId ? state.recent.find(recent => recent.messageId === quotedMessageId) : undefined;
    if (frame && (reference.type === "named" || reference.type === "recent")) {
      const refs = [frame.target, ...frame.targets];
      const matching = candidates.filter(candidate => refs.some(ref => ref && sameVersion(ref, candidate)));
      return matching.length ? result(matching) : { status: "stale" };
    }
    return resolveFrame(frame, candidates, reference.type === "ordinal" ? reference.ordinal : undefined);
  }
  if (reference.type === "ordinal") return resolveFrame(state.focus, candidates, reference.ordinal);
  if (reference.type === "focus") return resolveFrame(state.focus, candidates);
  if (reference.type === "named" || reference.type === "recent") return result(candidates);
  if ("kind" in reference && reference.kind === "product_variant") return { status: "none" };
  return "kind" in reference && reference.kind ? result(candidates) : { status: "none" };
}

function resolveFrame(frame: Frame | undefined, candidates: readonly TurnCandidate[], ordinal?: number): TurnResolution {
  if (!frame) return { status: "stale" };
  if (ordinal !== undefined && (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > frame.targets.length)) {
    return { status: "stale" };
  }
  const pointers = ordinal === undefined ? frame.target ? [frame.target] : frame.targets : [frame.targets[ordinal - 1]!];
  const matches = pointers.flatMap(ref => {
    const candidate = candidates.find(value => sameVersion(ref, value));
    return candidate ? [candidate] : [];
  });
  if (matches.length !== pointers.length) return { status: "stale" };
  return result(matches);
}
