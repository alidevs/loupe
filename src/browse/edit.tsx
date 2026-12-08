// Quick editing of one cell: an inline editor, then a confirmation sheet that shows exactly what will run.
// Nothing reaches the database before Confirm; the write itself is the backend's dedicated path (apply_edit).
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { CaretRight, Check, Prohibit, WarningCircle } from "@phosphor-icons/react";
import { api, isDbError, requestId, type ConnConfig, type DbError, type EditPreview, type EditRequest, type Value } from "../data/api";
import { useLive } from "../data/live";
import { jsonCell, KEY, keyOf, keyValues, toRows, type Column, type Row, type Table } from "../data/model";
import { parseJson } from "../lib/json";
import { listDiff, listOf, literalOf, parseLiteral, type Elem } from "../lib/pgarray";
import { resolve, useStore } from "../store";
import { EnvBadge } from "../ui/Env";
import { Tag } from "../ui/Value";
import { ArrayChips, ElemTok, HlArea, lexJson, lexPgArray, lexSql, Toks } from "../ui/Syntax";
import { ArrayControl, arrayDraft, arrayProblem, sameArray, type ArrayDraft } from "./ArrayEdit";
import { loadedRows } from "./usePages";
import { extraDigits, fromPicker, temporalOf, toPicker, withZone, zoneOf, type Temporal } from "./temporal";
import { plural } from "../lib/format";

type Draft = ArrayDraft;
interface Job {
  conn: ConnConfig;
  table: Table;
  row: Row;
  column: Column;
  anchor: DOMRect | null;
  stage: "edit" | "review";
  draft: Draft;
  proposed: string | null;
}

const useEdit = create<{ job: Job | null; version: number }>(() => ({ job: null, version: 0 }));
const close = () => useEdit.setState({ job: null });
const notify = (text: string) => useStore.getState().notify(text);
/** Bumps after an edit lands in the loaded rows, so a view showing them re-reads. */
export const useEditVersion = () => useEdit((s) => s.version);

/* Who may edit what ---------------------------------------------------------- */

const BINARY_PG = /^bytea\b/i;
const BINARY_MY = /^(binary|varbinary|tinyblob|blob|mediumblob|longblob|bit|geometry|point|linestring|polygon)\b/i;

/** Null when the cell can be edited; otherwise the reason, in words for the person. `short`: a few words, for a menu hint. */
export function cellEditBlocker(t: Table, row: Row, col: Column, short = false): string | null {
  if (t.id === "result") return short ? "read-only" : "Query results are read-only. Open the table to edit it.";
  if (t.kind !== "table" && t.kind !== "partitioned table") return short ? t.kind : `${t.kind[0].toUpperCase()}${t.kind.slice(1)}s cannot be edited.`;
  if (!t.pk.length) return short ? "no primary key" : "No primary key, so Loupe cannot tell which row to change.";
  const missing = t.pk.find((p) => row[p] === undefined);
  if (missing) return short ? "key not loaded" : `Primary key column ${missing} is not loaded for this row.`;
  const s = useStore.getState();
  const engine = resolve(s.history[s.cursor])?.conn.engine;
  if ((engine === "mysql" ? BINARY_MY : BINARY_PG).test(col.type)) return short ? "binary column" : "Binary columns cannot be edited here.";
  return null;
}

/* What the editor holds -------------------------------------------------------- */

const prettyJson = (v: unknown) => JSON.stringify(v, null, 2);

function textOf(col: Column, v: unknown): string {
  if (v === null || v === undefined) return "";
  if (col.kind === "bool" && typeof v !== "number") return v === true || v === "1" || v === "true" || v === "t" ? "true" : "false";
  // A TINYINT(1) holding a number other than 0 or 1 opens as that number: choosing true or false replaces it, nothing does silently.
  if (col.kind === "bool") return v === 1 ? "true" : v === 0 ? "false" : String(v);
  if (col.kind === "json") return prettyJson(v);
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}
const draftOf = (col: Column, v: unknown): Draft => (col.kind === "array" ? arrayDraft(v) : { text: textOf(col, v), isNull: v === null || v === undefined });

/** The shape a typed number must have, with a format hint. null: free text (dates and times have their own, see temporal.ts), the database decides. */
function shape(col: Column): { hint: string; ok: (s: string) => boolean } | null {
  if (col.kind === "int") return { hint: "a whole number", ok: (s) => /^-?\d+$/.test(s) };
  if (col.kind === "num") return { hint: "a number such as 12.50", ok: (s) => /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s) || /^[+-]?(nan|infinity)$/i.test(s) };
  return null;
}

/** Why the draft cannot be staged yet, or null. */
function problem(col: Column, d: Draft, tmp: Temporal | null, engine: string): string | null {
  if (d.isNull) return null;
  if (col.kind === "array") return arrayProblem(col, engine, d);
  if (col.kind === "json") {
    try {
      JSON.parse(d.text);
      return null;
    } catch (e) {
      return `Not valid JSON: ${(e as Error).message}`;
    }
  }
  if (col.kind === "bool") return d.text === "true" || d.text === "false" ? null : "Choose true or false";
  if (col.kind === "enum" && col.values?.length) return col.values.includes(d.text) ? null : "Choose one of the listed values";
  const sh = tmp ?? shape(col);
  if (!sh) return null;
  if (d.text === "") return col.nullable ? "Enter a value, or set NULL" : "Enter a value";
  return sh.ok(d.text) ? null : `Use ${sh.hint}`;
}

function sameValue(col: Column, orig: unknown, d: Draft): boolean {
  if (col.kind === "array") return sameArray(orig, d);
  if (d.isNull || orig == null) return d.isNull && orig == null;
  if (col.kind === "json") {
    try {
      return JSON.stringify(parseJson(d.text)) === JSON.stringify(orig);
    } catch {
      return false;
    }
  }
  return d.text === textOf(col, orig);
}

/* Entry point ------------------------------------------------------------------ */

/** Opens the inline editor for one cell. `anchor` is the cell (or its rect) to sit on; without it the editor opens centred. */
export function openCellEditor(a: { conn: ConnConfig; table: Table; row: Row; column: Column; anchor?: Element | DOMRect | null }) {
  const why = cellEditBlocker(a.table, a.row, a.column);
  if (why) return notify(why);
  const anchor = a.anchor instanceof Element ? a.anchor.getBoundingClientRect() : (a.anchor ?? null);
  useEdit.setState({ job: { conn: a.conn, table: a.table, row: a.row, column: a.column, anchor, stage: "edit", draft: draftOf(a.column, a.row[a.column.name]), proposed: null } });
}

/** Mounted once by the Browse view. */
export function CellEditorHost() {
  const job = useEdit((s) => s.job);
  useEffect(() => close, []);
  if (!job) return null;
  return job.stage === "edit" ? <Editor key="edit" job={job} /> : <Review key="review" job={job} />;
}

/* Inline editor ----------------------------------------------------------------- */

/** What each native control accepts at most. The exact text beside it is not limited by these. */
const PICK_RANGE = { date: { min: "0001-01-01", max: "9999-12-31" }, stamp: { min: "0001-01-01T00:00:00", max: "9999-12-31T23:59:59" }, year: { min: 1901, max: 2155 }, time: {}, interval: {} };

const PICK_LABEL = { date: "Date", time: "Time", stamp: "Date and time", year: "Year", interval: "Interval" };
const FOCUSABLE = ':is(button, input, textarea):not([disabled]):not([tabindex="-1"])';

/**
 * The editor: a title (the column, its type), one primary control for the type, quiet messages, then a footer with
 * Set NULL on the left and the actions on the right. Scalars and arrays open as a card next to the cell; JSON opens
 * as a panel.
 */
function Editor({ job }: { job: Job }) {
  const { column: col, row } = job;
  const orig = row[col.name];
  const [d, setD] = useState<Draft>(job.draft);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const first = useRef<HTMLInputElement>(null);
  const side = useRef<"below" | "above" | null>(null);
  // A date or time is held as its exact text; the native control edits only the parts it can show.
  const tmp = useMemo(() => temporalOf(job.conn.engine, col.type), [job.conn.engine, col.type]);
  const bad = problem(col, d, tmp, job.conn.engine);
  const panel = col.kind === "json";
  const isArray = col.kind === "array";
  const multi = isArray ? !!d.literal : !tmp && (panel || d.text.includes("\n") || (typeof orig === "string" && (orig.includes("\n") || orig.length > 120)));
  const lines = d.text.split("\n").length;
  const rows = panel ? 0 : Math.min(14, Math.max(multi ? 5 : 1, lines));
  const choice = col.kind === "bool" || (col.kind === "enum" && !!col.values?.length);
  const width = panel ? 760 : isArray ? 540 : multi ? 560 : tmp ? 460 : choice ? 400 : col.kind === "int" || col.kind === "num" ? 400 : Math.max(420, Math.min(560, job.anchor?.width ?? 420));
  const picker = tmp && tmp.base !== "interval" ? toPicker(tmp, d.isNull ? "" : d.text) : null;
  const pickerOff = picker && "why" in picker ? picker.why : "";
  const usePicker = !!picker && !pickerOff;
  const extra = tmp && !d.isNull ? extraDigits(tmp, d.text) : 0;

  // Next to the cell: below it when there is room, else above, never past the window's edges. JSON is centred by CSS.
  const place = () => {
    const el = box.current;
    if (!el || panel) return;
    const m = 12;
    const [w, h, vw, vh] = [el.offsetWidth, el.offsetHeight, window.innerWidth, window.innerHeight];
    const a = job.anchor;
    let top = Math.max(m, (vh - h) / 3);
    if (a) {
      side.current ??= a.bottom + 6 + h <= vh - m || a.top - 6 - h < m ? "below" : "above";
      top = side.current === "below" ? a.bottom + 6 : a.top - 6 - h;
      top = Math.max(m, Math.min(top, vh - h - m));
    }
    setPos({ left: Math.max(m, Math.min(a ? a.left : (vw - w) / 2, vw - w - m)), top });
  };
  useLayoutEffect(() => {
    place();
    const el = box.current;
    if (!el || panel) return;
    const ro = new ResizeObserver(place);
    ro.observe(el);
    window.addEventListener("resize", place);
    return () => (ro.disconnect(), window.removeEventListener("resize", place));
  }, []);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const el = area.current ?? first.current ?? box.current?.querySelector<HTMLElement>("[data-autofocus]");
    if (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && el.type === "text")) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    } else if (el) el.focus();
    else box.current?.querySelector<HTMLElement>(".ed-choice.on, .ed-choice")?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close();
    };
    const down = (e: MouseEvent) => !box.current?.contains(e.target as Node) && close();
    window.addEventListener("keydown", key, true);
    window.addEventListener("mousedown", down, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("mousedown", down, true);
      // Cancelled: back where the person was. Staged: the review sheet takes the focus.
      if (!useEdit.getState().job && before?.isConnected) before.focus({ preventScroll: true });
    };
  }, []);

  const stage = () => {
    if (bad) return;
    if (sameValue(col, orig, d)) {
      close();
      return notify("No change");
    }
    useEdit.setState({ job: { ...job, stage: "review", draft: d, proposed: d.isNull ? null : d.text } });
  };
  const toggleNull = () => setD((x) => ({ ...x, isNull: !x.isNull }));
  const pick = (text: string) => setD({ text, isNull: false });

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Keys typed here are the editor's: the grid underneath never moves or opens anything while it is open.
    e.stopPropagation();
    // Plain ⌘⌫ still deletes to the start of the line, as in any text field; adding ⇧ sets NULL.
    if (col.nullable && (e.metaKey || e.ctrlKey) && e.shiftKey && e.key === "Backspace") return (e.preventDefault(), toggleNull());
    const target = e.target as HTMLElement;
    if (e.key === "Tab") {
      // Focus stays inside the editor.
      const all = [...box.current!.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent);
      const i = all.indexOf(target);
      if (e.shiftKey ? i <= 0 : i === all.length - 1) (e.preventDefault(), all[e.shiftKey ? all.length - 1 : 0]?.focus());
      return;
    }
    if (target.classList.contains("ed-choice") && /^Arrow(Up|Down|Left|Right)$/.test(e.key)) {
      // The choices are a radio group: arrows move the choice.
      e.preventDefault();
      const all = [...box.current!.querySelectorAll<HTMLButtonElement>(".ed-choice")];
      const next = all[(all.indexOf(target as HTMLButtonElement) + (/Up|Left/.test(e.key) ? -1 : 1) + all.length) % all.length];
      next.focus();
      pick(next.dataset.v!);
      return;
    }
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    // ⌘↵ reviews from anywhere in the editor, a button included.
    if (e.metaKey || e.ctrlKey) return (e.preventDefault(), stage());
    // A button acts on ↵, except a value control (a choice, an array's boolean element): there ↵ reviews, as in a field.
    if (target.tagName === "BUTTON" && !target.classList.contains("ed-choice") && !target.classList.contains("ae-in")) return;
    const inArea = target instanceof HTMLTextAreaElement;
    if (inArea && multi) return;
    if (inArea && e.shiftKey) return;
    e.preventDefault();
    stage();
  };

  const plain = { spellCheck: false, autoCorrect: "off", autoCapitalize: "off", autoComplete: "off" } as const;
  const nullTok = d.isNull && <span className="v-null ed-nulltok">NULL</span>;
  // Bool and enum are a radio group: one tab stop, on the chosen value (else the first).
  const values = col.kind === "bool" ? ["true", "false"] : (col.values ?? []);
  const stop = !d.isNull && values.includes(d.text) ? d.text : values[0];

  const control = isArray ? (
    <ArrayControl col={col} engine={job.conn.engine} d={d} set={setD} />
  ) : choice ? (
    <div className={`ed-choices ${col.kind === "bool" ? "pair" : "list"}${d.isNull ? " nulled" : ""}`} role="radiogroup" aria-label={col.name}>
      {values.map((v) => {
        const on = !d.isNull && d.text === v;
        return (
          <button key={v} type="button" role="radio" aria-checked={on} data-v={v} tabIndex={v === stop ? 0 : -1} className={`ed-choice${on ? " on" : ""}`} onClick={() => pick(v)}>
            {col.kind === "bool" ? <span className="ed-bool">{v}</span> : <Tag v={v} />}
            {col.kind !== "bool" && <Check size={13} weight="bold" className="ed-tick" />}
          </button>
        );
      })}
    </div>
  ) : tmp ? (
    <div className={`ed-when${d.isNull ? " nulled" : ""}`}>
      {usePicker && (
        <div className="ed-pickrow">
          <label className="ed-lab-wrap">
            <span className="ed-lab">{PICK_LABEL[tmp.base]}</span>
            <input
              ref={first}
              // With no value WebKit draws today's date in the field, which would read as a value next to NULL.
              className={`ed-in ed-pick${d.isNull ? " blank" : ""}`}
              type={tmp.base === "stamp" ? "datetime-local" : tmp.base === "year" ? "number" : tmp.base}
              step={tmp.base === "date" ? undefined : 1}
              {...PICK_RANGE[tmp.base]}
              value={"value" in picker! ? picker.value : ""}
              aria-label={`${col.name}, ${PICK_LABEL[tmp.base].toLowerCase()}`}
              onChange={(e) => {
                const next = fromPicker(tmp, d.isNull ? "" : d.text, e.target.value);
                if (next !== null) pick(next);
              }}
            />
          </label>
          {tmp.zoned && (
            <label className="ed-lab-wrap ed-zone">
              <span className="ed-lab">Offset</span>
              <input className="ed-in mono" type="text" value={d.isNull ? "" : zoneOf(d.text)} placeholder="+03" {...plain} onChange={(e) => pick(withZone(d.isNull ? "" : d.text, e.target.value.replace(/[^0-9:+\-Zz]/g, "")))} />
            </label>
          )}
        </div>
      )}
      {usePicker ? (
        // The exact text: what is saved, to the last fractional digit. Quieter than the picker, editable for precision.
        <label className={`ed-exact${bad ? " bad" : ""}`}>
          <span className="ed-exact-k">Exact value</span>
          <input className="ed-exact-in" type="text" value={d.isNull ? "" : d.text} placeholder={tmp.hint} aria-label={`${col.name}, exact value`} {...plain} onChange={(e) => pick(e.target.value)} />
          {nullTok}
        </label>
      ) : (
        <label className="ed-lab-wrap">
          <span className="ed-lab">{PICK_LABEL[tmp.base]}</span>
          <span className="ed-field">
            <input ref={first} className={`ed-in mono${bad ? " bad" : ""}`} type="text" value={d.isNull ? "" : d.text} placeholder={tmp.hint} aria-label={col.name} {...plain} onChange={(e) => pick(e.target.value)} />
            {nullTok}
          </span>
        </label>
      )}
    </div>
  ) : (
    <div className="ed-field">
      {panel ? (
        <HlArea
          ref={area}
          className={`ed-in ed-area mono${bad ? " bad" : ""}${d.isNull ? " nulled" : ""}`}
          value={d.isNull ? "" : d.text}
          lex={lexJson}
          aria-label={col.name}
          {...plain}
          onChange={(e) => pick(e.target.value)}
        />
      ) : (
        <textarea
          ref={area}
          className={`ed-in ed-area${col.kind === "int" || col.kind === "num" ? " mono" : ""}${bad ? " bad" : ""}${d.isNull ? " nulled" : ""}`}
          rows={rows}
          value={d.isNull ? "" : d.text}
          placeholder={d.isNull ? "" : (shape(col)?.hint.replace(/^a /, "A ") ?? "")}
          aria-label={col.name}
          {...plain}
          onChange={(e) => pick(e.target.value)}
        />
      )}
      {nullTok}
    </div>
  );

  const keeps = tmp?.digits ? `${tmp.digits} fractional digit${tmp.digits === 1 ? "" : "s"}` : "whole seconds";
  const msgs: { text: string; tone?: "bad" }[] = d.isNull
    ? [{ text: `Saves SQL NULL${isArray ? ", not an empty array" : col.kind === "text" ? ", not an empty string" : ""}.` }]
    : [
        bad ? { text: bad, tone: "bad" as const } : null,
        pickerOff ? { text: `Edited as text: the date picker cannot show ${pickerOff}.` } : null,
        extra > 0 ? { text: `This column keeps ${keeps}. The database rounds the extra digits.` } : null,
        tmp?.zoned && tmp.base === "stamp" ? { text: "Saved as one moment. It is shown in the session time zone, so the offset may change." } : null,
        panel && !bad ? { text: `Valid JSON, ${lines} line${lines === 1 ? "" : "s"}.${col.nullable ? " Type null for a JSON null; Set NULL saves SQL NULL." : ""}` } : null,
        !panel && !multi && !tmp && col.kind === "text" ? { text: "⇧↵ adds a line." } : null,
        isArray && !d.literal && !bad ? { text: "⇧↵ adds an element, ⌥↑ ⌥↓ move it, ⌘⌫ removes it, ⌘⇧⌫ makes it NULL." } : null,
        isArray && d.literal && !bad ? { text: 'PostgreSQL array syntax: {a,"b c",NULL}, and rows as {{1,2},{3,4}}. The database checks it again when you confirm.' } : null,
      ].filter((m): m is { text: string; tone?: "bad" } => !!m);

  const card = (
    <div
      ref={box}
      // `pop`: other views' shortcuts stand down while it is open, as for every popover.
      className={`pop ed-card${panel ? " ed-panel" : ""}`}
      role="dialog"
      aria-label={`Edit ${col.name}`}
      // Until it is placed: laid out (to be measured) and focusable, but not seen.
      style={panel ? undefined : { ...(pos ?? { left: 0, top: 0, opacity: 0 }), width: Math.min(width, window.innerWidth - 24) }}
      onKeyDown={onKeyDown}
      // A click on a button (Set NULL, Add, Empty) keeps the focus where it was, so the keys still reach the editor.
      onMouseDown={(e) => (e.target as HTMLElement).closest("button") && e.preventDefault()}
    >
      <header className="ed-head">
        <div className="ed-nm">{col.name}</div>
        <div className="ed-ty">
          {col.type}
          {!col.nullable && <span className="ed-req"> · not null</span>}
        </div>
      </header>
      <div className="ed-body">
        {control}
        {msgs.length > 0 && (
          <div className="ed-msgs" aria-live="polite">
            {msgs.map((m) => (
              <p key={m.text} className={`ed-msg${m.tone ? " bad" : ""}`}>
                {m.tone && <WarningCircle size={13} weight="fill" />}
                {m.text}
              </p>
            ))}
          </div>
        )}
      </div>
      <footer className="ed-foot">
        {col.nullable && (
          <button type="button" className={`ed-nullbtn${d.isNull ? " on" : ""}`} aria-pressed={d.isNull} onClick={toggleNull} data-tip="Save SQL NULL instead of a value  ⌘⇧⌫">
            {d.isNull ? <Check size={12} weight="bold" /> : <Prohibit size={13} />}
            Set NULL
          </button>
        )}
        <span className="ed-spacer" />
        <button type="button" className="btn ed-btn" onClick={close}>
          Cancel <kbd>Esc</kbd>
        </button>
        <button type="button" className="btn primary ed-btn" disabled={!!bad} onClick={stage}>
          Review change <kbd>{multi ? "⌘↵" : "↵"}</kbd>
        </button>
      </footer>
    </div>
  );
  return createPortal(panel ? <div className="ed-scrim">{card}</div> : card, document.body);
}

/* Confirmation sheet --------------------------------------------------------------- */

/** A value as text, or null for SQL NULL, which is not the text "NULL". An array as the server's array syntax. */
const show = (col: Column, v: unknown): string | null => (v === null || v === undefined ? null : col.kind === "json" ? prettyJson(v) : col.kind === "array" ? literalOf(v) : typeof v === "object" ? JSON.stringify(v) : String(v));
const showProposed = (col: Column, p: string | null): string | null => {
  if (p === null || (col.kind !== "json" && col.kind !== "array")) return p;
  if (col.kind === "array") return p.trimStart().startsWith("[") ? literalOf(JSON.parse(p)) : p;
  try {
    return prettyJson(parseJson(p));
  } catch {
    return p;
  }
};

/** A line of a structured value, in colour. */
function Line({ col, s }: { col: Column; s: string }): ReactNode {
  if (col.kind === "json") return <Toks toks={lexJson(s)} />;
  if (col.kind === "array") return <Toks toks={lexPgArray(s, col.elem)} />;
  return s;
}

/** An array proposal as a list, when a list can hold it: one dimension, no bounds of its own. */
function proposedList(p: string): Elem[] | null {
  if (p.trimStart().startsWith("[")) return JSON.parse(p) as Elem[];
  const x = parseLiteral(p);
  return "error" in x || x.bounds || x.dims > 1 || x.value.some(Array.isArray) ? null : (x.value as Elem[]);
}

/**
 * What happens to an array, element by element: added, removed, changed in place, or moved. Long runs of unchanged
 * elements fold away. Null when either side is not a list (SQL NULL, several dimensions, bounds): the text diff shows those.
 */
function arrayChange(col: Column, before: unknown, proposed: string | null): ReactNode {
  const a = before === null || before === undefined ? null : listOf(before);
  const b = proposed === null ? null : proposedList(proposed);
  if (!a || !b) return null;
  const steps = listDiff(a, b);
  const n = (t: string) => steps.filter((s) => s.t === t).length;
  const parts = [["add", "added"], ["del", "removed"], ["change", "changed"], ["move", "moved"]].map(([t, w]) => (n(t) ? `${n(t)} ${w}` : "")).filter(Boolean);
  const rows: ReactNode[] = [];
  let fold = -1; // the last step of a run of unchanged elements that folds, once its first is shown
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (fold > i) {
      rows.push(<div key={`f${i}`} className="ad-fold">{fold - i} unchanged</div>);
      i = fold;
      fold = -1;
    } else if (s.t === "same" && steps[i - 1]?.t !== "same") {
      let j = i;
      while (steps[j + 1]?.t === "same") j++;
      if (j - i >= 5) fold = j;
    }
    const t = steps[i];
    const [cls, g, at] = t.t === "same" ? ["", "", t.b + 1] : t.t === "add" ? ["add", "+", t.b + 1] : t.t === "del" ? ["rem", "−", t.a + 1] : t.t === "change" ? ["chg", "~", t.b + 1] : ["mov", "↕", `${t.a + 1}→${t.b + 1}`];
    rows.push(
      <div key={i} className={cls}>
        <span className="g">{g}</span>
        <span className="ad-i">{at}</span>
        <span className="ad-v">
          {t.t === "change" && (
            <>
              <span className="ad-was">
                <ElemTok v={t.from} elem={col.elem} />
              </span>
              <span className="ad-to">→</span>
            </>
          )}
          <ElemTok v={t.v} elem={col.elem} />
          {t.t === "move" && <span className="ad-note">moved</span>}
        </span>
      </div>,
    );
  }
  return (
    <div className="ad" role="group" aria-label="Change">
      <div className="ad-sum">
        {a.length} → {b.length} element{b.length === 1 ? "" : "s"}
        {parts.length > 0 && <span> · {parts.join(" · ")}</span>}
      </div>
      <div className="ed-diff ad-list">{rows.length ? rows : <div className="ad-fold">Empty array</div>}</div>
    </div>
  );
}

/** A value in the sheet: SQL NULL as the grid's NULL token, an empty string said in words, anything else as it is. */
function Shown({ s }: { s: string | null }) {
  return s === null ? <span className="v-null">NULL</span> : s === "" ? <span className="ed-empty">empty string</span> : <>{s}</>;
}

interface DiffLine {
  t: " " | "-" | "+";
  s: string;
  /** The line stands for SQL NULL or an empty string, not for text. */
  nul?: boolean;
  empty?: boolean;
}
function lineDiff(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) return [...a.map((s) => ({ t: "-" as const, s })), ...b.map((s) => ({ t: "+" as const, s }))];
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) (out.push({ t: " ", s: a[i] }), i++, j++);
    else if (L[i + 1][j] >= L[i][j + 1]) out.push({ t: "-", s: a[i++] });
    else out.push({ t: "+", s: b[j++] });
  }
  while (i < n) out.push({ t: "-", s: a[i++] });
  while (j < m) out.push({ t: "+", s: b[j++] });
  return out;
}

/** NULL and "" are never lines of text, so they never match one: the string 'NULL' becoming SQL NULL shows as a change. */
function diffOf(a: string | null, b: string | null): DiffLine[] {
  if (a && b) return lineDiff(a.split("\n"), b.split("\n"));
  const side = (t: "-" | "+", v: string | null): DiffLine[] => (v === null ? [{ t, s: "", nul: true }] : v === "" ? [{ t, s: "", empty: true }] : v.split("\n").map((s) => ({ t, s })));
  return [...side("-", a), ...side("+", b)];
}

/** Puts the new row where the old one was: shared record cache, the loaded page, and the selection if the key itself changed. */
function patchRow(conn: string, t: Table, old: Row, next: Row) {
  const before = String(old[KEY]);
  if (!before.startsWith("#")) next[KEY] = keyOf(t, next);
  const after = String(next[KEY]);
  useLive.getState().remember(conn, t, [next]);
  // The loaded page is the array the grid renders from; replacing the row in place keeps scroll, selection and sort.
  const loaded = loadedRows(conn, t.id);
  const i = loaded.findIndex((r) => r[KEY] === old[KEY]);
  if (i >= 0) loaded[i] = next;
  if (after !== before) {
    const s = useStore.getState();
    const sel = s.selection[t.id];
    if (sel) s.set({ selection: { ...s.selection, [t.id]: { keys: sel.keys.map((k) => (k === before ? after : k)), anchor: sel.anchor === before ? after : sel.anchor } } });
    if (s.history[s.cursor].pk === before) s.go({ pk: after }, "replace");
  }
  useEdit.setState((e) => ({ version: e.version + 1 }));
}

const paramText = (p: Value) => (p === null ? "NULL" : JSON.stringify(p));
/** A bound parameter: the new value of a JSON column (or an array sent as elements) as an indented document, in colour; anything else as JSON text. */
function paramView(col: Column, i: number, p: Value): ReactNode {
  if (i === 0 && typeof p === "string" && (col.kind === "json" || (col.kind === "array" && p.trimStart().startsWith("[")))) {
    let s = p;
    try {
      s = prettyJson(parseJson(p));
    } catch {
      /* not a document: shown as sent */
    }
    return <pre className="ed-doc"><Toks toks={lexJson(s)} /></pre>;
  }
  return p === null ? <span className="tk-null">NULL</span> : typeof p === "string" ? <span className="tk-str">{paramText(p)}</span> : <span className="tk-num">{paramText(p)}</span>;
}
/** The value now in the database, from a conflict's detail (JSON text; for a JSON column, the document itself). */
const detailValue = (detail: string | null): Value => {
  try {
    return detail === null ? null : (parseJson(detail) as Value);
  } catch {
    return detail;
  }
};
/** A JSON column's value crosses to the backend as document text, so no number is ever rounded on the way. */
const wire = (col: Column, v: unknown): Value => (col.kind === "json" && v !== null && v !== undefined ? JSON.stringify(v) : ((v ?? null) as Value));
const fromWire = (col: Column, v: Value): Value => (col.kind === "json" ? jsonCell(v) : v);

function Review({ job }: { job: Job }) {
  const { conn, table: t, row, column: col, proposed } = job;
  const request = useMemo<EditRequest>(
    () => ({ schema: t.schema, table: t.name, key: t.pk.map((c) => ({ column: c, value: row[c] as Value })), column: col.name, original: wire(col, row[col.name]), proposed }),
    [job],
  );
  const [preview, setPreview] = useState<EditPreview | null>(null);
  const [failed, setFailed] = useState<DbError | null>(null);
  const [refused, setRefused] = useState<DbError | null>(null);
  const [seen, setSeen] = useState<{ value: Value } | { gone: true } | null>(null);
  const [busy, setBusy] = useState<"save" | "reload" | null>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const identity = t.pk.map((c) => `${c} = ${String(row[c])}`).join(", ");
  const database = useLive.getState().sessions[conn.id]?.session?.database ?? conn.database;
  // No row has the key any more (the preview found none, or the write did): there is no value to show, so nothing is "now NULL".
  const gone = (!!seen && "gone" in seen) || preview?.matches === 0;
  const current = gone ? undefined : seen && "value" in seen ? seen.value : preview?.conflict && preview.matches === 1 ? fromWire(col, preview.current) : undefined;
  // A save whose outcome is unknown is never offered again (sticky, whatever happens next): reloading the row shows what the database holds.
  const [unsure, setUnsure] = useState<string | null>(null);
  const ok = !!preview && preview.matches === 1 && !preview.conflict && !seen && !failed && unsure === null;
  // A JSON column's NULL may be a JSON null document, which a loaded row cannot tell from SQL NULL: what the database holds says which.
  const before = col.kind === "json" && preview && !preview.conflict ? showProposed(col, preview.current as string | null) : show(col, row[col.name]);
  const diff = useMemo(() => diffOf(before, showProposed(col, proposed)), [job, before]);
  const noOffset = !!temporalOf(conn.engine, col.type)?.zoned && proposed !== null && !zoneOf(proposed);

  useEffect(() => {
    let live = true;
    api
      .previewEdit(conn.id, request)
      .then((p) => live && setPreview(p))
      .catch((e) => live && setFailed(e as DbError));
    sheet.current?.focus();
    return () => {
      live = false;
    };
  }, [request]);

  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || busyRef.current === "save") return;
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);

  const confirm = async () => {
    if (!ok || busy) return;
    setBusy("save");
    setRefused(null);
    try {
      const res = await api.applyEdit(conn.id, request, requestId("edit"));
      patchRow(conn.id, t, row, { ...row, [col.name]: fromWire(col, res.value) });
      close();
      notify(`Updated ${col.name} where ${identity}`);
    } catch (e) {
      const err = e as DbError;
      if (isDbError(err) && err.kind === "conflict") setSeen(err.detail === null ? { gone: true } : { value: detailValue(err.detail) });
      else if (isDbError(err) && err.kind === "unknown") setUnsure(err.message);
      else setRefused(err);
      setBusy(null);
    }
  };
  const reload = async () => {
    setBusy("reload");
    try {
      const vals = keyValues(t, String(row[KEY]));
      const res = await api.fetchPage(conn.id, { schema: t.schema, table: t.name, orderBy: [], filters: t.pk.map((c, i) => ({ column: c, op: "=" as const, value: vals[i] })), offset: 0, limit: 1 }, requestId("rec"), 15000, "record");
      const fresh = toRows(res.columns, res.rows, t)[0];
      if (fresh) patchRow(conn.id, t, row, fresh);
      close();
      notify(fresh ? "Row reloaded from the database" : "This row no longer exists.");
    } catch (e) {
      setRefused(e as DbError);
      setBusy(null);
    }
  };

  return createPortal(
    <div className="scrim">
      <div
        ref={sheet}
        className="cs ed-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Review change"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.preventDefault(), void confirm());
        }}
      >
        {conn.environment === "production" && (
          <div className="ed-prod">
            <WarningCircle size={14} weight="fill" /> This is the Production database. The change is written as soon as you confirm.
          </div>
        )}
        <div className="cs-head">
          <div className="cs-title">Review change</div>
          <span className="ed-sub">Commits as soon as you confirm, outside any open transaction</span>
        </div>
        <div className="cs-body">
          <dl className="ed-dl">
            <dt>Database</dt>
            <dd>
              <span className="mono">{database}</span> <EnvBadge env={conn.environment} />
            </dd>
            <dt>Table</dt>
            <dd className="mono">
              {t.schema}.{t.name}
            </dd>
            <dt>Row</dt>
            <dd className="mono">{identity}</dd>
            <dt>Column</dt>
            <dd>
              <span className="mono">{col.name}</span> <span className="dim mono">{col.type}</span>
            </dd>
          </dl>
          {(col.kind === "array" && arrayChange(col, row[col.name], proposed)) || (
            <div className="ed-diff" role="group" aria-label="Change">
              {diff.map((l, i) => (
                <div key={i} className={l.t === "-" ? "rem" : l.t === "+" ? "add" : ""}>
                  <span className="g">{l.t === " " ? "" : l.t}</span>
                  <span>{l.nul ? <Shown s={null} /> : l.empty ? <Shown s="" /> : l.s ? <Line col={col} s={l.s} /> : " "}</span>
                </div>
              ))}
            </div>
          )}
          {!preview && !failed && <div className="ed-note">Checking the row…</div>}
          {preview && preview.matches === 1 && current === undefined && (
            <div className="ed-note good">
              <Check size={12} weight="bold" /> 1 row matches this key
            </div>
          )}
          {preview && preview.matches > 1 && <div className="ed-note bad">{`${plural(preview.matches, "row")} match this key. Changes apply to one row at a time, so nothing will run.`}</div>}
          {noOffset && <div className="ed-note">No offset is given, so the session time zone applies.</div>}
          {gone && (
            <div className="ed-conflict">
              <b>This row no longer exists.</b>
              <span>Nothing was changed.</span>
              <button className="btn outline" disabled={busy !== null} onClick={reload}>
                {busy === "reload" ? "Reloading…" : "Reload row"}
              </button>
            </div>
          )}
          {current !== undefined && (
            <div className="ed-conflict">
              <b>This value has changed since you loaded it.</b>
              <span>It is now:</span>
              <pre className="ed-sql">
                {current !== null && col.kind === "array" && Array.isArray(current) ? <ArrayChips v={current} elem={col.elem} max={200} /> : current !== null && (col.kind === "json" || col.kind === "array") ? <Line col={col} s={show(col, current)!} /> : <Shown s={show(col, current)} />}
              </pre>
              <span>Nothing was changed. Reload the row to see it, then edit again.</span>
              <button className="btn outline" disabled={busy !== null} onClick={reload}>
                {busy === "reload" ? "Reloading…" : "Reload row"}
              </button>
            </div>
          )}
          {failed && <div className="ed-note bad">{failed.message}</div>}
          {unsure !== null && (
            <div className="ed-conflict">
              <b>{unsure}</b>
              <button className="btn outline" disabled={busy !== null} onClick={reload}>
                {busy === "reload" ? "Reloading…" : "Reload row"}
              </button>
            </div>
          )}
          {refused && (
            <div className="ed-note bad">
              {refused.message}
              {refused.hint ? ` ${refused.hint}` : ""}
            </div>
          )}
          {/* The diff says what changes; the statement and its parameters are technical detail, folded away. */}
          <details className="ed-tech">
            <summary>
              <CaretRight size={10} weight="bold" className="ed-tech-car" />
              View SQL
              {preview && preview.params.length > 0 && <span className="ed-tech-n">{preview.params.length} parameters</span>}
            </summary>
            <div className="ed-tech-body">
              <pre className="ed-sql">{preview ? <Toks toks={lexSql(preview.sql)} /> : "Preparing…"}</pre>
              {preview && preview.params.length > 0 && (
                <dl className="ed-params">
                  {preview.params.map((p, i) => (
                    <div key={i}>
                      <dt>{conn.engine === "postgres" ? `$${i + 1}` : `?${i + 1}`}</dt>
                      <dd>{paramView(col, i, p)}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          </details>
        </div>
        <div className="cs-foot">
          <div className="cs-left">
            <button className="btn" disabled={busy !== null || unsure !== null} onClick={() => useEdit.setState({ job: { ...job, stage: "edit" } })}>
              Edit again
            </button>
          </div>
          <button className="btn" disabled={busy === "save"} onClick={close}>
            {unsure !== null ? "Close" : "Cancel"}
          </button>
          <button className="btn primary" disabled={!ok || busy !== null} onClick={confirm} data-tip="⌘↵">
            {busy === "save" ? "Updating…" : "Update value"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
