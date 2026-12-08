// Entity Timeline, the part that runs: one timeline per record (kept while its page is open, across page switches),
// its steps taken one at a time, shallowest first, each a single bounded statement per 500 keys. Nothing runs on its
// own: a timeline starts, explores, loads more or refreshes only when asked to, and Cancel stops the step in flight.
import { create } from "zustand";
import type { DbError, TimelineFetch, TimelineFetched } from "../data/api";
import type { Database, Table } from "../data/model";
import { KEYS_PER_QUERY, MAX_QUERIES, MAX_RECORDS, MORE_ROWS, QUERIES_PER_STEP, isDenied, merge, missingParents, nodeId, propose, readColumns, rootStep, stepKeys, type Step, type TNode } from "./discover";

export type Fetcher = (f: TimelineFetch, requestId: string, timeoutMs: number) => Promise<TimelineFetched>;
export type Canceller = (requestId: string) => Promise<unknown>;

export interface Timeline {
  key: string;
  conn: string;
  db: string;
  table: string; // table id
  pk: string; // the record's key (model.keyOf)
  pkValues: string[];
  nodes: Map<string, TNode>;
  steps: Step[];
  status: "idle" | "running" | "done" | "cancelled" | "error";
  /** The record itself could not be read. */
  error: DbError | null;
  current: string | null; // step running
  ms: number;
  /** Queries and records this timeline may still use; Continue after a used-up budget grants as much again. */
  allowance: { queries: number; records: number };
  version: number;
}

/** Statements run and rows held, over every step (steps are mutated in place; the timeline object is replaced on change). */
export function totals(tl: Timeline) {
  return tl.steps.reduce((t, s) => ({ queries: t.queries + s.queries, rows: t.rows + s.found }), { queries: 0, rows: 0 });
}

export const timelineKey = (conn: string, db: string, table: string, pk: string) => `${conn}\u0000${db}\u0000${table}\u0000${pk}`;

export const useTimelines = create<{ all: Record<string, Timeline> }>(() => ({ all: {} }));

const get = (key: string) => useTimelines.getState().all[key];
const bump = (key: string, patch: Partial<Timeline> = {}) =>
  useTimelines.setState((s) => (s.all[key] ? { all: { ...s.all, [key]: { ...s.all[key], ...patch, version: s.all[key].version + 1 } } } : s));

interface Control {
  running: boolean;
  stop: boolean;
  rid: string | null;
}
const control = new Map<string, Control>();
let rids = 0;

/** A timeline for the record, not yet started (a page restored after a restart shows it like this). */
export function ensure(key: string, conn: string, db: string, t: Table, pk: string, pkValues: string[]) {
  if (get(key)) return;
  useTimelines.setState((s) => ({ all: { ...s.all, [key]: { key, conn, db, table: t.id, pk, pkValues, nodes: new Map(), steps: [], status: "idle", error: null, current: null, ms: 0, allowance: { queries: MAX_QUERIES, records: MAX_RECORDS }, version: 0 } } }));
}

/** Read the record and everything the default plan reaches, from scratch. */
export function start(key: string, db: Database, t: Table, fetcher: Fetcher) {
  const tl = get(key);
  if (!tl || control.get(key)?.running) return;
  const values = Object.fromEntries(t.pk.map((c, i) => [c, tl.pkValues[i]]));
  const rootId = nodeId(t, tl.pk, values);
  bump(key, { nodes: new Map(), steps: [rootStep(t, rootId)], status: "running", error: null, ms: 0, allowance: { queries: MAX_QUERIES, records: MAX_RECORDS } });
  return loop(key, db, fetcher);
}

/** Add steps, folding each into a not-yet-run step that reads the same relationship at the same depth. */
function add(tl: Timeline, steps: Step[]) {
  const sig = (s: Step) => (s.edge ? `${s.edge.dir}|${s.edge.child.id}|${s.edge.fk.name}|${s.depth}|${s.role}` : `x|${s.reason}`);
  for (const s of steps) {
    const same = tl.steps.find((o) => (o.status === "queued" || o.status === "available" || o.status === "unavailable") && o.status === s.status && sig(o) === sig(s));
    if (same) same.sources.push(...s.sources.filter((id) => !same.sources.includes(id)));
    else tl.steps.push(s);
  }
}

function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

async function loop(key: string, db: Database, fetcher: Fetcher) {
  const c: Control = control.get(key) ?? { running: false, stop: false, rid: null };
  control.set(key, c);
  if (c.running) return;
  Object.assign(c, { running: true, stop: false, rid: null });
  const t0 = performance.now();
  bump(key, { status: "running" });
  try {
    for (;;) {
      const tl = get(key);
      if (!tl || c.stop) break;
      const s = tl.steps.filter((x) => x.status === "queued").sort((a, b) => a.depth - b.depth)[0];
      if (!s) break;
      if (totals(tl).queries >= tl.allowance.queries || tl.nodes.size >= tl.allowance.records) {
        for (const q of tl.steps) if (q.status === "queued") q.status = "budget";
        break;
      }
      s.status = "running";
      bump(key, { current: s.id });
      const root = !s.edge;
      const { by, keys } = root ? { by: s.table.pk, keys: [tl.pkValues] } : stepKeys(s, tl.nodes);
      if (!keys.length) {
        s.status = "done";
        continue;
      }
      const columns = readColumns(db, s.table);
      const chunks = chunk(keys, KEYS_PER_QUERY);
      const used = chunks.slice(0, QUERIES_PER_STEP);
      s.dropped = keys.length - used.reduce((n, k) => n + k.length, 0);
      s.chunks = used.length;
      const up = s.edge?.dir === "up";
      // Pages continue where the last one stopped (a cursor in primary-key order), so rows already read are neither read
      // again nor replaced. A result that could not be continued by cursor starts over and is merged: nothing is lost,
      // nothing counted twice.
      if (s.restart || !s.cursor) Object.assign(s, { cursor: { chunk: 0, after: null }, found: 0, matched: [], ordered: true, restart: false });
      const rows: (string | null)[][] = [];
      let capped = false;
      let failed: DbError | null = null;
      for (let i = s.cursor!.chunk; i < used.length; i++) {
        const after = i === s.cursor!.chunk ? s.cursor!.after : null;
        // Each key matches at most one referenced row, so an up step is bounded by its keys.
        const limit = up ? used[i].length : s.limit - s.found;
        if (limit <= 0) {
          capped = true;
          s.cursor = { chunk: i, after };
          break;
        }
        const rid = `timeline-${Date.now().toString(36)}-${++rids}`;
        c.rid = rid;
        try {
          const res = await fetcher({ schema: s.table.schema, table: s.table.name, by, keys: used[i], columns, limit, after }, rid, s.timeoutMs);
          rows.push(...res.rows);
          s.found += res.rows.length;
          s.ms += res.ms;
          if (!after) s.matched[i] = res.total;
          s.ordered &&= res.ordered;
          if (res.capped) {
            capped = true;
            s.cursor = res.next ? { chunk: i, after: res.next } : { chunk: i, after: null };
            s.restart = !res.next;
            break;
          }
          s.cursor = { chunk: i + 1, after: null };
        } catch (e) {
          failed = e as DbError;
          break;
        } finally {
          c.rid = null;
          s.queries++;
        }
        if (c.stop) break;
      }
      const live = get(key);
      if (!live || live.nodes !== tl.nodes) break; // refreshed or closed meanwhile
      const added = merge(s, tl.nodes, columns, rows);
      s.added += added.length;
      s.capped = capped;
      if (up) s.missing = missingParents(s, tl.nodes, keys);
      if (failed) {
        s.error = failed;
        s.status = failed.kind === "cancelled" ? "cancelled" : failed.kind === "timeout" ? "timeout" : isDenied(failed) ? "denied" : "failed";
        if (failed.kind === "cancelled" || failed.kind === "connection") c.stop = true;
        if (root) {
          bump(key, { error: failed });
          break;
        }
      } else {
        s.status = capped ? "capped" : s.cursor!.chunk < used.length ? "cancelled" : "done";
        s.error = undefined;
      }
      if (root && !added.length && !failed) {
        bump(key, { error: { kind: "input", message: "It is no longer in the table, or this account cannot see it.", code: null, position: null, detail: null, hint: null } });
        break;
      }
      if (added.length) {
        const byGroup = new Map<string, TNode[]>();
        for (const n of added) byGroup.set(`${n.role}|${n.depth}`, [...(byGroup.get(`${n.role}|${n.depth}`) ?? []), n]);
        for (const g of byGroup.values()) add(tl, propose(db, g, s.edge, tl.nodes));
      }
      bump(key);
    }
  } finally {
    c.running = false;
    const tl = get(key);
    if (tl) {
      if (c.stop) for (const q of tl.steps) if (q.status === "queued" || q.status === "running") q.status = "cancelled";
      bump(key, { current: null, status: tl.error ? "error" : c.stop ? "cancelled" : "done", ms: tl.ms + Math.round(performance.now() - t0) });
    }
  }
}

/** Stop the step in flight; steps not taken yet stay listed as not read. */
export async function cancel(key: string, canceller: Canceller) {
  const c = control.get(key);
  if (!c?.running) return;
  c.stop = true;
  if (c.rid) await canceller(c.rid).catch(() => undefined);
}

function requeue(key: string, db: Database, fetcher: Fetcher, pick: (s: Step) => boolean, patch: Partial<Step> = {}) {
  const tl = get(key);
  if (!tl) return;
  for (const s of tl.steps) if (pick(s)) Object.assign(s, { status: "queued", error: undefined }, patch);
  bump(key);
  if (!control.get(key)?.running) return loop(key, db, fetcher);
}

/** Take a path the plan left for the user (deeper, costly, or shared context). */
export const explore = (key: string, db: Database, fetcher: Fetcher, ids: string[]) => requeue(key, db, fetcher, (s) => ids.includes(s.id) && s.status === "available");
/** Read up to MORE_ROWS rows of a capped step. */
export const more = (key: string, db: Database, fetcher: Fetcher, id: string) => requeue(key, db, fetcher, (s) => s.id === id && s.status === "capped", { limit: MORE_ROWS });
/** The time limit a failed or timed-out step gets when it is tried again. */
export const RETRY_MS = 20_000;
/** Try a failed or timed-out step again, with more time. */
export const retry = (key: string, db: Database, fetcher: Fetcher, id: string) => requeue(key, db, fetcher, (s) => s.id === id && (s.status === "failed" || s.status === "timeout"), { timeoutMs: RETRY_MS });
/** Continue after Cancel or a used-up budget. */
export function resume(key: string, db: Database, fetcher: Fetcher) {
  const tl = get(key);
  if (tl?.steps.some((s) => s.status === "budget")) tl.allowance = { queries: totals(tl).queries + MAX_QUERIES, records: tl.nodes.size + MAX_RECORDS };
  return requeue(key, db, fetcher, (s) => s.status === "cancelled" || s.status === "budget");
}

export function forget(key: string, canceller: Canceller) {
  void cancel(key, canceller);
  useTimelines.setState((s) => {
    const { [key]: _, ...rest } = s.all;
    return { all: rest };
  });
  control.delete(key);
}
