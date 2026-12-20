// Workspaces that are not on screen at startup load on first use, so the startup bundle carries only what the first
// screen needs. Once the app is idle they are loaded ahead of use, one at a time, so opening one later shows it at once;
// the fallback below only shows when a workspace is opened before that.
import { lazy, Suspense, useState, type ComponentType, type ReactNode } from "react";

/**
 * A component whose code loads on demand. Once loaded it renders like any other: React.lazy alone would suspend on its
 * first render even when the code is already here, and React holds a fallback on screen for at least 300 ms.
 */
export function lazyView<P extends object>(loader: () => Promise<ComponentType<P>>) {
  let ready: ComponentType<P> | null = null;
  let loading: Promise<ComponentType<P>> | null = null;
  const load = () => (loading ??= loader().then((c) => (ready = c)));
  const Waiting = lazy(() => load().then((c) => ({ default: c })));
  // Chosen once per mount, so a view that started waiting is never swapped for another component (and remounted).
  const View = (p: P) => {
    const [Comp] = useState<ComponentType<P>>(() => ready ?? Waiting);
    return <Comp {...p} />;
  };
  return Object.assign(View, { load });
}

export const DashboardView = lazyView(() => import("./dash/DashboardView").then((m) => m.default));
export const DriftView = lazyView(() => import("./drift/DriftView").then((m) => m.DriftView));
export const HistoryView = lazyView(() => import("./views/HistoryView").then((m) => m.HistoryView));
export const ActivityView = lazyView(() => import("./activity/ActivityView").then((m) => m.ActivityView));
export const PlanView = lazyView(() => import("./plan/PlanView").then((m) => m.PlanView));
export const TimelineView = lazyView(() => import("./timeline/TimelineView").then((m) => m.TimelineView));
export const StudioPanel = lazyView(() => import("./shell/Studio").then((m) => m.Studio));

/** A workspace's place while its code loads: the outline of a page, never an empty area. */
export function Loading({ children }: { children: ReactNode }) {
  return (
    <Suspense
      fallback={
        <div className="ws-skel" role="status" aria-busy="true" aria-label="Loading">
          <i className="ws-skel-bar" />
          <div className="ws-skel-grid">
            <i />
            <i />
            <i />
            <i />
          </div>
        </div>
      }
    >
      {children}
    </Suspense>
  );
}

const idle = (f: () => void) => (typeof requestIdleCallback === "function" ? requestIdleCallback(f, { timeout: 4000 }) : setTimeout(f, 1500));

/** Loads every lazy workspace when the app has nothing else to do, the most used first, one per idle period. */
export function preloadWhenIdle() {
  const queue = [DashboardView, HistoryView, PlanView, TimelineView, DriftView, ActivityView, StudioPanel];
  const next = () => {
    const v = queue.shift();
    if (v) idle(() => void v.load().finally(next));
  };
  next();
}
