// One dashboard: its header, live control, filter bar and grid of widgets, in View, Edit or presentation mode.
// View runs what it shows (Production only after the user asks); Edit works on a draft that Save writes and Discard
// drops, with undo; nothing runs again because a widget moved.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactGridLayout, { useContainerWidth, verticalCompactor, type Layout } from "react-grid-layout";
import { ArrowClockwise, ArrowCounterClockwise, ArrowsOut, CaretDown, ChartBar, CircleNotch, Copy, DotsThree, PencilSimple, Plus, SquaresFour, TextAlignLeft, Trash, WarningCircle, X } from "@phosphor-icons/react";
import { isDbError, type ConnConfig, type DbError, type Engine } from "../data/api";
import { useLive } from "../data/live";
import { connectTab } from "../data/tabs";
import { useStore } from "../store";
import { EnvBadge } from "../ui/Env";
import { Popover, usePop } from "../ui/Popover";
import { clock, grouped, plural, relative, took } from "../lib/format";
import { Calm, Markdown, Visual } from "./charts";
import { FilterBar, type Labels } from "./Filters";
import type { Option } from "../ui/Options";
import { COLS, fit, intervalLabel, INTERVALS, minSize, newWidget, NOT_SAVED, place, PROD_MIN_SECONDS, ROW_H, SIZE, useDashboards, VIZ, type Dashboard, type Viz, type Widget } from "./model";
import { cached, CANCELLED, keyOf, Runner, setRun, useResults, type RunState } from "./run";
import { misfit } from "./shape";
import { andList, bind, comparisonUnset, initial, unknownText, usedVars, type Idle, type Values } from "./vars";
import { WidgetEditor } from "./WidgetEditor";
import { VarEditor } from "./VarEditor";

/** Variable values and unsaved drafts outlive the page while the app runs, so switching pages loses neither. */
const sessionValues = new Map<string, Values>();
const drafts = new Map<string, { draft: Dashboard; undo: Dashboard[] }>();

const MARGIN = 12;

export function Board({ saved, conn }: { saved: Dashboard; conn: ConnConfig }) {
  const st = useLive((s) => s.sessions[conn.id]);
  const save = useDashboards((s) => s.save);
  const notify = useStore((s) => s.notify);
  const prod = conn.environment === "production";
  const engine = conn.engine;
  const open = st?.status === "open";
  const dbNow = st?.session?.database ?? "";
  const dbOk = !dbNow || !saved.database || dbNow === saved.database;

  /* Edit mode: a draft, undo, discard ------------------------------------------------------------------------- */
  const [ed, setEd] = useState(() => drafts.get(saved.id) ?? null);
  useEffect(() => {
    if (ed) drafts.set(saved.id, ed);
    else drafts.delete(saved.id);
  }, [ed, saved.id]);
  const d = ed?.draft ?? saved;
  const edit = !!ed;
  // Every edit leaves a layout the grid can draw as it is: no cell on another, none under its minimum or past the edge.
  const change = useCallback((fn: (d: Dashboard) => Dashboard) => setEd((e) => (e ? { draft: tidy(fn(e.draft)), undo: [...e.undo.slice(-49), e.draft] } : e)), []);
  const undo = () => setEd((e) => (e && e.undo.length ? { draft: e.undo[e.undo.length - 1], undo: e.undo.slice(0, -1) } : e));
  const [busySave, setBusySave] = useState(false);
  const commit = async () => {
    if (!ed) return;
    setBusySave(true);
    try {
      await save(ed.draft);
      setEd(null);
    } catch (e) {
      notify(isDbError(e) && e.kind === "conflict" ? NOT_SAVED : `Could not save the dashboard: ${(e as DbError).message ?? e}`);
    } finally {
      setBusySave(false);
    }
  };

  /* Variables ----------------------------------------------------------------------------------------------- */
  const [values, setValues] = useState<Values>(() => sessionValues.get(saved.id) ?? Object.fromEntries(saved.variables.map((v) => [v.name, initial(v)])));
  useEffect(() => void sessionValues.set(saved.id, values), [values, saved.id]);
  // A variable added or renamed in Edit starts at its default.
  useEffect(() => {
    const missing = d.variables.filter((v) => !(v.name in values));
    if (missing.length) setValues((x) => ({ ...x, ...Object.fromEntries(missing.map((v) => [v.name, initial(v)])) }));
  }, [d.variables]);
  const [labels, setLabels] = useState<Labels>({});
  const learn = useCallback((name: string, opts: Option[]) => setLabels((l) => ({ ...l, [name]: { ...l[name], ...Object.fromEntries(opts.map((o) => [o.value, o.label])) } })), []);

  /* Running ------------------------------------------------------------------------------------------------- */
  const runner = useMemo(() => (open && dbOk ? new Runner(conn.id, dbNow, prod ? 2 : 4, prod ? 15_000 : 60_000) : null), [open, dbOk, conn.id, dbNow, prod, st?.epoch]);
  useEffect(() => () => runner?.dispose(), [runner]);
  // Production: opening a dashboard runs nothing until the user asks once.
  const [armed, setArmed] = useState(!prod);
  const go = !!runner && armed;
  // Why nothing runs now, so the editors can tell a closed connection, Production waiting for Run queries and another database apart.
  const idle: Idle | null = !open ? { why: "connect" } : !dbOk ? { why: "database", reads: saved.database, on: dbNow } : !armed ? { why: "arm" } : null;
  const dRef = useRef(d);
  dRef.current = d;
  const valuesRef = useRef(values);
  valuesRef.current = values;

  const runOne = useCallback(
    (w: Widget, force: boolean): Promise<void> => {
      if (w.viz === "text") return Promise.resolve();
      const prev: RunState = useResults.getState().w[w.id] ?? { status: "idle" };
      if (!w.sql.trim()) return void setRun(w.id, { status: "idle", result: undefined, key: undefined, want: undefined, error: undefined }), Promise.resolve();
      const b = bind(dRef.current.variables, valuesRef.current, w.sql, engine);
      if (b.unknown.length) {
        setRun(w.id, { status: "error", error: { kind: "input", message: unknownText(b.unknown[0]), code: null, position: null, detail: null, hint: null } });
        return Promise.resolve();
      }
      if (b.missing.length) {
        runner?.cancel(w.id);
        setRun(w.id, { status: "blocked", want: undefined, blocked: b.missing.map((m) => m.label || m.name) });
        return Promise.resolve();
      }
      const req = { sql: w.sql, params: b.params, purpose: "widget" as const, limit: null };
      const key = keyOf(conn.id, dbNow, req);
      const hit = cached(key);
      if (hit && (!force || !go)) {
        // An older run still going for other values must not land on top of this answer.
        runner?.cancel(w.id);
        setRun(w.id, { status: "ok", result: hit.result, key, params: req.params, want: key, at: hit.at, stale: false, error: undefined, blocked: undefined });
        return Promise.resolve();
      }
      if (!go) {
        // Nothing may run now: what is on screen is marked as not current.
        if (prev.result) setRun(w.id, { want: key, stale: prev.key !== key || prev.stale || !open, status: prev.status === "loading" ? "ok" : prev.status });
        return Promise.resolve();
      }
      setRun(w.id, { status: "loading", want: key, blocked: undefined });
      const current = () => useResults.getState().w[w.id]?.want === key;
      return runner!
        .run(w.id, req)
        .then(({ result, at }) => void (current() && setRun(w.id, { status: "ok", result, key, params: req.params, at, stale: false, error: undefined })))
        .catch((e: DbError) => {
          if (e === CANCELLED || e.kind === "cancelled" || !current()) return;
          const had = useResults.getState().w[w.id]?.result;
          setRun(w.id, { status: "error", error: e, stale: !!had });
        });
    },
    [runner, go, engine, conn.id, dbNow, open],
  );

  const [lastOk, setLastOk] = useState<number | null>(null);
  const runAll = useCallback(
    async (force: boolean, only?: Set<string>) => {
      const ws = dRef.current.widgets.filter((w) => !only || only.has(w.id));
      await Promise.all(ws.map((w) => runOne(w, force)));
      const states = useResults.getState().w;
      const ran = ws.filter((w) => w.viz !== "text" && w.sql.trim());
      // "Updated" means every widget: a partial refresh (one variable's widgets) does not move it.
      if (go && !only && ran.length && ran.every((w) => ["ok", "blocked"].includes(states[w.id]?.status ?? "idle"))) setLastOk(Date.now());
    },
    [runOne, go],
  );

  // Opening, connecting, or the first Production run: everything (from the session cache where it can).
  useEffect(() => void runAll(false), [runner, armed]);

  // A variable changed: only the widgets that use it run again; dropdowns that depend on it start over.
  const prevValues = useRef(values);
  useEffect(() => {
    const was = prevValues.current;
    prevValues.current = values;
    const changed = new Set(Object.keys({ ...was, ...values }).filter((k) => was[k] !== values[k]));
    if (!changed.size) return;
    const vars = dRef.current.variables;
    const kids = vars.filter((v) => v.type === "query" && v.sql && usedVars(vars, v.sql, engine).some((p) => changed.has(p.name)) && values[v.name] != null);
    if (kids.length) setValues((x) => ({ ...x, ...Object.fromEntries(kids.map((k) => [k.name, null])) }));
    const hit = new Set(dRef.current.widgets.filter((w) => usedVars(vars, w.sql, engine).some((v) => changed.has(v.name))).map((w) => w.id));
    if (hit.size) void runAll(false, hit);
  }, [values]);

  // Edit: a widget whose SQL changed runs (a widget that only moved never does).
  const sqlOf = useRef(new Map(d.widgets.map((w) => [w.id, w.sql])));
  useEffect(() => {
    const fresh = d.widgets.filter((w) => sqlOf.current.get(w.id) !== w.sql);
    sqlOf.current = new Map(d.widgets.map((w) => [w.id, w.sql]));
    if (fresh.length) void runAll(false, new Set(fresh.map((w) => w.id)));
  }, [d.widgets]);

  /* Live ---------------------------------------------------------------------------------------------------- */
  const minSeconds = prod ? PROD_MIN_SECONDS : INTERVALS[0];
  const seconds = Math.max(saved.refresh.seconds, minSeconds);
  // Production never starts polling by itself, whatever was saved.
  const [live, setLive] = useState(saved.refresh.live && !prod);
  const setRefresh = (r: Partial<Dashboard["refresh"]>) => void save({ ...saved, refresh: { ...saved.refresh, ...r } }).catch(() => undefined);
  const toggleLive = () => {
    const on = !live;
    setLive(on);
    if (on && prod) setArmed(true);
    setRefresh({ live: on });
  };
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!live || !go || edit) return;
    let t = 0;
    let stop = false;
    const loop = async () => {
      // A hidden window does not poll; the next turn checks again.
      if (!document.hidden) await runAll(true);
      if (!stop) t = window.setTimeout(loop, seconds * 1000);
    };
    t = window.setTimeout(loop, seconds * 1000);
    return () => {
      stop = true;
      window.clearTimeout(t);
    };
  }, [live, go, edit, seconds, runAll]);
  // "Updated 2m ago" stays true without a query.
  useEffect(() => {
    const t = window.setInterval(() => setTick((n) => n + 1), 15_000);
    return () => window.clearInterval(t);
  }, []);
  void tick;

  /* Presentation, editors ------------------------------------------------------------------------------------ */
  const [present, setPresent] = useState(false);
  useEffect(() => {
    if (!present) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && (e.stopPropagation(), setPresent(false));
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  }, [present]);
  const [editing, setEditing] = useState<string | null>(null);
  const [varsOpen, setVarsOpen] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  useEffect(() => void (!edit && setDiscarding(false)), [edit]);

  // A new widget lives only in the editor until it is added: cancelling leaves nothing behind.
  const [pending, setPending] = useState<Widget | null>(null);
  const [gridWidth, setGridWidth] = useState(1000);
  const into = (w: Widget) => {
    const placed = { ...w, at: place(fit(d.widgets), w.at.w, w.at.h) };
    if (!edit) setEd({ draft: tidy({ ...saved, widgets: [...saved.widgets, placed] }), undo: [saved] });
    else change((x) => ({ ...x, widgets: [...x.widgets, placed] }));
    return placed;
  };
  const addWidget = () => setPending(newWidget("table", { x: 0, y: 0, ...SIZE.table }));
  const addText = () => setEditing(into(newWidget("text", { x: 0, y: 0, ...SIZE.text })).id);
  // A saved layout that overlaps is shown repaired; Edit starts from that repair, and only Save writes it.
  const startEdit = () => setEd({ draft: tidy(structuredClone(saved)), undo: [] });
  // From View mode, editing one widget opens Edit mode around it.
  const editWidget = (id: string) => {
    if (!edit) startEdit();
    setEditing(id);
  };
  const duplicateOne = (id: string) => (edit ? change((x) => duplicateWidget(x, id)) : setEd({ draft: tidy(duplicateWidget(tidy(saved), id)), undo: [saved] }));

  // Edit-mode keys: ⌘Z undoes, ⌘S saves.
  useEffect(() => {
    if (!edit) return;
    const k = (e: KeyboardEvent) => {
      if (document.querySelector(".scrim")) return;
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, .cm-editor")) return;
      if (e.metaKey && e.key.toLowerCase() === "z" && !e.shiftKey) (e.preventDefault(), undo());
      if (e.metaKey && e.key.toLowerCase() === "s") (e.preventDefault(), void commit());
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  });

  const states = useResults((s) => s.w);
  // Stale: an older result is on screen because its refresh failed. Failed: no result at all.
  const stale = d.widgets.filter((w) => states[w.id]?.stale).length;
  const failed = d.widgets.filter((w) => w.viz !== "text" && states[w.id]?.status === "error" && !states[w.id]?.stale).length;
  const loading = d.widgets.some((w) => states[w.id]?.status === "loading");
  const editingWidget = d.widgets.find((w) => w.id === editing);
  const filterCtx = { vars: d.variables, values, engine, runner: go ? runner : null, idle, live: go, labels, learn };

  const body = (
    <div className={`dh${edit ? " edit" : ""}${present ? " present" : ""}`}>
      <header className="dh-head">
        <div className="dh-titles">
          {edit ? (
            <>
              <input className="dh-name-in" value={d.name} onChange={(e) => change((x) => ({ ...x, name: e.target.value }))} aria-label="Dashboard name" placeholder="Dashboard name" />
              <input className="dh-desc-in" value={d.description} onChange={(e) => change((x) => ({ ...x, description: e.target.value }))} aria-label="Description" placeholder="Add a description" />
            </>
          ) : (
            <>
              <Switcher d={d} prod={prod} />
              {d.description && <p className="dh-desc">{d.description}</p>}
            </>
          )}
        </div>
        <div className="dh-acts">
          {edit ? (
            <>
              <button className="btn outline" onClick={addWidget} data-tip="Write a query; Loupe suggests the chart">
                <Plus size={12} weight="bold" /> Add widget
              </button>
              <button className="btn" onClick={addText}>
                <TextAlignLeft size={13} /> Add text
              </button>
              <button className="btn" onClick={() => setVarsOpen(true)}>
                Variables{d.variables.length ? ` · ${d.variables.length}` : ""}
              </button>
              <span className="sep" />
              <button className="btn icon" disabled={!ed!.undo.length} onClick={undo} data-tip="Undo  ⌘Z" aria-label="Undo">
                <ArrowCounterClockwise size={14} />
              </button>
              <button className="btn" onClick={() => (ed!.undo.length ? setDiscarding(true) : (setEd(null), void runAll(false)))} data-tip="Discard every change made since you started editing">
                Discard
              </button>
              <button className="btn primary" disabled={busySave || !d.name.trim()} onClick={() => void commit()} data-tip="⌘S">
                Save
              </button>
            </>
          ) : (
            <>
              <LiveControl live={live} seconds={seconds} min={minSeconds} prod={prod} canRun={!!runner} loading={loading} stale={stale} failed={failed} lastOk={lastOk} onToggle={toggleLive} onInterval={(s) => setRefresh({ seconds: s })} />
              <button className="btn icon" disabled={!runner || loading} onClick={() => (setArmed(true), void runAll(true))} data-tip="Refresh every widget" aria-label="Refresh">
                {loading ? <CircleNotch size={14} className="spin" /> : <ArrowClockwise size={14} />}
              </button>
              <button className="btn icon" onClick={() => setPresent(!present)} data-tip={present ? "Leave presentation  Esc" : "Present"} aria-label={present ? "Leave presentation" : "Present"}>
                {present ? <X size={14} /> : <ArrowsOut size={14} />}
              </button>
              {!present && (
                <button className="btn outline" onClick={startEdit}>
                  <PencilSimple size={12} /> Edit
                </button>
              )}
            </>
          )}
        </div>
      </header>
      <FilterBar ctx={filterCtx} set={(name, v) => setValues((x) => ({ ...x, [name]: v }))} edit={edit} onEditVars={() => setVarsOpen(true)} />
      <Banner conn={conn} d={d} open={open} dbOk={dbOk} dbNow={dbNow} status={st?.status} armed={armed} onArm={() => setArmed(true)} />
      {discarding && (
        <div className="dh-banner" role="alertdialog" aria-label="Discard changes">
          <WarningCircle size={14} weight="fill" />
          <span className="grow">Discard your changes to this dashboard? This cannot be undone.</span>
          <button className="btn cs-danger" onClick={() => (setDiscarding(false), setEd(null), void runAll(false))}>
            Discard
          </button>
          <button className="btn" onClick={() => setDiscarding(false)} autoFocus>
            Cancel
          </button>
        </div>
      )}
      {ed && (saved.revision ?? 0) !== (ed.draft.revision ?? 0) && (
        // The saved dashboard moved on while this draft was open (an agent or another page saved it). Saving would be refused: the user chooses.
        <div className="dh-banner">
          <WarningCircle size={14} weight="fill" />
          <span className="grow">This dashboard was changed elsewhere (by an agent or another tab) while you were editing. Saving now would replace those changes.</span>
          <button className="btn" onClick={() => (setEd(null), void runAll(false))}>
            Discard my edits
          </button>
          <button className="btn outline" onClick={() => setEd((e) => (e ? { ...e, draft: { ...e.draft, revision: saved.revision } } : e))}>
            Keep my edits
          </button>
        </div>
      )}
      {d.widgets.length ? <Grid d={d} engine={engine} edit={edit} onWidth={setGridWidth} onLayout={(l) => change((x) => relayout(x, l))} onEdit={editWidget} onRemove={(id) => change((x) => ({ ...x, widgets: x.widgets.filter((w) => w.id !== id) }))} onDuplicate={duplicateOne} onRefresh={(w) => void runOne(w, true)} canRun={go} /> : <Empty onAdd={addWidget} onText={addText} />}
      {editingWidget && <WidgetEditor key={editingWidget.id} w={editingWidget} isNew={false} d={d} conn={conn} runner={go ? runner : null} idle={idle} values={values} gridWidth={gridWidth} onDone={(w) => (change((x) => ({ ...x, widgets: fit(x.widgets.map((y) => (y.id === w.id ? w : y)), w.id) })), setEditing(null))} onCancel={() => setEditing(null)} />}
      {pending && <WidgetEditor key={pending.id} w={pending} isNew d={d} conn={conn} runner={go ? runner : null} idle={idle} values={values} gridWidth={gridWidth} onDone={(w) => (into(w), setPending(null))} onCancel={() => setPending(null)} />}
      {varsOpen && <VarEditor d={d} conn={conn} runner={go ? runner : null} idle={idle} values={values} onDone={(vars) => (change((x) => ({ ...x, variables: vars })), setVarsOpen(false))} onCancel={() => setVarsOpen(false)} />}
    </div>
  );
  return present ? <div className="dh-stage">{body}</div> : body;
}

const tidy = (d: Dashboard): Dashboard => {
  const widgets = fit(d.widgets);
  return widgets === d.widgets ? d : { ...d, widgets };
};

function relayout(d: Dashboard, l: Layout): Dashboard {
  let moved = false;
  const widgets = d.widgets.map((w) => {
    const it = l.find((x) => x.i === w.id);
    if (!it || (it.x === w.at.x && it.y === w.at.y && it.w === w.at.w && it.h === w.at.h)) return w;
    moved = true;
    return { ...w, at: { x: it.x, y: it.y, w: it.w, h: it.h } };
  });
  return moved ? { ...d, widgets } : d;
}

function duplicateWidget(d: Dashboard, id: string): Dashboard {
  const w = d.widgets.find((x) => x.id === id);
  if (!w) return d;
  const copy = { ...structuredClone(w), id: `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, title: w.title ? `${w.title} copy` : "" };
  copy.at = place(d.widgets, w.at.w, w.at.h);
  return { ...d, widgets: [...d.widgets, copy] };
}

/* Header controls ---------------------------------------------------------------------------------------------- */

/** The dashboard's name, and a way to every other dashboard of the connection without going back to the library. */
function Switcher({ d, prod }: { d: Dashboard; prod: boolean }) {
  const pop = usePop();
  const [q, setQ] = useState("");
  const all = useDashboards((s) => s.all);
  const go = useStore((s) => s.go);
  const mine = all.filter((x) => x.connection === d.connection).sort((a, b) => a.name.localeCompare(b.name));
  const shown = q.trim() ? mine.filter((x) => x.name.toLowerCase().includes(q.trim().toLowerCase())) : mine;
  return (
    <h1 className="dh-name">
      <button className="dh-switch" onClick={(e) => (setQ(""), pop.open(e))} aria-haspopup="menu" data-tip="Switch dashboard">
        <span className="dh-name-t">{d.name}</span>
        <CaretDown size={12} weight="bold" />
      </button>
      {prod && <EnvBadge env="production" />}
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} width={300}>
          {mine.length > 7 && (
            <div className="field df-search">
              <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a dashboard" aria-label="Find a dashboard" />
            </div>
          )}
          <div className="df-list">
            {shown.map((x) => (
              <button key={x.id} className={`item${x.id === d.id ? " hot" : ""}`} onClick={() => (pop.close(), x.id !== d.id && go({ query: x.id }))}>
                <ChartBar size={13} />
                <span className="grow">{x.name}</span>
                <span className="dim">{x.widgets.length}</span>
              </button>
            ))}
            {!shown.length && <div className="df-msg">No dashboard is called that.</div>}
          </div>
          <hr />
          <button className="item" onClick={() => (pop.close(), openPageFor(d.id))}>
            <Copy size={13} />
            <span className="grow">Open in New Tab</span>
          </button>
          <button className="item" onClick={() => (pop.close(), go({ query: null }))}>
            <SquaresFour size={13} />
            <span className="grow">All Dashboards</span>
          </button>
        </Popover>
      )}
    </h1>
  );
}

const openPageFor = (id: string) => useStore.getState().openPage({ ws: "dashboard", query: id }, { reuse: false });

function LiveControl(p: { live: boolean; seconds: number; min: number; prod: boolean; canRun: boolean; loading: boolean; stale: number; failed: number; lastOk: number | null; onToggle: () => void; onInterval: (s: number) => void }) {
  const pop = usePop();
  const state = !p.canRun ? "off" : p.stale || p.failed ? "stale" : p.live ? "live" : "paused";
  const label = state === "off" ? "Not running" : p.stale ? `${p.stale} stale` : p.failed ? `${p.failed} failed` : p.live ? `Live · ${intervalLabel(p.seconds)}` : "Paused";
  const tip =
    state === "stale"
      ? [p.stale ? `${plural(p.stale, "widget")} ${p.stale === 1 ? "shows" : "show"} an older result: the last refresh failed.` : "", p.failed ? `${plural(p.failed, "widget")} could not run.` : ""].filter(Boolean).join(" ")
      : p.lastOk
        ? `Last complete refresh ${clock(p.lastOk)}`
        : "Not refreshed yet";
  return (
    <>
      <button className={`dh-live ${state}`} onClick={pop.open} disabled={!p.canRun} data-tip={tip} aria-haspopup="menu">
        <i />
        {label}
        {p.lastOk && state !== "off" && <span className="dh-ago">{relative(p.lastOk).replace(/^in /, "").replace(/ ago$/, "")} ago</span>}
      </button>
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} width={240} align="end">
          <button className="item" onClick={() => (p.onToggle(), pop.close())}>
            <span className="grow">{p.live ? "Pause Live Refresh" : "Start Live Refresh"}</span>
          </button>
          <hr />
          <div className="pop-sub label">Refresh every</div>
          {INTERVALS.map((s) => (
            <button key={s} className={`item${s === p.seconds ? " hot" : ""}`} disabled={s < p.min} onClick={() => (p.onInterval(s), pop.close())}>
              <span className="grow">{intervalLabel(s)}</span>
            </button>
          ))}
          {p.prod && <div className="pop-note">On Production, live refresh runs at most once a minute and never starts on its own.</div>}
        </Popover>
      )}
    </>
  );
}

function Banner(p: { conn: ConnConfig; d: Dashboard; open: boolean; dbOk: boolean; dbNow: string; status?: string; armed: boolean; onArm: () => void }) {
  const [busy, setBusy] = useState(false);
  const act = (f: () => Promise<unknown>) => async () => {
    setBusy(true);
    await f().catch(() => undefined);
    setBusy(false);
  };
  if (!p.open)
    return (
      <div className={`dh-banner${p.status === "lost" ? " bad" : ""}`}>
        <WarningCircle size={14} weight="fill" />
        <span className="grow">{p.status === "connecting" ? "Connecting…" : p.status === "lost" ? "The connection was lost. What is on screen is from before it dropped; nothing here is live." : "Not connected. The saved layout is shown; no widget has current data."}</span>
        {p.status !== "connecting" && (
          <button className="btn outline" disabled={busy} onClick={act(() => connectTab(p.conn.id))}>
            {p.status === "lost" ? "Reconnect" : "Connect"}
          </button>
        )}
      </div>
    );
  if (!p.dbOk)
    return (
      <div className="dh-banner">
        <WarningCircle size={14} weight="fill" />
        <span className="grow">
          This dashboard reads <b className="mono">{p.d.database}</b>; the connection is on <b className="mono">{p.dbNow}</b>. Nothing runs until they match.
        </span>
        <button className="btn outline" disabled={busy} onClick={act(() => connectTab(p.conn.id, { database: p.d.database }))}>
          Switch to {p.d.database}
        </button>
      </div>
    );
  if (!p.armed)
    return (
      <div className="dh-banner prod">
        <WarningCircle size={14} weight="fill" />
        <span className="grow">Production: nothing runs until you ask. Each widget runs once, read-only, with a 15-second limit.</span>
        <button className="btn primary" onClick={p.onArm}>
          Run queries
        </button>
      </div>
    );
  return null;
}

function Empty({ onAdd, onText }: { onAdd: () => void; onText: () => void }) {
  return (
    <div className="dh-empty">
      <div className="dh-empty-art" aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </div>
      <h2>No widgets yet</h2>
      <p>Each widget is one read-only query. Write it and run it: Loupe reads the result and suggests the chart, which you can change.</p>
      <div className="dh-empty-acts">
        <button className="btn primary" onClick={onAdd}>
          <Plus size={12} weight="bold" /> Add a widget
        </button>
        <button className="btn outline" onClick={onText}>
          <TextAlignLeft size={13} /> Add text
        </button>
      </div>
    </div>
  );
}

/* Grid --------------------------------------------------------------------------------------------------------- */

function Grid(p: { d: Dashboard; engine: Engine; edit: boolean; onWidth: (w: number) => void; onLayout: (l: Layout) => void; onEdit: (id: string) => void; onRemove: (id: string) => void; onDuplicate: (id: string) => void; onRefresh: (w: Widget) => void; canRun: boolean }) {
  const { width, containerRef, mounted } = useContainerWidth();
  useEffect(() => p.onWidth(width), [width]);
  // The saved cells as the grid can draw them: the viewer and the editor show the same repaired layout.
  const layout = useMemo<Layout>(() => fit(p.d.widgets).map((w) => ({ i: w.id, ...w.at, minW: minSize(w.viz).w, minH: minSize(w.viz).h })), [p.d.widgets]);
  return (
    <div className="dh-grid" ref={containerRef}>
      {mounted && (
        <ReactGridLayout
          width={width}
          layout={layout}
          gridConfig={{ cols: COLS, rowHeight: ROW_H, margin: [MARGIN, MARGIN], containerPadding: [0, 0] }}
          dragConfig={{ enabled: p.edit, handle: ".dw-head", cancel: ".dw-tools, button, input", threshold: 4 }}
          resizeConfig={{ enabled: p.edit, handles: ["se"] }}
          compactor={verticalCompactor}
          // One gesture, one undo step: the layout is taken when a drag or resize ends, not at each step of it.
          onDragStop={(l) => p.onLayout(l)}
          onResizeStop={(l) => p.onLayout(l)}
        >
          {p.d.widgets.map((w) => (
            <div key={w.id} className="dh-cell">
              <Tile w={w} d={p.d} engine={p.engine} edit={p.edit} onEdit={() => p.onEdit(w.id)} onRemove={() => p.onRemove(w.id)} onDuplicate={() => p.onDuplicate(w.id)} onRefresh={() => p.onRefresh(w)} canRun={p.canRun} />
            </div>
          ))}
        </ReactGridLayout>
      )}
    </div>
  );
}

const vizLabel = (v: Viz) => VIZ.find((x) => x.id === v)?.label ?? v;

/** The accessible name of a repeated tile control: it carries the widget it acts on. */
const named = (verb: string, w: Widget) => (w.title ? `${verb} “${w.title}”` : `${verb} widget`);

function Tile({ w, d, engine, edit, onEdit, onRemove, onDuplicate, onRefresh, canRun }: { w: Widget; d: Dashboard; engine: Engine; edit: boolean; onEdit: () => void; onRemove: () => void; onDuplicate: () => void; onRefresh: () => void; canRun: boolean }) {
  const s = useResults((x) => x.w[w.id]);
  const title = w.title || (w.viz === "text" ? "" : "Untitled widget");
  const meta = s?.result ? `${plural(s.result.rows.length, "row")} · ${took(s.result.ms)}${s.at ? ` · ${clock(s.at)}` : ""}` : "";
  return (
    <section className={`dw v-${w.viz}${s?.stale ? " stale" : ""}${s?.status === "loading" ? " busy" : ""}`} aria-label={title || vizLabel(w.viz)} onDoubleClick={edit ? onEdit : undefined}>
      {(title || edit) && (
        <header className="dw-head">
          <span className="dw-title" data-tip={w.description || undefined}>
            {title || <span className="dim">Text</span>}
          </span>
          {s?.status === "loading" && <CircleNotch size={11} className="spin dw-spin" />}
          {s?.stale && (
            <span className="dw-badge stale" data-tip={s.error ? `Last refresh failed: ${s.error.message}` : "From earlier variable values, or from before the connection dropped."}>
              Stale
            </span>
          )}
          {s?.result?.truncated && (
            <span className="dw-badge" data-tip={`The result has more rows than the ${grouped(s.result.cap)} shown.`}>
              First {plural(s.result.cap, "row")}
            </span>
          )}
          <span className="dw-tools">
            {edit ? (
              <>
                <button className="btn icon" onClick={onEdit} data-tip={w.viz === "text" ? "Edit text" : "Edit query and chart"} aria-label={named("Edit", w)}>
                  <PencilSimple size={12} />
                </button>
                <button className="btn icon" onClick={onDuplicate} data-tip="Duplicate" aria-label={named("Duplicate", w)}>
                  <Copy size={12} />
                </button>
                <button className="btn icon" onClick={onRemove} data-tip="Remove" aria-label={named("Remove", w)}>
                  <Trash size={12} />
                </button>
              </>
            ) : (
              <TileMenu w={w} meta={meta} canRun={canRun} onRefresh={onRefresh} onEdit={onEdit} onDuplicate={onDuplicate} />
            )}
          </span>
        </header>
      )}
      <div className="dw-body">
        <TileBody w={w} d={d} engine={engine} s={s} edit={edit} onEdit={onEdit} />
      </div>
    </section>
  );
}

function TileBody({ w, d, engine, s, edit, onEdit }: { w: Widget; d: Dashboard; engine: Engine; s: RunState | undefined; edit: boolean; onEdit: () => void }) {
  if (w.viz === "text") return <Markdown text={w.markdown} />;
  if (!w.sql.trim()) return <Calm>{edit ? <button className="cs-act" onClick={onEdit}>Write its query</button> : "No query yet."}</Calm>;
  if (s?.status === "blocked") return <Calm>Set {andList(s.blocked!)} to see this.</Calm>;
  const r = s?.result;
  if (!r) {
    if (s?.status === "error") return <ErrorCalm e={s.error!} />;
    if (s?.status === "loading") return <div className="dw-skel" aria-label="Loading" />;
    return <Calm>{d ? "Not run yet." : ""}</Calm>;
  }
  const bad = misfit(w, r);
  if (bad) return <Calm>{bad}</Calm>;
  // A comparison is shown only for the values on screen: not while new values load (the old one would be stale), and
  // not when the comparison variable is left at Any (the query then compares with nothing).
  const current = !s?.want || s.want === s.key;
  const compare = w.viz !== "kpi" || (current && !(w.compare && comparisonUnset(w.sql, engine, w.y[0] ?? "", w.compare, s?.params ?? [])));
  return (
    <div className="dw-viz">
      <Visual w={w} r={r} compare={compare} />
      {s?.status === "error" && !s.stale && <ErrorCalm e={s.error!} />}
    </div>
  );
}

/** View mode keeps a tile quiet: one refresh button and a menu that leads into editing, both shown on hover or focus. */
function TileMenu({ w, meta, canRun, onRefresh, onEdit, onDuplicate }: { w: Widget; meta: string; canRun: boolean; onRefresh: () => void; onEdit: () => void; onDuplicate: () => void }) {
  const pop = usePop();
  return (
    <>
      {w.viz !== "text" && canRun && (
        <button className="btn icon" onClick={onRefresh} data-tip={meta ? `Refresh · ${meta}` : "Refresh"} aria-label={named("Refresh", w)}>
          <ArrowClockwise size={12} />
        </button>
      )}
      <button className="btn icon" onClick={pop.open} aria-haspopup="menu" aria-label={w.title ? `Actions for “${w.title}”` : "Widget actions"}>
        <DotsThree size={14} weight="bold" />
      </button>
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} width={190} align="end">
          <button className="item" onClick={() => (pop.close(), onEdit())}>
            <PencilSimple size={13} /> <span className="grow">{w.viz === "text" ? "Edit Text" : "Edit Widget"}</span>
          </button>
          <button className="item" onClick={() => (pop.close(), onDuplicate())}>
            <Copy size={13} /> <span className="grow">Duplicate</span>
          </button>
        </Popover>
      )}
    </>
  );
}

function ErrorCalm({ e }: { e: DbError }) {
  const msg = e.message || (e.kind === "timeout" ? "The database did not answer in time." : e.kind === "connection" ? "The connection failed." : "The query failed.");
  return (
    <Calm tone="bad">
      <div>
        <span className="dw-err" data-tip={[e.message, e.detail, e.hint].filter(Boolean).join("\n")}>
          {msg}
        </span>
        {e.hint && <span className="dw-err dim">{e.hint}</span>}
      </div>
    </Calm>
  );
}
