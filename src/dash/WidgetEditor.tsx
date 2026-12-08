// The widget editor: one large sheet with three concerns, one at a time — Query (SQL, variables, running, and what the
// result holds), Visualization (what to draw and from which columns) and Appearance (titles, formats, size) — beside a
// preview that always shows the widget as the dashboard will. Presentation changes redraw the preview from the result
// already in hand; only Run sends SQL. A new widget's chart and mapping follow its result until the user chooses.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as RKeyboardEvent, type ReactNode } from "react";
import { BracketsCurly, CalendarBlank, CaretDown, Check, CircleNotch, Clock, Fingerprint, Hash, Info, Lightning, Play, ShieldCheck, Sparkle, TextAa, ToggleLeft, WarningCircle } from "@phosphor-icons/react";
import type { ConnConfig, DashResult, DbError } from "../data/api";
import { useLive } from "../data/live";
import type { Database } from "../data/model";
import { SqlEditor, type SqlEditorApi } from "../sql/SqlEditor";
import { startDrag } from "../ui/drag";
import { Popover, usePop } from "../ui/Popover";
import { Calm, Markdown, TableView, Visual } from "./charts";
import { detect, follow, pools, recommend, ROLE_LABEL, switchViz, unfit, type Field, type Rec } from "./detect";
import { AGGS, COLS, minSize, ROW_H, SIZE, VIZ, type Dashboard, type DateFormat, type NumFormat, type Role, type Viz, type Widget } from "./model";
import { CANCELLED, type Runner } from "./run";
import { misfit } from "./shape";
import { andList, bind, comparisonUnset, idleText, namesOf, unknownText, type Idle, type Values } from "./vars";
import { plural, took } from "../lib/format";

const NUM_FORMATS: [NumFormat, string][] = [
  ["auto", "All digits"],
  ["number", "Number"],
  ["compact", "Compact"],
  ["currency", "Currency"],
  ["percent", "Percent"],
];
const DATE_FORMATS: [DateFormat, string][] = [
  ["auto", "Auto"],
  ["date", "Date"],
  ["datetime", "Date and time"],
  ["month", "Month"],
  ["year", "Year"],
];
/** Visualizations whose x is a series axis, and those that draw several value columns. */
const AXIS: Viz[] = ["line", "area", "bar", "combo", "waterfall", "scatter"];
const MULTI: Viz[] = ["line", "area", "bar"];
const LEGEND: Viz[] = ["line", "area", "bar", "combo", "donut", "scatter"];

type Tab = "query" | "viz" | "look";
const TABS: [Tab, string][] = [
  ["query", "Query"],
  ["viz", "Visualization"],
  ["look", "Appearance"],
];

/** The settings pane's width survives closing the editor while the app runs; it starts at about two fifths of the window. */
let paneWidth = 0;

export function WidgetEditor(props: { w: Widget; isNew: boolean; d: Dashboard; conn: ConnConfig; runner: Runner | null; idle: Idle | null; values: Values; gridWidth: number; onDone: (w: Widget) => void; onCancel: () => void }) {
  const { w: start, isNew, d, conn, runner, idle, values, gridWidth, onDone, onCancel } = props;
  const [w, setW] = useState(start);
  const set = (p: Partial<Widget>) => setW((x) => ({ ...x, ...p }));
  /** A choice the user made: the mapping stops following Loupe's suggestion. */
  const choose = (p: Partial<Widget>) => setW((x) => ({ ...x, ...p, mapping: "manual" }));
  const db: Database = useLive((s) => s.sessions[conn.id]?.db) ?? { name: d.database, engine: conn.engine, schemas: [], tables: [] };
  const ed = useRef<SqlEditorApi>(null);
  const [res, setRes] = useState<{ r: DashResult | null; err: DbError | null; busy: boolean; note: string | null }>({ r: null, err: null, busy: false, note: null });
  const [changed, setChanged] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(start.sql.trim() ? "viz" : "query");
  const [rows, setRows] = useState(false);
  const [actual, setActual] = useState(false);
  const [width, setWidth] = useState(() => paneWidth || clampPane(Math.round(window.innerWidth * 0.4)));
  const [confirm, setConfirm] = useState(false);
  const sized = useRef(!isNew);
  const vars = useMemo(() => d.variables.flatMap((v) => namesOf(v)), [d.variables]);
  const owner = `preview:${start.id}`;
  const dirty = JSON.stringify(w) !== JSON.stringify(start);

  const run = () => {
    if (w.viz === "text") return;
    if (!w.sql.trim()) return setRes({ r: null, err: null, busy: false, note: "Write a query, then run it." });
    if (!runner) return setRes((s) => ({ ...s, note: idleText(idle, "run the query") }));
    const b = bind(d.variables, values, w.sql, conn.engine);
    if (b.unknown.length) return setRes({ r: null, busy: false, note: null, err: { kind: "input", message: unknownText(b.unknown[0]), code: null, position: null, detail: null, hint: null } });
    if (b.missing.length) return setRes({ r: null, err: null, busy: false, note: `Set ${andList(b.missing.map((m) => m.label || m.name))} in the filter bar to run this.` });
    setRes((s) => ({ ...s, busy: true, err: null, note: null }));
    runner
      .run(owner, { sql: w.sql, params: b.params, purpose: "widget", limit: null })
      .then(({ result }) => {
        setRes({ r: result, err: null, busy: false, note: null });
        // The result decides an auto mapping; a manual one keeps every choice that still exists.
        setW((x) => {
          const f = follow(x, result);
          setChanged(f.changed);
          if (!sized.current) f.w.at = { ...f.w.at, ...SIZE[f.w.viz] };
          return f.w;
        });
        if (isNew && tab === "query") setTab("viz");
      })
      .catch((e: DbError) => {
        if (e === CANCELLED) return;
        setRes({ r: null, err: e, busy: false, note: null });
        if (e.position) ed.current?.mark(e.position - 1, e.position, e.message);
      });
  };
  useEffect(() => {
    if (start.sql.trim()) run();
    return () => runner?.cancel(owner);
  }, []);
  // A new widget starts in its SQL, ready to type.
  useEffect(() => {
    if (isNew) window.setTimeout(() => ed.current?.focus(), 60);
  }, []);

  const r = res.r;
  const fields = useMemo(() => (r ? detect(r, w.roles) : []), [r, w.roles]);
  const recs = useMemo(() => (r ? recommend(r, fields) : []), [r, fields]);
  const problem = r && w.viz !== "text" ? misfit(w, r) : null;

  /** Switch visualization: a mapping made for the new chart, keeping the user's measure and axis where they mean the same. */
  const pickViz = (viz: Viz) => {
    if (!r) return choose({ viz });
    const next = switchViz(w, viz, r);
    if (!sized.current) next.at = { ...next.at, ...SIZE[viz] };
    setW({ ...next, mapping: "manual" });
  };

  const done = () => onDone(w);
  const close = () => (dirty && !isNew ? setConfirm(true) : onCancel());

  // ⌥1–⌥3 switch concerns; ⌘↵ runs from anywhere in the sheet; Esc leaves (asking first when there are changes).
  const onKey = (e: RKeyboardEvent) => {
    if (e.altKey && !e.metaKey && ["Digit1", "Digit2", "Digit3"].includes(e.code)) {
      e.preventDefault();
      setTab(TABS[Number(e.code.slice(5)) - 1][0]);
    } else if (e.metaKey && e.key === "Enter" && !(e.target as HTMLElement).closest(".cm-editor")) {
      e.preventDefault();
      run();
    } else if (e.key === "Escape" && !document.querySelector(".pop") && !(e.target as HTMLElement).closest(".cm-editor")) {
      e.preventDefault();
      if (confirm) setConfirm(false);
      else close();
    }
  };

  const drag = (e: React.PointerEvent<HTMLElement>) => {
    const x0 = e.clientX;
    const w0 = width;
    startDrag(e, "x", (m) => setWidth((paneWidth = clampPane(w0 + m.clientX - x0))));
  };

  const preview = (
    <section className="we-prev" aria-label="Preview">
      <div className="we-prev-bar">
        <div className="seg dseg" role="tablist" aria-label="Preview mode">
          <button role="tab" aria-selected={!rows} className={!rows ? "on" : ""} onClick={() => setRows(false)}>
            Widget
          </button>
          <button role="tab" aria-selected={rows} className={rows ? "on" : ""} onClick={() => setRows(true)} disabled={!r}>
            Rows{r ? ` · ${r.rows.length.toLocaleString("en-US")}` : ""}
          </button>
        </div>
        {r && (
          <span className="we-meta">
            {took(r.ms)}{r.truncated ? ` · First ${plural(r.cap, "row")}` : ""}
          </span>
        )}
        <span className="grow" />
        {!rows && (
          <label className="toggle we-toggle" data-tip="Draw the widget at the size it has on the dashboard">
            <input type="checkbox" checked={actual} onChange={(e) => setActual(e.target.checked)} />
            <span className="tg" />
            Actual size
          </label>
        )}
      </div>
      {changed && (
        <div className="we-changed" role="status">
          <Info size={13} />
          <span className="grow">{changed}</span>
          <button className="cs-act" onClick={() => setChanged(null)}>
            Dismiss
          </button>
        </div>
      )}
      <div className="we-stage">
        {res.err ? (
          <Calm tone="bad">
            <span className="we-err">
              {res.err.message}
              {res.err.detail ? <span className="dim"> · {res.err.detail}</span> : null}
            </span>
          </Calm>
        ) : res.note ? (
          <Calm>{res.note}</Calm>
        ) : !r ? (
          <Calm>{res.busy ? "Running…" : w.sql.trim() ? "Run the query to see the widget." : "Write a query and run it: Loupe reads the result and suggests how to show it."}</Calm>
        ) : rows ? (
          <div className="we-rows">
            <TableView w={{ ...w, viz: "table", columns: {} }} r={r} />
          </div>
        ) : (
          <div className={`we-frame${actual ? " actual" : ""}`} style={actual ? { width: Math.min(tileW(w.at.w, gridWidth), 99999), height: tileH(w.at.h) } : undefined}>
            <section className={`dw v-${w.viz}`}>
              {(w.title || w.viz !== "text") && (
                <header className="dw-head">
                  <span className="dw-title">{w.title || <span className="dim">Untitled widget</span>}</span>
                </header>
              )}
              <div className="dw-body">{problem ? <Calm>{problem}</Calm> : <div className="dw-viz">{res.busy ? <div className="dw-skel" /> : <Visual w={w} r={r} compare={!(w.viz === "kpi" && w.compare && comparisonUnset(w.sql, conn.engine, w.y[0] ?? "", w.compare, bind(d.variables, values, w.sql, conn.engine).params))} />}</div>}</div>
            </section>
          </div>
        )}
      </div>
    </section>
  );

  return (
    <div className="scrim we-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="cs we" role="dialog" aria-modal="true" aria-label={isNew ? "New widget" : "Edit widget"} onKeyDown={onKey}>
        <div className="we-head">
          <input className="we-title" value={w.title} onChange={(e) => set({ title: e.target.value })} placeholder={w.viz === "text" ? "Title (optional)" : "Untitled widget"} aria-label="Title" />
          {confirm ? (
            <div className="we-confirm" role="alertdialog" aria-label="Discard changes">
              <span>Discard your changes to this widget?</span>
              <button className="btn cs-danger" onClick={onCancel}>
                Discard
              </button>
              <button className="btn" onClick={() => setConfirm(false)} autoFocus>
                Cancel
              </button>
            </div>
          ) : (
            <>
              <button className="btn" onClick={close}>
                Cancel
              </button>
              <button className="btn primary" onClick={done} disabled={w.viz !== "text" && !w.sql.trim()} data-tip={isNew ? "Add the widget to the dashboard" : "Apply to the draft. Save the dashboard to keep it."}>
                {isNew ? "Add to dashboard" : "Done"}
              </button>
            </>
          )}
        </div>
        {w.viz === "text" ? (
          <div className="we-text">
            <textarea className="we-md" value={w.markdown} onChange={(e) => set({ markdown: e.target.value })} spellCheck={false} aria-label="Markdown" autoFocus />
            <div className="we-md-prev">
              <Markdown text={w.markdown} />
            </div>
          </div>
        ) : (
          <div className="we-body" style={{ gridTemplateColumns: `${width}px 6px minmax(0, 1fr)` }}>
            <div className="we-pane">
              <Tabs tab={tab} setTab={setTab} />
              <div className="we-panel" role="tabpanel" id={`we-${tab}`} aria-labelledby={`we-tab-${tab}`}>
                {tab === "query" && (
                  <QueryTab w={w} set={set} vars={vars} db={db} ed={ed} run={run} busy={res.busy} r={r} fields={fields} recs={recs} onRole={(name, role) => choose({ roles: { ...w.roles, [name]: role } })} onUse={(v) => (pickViz(v), setTab("viz"))} />
                )}
                {tab === "viz" && <VizTab w={w} r={r} fields={fields} recs={recs} pickViz={pickViz} choose={choose} set={set} goQuery={() => setTab("query")} />}
                {tab === "look" && <LookTab w={w} r={r} fields={fields} set={set} setSize={(at) => ((sized.current = true), set({ at: { ...w.at, ...at } }))} />}
              </div>
            </div>
            <div
              className="we-split"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize settings"
              aria-valuenow={width}
              aria-valuemin={380}
              aria-valuemax={760}
              tabIndex={0}
              onPointerDown={drag}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                  e.preventDefault();
                  setWidth((paneWidth = clampPane(width + (e.key === "ArrowLeft" ? -24 : 24))));
                }
              }}
            />
            {preview}
          </div>
        )}
      </div>
    </div>
  );
}

const clampPane = (n: number) => Math.max(380, Math.min(760, Math.min(n, window.innerWidth - 420)));
const tileW = (cols: number, grid: number) => Math.round(((grid - 12 * (COLS - 1)) / COLS) * cols + 12 * (cols - 1));
const tileH = (rows: number) => rows * ROW_H + (rows - 1) * 12;

function Tabs({ tab, setTab }: { tab: Tab; setTab: (t: Tab) => void }) {
  const move = (e: RKeyboardEvent, i: number) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const next = TABS[(i + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length][0];
    setTab(next);
    document.getElementById(`we-tab-${next}`)?.focus();
  };
  return (
    <div className="we-tabs" role="tablist" aria-label="Widget settings">
      {TABS.map(([id, label], i) => (
        <button key={id} id={`we-tab-${id}`} role="tab" aria-selected={tab === id} aria-controls={`we-${id}`} tabIndex={tab === id ? 0 : -1} className={tab === id ? "on" : ""} onClick={() => setTab(id)} onKeyDown={(e) => move(e, i)} data-tip={`⌥${i + 1}`}>
          <span className="we-tab-n">{i + 1}</span>
          {label}
        </button>
      ))}
    </div>
  );
}

/* Query ---------------------------------------------------------------------------------------------------------- */

export function RoleIcon({ role, f, size = 13 }: { role: Role; f?: Pick<Field, "category">; size?: number }) {
  const I = role === "num" ? Hash : role === "time" ? (f?.category === "date" ? CalendarBlank : Clock) : role === "bool" ? ToggleLeft : role === "id" ? Fingerprint : role === "json" ? BracketsCurly : TextAa;
  return <I size={size} weight="bold" className={`we-role r-${role}`} aria-hidden="true" />;
}

function QueryTab(p: { w: Widget; set: (x: Partial<Widget>) => void; vars: string[]; db: Database; ed: React.RefObject<SqlEditorApi | null>; run: () => void; busy: boolean; r: DashResult | null; fields: Field[]; recs: Rec[]; onRole: (name: string, role: Role) => void; onUse: (v: Viz) => void }) {
  const { w, r, fields, recs } = p;
  const [fmtNote, setFmtNote] = useState<string | null>(null);
  const varsPop = usePop();
  return (
    <div className="we-query">
      <div className="we-bar">
        <button className="btn primary" onClick={p.run} disabled={p.busy} data-tip="Run  ⌘↵">
          {p.busy ? <CircleNotch size={12} className="spin" /> : <Play size={11} weight="fill" />} Run
        </button>
        <button className="btn" onClick={async () => setFmtNote((await p.ed.current?.format()) ?? null)} data-tip="Format the SQL">
          <TextAa size={13} /> Format
        </button>
        <button className="btn" onClick={varsPop.open} disabled={!p.vars.length} aria-haspopup="menu" data-tip={p.vars.length ? "Insert a variable at the cursor" : "This dashboard has no variables yet"}>
          Insert variable <CaretDown size={10} weight="bold" />
        </button>
        {varsPop.at && (
          <Popover at={varsPop.at} onClose={varsPop.close} width={220}>
            {p.vars.map((n) => (
              <button key={n} className="item" onClick={() => (varsPop.close(), p.ed.current?.insert(`:${n}`), p.ed.current?.focus())}>
                <span className="grow mono">:{n}</span>
              </button>
            ))}
          </Popover>
        )}
        {fmtNote && <span className="we-hint">{fmtNote}</span>}
      </div>
      <div className="we-sql">
        <SqlEditor value={w.sql} onChange={(sql) => p.set({ sql })} db={p.db} vars={p.vars} apiRef={p.ed} onRun={p.run} ariaLabel="Widget SQL" placeholder="select …" />
      </div>
      <div className="we-result">
        {!r ? (
          <>
            <p className="we-empty">After a run, the result's columns appear here with their detected types, and Loupe suggests how to show them.</p>
            <p className="we-safe">
              <ShieldCheck size={12} /> Read-only, one statement, at most 10,000 rows. Variables are bound by the database driver, never written into the SQL.
            </p>
          </>
        ) : (
          <>
            {recs[0] && (
              <div className="we-rec">
                <Sparkle size={14} weight="fill" />
                <div className="grow">
                  <b>{VIZ.find((v) => v.id === recs[0].viz)?.label}</b> fits this result best. <span className="dim">{recs[0].why}</span>
                </div>
                <button className="btn" onClick={() => p.onUse(recs[0].viz)}>
                  {w.viz === recs[0].viz ? "Showing" : "Use it"}
                </button>
              </div>
            )}
            <h3 className="we-h">
              Result columns <span className="dim">{fields.length}</span>
            </h3>
            <ul className="we-fields" aria-label="Result columns">
              {fields.map((f) => (
                <li key={f.name} className={f.role !== f.detected ? "over" : ""}>
                  <RoleIcon role={f.role} f={f} />
                  <span className="we-fname" title={f.name}>
                    {f.name}
                  </span>
                  <span className="we-fkind" data-tip={`Database type: ${f.dbType}`}>
                    {f.kind}
                    {f.nulls ? <span className="we-null"> · {f.nulls.toLocaleString("en-US")} NULL</span> : null}
                  </span>
                  <span className="field we-frole">
                    <select value={f.role} onChange={(e) => p.onRole(f.name, e.target.value as Role)} aria-label={`Read ${f.name} as`}>
                      {[...new Set([f.detected, ...f.alternatives, f.role])].map((role) => (
                        <option key={role} value={role}>
                          {ROLE_LABEL[role]}
                          {role === f.detected && f.role !== f.detected ? " (detected)" : ""}
                        </option>
                      ))}
                    </select>
                  </span>
                  {f.doubt && f.role === f.detected && (
                    <span className="we-doubt" role="img" aria-label={f.doubt} data-tip={f.doubt}>
                      <WarningCircle size={13} />
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

/* Visualization --------------------------------------------------------------------------------------------------- */

function VizTab(p: { w: Widget; r: DashResult | null; fields: Field[]; recs: Rec[]; pickViz: (v: Viz) => void; choose: (x: Partial<Widget>) => void; set: (x: Partial<Widget>) => void; goQuery: () => void }) {
  const { w, r, fields, recs, choose } = p;
  const pool = r ? pools(fields, r.rows.length) : null;
  const best = recs[0]?.viz;
  const list = VIZ.filter((v) => v.id !== "text");
  const groups = [...new Set(list.map((v) => v.group))];
  const pick = (name: string, value: string | null, accept: Role[], onPick: (v: string | null) => void, o: { optional?: string; hint?: string } = {}) => <FieldPick label={name} value={value} fields={fields} accept={accept} onPick={onPick} optional={o.optional} hint={o.hint} />;
  const toggle = (label: string, on: boolean, flip: (v: boolean) => void, hint?: string) => <Toggle label={label} on={on} flip={flip} hint={hint} />;
  const dims: Role[] = ["cat", "time", "bool", "id"];
  const numeric = fields.filter((f) => f.role === "num").map((f) => f.name);
  const v = w.viz;
  const hasDupes = v !== "scatter" && v !== "histogram" && v !== "boxplot" && v !== "kpi" && v !== "gauge" && v !== "table";

  return (
    <div className="we-viz">
      <section>
        <h3 className="we-h">Chart</h3>
        <Picker groups={groups} list={list} value={w.viz} best={best} unfitWhy={(id) => (pool ? unfit(id, pool) : null)} onPick={p.pickViz} />
        {!r && (
          <p className="we-note">
            <button className="cs-act" onClick={p.goQuery}>
              Run the query
            </button>{" "}
            to see which charts suit the result.
          </p>
        )}
      </section>
      {r && v !== "table" && (
        <section>
          <h3 className="we-h">
            Fields
            {w.mapping === "auto" && <span className="we-auto">Chosen by Loupe</span>}
          </h3>
          <div className="we-grid">
            {(v === "kpi" || v === "gauge") && pick("Value", w.y[0] ?? null, ["num"], (x) => choose({ y: x ? [x] : [] }))}
            {v === "kpi" && pick("Compare with", w.compare, ["num"], (x) => choose({ compare: x }), { optional: "The row before", hint: "Another number in the same row, or the previous row" })}
            {v === "kpi" && pick("Trend over", w.x, ["time"], (x) => choose({ x }), { optional: "No trend line" })}
            {v === "gauge" && pick("Target", w.compare, ["num"], (x) => choose({ compare: x }), { optional: "A fixed number" })}
            {v === "gauge" && !w.compare && <NumberIn label="Target value" value={w.goal} onChange={(goal) => choose({ goal })} placeholder="e.g. 1000" />}
            {(AXIS.includes(v) || v === "calendar") && pick(v === "scatter" ? "X axis" : v === "calendar" ? "Date" : v === "bar" && w.horizontal ? "Categories" : v === "waterfall" ? "Steps" : "X axis", w.x, v === "scatter" ? ["num"] : v === "calendar" ? ["time"] : dims, (x) => choose({ x }))}
            {(v === "donut" || v === "funnel" || v === "treemap") && pick(v === "funnel" ? "Stages" : v === "treemap" ? "Tiles" : "Slices", w.x, dims, (x) => choose({ x }))}
            {v === "heatmap" && pick("Columns", w.x, dims, (x) => choose({ x }))}
            {v === "heatmap" && pick("Rows", w.group, dims, (x) => choose({ group: x }))}
            {v === "treemap" && pick("Grouped by", w.group, dims, (x) => choose({ group: x }), { optional: "No groups" })}
            {v === "boxplot" && pick("Split by", w.x, dims, (x) => choose({ x }), { optional: "One box" })}
            {MULTI.includes(v) ? (
              <div className="we-f wide">
                <span className="label">Values</span>
                <Chips names={numeric.filter((n) => n !== w.x)} on={w.y} fields={fields} single={!!w.group} onChange={(y) => choose({ y })} />
              </div>
            ) : v === "combo" ? (
              <>
                <div className="we-f wide">
                  <span className="label">Bars</span>
                  <Chips names={numeric.filter((n) => n !== w.x && !w.y2.includes(n))} on={w.y} fields={fields} onChange={(y) => choose({ y })} />
                </div>
                <div className="we-f wide">
                  <span className="label">Lines</span>
                  <Chips names={numeric.filter((n) => n !== w.x && !w.y.includes(n))} on={w.y2} fields={fields} onChange={(y2) => choose({ y2 })} />
                </div>
              </>
            ) : (
              v !== "kpi" && v !== "gauge" && pick(v === "histogram" || v === "boxplot" ? "Number" : v === "scatter" ? "Y axis" : "Value", w.y[0] ?? null, ["num"], (x) => choose({ y: x ? [x] : [] }))
            )}
            {MULTI.includes(v) && v !== "waterfall" && pick("Split into series by", w.group, dims, (x) => choose({ group: x, y: x ? w.y.slice(0, 1) : w.y }), { optional: "No split", hint: "One line or bar per distinct value of this column" })}
          </div>
        </section>
      )}
      {r && <Options w={w} set={p.set} toggle={toggle} />}
      {r && hasDupes && (
        <details className="we-adv">
          <summary>Combine rows</summary>
          <div className="we-grid">
            <Select label={`When rows share ${v === "heatmap" ? "a cell" : "a label"}`} value={w.agg} items={AGGS} onChange={(agg) => choose({ agg })} />
            {(v === "bar" || v === "donut" || v === "funnel") && (
              <Select
                label="Order"
                value={w.sort}
                items={[
                  ["none", "As the query returns them"],
                  ["value-desc", "Largest first"],
                  ["value-asc", "Smallest first"],
                  ["x", "By label"],
                ]}
                onChange={(sort) => p.set({ sort })}
              />
            )}
            {(v === "bar" || v === "donut") && <NumberIn label={v === "donut" ? "Slices before Other" : "Show at most"} value={w.top} onChange={(top) => p.set({ top: top && top > 0 ? Math.round(top) : null })} placeholder="All" />}
          </div>
        </details>
      )}
    </div>
  );
}

/** Options that change only how the chosen chart draws. */
function Options({ w, set, toggle }: { w: Widget; set: (x: Partial<Widget>) => void; toggle: (label: string, on: boolean, flip: (v: boolean) => void, hint?: string) => ReactNode }) {
  const v = w.viz;
  const items: ReactNode[] = [];
  if (v === "bar") items.push(toggle("Horizontal", w.horizontal, (x) => set({ horizontal: x })), toggle("Stacked", w.stacked, (x) => set({ stacked: x }), "Series on top of each other"));
  if (v === "area") items.push(toggle("Stacked", w.stacked, (x) => set({ stacked: x }), "Series on top of each other: the top edge is the total"));
  if (v === "line" || v === "area") items.push(toggle("Steps", w.step, (x) => set({ step: x }), "Hold each value until the next one, for counts that change in jumps"));
  if (v === "combo") items.push(toggle("Second axis for lines", w.dualAxis, (x) => set({ dualAxis: x }), "Lines read against their own scale on the right"));
  if (v === "waterfall") items.push(toggle("Closing total", w.total, (x) => set({ total: x })));
  if (v === "kpi" || v === "gauge") items.push(toggle("A lower number is better", w.lowerIsBetter, (x) => set({ lowerIsBetter: x }), "Errors, latency, cost: rises read as bad"));
  if (v === "histogram")
    items.push(
      <Select
        key="bins"
        label="Bins"
        value={String(w.bins ?? "auto")}
        items={[["auto", "Chosen from the data"], ...[5, 10, 20, 30, 50].map((n) => [String(n), `About ${n}`] as [string, string])]}
        onChange={(x) => set({ bins: x === "auto" ? null : Number(x) })}
      />,
    );
  if (!items.length) return null;
  return (
    <section>
      <h3 className="we-h">Options</h3>
      <div className="we-opts">{items}</div>
    </section>
  );
}

/** The chart-type picker: grouped cards with a small drawing each; the recommendation marked; unsuitable ones say why. */
function Picker({ groups, list, value, best, unfitWhy, onPick }: { groups: string[]; list: typeof VIZ; value: Viz; best?: Viz; unfitWhy: (v: Viz) => string | null; onPick: (v: Viz) => void }) {
  const ids = list.map((v) => v.id);
  const key = (e: RKeyboardEvent, id: Viz) => {
    const step = { ArrowRight: 1, ArrowDown: 4, ArrowLeft: -1, ArrowUp: -4 }[e.key];
    if (!step) return;
    e.preventDefault();
    const i = Math.max(0, Math.min(ids.length - 1, ids.indexOf(id) + step));
    document.getElementById(`we-vz-${ids[i]}`)?.focus();
  };
  return (
    <div className="we-pick" role="radiogroup" aria-label="Chart">
      {groups.map((g) => (
        <div key={g} className="we-pg">
          <span className="we-pgl">{g}</span>
          <div className="we-pgi">
            {list
              .filter((v) => v.group === g)
              .map((v) => {
                const why = unfitWhy(v.id);
                return (
                  <button
                    key={v.id}
                    id={`we-vz-${v.id}`}
                    role="radio"
                    aria-checked={value === v.id}
                    tabIndex={value === v.id ? 0 : -1}
                    className={`we-vz${value === v.id ? " on" : ""}${why ? " off" : ""}${best === v.id ? " best" : ""}`}
                    onClick={() => !why && onPick(v.id)}
                    aria-disabled={!!why}
                    aria-describedby={why ? `we-vz-why-${v.id}` : undefined}
                    onKeyDown={(e) => key(e, v.id)}
                    data-tip={why ?? v.hint}
                  >
                    <VizGlyph v={v.id} />
                    {why && <span id={`we-vz-why-${v.id}`} hidden>{why}</span>}
                    <span className="we-vzl">{v.label}</span>
                    {best === v.id && (
                      <span className="we-best" aria-label="Recommended">
                        <Lightning size={9} weight="fill" /> Best fit
                      </span>
                    )}
                    {value === v.id && <Check size={11} weight="bold" className="we-tick" aria-hidden="true" />}
                  </button>
                );
              })}
          </div>
        </div>
      ))}
    </div>
  );
}

/* Appearance ------------------------------------------------------------------------------------------------------- */

const SIZES = (viz: Viz): [string, { w: number; h: number }][] =>
  viz === "kpi" || viz === "gauge"
    ? [
        ["Small", { w: 3, h: 4 }],
        ["Medium", { w: 4, h: 6 }],
        ["Large", { w: 6, h: 8 }],
      ]
    : [
        ["Small", { w: 4, h: 6 }],
        ["Medium", { w: 6, h: 8 }],
        ["Large", { w: 8, h: 10 }],
        ["Full width", { w: 12, h: 9 }],
      ];

function LookTab({ w, r, fields, set, setSize }: { w: Widget; r: DashResult | null; fields: Field[]; set: (x: Partial<Widget>) => void; setSize: (at: { w: number; h: number }) => void }) {
  const used = new Set([w.x, w.group, w.compare, ...w.y, ...w.y2]);
  const shownTimes = fields.some((f) => f.role === "time" && (w.viz === "table" || used.has(f.name)));
  // Number formats matter wherever a number is shown; a table without number columns has none.
  const numbersShown = w.viz !== "table" || fields.some((f) => f.role === "num");
  const legend = LEGEND.includes(w.viz) && (w.viz === "donut" || w.y.length + w.y2.length > 1 || !!w.group);
  const sizes = SIZES(w.viz);
  const cur = sizes.find(([, s]) => s.w === w.at.w && s.h === w.at.h)?.[0] ?? "Custom";
  return (
    <div className="we-look">
      <section>
        <h3 className="we-h">Title</h3>
        <div className="we-grid">
          <Text label="Title" value={w.title} onChange={(title) => set({ title })} placeholder="Untitled widget" />
          <Text label="Description" value={w.description} onChange={(description) => set({ description })} placeholder="Shown when hovering the title" />
        </div>
      </section>
      {numbersShown && (
        <section>
          <h3 className="we-h">Numbers</h3>
          <Seg label="Number format" value={w.numFormat} items={NUM_FORMATS} onChange={(numFormat) => set({ numFormat })} />
          <div className="we-grid">
            <NumberIn label="Decimals" value={w.decimals} onChange={(decimals) => set({ decimals: decimals == null ? null : Math.max(0, Math.min(9, Math.round(decimals))) })} placeholder={w.numFormat === "auto" ? "Every digit" : "Automatic"} />
            {w.numFormat === "currency" && <Text label="Currency code" value={w.currency} onChange={(c) => set({ currency: c.toUpperCase().slice(0, 3) })} placeholder="USD" />}
          </div>
        </section>
      )}
      {shownTimes && (
        <section>
          <h3 className="we-h">Dates</h3>
          <Seg label="Date format" value={w.dateFormat} items={DATE_FORMATS} onChange={(dateFormat) => set({ dateFormat })} />
          <p className="we-note">Values with a time zone show in the app's time zone; values without one show exactly as stored.</p>
        </section>
      )}
      {legend && (
        <section>
          <h3 className="we-h">Legend</h3>
          <Toggle label="Show the legend" on={w.legend} flip={(legend) => set({ legend })} />
        </section>
      )}
      {w.viz === "table" && r && (
        <section>
          <h3 className="we-h">Columns</h3>
          <ul className="we-cols">
            {fields.map((f) => {
              const c = w.columns[f.name] ?? {};
              const put = (x: Partial<typeof c>) => set({ columns: { ...w.columns, [f.name]: { ...c, ...x } } });
              return (
                <li key={f.name}>
                  <label className="toggle">
                    <input type="checkbox" checked={!c.hidden} onChange={(e) => put({ hidden: !e.target.checked })} aria-label={`Show ${f.name}`} />
                    <span className="tg" />
                  </label>
                  <RoleIcon role={f.role} f={f} />
                  <span className={`we-fname${c.hidden ? " dim" : ""}`}>{f.name}</span>
                  {f.role === "num" && (
                    <span className="field we-frole">
                      <select value={c.format ?? ""} onChange={(e) => put({ format: (e.target.value || undefined) as NumFormat | undefined })} aria-label={`Format of ${f.name}`}>
                        <option value="">Like the others</option>
                        {NUM_FORMATS.map(([id, l]) => (
                          <option key={id} value={id}>
                            {l}
                          </option>
                        ))}
                      </select>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <section>
        <h3 className="we-h">Size</h3>
        <Seg label="On the dashboard" value={cur} items={[...sizes.map(([l]) => [l, l] as [string, string]), ...(cur === "Custom" ? [["Custom", "Custom"] as [string, string]] : [])]} onChange={(l) => l !== "Custom" && setSize(sizes.find(([x]) => x === l)![1])} />
        <details className="we-adv">
          <summary>Exact size</summary>
          <div className="we-grid">
            <NumberIn label={`Width (of ${COLS} columns)`} value={w.at.w} onChange={(n) => n && setSize({ w: Math.max(minSize(w.viz).w, Math.min(COLS, Math.round(n))), h: w.at.h })} />
            <NumberIn label="Height (rows)" value={w.at.h} onChange={(n) => n && setSize({ w: w.at.w, h: Math.max(minSize(w.viz).h, Math.min(40, Math.round(n))) })} />
          </div>
        </details>
      </section>
    </div>
  );
}

/* Controls ------------------------------------------------------------------------------------------------------- */

function FieldPick({ label, value, fields, accept, onPick, optional, hint }: { label: string; value: string | null; fields: Field[]; accept: Role[]; onPick: (v: string | null) => void; optional?: string; hint?: string }) {
  const pop = usePop();
  const list = useRef<HTMLDivElement>(null);
  const cur = fields.find((f) => f.name === value);
  const ok = fields.filter((f) => accept.includes(f.role));
  const other = fields.filter((f) => !accept.includes(f.role));
  const nav = (e: RKeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...list.current!.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
  };
  return (
    <div className="we-f">
      <span className="label" data-tip={hint}>
        {label}
      </span>
      <button type="button" className={`we-fp${!value ? " empty" : ""}${value && !cur ? " gone" : ""}`} onClick={pop.open} aria-haspopup="listbox" aria-label={`${label}: ${value ?? optional ?? "none"}`}>
        {cur ? <RoleIcon role={cur.role} f={cur} /> : null}
        <span className="grow">{value ? value : (optional ?? "Choose a column")}</span>
        {cur && <span className="we-fkind">{cur.kind}</span>}
        <CaretDown size={10} weight="bold" />
      </button>
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} width={300}>
          <div ref={list} role="listbox" aria-label={label} onKeyDown={nav}>
            {optional && (
              <button className={`item${!value ? " hot" : ""}`} onClick={() => (onPick(null), pop.close())} role="option" aria-selected={!value} autoFocus={!value}>
                <span className="grow dim">{optional}</span>
              </button>
            )}
            {ok.map((f) => (
              <button key={f.name} className={`item${f.name === value ? " hot" : ""}`} onClick={() => (onPick(f.name), pop.close())} role="option" aria-selected={f.name === value} autoFocus={f.name === value || (!value && !optional && f === ok[0])}>
                <RoleIcon role={f.role} f={f} />
                <span className="grow">{f.name}</span>
                <span className="we-fkind">{f.kind}</span>
              </button>
            ))}
            {!ok.length && <div className="df-msg">No column of the right kind. Under Query › Result columns, set a column to be read as {accept.map((a) => ROLE_LABEL[a]).join(" or ")}.</div>}
            {other.length > 0 && (
              <>
                <hr />
                <div className="pop-sub label">Not usable here</div>
                {other.map((f) => (
                  <button key={f.name} className="item" disabled data-tip={`${ROLE_LABEL[f.role]}: needs ${accept.map((a) => ROLE_LABEL[a].toLowerCase()).join(" or ")}`}>
                    <RoleIcon role={f.role} f={f} />
                    <span className="grow">{f.name}</span>
                    <span className="we-fkind">{ROLE_LABEL[f.role]}</span>
                  </button>
                ))}
              </>
            )}
          </div>
        </Popover>
      )}
    </div>
  );
}

function Chips({ names, on, fields, onChange, single }: { names: string[]; on: string[]; fields: Field[]; onChange: (v: string[]) => void; single?: boolean }) {
  if (!names.length) return <span className="dim we-note">The result has no number column to add.</span>;
  return (
    <div className="we-chips" role="group">
      {names.map((n) => {
        const f = fields.find((x) => x.name === n);
        const sel = on.includes(n);
        return (
          <button key={n} type="button" aria-pressed={sel} className={`we-chip${sel ? " on" : ""}`} onClick={() => onChange(sel ? on.filter((x) => x !== n) : single ? [n] : [...on, n])}>
            {f && <RoleIcon role={f.role} f={f} size={11} />}
            {n}
          </button>
        );
      })}
    </div>
  );
}

function Toggle({ label, on, flip, hint }: { label: string; on: boolean; flip: (v: boolean) => void; hint?: string }) {
  return (
    <label className="toggle we-toggle" data-tip={hint}>
      <input type="checkbox" checked={on} onChange={(e) => flip(e.target.checked)} />
      <span className="tg" />
      {label}
    </label>
  );
}

function Seg<T extends string>({ label, value, items, onChange }: { label: string; value: T; items: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="we-f wide">
      <span className="label">{label}</span>
      <div className="seg dseg we-seg" role="radiogroup" aria-label={label}>
        {items.map(([v, l]) => (
          <button key={v} type="button" className={value === v ? "on" : ""} onClick={() => onChange(v)} role="radio" aria-checked={value === v}>
            {l}
          </button>
        ))}
      </div>
    </div>
  );
}

function Select<T extends string>({ label, value, items, onChange }: { label: string; value: T; items: [T, string][]; onChange: (v: T) => void }) {
  return (
    <label className="we-f">
      <span className="label">{label}</span>
      <span className="field">
        <select value={value} onChange={(e) => onChange(e.target.value as T)}>
          {items.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </span>
    </label>
  );
}

function Text({ label, value, onChange, placeholder }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <label className="we-f">
      <span className="label">{label}</span>
      <span className="field">
        <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />
      </span>
    </label>
  );
}

function NumberIn({ label, value, onChange, placeholder }: { label: string; value: number | null; onChange: (v: number | null) => void; placeholder?: string }) {
  const [text, setText] = useState(value == null ? "" : String(value));
  useEffect(() => setText(value == null ? "" : String(value)), [value]);
  const bad = text.trim() !== "" && !/^-?\d+(\.\d+)?$/.test(text.trim());
  return (
    <label className="we-f">
      <span className="label">{label}</span>
      <span className={`field${bad ? " bad" : ""}`}>
        <input
          inputMode="decimal"
          value={text}
          placeholder={placeholder}
          aria-invalid={bad}
          onChange={(e) => {
            setText(e.target.value);
            const t = e.target.value.trim();
            if (t === "") onChange(null);
            else if (/^-?\d+(\.\d+)?$/.test(t)) onChange(Number(t));
          }}
        />
      </span>
    </label>
  );
}

/** A small drawing of each visualization, in the current ink. */
export function VizGlyph({ v }: { v: Viz }) {
  const p = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  const faint = { fill: "currentColor", opacity: 0.3 };
  return (
    <svg width="44" height="30" viewBox="0 0 44 30" aria-hidden="true" className="we-glyph">
      {v === "kpi" && (
        <>
          <text x="4" y="19" fontSize="15" fontWeight="700" fill="currentColor">
            42
          </text>
          <path {...p} strokeWidth={1.2} d="M27 22 L31 18 L34 20 L40 12" />
        </>
      )}
      {v === "gauge" && (
        <>
          <path {...p} strokeWidth={4} opacity={0.25} d="M8 25 A14 14 0 1 1 36 25" />
          <path {...p} strokeWidth={4} d="M8 25 A14 14 0 0 1 30 12.5" />
        </>
      )}
      {v === "line" && <path {...p} d="M3 23 L11 14 L18 18 L26 8 L33 12 L41 5" />}
      {v === "area" && (
        <>
          <path d="M3 23 L11 14 L18 18 L26 8 L33 12 L41 5 L41 27 L3 27 Z" {...faint} />
          <path {...p} d="M3 23 L11 14 L18 18 L26 8 L33 12 L41 5" />
        </>
      )}
      {v === "bar" && <path {...p} strokeWidth={5} strokeLinecap="butt" d="M7 27V15 M16 27V7 M25 27V12 M34 27V19" />}
      {v === "combo" && (
        <>
          <path fill="currentColor" opacity={0.35} d="M5 15h6v12h-6z M15 9h6v18h-6z M25 13h6v14h-6z M35 18h6v9h-6z" />
          <path {...p} d="M8 12 L18 5 L28 9 L38 4" />
        </>
      )}
      {v === "waterfall" && <path fill="currentColor" d="M4 13h6v14h-6z M12 8h6v5h-6z M20 8h6v8h-6z M28 12h6v4h-6z M36 12h6v15h-6z" opacity={0.85} />}
      {v === "donut" && <circle cx="22" cy="15" r="10" {...p} strokeWidth={5} strokeDasharray="38 25" />}
      {v === "funnel" && <path fill="currentColor" d="M4 4h36l-2 6h-32z M8 12h28l-2 6h-24z M12 20h20l-2 6h-16z" opacity={0.85} />}
      {v === "treemap" && <path fill="currentColor" d="M3 3h22v24h-22z M27 3h14v13h-14z M27 18h7v9h-7z M36 18h5v9h-5z" opacity={0.75} />}
      {v === "scatter" &&
        [
          [6, 22],
          [11, 17],
          [16, 20],
          [21, 12],
          [27, 14],
          [31, 7],
          [37, 9],
          [14, 25],
        ].map(([x, y]) => <circle key={`${x}${y}`} cx={x} cy={y} r="1.9" fill="currentColor" />)}
      {v === "histogram" && <path fill="currentColor" d="M3 23h5v4h-5z M9 15h5v12h-5z M15 7h5v20h-5z M21 5h5v22h-5z M27 12h5v15h-5z M33 19h5v8h-5z M39 24h3v3h-3z" opacity={0.85} />}
      {v === "boxplot" && (
        <>
          <path {...p} strokeWidth={1.3} d="M11 3v6 M11 21v6 M31 6v5 M31 20v4" />
          <rect x="6" y="9" width="10" height="12" rx="1" {...p} strokeWidth={1.4} />
          <rect x="26" y="11" width="10" height="9" rx="1" {...p} strokeWidth={1.4} />
          <path {...p} d="M6 14h10 M26 16h10" />
        </>
      )}
      {v === "heatmap" && [0, 1, 2].flatMap((r) => [0, 1, 2, 3, 4].map((c) => <rect key={`${r}${c}`} x={3 + c * 8} y={3 + r * 8.5} width="7" height="7.5" rx="1.2" fill="currentColor" opacity={0.18 + ((r * 5 + c * 3) % 7) * 0.12} />))}
      {v === "calendar" && [0, 1, 2, 3].flatMap((r) => [0, 1, 2, 3, 4, 5, 6].map((c) => <rect key={`${r}${c}`} x={3 + c * 5.7} y={4 + r * 5.8} width="4.6" height="4.6" rx="0.9" fill="currentColor" opacity={0.15 + ((r * 7 + c * 5) % 9) * 0.1} />))}
      {v === "table" && <path {...p} strokeWidth={1.4} d="M3 5H41 M3 12H41 M3 19H41 M3 26H41 M14 5V26" />}
      {v === "text" && <path {...p} d="M6 7H38 M6 14H32 M6 21H26" />}
    </svg>
  );
}
