// The one boundary between the UI and the Rust backend (src-tauri/src). Every live value enters here.
import { Channel, invoke } from "@tauri-apps/api/core";
import type { Comparison } from "../drift/types";

export type Engine = "postgres" | "mysql";
export type SslMode = "disable" | "prefer" | "require" | "verify-ca" | "verify-full";
/** Context for the UI; on Production it also gates agent writes (see allowWrite). */
export type Environment = "production" | "staging" | "local";

/** Non-sensitive settings, stored in the app config dir. The password lives in the macOS Keychain. */
export interface ConnConfig {
  id: string;
  name: string;
  engine: Engine;
  host: string;
  port: number;
  database: string; // PostgreSQL: initial database. MySQL: default schema (may be "")
  user: string;
  ssl: SslMode;
  sslRootCert: string | null; // path to a CA bundle for verify-ca / verify-full
  environment: Environment | null;
  /** Production only: coding agents (Loupe MCP) may be given Read & write on this connection. Off by default; the backend checks the stored value. Your own query transactions and cell editing never read it. */
  allowWrite: boolean;
}

export interface Session {
  id: string;
  serverVersion: string; // e.g. "PostgreSQL 16.4" / "MySQL 8.4.3"
  database: string; // the database this session is attached to
  databases: string[]; // PostgreSQL: databases on the server. MySQL: schemas the user can see
}

/** One database a server lists (see discoverDatabases). */
export interface FoundDatabase {
  name: string; // exactly as stored
  system: boolean; // PostgreSQL template, or MySQL's own schemas
  canConnect: boolean; // PostgreSQL: allows connections and the account holds CONNECT
}
export interface Discovered {
  databases: FoundDatabase[];
  via: string | null; // PostgreSQL: the database used to read the list
  limited: boolean; // MySQL: the server lists only databases this account holds privileges on
  serverVersion: string;
  ms: number;
}

/* Catalog ------------------------------------------------------------------ */
export interface ColumnMeta {
  name: string;
  type: string; // engine spelling: "numeric(5,1)", "attempt_status", "enum('a','b')", "bigint unsigned"
  category: "uuid" | "int" | "num" | "money" | "text" | "bool" | "time" | "date" | "json" | "enum" | "array" | "inet" | "binary" | "other";
  nullable: boolean;
  default: string | null;
  comment: string | null;
  enumValues: string[] | null; // the column's members, or its elements' for an array of an enum
  elem: ColumnMeta["category"] | null; // PostgreSQL arrays: the elements' category
}
export interface ForeignKeyMeta {
  name: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
  onDelete: string; // "NO ACTION" | "CASCADE" | ...
  onUpdate: string;
}
export interface IndexMeta {
  name: string;
  columns: string[]; // column names or expressions, in key order
  unique: boolean;
  primary: boolean;
  method: string; // btree, gin, BTREE, FULLTEXT ...
  predicate: string | null; // partial index WHERE
}
export interface ConstraintMeta {
  name: string;
  kind: "primary key" | "foreign key" | "unique" | "check" | "exclusion";
  definition: string;
}
export interface TableMeta {
  schema: string;
  name: string;
  kind: "table" | "view" | "materialized view" | "foreign table" | "partitioned table";
  comment: string | null;
  estimate: number | null; // planner/statistics estimate; null when the engine has none
  sizeBytes: number | null;
  primaryKey: string[]; // empty when the table has none
  columns: ColumnMeta[];
  foreignKeys: ForeignKeyMeta[];
  indexes: IndexMeta[];
  constraints: ConstraintMeta[];
}
export interface Catalog {
  schemas: string[];
  tables: TableMeta[];
}

/* Values ------------------------------------------------------------------ *
 * null → SQL NULL; boolean; number only when exact in a JS double (int ≤ 2^53, float);
 * string for everything else including numeric/decimal and big integers (exact text);
 * JSON columns → parsed JSON; arrays → JSON arrays of element values. Binary → "\\x…" hex. */
export type Value = null | boolean | number | string | Value[] | { [k: string]: unknown };

export interface ResultColumn {
  name: string;
  type: string; // engine type name of the result column
  category: ColumnMeta["category"];
  /** PostgreSQL only: the table column this result column was read from, when the server says so. */
  origin: { schema: string; table: string; column: string } | null;
}
export interface Rows {
  columns: ResultColumn[];
  rows: Value[][];
  ms: number; // server round trip, excluding decoding in the UI
  hasMore: boolean; // fetch_page: another page exists. run_query: more rows existed beyond `cap`
}

/** One relationship of a record to count: the rows of `schema.table` whose foreign key `constraint` equals `values`. */
export interface RefProbe {
  schema: string;
  table: string;
  constraint: string;
  /** The record's value of each referenced column, in the constraint's column order, as text; null when it has none. */
  values: (string | null)[];
}
export interface RefCount {
  schema: string;
  table: string;
  constraint: string;
  count: number; // at most `cap`
  capped: boolean; // more than `cap` rows reference the record
}
export interface RefCounts {
  cap: number;
  counts: RefCount[]; // one per probe, in order
  ms: number;
}

/** One Entity Timeline step: the rows of `schema.table` where `(by…)` equals one of `keys`, reading `columns` (as text),
 * in primary-key order, after the `after` cursor when continuing. */
export interface TimelineFetch {
  schema: string;
  table: string;
  by: string[];
  keys: string[][]; // at most 500, no NULL parts
  columns: string[];
  limit: number; // at most 5000
  after: string[] | null; // a previous result's `next`
}
export interface TimelineFetched {
  /** One text per requested column. A time with a zone ends in its offset or Z; DATETIME, timestamp and DATE carry none. */
  rows: (string | null)[][];
  capped: boolean; // more than `limit` rows matched after the cursor
  /** Rows matching the keys in all (cursor ignored), when at most 10,000; null when more or unknown. */
  total: number | null;
  /** The rows are the first by primary key. False: more than 10,000 matched (or no key), so another run may differ. */
  ordered: boolean;
  next: string[] | null; // cursor for the next page, when capped and ordered
  ms: number;
}

/* Browsing ------------------------------------------------------------------ */
export type FilterOp = "=" | "≠" | ">" | "<" | "contains" | "is null" | "is not null" | "in";
export interface Filter {
  column: string;
  path?: (string | number)[]; // reach into a JSON column
  op: FilterOp;
  value?: string;
  values?: string[]; // op "in"; at most 500
}
export interface PageRequest {
  schema: string;
  table: string;
  columns?: string[]; // default: all
  orderBy: { column: string; desc: boolean }[]; // backend appends the primary key as a tiebreaker
  filters: Filter[];
  /** A typed SQL condition (the filter bar), ANDed with `filters`. One expression: no `;`, no comments. */
  where?: string | null;
  offset: number;
  limit: number; // at most 1000
}

/** An execution plan as the server returned it: PostgreSQL's JSON or MySQL's TREE text (src/plan/ reads it). */
export interface Explained {
  format: "pg-json" | "mysql-tree";
  raw: string;
  /** The statement that ran, EXPLAIN included. */
  statement: string;
  /** The query was executed to measure it. */
  analyzed: boolean;
  ms: number;
}

export interface QueryResult extends Rows {
  command: string; // "SELECT", "SHOW", ... as reported by the server
  rowCount: number; // rows returned (or affected, for commands that report it)
  /** The row cap that applied: the default limit when the statement has no top-level LIMIT, else the safety cap. */
  cap: number;
  /** The statement has its own top-level LIMIT / FETCH FIRST. */
  explicitLimit: boolean;
}

export interface DbError {
  /** busy: a statement refused because another one runs in the same query transaction (which stays open), or because
   *  every connection of the session's pool is running a statement. unknown: a write whose outcome could not be
   *  established (its COMMIT, or a MySQL schema change, sent with no answer): it may or may not have been applied. */
  kind: "db" | "timeout" | "cancelled" | "connection" | "keychain" | "input" | "conflict" | "busy" | "unknown";
  message: string;
  code: string | null; // SQLSTATE / MySQL error number
  position: number | null; // 1-based character offset into the SQL (PostgreSQL); for validate_where, into the fragment
  detail: string | null; // kind "conflict": JSON text of the value now in the database
  hint: string | null;
}

/** What a session's health check found (ping_session). A lost connection is a rejection (kind "connection"), not this. */
export interface Health {
  /** ok: the database answered. slow: it answered late, or kept answering statements while the check waited. busy: every
   *  connection runs a statement, so nothing was asked. unresponsive: nothing was answered for 20 s, though the server
   *  can be reached (which proves nothing about the database). */
  state: "ok" | "slow" | "busy" | "unresponsive";
  message: string | null;
}

/** Why a statement ran. User-initiated: query, browse, filter, count, edit, export. The rest are Loupe's own metadata reads. */
export type QueryOrigin = "query" | "write" | "browse" | "filter" | "count" | "edit" | "export" | "timeline" | "explore" | "record" | "titles" | "references" | "introspection" | "connect" | "validate" | "dashboard";

/** A query page's write transaction, held open by the backend (see src-tauri/src/tx.rs). */
export interface TxOpened {
  txId: string;
  isolation: string; // "read committed", "repeatable read", ...
  idleMs: number; // rolled back after this long with nothing running
}
export interface TxResult extends QueryResult {
  /** Rows the statement changed, as the server counted them; 0 for a read. */
  affected: number;
  write: boolean;
  /** MySQL SET @name = …: set user variables for the rest of the transaction; Roll Back does not undo them. */
  vars: boolean;
  /** PostgreSQL CREATE TEMP TABLE: a table for the rest of the transaction, gone on Commit or Roll Back. */
  temp: boolean;
  /** USE or a session setting: lasts until the transaction ends, on its own connection. */
  session: boolean;
  /** A PostgreSQL schema change, which Roll Back undoes. */
  schema: boolean;
  /** For a write: whose rows `affected` counts, its target as the server resolved it in the transaction. "unknown" (a WITH,
   *  or a target that could not be resolved) is counted as persistent. null for anything else. */
  target: "persistent" | "temporary" | "unknown" | null;
  /** Why it may change rows `affected` leaves out (PostgreSQL: a trigger, rule, cascade, view or function; MySQL: foreign-key
   *  actions, or a catalog that cannot rule them out). The count is then a lower bound. */
  beyond: string | null;
}
/** Event "tx-ended": every way a transaction ends. "unknown": a commit whose answer never came back. */
export interface TxEnded {
  txId: string;
  connId: string;
  outcome: "committed" | "rolled back" | "unknown";
  reason: "commit" | "user" | "closed" | "disconnected" | "quit" | "idle" | "connection" | "error" | "cancelled";
  message: string;
}
export const INTERNAL_ORIGINS: QueryOrigin[] = ["record", "titles", "references", "introspection", "connect", "validate", "dashboard"];

/* Running ------------------------------------------------------------------------ */
/** What the transaction route makes of one statement (the rules tx_exec applies again; on MySQL, read from the server's metadata). Its own outer BEGIN and
 *  COMMIT come back as `boundary`, handled by Loupe and never sent. `vars`: a MySQL SET @name = …, and `temp`: a PostgreSQL CREATE TEMP TABLE, which need the
 *  transaction's session but change no data. `outside`: before the script's own BEGIN or after its COMMIT, run in the same transaction all the same. */
export interface WriteCheck {
  write: boolean;
  vars: boolean;
  temp: boolean;
  session: boolean;
  schema: boolean;
  refused: string | null;
  risk: string | null;
  boundary: "begin" | "commit" | null;
  outside: "before" | "after" | null;
}
/** How a Run goes. read: read-only, on shared connections. transaction: in the page's transaction, which waits for Commit or Roll Back. script: as written,
 *  on a connection of its own, with the SQL's own commits (`why` says why Loupe's transaction cannot hold it). commit / rollback: the run is only COMMIT or
 *  ROLLBACK, and ends the page's open transaction. refused: nothing runs (`why` says why). */
export interface RunPlan {
  route: "read" | "transaction" | "script" | "commit" | "rollback" | "refused";
  checks: WriteCheck[];
  why: { reason: string; statements: number[] }[];
  review: ScriptReview | null;
}
/** See src-tauri/src/script.rs. */
export type ScriptEffect = "read" | "session" | "change" | "control";
/** Whether a change was kept, as far as is known: pending while its transaction is open. */
export type ScriptFate = "pending" | "committed" | "rolledBack" | "unknown";
/** What a script does to its transactions, from its statements alone (nothing is sent). */
export interface ScriptReview {
  effects: ScriptEffect[];
  changes: number;
  /** Changes that commit as they run, outside any transaction (MySQL DDL included). */
  autocommit: number[];
  /** Each transaction: the statement it begins at, and the one that ends it (null: the script ends inside it). */
  blocks: [number, number | null][];
  /** MySQL statements that commit an open transaction implicitly. */
  implicit: number[];
  /** Statements whose effect on the transaction only the server knows (CALL, EXECUTE of SQL built at run time). */
  unsure: number[];
  rollbacks: number[];
  /** Statements that remove data outright: DROP of a table, database or column, TRUNCATE, DELETE or UPDATE of every row. */
  destructive: number[];
  /** The databases the script names (USE, `db`.`table`, the default database for tables named without one). */
  targets: string[];
  /** Statements whose tables the server decides as they run: a CALL, an EXECUTE of SQL built at run time. */
  dynamic: number[];
  database: string;
  /** Why it cannot run now. */
  blocked: string | null;
}
export interface ScriptStep {
  /** Its place in the run (an update carries only the statements that changed; the last one all of them). */
  i: number;
  n: number;
  effect: ScriptEffect;
  /** unknown: sent, and no answer came. */
  status: "pending" | "running" | "ok" | "failed" | "cancelled" | "unknown" | "skipped";
  fate: ScriptFate | null;
  ms: number | null;
  note: string | null;
  error: DbError | null;
}
export interface ScriptUpdate {
  steps: ScriptStep[];
  /** The statement whose result this update carries (sent once, right after it ran). */
  at: number | null;
  result: QueryResult | null;
  /** A transaction is open now. */
  open: boolean;
  done: boolean;
  summary: string;
}
/** A script run as History keeps it: each statement's shape (values masked) and outcome. kind "migration": Loupe 0.14's Migration Runner. */
export interface ScriptRecord {
  id: string;
  kind: "script" | "migration";
  connId: string;
  connName: string;
  environment: Environment | null;
  engine: Engine;
  database: string;
  targets: string[];
  startedAt: number;
  finishedAt: number | null;
  /** interrupted: Loupe stopped while it ran. */
  state: "running" | "finished" | "interrupted";
  summary: string;
  steps: { n: number; shape: string; effect: ScriptEffect | null; status: ScriptStep["status"]; fate: ScriptFate | null; ms: number | null; note: string | null; error: string | null; code: string | null }[];
}
/** A run as History lists it: without its statements (scriptRunRecord reads them). */
export type ScriptRunHead = Omit<ScriptRecord, "steps" | "engine" | "database" | "targets"> & {
  count: number;
  /** bad: a statement failed or was cancelled; unknown: one got no answer, or a change's outcome is unknown. */
  outcome: "ok" | "bad" | "unknown" | "interrupted";
};

/* Explore column ------------------------------------------------------------ */
/** One column of a table, read over the rows the Browse filter matches (see src-tauri/src/explore.rs). */
export interface ExploreAsk {
  schema: string;
  table: string;
  column: string;
  cond: string | null;
  /** At most this many matching rows are read; null: all of them. */
  sample: number | null;
}
export interface Freq {
  value: string | null;
  n: number;
}
export interface Explored {
  shape: "number" | "time" | "bool" | "json" | "category" | "opaque";
  rows: number;
  /** The read stopped at the sample size: more rows may match. */
  sampled: boolean;
  sample: number | null;
  /** The order a sample's rows were taken in: the primary key's columns (empty: the server's own). */
  sampleOrder: string[];
  nulls: number;
  /** Distinct values among the rows read. */
  distinct: number;
  min: string | null;
  max: string | null;
  avg: string | null;
  top: Freq[];
  bins: { n: number; lo: string; hi: string }[];
  spread: { q1: string | null; median: string | null; q3: string | null; outliers: number; lowFence: string | null; highFence: string | null } | null;
  jsonTypes: Freq[];
  jsonKeys: Freq[];
  ms: number;
}

/* Activity ------------------------------------------------------------------ */
/** One server session as src-tauri/src/activity.rs reads it. */
export interface ActivitySession {
  id: string;
  db: string;
  user: string;
  app: string;
  client: string;
  /** active, idle, idle in transaction, idle in transaction (aborted), hidden, or the server's own word. */
  state: string;
  kind: "client" | "autovacuum" | "parallel" | "replication" | "background";
  /** Its details are not visible to this account. */
  hidden: boolean;
  queryMs: number | null;
  xactMs: number | null;
  stateMs: number | null;
  wait: string | null;
  lockWait: boolean;
  sql: string | null;
  /** `sql` runs now; otherwise it is the last statement the session ran. */
  sqlRunning: boolean;
}
/** One session waiting for another: real conflicts only. */
export interface ActivityWait {
  waiter: string;
  blocker: string;
  kind: "row" | "table" | "metadata" | "transaction" | "advisory" | "other";
  object: string | null;
  mode: string | null;
  waitMs: number | null;
}
export interface ActivitySnapshot {
  engine: Engine;
  /** server: every session in detail. limited: every session, details only for some. own: only this account's. */
  scope: "server" | "limited" | "own";
  user: string;
  notes: string[];
  locks: boolean;
  transactions: boolean;
  total: number;
  sessions: ActivitySession[];
  waits: ActivityWait[];
  ms: number;
}

/* Dashboards ---------------------------------------------------------------- */
/** One bound value of a dashboard query. value null: SQL NULL (an unset optional variable). */
export interface DashParam {
  name: string;
  kind: "text" | "number" | "bool" | "date" | "timestamp";
  value: string | null;
}
export interface DashRequest {
  sql: string;
  params: DashParam[];
  purpose: "widget" | "options";
  /** widget: fewer rows than the 10,000 cap. options: the dropdown's maximum (default 100, at most 1,000). */
  limit: number | null;
}
export interface DashResult {
  columns: ResultColumn[];
  rows: Value[][];
  ms: number;
  truncated: boolean;
  cap: number;
}

/* Query history (SQLite in the app config dir, written off the query path) ---- */
export interface HistoryEntry {
  id: number;
  at: number; // ms since epoch, when the statement started
  connId: string;
  connName: string;
  environment: Environment | null;
  engine: Engine;
  database: string;
  sql: string; // as executed; edits keep $1/? placeholders, with values in params
  params: Value[] | null;
  origin: QueryOrigin;
  internal: boolean;
  ms: number;
  ok: boolean;
  error: string | null;
  errorCode: string | null;
  rows: number | null; // rows returned
  affected: number | null; // rows changed
}
/** Saved query entries as the backend keeps them (src-tauri/src/queries.rs). `saved` is unchecked: see data/queries.ts. */
export interface QueriesLoaded {
  entries: { key: string; saved: unknown }[];
  unreadable: string[];
}

export interface HistoryQuery {
  search?: string | null; // substring of the SQL, case-insensitive
  connId?: string | null;
  origins?: QueryOrigin[] | null;
  status?: "ok" | "error" | null;
  includeInternal?: boolean; // default false
  beforeId?: number | null; // paging: entries older than this id
  limit?: number; // default 200, at most 1000
}

/* Editing: one cell of one row, by primary key, confirmed by the user --------- */
export interface EditRequest {
  schema: string;
  table: string;
  key: { column: string; value: Value }[]; // every primary-key column, values exactly as loaded
  column: string;
  original: Value; // the value as loaded; a different value in the database is a conflict
  /** New value as text for the column's type (JSON as JSON text, bool "true"/"false"), or null for NULL. */
  proposed: string | null;
}
export interface EditPreview {
  sql: string; // the parameterized UPDATE that will run
  params: Value[];
  matches: number; // rows the key selects now; must be 1
  current: Value; // the column's value in the database now
  conflict: boolean; // current differs from original
}
export interface EditResult {
  affected: number;
  value: Value; // the column's value after the update, read back in the same transaction
  ms: number;
}

/* Copy and export --------------------------------------------------------- */
export type ExportFormat = "csv" | "tsv" | "json" | "jsonl";
/** page: offset/limit ignored. sql: `database` is the one it ran in when that is not the connection's own. */
export type ExportSource = { kind: "sql"; sql: string; database?: string } | { kind: "page"; req: PageRequest };
export interface ExportSummary {
  path: string;
  rows: number;
  bytes: number;
  ms: number;
}
/** Event "export-progress", about every 250 ms while an export runs. */
export interface ExportProgress {
  requestId: string;
  rows: number;
  bytes: number;
}
/** Event "session-lost": a connection's server went away or the network failed. */
export interface SessionLost {
  id: string;
  message: string;
}

export const isDbError = (e: unknown): e is DbError => !!e && typeof e === "object" && "kind" in e && "message" in e;

/** One connection in a Tabularis export. Passwords never leave the backend; only whether one exists. */
export interface ImportCandidate {
  key: string;
  sourceName: string;
  name: string;
  driver: string;
  engine: Engine | null;
  host: string;
  port: number | null;
  database: string;
  user: string;
  ssl: SslMode | null;
  sslRootCert: string | null;
  environment: Environment | null; // from Tabularis; null when it had none we recognise
  group: string | null;
  hasPassword: boolean;
  status: "new" | "existing" | "duplicate" | "unsupported";
  matches: string | null;
  blockers: string[];
  notes: string[];
}

export interface ImportPreview {
  file: string;
  candidates: ImportCandidate[];
}

export interface ImportOutcome {
  key: string;
  name: string;
  result: "imported" | "skipped" | "failed";
  message: string;
  id: string | null;
}

/* Loupe MCP (src-tauri/src/mcp) -------------------------------------------------------------------------------- */
/** What agents may do on one connection. Not in `permissions`: off. */
export type AiPermission = "off" | "read" | "write";
export interface AiEnvLimits {
  timeoutS: number;
  maxRows: number;
  maxKb: number;
}
export interface AiLimits {
  standard: AiEnvLimits;
  /** Stricter limits for connections labelled Production. */
  production: AiEnvLimits;
  concurrent: number;
  perClient: number;
  maxTables: number;
  /** Exports to files (execute_query output), on every connection that allows them but Production. */
  export: AiExportLimits;
  /** Exports from Production connections: never above `AiState.productionExportCeiling`, so they can only be lowered. */
  productionExport: AiExportLimits;
}
export interface AiExportLimits {
  timeoutS: number;
  maxRows: number;
  maxMb: number;
}
export interface AiState {
  enabled: boolean;
  /** The socket is listening. */
  running: boolean;
  socket: string;
  /** The bridge agents launch: this app's own executable. */
  bridge: string;
  sessions: number;
  permissions: Record<string, Exclude<AiPermission, "off">>;
  /** “Allow agents to manage dashboards” of the connections they can reach. Never grants database writes. */
  dashboards: boolean;
  /** “Allow agents to export results to files”; `productionExports` adds Production connections (only with `exports`). */
  exports: boolean;
  productionExports: boolean;
  limits: AiLimits;
  /** The most a Production export may take, fixed in Loupe: neither Settings nor mcp.json goes above it. */
  productionExportCeiling: AiExportLimits;
  retentionDays: number;
  /** Why AI access was turned off at launch (its stored permissions could not be trusted), if it was. */
  notice: string | null;
}
export type AiClientKind = "claude-code" | "opencode" | "omp";
export interface AiClient {
  kind: AiClientKind;
  label: string;
  installed: boolean;
  configPath: string;
  /** missing: no "loupe" entry; current: Loupe's entry for this client; outdated: Loupe's entry with an old path or identity; foreign: another server named "loupe"; unreadable: the file is not JSON. */
  configured: "missing" | "current" | "outdated" | "foreign" | "unreadable";
  /** Set up in Loupe: an identity whose secret is in the Keychain. */
  clientId: string | null;
  createdAt: number | null;
  connected: number;
  snippet: string | null;
  reconnect: string;
  note: string | null;
}
export interface AiLiveSession {
  id: string;
  clientId: string;
  client: string;
  /** The process that started the bridge, as macOS reports it. */
  launcher: string;
  pid: number;
  started: number;
}
export interface AiLiveQuery {
  id: string;
  sessionId: string;
  client: string;
  connId: string;
  connName: string;
  environment: Environment | null;
  tool: string;
  operation: string;
  sql: string | null;
  write: boolean;
  started: number;
}
/** unknown: a write whose outcome could not be established. */
export type AiStatus = "ok" | "error" | "blocked" | "cancelled" | "unknown";
export interface AiActivity {
  id: number;
  at: number;
  clientId: string;
  clientName: string;
  /** The executable that started the agent's bridge, as macOS reports it; null for entries before 0.15.5. */
  launcher: string | null;
  sessionId: string;
  connId: string | null;
  connName: string | null;
  environment: Environment | null;
  tool: string;
  operation: string;
  sql: string | null;
  ms: number;
  rows: number | null;
  affected: number | null;
  status: AiStatus;
  message: string | null;
}
export interface AiActivityQuery {
  search?: string;
  clientId?: string;
  connId?: string;
  status?: AiStatus;
  tool?: string;
  beforeId?: number;
  limit?: number;
}

function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!("__TAURI_INTERNALS__" in window)) {
    const err: DbError = { kind: "connection", message: "Database access needs the desktop app. Run it with `npm run tauri dev`.", code: null, position: null, detail: null, hint: null };
    return Promise.reject(err);
  }
  return invoke<T>(cmd, args).catch((e) => Promise.reject(isDbError(e) ? e : { kind: "db", message: String(e), code: null, position: null, detail: null, hint: null }));
}

/**
 * A command whose rows come as JSON chunks on a channel, not in its answer: the webview parses each chunk in a task
 * of its own, never one parse of the whole result. The answer says how many chunks there were; channel messages can
 * land after it, so the rows are complete once that many have arrived. Nothing is shown before then.
 */
function streamed<T extends Rows>(cmd: string, args: Record<string, unknown>): Promise<T> {
  if (!("__TAURI_INTERNALS__" in window)) return call<T>(cmd, args);
  const chunks: unknown[][][] = [];
  let want = -1;
  let complete = () => {};
  const all = new Promise<void>((resolve) => (complete = resolve));
  const onRows = new Channel<unknown[][]>((rows) => {
    chunks.push(rows);
    if (chunks.length === want) complete();
  });
  return call<T & { chunks: number }>(cmd, { ...args, onRows }).then(async ({ chunks: n, ...r }) => {
    want = n;
    if (chunks.length < n) await all;
    return (n ? { ...r, rows: chunks.flat() } : r) as unknown as T;
  });
}

export const api = {
  /** The Mac's region format, for dates and times in the interface. */
  regionFormat: () => call<{ locale: string | null; force24: boolean; force12: boolean }>("region_format"),
  listConnections: () => call<ConnConfig[]>("list_connections"),
  /** password: null keeps the stored one; "" removes it. */
  saveConnection: (config: ConnConfig, password: string | null) => call<ConnConfig>("save_connection", { config, password }),
  deleteConnection: (id: string) => call<void>("delete_connection", { id }),
  /** password: null reads the Keychain. */
  testConnection: (config: ConnConfig, password: string | null) => call<{ serverVersion: string; ms: number }>("test_connection", { config, password }),
  /** The databases the server shows this account, via one temporary metadata-only connection with these settings. password: null uses a saved connection's own. Nothing is saved; no session changes. */
  discoverDatabases: (config: ConnConfig, password: string | null, requestId: string) => call<Discovered>("discover_databases", { config, password, requestId }),
  cancelDiscovery: (requestId: string) => call<boolean>("cancel_discovery", { requestId }),
  /** database: null uses the configured one. password: null reads the Keychain. */
  connect: (id: string, database: string | null, password: string | null) => call<Session>("connect", { id, database, password }),
  disconnect: (id: string) => call<void>("disconnect", { id }),
  /** database: another database of the connection than its own (its session opens on first use); absent: the connection's own. */
  introspect: (id: string, database?: string | null) => call<Catalog>("introspect", { id, database }),
  /** One table's size on disk; PostgreSQL catalogs leave sizes out (null when the relation has none). */
  tableSize: (id: string, schema: string, table: string) => call<number | null>("table_size", { id, schema, table }),
  fetchPage: (id: string, req: PageRequest, requestId: string, timeoutMs: number, origin: QueryOrigin = "browse") => call<Rows>("fetch_page", { id, req, requestId, timeoutMs, origin }),
  /** Exact count, or cap+1 when there are more than cap rows. */
  countRows: (id: string, schema: string, table: string, filters: Filter[], where: string | null, cap: number | null, requestId: string, timeoutMs: number) =>
    call<number>("count_rows", { id, schema, table, filters, where, cap, requestId, timeoutMs }),
  /** rowLimit applies when the statement has no top-level LIMIT; otherwise the backend's safety cap applies. database: as for introspect. */
  runQuery: (id: string, sql: string, requestId: string, timeoutMs: number, rowLimit: number, origin: QueryOrigin = "query", database?: string | null) =>
    streamed<QueryResult>("run_query", { id, sql, requestId, timeoutMs, rowLimit, origin, database }),
  /** The plan of one statement. analyze executes it (read statements only, read-only and rolled back), on any environment. */
  explainQuery: (id: string, sql: string, analyze: boolean, requestId: string, timeoutMs: number, database?: string | null) =>
    call<Explained>("explain_query", { id, sql, analyze, requestId, timeoutMs, database }),
  /** How one Run goes, decided by the backend before anything is sent (src-tauri/src/lib.rs run_plan). `statements`: [number, sql] as the editor numbers them;
   *  `directives`: the numbers of MySQL DELIMITER lines. `open`: statements in the page's open transaction `txId`. `force`: a read that turned out to write. */
  runPlan: (id: string, statements: [number, string][], directives: number[], database: string | null | undefined, open: number | null, txId: string | null, force: boolean) =>
    call<RunPlan>("run_plan", { id, statements, directives, database, open, txId, force }),
  /** Begin a query page's write transaction on a connection of its own. What it may change is up to the database account's privileges. */
  txOpen: (id: string, idleMs: number, database?: string | null) => call<TxOpened>("tx_open", { id, idleMs, database }),
  /** One statement inside the transaction. Any failure rolls the whole transaction back and emits "tx-ended". */
  txExec: (id: string, txId: string, sql: string, requestId: string, timeoutMs: number, rowLimit: number) =>
    streamed<TxResult>("tx_exec", { id, txId, sql, requestId, timeoutMs, rowLimit }),
  txCommit: (id: string, txId: string) => call<TxEnded>("tx_commit", { id, txId }),
  /** closed: the query tab holding it was closed (worded so in the history and the toast). Answers how the transaction ended (rolled back, or not committed when the server did not confirm the rollback); null when it had already ended. */
  txRollback: (txId: string, closed = false) => call<TxEnded | null>("tx_rollback", { txId, closed }),
  /** Run SQL as written (run plan "script"), in order, on a connection of its own, with the database's own transactions; cancel(runId) stops it. */
  scriptRun: (id: string, database: string | null | undefined, statements: [number, string][], runId: string, rowLimit: number, onProgress: (u: ScriptUpdate) => void) =>
    call<ScriptUpdate>("script_run", { id, database, statements, runId, rowLimit, onStep: new Channel<ScriptUpdate>(onProgress) }),
  /** Script runs History keeps, newest first: the newest `limit` of a connection (or all) whose summary or a statement contains `search`. */
  scriptRuns: (connId: string | null, search: string, limit: number) => call<ScriptRunHead[]>("script_runs", { connId, search: search || null, limit }),
  /** One kept run with its statements; null once it is no longer kept. */
  scriptRunRecord: (id: string) => call<ScriptRecord | null>("script_run_record", { id }),
  /** Checks a filter-bar condition against the table without running it; rejects with position into `where`. */
  validateWhere: (id: string, schema: string, table: string, where: string) => call<void>("validate_where", { id, schema, table, where }),
  cancel: (requestId: string) => call<boolean>("cancel", { requestId }),
  /** Schema names on a connection (metadata only). */
  driftSchemas: (id: string, requestId: string) => call<string[]>("drift_schemas", { id, requestId }),
  /** Snapshot both connections' metadata and diff them, source → target. Never changes anything. Progress: "drift-progress" events. */
  compareSchemas: (source: string, target: string, pairs: [string, string][], requestId: string, timeoutMs: number) =>
    call<Comparison>("compare_schemas", { source, target, pairs, requestId, timeoutMs }),
  cancelComparison: (requestId: string) => call<boolean>("cancel_comparison", { requestId }),
  pingSession: (id: string) => call<Health>("ping_session", { id }),
  /** Native file picker; null when cancelled. */
  pickImportFile: () => call<string | null>("pick_import_file"),
  /** Native picker for a connection's CA certificate; null when cancelled. Only a file chosen here (or already saved in a connection) is accepted as sslRootCert. */
  pickCaFile: () => call<string | null>("pick_ca_file"),
  /** Every saved query entry (one per connection/database), and files that could not be read (kept aside). */
  queriesLoad: () => call<QueriesLoaded>("queries_load"),
  /** Saves one connection/database's queries (`saved`: the entry as JSON text), atomically. */
  queriesSave: (key: string, saved: string) => call<void>("queries_save", { key, saved }),
  previewImport: (path: string) => call<ImportPreview>("preview_import", { path }),
  /** Imports the selected keys; returns an outcome for every connection in the file. environments: chosen per key, overriding the export's. */
  importConnections: (path: string, keys: string[], environments: Record<string, Environment>) => call<ImportOutcome[]>("import_connections", { path, keys, environments }),

  historyList: (query: HistoryQuery) => call<HistoryEntry[]>("history_list", { query }),
  /** beforeMs null: everything. */
  historyClear: (beforeMs: number | null) => call<number>("history_clear", { beforeMs }),
  historyConfigure: (retentionDays: number, maxEntries: number) => call<void>("history_configure", { retentionDays, maxEntries }),

  previewEdit: (id: string, edit: EditRequest) => call<EditPreview>("preview_edit", { id, edit }),
  applyEdit: (id: string, edit: EditRequest, requestId: string) => call<EditResult>("apply_edit", { id, edit, requestId }),

  /** Native save dialog; null when cancelled. */
  pickSavePath: (suggestedName: string, format: ExportFormat) => call<string | null>("pick_save_path", { suggestedName, format }),
  /** Streams a whole result to disk (written to `path.partial`, renamed on success). Cancel with cancel(requestId). */
  exportResult: (id: string, source: ExportSource, format: ExportFormat, headers: boolean, path: string, requestId: string, timeoutMs: number) =>
    call<ExportSummary>("export_result", { id, source: source.kind === "sql" ? { kind: "sql", sql: source.sql } : source, format, headers, path, requestId, timeoutMs, database: source.kind === "sql" ? source.database : undefined }),
  saveText: (path: string, text: string) => call<void>("save_text", { path, text }),
  /** A dropped .sql file's name and text (UTF-8, at most 5 MB); rejects with the reason otherwise. Nothing runs. */
  readSqlFile: (path: string) => call<{ name: string; text: string }>("read_sql_file", { path }),
  revealPath: (path: string) => call<void>("reveal_path", { path }),
  /** Exact number of rows that reference one record, per relationship (at most 50), in one read-only statement with the values bound, each count stopping at `cap`. timeoutMs limits the whole call. Logged as "references". */
  countReferences: (id: string, probes: RefProbe[], requestId: string, timeoutMs: number) => call<RefCounts>("count_references", { id, probes, requestId, timeoutMs }),
  /** One Entity Timeline step, read-only, bounded by `limit`, values bound. Cancel with cancel(requestId). Logged as "timeline". */
  timelineFetch: (id: string, fetch: TimelineFetch, requestId: string, timeoutMs: number) => call<TimelineFetched>("timeline_fetch", { id, fetch, requestId, timeoutMs }),
  /** Explore one column, read-only, over a bounded sample unless `ask.sample` is null. Cancel with cancel(requestId). Logged as "explore". */
  exploreColumn: (id: string, ask: ExploreAsk, requestId: string, timeoutMs: number) => call<Explored>("explore_column", { id, ask, requestId, timeoutMs }),
  /** What the server is doing now: sessions and lock waits, read-only, bounded, never written to the history. Cancel with cancel(requestId). */
  activitySnapshot: (id: string, requestId: string, timeoutMs: number) => call<ActivitySnapshot>("activity_snapshot", { id, requestId, timeoutMs }),
  /** One dashboard widget or dropdown query: read-only, one statement, variables bound by the driver, bounded on the server. Cancel with cancel(requestId). */
  dashQuery: (id: string, req: DashRequest, requestId: string, timeoutMs: number) => call<DashResult>("dash_query", { id, req, requestId, timeoutMs }),
  /** Saved dashboard definitions (dashboards.json). The backend checks the revision a save is based on and answers with the stored copy. */
  dashboardsList: () => call<unknown[]>("dashboards_list"),
  dashboardsSave: (dashboard: unknown) => call<unknown>("dashboards_save", { dashboard }),
  dashboardsDelete: (id: string) => call<void>("dashboards_delete", { id }),

  aiState: () => call<AiState>("mcp_state"),
  aiSetEnabled: (on: boolean) => call<AiState>("mcp_set_enabled", { on }),
  aiSetDashboards: (on: boolean) => call<AiState>("mcp_set_dashboards", { on }),
  aiSetExports: (on: boolean, production: boolean) => call<AiState>("mcp_set_exports", { on, production }),
  /** Applies at once; a narrower permission stops what it no longer allows. "write" asks macOS to authenticate the user, lasts until Loupe quits, and on Production needs “Let coding agents write here” (`allowWrite`). */
  aiSetPermission: (id: string, permission: AiPermission) => call<AiState>("mcp_set_permission", { id, permission }),
  aiSetLimits: (limits: AiLimits) => call<AiState>("mcp_set_limits", { limits }),
  aiSetRetention: (days: number) => call<AiState>("mcp_set_retention", { days }),
  aiClients: () => call<AiClient[]>("mcp_clients"),
  /** Sets the client up in Loupe if needed and writes Loupe's entry into its configuration. */
  aiConfigure: (kind: AiClientKind) => call<AiClient[]>("mcp_configure", { kind }),
  /** Sets the client up in Loupe if needed; returns the entry to paste. */
  aiSnippet: (kind: AiClientKind) => call<string>("mcp_client_snippet", { kind }),
  /** Forgets the client: sessions end, the secret leaves the Keychain, Loupe's entry leaves its configuration. */
  aiRevoke: (kind: AiClientKind) => call<AiClient[]>("mcp_revoke", { kind }),
  aiLive: () => call<{ sessions: AiLiveSession[]; queries: AiLiveQuery[] }>("mcp_live"),
  aiEndSession: (id: string) => call<boolean>("mcp_end_session", { id }),
  aiCancel: (id: string) => call<boolean>("mcp_cancel", { id }),
  aiActivity: (query: AiActivityQuery) => call<AiActivity[]>("mcp_activity", { query }),
  /** beforeMs null: everything. */
  aiActivityClear: (beforeMs: number | null) => call<number>("mcp_activity_clear", { beforeMs }),
};

let seq = 0;
export const requestId = (tag: string) => `${tag}-${Date.now().toString(36)}-${++seq}`;
