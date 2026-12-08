// Entity Timeline, the part with no I/O: which relationships to follow from a record, how rows found along them
// become records and events, and what the result honestly says. run.ts executes the steps this plans.
//
// The boundary. A record's journey is made of the rows that point at it (its children), the rows that point at
// those (grandchildren), and so on: following foreign keys *towards the referencing side* only ever reaches rows
// that belong to the entity. Following one the other way (a parent: the user's organization, an application's
// program) reaches a shared record, whose own children belong to other entities; such records are read for
// context and never explored further. A junction row (cohort_members) owned by the entity names the record on
// its far side (the cohort), read the same way. A row in a table already on its own path (a self reference, a
// cycle) is shown and not explored. Nothing here assumes what a column means beyond its name, and nothing is
// inferred about history from a row's current values.
import type { Database, ForeignKey, Table } from "../data/model";
import { referencing, tableById } from "../data/model";
import type { DbError } from "../data/api";
import { dayDate, plural } from "../lib/format";

/* Limits --------------------------------------------------------------------------------------- */
/** Steps taken without asking: the record's own rows, its children and parents, and their children. */
export const AUTO_DEPTH = 2;
/** The farthest a deliberate expansion may go. */
export const MAX_DEPTH = 4;
/** Rows one step returns unless the user asks for more. */
export const STEP_ROWS = 200;
export const MORE_ROWS = 2000;
/** Key tuples per statement (the backend's limit) and statements per step. */
export const KEYS_PER_QUERY = 500;
export const QUERIES_PER_STEP = 4;
/** Whole-timeline budgets. */
export const MAX_RECORDS = 4000;
export const MAX_QUERIES = 120;
/** A child table without an index on its key is read only on request, unless the planner thinks it is this small. */
export const SMALL_TABLE = 20_000;

/* Graph ---------------------------------------------------------------------------------------- */
/** down: from referenced records to the rows whose foreign key points at them. up: from rows to what they reference. */
export interface Edge {
  fk: ForeignKey;
  child: Table;
  parent: Table;
  dir: "down" | "up";
}

/** root: the selected record. owned: belongs to it through referencing rows. parent: a record it (or an owned row)
 * references. linked: the far side of an owned junction row. related: owned by direction but in a table already on
 * its own path (self references, cycles). Only root and owned records are explored further. */
export type Role = "root" | "owned" | "parent" | "linked" | "related";

export interface Via {
  from: string; // node id
  edge: Edge;
}

export interface TNode {
  id: string;
  table: Table;
  /** The record's key as Browse knows it (see model.keyOf); null when the table has no primary key. */
  key: string | null;
  values: Record<string, string | null>;
  depth: number;
  role: Role;
  /** Every way it was reached; the first is the one shown. */
  via: Via[];
}

export type StepStatus = "queued" | "running" | "done" | "capped" | "denied" | "failed" | "timeout" | "cancelled" | "available" | "unavailable" | "budget";

export interface Step {
  id: string;
  depth: number; // of the rows it finds
  table: Table; // where it reads
  edge: Edge | null; // null: the root record itself
  role: Role;
  sources: string[]; // node ids it starts from
  auto: boolean;
  status: StepStatus;
  /** Why it waits for the user, or why it cannot run. */
  reason?: string;
  limit: number;
  timeoutMs: number;
  found: number; // rows returned, across pages
  added: number; // records new to the timeline
  capped: boolean;
  /** Where reading stopped: the next key chunk to read, and the primary key of the last row read in it. */
  cursor: { chunk: number; after: string[] | null } | null;
  /** The last page could not be continued by cursor (no primary key, or too many rows to sort): "more" reads again from the start. */
  restart: boolean;
  /** Rows matching each key chunk (null: more than the server sorts, so unknown), and how many chunks the step has. */
  matched: (number | null)[];
  chunks: number;
  /** Every page came back in primary-key order: the rows read are the first ones, the same on every run. */
  ordered: boolean;
  /** Source keys left out (more than the step reads). */
  dropped: number;
  /** up steps: referenced keys with no row (an orphaned value, or a row this account cannot see). */
  missing: number;
  ms: number;
  queries: number;
  error?: DbError;
}

/** Rows the server reads and sorts for one statement (src-tauri/src/timeline.rs SORT_CAP). */
export const SORT_CAP = 10_000;

/** Rows matching a step in all, when known for every chunk. */
export function matchedOf(s: Step): number | null {
  if (!s.chunks || s.matched.length < s.chunks || s.matched.some((m) => m == null)) return null;
  return s.matched.reduce<number>((a, b) => a + (b ?? 0), 0);
}

/** Insufficient privilege: PostgreSQL 42501, MySQL table, column and command denials. */
const PRIVILEGE: Record<string, true> = { "42501": true, "1142": true, "1143": true, "1227": true };

export const isDenied = (e: DbError) => !!e.code && Object.hasOwn(PRIVILEGE, e.code);

/** Index column text from the catalog may be quoted (PostgreSQL). */
const unquote = (s: string) => (s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1).replace(/""/g, '"') : s.startsWith("`") ? s.slice(1, -1) : s);

/** An index whose leading columns are exactly these (in any order), so matching them never reads the whole table. */
export function indexed(t: Table, cols: string[]) {
  const want = new Set(cols);
  return (
    (t.pk.length >= cols.length && t.pk.slice(0, cols.length).every((c) => want.has(c))) ||
    t.indexes.some((i) => !i.where && i.columns.length >= cols.length && i.columns.slice(0, cols.length).every((c) => want.has(unquote(c))))
  );
}

/** A row that only connects two records: its primary key (or a unique index) is made of the columns of two or more
 * foreign keys to different tables, as in cohort_members (cohort_id, user_id). */
export function isJunction(t: Table) {
  const keys = [t.pk, ...t.indexes.filter((i) => i.unique && !i.where).map((i) => i.columns.map(unquote))].filter((k) => k.length >= 2);
  return keys.some((k) => {
    const fks = t.foreignKeys.filter((f) => f.columns.every((c) => k.includes(c)));
    return new Set(fks.map((f) => f.table)).size >= 2 && k.every((c) => fks.some((f) => f.columns.includes(c)));
  });
}

/* Columns -------------------------------------------------------------------------------------- */
/** Temporal columns: DATE and timestamps (MySQL TIME and YEAR are not points in time). */
export const temporal = (t: Table) => t.columns.filter((c) => c.kind === "time" || c.kind === "date");

const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const CONTEXT_STATUS = ["status", "state", "stage", "result", "outcome", "decision", "verdict", "level"];
const CONTEXT_VALUE = ["amount", "total", "price", "fee", "cost", "score", "grade", "points", "balance", "currency", "method", "channel", "reviewer", "type", "kind", "role", "action"];

/** A few columns worth seeing next to an event: the record's name, its status, an amount or score. Never JSON or arrays. */
export function contextColumns(t: Table): string[] {
  const link = new Set(t.foreignKeys.flatMap((f) => f.columns));
  const ok = t.columns.filter((c) => !c.pk && !link.has(c.name) && c.kind !== "time" && c.kind !== "date" && c.kind !== "json" && c.kind !== "array");
  const pick: string[] = [];
  const add = (n?: string) => n && !pick.includes(n) && ok.some((c) => c.name === n) && pick.push(n);
  add(t.title);
  add(t.subtitle);
  for (const c of ok) if (words(c.name).some((w) => CONTEXT_STATUS.includes(w))) add(c.name);
  for (const c of ok) if (words(c.name).some((w) => CONTEXT_VALUE.includes(w))) add(c.name);
  return pick.slice(0, 4);
}

/** What a step reads from a table: its key, every column a relationship uses, its times and its context. */
export function readColumns(db: Database, t: Table): string[] {
  const out: string[] = [];
  const add = (n: string) => !out.includes(n) && t.columns.some((c) => c.name === n) && out.push(n);
  t.pk.forEach(add);
  t.foreignKeys.forEach((f) => f.columns.forEach(add));
  referencing(db, t).forEach(({ fk }) => fk.refColumns.forEach(add));
  temporal(t).forEach((c) => add(c.name));
  contextColumns(t).forEach(add);
  return out.slice(0, 48);
}

/* Naming --------------------------------------------------------------------------------------- */
function singular(w: string) {
  if (/ies$/.test(w)) return w.slice(0, -3) + "y";
  if (/(ss|us|is)es$/.test(w) || /(x|ch|sh)es$/.test(w)) return w.slice(0, -2);
  if (/(ss|us|is)$/.test(w)) return w;
  return w.endsWith("s") ? w.slice(0, -1) : w;
}

/** "exam_submissions" → "exam submission", "Certificates" → "certificate". */
export function entityName(t: Table) {
  const w = words(t.name);
  if (!w.length) return t.name;
  w[w.length - 1] = singular(w[w.length - 1]);
  return w.join(" ");
}

export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/* What a timestamp column may mean --------------------------------------------------------------- */
export type Category = "created" | "modified" | "submitted" | "decision" | "payment" | "progress" | "removed" | "activity" | "scheduled" | "other";

export const CATEGORY_LABEL: Record<Category, string> = {
  created: "Created",
  modified: "Last modified",
  submitted: "Submitted",
  decision: "Decisions",
  payment: "Payments",
  progress: "Progress",
  removed: "Removed or ended",
  activity: "Activity",
  scheduled: "Planned",
  other: "Other times",
};

const VERBS: [Category, string[]][] = [
  ["created", ["created", "create", "creation", "inserted", "insert", "added", "registered", "registration", "signup", "signed", "joined", "enrolled", "issued", "generated", "recorded", "imported"]],
  ["modified", ["updated", "update", "modified", "modification", "changed", "edited", "touched"]],
  ["submitted", ["submitted", "submit", "submission", "applied", "requested", "filed"]],
  ["decision", ["approved", "approval", "accepted", "rejected", "rejection", "declined", "denied", "reviewed", "graded", "scored", "decided", "verified", "confirmed"]],
  ["payment", ["paid", "charged", "captured", "refunded", "invoiced", "billed", "settled"]],
  ["progress", ["started", "began", "completed", "completion", "finished", "ended", "done", "closed", "resolved", "passed", "checked", "attended", "delivered", "shipped", "published"]],
  ["removed", ["deleted", "deletion", "removed", "archived", "deactivated", "disabled", "cancelled", "canceled", "revoked", "expired", "banned", "suspended", "terminated"]],
  ["activity", ["login", "logged", "signin", "seen", "viewed", "read", "opened", "accessed", "active", "visited", "sent", "received", "notified", "clicked", "used"]],
  ["scheduled", ["due", "expires", "expiry", "expiration", "scheduled", "deadline", "until", "valid", "starts", "opens", "ends", "planned", "eta", "start", "end", "begins", "closes"]],
];
const VERB = new Map(VERBS.flatMap(([c, ws]) => ws.map((w) => [w, c] as const)));
/** Name parts that describe the kind of value, not the event. */
const NOISE: Record<string, true> = Object.fromEntries(["at", "on", "date", "time", "timestamp", "ts", "dt", "datetime", "utc", "local", "tz", "day", "when", "stamp"].map((w) => [w, true]));
/** Dates that describe something rather than record that something happened. */
const ATTRIBUTE: Record<string, true> = { birth: true, born: true, dob: true, birthday: true, anniversary: true };

export interface Meaning {
  category: Category;
  /** Short phrase after the entity name: "submitted", "record created", "email verified". */
  phrase: string;
}

/** What a timestamp column's name suggests, or null when it describes the record rather than an event. */
export function meaning(column: string): Meaning | null {
  const all = words(column);
  if (all.some((w) => Object.hasOwn(ATTRIBUTE, w))) return null;
  const ws = all.filter((w) => !Object.hasOwn(NOISE, w));
  const hit = ws.map((w) => VERB.get(w)).find(Boolean);
  const category: Category = hit ?? "other";
  const plain = ws.join(" ");
  if (category === "created") {
    const only = ws.every((w) => ["created", "create", "creation", "inserted", "insert", "added"].includes(w));
    return { category, phrase: only || !ws.length ? "record created" : plain };
  }
  if (category === "modified") {
    const only = ws.every((w) => (VERB.get(w) === "modified" || w === "last"));
    return { category, phrase: only ? "record last modified" : `${ws.filter((w) => w !== "last").join(" ")} (latest)` };
  }
  return { category, phrase: plain || column };
}

/**
 * Whether a temporal column records something that happened to the row (a lifecycle event), from its name only.
 * Yes: a known event word (created, updated, last login, paid, deleted…), or an unknown past participle that names
 * an action (KeycloakSyncAttemptedAt, OccurredAt). No: attributes (DateOfBirth), plans (ExpiresAt, DueDate), and
 * names that say nothing about an event (session_date, HireDate, ts).
 */
export function lifecycleMeaning(column: string): Meaning | null {
  const m = meaning(column);
  if (!m || m.category === "scheduled") return null;
  if (m.category !== "other") return m;
  return words(column).some((w) => !Object.hasOwn(NOISE, w) && w.length > 4 && /[^e]ed$/.test(w)) ? m : null;
}

/* Steps ---------------------------------------------------------------------------------------- */
let seq = 0;

function step(p: Partial<Step> & Pick<Step, "depth" | "table" | "edge" | "role" | "sources" | "auto" | "status">): Step {
  return { id: `s${++seq}`, limit: STEP_ROWS, timeoutMs: 5000, found: 0, added: 0, capped: false, cursor: null, restart: false, matched: [], chunks: 0, ordered: true, dropped: 0, missing: 0, ms: 0, queries: 0, ...p };
}

export function rootStep(t: Table, id: string): Step {
  return step({ depth: 0, table: t, edge: null, role: "root", sources: [id], auto: true, status: "queued", limit: 1 });
}

/** Tables on a record's shown path, itself included. */
export function pathTables(nodes: Map<string, TNode>, n: TNode): Set<string> {
  const out = new Set<string>();
  let at: TNode | undefined = n;
  while (at && !out.has(at.id)) {
    out.add(at.table.id);
    at = at.via[0] ? nodes.get(at.via[0].from) : undefined;
    if (at && out.has(at.table.id) && at.role !== "root") break;
  }
  return out;
}

/**
 * The steps that start from records just added to the timeline (all in one table, at one depth, with one role).
 * `cameBy`: the edge they were found through, so the way back is not taken again. `nodes`: the timeline so far,
 * so a reference to a record already on it is not offered again. A relationship none of the records has a value
 * for is not a step at all.
 */
export function propose(db: Database, group: TNode[], cameBy: Edge | null, nodes?: Map<string, TNode>): Step[] {
  if (!group.length) return [];
  const t = group[0].table;
  const role = group[0].role;
  const depth = group[0].depth;
  if (role !== "root" && role !== "owned") return [];
  if (depth + 1 > MAX_DEPTH) return [];
  const keyed = (cols: string[]) => group.filter((n) => cols.every((c) => n.values[c] != null)).map((n) => n.id);
  const out: Step[] = [];

  // Up: what these records reference.
  for (const fk of t.foreignKeys) {
    const parent = tableById(db, fk.table);
    if (cameBy && cameBy.dir === "down" && cameBy.fk.name === fk.name && cameBy.child.id === t.id) continue; // the way back
    const ids = keyed(fk.columns);
    if (!ids.length) continue;
    if (!parent) {
      out.push(step({ depth: depth + 1, table: t, edge: null, role: "parent", sources: ids, auto: false, status: "unavailable", reason: `${t.name}.${fk.columns.join(", ")} references ${fk.table}, which this account cannot see.` }));
      continue;
    }
    const edge: Edge = { fk, child: t, parent, dir: "up" };
    if (role === "root") {
      out.push(step({ depth: 1, table: parent, edge, role: "parent", sources: ids, auto: true, status: "queued" }));
    } else if (isJunction(t) && depth === 1) {
      out.push(step({ depth: depth + 1, table: parent, edge, role: "linked", sources: ids, auto: true, status: "queued" }));
    } else {
      // Records already on the timeline (payments.application_id → an application it already holds) are not offered again.
      const have = new Set([...(nodes?.values() ?? [])].filter((n) => n.table.id === parent.id).map((n) => JSON.stringify(fk.refColumns.map((c) => n.values[c]))));
      const rest = ids.filter((id) => !have.has(JSON.stringify(fk.columns.map((c) => group.find((n) => n.id === id)!.values[c]))));
      if (!rest.length) continue;
      out.push(
        step({
          depth: depth + 1,
          table: parent,
          edge,
          role: "parent",
          sources: rest,
          auto: false,
          status: "available",
          reason: `Shared records these ${t.name} rows reference. Read for context only: what else points at them belongs to other records.`,
        }),
      );
    }
  }

  // Down: the rows that point at these records.
  for (const { table: child, fk } of referencing(db, t)) {
    const ids = keyed(fk.refColumns);
    if (!ids.length) continue;
    const edge: Edge = { fk, child, parent: t, dir: "down" };
    const r: Role = child.id === t.id ? "related" : "owned";
    const cheap = indexed(child, fk.columns) || (child.estimate != null && child.estimate <= SMALL_TABLE);
    const base = { depth: depth + 1, table: child, edge, role: r, sources: ids };
    if (!cheap) {
      const size = child.estimate != null ? `about ${Math.round(child.estimate).toLocaleString("en-US")} rows` : "a table of unknown size";
      out.push(step({ ...base, auto: false, status: "available", reason: `No index starts with ${child.name}.${fk.columns.join(", ")}: finding these rows means reading ${size}.` }));
    } else if (depth + 1 > AUTO_DEPTH) {
      out.push(step({ ...base, auto: false, status: "available", reason: `${depth + 1} relationships away from the selected record.` }));
    } else {
      out.push(step({ ...base, auto: true, status: "queued" }));
    }
  }
  return out;
}

/** The key tuples a step matches, from its source records: (columns on the read side, values from the source side). */
export function stepKeys(s: Step, nodes: Map<string, TNode>): { by: string[]; keys: string[][] } {
  if (!s.edge) {
    const n = nodes.get(s.sources[0])!;
    return { by: s.table.pk, keys: [s.table.pk.map((c) => n.values[c] ?? "")] };
  }
  const { fk, dir } = s.edge;
  const [by, from] = dir === "down" ? [fk.columns, fk.refColumns] : [fk.refColumns, fk.columns];
  const seen = new Set<string>();
  const keys: string[][] = [];
  for (const id of s.sources) {
    const n = nodes.get(id);
    if (!n) continue;
    const k = from.map((c) => n.values[c]);
    if (k.some((v) => v == null)) continue;
    const sig = JSON.stringify(k);
    if (seen.has(sig)) continue;
    seen.add(sig);
    keys.push(k as string[]);
  }
  return { by, keys };
}

/* Merging rows --------------------------------------------------------------------------------- */
export function keyOfValues(t: Table, v: Record<string, string | null>): string | null {
  if (!t.pk.length) return null;
  return t.pk.length === 1 ? String(v[t.pk[0]]) : JSON.stringify(t.pk.map((p) => String(v[p])));
}

export const nodeId = (t: Table, key: string | null, v: Record<string, string | null>) => `${t.id}\u0000${key ?? "~" + JSON.stringify(v)}`;

/** Which source record a found row belongs to (the one whose key it matched). */
function sourceOf(s: Step, nodes: Map<string, TNode>, row: Record<string, string | null>): string | undefined {
  if (!s.edge) return undefined;
  const { fk, dir } = s.edge;
  const [mine, theirs] = dir === "down" ? [fk.columns, fk.refColumns] : [fk.refColumns, fk.columns];
  const want = JSON.stringify(mine.map((c) => row[c]));
  return s.sources.find((id) => {
    const n = nodes.get(id);
    return n && JSON.stringify(theirs.map((c) => n.values[c])) === want;
  });
}

/** Rows a step found, merged into the timeline: new records, and new ways to reach known ones. Returns the new ones. */
export function merge(s: Step, nodes: Map<string, TNode>, columns: string[], rows: (string | null)[][]): TNode[] {
  const added: TNode[] = [];
  for (const r of rows) {
    const values = Object.fromEntries(columns.map((c, i) => [c, r[i]]));
    const key = keyOfValues(s.table, values);
    const id = nodeId(s.table, key, values);
    const from = sourceOf(s, nodes, values);
    const via = from && s.edge ? [{ from, edge: s.edge }] : [];
    const known = nodes.get(id);
    if (known) {
      if (from && s.edge && !known.via.some((v) => v.from === from && v.edge.fk.name === s.edge!.fk.name)) known.via.push(via[0]);
      continue;
    }
    const n: TNode = { id, table: s.table, key, values, depth: s.depth, role: s.role, via };
    // A row in a table already on its own path (a cycle) is shown, not explored.
    if (n.role === "owned" && from && pathTables(nodes, nodes.get(from)!).has(n.table.id)) n.role = "related";
    nodes.set(id, n);
    added.push(n);
  }
  return added;
}

/** Referenced keys an up step found no row for. */
export function missingParents(s: Step, nodes: Map<string, TNode>, keys: string[][]): number {
  if (!s.edge || s.edge.dir !== "up") return 0;
  const have = new Set([...nodes.values()].filter((n) => n.table.id === s.table.id).map((n) => JSON.stringify(s.edge!.fk.refColumns.map((c) => n.values[c]))));
  return keys.filter((k) => !have.has(JSON.stringify(k))).length;
}

/* Paths ---------------------------------------------------------------------------------------- */
export interface Hop {
  from: TNode;
  to: TNode;
  edge: Edge;
  /** Columns on each side, in constraint order. */
  fromCols: string[];
  toCols: string[];
}

/** The shown path from the selected record to `n`, root first. */
export function pathTo(nodes: Map<string, TNode>, n: TNode): Hop[] {
  const hops: Hop[] = [];
  const seen = new Set<string>();
  let at = n;
  while (at.via.length && !seen.has(at.id)) {
    seen.add(at.id);
    const v = at.via[0];
    const from = nodes.get(v.from);
    if (!from) break;
    const { fk, dir } = v.edge;
    hops.unshift(dir === "down" ? { from, to: at, edge: v.edge, fromCols: fk.refColumns, toCols: fk.columns } : { from, to: at, edge: v.edge, fromCols: fk.columns, toCols: fk.refColumns });
    at = from;
  }
  return hops;
}

const colText = (t: Table, cols: string[]) => (cols.length === 1 ? `${t.name}.${cols[0]}` : `${t.name}.(${cols.join(", ")})`);

/** users.id → applications.user_id → payments.application_id. A hop that leaves a record by its primary key continues
 * the chain (the key is implied); one that leaves by another column restarts it after a comma, so no column is hidden. */
export function pathText(hops: Hop[]): string {
  if (!hops.length) return "";
  let s = colText(hops[0].from.table, hops[0].fromCols);
  hops.forEach((h, i) => {
    if (i > 0) {
      const t = h.from.table;
      const byKey = t.pk.length === h.fromCols.length && t.pk.every((c) => h.fromCols.includes(c));
      if (!byKey) s += `, ${colText(t, h.fromCols)}`;
    }
    s += ` → ${colText(h.to.table, h.toCols)}`;
  });
  return s;
}

/* Time ----------------------------------------------------------------------------------------- *
 * A value with a zone is an instant: its order against any other instant is known. A timestamp without a zone
 * (PostgreSQL timestamp, MySQL DATETIME) is a clock reading in a zone the database did not record: it is some
 * instant between 14 hours before and 12 hours after the same clock reading in UTC. A DATE is a whole day, with
 * the same uncertainty at both ends. Unless the user names the zone those values were written in, they are placed
 * by their clock reading and marked wherever an instant falls inside their possible range, so the timeline never
 * shows a guessed order as a known one. The stored text is never changed; only where an event sits is.
 */
const HOUR = 3_600_000;
/** UTC offsets in use run from −12:00 to +14:00. */
const EARLIEST = -14 * HOUR;
const LATEST = 12 * HOUR;

export interface Placement {
  /** Where the event sits: its instant, or (unspecified zone) its clock reading read as UTC. */
  ms: number;
  /** Microseconds past `ms`, so fractional seconds beyond the millisecond still order. */
  us: number;
  /** The day it is grouped under: the instant's day in the zone times are shown in, or the stored date itself. */
  day: string;
  /** The instants it could be (equal to ms for an instant). */
  lo: number;
  hi: number;
  /** It is one known instant. */
  exact: boolean;
}
export type Placer = (raw: string, form: TEvent["form"]) => Placement | null;

const pad2 = (n: number) => String(n).padStart(2, "0");
const fmt = new Map<string, Intl.DateTimeFormat>();
/** Wall-clock fields of an instant in an IANA zone ("" for this Mac's). */
export function wallIn(ms: number, zone: string) {
  let f = fmt.get(zone);
  if (!f) fmt.set(zone, (f = new Intl.DateTimeFormat("en-US", { timeZone: zone || undefined, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })));
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second };
}
export const dayIn = (ms: number, zone: string) => {
  const w = wallIn(ms, zone);
  return `${String(w.y).padStart(4, "0")}-${pad2(w.mo)}-${pad2(w.d)}`;
};
/** Date.UTC for any year (Date.UTC reads 0–99 as 1900–1999). */
function utc(y: number, mo: number, d: number, h = 0, mi = 0, s = 0, ms = 0) {
  const t = new Date(Date.UTC(2000, mo - 1, d, h, mi, s, ms));
  t.setUTCFullYear(y);
  return t.getTime();
}
/** The instant a wall-clock reading names in an IANA zone. In a gap (clocks moved forward) it is the reading moved
 * forward by the gap; in an overlap (clocks moved back) the earlier of the two. */
export function wallToEpoch(wall: number, zone: string) {
  const offset = (t: number) => {
    const w = wallIn(t, zone);
    return utc(w.y, w.mo, w.d, w.h, w.mi, w.s) - Math.floor(t / 1000) * 1000;
  };
  const o1 = offset(wall - 12 * HOUR);
  const o2 = offset(wall + 12 * HOUR);
  const a = wall - o1;
  const b = wall - o2;
  // Prefer the earlier interpretation that is consistent; otherwise the gap case.
  if (offset(a) === o1) return a;
  if (offset(b) === o2) return b;
  return wall - Math.min(o1, o2);
}

const STAMP = /^(-?\d{4,})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?(\.\d+)?)?\s?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?)?$/;

/**
 * How stored times are placed. `shown`: the zone instants are grouped in (Settings timeZone: this Mac, UTC, or as the
 * server printed them). `noZone`: the IANA zone the user says timestamps without a zone were written in, or null.
 */
export function placer(shown: "local" | "utc" | "server", noZone: string | null, mac = ""): Placer {
  const showZone = shown === "utc" ? "UTC" : mac;
  return (raw, form) => {
    const m = STAMP.exec(raw.trim());
    if (!m) return null; // infinity, BC dates
    const [, ys, mos, ds, hs, mis, ss = "0", frac = "", zone = ""] = m;
    const [y, mo, d] = [+ys, +mos, +ds];
    if (y === 0 || mo === 0 || d === 0) return null; // MySQL's zero dates are no day at all
    const digits = (frac.slice(1) + "000000").slice(0, 6);
    const wall = utc(y, mo, d, hs ? +hs : 0, mis ? +mis : 0, +ss, +digits.slice(0, 3));
    const us = +digits.slice(3);
    const stored = `${ys}-${mos}-${ds}`;
    if (!Number.isFinite(wall)) return null;
    if (zone && form !== "date") {
      const z = zone === "Z" ? [0, 0, 0] : zone.slice(1).split(/:|(?<=^\d{2})(?=\d)/).map(Number);
      const off = (zone.startsWith("-") ? -1 : 1) * ((z[0] ?? 0) * 3600 + (z[1] ?? 0) * 60 + (z[2] ?? 0)) * 1000;
      const ms = wall - off;
      return { ms, us, day: shown === "server" ? stored : dayIn(ms, showZone), lo: ms, hi: ms, exact: true };
    }
    if (form === "date" || !hs) {
      if (noZone == null) return { ms: wall, us: 0, day: stored, lo: wall + EARLIEST, hi: wall + 24 * HOUR + LATEST, exact: false };
      const lo = wallToEpoch(wall, noZone);
      return { ms: lo, us: 0, day: stored, lo, hi: wallToEpoch(wall + 24 * HOUR, noZone), exact: false };
    }
    if (noZone == null) return { ms: wall, us, day: stored, lo: wall + EARLIEST, hi: wall + LATEST, exact: false };
    const ms = wallToEpoch(wall, noZone);
    return { ms, us, day: shown === "server" ? dayIn(ms, noZone) : dayIn(ms, showZone), lo: ms, hi: ms, exact: true };
  };
}

/* Ordering a handful of times from one row (the Browse inspector's Lifecycle) -------------------- *
 * Each time is placed as the timeline places it. Two times are comparable (a duration between them is meaningful)
 * when both are instants, or both are MySQL TIMESTAMPs printed in the same session zone. Otherwise their order is
 * known only when their possible ranges do not overlap; a time that is not an instant and could fall either side
 * of another it cannot be compared with is uncertain.
 */
export type TimeClass = "instant" | "server" | "local" | "date" | "none";
export interface Ordered<T> {
  item: T;
  raw: string;
  cls: TimeClass;
  p: Placement | null;
  uncertain: boolean;
}
const overlap = (a: Placement, b: Placement) => a.lo < b.hi && b.lo < a.hi;
export const comparableTimes = (a: Ordered<unknown>, b: Ordered<unknown>) => a.cls === b.cls && (a.cls === "instant" || a.cls === "server") && !!a.p && !!b.p;
/** The order of two neighbours is known: comparable, two calendar dates, or ranges that cannot overlap. */
export const orderKnown = (a: Ordered<unknown>, b: Ordered<unknown>) => comparableTimes(a, b) || (a.cls === "date" && b.cls === "date") || (!!a.p && !!b.p && !overlap(a.p, b.p));

export function orderTimes<T>(items: { item: T; raw: string; form: TEvent["form"] }[], place: Placer): Ordered<T>[] {
  const out = items.map(({ item, raw, form }): Ordered<T> => {
    const p = place(raw, form);
    const cls: TimeClass = !p ? "none" : form === "date" ? "date" : form === "local" ? "local" : p.exact ? "instant" : "server";
    return { item, raw, cls, p, uncertain: false };
  });
  out.sort((a, b) => (!a.p || !b.p ? (a.p ? -1 : b.p ? 1 : 0) : a.p.ms - b.p.ms || a.p.us - b.p.us) || a.raw.localeCompare(b.raw));
  for (const a of out) a.uncertain = a.cls !== "instant" && !!a.p && out.some((b) => b !== a && !!b.p && !comparableTimes(a, b) && !(a.cls === "date" && b.cls === "date") && overlap(a.p!, b.p!));
  return out;
}

/* Events --------------------------------------------------------------------------------------- */
export interface TEvent extends Placement {
  id: string;
  node: TNode;
  column: string;
  raw: string;
  /** date: DATE; local: a timestamp without a zone; zoned: one with. */
  form: "date" | "local" | "zoned";
  category: Category;
  title: string;
  /** An instant lies within the times this one could be: its place relative to that instant is not known. */
  uncertain: boolean;
  /** Another column of the same row held the same value and was folded into this event. */
  same: string[];
}

export interface Unplaced {
  node: TNode;
  column: string;
  raw: string;
}

/** MySQL's TIMESTAMP holds an instant; DATETIME does not. PostgreSQL says so in the type. */
export function formFor(engine: "postgres" | "mysql", type: string, kind: string): TEvent["form"] {
  if (kind === "date") return "date";
  const t = type.toLowerCase();
  if (engine === "mysql") return t.startsWith("timestamp") ? "zoned" : "local";
  return t.includes("with time zone") ? "zoned" : "local";
}

export function eventsOf(engine: "postgres" | "mysql", nodes: Iterable<TNode>, place: Placer): { events: TEvent[]; unplaced: Unplaced[]; attributes: string[] } {
  const events: TEvent[] = [];
  const unplaced: Unplaced[] = [];
  const attributes = new Set<string>();
  for (const n of nodes) {
    const mine: TEvent[] = [];
    for (const c of temporal(n.table)) {
      const raw = n.values[c.name];
      const m = meaning(c.name);
      if (!m) {
        attributes.add(`${n.table.name}.${c.name}`);
        continue;
      }
      if (raw == null) continue;
      const form = formFor(engine, c.type, c.kind);
      const p = place(raw, form);
      if (!p) {
        unplaced.push({ node: n, column: c.name, raw });
        continue;
      }
      mine.push({ ...p, id: `${n.id}\u0000${c.name}`, node: n, column: c.name, raw, form, category: m.category, title: `${cap(entityName(n.table))} ${m.phrase}`, uncertain: false, same: [] });
    }
    // A "last modified" time equal to the creation time says only that no later change is recorded: one event.
    const created = mine.find((e) => e.category === "created");
    for (const e of mine) {
      if (created && e !== created && e.category === "modified" && e.raw === created.raw) created.same.push(e.column);
      else events.push(e);
    }
  }
  events.sort(byTime);
  // Uncertain: an instant lies strictly inside the range an inexact event could be.
  const instants = events.filter((e) => e.exact).map((e) => e.ms);
  for (const e of events) {
    if (e.exact) continue;
    let lo = 0;
    let hi = instants.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (instants[mid] <= e.lo) lo = mid + 1;
      else hi = mid;
    }
    e.uncertain = lo < instants.length && instants[lo] < e.hi;
  }
  return { events, unplaced, attributes: [...attributes] };
}

const ROLE_ORDER: Record<Role, number> = { root: 0, owned: 1, related: 2, linked: 3, parent: 4 };
export function byTime(a: TEvent, b: TEvent) {
  // A date alone is the start of its day; ties keep the selected record first, then nearer records, then by name.
  return a.ms - b.ms || a.us - b.us || (a.form === "date" ? 0 : 1) - (b.form === "date" ? 0 : 1) || ROLE_ORDER[a.node.role] - ROLE_ORDER[b.node.role] || a.node.depth - b.node.depth || a.node.table.name.localeCompare(b.node.table.name) || a.column.localeCompare(b.column) || a.id.localeCompare(b.id);
}

/** Shared records (parents, the far side of a junction) are context: off the entity's own timeline unless asked for. */
export const shared = (n: TNode) => n.role === "parent" || n.role === "linked";

/* Coverage ------------------------------------------------------------------------------------- */
export type Coverage = "running" | "complete" | "partial";

export interface CoverageReport {
  state: Coverage;
  /** Short reasons the result is partial, most important first. */
  gaps: string[];
  /** Optional deeper or costly paths not taken (they do not make the result partial). */
  optional: number;
  /** Tables where a step stopped at its row limit: their counts are lower bounds. */
  capped: string[];
  /** Of those, tables whose rows read are an unordered sample (more matched than the server sorts). */
  unordered: string[];
}

const gapOf = (s: Step): string | null => {
  const where = s.edge ? `${s.edge.dir === "down" ? `${s.table.name}.${s.edge.fk.columns.join(", ")}` : `${s.edge.child.name}.${s.edge.fk.columns.join(", ")} → ${s.table.name}`}` : s.table.name;
  switch (s.status) {
    case "capped": {
      const n = s.found.toLocaleString("en-US");
      const of = matchedOf(s);
      if (!s.ordered) return `${where}: ${n} rows read of more than ${SORT_CAP.toLocaleString("en-US")}, in no reliable order, so another run may show different rows`;
      return of != null ? `${where}: the first ${n} of ${of.toLocaleString("en-US")} rows by primary key were read` : `${where}: the first ${n} rows by primary key were read; more exist`;
    }
    case "denied":
      return `${where}: this account may not read ${s.table.name}`;
    case "failed":
      return `${where}: failed (the error is listed under Paths read)`;
    case "timeout":
      return `${where}: timed out (Try again is listed under Paths read)`;
    case "cancelled":
      return `${where}: not read (canceled)`;
    case "budget":
      return `${where}: not read (the statement limit was reached)`;
    case "unavailable":
      return s.reason ?? `${where}: not visible`;
    default:
      return s.dropped ? `${where}: ${plural(s.dropped, "source record")} skipped` : null;
  }
};

/** Gaps that lost rows the plan meant to read come first; limits and costs next; what was never visible last. */
const SEVERITY: Partial<Record<StepStatus, number>> = { denied: 0, failed: 0, timeout: 0, cancelled: 1, budget: 1, capped: 2, available: 3, unavailable: 4 };

export function coverage(steps: Step[], running: boolean, unplaced: number): CoverageReport {
  const found: [number, string][] = [];
  for (const s of steps) {
    const g = gapOf(s);
    if (g) found.push([SEVERITY[s.status] ?? 3, g]);
    // A child table the default plan skipped as too costly is a gap too: its rows were not read.
    else if (s.status === "available" && s.edge?.dir === "down" && s.depth <= AUTO_DEPTH) found.push([3, `${s.table.name}.${s.edge.fk.columns.join(", ")}: not read (costly without an index)`]);
  }
  const gaps = found.sort((a, b) => a[0] - b[0]).map(([, g]) => g);
  if (unplaced) gaps.push(`${unplaced} stored time${unplaced === 1 ? "" : "s"} could not be placed on a timeline`);
  const optional = steps.filter((s) => s.status === "available").length;
  const capped = [...new Set(steps.filter((s) => s.status === "capped").map((s) => s.table.id))];
  const unordered = [...new Set(steps.filter((s) => s.status === "capped" && !s.ordered).map((s) => s.table.id))];
  return { state: running ? "running" : gaps.length ? "partial" : "complete", gaps, optional, capped, unordered };
}

/* Journey summary ------------------------------------------------------------------------------ */
/** A grouping day ("2025-10-12") as the Mac's region writes it: "October 12, 2025", with the weekday when asked. A day is
 *  a calendar date, not an instant: it is formatted in UTC so that no zone moves it. */
export function longDay(day: string, withYear = true, withWeekday = false) {
  const [y, m, d] = day.split("-").map(Number);
  const o: Intl.DateTimeFormatOptions = { month: "long", day: "numeric", timeZone: "UTC" };
  if (withWeekday) o.weekday = "long";
  if (withYear) o.year = "numeric";
  return dayDate(utc(y, m, d), o);
}
function dayGap(a: string, b: string) {
  const t = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
  return Math.round((t(b) - t(a)) / 86_400_000);
}

/** How a column's phrase reads after "was": a past participle ("submitted", "checked in"), or null when it is not
 * one ("last login", "expires"), in which case the sentence names the column instead of guessing a verb. */
function participle(m: Meaning): string | null {
  if (m.category === "scheduled" || m.category === "other" || m.category === "activity") return null;
  const p = m.phrase.replace(/^record /, "");
  return /^(last )?[a-z]+(ed|paid|done|sent|seen|begun)( (in|out|up|on|off))?$/.test(p) || p === "last modified" ? p : null;
}

/** Phrases that read in the active voice: "a member joined", not "was joined". */
const ACTIVE = /^(joined|registered|enrolled|attended|checked (in|out)|logged (in|out)|signed (in|up))$/;

/** "an application", "3 applications", "an attendance record". */
function some(n: number, name: string) {
  if (/(ance|ence|ing|data|info|history)$/.test(name)) name += " record";
  if (n === 1) return `${/^[aeiou]/.test(name) ? "an" : "a"} ${name}`;
  return `${n} ${/(s|x|ch|sh)$/.test(name) ? name + "es" : /[^aeiou]y$/.test(name) ? name.slice(0, -1) + "ies" : name + "s"}`;
}

/**
 * A few sentences that say only what the rows say, in order: the record's own times, then, for each related table,
 * the first thing its rows record. "Created" says a row was created, nothing more; a status is never an event.
 */
export function summarize(root: TNode, events: TEvent[], report: CoverageReport, maxSentences = 6): string[] {
  const out: string[] = [];
  const own = events.filter((e) => !shared(e.node));
  if (!own.length) return report.state === "partial" ? ["No dated rows were found in what could be read. Coverage is partial, so this is not evidence that nothing happened."] : ["No dated rows were found for this record or the rows that point at it."];
  const rootName = entityName(root.table);
  // One group per own time of the record, and one per related table (its records counted, its first named event shown).
  const groups: { e: TEvent; n: number }[] = [];
  const at = new Map<string, { e: TEvent; n: number; ids: Set<string> }>();
  for (const e of own) {
    const k = e.node.role === "root" ? `root\u0000${e.column}` : `${e.node.table.id}\u0000${e.node.role}`;
    const g = at.get(k);
    if (!g) {
      const ng = { e, n: 1, ids: new Set([e.node.id]) };
      at.set(k, ng);
      groups.push(ng);
    } else {
      g.ids.add(e.node.id);
      g.n = g.ids.size;
      // A time whose name says what it marks reads better than one that does not ("checked in" over "session_date").
      if (g.e.category === "other" && e.category !== "other") g.e = e;
    }
  }
  groups.sort((a, b) => byTime(a.e, b.e));
  let last: TEvent | null = null;
  const firstYear = groups[0].e.day.slice(0, 4);
  for (const { e, n } of groups.slice(0, maxSentences)) {
    const verb = participle(meaning(e.column)!);
    // "The same day" and "the following day" compare two days; they are only said when both times are instants.
    const relative = last && last.exact && e.exact;
    const date = `on ${longDay(e.day, e.day.slice(0, 4) !== firstYear || !last)}`;
    const when = (relative && last!.day === e.day ? "the same day" : relative && dayGap(last!.day, e.day) === 1 ? "the following day" : date) + (e.form === "local" && !e.exact ? " (clock time, zone not recorded)" : "");
    last = e;
    if (e.node.role === "root") {
      out.push(verb && !ACTIVE.test(verb) ? `This ${rootName} record was ${verb} ${when}.` : `This ${rootName} record has ${e.column} ${when}.`);
      continue;
    }
    const name = entityName(e.node.table);
    const rel = e.node.role === "related" ? `referencing this ${rootName}` : e.node.depth === 1 ? `linked to this ${rootName}` : `linked to this ${rootName} through its ${entityName(e.node.via[0]?.edge.parent ?? e.node.table)}`;
    // Rows past a step's limit were not read: the earliest read is not claimed to be the earliest there is.
    const capped = report.capped.includes(e.node.table.id);
    const does = verb ? `${ACTIVE.test(verb) ? "" : "was "}${verb} ${when}` : `has ${e.column} ${when}`;
    if (capped) out.push(`Of the ${some(n, name)} ${rel} that were read${report.unordered.includes(e.node.table.id) ? " (an unordered sample)" : ""}, the earliest ${does}.`);
    else out.push(`${n === 1 ? cap(some(1, name)) : `The first of ${some(n, name)}`} ${rel} ${does}.`);
  }
  const rest = groups.length - Math.min(groups.length, maxSentences);
  if (rest > 0) out.push(`The timeline shows ${rest} more kind${rest === 1 ? "" : "s"} of event.`);
  const unsure = [...new Set(own.filter((e) => e.uncertain).map((e) => `${e.node.table.name}.${e.column}`))];
  if (unsure.length)
    out.push(`${unsure.slice(0, 3).join(", ")}${unsure.length > 3 ? ` and ${unsure.length - 3} more` : ""} ${unsure.length === 1 ? "carries" : "carry"} no time zone (a date, or a time stored without one), so ${unsure.length === 1 ? "its" : "their"} order against the other events is not certain.`);
  if (report.state === "partial") out.push("Coverage is partial: some related rows could not be read, so the timeline may be missing events.");
  return out;
}

/** Columns elsewhere named like a link to this table (users → notes.user_id, "UserId") with no foreign key behind
 * them. Never followed: the timeline uses declared relationships only, and says which ones it could not use. */
export function unlinked(db: Database, root: Table): string[] {
  const name = words(root.name);
  const want = [`${[...name.slice(0, -1), singular(name[name.length - 1] ?? "")].join("_")}_id`, `${name.join("_")}_id`];
  const out: string[] = [];
  for (const t of db.tables) {
    if (t.id === root.id) continue;
    const linked = new Set(t.foreignKeys.flatMap((f) => f.columns));
    for (const c of t.columns) if (!linked.has(c.name) && want.includes(words(c.name).join("_"))) out.push(`${t.name}.${c.name}`);
  }
  return out;
}
