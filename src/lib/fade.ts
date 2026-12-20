import { invoke } from "@tauri-apps/api/core";

/**
 * Whole-window cross-fades (a theme, an appearance, a connection's colours) through View Transitions, with their
 * memory bounded whatever the pace of the changes.
 *
 * Each transition snapshots the whole window. The WebKit of macOS 26 keeps that snapshot until the transition's
 * JavaScript object is garbage-collected (fixed in WebKit in December 2026, not yet shipped), which an idle page can
 * put off for minutes: switching between connections of different colours added a window's worth of memory each time.
 * So:
 * - One transition at a time. A change that arrives while one runs joins it: it is applied once that transition's own
 *   change is (its new state is the live page), so the fade carries on to the latest look instead of snapshotting again.
 * - Once a transition has finished, the page asks the app to collect garbage now (src-tauri/src/lib.rs
 *   release_snapshots), which frees its snapshot.
 * - Whatever the collector does, no more than KEPT finished transitions are ever alive (a FinalizationRegistry counts
 *   them): past that, a change shows without a fade until one is freed.
 */
type Transition = { finished: Promise<void>; updateCallbackDone: Promise<void> };
const supported = "startViewTransition" in document;
const native = "__TAURI_INTERNALS__" in window;
const KEPT = 2;
let running: Transition | null = null;
let alive = 0;
const freed = new FinalizationRegistry<null>(() => alive--);

export function fade(update: () => void) {
  if (running) {
    void running.updateCallbackDone.then(update, update);
    return;
  }
  if (!supported || alive >= KEPT || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    update();
    return;
  }
  const t = (document as Document & { startViewTransition: (f: () => void) => Transition }).startViewTransition(update);
  alive++;
  freed.register(t, null);
  running = t;
  const done = () => {
    running = null;
    // After this task the transition is unreachable; the collection the app asks for runs in the page's process later.
    if (native) setTimeout(() => void invoke("release_snapshots").catch(() => undefined), 0);
  };
  t.finished.then(done, done);
}
