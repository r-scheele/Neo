// The single source of truth for the demonstration (section 9).
//
// The page and the conversation read from and write to this one store, so switching
// activities never loses a visitor's progress.

export function createStore(initial) {
  let state = initial;
  const listeners = new Set();
  return {
    get: () => state,
    set(patch) {
      const next = typeof patch === "function" ? patch(state) : patch;
      if (!next) return;
      state = { ...state, ...next };
      for (const listener of listeners) listener(state);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const INITIAL_STATE = {
  panelOpen: false,
  /** Active conversation: a scenario id, "menu" or "activities". */
  active: null,
  /** Per-scenario progress: { stepId, data, log, done }. */
  threads: {},
  /** Neo's status indicator: idle | listening | processing | waiting | completed | error. */
  status: "idle",
};
