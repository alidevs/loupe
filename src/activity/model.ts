// The Activity workspace's reading of a snapshot: durations, the overview's counts, each session's status, the
// blocking forest (who waits for whom, from the root blocker down), and the session list's filter and order.
// Pure: no React, no store, so dev/activity-check.ts can check it on its own.
import type { ActivitySession, ActivitySnapshot, ActivityWait } from "../data/api";
import { duration, took } from "../lib/format";

/** A statement running this long counts as long-running. */
export const LONG_QUERY_MS = 30_000;
/** A transaction idle this long is worth a look: it holds its locks and snapshot the whole time. */
export const LONG_IDLE_TX_MS = 60_000;

/** A duration in the interface's one style: 850 ms, 4.26 s, 38 s, 3 min 5 s, 2 h 14 min, 3 d 4 h. Unknown: an en dash. */
export function fmtDur(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "–";
  return ms < 10_000 ? took(ms) : duration(ms);
}

export const idleInTx = (s: ActivitySession) => s.state.startsWith("idle in transaction");
export const isActive = (s: ActivitySession) => s.state === "active";
export const isClient = (s: ActivitySession) => s.kind === "client";
export const isLong = (s: ActivitySession) => isActive(s) && isClient(s) && (s.queryMs ?? 0) >= LONG_QUERY_MS;

export type Status = "blocked" | "blocking" | "active" | "idle-tx" | "idle" | "hidden" | "other";

export interface Graph {
  /** waiter id → what it waits for (one entry per blocker). */
  up: Map<string, ActivityWait[]>;
  /** blocker id → the sessions waiting for it. */
  down: Map<string, ActivityWait[]>;
}

export function graphOf(waits: ActivityWait[]): Graph {
  const up = new Map<string, ActivityWait[]>();
  const down = new Map<string, ActivityWait[]>();
  for (const w of waits) {
    if (w.waiter === w.blocker) continue;
    (up.get(w.waiter) ?? up.set(w.waiter, []).get(w.waiter)!).push(w);
    (down.get(w.blocker) ?? down.set(w.blocker, []).get(w.blocker)!).push(w);
  }
  return { up, down };
}

/** What a session's row says first: waiting beats blocking beats running beats idle. */
export function statusOf(s: ActivitySession, g: Graph): Status {
  if (s.hidden) return "hidden";
  if (g.up.has(s.id) || s.lockWait) return "blocked";
  if (g.down.has(s.id)) return "blocking";
  if (isActive(s)) return "active";
  if (idleInTx(s)) return "idle-tx";
  if (s.state === "idle") return "idle";
  return "other";
}

export interface Counts {
  connections: number;
  active: number;
  idle: number;
  long: number;
  blocked: number;
  idleTx: number;
  longIdleTx: number;
  hidden: number;
}

/** The overview: client sessions only (server processes and autovacuum are listed, not counted). */
export function countsOf(snap: ActivitySnapshot, g: Graph): Counts {
  const c: Counts = { connections: 0, active: 0, idle: 0, long: 0, blocked: 0, idleTx: 0, longIdleTx: 0, hidden: 0 };
  for (const s of snap.sessions) {
    if (!isClient(s)) continue;
    c.connections++;
    if (s.hidden) c.hidden++;
    else if (isActive(s)) c.active++;
    else if (s.state === "idle") c.idle++;
    if (isLong(s)) c.long++;
    if (idleInTx(s)) {
      c.idleTx++;
      if ((s.xactMs ?? s.stateMs ?? 0) >= LONG_IDLE_TX_MS) c.longIdleTx++;
    }
    if (g.up.has(s.id) || s.lockWait) c.blocked++;
  }
  return c;
}

export interface Node {
  id: string;
  /** The wait that puts this node under its parent; none for a root. */
  wait: ActivityWait | null;
  children: Node[];
  /** Waits (transitively) on this node. */
  weight: number;
  /** Its blocker is already above it in this tree: a deadlock in progress. */
  cycle: boolean;
  /** How many other blockers it also waits for (shown elsewhere in the forest, not repeated in this tree). */
  also: number;
}

/**
 * Who blocks whom, as trees: each root is a session that blocks others and waits for nobody (or, in a deadlock, the
 * lowest id of the cycle); below it the sessions waiting for it, and so on. In one tree a session shows once, under the
 * nearest of its blockers (a session waiting for three holders is one row, "also waits for 2 more"); under two roots it
 * shows in both trees. Biggest trees first.
 */
export function forestOf(g: Graph): Node[] {
  const ids = new Set([...g.down.keys()]);
  const roots = [...ids].filter((id) => !g.up.has(id));
  // A cycle has no session that waits for nobody: break it at its lowest id so it still shows.
  const reached = new Set<string>();
  const mark = (id: string) => {
    if (reached.has(id)) return;
    reached.add(id);
    for (const w of g.down.get(id) ?? []) mark(w.waiter);
  };
  roots.forEach(mark);
  for (const id of [...ids].sort(byId)) {
    if (reached.has(id)) continue;
    roots.push(id);
    mark(id);
  }
  const tree = (root: string): Node => {
    const top: Node = { id: root, wait: null, children: [], weight: 0, cycle: false, also: 0 };
    // Breadth first, so each waiter lands under its nearest blocker; a waiter whose blocker is above it is a cycle.
    const placed = new Map<string, Node>([[root, top]]);
    const above = new Map<string, Set<string>>([[root, new Set()]]);
    let level = [top];
    while (level.length) {
      const next: Node[] = [];
      for (const n of level) {
        for (const w of g.down.get(n.id) ?? []) {
          if (placed.has(w.waiter)) {
            if (above.get(n.id)!.has(w.waiter) || w.waiter === n.id || w.waiter === root) n.children.push({ id: w.waiter, wait: w, children: [], weight: 0, cycle: true, also: 0 });
            continue;
          }
          const c: Node = { id: w.waiter, wait: w, children: [], weight: 0, cycle: false, also: (g.up.get(w.waiter)?.length ?? 1) - 1 };
          placed.set(w.waiter, c);
          above.set(w.waiter, new Set(above.get(n.id)).add(n.id));
          n.children.push(c);
          next.push(c);
        }
      }
      level = next;
    }
    const weigh = (n: Node): number => {
      n.weight = n.children.reduce((k, c) => k + (c.cycle ? 0 : 1 + weigh(c)), 0);
      n.children.sort((a, b) => b.weight - a.weight || byId(a.id, b.id));
      return n.weight;
    };
    weigh(top);
    return top;
  };
  return [...new Set(roots)].map(tree).sort((a, b) => b.weight - a.weight || byId(a.id, b.id));
}

/** The chain above a waiting session, nearest blocker first, each blocker once; `root` marks those that wait for nobody. */
export function chainOf(id: string, g: Graph): { wait: ActivityWait; depth: number; root: boolean }[] {
  const out: { wait: ActivityWait; depth: number; root: boolean }[] = [];
  const seen = new Set([id]);
  let level = [id];
  for (let depth = 0; level.length && depth < 32; depth++) {
    const next: string[] = [];
    for (const w of level.flatMap((x) => g.up.get(x) ?? [])) {
      if (seen.has(w.blocker)) continue;
      seen.add(w.blocker);
      out.push({ wait: w, depth, root: !g.up.has(w.blocker) });
      next.push(w.blocker);
    }
    level = next;
  }
  return out;
}

const byId = (a: string, b: string) => (Number(a) - Number(b)) || (a < b ? -1 : a > b ? 1 : 0);

export type Filter = "all" | "active" | "blocked" | "idle-tx" | "long" | "idle";
export type SortKey = "priority" | "id" | "state" | "user" | "db" | "app" | "query" | "xact" | "wait";
export interface Sort {
  key: SortKey;
  dir: 1 | -1;
}

const RANK: Record<Status, number> = { blocked: 0, blocking: 1, active: 2, "idle-tx": 3, other: 4, idle: 5, hidden: 6 };

/** How long the session has been in what it is doing: the running statement, else how long it has been idle. */
export const busyFor = (s: ActivitySession) => (isActive(s) ? s.queryMs : s.stateMs);

export function listOf(sessions: ActivitySession[], g: Graph, q: string, filter: Filter, sort: Sort): ActivitySession[] {
  const needle = q.trim().toLowerCase();
  const keep = (s: ActivitySession) => {
    const st = statusOf(s, g);
    if (filter === "active" && !isActive(s)) return false;
    if (filter === "blocked" && st !== "blocked") return false;
    if (filter === "idle-tx" && !idleInTx(s)) return false;
    if (filter === "long" && !isLong(s)) return false;
    if (filter === "idle" && s.state !== "idle") return false;
    if (!needle) return true;
    return [s.id, s.user, s.db, s.app, s.client, s.state, s.wait ?? "", s.sql ?? ""].some((v) => v.toLowerCase().includes(needle));
  };
  const val = (s: ActivitySession): number | string => {
    switch (sort.key) {
      case "id":
        return Number(s.id) || 0;
      case "state":
        return RANK[statusOf(s, g)];
      case "user":
        return s.user.toLowerCase();
      case "db":
        return s.db.toLowerCase();
      case "app":
        return s.app.toLowerCase();
      case "query":
        return busyFor(s) ?? -1;
      case "xact":
        return s.xactMs ?? -1;
      case "wait":
        return (s.wait ?? "").toLowerCase();
      default:
        return 0;
    }
  };
  const priority = (a: ActivitySession, b: ActivitySession) => {
    const ra = RANK[statusOf(a, g)];
    const rb = RANK[statusOf(b, g)];
    if (ra !== rb) return ra - rb;
    // Within a status, the session that has been at it longest first: the likeliest culprit.
    return (b.xactMs ?? busyFor(b) ?? -1) - (a.xactMs ?? busyFor(a) ?? -1);
  };
  return sessions.filter(keep).sort((a, b) => {
    if (sort.key === "priority") return priority(a, b) || byId(a.id, b.id);
    const x = val(a);
    const y = val(b);
    const c = typeof x === "number" && typeof y === "number" ? x - y : String(x) < String(y) ? -1 : String(x) > String(y) ? 1 : 0;
    return c * sort.dir || byId(a.id, b.id);
  });
}

/** Polling intervals offered, and the default: Production polls less often and never faster than every 5 seconds. */
export function intervalsFor(production: boolean): { options: number[]; initial: number } {
  return production ? { options: [5000, 10_000, 30_000, 60_000], initial: 10_000 } : { options: [2000, 5000, 10_000, 30_000], initial: 5000 };
}
