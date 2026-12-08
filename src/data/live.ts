// Live state: saved connections, open sessions with their catalogs, and the small caches the UI shares.
import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { api, requestId, type ConnConfig, type DbError, type Filter, type Health, type Session, type SessionLost } from "./api";
import { fromCatalog, KEY, keyValues, tableById, toRows, type Database, type Row, type Table } from "./model";
import { cancelRuns } from "./running";

export interface SessionState {
  /** open: usable. connecting: an attempt is running. lost: the server went away, the last catalog stays on screen until Reconnect. error: the first attempt failed. */
  status: "connecting" | "open" | "lost" | "error";
  session?: Session;
  /** Kept while connecting again or lost, so a tab never goes blank under its banner. */
  db?: Database;
  error?: DbError;
  /** Successful connects so far. Views key on it, so a reconnect never leaves rows from before the outage on screen. */
  epoch: number;
  /** The connection's settings when this session opened (connSig): a saved edit since then needs a reconnect to apply. */
  applied?: string;
  /** A password was saved ("new") or removed ("cleared") while this session ran: it still runs on the earlier sign-in. Never the password itself. */
  credentials?: "new" | "cleared";
  /** Returned (never stored) when the user chose to keep the connection's open transactions: nothing was done. */
  declined?: true;
  /** Open, but nothing the session asked was answered for 20 s while its server can still be reached: neither healthy
   *  nor lost. Cleared when the database answers again. `since`: when it was first found so (ms). */
  unresponsive?: { message: string; since: number };
}

/**
 * Asked before anything that ends a connection's open transactions; resolves whether to go ahead (the transactions are
 * rolled back by then). The query workspace answers (sql/guard.tsx): it owns the transactions. Default: nothing open.
 */
let guard: (conns: string[] | null, doing: string) => Promise<boolean> = async () => true;
export const onDiscardCheck = (f: typeof guard) => void (guard = f);
export const guardDiscard = (conns: string[] | null, doing: string) => guard(conns, doing);
const nameOf = (id: string) => useLive.getState().configs.find((c) => c.id === id)?.name ?? "this connection";

interface Live {
  configs: ConnConfig[];
  loaded: boolean;
  loadError: DbError | null;
  sessions: Record<string, SessionState>;
  records: Record<string, Row>; // recKey → row
  titles: Record<string, string | null>; // titleKey → title, null when the referenced row does not exist

  load: () => Promise<void>;
  save: (config: ConnConfig, password: string | null) => Promise<ConnConfig>;
  remove: (id: string) => Promise<boolean>;
  connect: (id: string, database?: string | null, password?: string | null) => Promise<SessionState>;
  /** `doing` words the question asked when transactions are open. Resolves false when the user kept them. */
  disconnect: (id: string, doing?: string) => Promise<boolean>;
  refresh: (id: string) => Promise<void>;
  remember: (conn: string, t: Table, rows: Row[]) => void;
}

export const recKey = (conn: string, tableId: string, key: string) => `${conn}\u0000${tableId}\u0000${key}`;
const titleKey = (conn: string, tableId: string, column: string, value: string) => `${conn}\u0000${tableId}\u0000${column}\u0000${value}`;
const MAX_RECORDS = 6000;

/** What a session is opened with. Name and environment apply at once; anything here needs a reconnect. */
export const connSig = (c: ConnConfig) => JSON.stringify([c.engine, c.host, c.port, c.database, c.user, c.ssl, c.sslRootCert]);

/** A saved edit the running session does not use yet. */
export const needsReconnect = (c: ConnConfig, s: SessionState | undefined) => !!s?.applied && (s.status === "open" || s.status === "lost") && (s.applied !== connSig(c) || !!s.credentials);

export const useLive = create<Live>((set, get) => ({
  configs: [],
  loaded: false,
  loadError: null,
  sessions: {},
  records: {},
  titles: {},

  async load() {
    try {
      set({ configs: await api.listConnections(), loaded: true, loadError: null });
    } catch (e) {
      set({ loaded: true, loadError: e as DbError });
    }
  },
  async save(config, password) {
    const saved = await api.saveConnection(config, password);
    // A changed password reaches a running session only through a reconnect; mark it so the UI says so.
    const st = get().sessions[saved.id];
    const credentials = password !== null && !!st && st.status !== "error";
    set((s) => ({
      configs: s.configs.some((c) => c.id === saved.id) ? s.configs.map((c) => (c.id === saved.id ? saved : c)) : [...s.configs, saved],
      ...(credentials ? { sessions: { ...s.sessions, [saved.id]: { ...s.sessions[saved.id], credentials: password === "" ? "cleared" : "new" } } } : {}),
    }));
    return saved;
  },
  async remove(id) {
    if (!(await get().disconnect(id, `Deleting ${nameOf(id)}`))) return false;
    const gone = () => set((s) => ({ configs: s.configs.filter((c) => c.id !== id) }));
    try {
      await api.deleteConnection(id);
    } catch (e) {
      // The settings are saved without the connection before its password leaves the Keychain: a "keychain" failure means it is gone.
      if ((e as DbError).kind === "keychain") gone();
      throw e;
    }
    gone();
    return true;
  },
  async connect(id, database = null, password = null) {
    const prev = get().sessions[id];
    // A new session for the connection ends every transaction it holds (in any of its databases): ask first.
    if (prev?.session) {
      const switching = database && database !== prev.session.database;
      if (!(await guard([id], switching ? `Switching ${nameOf(id)} to ${database}` : `Reconnecting ${nameOf(id)}`))) return { ...prev, declined: true };
    }
    // Reconnecting closes the old session: what runs on it stops first, so closing never waits for a statement nobody will read.
    if (prev?.session) cancelRuns(id);
    const epoch = prev?.epoch ?? 0;
    set((s) => ({ sessions: { ...s.sessions, [id]: { status: "connecting", session: prev?.session, db: prev?.db, epoch } } }));
    try {
      const session = await api.connect(id, database, password);
      const cfg = get().configs.find((c) => c.id === id)!;
      // The workspace opens now; the catalog follows (readCatalog). Reconnecting to the same database keeps the tables
      // already on screen until the new ones arrive, so nothing empties and fills again.
      const same = prev?.db && !prev.db.failed && prev.session?.database === session.database;
      const db: Database = same ? { ...prev.db!, loading: true } : { name: session.database, engine: cfg.engine, schemas: [], tables: [], loading: true };
      const st: SessionState = { status: "open", session, db, epoch: epoch + 1, applied: connSig(cfg) };
      set((s) => ({ sessions: { ...s.sessions, [id]: st }, ...dropCaches(s, id) }));
      reading.set(id, readCatalog(id, session));
      return st;
    } catch (e) {
      const error = e as DbError;
      // A failed attempt never takes down a session that was usable: an open one stays open, a lost one carries the new reason.
      const held: SessionState = prev?.db ? (prev.status === "open" ? prev : { ...prev, status: "lost", error }) : { status: "error", error, epoch };
      set((s) => ({ sessions: { ...s.sessions, [id]: held } }));
      return { status: "error", error, epoch };
    }
  },
  async disconnect(id, doing) {
    if (!get().sessions[id]) return true;
    if (!(await guard([id], doing ?? `Disconnecting ${nameOf(id)}`))) return false;
    cancelRuns(id);
    await api.disconnect(id).catch(() => undefined);
    reading.delete(id);
    set((s) => {
      const { [id]: _, ...rest } = s.sessions;
      return { sessions: rest, ...dropCaches(s, id) };
    });
    return true;
  },
  async refresh(id) {
    const st = get().sessions[id];
    if (st?.status !== "open" || !st.session) return;
    // Asked again after a failed read: the sidebar says it is reading.
    if (st.db?.failed) set((s) => ({ sessions: { ...s.sessions, [id]: { ...st, db: { ...st.db!, failed: undefined, loading: true } } } }));
    const p = readCatalog(id, st.session);
    reading.set(id, p);
    const done = await p;
    if (!done) throw get().sessions[id]?.db?.failed ?? { kind: "connection", message: "The connection closed while its schema was read.", code: null, position: null, detail: null, hint: null };
  },
  remember(conn, t, rows) {
    if (!rows.length) return;
    set((s) => {
      const records = { ...s.records };
      for (const r of rows) records[recKey(conn, t.id, String(r[KEY]))] = r;
      const keys = Object.keys(records);
      for (let i = 0; i < keys.length - MAX_RECORDS; i++) delete records[keys[i]];
      return { records };
    });
  },
}));

function dropCaches(s: Live, id: string) {
  const keep = <T,>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith(id + "\u0000")));
  return { records: keep(s.records), titles: keep(s.titles) };
}

/** Catalog reads in flight, by connection: the latest one for each. */
const reading = new Map<string, Promise<SessionState | null>>();

/**
 * Reads a session's catalog and puts it in place, unless the session is not the one on screen any more (disconnected,
 * reconnected, switched to another database meanwhile): then the answer is dropped. Resolves with the new state, or null
 * when it was dropped or failed (the failure is kept on the catalog: `db.failed`).
 */
async function readCatalog(id: string, session: Session): Promise<SessionState | null> {
  const mine = () => {
    const st = useLive.getState().sessions[id];
    return st?.session === session && st.db ? st : null;
  };
  try {
    const cat = await api.introspect(id);
    const st = mine();
    const cfg = useLive.getState().configs.find((c) => c.id === id);
    if (!st || !cfg) return null;
    const next: SessionState = { ...st, db: fromCatalog(session.database, cfg.engine, cat) };
    useLive.setState((s) => ({ sessions: { ...s.sessions, [id]: next } }));
    return next;
  } catch (e) {
    const st = mine();
    if (st) useLive.setState((s) => ({ sessions: { ...s.sessions, [id]: { ...st, db: { ...st.db!, loading: false, failed: e as DbError } } } }));
    return null;
  }
}

/** The catalog read in flight for a connection, else its state as it stands. Resolves null when the read was dropped or failed. */
export function catalogRead(id: string): Promise<SessionState | null> {
  return reading.get(id) ?? Promise.resolve(useLive.getState().sessions[id] ?? null);
}

/** The open session's database for a connection, if any. */
export const dbOf = (conn: string): Database | undefined => useLive.getState().sessions[conn]?.db;

/* One record by key --------------------------------------------------------- */
const inflight = new Map<string, Promise<void>>();
export function useRecord(conn: string, t: Table | undefined, key: string | null): { row?: Row; error?: DbError; loading: boolean } {
  const k = t && key != null ? recKey(conn, t.id, key) : "";
  const row = useLive((s) => (k ? s.records[k] : undefined));
  const [error, setError] = useState<DbError>();
  useEffect(() => {
    setError(undefined);
    if (!t || key == null || row || !t.pk.length || key.startsWith("#")) return;
    let p = inflight.get(k);
    if (!p) {
      const vals = keyValues(t, key);
      const filters: Filter[] = t.pk.map((c, i) => ({ column: c, op: "=", value: vals[i] }));
      p = api
        .fetchPage(conn, { schema: t.schema, table: t.name, orderBy: [], filters, offset: 0, limit: 1 }, requestId("rec"), 15000, "record")
        .then((res) => {
          const rows = toRows(res.columns, res.rows, t);
          if (!rows.length) throw { kind: "input", message: `No row in ${t.id} has this key any more.`, code: null, position: null, detail: null, hint: null } satisfies DbError;
          useLive.getState().remember(conn, t, rows);
        })
        .finally(() => inflight.delete(k));
      inflight.set(k, p);
    }
    p.catch((e) => setError(e as DbError));
  }, [k, row]);
  return { row, error, loading: !row && !error && !!k && !!t?.pk.length };
}

/* Display names for referenced rows: batched, one query per referenced table ------------- */
const queued = new Map<string, { conn: string; t: Table; column: string; values: Set<string> }>();
let flushTimer = 0;

function flush() {
  flushTimer = 0;
  const groups = [...queued.values()];
  queued.clear();
  for (const g of groups) {
    const values = [...g.values];
    for (let i = 0; i < values.length; i += 500) {
      const chunk = values.slice(i, i + 500);
      api
        .fetchPage(g.conn, { schema: g.t.schema, table: g.t.name, columns: [g.column, g.t.title!], orderBy: [], filters: [{ column: g.column, op: "in", values: chunk }], offset: 0, limit: chunk.length }, requestId("titles"), 10000, "titles")
        .then((res) => {
          const found: Record<string, string | null> = {};
          for (const v of chunk) found[titleKey(g.conn, g.t.id, g.column, v)] = null;
          for (const r of res.rows) found[titleKey(g.conn, g.t.id, g.column, String(r[0]))] = r[1] == null ? null : String(r[1]);
          useLive.setState((s) => ({ titles: { ...s.titles, ...found } }));
        })
        .catch(() => undefined); // names are an enhancement; the key stays visible
    }
  }
}

/** Ask for display names of referenced rows. Calls in the same tick share one query per table. */
export function requestTitles(conn: string, t: Table, column: string, values: unknown[]) {
  if (!t.title) return;
  const have = useLive.getState().titles;
  const gk = `${conn}\u0000${t.id}\u0000${column}`;
  for (const v of values) {
    if (v == null) continue;
    const s = String(v);
    if (titleKey(conn, t.id, column, s) in have) continue;
    let g = queued.get(gk);
    if (!g) queued.set(gk, (g = { conn, t, column, values: new Set() }));
    g.values.add(s);
  }
  if (queued.size && !flushTimer) flushTimer = window.setTimeout(flush, 0);
}

/* Table sizes, read one table at a time (PostgreSQL catalogs leave them out) --------------------------- */
const sizes = new Map<string, Promise<number | null>>(); // conn|epoch|table → size

/** A table's size on disk: the catalog's when it has one, else read once per session when the table is shown. `ready`:
 *  whether it may be asked now. The table's rows go first: asked at the same time, the size would take the session's one
 *  open connection, and the rows would open another, a whole sign-in on a slow link. */
export function useTableSize(conn: string, t: Table, ready = true): number | null | undefined {
  const epoch = useLive((s) => s.sessions[conn]?.epoch ?? 0);
  const lost = useLive((s) => s.sessions[conn]?.status === "lost");
  const known = t.sizeBytes != null || t.kind.includes("view") || t.kind === "foreign table";
  const [got, setGot] = useState<{ key: string; n: number | null } | null>(null);
  const key = `${conn}\u0000${epoch}\u0000${t.id}`;
  useEffect(() => {
    // Not asked of a lost connection: only Reconnect tries the server again.
    if (known || lost || !ready) return;
    let p = sizes.get(key);
    if (!p) sizes.set(key, (p = api.tableSize(conn, t.schema, t.name).catch(() => null)));
    let live = true;
    void p.then((n) => live && setGot({ key, n }));
    return () => void (live = false);
  }, [key, known, lost, ready]);
  return known ? t.sizeBytes : got?.key === key ? got.n : undefined;
}

/** The display name of a referenced row, if the referenced table has a name column and it has loaded. */
export function useRefTitle(conn: string, db: Database, fk: { table: string; column: string } | undefined, value: unknown): string | null | undefined {
  const t = fk ? tableById(db, fk.table) : undefined;
  const k = t && value != null ? titleKey(conn, t.id, fk!.column, String(value)) : "";
  const title = useLive((s) => (k ? s.titles[k] : undefined));
  useEffect(() => {
    if (t && k && title === undefined) requestTitles(conn, t, fk!.column, [value]);
  }, [k]);
  return title;
}

/* Liveness: a session the server dropped says so, it never looks open ------------- */
const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function markLost(id: string, message: string) {
  useLive.setState((s) => {
    const st = s.sessions[id];
    if (st?.status !== "open") return s;
    const error: DbError = { kind: "connection", message, code: null, position: null, detail: null, hint: null };
    return { sessions: { ...s.sessions, [id]: { ...st, status: "lost", error, unresponsive: undefined } } };
  });
}

/** An open session's database answered again, or stopped answering on a server that is still there. Set only on a change. */
function markResponsive(id: string, epoch: number, h: Health) {
  useLive.setState((s) => {
    const st = s.sessions[id];
    if (st?.status !== "open" || st.epoch !== epoch) return s;
    const silent = h.state === "unresponsive";
    // "busy" says nothing either way: every connection is running a statement, so the last finding stands.
    if (h.state === "busy" || silent === !!st.unresponsive) return s;
    const unresponsive = silent ? { message: h.message ?? "No answer from the database.", since: Date.now() } : undefined;
    return { sessions: { ...s.sessions, [id]: { ...st, unresponsive } } };
  });
}

/** A database that stopped answering is asked again this often, so the banner leaves soon after it answers. */
const RECHECK_MS = 10_000;
let recheck = 0;
const pinging = new Set<string>();
function pingAll() {
  for (const [id, st] of Object.entries(useLive.getState().sessions)) {
    if (st.status !== "open" || pinging.has(id)) continue;
    pinging.add(id);
    api
      .pingSession(id)
      .then((h) => markResponsive(id, st.epoch, h))
      .catch((e: DbError) => {
        // A ping that fails after a reconnect belongs to the old session.
        if (e.kind === "connection" && useLive.getState().sessions[id]?.epoch === st.epoch) markLost(id, e.message);
      })
      .finally(() => {
        pinging.delete(id);
        window.clearTimeout(recheck);
        if (Object.values(useLive.getState().sessions).some((x) => x.status === "open" && x.unresponsive)) recheck = window.setTimeout(pingAll, RECHECK_MS);
      });
  }
}

/** Watch open sessions: the backend's `session-lost` event, a ping every 30 s (every 10 s while a database is not
 *  answering), and one when the window regains focus. Returns the cleanup. */
export function watchSessions(): () => void {
  if (!inTauri) return () => undefined;
  const off = listen<SessionLost>("session-lost", (e) => markLost(e.payload.id, e.payload.message));
  const timer = window.setInterval(pingAll, 30_000);
  window.addEventListener("focus", pingAll);
  return () => {
    void off.then((f) => f());
    window.clearInterval(timer);
    window.clearTimeout(recheck);
    window.removeEventListener("focus", pingAll);
  };
}
