// Neo city landing: Rive status indicator adapter.
//
// A plain browser ES module (no build step, no bare imports). It lazy-loads the
// vendored Rive canvas-lite runtime, plays rive/neo-status.riv on one canvas and
// maps the page's demonstration state onto the file's data contract:
//
//   artboard "NeoStatus", state machine "Status", view model "NeoStatus" (auto-bound)
//     number  state          0 idle, 1 listening, 2 processing, 3 waiting, 4 completed, 5 error
//     boolean reducedMotion  true snaps every state to a still pose
//
// Any failure rejects, so the caller can keep its CSS indicator:
//
//   const status = mountRiveStatus(canvas);   // a promise
//   status.setState("listening");             // allowed before it resolves; remembered
//   try { (await status).setState("processing"); } catch { /* keep the CSS fallback */ }

const STATES = Object.freeze({
  idle: 0,
  listening: 1,
  processing: 2,
  waiting: 3,
  completed: 4,
  error: 5,
});

const ARTBOARD = "NeoStatus";
const STATE_MACHINE = "Status";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

// One runtime per page, shared by every mount.
let runtimePromise = null;
// One live controller per canvas.
const mounted = new WeakMap();

function fail(message, cause) {
  const error = new Error(`rive-status: ${message}`);
  if (cause !== undefined) error.cause = cause;
  return error;
}

function joinUrl(base, path) {
  return new URL(`${base.replace(/\/+$/, "")}/${path}`, document.baseURI).href;
}

function withTimeout(promise, ms, what) {
  if (!(ms > 0)) return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(fail(`${what} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// rive.js is a UMD bundle: as a classic script it defines window.rive. It cannot
// be imported as an ES module, so it is injected once and awaited.
function loadRuntime(basePath) {
  if (!runtimePromise) {
    runtimePromise = new Promise((resolve, reject) => {
      if (window.rive && window.rive.Rive) {
        resolve(window.rive);
        return;
      }
      const script = document.createElement("script");
      script.src = joinUrl(basePath, "vendor/rive/rive.js");
      script.async = true;
      script.dataset.neoRiveRuntime = "";
      script.onload = () => {
        if (window.rive && window.rive.Rive && window.rive.RuntimeLoader) resolve(window.rive);
        else reject(fail("runtime script loaded but window.rive is missing"));
      };
      script.onerror = () => reject(fail(`could not load ${script.src}`));
      document.head.appendChild(script);
    })
      .then((rive) => {
        // Only the vendored wasm; no CDN default and no CDN fallback.
        rive.RuntimeLoader.setWasmUrl(joinUrl(basePath, "vendor/rive/rive.wasm"));
        rive.RuntimeLoader.setWasmFallbackUrl(null);
        return rive.RuntimeLoader.awaitInstance().then(
          () => rive,
          (cause) => Promise.reject(fail("could not start the wasm runtime", cause)),
        );
      })
      .catch((error) => {
        runtimePromise = null; // a later mount may retry
        throw error;
      });
  }
  return runtimePromise;
}

async function loadRiv(url, signal) {
  let response;
  try {
    response = await fetch(url, { signal, credentials: "same-origin" });
  } catch (cause) {
    throw fail(`could not fetch ${url}`, cause);
  }
  if (!response.ok) throw fail(`${url} answered ${response.status}`);
  const buffer = await response.arrayBuffer();
  // Every .riv starts with the ASCII magic "RIVE".
  const magic = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
  if (String.fromCharCode(...magic) !== "RIVE") throw fail(`${url} is not a .riv file`);
  return buffer;
}

/**
 * Mounts the Neo status indicator on a canvas.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {{ basePath?: string, state?: keyof STATES, timeoutMs?: number }} [options]
 * @returns {Promise<{ setState(name: string): void, destroy(): void }>} that also
 *   carries setState/destroy itself, so a state set before it resolves is kept.
 */
export function mountRiveStatus(
  canvas,
  { basePath = "/assets/landing/city", state = "idle", timeoutMs = 15000 } = {},
) {
  if (!(canvas instanceof HTMLCanvasElement)) {
    return Promise.reject(fail("mountRiveStatus needs a <canvas> element"));
  }
  if (!(state in STATES)) return Promise.reject(fail(`unknown state "${state}"`));
  mounted.get(canvas)?.destroy();

  const abort = new AbortController();
  const media = window.matchMedia ? window.matchMedia(REDUCED_MOTION_QUERY) : null;
  let wanted = state;
  let reduced = !!(media && media.matches);
  let inView = true;
  let destroyed = false;
  let loaded = false;
  let instance = null;
  let stateProp = null;
  let reducedProp = null;
  let observer = null;
  let freezeFrame = 0;
  let rejectMount = () => {};

  const running = () => loaded && !destroyed && inView && !document.hidden;

  // Plays, or holds still: paused while hidden or off screen, and with reduced
  // motion paused again once the still pose for the current state is drawn.
  function sync() {
    if (!loaded || destroyed) return;
    cancelAnimationFrame(freezeFrame);
    if (!running()) {
      instance.pause();
      return;
    }
    instance.play();
    if (reduced) {
      freezeFrame = requestAnimationFrame(() => {
        freezeFrame = requestAnimationFrame(() => {
          if (reduced && loaded && !destroyed) instance.pause();
        });
      });
    }
  }

  function apply() {
    if (!loaded || destroyed) return;
    reducedProp.value = reduced;
    stateProp.value = STATES[wanted];
    sync();
  }

  const onVisibility = () => sync();
  const onMotionChange = (event) => {
    reduced = event.matches;
    apply();
  };

  function teardown() {
    destroyed = true;
    abort.abort();
    cancelAnimationFrame(freezeFrame);
    observer?.disconnect();
    document.removeEventListener("visibilitychange", onVisibility);
    media?.removeEventListener?.("change", onMotionChange);
    if (instance) {
      try {
        instance.cleanup(); // stops rendering and frees the artboard, state machine and file
      } catch {
        /* already torn down */
      }
    }
    instance = stateProp = reducedProp = null;
    if (mounted.get(canvas) === controller) mounted.delete(canvas);
  }

  const controller = {
    setState(name) {
      if (!(name in STATES)) throw fail(`unknown state "${name}"`);
      wanted = name;
      apply();
    },
    destroy() {
      if (destroyed) return;
      teardown();
      rejectMount(fail("destroyed before it finished loading"));
    },
  };
  mounted.set(canvas, controller);

  const ready = new Promise((resolve, reject) => {
    rejectMount = reject;
    const rivUrl = joinUrl(basePath, "rive/neo-status.riv");
    Promise.all([loadRuntime(basePath), loadRiv(rivUrl, abort.signal)])
      .then(([rive, buffer]) => {
        if (destroyed) return;
        instance = new rive.Rive({
          canvas,
          buffer,
          artboard: ARTBOARD,
          stateMachine: STATE_MACHINE,
          autoBind: true,
          autoplay: false,
          enableSettling: true,
          enableRiveAssetCDN: false,
          shouldDisableRiveListeners: true,
          shouldDisableGamepad: true,
          layout: new rive.Layout({ fit: rive.Fit.Contain, alignment: rive.Alignment.Center }),
          onLoadError: (event) => reject(fail("the runtime could not load the file", event)),
          onLoad: () => {
            if (destroyed) return;
            try {
              instance.resizeDrawingSurfaceToCanvas();
              const vm = instance.viewModelInstance;
              stateProp = vm && vm.number("state");
              reducedProp = vm && vm.boolean("reducedMotion");
              if (!stateProp || !reducedProp) {
                throw fail('the file has no "NeoStatus" view model with "state" and "reducedMotion"');
              }
              if (!instance.stateMachineNames.includes(STATE_MACHINE)) {
                throw fail(`the file has no "${STATE_MACHINE}" state machine`);
              }
              loaded = true;
              document.addEventListener("visibilitychange", onVisibility);
              media?.addEventListener?.("change", onMotionChange);
              if (typeof IntersectionObserver === "function") {
                observer = new IntersectionObserver((entries) => {
                  inView = entries[entries.length - 1].isIntersecting;
                  sync();
                });
                observer.observe(canvas);
              }
              apply();
              resolve(controller);
            } catch (error) {
              reject(error);
            }
          },
        });
      })
      .catch(reject);
  });

  const result = withTimeout(ready, timeoutMs, "loading the status animation").catch((error) => {
    if (!destroyed) teardown();
    throw error;
  });
  result.setState = controller.setState;
  result.destroy = controller.destroy;
  return result;
}

export const RIVE_STATUS_STATES = Object.keys(STATES);
