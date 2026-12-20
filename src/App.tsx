import { Suspense, useEffect, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { ChartBar, ClockCounterClockwise, Code, Database, GitDiff, Graph, Keyboard, Pulse, Rows, WarningCircle } from "@phosphor-icons/react";
import { cyclePage, openWorkspace, useDb, useLoc, useStore, type Workspace } from "./store";
import { useLive, watchSessions } from "./data/live";
import { connectTab, cycleTab, NEW_TAB_EVENT, pruneTabs } from "./data/tabs";
import { ConnectionManager, ConnSheets, SetEnvironment, TabState, Welcome } from "./shell/Connections";
import { Titlebar, EngineMark } from "./shell/Titlebar";
import { Sidebar } from "./shell/Sidebar";
import { PageStrip } from "./shell/Pages";
import { Palette, Help } from "./shell/Palette";
import { SettingsHost } from "./shell/Settings";
import { themeFor, useStudio } from "./data/studio";
import { AiActivityHost } from "./views/AiActivity";
import { EnvBadge } from "./ui/Env";
import { TipLayer } from "./ui/Popover";
import { useSettings } from "./data/settings";
import { ContextMenuHost } from "./ui/ContextMenu";
import { BrowseView } from "./browse/BrowseView";
import { EmptyWorkspace } from "./shell/EmptyWorkspace";
import { JsonFocus } from "./json/JsonFocus";
import { newQueryPage, reopenClosedQuery, SqlView } from "./views/SqlView";
import { SchemaView } from "./views/SchemaView";
import { ActivityView, DashboardView, DriftView, HistoryView, Loading, preloadWhenIdle, StudioPanel, TimelineView } from "./lazy";
import { loadEditor } from "./sql/SqlEditor";
import { useTx } from "./sql/tx";
import { DiscardGuard } from "./sql/guard";
import { HandoffBar } from "./sql/HandoffBar";
import { startHandoffs } from "./sql/handoff";
import { TxBars } from "./sql/TxBars";
import { useDashboards } from "./dash/model";
import { Key, slotRef } from "./shell/statusSlots";
// Answers Loupe MCP's dashboard changes (the backend asks this window to apply them with the editor's own model).
import "./dash/agent";

// The core is relational: browse, query, relationships, and comparing schemas. History is about the app's own queries, so it sits apart.
const WS: { id: Workspace; label: string; icon: typeof Rows; key: string }[] = [
  { id: "browse", label: "Browse", icon: Rows, key: "⌘1" },
  { id: "sql", label: "Query", icon: Code, key: "⌘2" },
  { id: "schema", label: "Relationships", icon: Graph, key: "⌘3" },
  { id: "activity", label: "Sessions", icon: Pulse, key: "⌘7" },
  { id: "drift", label: "Schema drift", icon: GitDiff, key: "⌘5" },
  { id: "dashboard", label: "Dashboards", icon: ChartBar, key: "⌘6" },
  { id: "history", label: "History", icon: ClockCounterClockwise, key: "⌘Y" },
];
/** ⌘1–⌘7. ⌘4 stays History, as it was before the comparison existed. */
const NUMBERED: Record<string, Workspace> = { "1": "browse", "2": "sql", "3": "schema", "4": "history", "5": "drift", "6": "dashboard", "7": "activity" };

/** Typing targets swallow single-key shortcuts. */
export const typing = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement;
  return t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable;
};

export { openWorkspace };

/** welcome: no tab and no History or comparison page, so the main area is the Connection Manager itself. */
function Rail({ welcome }: { welcome: boolean }) {
  const loc = useLoc();
  const active = useStore((s) => s.active);
  const empty = useStore((s) => !!s.active && !s.pages.length);
  const manager = useStore((s) => s.manager);
  const set = useStore((s) => s.set);
  const shown = manager || welcome;
  const on = (ws: Workspace) => loc.ws === ws && !empty && !shown;
  return (
    <nav className="rail">
      {/* Connections first: always reachable, whatever is open. It never connects or disconnects by itself. */}
      <button className={`rail-btn ${shown ? "on" : ""}`} onClick={() => !welcome && set({ manager: !manager })} data-tip="Connections  ⌘0" aria-label="Connections" aria-pressed={shown}>
        <Database size={18} weight={shown ? "fill" : "regular"} />
      </button>
      <span className="rail-sep" />
      {WS.map((w) => (
        <div key={w.id} style={{ display: "contents" }}>
          {w.id === "history" && <span className="rail-sep" />}
          <button className={`rail-btn ${on(w.id) ? "on" : ""}`} disabled={!active && w.id !== "history" && w.id !== "drift"} onClick={() => openWorkspace(w.id)} data-tip={`${w.label}  ${w.key}`} aria-label={w.label}>
            <w.icon size={18} weight={on(w.id) ? "fill" : "regular"} />
          </button>
        </div>
      ))}
      <div style={{ flex: 1 }} />
      <button className="rail-btn" onClick={() => set({ help: true })} data-tip="Keyboard shortcuts  ?" aria-label="Keyboard shortcuts">
        <Keyboard size={18} />
      </button>
    </nav>
  );
}

// The keys a workspace offers when nothing in it has asked for others (a grid with a selection shows its own: see Grid).
const HINTS: Record<Workspace, [string, string][]> = {
  browse: [["↑↓", "select a row"], ["←→", "select a cell"]],
  sql: [["⌘↵", "run"], ["Esc", "editor ⇄ results"]],
  schema: [["click table", "recenter"]],
  drift: [],
  history: [],
  timeline: [["↑↓", "move"], ["↵", "open record"], ["⌘F", "search"]],
  dashboard: [],
  activity: [["↑↓", "select a session"], ["Esc", "clear"]],
};

/** Three parts, left to right: the connection, what the page in front shows (its view fills it), the keys that work now. */
function StatusBar({ usable, empty }: { usable: boolean; empty: boolean }) {
  const loc = useLoc();
  const manager = useStore((s) => s.manager);
  const work = usable && !empty && !manager;
  return (
    <footer className="status">
      <div className="st-group st-conn-group">{usable ? <Session /> : <span className="dim">Not connected</span>}</div>
      <div className="st-group st-ctx" ref={slotRef("context")} hidden={!work} />
      <div className="st-group st-keys" hidden={!work}>
        <span className="st-slot" ref={slotRef("keys")} />
        <span className="st-default">
          {HINTS[loc.ws].map(([k, v]) => (
            <Key key={v} k={k}>
              {v}
            </Key>
          ))}
        </span>
      </div>
    </footer>
  );
}

function Session() {
  const { conn, db } = useDb();
  const lost = useLive((s) => s.sessions[conn.id]?.status === "lost");
  // A transaction this connection holds open somewhere is said; none open is the normal state and says nothing.
  const open = useTx((s) => Object.values(s.open).filter((p) => p.connId === conn.id).length);
  return (
    <>
      <span className="st-conn" data-tip={`${conn.name}\n${conn.user}@${conn.host}:${conn.port}/${db.name}\n${conn.version}`}>
        {conn.environment ? <EnvBadge env={conn.environment} /> : <SetEnvironment c={conn} />}
        <EngineMark engine={conn.engine} />
        <span className="st-name">{conn.name}</span>
        <span className="st-db">{db.name}</span>
        <span className="st-ver">{conn.version}</span>
        {lost && <span className="st-lost">Connection lost</span>}
      </span>
      {open > 0 && (
        <span className="st-ro write" data-tip="Changes wait for Commit or Roll Back (the bar above the workspace)">
          {open === 1 ? "Transaction open" : `${open} transactions open`}
        </span>
      )}
    </>
  );
}

/** A message as a sentence: the server's own words, with the full stop they may lack. */
const sentence = (t: string) => (/[.!?…]$/.test(t) ? t : `${t}.`);

/** Above the workspace: a lost connection never looks open, and says how to get it back. */
function Banner({ id }: { id: string }) {
  const s = useLive((x) => x.sessions[id]);
  // The server's own words: Loupe had reached the server, so no guessed headline ("Could not reach …") is put before them.
  const why = s?.status === "lost" && s.error?.message ? sentence(s.error.message.trim()) : null;
  if (s?.status === "lost")
    return (
      <div className="banner bad" role="alert">
        <WarningCircle size={14} weight="fill" />
        <span className="banner-text">
          <b>Connection lost.</b> {why && `${why} `}What is on screen was loaded before.
        </span>
        <button className="btn outline" onClick={() => void connectTab(id)}>
          Reconnect
        </button>
      </div>
    );
  if (s?.status === "open" && s.unresponsive)
    return (
      <div className="banner warn" role="status">
        <WarningCircle size={14} weight="fill" />
        <span className="banner-text">
          <b>Not responding.</b> {sentence(s.unresponsive.message)} Queries may wait or time out.
        </span>
        <button className="btn outline" onClick={() => void connectTab(id)}>
          Reconnect
        </button>
      </div>
    );
  if (s?.status === "connecting" && s.db)
    return (
      <div className="banner" role="status">
        <span className="banner-text">Connecting…</span>
      </div>
    );
  return null;
}

function Toast() {
  const toast = useStore((s) => s.toast);
  return toast ? (
    <div className="toast" key={toast.id} role="status">
      {toast.text}
    </div>
  ) : null;
}

const inTauri = "__TAURI_INTERNALS__" in window;

export function App() {
  const loc = useLoc();
  const sidebarWidth = useSettings((s) => s.sidebarWidth);
  const palette = useStore((s) => s.palette);
  const help = useStore((s) => s.help);
  const studio = useStudio((s) => s.open);
  // A Theme Studio look on screen: its texture is a layer of the window (data/look.ts apply paints it).
  const looked = useStudio((s) => !!themeFor(s.conn, s));
  const manager = useStore((s) => s.manager);
  const active = useStore((s) => s.active);
  const page = useStore((s) => s.page);
  const configs = useLive((s) => s.configs);
  const loaded = useLive((s) => s.loaded);
  const loadError = useLive((s) => s.loadError);
  const cfg = configs.find((c) => c.id === active);
  const st = useLive((s) => s.sessions[active]);
  // A session's catalog is on screen while it is open, lost (under a banner) or connecting again.
  const usable = !!cfg && !!st?.db;
  const history = loc.ws === "history";
  // History and the schema comparison do not belong to the tab's session: they show whatever the tab's state.
  const free = history || loc.ws === "drift";
  // No tab (or its connection is gone) and no History or comparison page: the main area is the Connection Manager.
  const welcome = !free && !cfg;
  // Every page of the tab closed: the empty workspace, never a page reopened behind the user's back.
  const empty = useStore((s) => !!s.active && !s.pages.length);
  // Dashboards belong to the tab's connection but are local definitions: they show whether or not a session is open.
  const dash = !!cfg && !empty && loc.ws === "dashboard";
  const own = free || dash;

  useEffect(() => {
    void useLive.getState().load();
    void useDashboards.getState().load();
    void loadEditor();
    preloadWhenIdle();
    return watchSessions();
  }, []);

  // Tabs restored from the last launch or left behind by a deleted connection.
  useEffect(() => {
    if (loaded && !loadError) pruneTabs(configs.map((c) => c.id));
  }, [loaded, loadError, configs]);

  // SQL handed over by coding agents (open_in_loupe): new query pages, never run, never connecting.
  useEffect(() => (inTauri ? startHandoffs() : undefined), []);

  // The native menu: Settings and History.
  useEffect(() => {
    if (!inTauri) return;
    const off = listen<string>("menu", (e) => {
      const s = useStore.getState();
      if (e.payload === "settings") s.set({ settingsOpen: true });
      else if (e.payload === "history") openWorkspace("history");
      // ⌘W closes the page in front; a modal sheet or an empty window has nothing to close.
      else if (e.payload === "close-page" && s.active && !document.querySelector(".scrim")) s.closePage(s.page);
    });
    return () => void off.then((f) => f());
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = useStore.getState();
      const mod = e.metaKey || e.ctrlKey;
      const modal = !!document.querySelector(".scrim");
      // ⌘K and ⌘T work over the palette and the Connection Manager (both only ways in), never over a sheet such as a form or a confirmation.
      const sheet = !!document.querySelector(".scrim:not(.cm-layer)") && !s.palette;
      const k = e.key.toLowerCase();
      // The code editor and the filter bar own the keys they bind (⌘⇧K delete line, ⌘D, ⌘/, ⌘[ …): CodeMirror preventDefaults what it ran, so the app's own chord stands down.
      if (e.defaultPrevented && (e.target as Element | null)?.closest?.(".cm-editor")) return;
      if (e.metaKey && !e.shiftKey && !e.altKey && k === "p") {
        // ⌘P: Go to anything (tables, records, actions).
        e.preventDefault();
        if (!sheet) s.set({ palette: !s.palette });
      } else if (e.metaKey && !e.shiftKey && !e.altKey && k === "k") {
        // ⌘K: the connection switcher (every saved connection, open or closed).
        e.preventDefault();
        if (!sheet) (s.set({ palette: false }), window.dispatchEvent(new Event(NEW_TAB_EVENT)));
      } else if (e.metaKey && !e.altKey && k === "t") {
        // ⌘T: a new query page in the connection tab in front, in the database the page in front works in. ⌘⇧T: the last closed query back.
        e.preventDefault();
        if (sheet) return;
        // Over the Connection Manager or the palette: the new page is where the shortcut takes you.
        s.set({ manager: false, palette: false });
        if (e.shiftKey) {
          if (!reopenClosedQuery()) s.notify("No closed query to reopen.");
        } else if (!s.active) window.dispatchEvent(new Event(NEW_TAB_EVENT));
        else newQueryPage();
      } else if (e.metaKey && e.shiftKey && (e.code === "BracketRight" || e.code === "BracketLeft")) {
        e.preventDefault();
        if (!modal) cycleTab(e.code === "BracketRight" ? 1 : -1);
      } else if (e.ctrlKey && e.key === "Tab") {
        e.preventDefault();
        if (!modal) cycleTab(e.shiftKey ? -1 : 1);
      } else if (e.metaKey && e.altKey && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        // ⌘⌥→ / ⌘⌥←: next or previous page; with ⇧, move the page itself.
        e.preventDefault();
        if (modal || !s.active) return;
        const step = e.key === "ArrowRight" ? 1 : -1;
        if (e.shiftKey) s.movePage(s.page, s.pages.findIndex((p) => p.id === s.page) + step);
        else cyclePage(step);
      } else if (mod && !e.shiftKey && !e.altKey && e.key === "0") {
        e.preventDefault();
        // Not over another sheet: the form or Settings keep the keys while open. With no workspace the manager is already the main area.
        const welcome = !useLive.getState().configs.some((c) => c.id === s.active) && !["history", "drift"].includes(s.history[s.cursor].ws);
        if (!welcome && !document.querySelector(".scrim:not(.cm-layer)")) s.set({ manager: !s.manager });
      } else if (mod && !e.shiftKey && e.key in NUMBERED) {
        e.preventDefault();
        openWorkspace(NUMBERED[e.key]);
      } else if (mod && !e.shiftKey && k === "y") {
        e.preventDefault();
        openWorkspace("history");
      } else if (mod && !e.shiftKey && e.key === "[") {
        e.preventDefault();
        if (!modal) s.back();
      } else if (mod && !e.shiftKey && e.key === "]") {
        e.preventDefault();
        if (!modal) s.forward();
      } else if (!typing(e) && e.key === "?") {
        s.set({ help: !s.help });
      } else if (!typing(e) && !modal && e.key === "/") {
        const filter = document.getElementById("table-filter");
        if (filter) {
          e.preventDefault();
          filter.focus();
        }
      } else if (e.key === "Escape" && (s.palette || s.help)) {
        s.set({ palette: false, help: false });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  let view: ReactNode;
  if (history) view = <HistoryView />;
  else if (loc.ws === "drift") view = <DriftView />;
  else if (welcome) view = <Welcome />;
  else if (dash) view = <DashboardView />;
  else if (!usable) view = <TabState />;
  else if (empty) view = <EmptyWorkspace />;
  else view = loc.ws === "sql" ? <SqlView /> : loc.ws === "schema" ? <SchemaView /> : loc.ws === "timeline" ? <TimelineView /> : loc.ws === "activity" ? <ActivityView /> : <BrowseView />;

  return (
    <div className={`app ws-${own ? loc.ws : usable && !empty ? loc.ws : usable ? "empty" : "welcome"}`} style={{ ["--side-w" as string]: `${sidebarWidth}px` }}>
      {looked && <i className="st-mat" aria-hidden="true" />}
      {looked && <i className="st-tex" aria-hidden="true" />}
      <Titlebar />
      <Rail welcome={welcome} />
      {/* Activity is about the server, not its tables: the table list would only take room. */}
      {usable && !own && loc.ws !== "activity" && <Sidebar />}
      <div className="main-col">
        {cfg && (usable || own) && <PageStrip canAdd={usable} />}
        {usable && !own && <Banner id={active} />}
        <TxBars />
        <HandoffBar />
        {/* One mount per page, so each keeps its own grid; query pages share one, so a running query survives a switch. */}
        <main className="main" key={usable && !own ? `${active}|${loc.db}|${loc.ws === "sql" ? "sql" : page}|${st.epoch}` : `${active}|${page}|${loc.ws}`}>
          <Loading>{view}</Loading>
          {usable && !empty && !own && loc.doc && <JsonFocus />}
        </main>
      </div>
      <StatusBar usable={usable} empty={empty} />
      {palette && <Palette />}
      {/* One manager at a time: with no workspace it is the main area itself, not a layer over a second copy. */}
      {manager && !welcome && <ConnectionManager />}
      {help && <Help />}
      <ConnSheets />
      <SettingsHost />
      {studio && (
        <Suspense fallback={null}>
          <StudioPanel />
        </Suspense>
      )}
      <AiActivityHost />
      <TipLayer />
      <ContextMenuHost />
      <Toast />
      <DiscardGuard />
    </div>
  );
}
