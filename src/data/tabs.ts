// Connection-aware tab actions: what the tab strip, the picker, Welcome and the sheets call. Tab mechanics live in store.ts.
import { freshWork, useStore, type Loc, type Work } from "../store";
import { catalogRead, guardDiscard, useLive, type SessionState } from "./live";
import { tableById } from "./model";

/** Window event: open the connection switcher (⌘K, the `+` in the titlebar). The tab strip listens. */
export const NEW_TAB_EVENT = "loupe:new-tab";

interface ConnectOpts {
  /** Attach to another database of the connection. Default: the one the tab was last in, else the configured one. */
  database?: string | null;
  /** Used for this connect only; null reads the Keychain. */
  password?: string | null;
}

/** The database a tab's own session is for: the one its table pages are in. Query and dashboard pages may keep another
 *  database (see settle), so they decide only when the tab has nothing else. */
const mainOf = (w: Pick<Work, "pages" | "page" | "history" | "cursor">): string | undefined => {
  const locs = w.pages.map((p) => (p.id === w.page ? w.history[w.cursor] : p.work?.history[p.work.cursor])).filter((l): l is Loc => !!l);
  return (locs.find((l) => l.ws !== "sql" && l.ws !== "dashboard" && l.db) ?? w.history[w.cursor])?.db;
};
const mainDb = (id: string): string | undefined => {
  const s = useStore.getState();
  const t = s.tabs.find((x) => x.id === id);
  const w = t && (t.id === s.active ? s : t.work);
  return w ? mainOf(w) : undefined;
};

/** A session just opened for tab `id`: keep the tab's pages where they still make sense, otherwise start at the database's
 *  first table. Runs again once the catalog is read: only then can a page's table be found gone, or a first table be named. */
function settle(id: string, st: SessionState) {
  const db = st.db!;
  const database = st.session!.database;
  const known = !db.loading && !db.failed;
  const first = db.tables[0]?.id ?? "";
  // A page whose table is gone (or never set) lands on the first table, at its current stop.
  const fix = <W extends Pick<Work, "history" | "cursor">>(w: W): Partial<W> => {
    const cur = w.history[w.cursor];
    if (!known || cur.ws === "sql" || cur.ws === "dashboard" || cur.ws === "history" || cur.ws === "drift" || (cur.table && tableById(db, cur.table))) return {};
    return { history: [...w.history.slice(0, w.cursor), { ...cur, table: first, pk: null }, ...w.history.slice(w.cursor + 1)] } as Partial<W>;
  };
  useStore.getState().editTab(id, (w) => {
    const cur = w.history[w.cursor];
    // Every page closed: the tab stays empty (the user closed them); it only learns which database it is in.
    if (!w.pages.length) return { history: [{ ...cur, db: database, table: "", pk: null }], cursor: 0 };
    const was = mainOf(w);
    if (was !== database) {
      // Another database. Query and dashboard pages keep theirs: a query runs there through a session of its own, and a
      // dashboard says which database it reads. Pages about tables (browse, map, timeline) start over in the new
      // database: their filters, sorts and widths are keyed by table names of the old one.
      const fresh = freshWork(id, { ws: cur.ws === "history" || cur.ws === "drift" || cur.ws === "sql" || cur.ws === "dashboard" ? "browse" : cur.ws, db: database, table: first });
      const kept = w.pages.flatMap((p) => {
        const pw = p.work ?? { history: w.history, cursor: w.cursor, marks: w.marks, filters: w.filters, where: w.where, sort: w.sort, selection: w.selection, transposed: w.transposed };
        const l = pw.history[pw.cursor];
        if (l.ws !== "sql" && l.ws !== "dashboard") return [];
        // A page that never learned its database belonged to the old one.
        const pinned = l.db ? pw : { ...pw, history: pw.history.map((h, i) => (i === pw.cursor ? { ...h, db: was ?? "" } : h)) };
        return [{ id: p.id, work: pinned }];
      });
      if (!kept.length || !was) return { ...fresh, inspector: w.inspector };
      return { ...fresh, inspector: w.inspector, pages: [...kept, ...fresh.pages] };
    }
    return { ...fix(w), pages: w.pages.map((p) => (p.work ? { ...p, work: { ...p.work, ...fix(p.work) } } : p)) };
  });
}

/** Connect (or reconnect) the tab's connection, keeping the tab's state. Also the way to switch database: pass `database`.
 *  Resolves once the session is open; the catalog is read after that, and the tab's pages are settled again when it arrives. */
export async function connectTab(id: string, opts: ConnectOpts = {}): Promise<SessionState> {
  const database = opts.database !== undefined ? opts.database : mainDb(id) || null;
  const st = await useLive.getState().connect(id, database, opts.password ?? null);
  if (st.status === "open") {
    settle(id, st);
    void catalogRead(id).then((ready) => ready && settle(id, ready));
  }
  return st;
}

/**
 * Open (or switch to) the tab for a saved connection. A connection without a session is connected; one that is open, lost or
 * connecting is only brought to the front (a lost tab says so and offers Reconnect). Never disconnects anything.
 * Resolves with the session state, or null when the connection does not exist.
 */
export async function openConnectionTab(id: string, opts: ConnectOpts = {}): Promise<SessionState | null> {
  if (!useLive.getState().configs.some((c) => c.id === id)) return null;
  useStore.getState().openTab(id);
  const st = useLive.getState().sessions[id];
  if (st?.status === "open") {
    settle(id, st);
    return st;
  }
  if (st && st.status !== "error") return st;
  return connectTab(id, opts);
}

/** Remove tabs and disconnect their sessions, once their open transactions are rolled back (or kept: then nothing closes). */
export async function closeTabs(ids: string[]) {
  const names = ids.map((id) => useLive.getState().configs.find((c) => c.id === id)?.name ?? id);
  if (!(await guardDiscard(ids, ids.length === 1 ? `Closing the ${names[0]} tab` : `Closing ${ids.length} tabs`))) return;
  useStore.getState().removeTabs(ids);
  for (const id of ids) void useLive.getState().disconnect(id);
}
export const closeTab = (id: string) => closeTabs([id]);
export const closeOtherTabs = (id: string) => closeTabs(useStore.getState().tabs.map((t) => t.id).filter((x) => x !== id));

/** ⌘⇧] / ⌘⇧[ / ⌃Tab. */
export function cycleTab(step: 1 | -1) {
  const { tabs, active, activate } = useStore.getState();
  if (tabs.length < 2) return;
  const i = tabs.findIndex((t) => t.id === active);
  activate(tabs[(i + step + tabs.length) % tabs.length].id);
}

/** Drop tabs whose connection no longer exists (deleted here, or restored from a previous launch). */
export function pruneTabs(known: string[]) {
  const gone = useStore.getState().tabs.map((t) => t.id).filter((id) => !known.includes(id));
  if (gone.length) closeTabs(gone);
}
