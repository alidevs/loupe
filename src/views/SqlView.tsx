import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ComponentProps, PointerEvent, RefObject } from "react";
import { create } from "zustand";
import { ArrowClockwise, ArrowSquareOut, CaretDown, Gauge, ListBullets, Play, Stop, TextAlignLeft, TreeStructure } from "@phosphor-icons/react";
import { ExportMenu } from "../browse/ExportMenu";
import { ResultExplorer } from "../browse/Explorer";
import { Grid, TransposeButton } from "../browse/Grid";
import { choiceLabel, choiceTest, type Choice } from "../browse/profile";
import { nextTask } from "../browse/background";
import { api, isDbError, requestId } from "../data/api";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { track } from "../data/running";
import type { DbError, QueryResult, ResultColumn, ScriptFate, ScriptReview, ScriptUpdate, TxResult } from "../data/api";
import { useLive } from "../data/live";
import type { Database, Engine, Row, Table } from "../data/model";
import { fromCatalog, KEY, resultTable, tableById, toRows } from "../data/model";
import { settings } from "../data/settings";
import { grouped, plural, took } from "../lib/format";
import { quoteIdent } from "../sql/dialect";
import { dropDocument, SqlEditor, type SqlEditorApi, type StmtStatus } from "../sql/SqlEditor";
import { pieceAt, pieceLabel, plainRead, script, unbounded, type Piece } from "../sql/scope";
import { Popover, usePop } from "../ui/Popover";
import { OptionList, SearchBox } from "../ui/Options";
import { startDrag } from "../ui/drag";
import { EnvBadge } from "../ui/Env";
import { INSERT_EVENT } from "../shell/Sidebar";
import { addPages, onDirtyCheck, openSqlEditor, PAGE_CLOSED, pageLoc, useDb, useLoc, useStore, type Loc } from "../store";
import { Loading, PlanView } from "../lazy";
import type { Plan } from "../plan/model";
import { AnalyzeConfirm } from "../plan/AnalyzeConfirm";
import { commitTx, countInto, NOT_CONFIRMED, patchOpen, rollbackTx, rowsLine, settle, TX_IDLE, txKey, txOutcome, useTx, type Pending } from "../sql/tx";
import { CommitConfirm, moved, PENDING_NOTE, pendingRead, TEMP_NOTE, VARS_NOTE, WriteConfirm, type Checked } from "../sql/WriteMode";
import { ScriptConfirm } from "../sql/Script";
import { memory, persist, saveViewsSoon, tabId, views, type Saved, type Tab } from "../data/queries";

const TIMEOUT_MS = 120000;
/** The editor never gets shorter than this once results show, nor the results. */
const MIN_ED = 120;
const MIN_RES = 140;
/** The query body's height as last measured (see the split below). */
let lastBodyH = 600;
const baseName = (path: string) => path.split("/").pop() || path;

/* Queries: one per query page ---------------------------------------------- */
// Query texts outlive the view and the app (data/queries.ts): leaving the SQL workspace, or restarting, finds the same
// queries. Each query page shows one of them (Loc.query); `active` is the one last in front.
const loadSaved = (key: string): Saved | undefined => memory.get(key);

/** One tab reading the first table of the database. PostgreSQL qualifies tables outside public. */
function fresh(engine: Engine, db: Database): Saved {
  const t = db.tables[0];
  const from = t && (engine === "postgres" && t.schema !== "public" ? `${quoteIdent(engine, t.schema)}.${quoteIdent(engine, t.name)}` : quoteIdent(engine, t.name));
  const id = tabId();
  const text = t ? `select *\nfrom ${from}\nlimit 100;` : "";
  return { tabs: [{ id, name: "Query 1", text, base: text }], active: id, next: 2 };
}

/** The name a query page shows in the page strip. */
export function queryName(conn: string, db: string, id: string | null) {
  return (id && loadSaved(`${conn}/${db}`)?.tabs.find((t) => t.id === id)?.name) || "Query";
}

/** The database a query page was given, when it is not the connection tab's own. */
export function queryTarget(conn: string, db: string, id: string | null) {
  return (id && loadSaved(`${conn}/${db}`)?.tabs.find((t) => t.id === id)?.db) || undefined;
}

/** A saved query's text, for the agent handoff (sql/handoff.ts) to tell a page it opened is still untouched. */
export function savedQuery(conn: string, db: string, id: string | null) {
  return (id && loadSaved(`${conn}/${db}`)?.tabs.find((t) => t.id === id)) || undefined;
}

/** Bumped when a query name or target changes: the page strip and title bar read them (queryName) outside React. */
export const useQueryNames = create(() => ({ v: 0 }));

/* Results ------------------------------------------------------------------ */

type Res =
  | {
      kind: "ok";
      res: QueryResult;
      /** The statement that produced the rows (what Export runs again). */
      sql: string;
      /** The database it ran in, when that is not the connection tab's own (Export runs the statement there again). */
      database?: string;
      table: Table;
      rows: Row[];
      /** The origin table when every result column comes from it. */
      from: Table | null;
      /** A table whose whole primary key is in the result, with the result columns holding it (key order). */
    keyed: { table: Table; cols: string[] } | null;
    /** Ran inside the page's transaction: rows it changed (`word` says how the server counted them), whether it
     *  changes data at all, whether it set user variables or created a temporary table, and whose rows its count is
     *  (`target`; "unknown" counts as persistent) and whether it may change rows it does not count. MySQL counts the rows an UPDATE matched, changed or not. */
    tx?: { affected: number; write: boolean; vars: boolean; temp: boolean; session: boolean; schema: boolean; target: TxResult["target"]; beyond: string | null; word: "affected" | "matched" };
    /** Ran as written, on its own connection: its rows are not read again elsewhere. */
    script?: true;
  }
  | { kind: "error"; err: DbError; sql: string; ms: number }
  | { kind: "plan"; plan: Plan; sql: string }
  | { kind: "batch"; batch: Batch };

/** One statement of a multi-statement run. Offsets are where it stood when the run started. "handled": a script's own
 *  BEGIN or COMMIT, which Loupe's transaction stands in for and does not send. "unknown": sent, and no answer came. */
export type StepStatus = "pending" | "running" | "ok" | "error" | "cancelled" | "skipped" | "handled" | "unknown";
interface Step {
  n: number;
  from: number;
  to: number;
  sql: string;
  label: string;
  status: StepStatus;
  res?: Res;
  ms?: number;
  /** Why a statement did not run. */
  why?: string;
  /** A read after the script's COMMIT, run before yours: it saw pending changes (PENDING_NOTE). */
  pending?: boolean;
  /** Ran as written: whether its change was kept, as far as is known now. */
  fate?: ScriptFate;
}
interface Batch {
  id: string;
  what: "current" | "selection" | "checked" | "all" | "script";
  steps: Step[];
  t0: number;
  /** The transaction it ran in. */
  tx?: string;
  /** Set once the batch is over. */
  ms?: number;
  /** Ran as written: whether a transaction of the SQL's own is open now, and once it is over, what happened in one sentence. */
  script?: { open: boolean; summary: string };
}

const FATE: Record<ScriptFate, string> = { pending: "in transaction", committed: "committed", rolledBack: "rolled back", unknown: "outcome unknown" };

/** Shows a running batch: what changed at most every 50 ms, the start and the end at once. Each showing is a new array
 *  in which only the statements that changed are new objects, so a long batch costs per statement, not per statement
 *  times its length. `b`'s steps are changed in place by the run; `touch` says which. */
function showBatch(b: Batch, show: (b: Batch) => void) {
  let steps = b.steps.map((s) => ({ ...s }));
  const dirty = new Set<number>();
  let timer = 0;
  const flush = () => {
    window.clearTimeout(timer);
    timer = 0;
    steps = steps.slice();
    for (const i of dirty) steps[i] = { ...b.steps[i] };
    dirty.clear();
    show({ ...b, steps, script: b.script && { ...b.script } });
  };
  return {
    touch(i: number) {
      dirty.add(i);
      timer ||= window.setTimeout(flush, 50);
    },
    /** Every statement, now. */
    now() {
      for (let i = 0; i < b.steps.length; i++) dirty.add(i);
      flush();
    },
  };
}
const FATE_TEXT: Record<ScriptFate, string> = { pending: "In the script's open transaction: not committed yet.", committed: "Committed.", rolledBack: "Rolled back: not kept.", unknown: "Outcome unknown. Check the database before running anything again." };
/** The delimiter in effect at `pos`: the last MySQL DELIMITER before it sets it. */
const delimAt = (all: Piece[], pos: number) => all.findLast((p) => p.directive && p.to <= pos)?.directive ?? ";";

/* Runs: what each query page's last run produced, and whether one is in flight. Module level, so it outlives the view: leaving
   the SQL workspace (a table clicked in the sidebar, another kind of page in front) neither stops a run nor loses its result,
   and the view that comes back finds things where they stand. A run ends when it finishes, when the person cancels it, when
   its page closes, or when its connection disconnects or reconnects (data/running.ts). */
interface Slice {
  results: Record<string, Res>;
  running: Record<string, Run>;
  sel: Record<string, string | null>;
  /** Which statement's result a batch shows, per query tab; absent: follow the run. */
  pick: Record<string, number>;
}
const NONE: Slice = { results: {}, running: {}, sel: {}, pick: {} };
/** Per `connection/database`, as the saved queries are. */
const useRuns = create<Record<string, Slice>>(() => ({}));
function patch<K extends keyof Slice>(key: string, k: K, f: (x: Slice[K]) => Slice[K]) {
  useRuns.setState((all) => {
    const s = all[key] ?? NONE;
    const next = f(s[k]);
    return next === s[k] ? all : { ...all, [key]: { ...s, [k]: next } };
  });
}
/** Whether SQL is running as written on any query page (quitting waits for it: sql/guard.tsx). */
export const scriptsRunning = () => Object.values(useRuns.getState()).some((s) => Object.values(s.running).some((r) => r.script));

/** A result grid holding its own focused row (useRuns `sel`): a click in it re-renders the grid, not the query page around it. */
function ResultGrid({ runs, selKey, ...props }: Omit<ComponentProps<typeof Grid>, "selected" | "onSelect"> & { runs: string; selKey: string }) {
  const selected = useRuns((all) => all[runs]?.sel[selKey] ?? null);
  const onSelect = useCallback((k: string) => patch(runs, "sel", (s) => ({ ...s, [selKey]: k })), [runs, selKey]);
  return <Grid {...props} selected={selected} onSelect={onSelect} />;
}

/** Query tabs with a run in flight (`txKey(key, id)`), set synchronously: a second ⌘↵ before React re-renders never starts a second run. */
const inflight = new Set<string>();
/** A batch stops between statements when its query tab is in here (Cancel, or its page closing). */
const stopped = new Set<string>();
/**
 * Exploring a result (Explore column): the column in the explorer and the steps that narrow the rows shown, all in
 * memory, never a statement. Kept per result object, so a new run starts clean and each batch result keeps its own.
 */
interface Xp {
  column: string | null;
  steps: { label: string; test: (r: Row) => boolean }[];
}
const explorations = new WeakMap<Res, Xp>();
/** Queries whose saved view was applied this session: after that the editor itself holds the exact state (undo history too). */
const restored = new Set<string>();
/** Each query's statement status as its editor last reported it: a query page shown again starts with it, not a blank to correct. */
const stmtSeen = new Map<string, StmtStatus>();
const NO_STMTS: StmtStatus = { count: 0, current: null, checked: 0, selection: false };

/**
 * ⌘T: a new, empty query page in the connection tab in front, in the database the page in front works in (a query
 * page's own database, else the page's, else the tab's session's). Never one of the saved queries no page shows.
 */
export function newQueryPage() {
  const s = useStore.getState();
  const cur = s.history[s.cursor];
  openSqlEditor((cur.ws === "sql" && queryTarget(cur.conn, cur.db, cur.query)) || cur.db || useLive.getState().sessions[s.active]?.session?.database || "");
}

/** Queries whose pages were closed, most recent last, for ⌘⇧T: the text, name and database (not results or transactions). */
const closedQueries: { conn: string; db: string; tab: Tab }[] = [];
/** The closed query the next new query page takes instead of an empty one (see the page's layout effect). */
let reopening: { key: string; tab: Tab } | null = null;

/**
 * ⌘⇧T: reopen the most recently closed query whose connection tab is open, as a new page in the same connection and
 * database with its text. Returns false when there is none.
 */
export function reopenClosedQuery(): boolean {
  const s = useStore.getState();
  const open = new Set(s.tabs.map((t) => t.id));
  const at = closedQueries.findLastIndex((c) => open.has(c.conn));
  if (at < 0) return false;
  const [c] = closedQueries.splice(at, 1);
  if (s.active !== c.conn) s.activate(c.conn);
  reopening = { key: `${c.conn}/${c.db}`, tab: c.tab };
  useStore.getState().openPage({ ws: "sql", db: c.db }, { reuse: false });
  return true;
}

/** A closed page takes its query with it: the text, the last result and the selection, and a run still going. */
function forget(l: Loc) {
  if (l.ws !== "sql" || !l.query) return;
  const key = `${l.conn}/${l.db}`;
  const id = l.query;
  const qk = txKey(key, id);
  const s = loadSaved(key);
  const t = s?.tabs.find((t) => t.id === id);
  if (s && t) {
    const left = { ...s, tabs: s.tabs.filter((t) => t.id !== id) };
    memory.set(key, left);
    persist(key, left);
    // ponytail: in memory only, the last 20; a restart forgets what was closed before it.
    closedQueries.push({ conn: l.conn, db: l.db, tab: { id: t.id, name: t.name, text: t.text, base: t.base, db: t.db } });
    if (closedQueries.length > 20) closedQueries.shift();
  }
  const going = useRuns.getState()[key]?.running[id];
  if (going) {
    stopped.add(qk);
    api.cancel(going.rid).catch(() => {});
  }
  const rest = <T,>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== id && !k.startsWith(`${id}#`))) as Record<string, T>;
  useRuns.setState((all) => (all[key] ? { ...all, [key]: { results: rest(all[key].results), running: rest(all[key].running), sel: rest(all[key].sel), pick: rest(all[key].pick) } } : all));
  views.delete(qk);
  restored.delete(qk);
  stmtSeen.delete(qk);
  dropDocument(qk);
  // Its open transaction goes with it: rolled back, never committed.
  const p = useTx.getState().open[qk];
  if (p) api.txRollback(p.txId, true).catch(() => {});
}
window.addEventListener(PAGE_CLOSED, (e) => forget((e as CustomEvent<Loc>).detail));

// The page strip asks before closing a query that holds an open transaction, or whose text is not empty and differs
// from the one it started with. The answer is what the question says.
onDirtyCheck((l) => {
  if (l.ws !== "sql" || !l.query) return null;
  const p = useTx.getState().open[txKey(`${l.conn}/${l.db}`, l.query)];
  if (p) return { kind: "transaction", text: `It holds an open transaction: ${plural(p.statements, "statement")}, ${rowsLine(p)}, not committed. Closing the page rolls it back.` };
  if (useRuns.getState()[`${l.conn}/${l.db}`]?.running[l.query]?.script) return { kind: "script", text: "SQL is running in it as written. Closing the page cancels the statement running and the rest; what it committed stays committed." };
  const t = loadSaved(`${l.conn}/${l.db}`)?.tabs.find((x) => x.id === l.query);
  return t && t.text.trim() && t.text !== (t.base ?? "") ? { kind: "unsaved", text: "Its SQL has changes that are kept nowhere else. Closing the page discards them." } : null;
});

// Catalogs of the other databases queries run in, read when a page first needs them (keyed by connection, connect count and database).
const catalogs = new Map<string, Database>();

/** The database this query runs in. Choosing another changes this query only: the connection tab, its sidebar and the other queries stay where they are. */
function DbChip({ databases, current, other, locked, onPick }: { databases: string[]; current: string; other: boolean; locked: boolean; onPick: (d: string) => void }) {
  const pop = usePop();
  const [q, setQ] = useState("");
  return (
    <>
      <button
        className={`sql-db ${other ? "other" : ""}`}
        onClick={(e) => (setQ(""), pop.open(e))}
        disabled={locked}
        aria-haspopup="menu"
        aria-expanded={!!pop.at}
        data-tip={locked ? "Finish or cancel what runs here, and commit or roll back, before changing this query's database" : "The database this query runs in. Changing it affects this query only."}
        aria-label={locked ? `${current}. Unavailable: finish or cancel what runs here, and commit or roll back, before changing this query's database` : undefined}
      >
        <span>{current}</span>
        <CaretDown size={9} weight="bold" />
      </button>
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} align="end" width={240}>
          <SearchBox value={q} onChange={setQ} placeholder="Search databases" />
          <OptionList opts={(databases.includes(current) ? databases : [current, ...databases]).map((d) => ({ value: d, label: d }))} value={current} filter={q} choose={(d) => (pop.close(), d != null && d !== current && onPick(d))} />
          <div className="head dim" style={{ fontSize: 11 }}>
            This query only · the connection tab stays in its own database
          </div>
        </Popover>
      )}
    </>
  );
}

const originId = (c: ResultColumn) => (c.origin ? `${c.origin.schema}.${c.origin.table}` : null);

function origins(db: Database, cols: ResultColumn[]): { from: Table | null; keyed: { table: Table; cols: string[] } | null } {
  const ids = [...new Set(cols.map(originId))];
  const from = ids.length === 1 && ids[0] ? (tableById(db, ids[0]) ?? null) : null;
  for (const id of ids) {
    const t = id && tableById(db, id);
    if (!t || !t.pk.length) continue;
    const names = t.pk.map((p) => cols.find((c) => originId(c) === id && c.origin!.column === p)?.name);
    if (names.every((n): n is string => n !== undefined)) return { from, keyed: { table: t, cols: names } };
  }
  return { from, keyed: null };
}

function Elapsed({ since }: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const i = setInterval(() => tick((n) => n + 1), 100);
    return () => clearInterval(i);
  }, []);
  return <>{took(performance.now() - since)}</>;
}

/** Where the server pointed: 1-based character offset into the executed text. */
function locate(sql: string, position: number) {
  const at = Math.min(Math.max(position - 1, 0), sql.length);
  const before = sql.slice(0, at).split("\n");
  return { no: before.length, line: sql.split("\n")[before.length - 1], col: before[before.length - 1].length };
}

/** Index into the executed SQL that an error points at. PostgreSQL says so; MySQL only in words. */
function errorAt(sql: string, err: DbError, engine: Engine): number | null {
  if (err.position != null) {
    let i = 0;
    let n = err.position - 1;
    for (const ch of sql) {
      if (n-- <= 0) break;
      i += ch.length;
    }
    return Math.min(i, sql.length);
  }
  if (engine !== "mysql" || err.kind !== "db") return null;
  const near = /near '([\s\S]*?)' at line (\d+)/.exec(err.message);
  if (near) {
    const start = sql
      .split("\n")
      .slice(0, Math.max(Number(near[2]) - 1, 0))
      .reduce((n, l) => n + l.length + 1, 0);
    const at = sql.indexOf(near[1].slice(0, 30), start);
    return at >= 0 ? at : Math.min(start, sql.length);
  }
  const name = (/Unknown column '([^']+)'/.exec(err.message)?.[1] ?? /Table '(?:[^']*\.)?([^'.]+)' doesn't exist/.exec(err.message)?.[1])?.split(".").pop()?.replace(/[^\w$]/g, "");
  return name ? (new RegExp(`\\b${name}\\b`).exec(sql)?.index ?? null) : null;
}

const wordEnd = (sql: string, from: number) => {
  let to = from;
  while (to < sql.length && /[\w$.]/.test(sql[to])) to++;
  return Math.max(to, from + 1);
};

const READ_ONLY = new Set(["25006", "1792", "1290"]);

/* View ---------------------------------------------------------------------- */

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

interface Run {
  rid: string;
  t0: number;
  /** Within a batch: which statement runs, of how many. */
  batch?: { at: number; of: number };
  /** A run as written: its rid stops it whole. */
  script?: boolean;
}

/* Running several statements --------------------------------------------------------------------------------------- */

/** The split Run button: ⌘↵ on the left, which statements to run in the menu (how they run is the backend's to decide:
 *  run_plan). Hovering a choice tints the statements it would send. */
function RunButton({ st, ed, engine, onRun, onCurrent, onSelection, onChecked, onAll }: { st: StmtStatus; ed: RefObject<SqlEditorApi | null>; engine: Engine; onRun: () => void; onCurrent: () => void; onSelection: () => void; onChecked: () => void; onAll: () => void }) {
  const pop = usePop();
  const tint = (ps: Piece[]) => ed.current?.runMarks(ps.map((p) => ({ from: p.from, to: p.to, cls: "preview" })));
  const close = () => (pop.close(), tint([]));
  const open = !!pop.at;
  const all = open ? (ed.current?.pieces() ?? []) : [];
  const checked = open ? (ed.current?.checked() ?? []) : [];
  const part = open ? ed.current?.selection() : null;
  const inSel = part?.text.trim() ? script(part.text, engine, delimAt(all, part.from)).map((p) => ({ ...p, from: p.from + part.from, to: p.to + part.from })) : [];
  const cur = open ? pieceAt(all, ed.current?.caret() ?? 0) : null;
  const nums = (ps: Piece[]) => (ps.length <= 6 ? ps.map((p) => p.n).join(", ") : `${ps.slice(0, 5).map((p) => p.n).join(", ")} …`);
  const item = (title: string, note: string, ps: Piece[], act: () => void, kbd?: string) => {
    const b = ps.find((p) => p.problem);
    return (
      <button className="item rm-item" disabled={!ps.length || !!b} onMouseEnter={() => tint(ps)} onMouseLeave={() => tint([])} onClick={() => (close(), act())}>
        <span className="grow">
          <span className="rm-t">{title}</span>
          <span className={`rm-n ${b ? "bad" : ""}`}>{b ? `Statement ${b.n} cannot run` : note}</span>
        </span>
        {kbd && <kbd>{kbd}</kbd>}
      </button>
    );
  };
  const label = st.selection ? "Run selection" : st.count > 1 && st.current ? `Run statement ${st.current.n}` : "Run";
  return (
    <span className="run-split">
      <button
        className="btn primary"
        onClick={onRun}
        onMouseEnter={() => !st.selection && st.count > 1 && st.current && tint([st.current])}
        onMouseLeave={() => tint([])}
        data-tip={st.selection ? "Run exactly the selected SQL" : "Run the statement at the caret\nOther statements: the menu on the right"}
      >
        <Play size={10} weight="fill" />
        {label}
        <kbd>⌘↵</kbd>
      </button>
      <button className="btn primary run-more" aria-label="Choose statements to run" aria-haspopup="menu" aria-expanded={open} onClick={pop.open}>
        <CaretDown size={10} weight="bold" />
      </button>
      {pop.at && (
        <Popover at={pop.at} onClose={close} align="end" width={300}>
          {item("Current Statement", cur ? `Statement ${cur.n} · ${pieceLabel(cur.sql, engine)}` : "No statement at the caret", cur ? [cur] : [], onCurrent, inSel.length ? undefined : "⌘↵")}
          {item("Selected SQL", inSel.length ? (inSel.length === 1 ? "Exactly the highlighted SQL" : `${plural(inSel.length, "statement")} in the highlighted SQL, one by one`) : "Nothing is selected", inSel, onSelection, inSel.length ? "⌘↵" : undefined)}
          {item("Checked Statements", checked.length ? `${plural(checked.length, "statement")}: ${nums(checked)}` : "Click statement numbers in the gutter to check them", checked, onChecked)}
          {item("Entire Script", all.length ? `${plural(all.length, "statement")}, in order` : "The editor is empty", all, onAll, "⌘⇧↵")}
          {checked.length > 0 && (
            <>
              <hr />
              <button className="item" onClick={() => (close(), ed.current?.clearChecks())}>
                <span className="grow">Clear Checks</span>
              </button>
            </>
          )}
          <div className="rm-foot">Stops at the first error. Changes that Roll Back can undo wait for your Commit; anything else runs as written, with its own commits.</div>
        </Popover>
      )}
    </span>
  );
}

/** A write's count, saying when its rows are a temporary table's. */
const txRows = (t: NonNullable<Extract<Res, { kind: "ok" }>["tx"]>) => `${plural(t.affected, t.target === "temporary" ? "temporary row" : "row")} ${t.word}${t.beyond ? " or more" : ""}`;

function stepNote(s: Step): string {
  const base =
    s.res?.kind === "ok" && s.res.tx?.write
      ? txRows(s.res.tx)
      : s.res?.kind === "ok" && s.res.tx?.vars
        ? "variables set"
        : s.res?.kind === "ok" && s.res.tx?.temp
          ? "table created"
          : s.res?.kind === "ok" && s.res.tx?.session
            ? s.label === "USE" ? "database changed" : "setting changed"
            : s.res?.kind === "ok" && s.res.tx?.schema
              ? `${s.res.res.command || "schema"} done`
              : s.res?.kind === "ok"
                ? s.res.table.columns.length
                  ? `${plural(s.res.rows.length, "row")}${s.res.res.hasMore ? "+" : ""}`
                  : s.res.script && s.res.res.rowCount
                    ? plural(s.res.res.rowCount, "row")
                    : s.res.res.command && s.res.res.command !== s.label ? s.res.res.command : "done"
                : { pending: "queued", running: "running", ok: "", error: "failed", cancelled: "canceled", skipped: "not run", handled: "not sent", unknown: "no answer" }[s.status];
  return s.fate ? `${base} · ${FATE[s.fate]}` : base;
}

/** One statement's chip. Memoized: while a batch runs, only the chips of the statements that changed are drawn again. */
const Chip = memo(function Chip({ s, i, on, onPick }: { s: Step; i: number; on: boolean; onPick: (i: number) => void }) {
  return (
    <button role="tab" aria-selected={on} className={`bx-chip ${s.status} ${on ? "on" : ""}`} onClick={() => onPick(i)} data-tip={`Statement ${s.n}${s.ms != null ? ` · ${took(s.ms)}` : ""}\n${s.sql.slice(0, 300)}`}>
      <span className={`bx-dot ${s.status}`} />
      <span className="bx-n">{s.n}</span>
      <span className="bx-l">{s.label}</span>
      <span className="bx-m">{stepNote(s)}</span>
    </button>
  );
});

/** The chips of a batch around the one shown: at most CHIPS of them, so a long batch keeps a short row to lay out (the
 *  page lays out every chip again each time one changes). The others are in the list of all statements, and ⌥← ⌥→ walk
 *  them all. Drawn again only when a step or the one shown changes, not each time the page draws. */
const CHIPS = 200;
const Chips = memo(function Chips({ steps, at, onPick }: { steps: Step[]; at: number; onPick: (i: number) => void }) {
  const from = Math.max(0, Math.min(at - CHIPS / 2, steps.length - CHIPS));
  return steps.slice(from, from + CHIPS).map((s, k) => <Chip key={s.n} s={s} i={from + k} on={from + k === at} onPick={onPick} />);
});

/** A batch above its shown result: the summary, one compact chip per statement, and the statement this result came from. */
function BatchBar({ batch, shown, busy, outcome, onPick, onReveal }: { batch: Batch; shown: Step; busy: Run | undefined; outcome: string | null; onPick: (i: number) => void; onReveal: (s: Step) => void }) {
  const nav = useRef<HTMLDivElement>(null);
  const pop = usePop();
  const pickRef = useRef(onPick);
  pickRef.current = onPick;
  const pick = useCallback((i: number) => pickRef.current(i), []);
  // Every count in one pass over the statements.
  const counts: Partial<Record<StepStatus, number>> = {};
  const fates: Partial<Record<ScriptFate, number>> = {};
  for (const s of batch.steps) {
    counts[s.status] = (counts[s.status] ?? 0) + 1;
    if (s.fate) fates[s.fate] = (fates[s.fate] ?? 0) + 1;
  }
  const count = (s: StepStatus) => counts[s] ?? 0;
  const done = batch.steps.length - count("pending") - count("running");
  const live = batch.ms == null;
  const at = batch.steps.findIndex((s) => s.n === shown.n);
  useEffect(() => {
    nav.current?.querySelector(".on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [shown.n, batch.id]);
  return (
    <div className="bx">
      <div className="bx-sum">
        <span className="bx-title">{plural(batch.steps.length, "statement")}</span>
        {count("ok") > 0 && <span className="bx-c ok">{count("ok")} succeeded</span>}
        {count("error") > 0 && <span className="bx-c error">{count("error")} failed</span>}
        {count("cancelled") > 0 && <span className="bx-c cancelled">{count("cancelled")} canceled</span>}
        {count("skipped") > 0 && <span className="bx-c skipped">{count("skipped")} not run</span>}
        {count("handled") > 0 && <span className="bx-c handled">{count("handled")} not sent</span>}
        {count("unknown") > 0 && <span className="bx-c error">{count("unknown")} without an answer</span>}
        {batch.script && (["committed", "rolledBack", "unknown"] as const).map((f) => {
          const n = fates[f] ?? 0;
          return n > 0 && <span key={f} className={`bx-c fate-${f}`}>{n} {FATE[f]}</span>;
        })}
        {live && batch.script?.open && <span className="wm-pill warn">Transaction open</span>}
        {live && busy?.batch && (
          <span className="bx-c running">
            running {busy.batch.at + 1} of {busy.batch.of}
          </span>
        )}
        {outcome && <TxPill outcome={outcome} />}
        <span className="sql-fill" />
        <span className="bx-time mono">{live ? <Elapsed since={batch.t0} /> : took(batch.ms!)}</span>
        <span className="bx-keys" data-tip="Previous and next result">
          <kbd>⌥←</kbd>
          <kbd>⌥→</kbd>
        </span>
      </div>
      {batch.script?.summary && batch.steps.some((s) => s.status !== "ok" || s.fate === "rolledBack") && <div className="bx-summary">{batch.script.summary}</div>}
      <div className={`bx-prog ${live ? "live" : ""}`} role="progressbar" aria-label="Statements finished" aria-valuetext={`${done} of ${plural(batch.steps.length, "statement")} finished`} aria-valuemin={0} aria-valuemax={batch.steps.length} aria-valuenow={done}>
        <i style={{ width: `${(done / batch.steps.length) * 100}%` }} />
      </div>
      <div className="bx-row">
        <div className="bx-nav" role="tablist" aria-label="Results by statement" ref={nav}>
          <Chips steps={batch.steps} at={at} onPick={pick} />
        </div>
        {batch.steps.length > 5 && (
          <button className="btn icon bx-all" aria-label="All statements" data-tip="All statements" onClick={pop.open}>
            <ListBullets size={14} />
          </button>
        )}
        {pop.at && (
          <Popover at={pop.at} onClose={pop.close} align="end" width={340}>
            <div className="bx-list">
              {batch.steps.map((s, i) => (
                <button key={s.n} className={`item bx-li ${i === at ? "hot" : ""}`} onClick={() => (pop.close(), onPick(i))}>
                  <span className={`bx-dot ${s.status}`} />
                  <span className="bx-n">{s.n}</span>
                  <span className="grow bx-l">{s.label}</span>
                  <span className="bx-m">{stepNote(s)}</span>
                  <span className="bx-m bx-ms">{s.ms != null ? took(s.ms) : ""}</span>
                </button>
              ))}
            </div>
          </Popover>
        )}
      </div>
      <div className="bx-head">
        <span className={`bx-dot ${shown.status}`} />
        <b>Statement {shown.n}</b>
        <span className="bx-sql mono" title={shown.sql}>
          {shown.sql.replace(/\s+/g, " ")}
        </span>
        {shown.ms != null && <span className="dim">{took(shown.ms)}</span>}
        {shown.pending && (
          <span className="wm-pill warn" data-tip={PENDING_NOTE}>
            Pending changes
          </span>
        )}
        <button className="link" onClick={() => onReveal(shown)} data-tip="Select this statement in the editor">
          Show in editor
        </button>
      </div>
    </div>
  );
}

const PILL: Record<string, [string, string]> = {
  uncommitted: ["warn", "Uncommitted"],
  committed: ["ok", "Committed"],
  "rolled back": ["error", "Rolled back"],
  "not committed": ["warn", "Not committed"],
  unknown: ["error", "Commit outcome unknown"],
};
/** Where the transaction behind a result stands. A result is never shown as committed until it is. */
function TxPill({ outcome }: { outcome: string }) {
  const [tone, text] = PILL[outcome] ?? PILL.uncommitted;
  return <span className={`wm-pill ${tone}`}>{text}</span>;
}

/** A batch statement without a result yet, or that never ran. Nothing is made up: it says where it stands. */
function StepWait({ step, batch, busy }: { step: Step; batch: Batch; busy: Run | undefined }) {
  const before = batch.steps[batch.steps.findIndex((s) => s.n === step.n) - 1];
  return (
    <div className="sql-empty">
      <div>
        <h3>
          {step.status === "running" && busy ? (
            <>
              Running for <Elapsed since={busy.t0} />
            </>
          ) : step.status === "pending" ? (
            "Queued"
          ) : step.status === "handled" ? (
            "Not sent"
          ) : step.status === "unknown" ? (
            "No answer"
          ) : (
            "Not run"
          )}
        </h3>
        <p>{step.status === "running" ? "Waiting on the server. ⌘. stops it and everything queued after it." : step.status === "pending" ? (before ? `Runs after statement ${before.n} finishes.` : "Runs first.") : step.why}</p>
      </div>
    </div>
  );
}

export function SqlView() {
  const { conn, db, session } = useDb();
  const loc = useLoc();
  const go = useStore((s) => s.go);
  /** The page in front: another page without a query yet takes one too, even when the previous one had none either. */
  const pageId = useStore((s) => s.page);
  // The database whose queries this page belongs to. It is the connection tab's, unless the tab switched database after
  // the page opened: the page then stays with its queries, which keep running where they ran (see data/tabs.ts settle).
  const home = loc.db || db.name;
  const key = `${conn.id}/${home}`;

  const [seed, setSeed] = useState(key);
  const [ws, setWs] = useState(() => loadSaved(key) ?? fresh(conn.engine, db));
  // What each query page's runs produced, and whether one runs now, lives outside the view (see useRuns).
  // Not `sel`: the focused result row is the grid's (ResultGrid), so moving it leaves this page alone.
  const results = useRuns((all) => (all[key] ?? NONE).results);
  const running = useRuns((all) => (all[key] ?? NONE).running);
  const pick = useRuns((all) => (all[key] ?? NONE).pick);
  const into = <K extends keyof Slice>(k: K) => (f: (x: Slice[K]) => Slice[K]) => patch(key, k, f);
  const setResults = into("results");
  const setRunning = into("running");
  const setSel = into("sel");
  const setPick = into("pick");
  const [st, setSt] = useState<StmtStatus>(() => stmtSeen.get(txKey(key, loc.query ?? "")) ?? NO_STMTS);
  const fixedH = useStore((s) => s.sqlEditorHeight);
  const set = useStore((s) => s.set);
  const [bodyH, setBodyH] = useState(lastBodyH);
  const [pane, setPane] = useState<"editor" | "results">("editor");
  const [refreshing, setRefreshing] = useState(false);

  // Switching connection or database starts from that database's own queries (their runs are theirs: see useRuns).
  if (seed !== key) {
    setSeed(key);
    setWs(loadSaved(key) ?? fresh(conn.engine, db));
  }

  const { tabs } = ws;
  const ed = useRef<SqlEditorApi>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef(ws);
  wsRef.current = ws;
  const latest = useRef({ key, ws });
  latest.current = { key, ws };

  // This page's query. Until the page has one (the layout effect below gives it one), a stand-in that renders nothing.
  const found = tabs.find((t) => t.id === loc.query);
  const tab = found ?? { id: "", name: "", text: "" };
  const res = results[tab.id];
  const busy = running[tab.id];
  // The database this query runs in: its own choice, else the connection tab's. Only another database needs a session of its own (the backend opens it on first use).
  const runsIn = tab.db || home;
  const target = runsIn !== db.name ? runsIn : undefined;
  const epoch = useLive((s) => s.sessions[conn.id]?.epoch ?? 0);
  const ckey = target ? `${conn.id}/${epoch}/${target}` : "";
  const [other, setOther] = useState<{ key: string; db?: Database; err?: DbError }>({ key: "" });
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!target) return;
    const hit = catalogs.get(ckey);
    if (hit) return void setOther({ key: ckey, db: hit });
    let live = true;
    api.introspect(conn.id, target).then(
      (c) => {
        const d = fromCatalog(target, conn.engine, c);
        catalogs.set(ckey, d);
        if (live) setOther({ key: ckey, db: d });
      },
      (e) => {
        if (live) setOther({ key: ckey, err: isDbError(e) ? e : { kind: "db", message: String(e), code: null, position: null, detail: null, hint: null } });
      },
    );
    return () => void (live = false);
  }, [ckey, reload]);
  // What completion, plans and the confirmations know of this query's database: the connection's catalog, or the other database's once it is read.
  const cat: Database = !target ? db : other.key === ckey && other.db ? other.db : { name: target, engine: conn.engine, schemas: [], tables: [] };
  const catErr = target && other.key === ckey ? other.err : undefined;
  // The transaction this query page holds (it outlives the view: see sql/tx.ts).
  const tk = txKey(key, tab.id);
  const pending = useTx((s) => s.open[tk] ?? null);
  const outcome = useTx((s) => (res?.kind === "batch" && res.batch.tx ? txOutcome(s, res.batch.tx) : null));
  const txId = res?.kind === "batch" ? res.batch.tx : undefined;
  const ended = useTx((s) => (txId ? s.ended[txId] : undefined));
  // How a failed transaction stands, in the backend's own words (tx.rs finish): "rolled back" only when the server answered ROLLBACK, else "not committed" and what the server does then.
  const endNote = txId ? (pending?.txId === txId ? "The transaction is still open: nothing in it was committed." : (ended?.message ?? "The transaction ended without a commit.")) : null;
  const [ask, setAsk] = useState<{ pieces: Checked[]; what: Batch["what"] } | null>(null);
  /** SQL that runs as written, waiting for its confirmation (Production, data removed, or why it cannot run now). */
  const [scripting, setScripting] = useState<{ pieces: Piece[]; review: ScriptReview } | null>(null);
  /** A run that is only COMMIT, on Production: the commit's own confirmation. */
  const [committing, setCommitting] = useState(false);
  const [asking, setAsking] = useState(false);
  // Editor first: until the page has run something, the editor takes the whole page. Then the results open below it at
  // a split that leaves the editor room (more for a longer query); a dragged split is kept for every query page and
  // stays put whatever runs, until a double-click on the divider resets it.
  const showRes = !!res || !!busy;
  // Lines only count up to what the split can use (60% of the body): a long script is not split on every keystroke.
  const cap = Math.ceil(bodyH / 20);
  let lines = 1;
  for (let at = tab.text.indexOf("\n"); at >= 0 && lines <= cap; at = tab.text.indexOf("\n", at + 1)) lines++;
  const fitH = lines * 20 + 36;
  const maxEd = Math.max(MIN_ED, bodyH - MIN_RES);
  const edH = clamp(fixedH ?? Math.round(Math.max(bodyH * 0.45, Math.min(fitH, bodyH * 0.6))), MIN_ED, maxEd);

  useEffect(() => {
    memory.set(key, ws);
    const id = setTimeout(() => persist(key, ws), 400);
    return () => clearTimeout(id);
  }, [key, ws]);
  // The page strip and title bar read query names from `memory` (queryName), which is only filled in above, after they
  // rendered: when a name or target changes (a rename, a dropped file, a page handed SQL, a database picked), have them render again.
  const names = ws.tabs.map((t) => `${t.id}:${t.name}:${t.db ?? ""}`).join("\n");
  const named = useRef(names);
  useEffect(() => {
    if (named.current === names) return;
    named.current = names;
    useQueryNames.setState((n) => ({ v: n.v + 1 }));
  }, [names]);
  useEffect(() => () => persist(latest.current.key, latest.current.ws), []);
  // A query shown for the first time this session gets its caret and scroll back as saved (also after a restart). After that the
  // editor itself holds the exact state, undo history included.
  useEffect(() => {
    if (!found || restored.has(tk)) return;
    restored.add(tk);
    const v = views.get(tk);
    if (v && ed.current) {
      ed.current.select(v.anchor, v.head);
      ed.current.scrollTo(v.top);
    }
  }, [found?.id, key]);
  /** Notes where this page's caret and scroll are, to save with its query. Not React state: the caret moves all the time. */
  const remember = () => {
    const e = ed.current;
    if (!e || !found || !restored.has(tk)) return;
    const r = e.range();
    views.set(tk, { anchor: r.anchor, head: r.head, top: e.scrollTop() });
    saveViewsSoon(key);
  };

  // A page without a query gets one: a query handed over (JSON view, history), else saved queries no page shows yet (each
  // opens as a page, the first one here), else a new one.
  useLayoutEffect(() => {
    if (found) {
      if (ws.active !== found.id) setWs((w) => ({ ...w, active: found.id }));
      return;
    }
    const s = useStore.getState();
    // A page opened before its database was known holds "" there: it belongs to the connection's current database.
    const held = new Set(s.pages.flatMap((p) => { const l = pageLoc(s, p); return p.id !== s.page && l?.ws === "sql" && (l.db || db.name) === home && l.query ? [l.query] : []; }));
    // "Open SQL Editor" on a database asks for a query of its own in it: never one of the saved queries no page shows.
    const want = s.sqlDb;
    if (want) s.set({ sqlDb: "" });
    const scoped = want && want !== home ? want : undefined;
    // ⌘⇧T: the closed query comes back as it was, under a new id.
    if (reopening?.key === key) {
      const back = { ...reopening.tab, id: tabId() };
      reopening = null;
      setWs((w) => ({ ...w, tabs: [...w.tabs, back], active: back.id }));
      go({ query: back.id }, "replace");
      return void requestAnimationFrame(() => ed.current?.focus());
    }
    const handed = s.sqlText;
    if (handed.trim()) {
      const id = tabId();
      setWs((w) => ({ ...w, tabs: [...w.tabs, { id, name: s.sqlName || "From JSON", text: handed, base: handed, db: scoped, agent: s.sqlFrom ?? undefined }], active: id }));
      // This page takes the query before the text is released: releasing it can open the next page at once (an agent's
      // script waiting to be opened, sql/handoff.ts pump), which must not be the page this one names.
      go({ query: id }, "replace");
      return void s.set({ sqlText: "", sqlName: "", sqlFrom: null });
    }
    const free = want ? [] : ws.tabs.filter((t) => !held.has(t.id)).sort((a, b) => Number(b.id === ws.active) - Number(a.id === ws.active));
    if (free.length) {
      go({ query: free[0].id }, "replace");
      return addPages(free.slice(1).map((t) => ({ ...loc, query: t.id })));
    }
    const id = tabId();
    setWs((w) => ({ tabs: [...w.tabs, { id, name: `Query ${w.next}`, text: "", base: "", db: scoped }], active: id, next: w.next + 1 }));
    go({ query: id }, "replace");
    requestAnimationFrame(() => ed.current?.focus());
  }, [found?.id, key, pageId]);

  // Closing a query page drops its query here too (the module listener updated the saved copy), and stops it if it runs.
  useEffect(() => {
    const onClosed = (e: Event) => {
      const l = (e as CustomEvent<Loc>).detail;
      const q = l.query;
      if (l.ws !== "sql" || !q || `${l.conn}/${l.db}` !== key) return;
      setWs((w) => ({ ...w, tabs: w.tabs.filter((t) => t.id !== q) }));
    };
    window.addEventListener(PAGE_CLOSED, onClosed);
    return () => window.removeEventListener(PAGE_CLOSED, onClosed);
  }, [key]);

  const setText = (text: string) => setWs((w) => ({ ...w, tabs: w.tabs.map((t) => (t.id === tab.id ? { ...t, text } : t)) }));

  /** The result on screen: the single result, or the statement a batch shows. */
  const shownStep = (b: Batch): Step => {
    const p = pick[tab.id];
    if (p != null && b.steps[p]) return b.steps[p];
    const failed = b.steps.find((s) => s.status === "error");
    if (b.ms != null && failed) return failed;
    return b.steps.findLast((s) => s.status !== "pending" && s.status !== "skipped" && s.status !== "handled") ?? b.steps[0];
  };
  const step = res?.kind === "batch" ? shownStep(res.batch) : null;
  const shownRes = step ? step.res : res;
  const selKey = step ? `${tab.id}#${step.n}` : tab.id;

  const focusResults = () => {
    ed.current?.blur();
    setPane("results");
    if (shownRes?.kind === "ok" && shownRes.rows.length && useRuns.getState()[key]?.sel[selKey] == null) setSel((s) => ({ ...s, [selKey]: shownRes.rows[0][KEY] as string }));
  };
  const focusEditor = () => {
    setPane("editor");
    ed.current?.focus();
  };

  const notify = (text: string) => useStore.getState().notify(text);
  /** Stops the statement running now and, in a batch, everything queued after it. Completed results stay. */
  const cancel = () => {
    if (!busy) return;
    stopped.add(tk);
    api.cancel(busy.rid).catch(() => {});
  };
  /** Lays the SQL out for reading; never runs it. When it cannot prove the result is the same statement, says why. */
  const format = async () => {
    const why = await ed.current?.format();
    if (why) notify(why);
  };

  /** Re-reads the catalog so completion sees tables and columns created since connecting. */
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      if (target) {
        // Another database's catalog is read again on its own; the connection's session is not involved.
        catalogs.delete(ckey);
        setReload((n) => n + 1);
      } else await useLive.getState().refresh(conn.id);
      notify("Schema refreshed");
    } catch (e) {
      notify(`Could not refresh the schema: ${isDbError(e) ? e.message : String(e)}`);
    } finally {
      setRefreshing(false);
    }
  };

  /* What runs ------------------------------------------------------------------------------------------------- */

  /** The statements of the selection, offsets in the editor's text; null without a selection. */
  const selectionPieces = (): { text: string; from: number; pieces: Piece[] } | null => {
    const part = ed.current?.selection();
    if (!part || !part.text.trim()) return null;
    // Numbered as in the editor's gutter, so "statement 3" means the same thing everywhere.
    const all = ed.current?.pieces() ?? [];
    const delim = delimAt(all, part.from);
    const pieces = script(part.text, conn.engine, delim).map((p) => ({ ...p, n: pieceAt(all, p.from + part.from)?.n ?? p.n, from: p.from + part.from, to: p.to + part.from }));
    // After a DELIMITER, the highlighted text holds the delimiter, which is never sent: the statement alone runs.
    if (delim !== ";" && pieces.length === 1) return { text: pieces[0].sql, from: pieces[0].from, pieces };
    return { text: part.text, from: part.from, pieces };
  };
  /** Refuses a set that holds a statement whose boundaries Loupe cannot trust; says which and why. */
  const refused = (ps: Piece[]) => {
    const bad = ps.find((p) => p.problem);
    if (bad) notify(`Nothing ran. Statement ${bad.n} cannot run. ${bad.problem}`);
    return !!bad;
  };
  type Pick = { sql: string; offset: number; many: Piece[] | null };
  /** ⌘↵: the selection (exactly as highlighted; several statements run one by one), else the statement at the caret. */
  const pickTarget = (): Pick | null => {
    const s = selectionPieces();
    if (s) {
      if (!s.pieces.length || refused(s.pieces)) return null;
      return { sql: s.text, offset: s.from, many: s.pieces.length > 1 ? s.pieces : null };
    }
    const p = pieceAt(ed.current?.pieces() ?? [], ed.current?.caret() ?? 0);
    if (!p || refused([p])) return null;
    return { sql: p.sql, offset: p.from, many: null };
  };
  /** Where a run goes. Reads run read-only as always. Anything else, and anything on a page holding a transaction, is
   *  judged by the backend first (askWrite): a change runs in a transaction that waits for Commit or Roll Back. */
  const runPieces = (ps: Piece[], what: Batch["what"]) => (pending || ps.some((p) => !plainRead(p.sql, conn.engine)) ? void askWrite(ps, what) : readPieces(ps, what));
  const readPieces = (ps: Piece[], what: Batch["what"]) => (ps.length === 1 ? void run("rows", { sql: ps[0].sql, offset: ps[0].from, many: null }) : void runBatch(ps, what));
  const asPiece = (t: Pick): Piece => ({ n: pieceAt(ed.current?.pieces() ?? [], t.offset)?.n ?? 1, from: t.offset, to: t.offset + t.sql.length, sql: t.sql });
  const runDefault = () => {
    const t = pickTarget();
    if (t?.many) runPieces(t.many, "selection");
    else if (t) runPieces([asPiece(t)], "current");
  };
  const runCurrent = () => {
    const p = pieceAt(ed.current?.pieces() ?? [], ed.current?.caret() ?? 0);
    if (p && !refused([p])) runPieces([p], "current");
  };
  const runChecked = () => {
    const ps = ed.current?.checked() ?? [];
    if (!ps.length) return notify("No statements are checked. Click a statement's number in the editor's gutter to check it.");
    if (!refused(ps)) runPieces(ps, "checked");
  };
  const runAll = () => {
    const ps = ed.current?.pieces() ?? [];
    if (ps.length && !refused(ps)) runPieces(ps, "all");
  };
  /** Explain and Analyze look at one statement: the selection or the statement at the caret. */
  const one = (): Pick | null => {
    const t = pickTarget();
    if (t?.many) return notify("Explain and Analyze take one statement: put the caret in it, or select only that one."), null;
    return t;
  };

  /* Running ----------------------------------------------------------------------------------------------------- */

  /** One statement through the existing read-only path (limits, timeout, cancellation, history), or inside the page's
   *  transaction `tx`. Never sets state. */
  const exec = async (mode: "rows" | "explain" | "analyze", sql: string, rid: string, t0: number, tx?: string): Promise<Res> => {
    try {
      if (mode === "rows" && tx) {
        const r = await api.txExec(conn.id, tx, sql, rid, TIMEOUT_MS, settings().rowLimit);
        await nextTask(); // the rows are converted in a task of their own, not on top of the answer's parse
        // Its rows are uncommitted: nothing here offers to open them elsewhere or read them again outside the transaction.
        // The wire rows are dropped once converted: a result is kept once, as `rows`.
        return { kind: "ok", res: { ...r, rows: [] }, sql, table: resultTable(r.columns), rows: toRows(r.columns, r.rows, null), from: null, keyed: null, tx: { affected: r.affected, write: r.write, vars: r.vars, temp: r.temp, session: r.session, schema: r.schema, target: r.target, beyond: r.beyond, word: conn.engine === "mysql" && r.command === "UPDATE" ? "matched" : "affected" } };
      }
      if (mode === "rows") {
        const r = await api.runQuery(conn.id, sql, rid, TIMEOUT_MS, settings().rowLimit, "query", target);
        await nextTask(); // the rows are converted in a task of their own, not on top of the answer's parse
        // Another database's tables are not the connection tab's: its results offer no "Open in Browser" or record view.
        return { kind: "ok", res: { ...r, rows: [] }, sql, database: target, table: resultTable(r.columns), rows: toRows(r.columns, r.rows, null), ...(target ? { from: null, keyed: null } : origins(db, r.columns)) };
      }
      const x = await api.explainQuery(conn.id, sql, mode === "analyze", rid, TIMEOUT_MS, target);
      const read = x.format === "pg-json" ? (await import("../plan/pg")).readPg : (await import("../plan/mysql")).readMysql;
      let plan: Plan;
      try {
        plan = read(x.raw, sql, x.statement, x.analyzed, x.ms);
      } catch (e) {
        throw { kind: "db", message: "Could not read this plan: the server's output is not in a format Loupe understands.", code: null, position: null, detail: `${(e as Error).message}\n\n${x.raw.slice(0, 2000)}`, hint: null } satisfies DbError;
      }
      return { kind: "plan", plan, sql };
    } catch (e) {
      const err: DbError = isDbError(e) ? e : { kind: "db", message: String(e), code: null, position: null, detail: null, hint: null };
      return { kind: "error", err, sql, ms: performance.now() - t0 };
    }
  };
  /** Underline where the server pointed, when the statement still stands where it ran. */
  const markError = (id: string, out: Res, offset: number) => {
    if (out.kind !== "error" || out.err.kind !== "db") return;
    const at = errorAt(out.sql, out.err, conn.engine);
    const now = wsRef.current.tabs.find((t) => t.id === id)?.text;
    if (at != null && wsRef.current.active === id && now?.slice(offset, offset + out.sql.length) === out.sql) ed.current?.mark(offset + at, offset + wordEnd(out.sql, at), out.err.message);
  };

  /** Rows (Run), the estimated plan (Explain), or a measured plan (Analyze, only after its confirmation). */
  const run = async (mode: "rows" | "explain" | "analyze" = "rows", picked: Pick | null = mode === "rows" ? pickTarget() : one()) => {
    const id = tab.id;
    if (!picked || !picked.sql.trim() || inflight.has(tk)) return;
    if (picked.many) return void runBatch(picked.many, "selection");
    inflight.add(tk);
    const { sql, offset } = picked;
    const rid = requestId("sql");
    const t0 = performance.now();
    setRunning((r) => ({ ...r, [id]: { rid, t0 } }));
    const untrack = track(conn.id, rid);
    const out = await exec(mode, sql, rid, t0);
    untrack();
    markError(id, out, offset);
    setRunning(({ [id]: _, ...rest }) => rest);
    inflight.delete(tk);
    // The view may have been left meanwhile: the run goes on, and its result lands where the view finds it again. A page closed meanwhile has no query left.
    if (!loadSaved(key)?.tabs.some((t) => t.id === id)) return;
    setResults((x) => ({ ...x, [id]: out }));
    // Rows take focus so ↑↓ walk them straight away; anything else leaves you in the editor to fix the query.
    const first = out.kind === "ok" ? (out.rows[0]?.[KEY] as string | undefined) : undefined;
    setSel((s) => ({ ...s, [id]: first ?? null }));
    if (first !== undefined && wsRef.current.active === id) {
      ed.current?.blur();
      setPane("results");
    }
  };

  /**
   * Several statements, one after another in their order, each through the same path as a single run (its own request,
   * timeout, cancellation and history entry). Stops at the first failure; Cancel stops the current statement and skips
   * the rest. Finished results stay whatever happens after them.
   */
  const runBatch = async (pieces: (Piece & Partial<Checked>)[], what: Batch["what"], tx?: string) => {
    const id = tab.id;
    if (inflight.has(tk)) return;
    inflight.add(tk);
    stopped.delete(tk);
    const b: Batch = { id: requestId("batch"), what, tx, t0: performance.now(), steps: pieces.map((p) => ({ n: p.n, from: p.from, to: p.to, sql: p.sql, label: pieceLabel(p.sql, conn.engine), status: "pending", pending: !!tx && pendingRead(p) })) };
    const k = tk;
    if (tx) patchOpen(k, () => ({ busy: true }));
    // Wherever the view is: on screen, or kept for when it comes back. Nothing once the page is closed.
    const view = showBatch(b, (batch) => {
      if (loadSaved(key)?.tabs.some((t) => t.id === id)) setResults((x) => ({ ...x, [id]: { kind: "batch", batch } }));
    });
    const tint = (s: Step | null) => wsRef.current.active === id && ed.current?.runMarks(s ? [{ from: s.from, to: s.to, cls: "running" }] : []);
    setPick(({ [id]: _, ...rest }) => rest);
    let stop: string | null = null;
    view.now();
    try {
      for (let i = 0; i < b.steps.length; i++) {
        const s = b.steps[i];
        if (!stop && stopped.has(tk)) stop = "Not run: the batch was canceled.";
        if (stop) {
          s.status = "skipped";
          s.why = stop;
          continue;
        }
        // The script's own BEGIN or COMMIT: Loupe's transaction stands in for it. Never sent (the backend would refuse it).
        if (pieces[i].boundary && tx) {
          s.status = "handled";
          s.why = pieces[i].boundary === "begin" ? "Not sent: Loupe began the transaction in place of the script's own BEGIN." : "Not committed: Loupe does not send the script's COMMIT. Review the results, then choose Commit or Roll Back.";
          view.touch(i);
          continue;
        }
        const rid = requestId("sql");
        const t0 = performance.now();
        s.status = "running";
        setRunning((r) => ({ ...r, [id]: { rid, t0, batch: { at: i, of: b.steps.length } } }));
        tint(s);
        view.touch(i);
        const untrack = track(conn.id, rid);
        const out = await exec("rows", s.sql, rid, t0, tx);
        untrack();
        s.res = out;
        s.ms = out.kind === "ok" ? out.res.ms : out.kind === "error" ? out.ms : performance.now() - t0;
        if (out.kind === "ok") {
          s.status = "ok";
          if (tx) patchOpen(k, (p) => ({ ...countInto(p, s.sql, out.tx), ...(pieces[i].risk ? { risks: [...p.risks, pieces[i].risk!] } : {}) }));
        } else if (out.kind === "error" && out.err.kind === "cancelled") {
          s.status = "cancelled";
          stop = tx ? "Not run: the run was canceled, and the transaction ended without a commit." : "Not run: the batch was canceled.";
        } else {
          s.status = "error";
          const kind = out.kind === "error" ? out.err.kind : null;
          stop = !tx ? `Not run: statement ${s.n} failed, and a batch stops at the first error.` : kind === "connection" ? "Not run: the connection was lost, so the transaction was not committed." : kind === "timeout" ? `Not run: statement ${s.n} timed out, so the transaction was not committed.` : kind === "busy" ? "Not run: another statement is still running in this transaction, which stays open." : `Not run: statement ${s.n} failed, which rolled the transaction back.`;
          markError(id, out, s.from);
        }
        // In a transaction, every failure but "busy" ended it (the backend rolled it back before answering): it leaves
        // `open` now, so the next run begins a new one even if the "tx-ended" event has not arrived yet. The backend's own
        // message (tx.rs finish) replaces this one; until it arrives, "rolled back" is said only where the server did it.
        if (tx && out.kind === "error" && out.err.kind !== "busy") {
          const sure = out.err.kind === "db" || out.err.kind === "input" || out.err.kind === "cancelled";
          settle({ txId: tx, connId: conn.id, outcome: "rolled back", reason: out.err.kind === "cancelled" ? "cancelled" : "error", message: sure ? "Rolled back." : NOT_CONFIRMED }, false);
        }
        view.touch(i);
      }
    } finally {
      b.ms = performance.now() - b.t0;
      view.now();
      tint(null);
      if (tx) patchOpen(k, () => ({ busy: false }));
      setRunning(({ [id]: _, ...rest }) => rest);
      inflight.delete(tk);
      stopped.delete(tk);
    }
  };

  /* Writing ------------------------------------------------------------------------------------------------------ */

  /** The backend decides how a run goes before anything is sent (run_plan), and nothing moves to another way once sent:
   *  - read: read-only, on shared connections;
   *  - transaction: what Roll Back can undo begins (or joins) the page's transaction, which waits for Commit. A change, a
   *    MySQL SET @name = … or a PostgreSQL CREATE TEMP TABLE (its variables or table live on the transaction's own
   *    connection, for the statements after it) runs at once, except where one confirmation earns its place:
   *    Production, and a change to every row of a table;
   *  - script: anything Loupe's transaction cannot hold runs as written, with the SQL's own commits, at once, except
   *    on Production, where it removes data or ends inside its own transaction (rolled back), or when it cannot run
   *    now (the sheet says why);
   *  - commit / rollback: the run is only COMMIT or ROLLBACK, and ends the page's open transaction (Production asks first).
   *  `force`: a read that turned out to write (refused by the read-only run) runs in the transaction. */
  const askWrite = async (ps: Piece[], what: Batch["what"], force = false) => {
    if (inflight.has(tk) || asking) return;
    setAsking(true);
    try {
      const open = useTx.getState().open[tk];
      // A MySQL DELIMITER line is the mysql client's, not SQL: never sent, only followed.
      const sendable = ps.filter((p) => !p.directive);
      const plan = await api
        .runPlan(conn.id, sendable.map((p) => [p.n, p.sql]), ps.filter((p) => p.directive).map((p) => p.n), target, open ? open.statements : null, open ? open.txId : null, force)
        .catch((e) => (notify(`Could not check these statements, so nothing ran: ${isDbError(e) ? e.message : String(e)}`), null));
      if (!plan) return;
      if (plan.route === "refused") return notify(`Nothing ran. Statement ${plan.why[0].statements[0]}: ${plan.why[0].reason}`);
      if (plan.route === "commit") return void (production ? setCommitting(true) : commitTx(tk));
      if (plan.route === "rollback") return void rollbackTx(tk);
      if (plan.route === "script") {
        const r = plan.review;
        if (r && (production || r.blocked || r.destructive.length || r.blocks.some(([, end]) => end == null))) setScripting({ pieces: ps, review: r });
        else void runScript(ps);
        return;
      }
      if (plan.route === "read") return readPieces(ps, what);
      const pieces: Checked[] = sendable.map((p, i) => ({ ...p, ...plan.checks[i] }));
      const changes = force || pieces.some((p) => p.write || p.schema || p.boundary);
      // SET @name = …, USE, a session setting and CREATE TEMP TABLE: no data, but they exist only on the transaction's connection. Production confirms them too.
      const session = pieces.some((p) => p.vars || p.temp || p.session);
      if (((changes || session) && production) || moved(pieces).length || pieces.some((p) => p.risk || (p.write && unbounded(p.sql, conn.engine)))) setAsk({ pieces, what });
      else void runWrite(pieces, what);
    } finally {
      setAsking(false);
    }
  };
  /** After the confirmation: the open transaction, else a new one, then the statements in order. */
  const runWrite = async (ps: Piece[], what: Batch["what"]) => {
    setAsk(null);
    const id = tab.id;
    if (inflight.has(tk)) return;
    let p: Pending | undefined = useTx.getState().open[tk];
    if (!p) {
      inflight.add(tk);
      try {
        const o = await api.txOpen(conn.id, TX_IDLE.ms, target);
        p = { txId: o.txId, connId: conn.id, t0: performance.now(), isolation: o.isolation, idleMs: o.idleMs, statements: 0, affected: 0, temporary: 0, temp: false, unattributed: [], beyond: [], schema: 0, risks: [], busy: false };
        useTx.setState((s) => ({ open: { ...s.open, [tk]: p! } }));
      } catch (e) {
        const err: DbError = isDbError(e) ? e : { kind: "db", message: String(e), code: null, position: null, detail: null, hint: null };
        setResults((x) => ({ ...x, [id]: { kind: "error", err, sql: ps.map((s) => s.sql).join(";\n"), ms: 0 } }));
        return;
      } finally {
        inflight.delete(tk);
      }
    }
    await runBatch(ps, what, p.txId);
  };

  /** SQL as written (run plan "script"), after its confirmation if it needed one (sql/Script.tsx): the statements in
   *  order, on a connection of their own, with the database's own transactions. Each statement's result lands as it
   *  completes; whether each change was kept follows the backend's word, which can change later (a COMMIT further
   *  on). Cancel stops it whole. */
  const runScript = async (all: Piece[]) => {
    const ps = all.filter((p) => !p.directive);
    setScripting(null);
    const id = tab.id;
    if (inflight.has(tk)) return;
    inflight.add(tk);
    stopped.delete(tk);
    const rid = requestId("script");
    const b: Batch = { id: requestId("batch"), what: "script", t0: performance.now(), steps: ps.map((p) => ({ n: p.n, from: p.from, to: p.to, sql: p.sql, label: pieceLabel(p.sql, conn.engine), status: "pending" })), script: { open: false, summary: "" } };
    const tint = (s: Step | null) => wsRef.current.active === id && ed.current?.runMarks(s ? [{ from: s.from, to: s.to, cls: "running" }] : []);
    // The statement running, as the updates said it last; the page follows it when it shows the run.
    let running = -1;
    let shownAt = -1;
    // Channel messages can land after the answer: a late one adds the rows it carries and changes nothing else.
    let over = false;
    const view = showBatch(b, (batch) => {
      if (!loadSaved(key)?.tabs.some((t) => t.id === id)) return;
      setResults((x) => ({ ...x, [id]: { kind: "batch", batch } }));
      if (running >= 0 && running !== shownAt && !over) {
        const at = (shownAt = running);
        setRunning((r) => (r[id] ? { ...r, [id]: { ...r[id], batch: { at, of: b.steps.length } } } : r));
        tint(b.steps[at]);
      }
    });
    setPick(({ [id]: _, ...rest }) => rest);
    setRunning((r) => ({ ...r, [id]: { rid, t0: b.t0, batch: { at: 0, of: b.steps.length }, script: true } }));
    view.now();
    const untrack = track(conn.id, rid);
    const apply = (u: ScriptUpdate) => {
      if (u.at != null && u.result) {
        const s = b.steps[u.at];
        const r = u.result;
        s.res = { kind: "ok", res: { ...r, rows: [] }, sql: s.sql, table: resultTable(r.columns), rows: toRows(r.columns, r.rows, null), from: null, keyed: null, script: true };
        view.touch(u.at);
      }
      if (over && !u.done) return;
      over ||= u.done;
      // Only the statements that changed come with an update (`i`: their place), the last one with all of them.
      for (const x of u.steps) {
        const s = b.steps[x.i];
        s.status = x.status === "failed" ? "error" : x.status;
        s.fate = x.fate ?? undefined;
        s.ms = x.ms ?? undefined;
        s.why = x.note ?? undefined;
        if (x.error) s.res = { kind: "error", err: x.error, sql: s.sql, ms: x.ms ?? 0 };
        if (x.status === "running") running = x.i;
        view.touch(x.i);
      }
      b.script = { open: u.open, summary: u.summary };
    };
    try {
      apply(await api.scriptRun(conn.id, target, ps.map((p) => [p.n, p.sql]), rid, settings().rowLimit, apply));
      const failed = b.steps.find((s) => s.status === "error");
      if (failed?.res) markError(id, failed.res, failed.from);
    } catch (e) {
      // Refused before anything ran: a script already runs, or a transaction opened.
      const err: DbError = isDbError(e) ? e : { kind: "db", message: String(e), code: null, position: null, detail: null, hint: null };
      for (const s of b.steps) (s.status = "skipped"), (s.why = `Not run: ${err.message}`);
      b.script = { open: false, summary: `Not run: ${err.message}` };
    } finally {
      untrack();
      b.ms = performance.now() - b.t0;
      view.now();
      tint(null);
      setRunning(({ [id]: _, ...rest }) => rest);
      inflight.delete(tk);
    }
  };
  // Analyze runs the query: it never starts from a key, only from its button and this confirmation.
  const production = conn.environment === "production";
  const [confirm, setConfirm] = useState<Pick | null>(null);
  const askAnalyze = () => {
    const picked = one();
    if (!busy && picked) setConfirm(picked);
  };

  /** Show another statement's result of a batch; nothing runs again. */
  const pickStep = (i: number) => {
    if (res?.kind !== "batch") return;
    const n = Math.max(0, Math.min(res.batch.steps.length - 1, i));
    setPick((p) => ({ ...p, [tab.id]: n }));
  };
  /** Select the statement a result came from, when it still reads as it did. */
  const reveal = (s: Step) => {
    const now = tab.text;
    if (now.slice(s.from, s.to) === s.sql) return ed.current?.reveal(s.from, s.to);
    const at = now.indexOf(s.sql);
    if (at >= 0 && now.indexOf(s.sql, at + 1) < 0) return ed.current?.reveal(at, at + s.sql.length);
    notify(`Statement ${s.n} has changed in the editor since it ran.`);
  };

  // Esc moves between editor and results; ⌘↵ runs from either, ⌘⇧↵ runs all; ⌘E explains (never Analyze); ⌘. cancels;
  // ⌘⇧R refreshes the schema; ⌥← ⌥→ step through a batch's results.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (document.querySelector(".scrim, .pop, .jf")) return;
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === "." && mod) return (e.preventDefault(), cancel());
      // ⌥⇧F by key position: on macOS the Option key turns F into a typed character (Ï on a US layout).
      if (e.code === "KeyF" && e.altKey && e.shiftKey && !mod) return (e.preventDefault(), format());
      if (e.key.toLowerCase() === "r" && mod && e.shiftKey) return (e.preventDefault(), void refresh());
      if (pane !== "results") return;
      if (e.key === "Escape") (e.preventDefault(), focusEditor());
      else if (e.key === "Enter" && mod && e.shiftKey) (e.preventDefault(), runAll());
      else if (e.key === "Enter" && mod) (e.preventDefault(), runDefault());
      else if (e.key.toLowerCase() === "e" && mod && !e.shiftKey && !e.altKey) (e.preventDefault(), void run("explain"));
      else if (e.altKey && !mod && step && (e.key === "ArrowLeft" || e.key === "ArrowRight") && res?.kind === "batch") {
        e.preventDefault();
        pickStep(res.batch.steps.indexOf(step) + (e.key === "ArrowRight" ? 1 : -1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // The body's height, for the split. A reading of 0 (the page laid out while hidden) is not a size: it would squeeze
  // the editor to nothing when results appear, so it is skipped, and the height is read again as they do. The last
  // reading starts the next query page shown, so it lays out once, at its size.
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => el.clientHeight > 0 && el.clientHeight !== lastBodyH && setBodyH((lastBodyH = el.clientHeight));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [showRes]);

  // The sidebar inserts a chosen table at the caret.
  const onInsert = (e: Event) => {
    const caret = ed.current?.caret() ?? 0;
    const before = tab.text[caret - 1];
    ed.current?.insert((before && !/[\s(,]/.test(before) ? " " : "") + (e as CustomEvent<string>).detail);
  };
  const insertRef = useRef(onInsert);
  insertRef.current = onInsert;
  useEffect(() => {
    const h = (e: Event) => insertRef.current(e);
    window.addEventListener(INSERT_EVENT, h);
    return () => window.removeEventListener(INSERT_EVENT, h);
  }, []);

  // The divider: only the panels resize. The press never reaches the editor, so its selection, caret and focus stay (ui/drag.ts).
  const drag = (e: PointerEvent<HTMLDivElement>) =>
    startDrag(e, "y", (m) => {
      const r = bodyRef.current!.getBoundingClientRect();
      set({ sqlEditorHeight: clamp(m.clientY - r.top, MIN_ED, Math.max(MIN_ED, r.height - MIN_RES)) });
    });

  // A .sql file dropped on the editor (Tauri's native file drop): into this page when it is empty, else into a new
  // query page, so nothing written is ever replaced. It is only loaded: nothing runs.
  const edBox = useRef<HTMLElement>(null);
  const [dropping, setDropping] = useState<{ name: string; ok: boolean } | null>(null);
  const openDropped = async (paths: string[]) => {
    const notify = (m: string) => useStore.getState().notify(m);
    const file = paths.find((p) => /\.sql$/i.test(p));
    if (!file) return notify(`${baseName(paths[0] ?? "")} is not a .sql file. Only SQL files open in the query editor.`);
    try {
      const f = await api.readSqlFile(file);
      if (!tab.text.trim()) {
        ed.current?.replace(f.text);
        // What is on disk is saved already: the page is not "changed" until it is edited.
        setWs((w) => ({ ...w, tabs: w.tabs.map((t) => (t.id === tab.id ? { ...t, name: f.name, text: f.text, base: f.text } : t)) }));
        ed.current?.select(0, 0);
        ed.current?.focus();
      } else {
        useStore.getState().set({ sqlText: f.text, sqlName: f.name, sqlDb: tab.db ?? "" });
        useStore.getState().openPage({ ws: "sql" }, { reuse: false });
      }
      if (paths.length > 1) notify(`Opened ${f.name}. Files open one at a time; ${paths.length === 2 ? "the other file was" : `the other ${paths.length - 1} files were`} left alone.`);
    } catch (e) {
      notify(isDbError(e) ? e.message : String(e));
    }
  };
  const dropRef = useRef(openDropped);
  dropRef.current = openDropped;
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let off: (() => void) | undefined;
    let gone = false;
    let paths: string[] = [];
    // Positions arrive in physical pixels; the editor's box is in CSS pixels.
    const over = (p: { x: number; y: number }) => {
      const r = edBox.current?.getBoundingClientRect();
      const s = window.devicePixelRatio || 1;
      return !!r && p.x / s >= r.left && p.x / s <= r.right && p.y / s >= r.top && p.y / s <= r.bottom;
    };
    const target = () => {
      const sql = paths.find((p) => /\.sql$/i.test(p));
      return { name: baseName(sql ?? paths[0] ?? ""), ok: !!sql };
    };
    getCurrentWebview()
      .onDragDropEvent(({ payload: p }) => {
        if (p.type === "enter") paths = p.paths;
        if (p.type === "enter" || p.type === "over") setDropping(over(p.position) ? target() : null);
        else if (p.type === "leave") setDropping(null);
        else if (p.type === "drop") {
          setDropping(null);
          if (over(p.position)) void dropRef.current(p.paths);
        }
      })
      .then((f) => (gone ? f() : (off = f)))
      .catch(() => undefined);
    return () => {
      gone = true;
      off?.();
    };
  }, []);

  /** Open the record behind a result row (same key format as model.keyOf). */
  const openRecord = (k: unknown) => {
    if (shownRes?.kind !== "ok" || !shownRes.keyed) return;
    const r = shownRes;
    const row = r.rows.find((x) => x[KEY] === k);
    if (!row) return;
    const vals = r.keyed!.cols.map((c) => row[c]);
    useStore.getState().openPage({ ws: "browse", table: r.keyed!.table.id, pk: vals.length === 1 ? String(vals[0]) : JSON.stringify(vals.map(String)) });
  };

  const ok = shownRes?.kind === "ok" ? shownRes : null;
  const err = shownRes?.kind === "error" ? shownRes : null;
  // A single run in flight over the previous result. In a batch, finished results stay fully usable while others run.
  const rbusy = busy && !step;
  const gridKey = step && res?.kind === "batch" ? `sql:${tab.id}:${res.batch.id}:${step.n}` : `sql:${tab.id}`;
  // Transposed or not is the page's choice, whatever runs in it next (every result of a batch too).
  const flipKey = `sql:${tab.id}`;
  const flipped = useStore((s) => !!s.transposed[flipKey]);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const xp = ok ? explorations.get(ok) : undefined;
  const setXp = (x: Xp | null) => {
    if (!ok) return;
    if (x) explorations.set(ok, x);
    else explorations.delete(ok);
    redraw();
  };
  // The rows on screen: the result's own, narrowed by the exploration steps. The result itself is never changed.
  const shown = useMemo(() => (ok && xp?.steps.length ? ok.rows.filter((r) => xp.steps.every((s) => s.test(r))) : (ok?.rows ?? [])), [ok, xp]);
  const explorePick = (c: Choice) => {
    const col = ok?.table.columns.find((x) => x.name === xp?.column);
    if (col && xp) setXp({ ...xp, steps: [...xp.steps, { label: choiceLabel(col.name, c), test: choiceTest(col, c) }] });
  };
  if (!found) return <div className="sql" />;

  return (
    <div className="sql">
      <header className={`sql-bar ${pending ? "write" : ""} ${pending && production ? "prod" : ""}`}>
        <span className="sql-fill" />
        <span className="sql-engine" style={{ color: conn.engine === "postgres" ? "var(--pg)" : "var(--my)" }}>
          {conn.version}
        </span>
        <DbChip databases={session.databases} current={target ?? db.name} other={!!target} locked={!!busy || !!pending} onPick={(d) => setWs((w) => ({ ...w, tabs: w.tabs.map((t) => (t.id === tab.id ? { ...t, db: d === home ? undefined : d } : t)) }))} />
        <button className="btn icon" aria-label="Refresh schema" data-tip="Refresh schema for completion  ⌘⇧R" disabled={refreshing} onClick={() => void refresh()}>
          <ArrowClockwise size={13} className={refreshing ? "spin" : ""} />
        </button>
        <button className="btn icon" aria-label="Format SQL" data-tip="Format SQL: the selection, else everything. Nothing runs.  ⌥⇧F" onClick={format}>
          <TextAlignLeft size={13} />
        </button>
        {busy ? (
          <button className="btn outline" onClick={cancel}>
            <Stop size={10} weight="fill" />
            Cancel
            <kbd>⌘.</kbd>
          </button>
        ) : (
          <>
            <button className="btn outline" onClick={() => void run("explain")} data-tip="Show the plan the database would use. Nothing runs.">
              <TreeStructure size={12} />
              Explain
              <kbd>⌘E</kbd>
            </button>
            <button className="btn outline" onClick={askAnalyze} data-tip="Run the query and measure each step of its plan">
              <Gauge size={12} />
              Analyze…
            </button>
            <RunButton st={st} ed={ed} engine={conn.engine} onRun={runDefault} onCurrent={runCurrent} onSelection={() => { const s = selectionPieces(); if (s && s.pieces.length && !refused(s.pieces)) runPieces(s.pieces.length === 1 ? [{ ...s.pieces[0], sql: s.text, from: s.from }] : s.pieces, "selection"); }} onChecked={runChecked} onAll={runAll} />
          </>
        )}
      </header>
      {catErr && (
        <div className="banner bad" role="alert">
          <span className="banner-text">
            <b>Could not read {target}.</b> {catErr.message}
          </span>
        </div>
      )}
      {tab.agent && (
        <div className={`banner sql-agent ${production ? "warn" : ""}`} role="note">
          <span className="banner-text">
            <b>From {tab.agent.client}</b> for {conn.name}
            {runsIn ? ` · ${runsIn}` : ""} <EnvBadge env={conn.environment} /> Nothing has run: review it, then run it yourself.
          </span>
        </div>
      )}

      <div className="sql-body" ref={bodyRef}>
        <section ref={edBox} className={`sql-ed ${pane === "editor" ? "focus" : ""}${dropping ? " dropping" : ""}`} style={{ flex: showRes ? `0 0 ${edH}px` : "1 1 auto" }} aria-label="Query editor">
          <SqlEditor
            apiRef={ed}
            value={tab.text}
            docKey={`${key}/${tab.id}`}
            db={cat}
            ariaLabel="SQL"
            onChange={setText}
            onRun={runDefault}
            onRunAll={runAll}
            onStatements={(s) => (remember(), stmtSeen.set(tk, s), setSt((p) => (p.count === s.count && p.current?.n === s.current?.n && p.current?.problem === s.current?.problem && p.checked === s.checked && p.selection === s.selection ? p : s)))}
            onExplain={() => void run("explain")}
            onEscape={() => {
              if (!res) return false;
              focusResults();
              return true;
            }}
            onFocus={() => setPane("editor")}
            onScroll={remember}
          />
          {dropping && (
            <div className={`sql-drop${dropping.ok ? "" : " bad"}`} aria-live="polite">
              <span>{!dropping.ok ? `${dropping.name} is not a .sql file` : tab.text.trim() ? `Open ${dropping.name} in a new query page` : `Open ${dropping.name} here`}</span>
            </div>
          )}
        </section>

        {showRes && (
          <>

        <div
          className="sql-div"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize editor"
          tabIndex={0}
          onPointerDown={drag}
          onDoubleClick={() => set({ sqlEditorHeight: null })}
          data-tip={fixedH == null ? "Drag to resize" : "Drag to resize · double-click to reset"}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              set({ sqlEditorHeight: clamp(edH + (e.key === "ArrowUp" ? -20 : 20), MIN_ED, maxEd) });
            }
          }}
        />

        <section
          className={`sql-res ${pane === "results" && ok ? "focus" : ""} ${rbusy ? "busy" : ""} ${step ? "batch" : ""}`}
          aria-label="Results"
          aria-busy={!!busy}
          onMouseDown={() => ok && (ed.current?.blur(), setPane("results"))}
        >
          {res?.kind === "batch" && step && (res.batch.steps.length > 1 || res.batch.script) && (
            <BatchBar batch={res.batch} shown={step} busy={busy} outcome={outcome} onPick={(i) => pickStep(i)} onReveal={reveal} />
          )}
          {step && !step.res && <StepWait step={step} batch={(res as { batch: Batch }).batch} busy={busy} />}
          {!res && busy && (
            <div className="sql-empty sql-wait">
              <div>
                <span className="label">Results</span>
                <h3>
                  Running for <Elapsed since={busy.t0} />
                </h3>
                <p>Waiting on {conn.version}. Cancel stops the query on the server.</p>
                <div className="sql-keys">
                  <kbd>⌘</kbd>
                  <kbd>.</kbd>
                  <span>cancels</span>
                </div>
              </div>
            </div>
          )}

          {err && (err.err.kind === "cancelled" || err.err.kind === "timeout") && (
            <div className="sql-empty">
              <div>
                <span className="label">Results</span>
                <h3>{err.err.kind === "cancelled" ? `Canceled after ${took(err.ms)}` : `Timed out after ${took(TIMEOUT_MS)}`}</h3>
                <p>
                  {err.err.kind === "cancelled"
                    ? "The query was stopped before it finished. No rows were returned."
                    : "The query ran past the time limit and was stopped. Narrow it with a WHERE clause or a smaller LIMIT."}
                  {endNote && ` ${endNote}`}
                </p>
              </div>
            </div>
          )}

          {err && err.err.kind !== "cancelled" && err.err.kind !== "timeout" && (
            <div className="sql-err" role="alert">
              <div className="sql-trace">
                <div className="head">{err.err.kind === "db" ? `ERROR${err.err.code ? ` ${err.err.code}` : ""}: ${err.err.message}` : err.err.message}</div>
                {err.err.position != null &&
                  (() => {
                    const at = locate(err.sql, err.err.position);
                    return (
                      <>
                        <div className="src">{`LINE ${at.no}: ${at.line}`}</div>
                        <div className="caret">{" ".repeat(`LINE ${at.no}: `.length + at.col) + "^"}</div>
                      </>
                    );
                  })()}
              </div>
              {err.err.detail && <p>{err.err.detail}</p>}
              {err.err.hint && <p>Hint: {err.err.hint}</p>}
              {res?.kind === "batch" && res.batch.script && step?.why && <p>{step.why}</p>}
              {err.err.code && READ_ONLY.has(err.err.code) && !(res?.kind === "batch" && (res.batch.tx || res.batch.script)) && (
                <p className="wm-offer">
                  It looked like a read, so it ran read-only, and the database refused it: it changes data or locks rows, which needs a transaction that can write.{" "}
                  <button
                    className="link"
                    onClick={() => {
                      const from = step?.from ?? Math.max(0, tab.text.indexOf(err.sql));
                      void askWrite([{ n: step?.n ?? pieceAt(ed.current?.pieces() ?? [], from)?.n ?? 1, from, to: from + err.sql.length, sql: err.sql }], "current", true);
                    }}
                  >
                    Run it in a transaction
                  </button>{" "}
                  you review, then Commit or Roll Back.
                </p>
              )}
              {endNote && <p className="wm-rolled">{endNote}</p>}
            </div>
          )}

          {shownRes?.kind === "plan" && (
            <Loading>
              <PlanView key={`${shownRes.plan.statement}/${shownRes.plan.ms}`} plan={shownRes.plan} db={cat} />
            </Loading>
          )}

          {ok && (
            <>
              <div className="sql-rh">
                <span className="t-tb mono">{ok.res.command}</span>
                {ok.tx?.write && !rbusy && (
                  <b className="wm-affected" data-tip={ok.tx.word === "matched" ? "MySQL counts the rows the UPDATE matched, including rows it left unchanged" : undefined}>
                    — {txRows(ok.tx)}
                  </b>
                )}
                {outcome && res?.kind === "batch" && res.batch.steps.length === 1 && <TxPill outcome={outcome} />}
                <span className="sql-stat">
                  {rbusy ? (
                    <>
                      Running <Elapsed since={busy.t0} /> · previous result
                    </>
                  ) : (
                    <>
                      {ok.table.columns.length ? `${plural(ok.rows.length, "row")}${ok.tx?.write ? " returned" : ""}` : ok.tx ? "no rows returned" : plural(ok.res.rowCount, "row")} · {took(ok.res.ms)}
                      {ok.res.hasMore && (
                        <span className="sql-more">
                          {" "}
                          · First {plural(ok.res.cap, "row")} · {ok.res.explicitLimit ? "safety cap" : "default limit"}
                          {!ok.res.explicitLimit && (
                            <>
                              {" "}
                              <button className="link" onClick={() => set({ settingsOpen: true })} data-tip="Change the default row limit in Settings" aria-label="Change the default row limit">
                                Change
                              </button>
                            </>
                          )}
                        </span>
                      )}
                      {xp && xp.steps.length > 0 && (
                        <span className="sql-more">
                          {" "}
                          · <b>{grouped(shown.length)}</b> shown by exploration{" "}
                          <button className="link" onClick={() => setXp({ ...xp, steps: [] })} data-tip="Show every loaded row again. Nothing is run.">
                            Show all
                          </button>
                        </span>
                      )}
                    </>
                  )}
                </span>
                {!rbusy && ok.rows.length > 0 && (
                  <span className="sql-focus-hint">
                    {pane === "results" ? (
                      <>
                        <kbd>{flipped ? "←→" : "↑↓"}</kbd> rows {ok.keyed && <><kbd>↵</kbd> inspect </>}
                        <kbd>Esc</kbd> editor
                      </>
                    ) : (
                      <>
                        <kbd>Esc</kbd> to results
                      </>
                    )}
                  </span>
                )}
                {!rbusy && ok.rows.length > 0 && <TransposeButton k={flipKey} />}
                {!rbusy && ok.table.columns.length > 0 && <ExportMenu gridKey={gridKey} table={ok.table} rows={shown} source={ok.tx || ok.script ? null : { kind: "sql", sql: ok.sql, database: ok.database }} name={`${tab.name || "query"}${step ? ` statement ${step.n}` : ""}`} />}
                {!rbusy && ok.from && (
                  <button className="btn outline" onClick={() => useStore.getState().openPage({ ws: "browse", table: ok.from!.id, pk: null })}>
                    Browse rows
                    <ArrowSquareOut size={12} />
                  </button>
                )}
              </div>
              {ok.rows.length ? (
                <div className="sql-split">
                  <div className="sql-grid">
                    <ResultGrid
                      runs={key}
                      selKey={selKey}
                      key={gridKey}
                      table={ok.table}
                      rows={shown}
                      gridKey={gridKey}
                      keepState={!!step}
                      transposeKey={flipKey}
                      onOpen={ok.keyed ? openRecord : undefined}
                      onExplore={(c) => setXp({ column: c, steps: xp?.steps ?? [] })}
                      exploring={xp?.column ?? null}
                      empty="No loaded rows match these exploration steps."
                    />
                  </div>
                  {xp?.column && (
                    <ResultExplorer
                      key={xp.column}
                      table={ok.table}
                      column={xp.column}
                      rows={shown}
                      total={ok.rows.length}
                      capped={ok.res.hasMore ? ok.rows.length : null}
                      steps={xp.steps.map((s) => s.label)}
                      onPick={explorePick}
                      onUndo={() => setXp({ ...xp, steps: xp.steps.slice(0, -1) })}
                      onReset={() => setXp({ ...xp, steps: [] })}
                      onClose={() => setXp(xp.steps.length ? { ...xp, column: null } : null)}
                    />
                  )}
                </div>
              ) : (
                <div className="sql-empty">
                  <div>
                    <h3>{ok.tx?.write ? `${ok.res.command} — ${txRows(ok.tx)}` : ok.tx?.vars ? "User variables set" : ok.tx?.temp ? "Temporary table created" : ok.tx?.session ? `${ok.res.command} done` : ok.tx?.schema ? `${ok.res.command} — schema changed` : ok.table.columns.length ? "No rows" : `${ok.res.command} completed`}</h3>
                    <p>
                      {ok.script
                        ? step?.fate
                          ? FATE_TEXT[step.fate]
                          : ok.table.columns.length
                            ? "The query ran and returned no rows."
                            : `${plural(ok.res.rowCount, "row")} reported by ${conn.version}.`
                        : ok.tx?.write || ok.tx?.schema
                        ? { uncommitted: "Not committed. Review it, then Commit or Roll Back in the transaction bar above.", committed: "Committed.", "rolled back": "Rolled back: this change was not kept.", "not committed": "Not committed: the server did not confirm the rollback. It discards the transaction when it notices the connection closed.", unknown: "Outcome unknown: COMMIT was sent, but its outcome could not be confirmed. The changes may or may not have been committed. Check the data before running anything again." }[outcome ?? "uncommitted"]
                        : ok.tx?.vars
                          ? VARS_NOTE
                          : ok.tx?.temp
                            ? TEMP_NOTE
                            : ok.tx?.session
                              ? "It lasts until this transaction ends, on the transaction's own connection: no other query sees it."
                            : ok.table.columns.length
                              ? "The query ran and returned no rows."
                              : `The command returned no rows. ${plural(ok.res.rowCount, "row")} reported by ${conn.version}.`}
                    </p>
                    {ok.tx?.write && ok.tx.target === "temporary" && <p>These rows are in a temporary table: Commit and Roll Back discard them, and they do not count as persistent changes.</p>}
                    {ok.tx?.write && ok.tx.target === "unknown" && <p>Which table these rows are in could not be told (a WITH may write several), so they count as persistent changes.</p>}
                    {ok.tx?.beyond && <p>{ok.tx.beyond}</p>}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
          </>
        )}
      </div>
      {confirm && (
        <AnalyzeConfirm
          conn={conn}
          database={target ?? db.name}
          sql={confirm.sql}
          timeoutMs={TIMEOUT_MS}
          onClose={() => setConfirm(null)}
          onRun={() => {
            const picked = confirm;
            setConfirm(null);
            void run("analyze", picked);
          }}
        />
      )}
      {ask && (
        <WriteConfirm
          conn={conn}
          database={target ?? db.name}
          pieces={ask.pieces}
          pending={pending}
          onClose={() => setAsk(null)}
          onRun={() => void runWrite(ask.pieces, ask.what)}
        />
      )}
      {scripting && <ScriptConfirm conn={conn} database={target ?? db.name} pieces={scripting.pieces} review={scripting.review} onClose={() => setScripting(null)} onRun={() => void runScript(scripting.pieces)} />}
      {committing && pending && (
        <CommitConfirm
          conn={conn}
          database={target ?? db.name}
          pending={pending}
          onClose={() => setCommitting(false)}
          onCommit={() => {
            setCommitting(false);
            void commitTx(tk);
          }}
        />
      )}
    </div>
  );
}
