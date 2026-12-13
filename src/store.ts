import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { create } from "zustand";
import type { ConnConfig, Session } from "./data/api";
import type { Database, Row, Table } from "./data/model";
import { tableById } from "./data/model";
import { recKey, useLive } from "./data/live";
import { returnTo } from "./browse/usePages";
import type { Path } from "./lib/json";

export type Workspace = "browse" | "sql" | "schema" | "drift" | "history" | "timeline" | "dashboard" | "activity";
const WORKSPACES: Workspace[] = ["browse", "sql", "schema", "drift", "history", "timeline", "dashboard", "activity"];
export type JsonView = "inspect" | "tree" | "table" | "raw";

/** A JSON document is always a cell: one column of one row. */
export interface DocRef {
  table: string;
  pk: string; // record key
  col: string;
}

/** One stop on the exploration trail. Everything navigable lives here so ⌘[ / ⌘] can replay it. */
export interface Loc {
  ws: Workspace;
  conn: string;
  db: string;
  table: string;
  pk: string | null; // record key (see model.keyOf)
  doc: DocRef | null; // set: the JSON focus layer is open over the workspace
  path: Path;
  compare: DocRef | null;
  /** Query workspace: which query of the database this page edits (SqlView's id); null until the page has one.
   *  Dashboards: which dashboard the page shows; null for the tab's list of dashboards. */
  query: string | null;
}

export type FilterOp = "=" | "≠" | ">" | "<" | "contains" | "is null" | "is not null";
export interface Filter {
  col: string;
  path?: Path; // filters can reach into JSON
  op: FilterOp;
  value?: string;
}

/**
 * One tab per connection (tab id = connection id). The active tab's workspace lives in the top-level fields of State, so every
 * selector keeps working. A background tab parks its copy in `work`; activate() swaps the two. Nothing here touches a session.
 */
export interface Tab {
  id: string;
  work?: Work;
}

/**
 * Inside a connection tab, pages: a table being browsed, a query, the map, history. Same swap one level down:
 * the active page's fields are the top-level ones, a background page parks them in `work`. Switching pages never touches a session.
 */
export interface Page {
  id: string;
  work?: PageWork;
}

/** The fields that belong to one page. A new per-page field is added here and in State, nowhere else. */
const PAGE = ["history", "cursor", "marks", "filters", "where", "sort", "selection", "transposed"] as const;
export type PageWork = Pick<State, (typeof PAGE)[number]>;
/** The fields that belong to one connection tab: its pages (the active one's fields included) and its layout. */
const WORK = [...PAGE, "inspector", "hidden", "widths", "pages", "page"] as const;
export type Work = Pick<State, (typeof WORK)[number]>;

export interface State {
  // The active page of the active tab (parked in Page.work / Tab.work while in the background).
  history: Loc[];
  cursor: number;
  inspector: boolean;
  marks: string[]; // record keys marked for comparison
  filters: Record<string, Filter[]>;
  /** Filter-bar condition per table id (SQL fragment); "" when none. */
  where: Record<string, string>;
  sort: Record<string, { col: string; dir: 1 | -1 } | undefined>;
  // The active tab's layout, shared by its pages.
  hidden: Record<string, string[]>;
  widths: Record<string, number>;
  /** Selected rows per grid (gridKey), in selection order. The focused row stays loc.pk (Browse). */
  selection: Record<string, { keys: string[]; anchor: string | null }>;
  /** Grids shown transposed (one row per column), by grid: switching back and forth never runs anything. */
  transposed: Record<string, boolean>;
  /** The active tab's pages in strip order; the active one has no `work` (its fields are the ones above). */
  pages: Page[];
  /** Id of the active page. */
  page: string;

  // Shared by every tab.
  inspectorWidth: number;
  sqlEditorHeight: number | null; // null: fit the query
  jsonView: JsonView;
  palette: boolean;
  help: boolean;
  settingsOpen: boolean;
  /** The AI Activity sheet is open: what agents ran through Loupe MCP. */
  aiActivityOpen: boolean;
  /** The Connection Manager covers the workspace (which stays mounted underneath, untouched). */
  manager: boolean;
  sqlText: string;
  /** The name the query page opened with sqlText takes ("" = "From JSON"). */
  sqlName: string;
  /** The database the query page opened next should target ("" = the connection tab's own). Set with sqlText or alone (a new query in a database); the query workspace takes it when it gives the page a query. */
  sqlDb: string;
  /** The coding agent that handed over sqlText (open_in_loupe), for the query page to say so. */
  sqlFrom: { client: string; at: number } | null;
  /** A query page the page strip is asking about before closing it: its SQL has changes kept nowhere else. */
  closing: string | null;
  toast: { text: string; id: number } | null;
  tabs: Tab[];
  /** Id of the active tab; "" when no tab is open. */
  active: string;

  go: (patch: Partial<Loc>, mode?: "push" | "replace") => void;
  back: () => void;
  forward: () => void;
  jump: (i: number) => void;
  set: (patch: Partial<Omit<State, Actions>>) => void;
  notify: (text: string) => void;
  /** Switch to a tab. Parks the current workspace and restores the tab's. Never disconnects. */
  activate: (id: string) => void;
  /** Activate the tab for a connection, adding it (with a fresh workspace) when it is not open. */
  openTab: (id: string) => void;
  /** Remove tabs from the strip (no I/O: see closeTabs in data/tabs.ts). The neighbour of a removed active tab takes over. */
  removeTabs: (ids: string[]) => void;
  /** Change a tab's workspace whether it is active or parked, e.g. when its connect finishes while another tab is in front. */
  editTab: (id: string, fn: (w: Work) => Partial<Work>) => void;
  /** Switch to a page of the active tab. Never disconnects or reloads what the page already holds. */
  activatePage: (id: string) => void;
  /**
   * Open something in a page of the active tab. With `filters`, always a new page browsing the table through them. Otherwise
   * (unless `reuse: false`) a page already showing it is brought forward, a page with no table yet is used, else a new page
   * opens to the right of the current one. The current page is never navigated away.
   */
  openPage: (loc: Partial<Loc>, opts?: { reuse?: boolean; filters?: Filter[] }) => void;
  /** Close a page; the neighbour takes over. The last page is replaced by a fresh one. Never disconnects. A query page whose SQL was changed and is not empty asks first (`closing`), unless `force`. */
  closePage: (id: string, force?: boolean) => void;
  /** Move a page to position `to` in the strip. */
  movePage: (id: string, to: number) => void;
}
type Actions = "go" | "back" | "forward" | "jump" | "set" | "notify" | "activate" | "openTab" | "removeTabs" | "editTab" | "activatePage" | "openPage" | "closePage" | "movePage";

const start: Loc = { ws: "browse", conn: "", db: "", table: "", pk: null, doc: null, path: [], compare: null, query: null };

export const INSPECTOR_WIDTH = 360;

/** Window event when a page closes, with its Loc as detail: the query workspace forgets the page's query. */
export const PAGE_CLOSED = "loupe:page-closed";

/** Query pages one connection tab may hold: each keeps its text, results and run. */
export const MAX_QUERY_PAGES = 30;

/** Why closing a page would lose something. `kind` picks the buttons the page strip asks with; `text` is what it says. */
export interface CloseWarning {
  kind: "transaction" | "script" | "unsaved";
  text: string;
}
/** Why closing a page would lose something (null: nothing). The query workspace says: it owns the query texts and their transactions. */
let dirtyQuery: (l: Loc) => CloseWarning | null = () => null;
export const onDirtyCheck = (f: (l: Loc) => CloseWarning | null) => void (dirtyQuery = f);
export const closeWarning = (l: Loc) => dirtyQuery(l);

let pageSeq = 0;
const newPageId = () => `p${Date.now().toString(36)}${(++pageSeq).toString(36)}`;
/** When each page was last in front, so the rail returns to the most recent page of a kind. */
const lastSeen = new Map<string, number>();

/** A page showing `at`, with nothing else in it yet. */
const freshPage = (at: Loc): PageWork => ({ history: [at], cursor: 0, marks: [], filters: {}, where: {}, sort: {}, selection: {}, transposed: {} });

/** A tab's workspace before anything was opened in it: one page. */
export const freshWork = (conn: string, at: Partial<Loc> = {}): Work => {
  const id = newPageId();
  return { ...freshPage({ ...start, ...at, conn }), inspector: true, hidden: {}, widths: {}, pages: [{ id }], page: id };
};

const take = (s: Work): Work => Object.fromEntries(WORK.map((k) => [k, s[k]])) as Work;
const takePage = (s: PageWork): PageWork => Object.fromEntries(PAGE.map((k) => [k, s[k]])) as PageWork;
/** The tab list with the active tab's live workspace stored back into it. */
const parked = (s: State): Tab[] => s.tabs.map((t) => (t.id === s.active ? { id: t.id, work: take(s) } : t));
/** The page list with the active page's live fields stored back into it. */
const parkedPages = (s: State): Page[] => s.pages.map((p) => (p.id === s.page ? { id: p.id, work: takePage(s) } : p));

/** Where a page of the active tab is now. */
export function pageLoc(s: Pick<State, "page" | "history" | "cursor">, p: Page): Loc | undefined {
  const w = p.id === s.page ? s : p.work;
  return w?.history[w.cursor];
}

/** The same thing already open in a page: a table, a query, a record's timeline, or the one map / history page. */
function shows(l: Loc | undefined, want: Loc) {
  if (!l || l.ws !== want.ws) return false;
  if (want.ws === "browse") return l.table === want.table;
  if (want.ws === "timeline") return l.db === want.db && l.table === want.table && l.pk === want.pk;
  if (want.ws === "sql") return want.query != null && l.query === want.query;
  if (want.ws === "dashboard") return l.query === want.query;
  return true;
}

/* Persistence: tabs come back after a restart as tabs, never as connections. ----------- */
const KEY = "loupe.tabs.v2";
const KEY_V1 = "loupe.tabs.v1"; // one place per tab, before pages
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const only = <T,>(v: unknown, ok: (x: unknown) => boolean) => Object.fromEntries(Object.entries(rec(v)).filter(([, x]) => ok(x))) as Record<string, T>;
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** A saved page: its place and its table settings, no history, selection or open documents. */
function revivePage(conn: string, p: Record<string, unknown>): PageWork {
  const l = rec(p.loc);
  const ws = WORKSPACES.includes(l.ws as Workspace) ? (l.ws as Workspace) : "browse";
  const loc: Loc = { ...start, conn, ws, db: str(l.db), table: str(l.table), pk: typeof l.pk === "string" ? l.pk : null, query: typeof l.query === "string" ? l.query : null };
  return {
    ...freshPage(loc),
    filters: only<Filter[]>(p.filters, Array.isArray),
    where: only<string>(p.where, (x) => typeof x === "string"),
    sort: only<{ col: string; dir: 1 | -1 }>(p.sort, (x) => typeof rec(x).col === "string" && (rec(x).dir === 1 || rec(x).dir === -1)),
  };
}

/** A saved tab as a workspace. A tab saved before pages existed (v1) becomes one page. */
function revive(id: string, t: Record<string, unknown>): Work {
  const pages: { id: string; work: PageWork }[] = [];
  for (const p of Array.isArray(t.pages) ? t.pages.map(rec) : [t]) {
    const pid = typeof p.id === "string" && p.id !== id && !pages.some((x) => x.id === p.id) ? p.id : newPageId();
    pages.push({ id: pid, work: revivePage(id, p) });
  }
  // Every page closed when it was saved: it comes back empty, in the database it was in.
  if (!pages.length) return Array.isArray(t.pages) ? { ...freshWork(id, { db: str(t.db) }), pages: [], page: "" } : freshWork(id);
  const front = pages.find((p) => p.id === t.page) ?? pages[0];
  return {
    ...front.work,
    inspector: t.inspector !== false,
    hidden: only<string[]>(t.hidden, Array.isArray),
    widths: only<number>(t.widths, (x) => typeof x === "number"),
    pages: pages.map((p) => (p.id === front.id ? { id: p.id } : p)),
    page: front.id,
  };
}

function loadTabs(): { tabs: Tab[]; active: string } {
  try {
    const raw = rec(JSON.parse(localStorage.getItem(KEY) ?? localStorage.getItem(KEY_V1) ?? "null"));
    const tabs: Tab[] = [];
    for (const item of Array.isArray(raw.tabs) ? raw.tabs : []) {
      const t = rec(item);
      if (typeof t.id === "string" && t.id && !tabs.some((x) => x.id === t.id)) tabs.push({ id: t.id, work: revive(t.id, t) });
    }
    return { tabs, active: tabs.some((t) => t.id === raw.active) ? (raw.active as string) : (tabs[0]?.id ?? "") };
  } catch {
    return { tabs: [], active: "" };
  }
}

function snapshot(s: State) {
  const page = (id: string, w: PageWork) => {
    const l = w.history[w.cursor];
    return { id, loc: { ws: l.ws, db: l.db, table: l.table, pk: l.pk, query: l.query }, filters: w.filters, where: w.where, sort: w.sort };
  };
  const tab = (id: string, w: Work) => ({
    id,
    inspector: w.inspector,
    hidden: w.hidden,
    widths: w.widths,
    page: w.page,
    db: w.history[w.cursor].db,
    pages: w.pages.flatMap((p) => {
      const pw = p.id === w.page ? w : p.work;
      return pw ? [page(p.id, pw)] : [];
    }),
  });
  return { active: s.active, tabs: s.tabs.flatMap((t) => { const w = t.id === s.active ? s : t.work; return w ? [tab(t.id, w)] : []; }) };
}

const restored = loadTabs();

export const useStore = create<State>((set, get) => ({
  ...(restored.tabs.find((t) => t.id === restored.active)?.work ?? freshWork("")),
  inspectorWidth: INSPECTOR_WIDTH,
  sqlEditorHeight: null,
  jsonView: "inspect",
  palette: false,
  help: false,
  settingsOpen: false,
  aiActivityOpen: false,
  manager: false,
  sqlText: "",
  sqlName: "",
  sqlDb: "",
  sqlFrom: null,
  closing: null,
  toast: null,
  tabs: restored.tabs.map((t) => (t.id === restored.active ? { id: t.id } : t)),
  active: restored.active,

  go(patch, mode = "push") {
    const s = get();
    const { history, cursor } = s;
    const cur = history[cursor];
    const next = { ...cur, ...patch };
    if (patch.table && patch.table !== cur.table && !("pk" in patch)) next.pk = null;
    if (JSON.stringify(next) === JSON.stringify(cur)) return;
    // A tab with every page closed: going somewhere opens a page for it.
    if (s.active && !s.pages.length) {
      const id = newPageId();
      return set({ pages: [{ id }], page: id, ...freshPage(next) });
    }
    const extra: Partial<State> = patch.table && patch.table !== cur.table ? { marks: [] } : {};
    if (mode === "replace") set({ history: [...history.slice(0, cursor), next, ...history.slice(cursor + 1)], ...extra });
    else set({ history: [...history.slice(0, cursor + 1), next].slice(-200), cursor: Math.min(cursor + 1, 199), ...extra });
  },
  back: () => set((s) => ({ cursor: Math.max(0, s.cursor - 1) })),
  forward: () => set((s) => ({ cursor: Math.min(s.history.length - 1, s.cursor + 1) })),
  jump: (i) => set({ cursor: i }),
  set: (patch) => set(patch as Partial<State>),
  notify: (text) => set({ toast: { text, id: Date.now() } }),

  activate(id) {
    const s = get();
    // Choosing a tab always leads back to it, from the Connection Manager too.
    if (s.manager) set({ manager: false });
    const to = s.tabs.find((t) => t.id === id);
    if (!to?.work || id === s.active) return;
    returnTo(id); // its grid comes back as it was left, with no reload
    set({ tabs: parked(s).map((t) => (t.id === id ? { id } : t)), active: id, ...to.work });
  },
  openTab(id) {
    const s = get();
    if (s.tabs.some((t) => t.id === id)) return get().activate(id);
    set({ tabs: [...parked(s), { id }], active: id, manager: false, ...freshWork(id) });
  },
  removeTabs(ids) {
    const s = get();
    const drop = new Set(ids);
    const rest = s.tabs.filter((t) => !drop.has(t.id));
    if (!drop.has(s.active)) return set({ tabs: rest });
    const at = s.tabs.findIndex((t) => t.id === s.active);
    const to = s.tabs.slice(at + 1).find((t) => !drop.has(t.id)) ?? s.tabs.slice(0, at).findLast((t) => !drop.has(t.id));
    if (!to?.work) return set({ tabs: [], active: "", ...freshWork("") });
    set({ tabs: rest.map((t) => (t.id === to.id ? { id: t.id } : t)), active: to.id, ...to.work });
  },
  editTab(id, fn) {
    const s = get();
    if (id === s.active) return set(fn(s));
    set({ tabs: s.tabs.map((t) => (t.id === id && t.work ? { ...t, work: { ...t.work, ...fn(t.work) } } : t)) });
  },

  activatePage(id) {
    const s = get();
    const to = s.pages.find((p) => p.id === id);
    if (!to?.work || id === s.page) return;
    lastSeen.set(s.page, Date.now());
    returnTo(s.active); // a grid comes back as it was left, with no reload
    set({ pages: parkedPages(s).map((p) => (p.id === id ? { id } : p)), page: id, ...to.work });
  },
  openPage(patch, opts = {}) {
    const s = get();
    const cur = s.history[s.cursor];
    const want: Loc = { ...start, conn: s.active, db: cur.db, ...patch };
    const nav = { doc: null, compare: null, path: [], ...patch };
    if (!opts.filters && opts.reuse !== false) {
      const hit = s.pages.find((p) => shows(pageLoc(s, p), want));
      if (hit) {
        get().activatePage(hit.id);
        return get().go(nav);
      }
      if (want.ws === "browse" && want.pk == null && !cur.table && cur.ws === "browse") return get().go(nav, "replace");
    }
    if (want.ws === "sql" && s.pages.filter((p) => pageLoc(s, p)?.ws === "sql").length >= MAX_QUERY_PAGES) {
      set({ sqlText: "", sqlName: "", sqlDb: "", sqlFrom: null });
      return get().notify(`A connection tab holds at most ${MAX_QUERY_PAGES} query pages. Close one to open another.`);
    }
    lastSeen.set(s.page, Date.now());
    const id = newPageId();
    const pages = parkedPages(s);
    pages.splice(pages.findIndex((p) => p.id === s.page) + 1, 0, { id });
    set({ pages, page: id, ...freshPage(want), filters: opts.filters ? { [want.table]: opts.filters } : {} });
  },
  closePage(id, force = false) {
    const s = get();
    const at = s.pages.findIndex((p) => p.id === id);
    if (at < 0) return;
    const gone = pageLoc(s, s.pages[at]);
    // A query with edits kept nowhere else is not dropped by a stray click: the page strip asks first.
    if (!force && gone && dirtyQuery(gone)) return set({ closing: id });
    if (s.closing) set({ closing: null });
    lastSeen.delete(id);
    if (s.pages.length === 1) {
      // The last page closes too: the tab stays, connected, with no page (App shows the empty workspace). Nothing reopens on its own.
      set({ pages: [], page: "", ...freshPage({ ...start, conn: s.active, db: gone?.db ?? "" }) });
    } else if (id !== s.page) {
      set({ pages: s.pages.filter((p) => p.id !== id) });
    } else {
      const to = s.pages[at + 1] ?? s.pages[at - 1];
      returnTo(s.active);
      set({ pages: s.pages.filter((p) => p.id !== id).map((p) => (p.id === to.id ? { id: p.id } : p)), page: to.id, ...to.work! });
    }
    if (gone) window.dispatchEvent(new CustomEvent(PAGE_CLOSED, { detail: gone }));
  },
  movePage(id, to) {
    const { pages } = get();
    const from = pages.findIndex((p) => p.id === id);
    const at = Math.max(0, Math.min(pages.length - 1, to));
    if (from < 0 || from === at) return;
    const next = pages.slice();
    next.splice(at, 0, ...next.splice(from, 1));
    set({ pages: next });
  },
}));

/** Pages added at the end of the strip, behind the current one (e.g. saved queries coming back as pages). */
export function addPages(locs: Loc[]) {
  if (locs.length) useStore.setState((s) => ({ pages: [...s.pages, ...locs.map((l) => ({ id: newPageId(), work: freshPage(l) }))] }));
}

/** The rail and ⌘1–5: the most recent page of that kind, else a new one. The current page is never navigated away. */
export function openWorkspace(ws: Workspace) {
  const s = useStore.getState();
  const cur = s.history[s.cursor];
  // Leaving the Connection Manager for the workspace already underneath returns to it exactly as it was.
  if (s.manager) {
    s.set({ manager: false });
    if (cur.ws === ws && (s.pages.length || !s.active)) return;
  }
  // History and the schema comparison stand apart from the tab's own session: they open even without a connection tab.
  const free = ws === "history" || ws === "drift";
  if (!free && !s.active) return;
  if ((cur.ws === ws && s.pages.length) || !s.active) return s.go({ ws, doc: null, compare: null, path: [] });
  const recent = s.pages.filter((p) => pageLoc(s, p)?.ws === ws).sort((a, b) => (lastSeen.get(b.id) ?? 0) - (lastSeen.get(a.id) ?? 0))[0];
  if (recent) return s.activatePage(recent.id);
  const table = cur.table || (resolve(cur)?.db.tables[0]?.id ?? "");
  s.openPage(ws === "sql" || ws === "dashboard" || ws === "activity" || free ? { ws } : { ws, table, pk: null }, { reuse: false });
}

/** A new query page, in `database` when that is not the connection tab's own. */
export function openSqlEditor(database = "") {
  useStore.setState({ sqlDb: database });
  useStore.getState().openPage({ ws: "sql" }, { reuse: false });
}

/** ⌘⌥→ / ⌘⌥←: the next or previous page of the active tab. */
export function cyclePage(step: 1 | -1) {
  const { pages, page, activatePage } = useStore.getState();
  if (pages.length < 2) return;
  const i = pages.findIndex((p) => p.id === page);
  activatePage(pages[(i + step + pages.length) % pages.length].id);
}

let saved: unknown[] = [];
let saveTimer = 0;
useStore.subscribe((s) => {
  const now = [s.tabs, s.active, s.pages, s.page, s.history[s.cursor], s.inspector, s.filters, s.where, s.sort, s.hidden, s.widths];
  if (now.every((v, i) => v === saved[i])) return;
  saved = now;
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => localStorage.setItem(KEY, JSON.stringify(snapshot(useStore.getState()))), 250);
});

export const useLoc = () => useStore((s) => s.history[s.cursor]);

/** Where a tab is: the current stop of its trail, whether the tab is active or parked. */
export function tabLoc(s: State, t: Tab): Loc | undefined {
  const w = t.id === s.active ? s : t.work;
  return w?.history[w.cursor];
}

export interface OpenDb {
  conn: ConnConfig & { version: string };
  session: Session;
  db: Database;
}

/** The session behind a location, while its catalog is on screen: open, lost (banner) or connecting again. Null otherwise. */
export function resolve(loc: Pick<Loc, "conn">): OpenDb | null {
  const live = useLive.getState();
  const st = live.sessions[loc.conn];
  const cfg = live.configs.find((c) => c.id === loc.conn);
  if (!st?.db || !st.session || !cfg) return null;
  return { conn: { ...cfg, version: st.session.serverVersion }, session: st.session, db: st.db };
}

/** For views that render only while a session is on screen (App guards this). */
export function useDb(): OpenDb {
  const loc = useLoc();
  const st = useLive((s) => s.sessions[loc.conn]);
  useLive((s) => s.configs);
  const r = resolve(loc);
  if (!r) throw new Error(`No open session for ${loc.conn} (${st?.status ?? "none"})`);
  return r;
}

/** A record already in the shared cache (loaded in a page, or fetched by key). */
export function recordOf(conn: string, db: Database, tableId: string, key: string | null): { table: Table; row: Row } | null {
  const table = tableById(db, tableId);
  if (!table || key == null) return null;
  const row = useLive.getState().records[recKey(conn, tableId, key)];
  return row ? { table, row } : null;
}

/** The system clipboard, written by the app itself: works from menus and timers, not only inside a key press. */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    await writeText(text);
    return true;
  } catch {
    return false;
  }
}

export async function copy(text: string, label = "Copied") {
  const ok = await writeClipboard(text);
  useStore.getState().notify(ok ? `${label}  ${text.length > 64 ? text.slice(0, 64) + "…" : text}` : "Could not copy. The clipboard is not available.");
}
