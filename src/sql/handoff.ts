// SQL a coding agent hands to the editor (open_in_loupe, src-tauri/src/mcp/tools.rs). It never takes the user away from
// what they are doing: it waits, listed above the workspace (HandoffBar), until they open it, then becomes a new query
// page of the connection's tab, marked as the agent's. Nothing else happens: no statement runs, nothing connects, no
// permission changes. A tab that is not connected opens the page once the user connects it.
// Running it goes through the query page as anything typed there would: one Run, the same checks and confirmations.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { useLive } from "../data/live";
import { pageLoc, useStore, type Loc } from "../store";
import { savedQuery } from "../views/SqlView";
import { script } from "./scope";

export interface Handoff {
  conn: string;
  /** The database the agent named; "" for the connection tab's own. */
  db: string;
  sql: string;
  title: string;
  client: string;
  at: number;
  /** The query page it opened as; null while it waits for the user to open it. */
  page: string | null;
  /** The user asked to open it: it opens once its tab is in front and connected. Never set by a request. */
  wanted?: boolean;
}

const KEY = "loupe.handoffs.v1";

/** When the last handoff arrived. Each one's `at` is distinct: it is also its identity (HandoffBar's key), and agents can send several in the same millisecond. */
let lastAt = 0;

function load(): Handoff[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((h): h is Handoff => !!h && typeof h.conn === "string" && typeof h.sql === "string" && typeof h.client === "string").map((h) => ({ ...h, wanted: false })) : [];
  } catch {
    return [];
  }
}

/** Kept across restarts, so a script waiting for its tab to connect is not lost. */
export const useHandoffs = create<{ list: Handoff[] }>(() => ({ list: load() }));
useHandoffs.subscribe((s) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(s.list));
  } catch {
    /* a full or blocked store only costs the restart restore */
  }
});

/** Where the page a handoff opened as is now; undefined once that page (or its tab) is closed. */
function pageOf(h: Handoff): Loc | undefined {
  const s = useStore.getState();
  const t = s.tabs.find((x) => x.id === h.conn);
  const w = t && (t.id === s.active ? s : t.work);
  const p = w && h.page ? w.pages.find((x) => x.id === h.page) : undefined;
  return w && p ? pageLoc(w, p) : undefined;
}

/** Still exactly what the agent sent: waiting, or open in a page whose text nobody changed. */
function untouched(h: Handoff): boolean {
  if (!h.page) return true;
  const l = pageOf(h);
  const home = l?.db || useLive.getState().sessions[h.conn]?.session?.database || "";
  return !!l && savedQuery(h.conn, home, l.query)?.text === h.sql;
}

/** Drop handoffs whose connection, or the page they opened as, is gone. */
function prune() {
  const conns = new Set(useLive.getState().configs.map((c) => c.id));
  const list = useHandoffs.getState().list.filter((h) => conns.has(h.conn) && (!h.page || pageOf(h)));
  if (list.length !== useHandoffs.getState().list.length) useHandoffs.setState({ list });
}

const usable = (conn: string) => {
  const st = useLive.getState().sessions[conn];
  return st?.status === "open" && !!st.db;
};

/** Open the handoff the user asked for in the tab in front, once it is connected and no other SQL is being handed over.
 *  One at a time: the query page takes `sqlText` when it renders, so the next waits until it has. In a task of its own:
 *  a page takes its SQL while React renders, and opening the next page from there, page after page, would nest every
 *  page's render inside the one before (React gives up after 50). */
let pumping = 0;
function pump() {
  pumping ||= window.setTimeout(next, 0);
}
function next() {
  pumping = 0;
  const s = useStore.getState();
  if (s.sqlText || !s.active || !usable(s.active)) return;
  const h = useHandoffs.getState().list.find((x) => x.conn === s.active && !x.page && x.wanted);
  if (!h) return;
  useStore.setState({ sqlText: h.sql, sqlName: h.title, sqlDb: h.db, sqlFrom: { client: h.client, at: h.at } });
  // The page names the tab's database: one without it would make a tab that has just connected start over (data/tabs.ts settle).
  useStore.getState().openPage({ ws: "sql", db: useLive.getState().sessions[s.active]?.session?.database ?? "" }, { reuse: false });
  const page = useStore.getState().page;
  useHandoffs.setState((x) => ({ list: x.list.map((y) => (y === h ? { ...y, page, wanted: false } : y)) }));
}

/** The user chose to open a waiting handoff: its connection's tab comes to the front (added when it is not open; never
 *  connected by this), and the page opens there now or once the user connects. */
export function openHandoff(h: Handoff) {
  useHandoffs.setState((x) => ({ list: x.list.map((y) => (y === h ? { ...y, wanted: true } : y)) }));
  const s = useStore.getState();
  s.set({ manager: false, palette: false });
  s.openTab(h.conn);
  pump();
}

interface Request {
  connection: string;
  database: string | null;
  sql: string;
  title: string | null;
  client: string;
  /** When the agent stops waiting for the answer (ms since the epoch): a request taken up later is dropped, not opened. */
  expires: number;
}

function open(r: Request) {
  if (Date.now() > r.expires) throw new Error("The agent stopped waiting before Loupe handled this request, so it was dropped.");
  const cfg = useLive.getState().configs.find((c) => c.id === r.connection);
  if (!cfg) throw new Error("That connection is no longer saved in Loupe.");
  prune();
  const db = r.database ?? "";
  const statements = script(r.sql, cfg.engine).length;
  const answer = (h: Handoff, page: "new" | "existing") => ({ page, waiting: !h.page, connected: usable(cfg.id), statements, title: h.title });
  const mine = useHandoffs.getState().list.filter((h) => h.conn === cfg.id && untouched(h));
  // The same SQL again, still untouched: not added twice, and what the user is looking at stays in front.
  const same = mine.find((h) => h.db === db && h.sql === r.sql);
  if (same) return answer(same, "existing");
  const h: Handoff = { conn: cfg.id, db, sql: r.sql, title: r.title || `From ${r.client}`, client: r.client, at: (lastAt = Math.max(Date.now(), lastAt + 1)), page: null };
  useHandoffs.setState((x) => ({ list: [...x.list, h] }));
  // Said, never shown: the tab, page and editor in front stay as they are; HandoffBar lists it until the user opens it.
  useStore.getState().notify(`${r.client} sent “${h.title}” for ${cfg.name}. It waits above the workspace until you open it.`);
  return answer(h, "new");
}

/** Started once by App: answers open_in_loupe, and opens the handoffs the user asked for as their tabs connect. */
export function startHandoffs(): () => void {
  const offStore = useStore.subscribe(pump);
  const offLive = useLive.subscribe(pump);
  const off = listen<{ id: string; op: string; payload: Request }>("sql-handoff", (e) => {
    const { id, payload } = e.payload;
    let reply: { ok: boolean; value: unknown };
    try {
      reply = { ok: true, value: open(payload) };
    } catch (err) {
      reply = { ok: false, value: err instanceof Error ? err.message : String(err) };
    }
    void invoke("dash_agent_reply", { id, ...reply });
  });
  return () => {
    offStore();
    offLive();
    void off.then((f) => f());
  };
}

/** A waiting handoff the user does not want: dropped, nothing ran. */
export function discardHandoff(h: Handoff) {
  useHandoffs.setState((x) => ({ list: x.list.filter((y) => y !== h) }));
}
