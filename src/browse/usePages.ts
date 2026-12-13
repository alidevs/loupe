import { useCallback, useEffect, useRef, useState } from "react";
import { api, requestId, type DbError, type Filter as ApiFilter } from "../data/api";
import { requestTitles, useLive } from "../data/live";
import { tableById, toRows, type Database, type Row, type Table } from "../data/model";
import type { Filter } from "../store";

export const PAGE = 200;
export const MAX_LOADED = 10_000; // beyond this, filters beat scrolling; the UI says so
const TIMEOUT = 30_000;

export const toApiFilters = (fs: Filter[]): ApiFilter[] => fs.map((f) => ({ column: f.col, path: f.path, op: f.op, value: f.value }));

// The rows each table currently has loaded, for features that work on "loaded rows" (compare picker, across-rows).
const loaded = new Map<string, Row[]>();
export const loadedRows = (conn: string, tableId: string) => loaded.get(`${conn}|${tableId}`) ?? [];

interface PageState {
  rows: Row[];
  loading: boolean;
  /** The rows on screen are being asked for again (a reload, another sort or filter of the same table): they stay, marked, until the answer replaces them. */
  refreshing: boolean;
  error: DbError | null;
  hasMore: boolean;
  ms: number | null;
}

/* Coming back to a tab: its grid as it was left (rows, scroll), without asking the server again. Only a tab
 * switch reuses these; opening a table any other way loads it fresh, as before. */
const parked = new Map<string, PageState>(); // usePages key → the state it was left in
const scrolls = new Map<string, { top: number; left: number }>(); // conn|page|gridKey → where the grid was scrolled
const returning = new Set<string>(); // connections whose tab is being switched back to
/** Called when a tab becomes active again: its next Browse mount restores what was there. */
export const returnTo = (conn: string) => returning.add(conn);
export const isReturning = (conn: string) => returning.has(conn);
/** `scope`: the connection and page the grid is in (conn|page). */
export const rememberScroll = (scope: string, gridKey: string, top: number, left: number) => scrolls.set(`${scope}|${gridKey}`, { top, left });
export const savedScroll = (scope: string, gridKey: string) => scrolls.get(`${scope}|${gridKey}`);

/** Server-side pages of one table: first page on change, more on demand, stale requests cancelled. `where` is the filter bar's SQL condition. */
export function usePages(conn: string, db: Database, t: Table, filters: Filter[], sort: { col: string; dir: 1 | -1 } | undefined, where = "") {
  // The table's columns are part of it: rows read before a column was added, dropped or retyped (Refresh Tables) would show
  // it wrong, so they are read again, staying on screen until the answer replaces them.
  const key = JSON.stringify([conn, t.id, t.columns.map((c) => `${c.name} ${c.type}`), filters, sort, where]);
  // What a return to this tab brought back, decided once, at the first render: the mount acts on the very state the page
  // shows. (Read again in the effect, it could be another page's, parked in the same commit: closing a page and opening
  // its table again at once.)
  const restored = useRef<PageState | null>(null);
  const [st, setSt] = useState<PageState>(() => (restored.current = (returning.has(conn) && parked.get(key)) || null) ?? { rows: [], loading: true, refreshing: false, error: null, hasMore: false, ms: null });
  const live = useRef<{ rid: string | null; busy: boolean }>({ rid: null, busy: false });
  const latest = useRef(st);
  latest.current = st;

  /** `prev`: the rows the answer is appended to. `again`: the rows on screen stay until the answer replaces them (offset 0). */
  const fetch = useCallback(
    (offset: number, prev: Row[], again = false, limit = PAGE) => {
      // A lost connection is never tried again from here: the page says so and Reconnect is the user's to press.
      const gone = useLive.getState().sessions[conn];
      if (gone?.status === "lost") return setSt((s) => ({ ...s, loading: false, refreshing: false, error: gone.error ?? { kind: "connection", message: "The connection was lost.", code: null, position: null, detail: null, hint: null } }));
      const rid = requestId("page");
      live.current = { rid, busy: true };
      setSt((s) => ({ ...s, loading: true, refreshing: again && s.rows.length > 0, error: null }));
      api
        .fetchPage(conn, { schema: t.schema, table: t.name, orderBy: sort ? [{ column: sort.col, desc: sort.dir === -1 }] : [], filters: toApiFilters(filters), where: where || null, offset, limit }, rid, TIMEOUT, where ? "filter" : "browse")
        .then((res) => {
          if (live.current.rid !== rid) return;
          const rows = [...prev, ...toRows(res.columns, res.rows, t, offset)];
          loaded.set(`${conn}|${t.id}`, rows);
          useLive.getState().remember(conn, t, rows.slice(offset));
          for (const c of t.columns) {
            const ref = c.fk && tableById(db, c.fk.table);
            if (ref) requestTitles(conn, ref, c.fk!.column, rows.slice(offset).map((r) => r[c.name]));
          }
          live.current.busy = false;
          setSt({ rows, loading: false, refreshing: false, error: null, hasMore: res.hasMore && rows.length < MAX_LOADED, ms: res.ms });
        })
        .catch((e: DbError) => {
          if (live.current.rid !== rid) return;
          live.current.busy = false;
          // Rows kept for a reload were the old answer: a failed reload never leaves them looking current.
          setSt((s) => ({ ...s, rows: again ? [] : s.rows, hasMore: again ? false : s.hasMore, loading: false, refreshing: false, error: e }));
          if (again) loaded.delete(`${conn}|${t.id}`);
        });
    },
    [key],
  );

  // Only the mount's first key loads from nothing: a later one is the same table asked again (another sort or filter),
  // whose rows stay until the answer replaces them.
  const mounting = useRef(true);
  useEffect(() => {
    const back = mounting.current && restored.current;
    returning.delete(conn);
    if (back && !back.loading) {
      loaded.set(`${conn}|${t.id}`, back.rows);
    } else if (!mounting.current && latest.current.rows.length) {
      fetch(0, [], true);
    } else {
      setSt({ rows: [], loading: true, refreshing: false, error: null, hasMore: false, ms: null });
      fetch(0, []);
    }
    mounting.current = false;
    return () => {
      const { rid, busy } = live.current;
      live.current = { rid: null, busy: false };
      if (rid && busy) api.cancel(rid).catch(() => undefined);
      // Kept for a return to this tab; a load cut short, or not started, is not worth keeping.
      if (!busy && !latest.current.error && !latest.current.loading) parked.set(key, latest.current);
      else parked.delete(key);
      while (parked.size > 48) parked.delete(parked.keys().next().value!);
    };
  }, [key]);

  const more = useCallback(() => {
    if (live.current.busy || !st.hasMore || st.error) return;
    fetch(st.rows.length, st.rows);
  }, [st, fetch]);
  const retry = useCallback(() => fetch(st.rows.length, st.rows), [st, fetch]);
  /** The loaded rows asked for again; they stay on screen, marked, until the answer replaces them. A load in flight is cancelled first. */
  const reload = useCallback(() => {
    const { rid, busy } = live.current;
    if (rid && busy) api.cancel(rid).catch(() => undefined);
    fetch(0, [], true, Math.min(Math.max(PAGE, latest.current.rows.length), MAX_LOADED));
  }, [fetch]);

  return { ...st, more, retry, reload, capped: st.rows.length >= MAX_LOADED };
}

/** An exact count, only when asked: counting a large table is real work for the server. */
export function useExactCount(conn: string, t: Table, filters: Filter[], where = "") {
  const key = JSON.stringify([conn, t.id, filters, where]);
  const [st, setSt] = useState<{ value: number | null; busy: boolean; error: DbError | null; rid: string | null }>({ value: null, busy: false, error: null, rid: null });
  useEffect(() => {
    setSt({ value: null, busy: false, error: null, rid: null });
  }, [key]);
  const run = () => {
    const rid = requestId("count");
    setSt({ value: null, busy: true, error: null, rid });
    api
      .countRows(conn, t.schema, t.name, toApiFilters(filters), where || null, null, rid, 60_000)
      .then((value) => setSt((s) => (s.rid === rid ? { value, busy: false, error: null, rid: null } : s)))
      .catch((error: DbError) => setSt((s) => (s.rid === rid ? { value: null, busy: false, error, rid: null } : s)));
  };
  const cancel = () => st.rid && api.cancel(st.rid).catch(() => undefined);
  return { ...st, run, cancel };
}
