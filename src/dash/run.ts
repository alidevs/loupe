// Running dashboard queries. One Runner per open dashboard: at most `max` queries at once, identical queries share one
// run, a widget never has two runs of its own in flight (a newer request cancels its older one on the server), and
// everything still running is cancelled when the dashboard closes. Results are kept for the session (definitions and
// results never mix: nothing here is saved), so moving widgets or switching pages never runs anything again.
import { create } from "zustand";
import { api, isDbError, requestId, type DashParam, type DashRequest, type DashResult, type DbError } from "../data/api";

export interface RunState {
  /** blocked: required variables are unset, so it does not run. */
  status: "idle" | "loading" | "ok" | "error" | "blocked";
  result?: DashResult;
  /** The request `result` answers. A different current request means the result is from other variable values. */
  key?: string;
  /** The variable values `result` was run with. */
  params?: DashParam[];
  /** The request the widget wants now. An answer to any other (an older run finishing late) is dropped. */
  want?: string;
  error?: DbError;
  /** When `result` was read. */
  at?: number;
  /** The last refresh failed (or the connection went away): `result` is older than what is on screen claims to be. */
  stale?: boolean;
  blocked?: string[];
}

export const useResults = create<{ w: Record<string, RunState> }>(() => ({ w: {} }));
const patch = (id: string, p: Partial<RunState>) => useResults.setState((s) => ({ w: { ...s.w, [id]: { ...(s.w[id] ?? { status: "idle" }), ...p } } }));
export const setRun = patch;

/** Session cache: the last result of each exact request (connection, database, SQL, values). */
const cache = new Map<string, { result: DashResult; at: number }>();
export const keyOf = (conn: string, db: string, req: DashRequest) => JSON.stringify([conn, db, req.sql, req.params, req.purpose, req.limit]);
export const cached = (key: string) => cache.get(key);

interface Flight {
  key: string;
  rid: string;
  req: DashRequest;
  owners: Set<string>;
  started: boolean;
  done: Promise<{ result: DashResult; at: number }>;
  resolve: (v: { result: DashResult; at: number }) => void;
  reject: (e: unknown) => void;
}

export const CANCELLED: DbError = { kind: "cancelled", message: "Canceled.", code: null, position: null, detail: null, hint: null };

export class Runner {
  private flights = new Map<string, Flight>();
  /** What each owner (a widget, a dropdown) is waiting for. */
  private owned = new Map<string, string>();
  private queue: Flight[] = [];
  private active = 0;
  private closed = false;

  constructor(
    private conn: string,
    private db: string,
    private max: number,
    private timeoutMs: number,
  ) {}

  /** Run `req` for `owner`. Joins an identical run in flight; cancels the owner's previous, different one. */
  run(owner: string, req: DashRequest): Promise<{ result: DashResult; at: number }> {
    if (this.closed) return Promise.reject(CANCELLED);
    const key = keyOf(this.conn, this.db, req);
    const prev = this.owned.get(owner);
    if (prev === key && this.flights.has(key)) return this.flights.get(key)!.done;
    if (prev) this.release(owner, prev);
    this.owned.set(owner, key);
    let f = this.flights.get(key);
    if (!f) {
      let resolve!: Flight["resolve"];
      let reject!: Flight["reject"];
      const done = new Promise<{ result: DashResult; at: number }>((a, b) => ((resolve = a), (reject = b)));
      f = { key, rid: requestId("dash"), req, owners: new Set(), started: false, done, resolve, reject };
      this.flights.set(key, f);
      this.queue.push(f);
      queueMicrotask(() => this.pump());
    }
    f.owners.add(owner);
    return f.done;
  }

  /** The owner no longer wants its run: a run nobody waits for is stopped on the server, or never starts. */
  cancel(owner: string) {
    const k = this.owned.get(owner);
    if (k) this.release(owner, k);
    this.owned.delete(owner);
  }

  /** Waiting or running for anyone. */
  get busy() {
    return this.flights.size > 0;
  }

  dispose() {
    this.closed = true;
    for (const f of this.flights.values()) this.stop(f);
    this.flights.clear();
    this.queue = [];
  }

  private release(owner: string, key: string) {
    const f = this.flights.get(key);
    if (!f) return;
    f.owners.delete(owner);
    if (!f.owners.size) this.stop(f);
  }

  private stop(f: Flight) {
    this.flights.delete(f.key);
    this.queue = this.queue.filter((q) => q !== f);
    if (f.started) void api.cancel(f.rid).catch(() => undefined);
    f.reject(CANCELLED);
  }

  private pump() {
    while (!this.closed && this.active < this.max && this.queue.length) {
      const f = this.queue.shift()!;
      f.started = true;
      this.active++;
      api
        .dashQuery(this.conn, f.req, f.rid, this.timeoutMs)
        .then((result) => {
          const v = { result, at: Date.now() };
          cache.set(f.key, v);
          f.resolve(v);
        })
        .catch((e) => f.reject(isDbError(e) ? e : { ...CANCELLED, kind: "db", message: String(e) }))
        .finally(() => {
          if (this.flights.get(f.key) === f) this.flights.delete(f.key);
          for (const [o, k] of this.owned) if (k === f.key) this.owned.delete(o);
          this.active--;
          this.pump();
        });
    }
  }
}
