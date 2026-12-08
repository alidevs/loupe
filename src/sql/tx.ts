// Write transactions: the one each query page holds while it has changes waiting for Commit or Roll Back. The
// transaction itself lives in the backend (src-tauri/src/tx.rs); this mirrors it for the UI and learns every ending
// from the "tx-ended" event. A page needs no mode to write: a run with a change begins one (SqlView's askWrite).
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { api, isDbError, type TxEnded, type TxResult } from "../data/api";
import { plural } from "../lib/format";
import { useStore } from "../store";

/** How long a transaction may sit with nothing running before the backend rolls it back. */
export const TX_IDLE = { ms: 5 * 60_000 };

export interface Pending {
  txId: string;
  connId: string;
  /** performance.now() when it began. */
  t0: number;
  isolation: string;
  idleMs: number;
  statements: number;
  /** Rows changed in permanent tables, as the server counted them. A write whose target could not be told counts here. */
  affected: number;
  /** Rows changed in this transaction's temporary tables (PostgreSQL), which Commit and Roll Back discard. */
  temporary: number;
  /** It created or wrote a temporary table: reviews tell persistent rows from temporary ones. */
  temp: boolean;
  /** Writes whose target could not be told apart from a temporary table (a WITH): their rows count as persistent. */
  unattributed: string[];
  /** Statements that may change rows their count leaves out, each with why (a trigger, rule, cascade, view or function). */
  beyond: { sql: string; why: string }[];
  /** PostgreSQL schema changes it made (CREATE, ALTER, DROP …), which Commit keeps and Roll Back undoes. */
  schema: number;
  /** What its statements did to the database's own checks (foreign_key_checks = 0 …): their rows are kept unchecked by Commit. */
  risks: string[];
  /** A statement of it is running now. */
  busy: boolean;
}

interface TxState {
  /** Open transactions, per query page (`conn/db/query`). */
  open: Record<string, Pending>;
  /** How each transaction ended, by its id. */
  ended: Record<string, TxEnded>;
  /** A Commit or Roll Back is on its way, per query page: neither is offered twice. */
  deciding: Record<string, boolean>;
}

export const useTx = create<TxState>(() => ({ open: {}, ended: {}, deciding: {} }));

export const txKey = (connDb: string, tab: string) => `${connDb}/${tab}`;

/** The transaction a query page holds, if any. A page opened before its database was known has db "" there. */
export function heldBy(open: Record<string, Pending>, conn: string, db: string, query: string | null): Pending | undefined {
  if (!query) return undefined;
  return Object.entries(open).find(([k]) => {
    const [c, d, q] = k.split("/");
    return c === conn && q === query && (!db || d === db);
  })?.[1];
}

/** How a transaction whose rollback the server never confirmed is worded (tx.rs finish says the same): never "rolled back". */
export const NOT_CONFIRMED = "The transaction was not committed, but the server did not confirm its rollback: it discards the transaction when it notices the connection closed.";
/** tx.rs words a rollback it could not confirm with this phrase; "rolled back" is claimed only without it. */
export const unconfirmed = (e: TxEnded | undefined) => !!e?.message.includes("did not confirm its rollback");

/** Where a transaction stands, for labelling results it produced. */
export function txOutcome(s: TxState, txId: string): "uncommitted" | "not committed" | TxEnded["outcome"] {
  const e = s.ended[txId];
  return e ? (unconfirmed(e) ? "not committed" : e.outcome) : "uncommitted";
}

export function patchOpen(k: string, f: (p: Pending) => Partial<Pending>) {
  useTx.setState((s) => (s.open[k] ? { open: { ...s.open, [k]: { ...s.open[k], ...f(s.open[k]) } } } : s));
}

/** A statement's result added to its transaction's tally. A write whose target is unknown counts as persistent, so a
 *  persistent change is never reported as temporary. */
export function countInto(p: Pending, sql: string, t: Pick<TxResult, "affected" | "write" | "temp" | "schema" | "target" | "beyond"> | undefined): Partial<Pending> {
  const line = sql.replace(/\s+/g, " ").trim();
  const short = line.length > 120 ? `${line.slice(0, 119)}…` : line;
  const temporary = !!t?.write && t.target === "temporary";
  const n = t?.write ? t.affected : 0;
  return {
    statements: p.statements + 1,
    affected: p.affected + (temporary ? 0 : n),
    temporary: p.temporary + (temporary ? n : 0),
    temp: p.temp || !!t?.temp || temporary,
    unattributed: t?.write && t.target === "unknown" ? [...p.unattributed, short] : p.unattributed,
    beyond: t?.beyond ? [...p.beyond, { sql: short, why: t.beyond }] : p.beyond,
    schema: p.schema + (t?.schema ? 1 : 0),
  };
}

/**
 * A transaction is over: it leaves `open` at once, so the next run begins a new one. The backend's "tx-ended" event is
 * authoritative; a command's own answer can arrive before it (their order is not guaranteed), and then records an
 * ending the event later confirms or corrects. Never `committed` unless COMMIT itself said so.
 */
export function settle(e: TxEnded, authoritative: boolean) {
  useTx.setState((s) => ({
    open: Object.fromEntries(Object.entries(s.open).filter(([, p]) => p.txId !== e.txId)),
    ended: authoritative || !s.ended[e.txId] ? { ...s.ended, [e.txId]: e } : s.ended,
  }));
}

/** The transaction's changes in a phrase: "2 rows affected", or with temporary tables "2 persistent rows affected, 172
 *  temporary rows affected", and its schema changes, if any. "or more" follows a persistent count that statements may
 *  exceed (Pending.beyond). */
export function rowsLine(p: Pending): string {
  const more = p.beyond.length > 0 ? " or more" : "";
  const rows = p.temp ? `${plural(p.affected, "persistent row")} affected${more}, ${plural(p.temporary, "temporary row")} affected` : `${plural(p.affected, "row")} affected${more}`;
  return p.schema ? `${plural(p.schema, "schema change")}, ${rows}` : rows;
}
const deciding = (k: string, on: boolean) => useTx.setState((s) => ({ deciding: { ...s.deciding, [k]: on } }));

/** Commit the transaction of a query page. The caller has asked whatever the connection needs asked (Production). */
export async function commitTx(k: string) {
  const p = useTx.getState().open[k];
  if (!p || useTx.getState().deciding[k]) return;
  deciding(k, true);
  try {
    const e = await api.txCommit(p.connId, p.txId);
    settle(e, true);
    useStore.getState().notify(e.outcome === "committed" ? `Committed: ${plural(p.statements, "statement")}, ${rowsLine(p)}.` : e.message);
  } catch (e) {
    // Refused before COMMIT was sent (a statement still running): the transaction stays open.
    useStore.getState().notify(`Not committed: ${isDbError(e) ? e.message : String(e)}`);
  } finally {
    deciding(k, false);
  }
}

/** Roll back the transaction of a query page. */
export async function rollbackTx(k: string) {
  const p = useTx.getState().open[k];
  if (!p || useTx.getState().deciding[k]) return;
  deciding(k, true);
  try {
    // The answer says how it ended: a rollback the server did not confirm is "not committed", never "rolled back".
    const e = await api.txRollback(p.txId);
    if (e) settle(e, true);
    else settle({ txId: p.txId, connId: p.connId, outcome: "rolled back", reason: "user", message: "Rolled back." }, false);
    useStore.getState().notify(unconfirmed(useTx.getState().ended[p.txId]) ? "Not committed: the server did not confirm the rollback. It discards the transaction when it notices the connection closed." : "Rolled back. Nothing from the transaction was kept.");
  } catch (e) {
    useStore.getState().notify(`Could not roll back: ${isDbError(e) ? e.message : String(e)}`);
  } finally {
    deciding(k, false);
  }
}

// What the person did themselves (Commit, Roll Back, a failed statement) is shown where they did it; every other
// ending (idle limit, lost connection, a closed tab or connection) is announced, so a transaction never vanishes silently.
const QUIET = new Set<TxEnded["reason"]>(["commit", "user", "error", "cancelled"]);

if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
  void listen<TxEnded>("tx-ended", ({ payload: e }) => {
    settle(e, true);
    if (!QUIET.has(e.reason)) useStore.getState().notify(e.message);
  });
}
