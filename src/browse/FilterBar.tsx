// The Browse filter: one line of SQL (a WHERE condition), checked by the server before it applies.
// Adopted from Tabularis: a plain SQL input with column completion that shows the type, ↵ commits, an applied filter
// reads as one condition, cell values turn into `col = 'v'` / IS NULL / LIKE … ESCAPE clauses and are ANDed on
// (the existing clause is parenthesised only when it holds an OR). Left out: its structured panel, ORDER BY and LIMIT inputs.
import { useEffect, useRef, useState } from "react";
import { FunnelSimple, X } from "@phosphor-icons/react";
import { api, isDbError, type DbError } from "../data/api";
import { useLive } from "../data/live";
import type { Column, Table } from "../data/model";
import { quoteIdent } from "../sql/dialect";
import { combine } from "../sql/condition";
import { SqlEditor, type SqlEditorApi } from "../sql/SqlEditor";
import { useDb, useStore } from "../store";
import { typing } from "../App";
import { loadedRows } from "./usePages";
import "../styles/sql.css";

export { combine, conditionOf, quoteLiteral, type Cond } from "../sql/condition";

/** AND one SQL condition onto a table's filter and apply it. A side with a top-level OR is parenthesised. */
export function appendCondition(tableId: string, sql: string): void {
  const s = useStore.getState();
  const conn = s.history[s.cursor].conn;
  const engine = useLive.getState().configs.find((c) => c.id === conn)?.engine ?? "postgres";
  s.set({ where: { ...s.where, [tableId]: combine(engine, s.where[tableId] ?? "", sql) } });
}

/** Replace a table's filter ("" clears it). */
export function setWhere(tableId: string, sql: string): void {
  const s = useStore.getState();
  s.set({ where: { ...s.where, [tableId]: sql } });
}

const bars = new Map<string, SqlEditorApi>();

/** Focus a table's filter bar; with a column, start a new condition on it and offer operators. */
export function focusFilter(tableId: string, column?: string, engine: "postgres" | "mysql" = "postgres"): void {
  const bar = bars.get(tableId);
  if (!bar) return;
  bar.focus();
  if (!column) return;
  const cur = useStore.getState().where[tableId] ?? "";
  bar.replace(`${cur ? `${cur} AND ` : ""}${quoteIdent(engine, column)} `);
  bar.end();
  bar.complete();
}

/* Recent filters per table ------------------------------------------------------------ */

const HISTORY = "loupe.filter-history.v1";
const recent = (k: string): string[] => {
  try {
    return (JSON.parse(localStorage.getItem(HISTORY) ?? "{}")[k] as string[] | undefined) ?? [];
  } catch {
    return [];
  }
};
const remember = (k: string, text: string) => {
  try {
    const all = JSON.parse(localStorage.getItem(HISTORY) ?? "{}");
    all[k] = [text, ...((all[k] as string[] | undefined) ?? []).filter((x) => x !== text)].slice(0, 10);
    localStorage.setItem(HISTORY, JSON.stringify(all));
  } catch {
    /* history is a convenience */
  }
};

/** Values of a column in the rows already loaded, most frequent first. */
const samplesOf = (conn: string, t: Table) => (col: Column): string[] => {
  const freq = new Map<string, number>();
  for (const r of loadedRows(conn, t.id).slice(0, 500)) {
    const v = r[col.name];
    if (v == null || typeof v === "object") continue;
    const s = String(v);
    if (s.length <= 80) freq.set(s, (freq.get(s) ?? 0) + 1);
  }
  return [...freq].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([s]) => s);
};

const wordEnd = (text: string, from: number) => {
  let to = from;
  while (to < text.length && /[\w$.]/.test(text[to])) to++;
  return Math.max(to, from + 1);
};

export function FilterBar({ t }: { t: Table }) {
  const { conn, db } = useDb();
  const applied = useStore((s) => s.where[t.id] ?? "");
  const [draft, setDraft] = useState(applied);
  const [err, setErr] = useState<DbError | null>(null);
  const [busy, setBusy] = useState(false);
  const [focused, setFocused] = useState(false);
  const ed = useRef<SqlEditorApi>(null);
  const hist = useRef({ i: -1, base: "", own: false });
  const key = `${conn.id}|${t.id}`;

  // The applied filter changed (here or from a cell menu): the bar shows it.
  useEffect(() => {
    setDraft(applied);
    setErr(null);
  }, [applied]);

  useEffect(() => {
    if (ed.current) bars.set(t.id, ed.current);
    return () => void bars.delete(t.id);
  }, [t.id]);

  // `/` reaches the filter first (capture), before the sidebar's own handler.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || typing(e) || document.querySelector(".scrim, .jf, .pop")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      ed.current?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const apply = (text: string) => {
    useStore.getState().set({ where: { ...useStore.getState().where, [t.id]: text } });
    if (text) remember(key, text);
  };

  const inFlight = useRef(false);
  const submit = async () => {
    // One check at a time: ↵ and ⌘↵ pressed together, or pressed again while the server checks, submit once.
    if (inFlight.current) return;
    // A typed leading `where` is the prefix the bar already shows.
    const body = draft.replace(/^\s*where\s+/i, "");
    const text = body.trim();
    if (text === applied) return void (text !== draft.trim() && ed.current?.replace(text));
    if (!text) return apply("");
    const lead = draft.length - body.trimStart().length;
    inFlight.current = true;
    setBusy(true);
    setErr(null);
    try {
      await api.validateWhere(conn.id, t.schema, t.name, text);
      apply(text);
    } catch (e) {
      const d: DbError = isDbError(e) ? e : { kind: "db", message: String(e), code: null, position: null, detail: null, hint: null };
      setErr(d);
      if (d.position != null) ed.current?.mark(lead + d.position - 1, wordEnd(draft, lead + d.position - 1), d.message);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const revert = () => {
    hist.current.i = -1;
    ed.current?.replace(applied);
    setErr(null);
  };

  const onHistory = (dir: -1 | 1) => {
    const list = recent(key);
    const h = hist.current;
    if (!list.length || (h.i < 0 && dir === 1)) return false;
    if (h.i < 0) h.base = draft;
    h.i = Math.max(-1, Math.min(h.i + (dir === -1 ? 1 : -1), list.length - 1));
    h.own = true;
    ed.current?.replace(h.i < 0 ? h.base : list[h.i]);
    h.own = false;
    ed.current?.end();
    return true;
  };

  const text = db.engine === "postgres" ? "ilike '%text%'" : "like '%text%'";
  const word = t.columns.find((c) => c.kind === "text" || c.kind === "enum");
  const num = t.columns.find((c) => c.kind === "int" || c.kind === "num");
  const placeholder = `${(word ?? t.columns[0])?.name ?? "column"} ${text}${num ? ` and ${num.name} > 0` : ""}`;
  const dirty = draft.trim() !== applied;

  return (
    <div className={`fb${applied ? " on" : ""}${dirty ? " dirty" : ""}${err ? " bad" : ""}${focused ? " focus" : ""}`}>
      <FunnelSimple size={13} className="fb-ico" />
      <span className="fb-kw">where</span>
      <SqlEditor
        mode="filter"
        apiRef={ed}
        value={draft}
        docKey={key}
        db={db}
        table={t}
        samples={samplesOf(conn.id, t)}
        placeholder={placeholder}
        ariaLabel={`Filter rows of ${t.name}`}
        id="row-filter"
        className="fb-ed"
        onChange={(v) => {
          if (!hist.current.own) hist.current.i = -1;
          setDraft(v);
          if (err) setErr(null);
        }}
        onSubmit={() => void submit()}
        onEscape={() => {
          if (dirty) return revert(), true;
          if (focused) return ed.current?.blur(), true;
          return false;
        }}
        onHistory={onHistory}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
      />
      {busy ? (
        <span className="fb-hint">Checking…</span>
      ) : dirty ? (
        <span className="fb-hint">
          <kbd>↵</kbd> apply
        </span>
      ) : !applied && !focused ? (
        <kbd className="fb-slash">/</kbd>
      ) : null}
      {(applied || draft) && (
        <button
          className="fb-x"
          aria-label="Clear filter"
          data-tip="Clear filter"
          onClick={() => {
            apply("");
            ed.current?.replace("");
            setErr(null);
          }}
        >
          <X size={10} weight="bold" />
        </button>
      )}
      {err && (
        <div className="fb-err" role="alert">
          {err.message}
          {err.hint ? ` ${err.hint}` : ""}
        </div>
      )}
    </div>
  );
}
