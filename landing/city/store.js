// The single source of truth for the demonstration (section 9).
//
// The city, the conversation panel, the district navigation and the lightweight map
// all read from and write to this one store, so switching activities never loses a
// visitor's progress.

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
  /** "full" (3D city), "lite" (poster map) or "static" (no script features yet). */
  mode: "static",
  /** District the camera is looking at, or null for the whole city. */
  focus: null,
  /** District under the pointer or keyboard focus. */
  hover: null,
  /** Story scene currently in view. */
  scene: "meet",
  panelOpen: false,
  /** Active conversation: a scenario id, "menu" or "activities". */
  active: null,
  /** Per-scenario progress: { stepId, data, log, done }. */
  threads: {},
  /** Last city event, used to animate the landmark and the district. */
  pulse: null,
  /** Neo's status indicator: idle | listening | processing | waiting | completed | error. */
  status: "idle",
};
