// A render failure must never leave an empty window. The boundary around the app shows what failed and three ways on;
// nothing reloads by itself. Saved connections, settings and queries live outside React (backend, localStorage,
// module memory), so they survive both Try again and Reload.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { closeWarning, useStore } from "../store";
import { crashReport, crashSummary, type CrashReport } from "./crashReport";

export class CrashBoundary extends Component<{ children: ReactNode }, { failed: boolean; report: CrashReport | null }> {
  state = { failed: false, report: null as CrashReport | null };
  static getDerivedStateFromError(error: unknown) {
    return { failed: true, report: crashReport(error) };
  }
  // The component stack arrives after the first render of the screen: the summary then names where it failed.
  componentDidCatch(error: unknown, info: ErrorInfo) {
    this.setState({ report: crashReport(error, info.componentStack ?? undefined) });
  }
  render() {
    const { failed, report } = this.state;
    return failed && report ? <Crash report={report} retry={() => this.setState({ failed: false, report: null })} /> : this.props.children;
  }
}

function Crash({ report, retry }: { report: CrashReport; retry: () => void }) {
  const s = useStore.getState();
  const loc = s.history[s.cursor];
  const warning = s.page && loc ? closeWarning(loc) : null;
  return (
    <div className="crash" role="alert">
      <div className="crash-drag" data-tauri-drag-region />
      <div className="crash-in">
        <h1 className="crash-title">Loupe could not draw this view</h1>
        <p className="crash-note">Your connections, settings and queries are kept. Try again, close the page that failed, or reload Loupe.</p>
        <code className="crash-err selectable">{crashSummary(report)}</code>
        <div className="crash-acts">
          <button className="btn primary" onClick={retry} autoFocus>
            Try again
          </button>
          {s.page && (
            <button className="btn outline" onClick={() => (useStore.getState().closePage(s.page, true), retry())}>
              Close this page
            </button>
          )}
          <button className="btn outline" onClick={() => location.reload()}>
            Reload Loupe
          </button>
        </div>
        {warning && <p className="crash-warn">{warning.text}</p>}
      </div>
    </div>
  );
}
