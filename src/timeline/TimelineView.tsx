// Entity Timeline: one record's journey through the rows that point at it, reconstructed from what exists now.
// The view never writes and never runs anything by itself: the first read happens when the page is opened from a
// record (or when Reconstruct is pressed on a restored page), and every later read is a button.
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { create } from "zustand";
import {
  ArrowClockwise,
  ArrowRight,
  ArrowUpRight,
  CalendarBlank,
  CaretDown,
  CaretRight,
  CheckCircle,
  Clock,
  Copy,
  CreditCard,
  FlagCheckered,
  Info,
  MagnifyingGlass,
  MinusCircle,
  PaperPlaneTilt,
  Path as PathIcon,
  PencilSimpleLine,
  PlusCircle,
  Pulse,
  SealCheck,
  Stop,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { api } from "../data/api";
import { tableById, keyValues, shortId, type Database, type Table } from "../data/model";
import { useSettings, type Settings } from "../data/settings";
import { copy, useDb, useLoc, useStore, type Filter } from "../store";
import { duration, grouped, plural, timeParts } from "../lib/format";
import { EngineMark } from "../shell/Titlebar";
import { CatalogState } from "../shell/Sidebar";
import { Popover, usePop } from "../ui/Popover";
import { Tag, tone } from "../ui/Value";
import {
  CATEGORY_LABEL,
  contextColumns,
  coverage,
  entityName,
  eventsOf,
  isJunction,
  longDay,
  meaning,
  pathText,
  pathTo,
  shared,
  STEP_ROWS,
  KEYS_PER_QUERY,
  MORE_ROWS,
  summarize,
  unlinked,
  cap,
  type Category,
  type CoverageReport,
  type Step,
  type TEvent,
  type TNode,
  placer,
  wallIn,
  SORT_CAP,
  matchedOf,
} from "./discover";
import { cancel, ensure, explore, more, resume, retry, RETRY_MS, start, timelineKey, totals, useTimelines, type Fetcher, type Timeline } from "./run";
import { requested } from "./open";
import "../styles/timeline.css";

/* View state per timeline (kept while switching pages) --------------------------------------------- */
interface Ui {
  q: string;
  hiddenCats: Category[];
  hiddenTables: string[];
  from: string;
  to: string;
  depth: number; // 9: all
  shared: boolean;
  sel: string | null;
  side: "event" | "coverage";
  open: string[]; // expanded groups
  summary: boolean;
  summaryFull: boolean;
  panel: boolean; // compact width: the side panel is showing
  /** The zone the user says times without one were written in; null: unspecified (the default). */
  noZone: string | null;
}
const FRESH: Ui = { q: "", hiddenCats: [], hiddenTables: [], from: "", to: "", depth: 9, shared: false, sel: null, side: "coverage", open: [], summary: true, summaryFull: false, panel: false, noZone: null };
const useUi = create<{ all: Record<string, Ui> }>(() => ({ all: {} }));
const scrolls = new Map<string, number>();
function useTimelineUi(key: string): [Ui, (p: Partial<Ui>) => void] {
  const ui = useUi((s) => s.all[key]) ?? FRESH;
  const set = (p: Partial<Ui>) => useUi.setState((s) => ({ all: { ...s.all, [key]: { ...(s.all[key] ?? FRESH), ...p } } }));
  return [ui, set];
}

/* Time ---------------------------------------------------------------------------------------- */
const MAC = Intl.DateTimeFormat().resolvedOptions().timeZone;
const pad = (n: number) => String(n).padStart(2, "0");
/** The zone chosen for times without one, for the rows that show them. */
const NoZone = createContext<string | null>(null);
const zoneName = (z: string) => (z === "UTC" ? "UTC" : z.split("/").pop()!.replace(/_/g, " "));

/** The clock reading an event shows: an instant in the zone times are shown in; a time without a zone exactly as
 * stored (or, once the user named its zone, as the instant that makes it, in the zone times are shown in). */
function clockOf(e: TEvent, tz: Settings["timeZone"], noZone: string | null): { date: string; time: string; frac: string; label: string } {
  const frac = /\.\d+/.exec(e.raw)?.[0] ?? "";
  if (e.form === "date") return { date: longDay(e.day), time: "", frac: "", label: "date" };
  if (e.form === "zoned") {
    const p = timeParts(e.raw, tz);
    return { date: p ? `${p.date}, ${p.year}` : e.raw, time: p?.time ?? "", frac, label: p?.zone ?? "" };
  }
  if (!e.exact || !noZone) {
    const m = /(\d{2}:\d{2}:\d{2})/.exec(e.raw);
    return { date: longDay(e.raw.slice(0, 10)), time: m?.[1] ?? "", frac, label: "no zone" };
  }
  const zone = tz === "utc" ? "UTC" : tz === "server" ? noZone : MAC;
  const w = wallIn(e.ms, zone);
  return { date: longDay(`${w.y}-${pad(w.mo)}-${pad(w.d)}`), time: `${pad(w.h)}:${pad(w.mi)}:${pad(w.s)}`, frac, label: `as ${zoneName(noZone)}` };
}

const dayNum = (day: string) => Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)) / 86_400_000;
function span(days: number) {
  if (days < 1) return "one day";
  if (days < 60) return `${days + 1} days`;
  if (days < 730) return `${Math.round(days / 30.4)} months`;
  return `${(days / 365.25).toFixed(1)} years`;
}
const zoneOf = (tz: Settings["timeZone"]) => (tz === "utc" ? "UTC" : tz === "server" ? "as the server printed it" : `this Mac's zone (${Intl.DateTimeFormat().resolvedOptions().timeZone})`);

/* Labels -------------------------------------------------------------------------------------- */
const ICON: Record<Category, typeof Clock> = {
  created: PlusCircle,
  modified: PencilSimpleLine,
  submitted: PaperPlaneTilt,
  decision: SealCheck,
  payment: CreditCard,
  progress: FlagCheckered,
  removed: MinusCircle,
  activity: Pulse,
  scheduled: CalendarBlank,
  other: Clock,
};
const CATS = Object.keys(CATEGORY_LABEL) as Category[];

/** "applications #55", "cohort_members (1, 10482)" for a composite key. */
const recordLabel = (n: TNode) => `${n.table.name} ${n.key == null ? "(no key)" : n.key.startsWith("[") ? `(${(JSON.parse(n.key) as string[]).join(", ")})` : shortId(n.key)}`;

/** How a record relates to the selected one, in a few words. */
function relation(n: TNode, nodes: Map<string, TNode>, rootName: string): string {
  const v = n.via[0];
  if (n.role === "root") return `this ${rootName}`;
  if (!v) return "";
  const from = nodes.get(v.from);
  const cols = v.edge.fk.columns.join(", ");
  if (n.role === "parent") return from?.role === "root" ? `referenced by its ${cols}` : `referenced by ${from ? recordLabel(from) : v.edge.child.name}`;
  if (n.role === "linked") return `through ${v.edge.child.name}`;
  if (n.role === "related") return `references ${from?.role === "root" ? `this ${rootName}` : from ? recordLabel(from) : rootName} by ${cols}`;
  if (from?.role === "root") return `by ${cols}`;
  return `via ${from ? recordLabel(from) : v.edge.parent.name}`;
}

/** Up to two current values worth seeing on the row. */
function previews(n: TNode): { col: string; v: string; status: boolean }[] {
  return contextColumns(n.table)
    .filter((c) => n.values[c] != null && c !== n.table.title)
    .slice(0, 2)
    .map((c) => ({ col: c, v: n.values[c]!, status: n.table.columns.find((x) => x.name === c)?.kind === "enum" || /status|state|stage|result|outcome/i.test(c) }));
}

/* Navigation ---------------------------------------------------------------------------------- */
/** The record in a new Browse page, filtered to exactly it. The page the timeline came from is left as it was. */
function openRecord(n: TNode) {
  const { openPage } = useStore.getState();
  const eq = (col: string, value: string): Filter => ({ col, op: "=", value });
  if (n.key != null) return openPage({ ws: "browse", table: n.table.id, pk: n.key }, { filters: n.table.pk.map((c) => eq(c, n.values[c] ?? "")) });
  // No primary key: the rows holding every link and time this one holds.
  const cols = n.table.columns.filter((c) => n.values[c.name] != null && c.kind !== "json" && c.kind !== "array" && (n.table.foreignKeys.some((f) => f.columns.includes(c.name)) || c.kind === "time" || c.kind === "date"));
  openPage({ ws: "browse", table: n.table.id, pk: null }, { filters: cols.slice(0, 6).map((c) => eq(c.name, n.values[c.name]!)) });
}

/* List items ---------------------------------------------------------------------------------- */
type Item = { k: "day"; day: string; n: number; gap: number | null; unsure: number } | { k: "ev"; e: TEvent; inGroup: boolean } | { k: "grp"; id: string; evs: TEvent[]; open: boolean };
const H = { day: 38, ev: 48, grp: 42 };
const GROUP_MIN = 4;

function itemsOf(events: TEvent[], open: string[]): Item[] {
  const out: Item[] = [];
  let prev: string | null = null;
  for (let i = 0; i < events.length; ) {
    const day = events[i].day;
    let j = i;
    while (j < events.length && events[j].day === day) j++;
    out.push({ k: "day", day, n: j - i, gap: prev ? dayNum(day) - dayNum(prev) : null, unsure: events.slice(i, j).filter((e) => e.uncertain).length });
    prev = day;
    // Runs of the same kind of row in one day fold into one line.
    for (let a = i; a < j; ) {
      const e = events[a];
      let b = a;
      while (b < j && events[b].node.table.id === e.node.table.id && events[b].column === e.column && events[b].node.role === e.node.role) b++;
      if (b - a >= GROUP_MIN) {
        const id = `g\u0000${e.id}`;
        const isOpen = open.includes(id);
        out.push({ k: "grp", id, evs: events.slice(a, b), open: isOpen });
        if (isOpen) for (let x = a; x < b; x++) out.push({ k: "ev", e: events[x], inGroup: true });
      } else for (let x = a; x < b; x++) out.push({ k: "ev", e: events[x], inGroup: false });
      a = b;
    }
    i = j;
  }
  return out;
}

/* The view ------------------------------------------------------------------------------------ */
export function TimelineView() {
  const loc = useLoc();
  const { db, conn } = useDb();
  const t = tableById(db, loc.table);
  if (!t && (db.loading || db.failed))
    return (
      <Empty title={`Timeline of ${loc.table}`} text="">
        <CatalogState db={db} conn={conn.id} />
      </Empty>
    );
  if (!t || loc.pk == null)
    return <Empty title="No record" text="A timeline starts from one record. Select a row in Browse, open its inspector and choose Timeline." />;
  if (!t.pk.length) return <Empty title="This table has no primary key" text={`${t.id} rows cannot be identified one by one, so a timeline cannot start from them.`} />;
  return <Loaded key={`${conn.id}|${db.name}|${t.id}|${loc.pk}`} db={db} t={t} pk={loc.pk} />;
}

function Empty({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return (
    <div className="et-empty">
      <div className="et-empty-in">
        <PathIcon size={22} className="et-empty-ico" />
        <h2>{title}</h2>
        <p>{text}</p>
        {children}
      </div>
    </div>
  );
}

function Loaded({ db, t, pk }: { db: Database; t: Table; pk: string }) {
  const { conn } = useDb();
  const key = timelineKey(conn.id, db.name, t.id, pk);
  const tz = useSettings((s) => s.timeZone);
  const fetcher: Fetcher = (f, rid, ms) => api.timelineFetch(conn.id, f, rid, ms);
  const canceller = (rid: string) => api.cancel(rid);

  useEffect(() => {
    let values: string[];
    try {
      values = keyValues(t, pk);
    } catch {
      values = [pk];
    }
    ensure(key, conn.id, db.name, t, pk, values);
    if (requested.delete(key)) void start(key, db, t, fetcher);
  }, [key]);

  const tl = useTimelines((s) => s.all[key]);
  const [ui, setUi] = useTimelineUi(key);
  if (!tl) return null;
  if (tl.status === "idle")
    return (
      <Empty title={`Timeline of ${t.name} ${shortId(pk)}`} text="Reconstructs this record's timeline from the rows that point at it, using foreign keys and timestamp columns. Read-only, bounded and cancellable.">
        <button className="btn primary" onClick={() => void start(key, db, t, fetcher)}>
          <PathIcon size={13} /> Reconstruct timeline
        </button>
      </Empty>
    );
  return <Board key={key} tl={tl} db={db} t={t} ui={ui} setUi={setUi} tz={tz} fetcher={fetcher} canceller={canceller} />;
}

interface BoardProps {
  tl: Timeline;
  db: Database;
  t: Table;
  ui: Ui;
  setUi: (p: Partial<Ui>) => void;
  tz: Settings["timeZone"];
  fetcher: Fetcher;
  canceller: (rid: string) => Promise<unknown>;
}

function Board({ tl, db, t, ui, setUi, tz, fetcher, canceller }: BoardProps) {
  const running = tl.status === "running";
  const place = useMemo(() => placer(tz, ui.noZone, MAC), [tz, ui.noZone]);
  const all = useMemo(() => eventsOf(db.engine, tl.nodes.values(), place), [tl.version, tl.nodes, place, db.engine]);
  const report = coverage(tl.steps, running, all.unplaced.length);
  const root = [...tl.nodes.values()].find((n) => n.role === "root");
  const rootName = entityName(t);
  const own = useMemo(() => all.events.filter((e) => !shared(e.node)), [all]);
  const summary = useMemo(() => (root ? summarize(root, own, report) : []), [own, root, report.state, report.capped.join()]);

  // Filters, each hidden event counted under the first filter that hides it.
  const q = ui.q.trim().toLowerCase();
  const { shown, hidden } = useMemo(() => {
    const hidden = { shared: 0, search: 0, category: 0, table: 0, date: 0, depth: 0 };
    const shown: TEvent[] = [];
    for (const e of all.events) {
      const n = e.node;
      if (!ui.shared && shared(n)) hidden.shared++;
      else if (q && !`${e.title} ${recordLabel(n)} ${e.column} ${Object.values(n.values).join(" ")}`.toLowerCase().includes(q)) hidden.search++;
      else if (ui.hiddenCats.includes(e.category)) hidden.category++;
      else if (ui.hiddenTables.includes(n.table.id)) hidden.table++;
      else if ((ui.from && e.day < ui.from) || (ui.to && e.day > ui.to)) hidden.date++;
      else if (n.depth > ui.depth) hidden.depth++;
      else shown.push(e);
    }
    return { shown, hidden };
  }, [all, q, ui.hiddenCats, ui.hiddenTables, ui.from, ui.to, ui.depth, ui.shared]);

  const items = useMemo(() => itemsOf(shown, ui.open), [shown, ui.open]);
  const sel = ui.sel ? all.events.find((e) => e.id === ui.sel) ?? null : null;
  const pick = (id: string | null) => setUi({ sel: id, side: id ? "event" : ui.side, panel: !!id || ui.panel });

  const tables = useMemo(() => [...new Set(own.map((e) => e.node.table.id))], [own]);
  const days = own.length ? [own[0].day, own[own.length - 1].day] : null;

  return (
    <NoZone.Provider value={ui.noZone}>
    <div className="et">
      <Header tl={tl} t={t} db={db} root={root} count={own.length} tables={tables.length} days={days} running={running} onCancel={() => void cancel(tl.key, canceller)} onRefresh={() => void start(tl.key, db, t, fetcher)} />
      <CoverageBar tl={tl} report={report} onDetails={() => setUi({ side: "coverage", panel: true })} onResume={() => void resume(tl.key, db, fetcher)} />
      {tl.error && (
        <div className="banner bad" role="alert">
          <WarningCircle size={14} weight="fill" />
          <span className="banner-text">
            <b>Could not read the record.</b> {tl.error.message}
          </span>
        </div>
      )}
      <div className={`et-body${ui.panel ? " panel" : ""}`}>
        <section className="et-main" aria-label="Timeline">
          {summary.length > 0 && (
            <div className={`et-sum${ui.summary ? "" : " closed"}`}>
              <button className="et-sum-h" onClick={() => setUi({ summary: !ui.summary })} aria-expanded={ui.summary}>
                {ui.summary ? <CaretDown size={10} weight="bold" /> : <CaretRight size={10} weight="bold" />}
                <span className="label">Timeline summary</span>
                {running && <span className="dim">· still reading</span>}
              </button>
              {ui.summary && (
                <p className={`et-sum-p selectable${ui.summaryFull ? " full" : ""}`}>
                  {summary.join(" ")}
                </p>
              )}
              {ui.summary && summary.length > 1 && (
                <button className="et-sum-more" onClick={() => setUi({ summaryFull: !ui.summaryFull })}>
                  {ui.summaryFull ? "Show less" : "Show all"}
                </button>
              )}
            </div>
          )}
          <Filters ui={ui} setUi={setUi} all={all.events} db={db} />
          <FilterNote total={all.events.length} shown={shown.length} hidden={hidden} ui={ui} setUi={setUi} />
          <List items={items} tl={tl} rootName={rootName} sel={ui.sel} pick={pick} setUi={setUi} ui={ui} running={running} empty={!all.events.length} filterSig={JSON.stringify([ui.q, ui.hiddenCats, ui.hiddenTables, ui.from, ui.to, ui.depth, ui.shared])} />
        </section>
        <aside className="et-side" aria-label={ui.side === "event" && sel ? "Event" : "Coverage"}>
          <div className="et-side-tabs">
            <div className="seg" role="tablist">
              <button role="tab" aria-selected={ui.side === "event"} className={ui.side === "event" ? "on" : ""} disabled={!sel} onClick={() => setUi({ side: "event" })}>
                Event
              </button>
              <button role="tab" aria-selected={ui.side === "coverage"} className={ui.side === "coverage" ? "on" : ""} onClick={() => setUi({ side: "coverage" })}>
                Coverage
                {report.state === "partial" && <WarningCircle size={11} weight="fill" className="et-warn-ico" />}
              </button>
            </div>
            <span style={{ flex: 1 }} />
            <button className="btn icon et-side-close" aria-label="Close panel" onClick={() => setUi({ panel: false })}>
              <X size={13} />
            </button>
          </div>
          {ui.side === "event" && sel ? (
            <EventPanel e={sel} tl={tl} all={all.events} rootName={rootName} tz={tz} pick={pick} setUi={setUi} />
          ) : (
            <CoveragePanel tl={tl} db={db} t={t} report={report} attributes={all.attributes} unplaced={all.unplaced.map((u) => `${u.node.table.name}.${u.column} = ${u.raw}`)} fetcher={fetcher} />
          )}
        </aside>
      </div>
    </div>
    </NoZone.Provider>
  );
}

/* Header -------------------------------------------------------------------------------------- */
function Header({ tl, t, db, root, count, tables, days, running, onCancel, onRefresh }: { tl: Timeline; t: Table; db: Database; root?: TNode; count: number; tables: number; days: string[] | null; running: boolean; onCancel: () => void; onRefresh: () => void }) {
  const { conn } = useDb();
  const title = root && t.title && root.values[t.title] ? root.values[t.title]! : `${cap(entityName(t))} ${shortId(tl.pk)}`;
  const label = db.engine === "postgres" && t.schema !== "public" ? t.id : t.name;
  return (
    <header className="et-head">
      <div className="et-id">
        <span className="et-kicker">
          <PathIcon size={12} /> Entity timeline
        </span>
        <h1 className="et-title">{title}</h1>
        <div className="et-sub">
          <span className="mono">
            {label} / {tl.pk}
          </span>
          <span className="dim">·</span>
          <EngineMark engine={conn.engine} />
          <span className="dim">{db.name}</span>
        </div>
      </div>
      <dl className="et-stats">
        <div>
          <dt>Events</dt>
          <dd>{grouped(count)}</dd>
        </div>
        <div>
          <dt>Tables</dt>
          <dd>{tables}</dd>
        </div>
        <div className="et-range">
          <dt>Time range</dt>
          <dd>{days ? (days[0] === days[1] ? longDay(days[0]) : `${longDay(days[0], days[0].slice(0, 4) !== days[1].slice(0, 4))} – ${longDay(days[1])}`) : "—"}</dd>
          {days && <span className="dim">{span(dayNum(days[1]) - dayNum(days[0]))}</span>}
        </div>
      </dl>
      <div className="et-acts">
        {running ? (
          <button className="btn outline" onClick={onCancel}>
            <Stop size={12} weight="fill" /> Cancel
          </button>
        ) : (
          <button className="btn outline" onClick={onRefresh} data-tip="Read everything again from the database">
            <ArrowClockwise size={13} /> Refresh
          </button>
        )}
      </div>
    </header>
  );
}

const stepLabel = (s: Step) =>
  !s.edge ? `${s.table.name} (the record)` : s.edge.dir === "down" ? `${s.edge.parent.name} → ${s.table.name}.${s.edge.fk.columns.join(", ")}` : `${s.edge.child.name}.${s.edge.fk.columns.join(", ")} → ${s.table.name}`;

function CoverageBar({ tl, report, onDetails, onResume }: { tl: Timeline; report: CoverageReport; onDetails: () => void; onResume: () => void }) {
  const planned = tl.steps.filter((s) => s.status !== "available" && s.status !== "unavailable");
  const done = planned.filter((s) => s.status !== "queued" && s.status !== "running").length;
  const cur = tl.steps.find((s) => s.id === tl.current);
  const audit = (
    <button className="et-honest" onClick={onDetails} data-tip="What a timeline can and cannot show">
      <Info size={12} /> Rebuilt from rows that exist now · not an audit log
    </button>
  );
  if (report.state === "running")
    return (
      <div className="et-cov running" role="status" aria-live="polite">
        <span className="et-spin" aria-hidden />
        <span className="et-cov-t">
          Reading <span className="mono">{cur ? stepLabel(cur) : "…"}</span>
        </span>
        <span className="dim">
          {done} of {plural(planned.length, "path")} · {plural(totals(tl).rows, "row")}
        </span>
        <span className="et-bar" aria-hidden>
          <i style={{ width: `${planned.length ? (done / planned.length) * 100 : 0}%` }} />
        </span>
        {audit}
      </div>
    );
  const partial = report.state === "partial";
  return (
    <div className={`et-cov ${partial ? "partial" : "complete"}`} role="status">
      {partial ? <WarningCircle size={14} weight="fill" /> : <CheckCircle size={14} weight="fill" />}
      <span className="et-cov-t">
        {partial ? (
          <>
            <b>{tl.status === "cancelled" ? "Canceled. Partial coverage." : "Partial coverage."}</b> {report.gaps[0]}
            {report.gaps.length > 1 && <span className="dim"> · {report.gaps.length - 1} more</span>}
          </>
        ) : (
          <>
            <b>Complete</b> for {plural(planned.length, "relationship path")} explored
            {report.optional > 0 && <span className="dim"> · {plural(report.optional, "optional path")} not explored</span>}
          </>
        )}
      </span>
      {tl.steps.some((s) => s.status === "cancelled" || s.status === "budget") && (
        <button className="btn outline" onClick={onResume}>
          Continue
        </button>
      )}
      <button className="btn" onClick={onDetails}>
        Details
      </button>
      {audit}
    </div>
  );
}

/* Filters ------------------------------------------------------------------------------------- */
function Filters({ ui, setUi, all, db }: { ui: Ui; setUi: (p: Partial<Ui>) => void; all: TEvent[]; db: Database }) {
  const pop = usePop();
  const search = useRef<HTMLInputElement>(null);
  const cats = CATS.filter((c) => all.some((e) => e.category === c && (ui.shared || !shared(e.node))));
  const tables = [...new Map(all.filter((e) => ui.shared || !shared(e.node)).map((e) => [e.node.table.id, e.node.table])).values()].sort((a, b) => a.name.localeCompare(b.name));
  const count = (f: (e: TEvent) => boolean) => all.filter((e) => (ui.shared || !shared(e.node)) && f(e)).length;
  const sharedN = all.filter((e) => shared(e.node)).length;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && e.key.toLowerCase() === "f" && !document.querySelector(".scrim")) {
        e.preventDefault();
        search.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const tableLabel = (t: Table) => (db.engine === "postgres" && t.schema !== "public" && !tables.every((x) => x.schema === t.schema) ? t.id : t.name);
  return (
    <div className="et-filters">
      <label className="field et-search">
        <MagnifyingGlass size={12} weight="bold" />
        <input ref={search} placeholder="Search events" value={ui.q} onChange={(e) => setUi({ q: e.target.value })} onKeyDown={(e) => e.key === "Escape" && (setUi({ q: "" }), search.current?.blur())} aria-label="Search events" />
      </label>
      <div className="et-cats" role="group" aria-label="Event categories">
        {cats.map((c) => {
          const Icon = ICON[c];
          const off = ui.hiddenCats.includes(c);
          return (
            <button key={c} className={`et-chip${off ? "" : " on"}`} aria-pressed={!off} onClick={() => setUi({ hiddenCats: off ? ui.hiddenCats.filter((x) => x !== c) : [...ui.hiddenCats, c] })} data-tip={off ? `Show ${CATEGORY_LABEL[c].toLowerCase()}` : `Hide ${CATEGORY_LABEL[c].toLowerCase()}`}>
              <Icon size={11} className={`cat-${c}`} />
              {CATEGORY_LABEL[c]} <span className="et-chip-n">{count((e) => e.category === c)}</span>
            </button>
          );
        })}
      </div>
      <div className="et-fl-row">
        <button className={`btn outline${ui.hiddenTables.length ? " on" : ""}`} onClick={pop.open} aria-haspopup="true">
          {ui.hiddenTables.length ? `${tables.length - ui.hiddenTables.filter((id) => tables.some((t) => t.id === id)).length} of ${tables.length} tables` : "All tables"}
          <CaretDown size={10} />
        </button>
        {pop.at && (
          <Popover at={pop.at} onClose={pop.close} width={260}>
            <div className="head label">Source tables</div>
            {tables.map((t) => {
              const off = ui.hiddenTables.includes(t.id);
              return (
                <button key={t.id} className="item" role="menuitemcheckbox" aria-checked={!off} onClick={() => setUi({ hiddenTables: off ? ui.hiddenTables.filter((x) => x !== t.id) : [...ui.hiddenTables, t.id] })}>
                  <span className={`et-check${off ? "" : " on"}`} aria-hidden />
                  <span className="grow mono">{tableLabel(t)}</span>
                  <span className="dim">{count((e) => e.node.table.id === t.id)}</span>
                </button>
              );
            })}
            <hr />
            <button className="item" onClick={() => setUi({ hiddenTables: [] })}>
              Show all
            </button>
          </Popover>
        )}
        <label className={`field et-date${ui.from ? "" : " empty"}`} data-tip="From (inclusive)">
          <input type="date" value={ui.from} onChange={(e) => setUi({ from: e.target.value })} aria-label="From date" />
          <span className="et-date-ph" aria-hidden>
            From
          </span>
        </label>
        <ArrowRight size={11} className="dim" />
        <label className={`field et-date${ui.to ? "" : " empty"}`} data-tip="To (inclusive)">
          <input type="date" value={ui.to} onChange={(e) => setUi({ to: e.target.value })} aria-label="To date" />
          <span className="et-date-ph" aria-hidden>
            To
          </span>
        </label>
        <div className="seg et-depth" role="radiogroup" aria-label="Relationship depth">
          {([[0, "Record"], [1, "Direct"], [2, "2 levels"], [9, "All"]] as const).map(([d, label]) => (
            <button key={d} role="radio" aria-checked={ui.depth === d} className={ui.depth === d ? "on" : ""} onClick={() => setUi({ depth: d })} data-tip={d === 0 ? "Only the selected record's own times" : d === 9 ? "Every depth explored" : `Records at most ${d} relationship${d > 1 ? "s" : ""} away`}>
              {label}
            </button>
          ))}
        </div>
        {sharedN > 0 && (
          <label className="et-toggle" data-tip="Records the selected one references (its organization, an application's program) and the far side of junction rows. Context, not part of its own timeline.">
            <input type="checkbox" checked={ui.shared} onChange={(e) => setUi({ shared: e.target.checked })} />
            Shared records <span className="dim">{sharedN}</span>
          </label>
        )}
        <ZoneChoice ui={ui} setUi={setUi} all={all} />
      </div>
    </div>
  );
}

/** Where times without a zone go. Unspecified by default: they keep their clock reading, and are marked wherever
 * their place against instants is not known. Choosing a zone only moves them on the timeline; nothing is written. */
function ZoneChoice({ ui, setUi, all }: { ui: Ui; setUi: (p: Partial<Ui>) => void; all: TEvent[] }) {
  const pop = usePop();
  const zones = useMemo(() => Intl.supportedValuesOf("timeZone"), []);
  const loose = all.filter((e) => e.form !== "zoned");
  if (!loose.length) return null;
  const cols = [...new Set(loose.map((e) => `${e.node.table.name}.${e.column}`))];
  const unsure = all.filter((e) => e.uncertain).length;
  const pick = (z: string | null) => (setUi({ noZone: z }), pop.close());
  const option = (z: string | null, label: ReactNode, hint?: string) => (
    <button className="item" role="menuitemradio" aria-checked={ui.noZone === z} onClick={() => pick(z)}>
      <span className={`et-radio${ui.noZone === z ? " on" : ""}`} aria-hidden />
      <span className="grow">{label}</span>
      {hint && <span className="dim">{hint}</span>}
    </button>
  );
  return (
    <>
      <button className={`btn outline et-zone-btn${ui.noZone ? " on" : ""}`} onClick={pop.open} aria-haspopup="true" data-tip="Times stored without a time zone: how they are placed">
        {unsure > 0 && !ui.noZone && <span className="et-approx">≈</span>}
        {ui.noZone ? `Zoneless times read as ${zoneName(ui.noZone)}` : "Times without a zone"}
        <CaretDown size={10} />
      </button>
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} width={340} align="end">
          <div className="et-zone-pop">
            <div className="label">Times without a time zone</div>
            <p>
              {loose.length} {loose.length === 1 ? "value" : "values"} in <span className="mono">{cols.slice(0, 3).join(", ")}</span>
              {cols.length > 3 ? ` and ${cols.length - 3} more` : ""} {loose.length === 1 ? "is a" : "are"} clock reading{loose.length === 1 ? "" : "s"} or date{loose.length === 1 ? "" : "s"}, not {loose.length === 1 ? "an instant" : "instants"}: the database did not record which zone {loose.length === 1 ? "it was" : "they were"} written in.
            </p>
            <p className="dim">
              Unspecified, they sit by their clock reading and are marked <b className="et-approx">≈</b> where they could fall either side of a time with a zone. Naming the zone places them exactly. Stored values never change.
            </p>
          </div>
          {option(null, "Unspecified", unsure ? `${unsure} ≈` : undefined)}
          {option("UTC", "UTC")}
          {MAC !== "UTC" && option(MAC, `This Mac (${zoneName(MAC)})`)}
          <hr />
          <label className="et-zone-other">
            <span>Another zone</span>
            <select value={ui.noZone && ui.noZone !== "UTC" && ui.noZone !== MAC ? ui.noZone : ""} onChange={(e) => e.target.value && pick(e.target.value)}>
              <option value="">Choose…</option>
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z.replace(/_/g, " ")}
                </option>
              ))}
            </select>
          </label>
        </Popover>
      )}
    </>
  );
}

function FilterNote({ total, shown, hidden, ui, setUi }: { total: number; shown: number; hidden: Record<string, number>; ui: Ui; setUi: (p: Partial<Ui>) => void }) {
  const why = Object.entries(hidden).filter(([k, n]) => n > 0 && k !== "shared");
  if (!why.length) return null;
  const words: Record<string, string> = { search: "the search", category: "category", table: "table", date: "date range", depth: "depth" };
  return (
    <div className="et-fnote" role="status">
      <span>
        Showing <b>{grouped(shown)}</b> of {grouped(total - hidden.shared)} events · hidden by {why.map(([k, n]) => `${words[k]} (${grouped(n)})`).join(", ")}
      </span>
      <button className="btn" onClick={() => setUi({ q: "", hiddenCats: [], hiddenTables: [], from: "", to: "", depth: 9 })}>
        Clear filters
      </button>
      {ui.q && <span className="dim mono">“{ui.q}”</span>}
    </div>
  );
}

/* The list (windowed: only the rows on screen are in the DOM) -------------------------------------- */
function List({ items, tl, rootName, sel, pick, setUi, ui, running, empty, filterSig }: { items: Item[]; tl: Timeline; rootName: string; sel: string | null; pick: (id: string | null) => void; setUi: (p: Partial<Ui>) => void; ui: Ui; running: boolean; empty: boolean; filterSig: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: scrolls.get(tl.key) ?? 0, h: 600 });
  const tops = useMemo(() => {
    const out = new Array<number>(items.length + 1);
    out[0] = 0;
    for (let i = 0; i < items.length; i++) out[i + 1] = out[i] + H[items[i].k];
    return out;
  }, [items]);
  const total = tops[items.length];

  useLayoutEffect(() => {
    const el = box.current!;
    el.scrollTop = scrolls.get(tl.key) ?? 0;
    const ro = new ResizeObserver(() => setView((v) => ({ ...v, h: el.clientHeight })));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // First item at or after a position.
  const at = (y: number) => {
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tops[mid + 1] <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const first = Math.max(0, at(view.top) - 4);
  const last = Math.min(items.length, at(view.top + view.h) + 6);

  const evIdx = useMemo(() => items.flatMap((it, i) => (it.k === "ev" ? [i] : [])), [items]);
  // When the filters change, the selected event stays in view.
  const first0 = useRef(true);
  useEffect(() => {
    if (first0.current) return void (first0.current = false);
    const i = items.findIndex((it) => it.k === "ev" && it.e.id === sel);
    const el = box.current;
    if (i < 0 || !el) return;
    if (tops[i] < el.scrollTop || tops[i + 1] > el.scrollTop + el.clientHeight) el.scrollTop = Math.max(0, tops[i] - el.clientHeight / 3);
  }, [filterSig]);
  const reveal = (i: number) => {
    const el = box.current!;
    if (tops[i] < el.scrollTop) el.scrollTop = tops[i] - H.day;
    else if (tops[i + 1] > el.scrollTop + el.clientHeight) el.scrollTop = tops[i + 1] - el.clientHeight;
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Enter") return;
    e.preventDefault();
    const cur = items.findIndex((it) => it.k === "ev" && it.e.id === sel);
    const here = items[cur];
    if (e.key === "Enter") {
      if (here?.k === "ev") openRecord(here.e.node);
      return;
    }
    const pos = evIdx.indexOf(cur);
    const next = e.key === "ArrowDown" ? evIdx[pos < 0 ? 0 : Math.min(evIdx.length - 1, pos + 1)] : evIdx[pos < 0 ? 0 : Math.max(0, pos - 1)];
    const to = items[next];
    if (to?.k !== "ev") return;
    pick(to.e.id);
    reveal(next);
  };

  return (
    <div
      className="et-list"
      ref={box}
      tabIndex={0}
      role="listbox"
      aria-label="Events"
      aria-activedescendant={sel ? `tl-${cssId(sel)}` : undefined}
      onKeyDown={onKey}
      onScroll={(e) => {
        const top = e.currentTarget.scrollTop;
        scrolls.set(tl.key, top);
        setView((v) => (Math.abs(v.top - top) > 8 ? { ...v, top } : v));
      }}
    >
      {!items.length && <div className="et-list-empty">{running ? "Reading…" : empty ? `No timestamp in the rows found for this ${rootName}.` : "No event matches the filters."}</div>}
      <div className="et-track" style={{ height: total }}>
        {items.slice(first, last).map((it, k) => {
          const i = first + k;
          const style = { top: tops[i], height: H[it.k] };
          if (it.k === "day") return <DayRow key={`d${it.day}`} it={it} style={style} />;
          if (it.k === "grp")
            return (
              <GroupRow
                key={it.id}
                it={it}
                style={style}
                rootName={rootName}
                nodes={tl.nodes}
                toggle={() => setUi({ open: it.open ? ui.open.filter((x) => x !== it.id) : [...ui.open, it.id] })}
              />
            );
          return <EventRow key={it.e.id} e={it.e} inGroup={it.inGroup} style={style} on={it.e.id === sel} nodes={tl.nodes} rootName={rootName} pick={(id) => (pick(id), box.current?.focus())} />;
        })}
      </div>
    </div>
  );
}

const cssId = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, (c) => `_${c.charCodeAt(0).toString(16)}`);

function DayRow({ it, style }: { it: Extract<Item, { k: "day" }>; style: React.CSSProperties }) {
  const gap = it.gap == null ? null : it.gap === 0 ? null : it.gap === 1 ? "next day" : it.gap < 60 ? `${it.gap} days later` : it.gap < 730 ? `${Math.round(it.gap / 30.4)} months later` : `${(it.gap / 365.25).toFixed(1)} years later`;
  return (
    <div className="et-day" style={style} role="presentation">
      <span className="et-day-d">
        {longDay(it.day, true, true)}
      </span>
      {gap && <span className="et-day-gap">{gap}</span>}
      {it.unsure > 0 && (
        <span className="et-day-unsure" data-tip="Some times this day carry no time zone: where they sit against times with a zone is not known">
          ≈ order partly unknown
        </span>
      )}
      <span className="et-day-n">
        {it.n} {it.n === 1 ? "event" : "events"}
      </span>
    </div>
  );
}

const UNSURE_TIP = "Its place against times with a zone is not known: it could be up to 14 hours earlier or 12 hours later";

/** HH:MM and a word on its zone: the offset it is shown in, "no zone" (as stored), "as <zone>" (the user's reading), or "date". */
function TimeCell({ e }: { e: TEvent }) {
  const tz = useSettings((s) => s.timeZone);
  const noZone = useContext(NoZone);
  const c = clockOf(e, tz, noZone);
  const tip = e.form === "date" ? `A date with no time of day${e.uncertain ? `. ${UNSURE_TIP}` : ""}` : e.form === "zoned" ? `Shown in ${zoneOf(tz)}` : e.exact ? `Stored as ${e.raw} with no zone; read as ${noZone}, shown in ${zoneOf(tz)}` : `Stored without a time zone: shown as written${e.uncertain ? `. ${UNSURE_TIP}` : ""}`;
  return (
    <span className={`et-time${e.uncertain ? " unsure" : ""}`} data-tip={tip}>
      <span className={`et-hm${e.form === "date" ? " dim" : ""}`}>
        {e.uncertain && <span className="et-approx">≈</span>}
        {e.form === "date" ? "—" : c.time.slice(0, 5)}
      </span>
      <small className={e.form === "local" ? (e.exact ? "as" : "nz") : ""}>{c.label}</small>
    </span>
  );
}

function EventRow({ e, inGroup, style, on, nodes, rootName, pick }: { e: TEvent; inGroup: boolean; style: React.CSSProperties; on: boolean; nodes: Map<string, TNode>; rootName: string; pick: (id: string) => void }) {
  const Icon = ICON[e.category];
  const n = e.node;
  return (
    <div
      id={`tl-${cssId(e.id)}`}
      className={`et-ev role-${n.role}${on ? " on" : ""}${inGroup ? " in-grp" : ""}${e.uncertain ? " unsure" : ""}`}
      style={style}
      role="option"
      aria-selected={on}
      onMouseDown={(x) => x.preventDefault()}
      onClick={() => pick(e.id)}
      onDoubleClick={() => openRecord(n)}
    >
      <TimeCell e={e} />
      <span className="et-node">
        <i className={`et-dot cat-${e.category}`}>
          <Icon size={11} weight={n.role === "root" ? "fill" : "regular"} />
        </i>
      </span>
      <span className="et-body-c">
        <span className="et-ttl">
          {e.title}
          {e.same.length > 0 && <span className="et-same" data-tip={`${e.same.join(", ")} holds the same time: no later change is recorded`}>= {e.same.join(", ")}</span>}
        </span>
        <span className="et-meta">
          <span className="et-src mono">{recordLabel(n)}</span>
          <span className="et-rel">
            <PathIcon size={10} /> {relation(n, nodes, rootName)}
          </span>
          {previews(n).map((p) =>
            p.status && tone(p.v) ? (
              <Tag key={p.col} v={p.v} dim />
            ) : (
              <span key={p.col} className="et-pv mono" data-tip={`${p.col} (current value)`}>
                {p.v.length > 28 ? p.v.slice(0, 27) + "…" : p.v}
              </span>
            ),
          )}
        </span>
      </span>
      <span className="et-col mono">{e.column}</span>
    </div>
  );
}

function GroupRow({ it, style, rootName, nodes, toggle }: { it: Extract<Item, { k: "grp" }>; style: React.CSSProperties; rootName: string; nodes: Map<string, TNode>; toggle: () => void }) {
  const e = it.evs[0];
  const Icon = ICON[e.category];
  const last = it.evs[it.evs.length - 1];
  const tz = useSettings((s) => s.timeZone);
  const noZone = useContext(NoZone);
  const hm = (x: TEvent) => (x.form === "date" ? "" : clockOf(x, tz, noZone).time.slice(0, 5));
  const unsure = it.evs.some((x) => x.uncertain);
  return (
    <button className={`et-grp${it.open ? " open" : ""}${unsure ? " unsure" : ""}`} style={style} onClick={toggle} aria-expanded={it.open}>
      <span className={`et-time${unsure ? " unsure" : ""}`} data-tip={unsure ? UNSURE_TIP : undefined}>
        <span className="et-hm">
          {unsure && <span className="et-approx">≈</span>}
          {hm(e) || "—"}
        </span>
        <small>{hm(last) && hm(last) !== hm(e) ? `to ${hm(last)}` : e.form === "zoned" ? "" : e.form === "date" ? "date" : e.exact ? `as ${zoneName(noZone!)}` : "no zone"}</small>
      </span>
      <span className="et-node">
        <i className={`et-dot stack cat-${e.category}`}>
          <Icon size={11} />
        </i>
      </span>
      <span className="et-body-c">
        <span className="et-ttl">
          {it.evs.length} × {e.title}
        </span>
        <span className="et-meta">
          <span className="et-src mono">{e.node.table.name}</span>
          <span className="et-rel">
            <PathIcon size={10} /> {relation(e.node, nodes, rootName)}
          </span>
        </span>
      </span>
      <span className="et-col">{it.open ? <CaretDown size={11} /> : <CaretRight size={11} />}</span>
    </button>
  );
}

/* Event panel --------------------------------------------------------------------------------- */
const STATUSY = /status|state|stage|result|outcome|decision|verdict/i;

function explanation(e: TEvent, n: TNode, rootName: string): string[] {
  const where = `${n.table.name}.${e.column}`;
  const m = meaning(e.column)!;
  const out: string[] = [];
  const say: Record<Category, string> = {
    created: m.phrase === "record created" ? `${where} usually records when this row was inserted. It says the row was created then, nothing more about what happened.` : `${where} holds when this row was ${m.phrase}, as the application wrote it.`,
    modified: `${where} holds the last time this row was changed. It does not say what changed, and earlier changes are not kept anywhere that can be read.`,
    submitted: `${where} holds when this was ${m.phrase}, as the application recorded it.`,
    decision: `${where} holds when this was ${m.phrase}. Only this column supports that time; the row's other values are as they are now.`,
    payment: `${where} holds when this was ${m.phrase}, as recorded on the row.`,
    progress: `${where} holds when this was ${m.phrase}, as recorded on the row.`,
    removed: `${where} holds when this row was ${m.phrase}. The row still exists: it is marked, not removed.`,
    activity: `${where} holds the latest ${m.phrase.replace(/^last /, "")} the application stored. Earlier ones are not kept on this row.`,
    scheduled: `${where} is a planned time (it may be in the future), not something that is known to have happened.`,
    other: `${where} is a time stored on this row. Its name does not say what it marks.`,
  };
  out.push(say[e.category]);
  if (e.same.length) out.push(`${e.same.join(", ")} holds the same value, so no later change is recorded on this row.`);
  const status = n.table.columns.find((c) => STATUSY.test(c.name) && n.values[c.name] != null && c.kind !== "time" && c.kind !== "date");
  if (status) out.push(`${status.name} is “${n.values[status.name]}” now. That is the row's current value: it does not show when it became so.`);
  if (n.role === "parent") out.push(`This is a shared record the ${rootName} references; its times are about it, not about the ${rootName}.`);
  if (n.role === "linked") out.push(`This record is on the far side of a ${n.via[0]?.edge.child.name} row; its times are about it, not about the ${rootName}.`);
  if (n.role === "related") out.push(`This row points back at a record already on its path, so it is shown without exploring further.`);
  return out;
}

/** What the stored value is, and how it was placed, in a few plain sentences. */
function interpretation(e: TEvent, tz: Settings["timeZone"], type: string, noZone: string | null): string[] {
  const frac = /\.(\d+)/.exec(e.raw)?.[1].length ?? 0;
  const precision = frac === 0 ? "the second" : frac <= 3 ? "the millisecond" : "the microsecond";
  const unsure = "A time with a zone falls within that range, so which came first is not known; the timeline marks it ≈.";
  if (e.form === "zoned") return [`${type}: an instant, stored with its zone, shown in ${zoneOf(tz)}. Precise to ${precision}.`];
  if (e.form === "date") {
    const where = noZone ? `In ${noZone} that day starts at ${new Date(e.lo).toISOString().replace("T", " ").slice(0, 16)} UTC.` : "Its zone is not recorded, so it could start anywhere from 14 hours before to 12 hours after midnight UTC.";
    return [`${type}: a calendar date, with no time of day. It sits at the start of its day. ${where}`, ...(e.uncertain ? [unsure] : [])];
  }
  if (noZone && e.exact) {
    const utc = new Date(e.ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, "");
    return [`${type}: a clock reading without a time zone. You chose to read these as ${noZone}: here that is ${utc} UTC, shown in ${zoneOf(tz)}. The stored value is unchanged. Precise to ${precision}.`];
  }
  return [
    `${type}: a clock reading without a time zone, shown exactly as stored. The database does not record which zone it was written in, so it is some moment between 14 hours before and 12 hours after the same reading in UTC. Precise to ${precision}.`,
    ...(e.uncertain ? [unsure] : ["No time with a zone falls within that range, so its place on the timeline is certain."]),
  ];
}

function EventPanel({ e, tl, all, rootName, tz, pick, setUi }: { e: TEvent; tl: Timeline; all: TEvent[]; rootName: string; tz: Settings["timeZone"]; pick: (id: string) => void; setUi: (p: Partial<Ui>) => void }) {
  const noZone = useContext(NoZone);
  const n = e.node;
  const Icon = ICON[e.category];
  const c = clockOf(e, tz, noZone);
  const col = n.table.columns.find((x) => x.name === e.column);
  const hops = pathTo(tl.nodes, n);
  const text = pathText(hops);
  const others = all.filter((x) => x.node === n && x !== e);
  const ctx = contextColumns(n.table).filter((x) => n.values[x] != null);
  const alternatives = n.via.slice(1).map((v) => {
    const from = tl.nodes.get(v.from);
    return from ? pathText([...pathTo(tl.nodes, from), { from, to: n, edge: v.edge, fromCols: v.edge.dir === "down" ? v.edge.fk.refColumns : v.edge.fk.columns, toCols: v.edge.dir === "down" ? v.edge.fk.columns : v.edge.fk.refColumns }]) : "";
  });
  return (
    <div className="et-panel">
      <div className="et-p-kicker">
        <i className={`et-dot cat-${e.category}`}>
          <Icon size={11} />
        </i>
        {CATEGORY_LABEL[e.category]}
        {shared(n) && <span className="et-badge">shared record</span>}
      </div>
      <h2 className="et-p-title">{e.title}</h2>
      <div className="et-p-when">
        {e.uncertain && <span className="et-approx">≈ </span>}
        <b>{c.date}</b>{" "}
        {c.time && (
          <span className="mono">
            {c.time}
            <span className="dim">{c.frac}</span>
          </span>
        )}{" "}
        <span className="et-zone">{c.label}</span>
      </div>

      <section className="et-p-sec">
        <div className="label">Stored value</div>
        <button className="et-raw mono" onClick={() => copy(e.raw, "Copied stored value")} aria-label={`Copy stored value ${e.raw}`} data-tip="Copy">
          {e.raw}
        </button>
        {interpretation(e, tz, col?.type ?? "", noZone).map((x) => (
          <p key={x} className="et-p-note">
            {x}
          </p>
        ))}
        {e.form !== "zoned" && (
          <button className="et-link" onClick={() => setUi({ noZone: noZone ? null : MAC })}>
            {noZone ? "Leave times without a zone unspecified" : `Read times without a zone as this Mac's (${zoneName(MAC)})`}
          </button>
        )}
      </section>

      <section className="et-p-sec">
        <div className="label">What it shows</div>
        {explanation(e, n, rootName).map((s) => (
          <p key={s} className="et-p-text selectable">
            {s}
          </p>
        ))}
      </section>

      <section className="et-p-sec">
        <div className="label">Source record</div>
        <div className="et-rec">
          <span className="mono et-rec-id">{recordLabel(n)}</span>
          {n.table.title && n.values[n.table.title] && <span className="et-rec-t">{n.values[n.table.title]}</span>}
        </div>
        {ctx.length > 0 && (
          <dl className="et-ctx">
            {ctx.map((c) => (
              <div key={c}>
                <dt className="mono">{c}</dt>
                <dd>{STATUSY.test(c) ? <Tag v={n.values[c]!} /> : <span className="mono">{n.values[c]}</span>}</dd>
              </div>
            ))}
          </dl>
        )}
        {ctx.length > 0 && <p className="et-p-note">Current values, as the row is now.</p>}
        {others.length > 0 && (
          <div className="et-others">
            {others.map((x) => (
              <button key={x.id} className="et-other" onClick={() => pick(x.id)}>
                <span className="mono">{x.column}</span>
                <span className="dim">{x.uncertain ? "≈ " : ""}{clockOf(x, tz, noZone).date} {clockOf(x, tz, noZone).time.slice(0, 5)}</span>
              </button>
            ))}
          </div>
        )}
        <button className="btn primary et-open" onClick={() => openRecord(n)}>
          <ArrowUpRight size={13} weight="bold" /> Open in Browse
        </button>
      </section>

      <section className="et-p-sec">
        <div className="label">How it was found</div>
        {hops.length ? (
          <>
            <ol className="et-path">
              <PathStop n={hops[0].from} />
              {hops.map((h) => (
                <li key={h.to.id} className="et-hop-wrap">
                  <div className="et-hop mono" data-tip={h.edge.fk.name}>
                    <span>
                      {h.from.table.name}.{h.fromCols.join(", ")}
                    </span>
                    <span className="et-eq">=</span>
                    <span>
                      {h.to.table.name}.{h.toCols.join(", ")}
                    </span>
                  </div>
                  <PathStop n={h.to} plain />
                </li>
              ))}
            </ol>
            <div className="et-path-text">
              <code className="selectable">{text}</code>
              <button className="btn icon" onClick={() => copy(text, "Copied relationship path")} aria-label="Copy relationship path" data-tip="Copy path">
                <Copy size={12} />
              </button>
            </div>
            {alternatives.length > 0 && (
              <p className="et-p-note">
                Also reached through {alternatives.map((a, i) => (
                  <code key={i}>{a}</code>
                ))}
                . It is listed once.
              </p>
            )}
          </>
        ) : (
          <p className="et-p-text">This is the selected record itself.</p>
        )}
      </section>
    </div>
  );
}

function PathStop({ n, plain }: { n: TNode; plain?: boolean }) {
  const body = (
    <button className={`et-stop role-${n.role}`} onClick={() => openRecord(n)} data-tip="Open in Browse">
      <span className="mono">{recordLabel(n)}</span>
      {n.table.title && n.values[n.table.title] && <span className="et-stop-t">{n.values[n.table.title]}</span>}
      <ArrowUpRight size={11} className="et-stop-go" />
    </button>
  );
  return plain ? body : <li className="et-hop-wrap first">{body}</li>;
}

/* Coverage panel ------------------------------------------------------------------------------ */
const STATUS_TEXT: Record<Step["status"], string> = {
  queued: "waiting",
  running: "reading",
  done: "read",
  capped: "row limit",
  denied: "no permission",
  failed: "failed",
  timeout: "timed out",
  cancelled: "not read",
  available: "not explored",
  unavailable: "not visible",
  budget: "not read",
};

function CoveragePanel({ tl, db, t, report, attributes, unplaced, fetcher }: { tl: Timeline; db: Database; t: Table; report: CoverageReport; attributes: string[]; unplaced: string[]; fetcher: Fetcher }) {
  const read = tl.steps.filter((s) => s.status !== "available" && s.status !== "unavailable");
  const offered = tl.steps.filter((s) => s.status === "available");
  const missing = tl.steps.filter((s) => s.status === "unavailable");
  const noFk = useMemo(() => unlinked(db, t), [db, t]);
  const junctions = [...new Set(tl.steps.filter((s) => s.role === "linked" && s.edge).map((s) => s.edge!.child.name))];
  const busy = tl.status === "running";
  return (
    <div className="et-panel">
      <section className="et-p-sec et-honesty">
        <div className="label">Not an audit log</div>
        <p className="et-p-text selectable">
          This timeline is rebuilt from the rows that exist now. It cannot show deleted rows, earlier values of a column (unless a history table keeps them), actions that wrote nothing to the database, or changes made before a row's latest <span className="mono">updated_at</span>.
        </p>
        <p className="et-p-text selectable">It follows declared foreign keys only: towards rows that point at this record, and one step out to the records it references, which are shown for context and never explored further.</p>
      </section>

      {report.state === "partial" && (
        <section className="et-p-sec">
          <div className="label warn">Gaps</div>
          <ul className="et-gaps">
            {report.gaps.map((g) => (
              <li key={g}>{g}</li>
            ))}
          </ul>
        </section>
      )}

      <section className="et-p-sec">
        <div className="label">
          Paths read <span className="dim">{read.length}</span>
        </div>
        <ul className="et-steps">
          {read.map((s) => (
            <li key={s.id} className={`et-step ${s.status}`}>
              <span className="et-step-l mono">{stepLabel(s)}</span>
              <span className="et-step-r">
                <span className={`et-st ${s.status}`}>{STATUS_TEXT[s.status]}</span>
                {s.queries > 0 && !s.error && (
                  <span className="dim">
                    {grouped(s.found)} {s.found === 1 ? "row" : "rows"}{s.added !== s.found ? `, ${grouped(s.added)} new` : ""}{s.status === "done" && s.found > 1 && !s.ordered ? " · unordered" : ""} · {s.ms} ms
                  </span>
                )}
              </span>
              {s.status === "capped" && (
                <span className="et-step-x">
                  {s.ordered
                    ? `The first ${grouped(s.found)}${matchedOf(s) != null ? ` of ${grouped(matchedOf(s)!)}` : ""} rows by primary key: the same rows on every run while the data stays the same.`
                    : `More than ${grouped(SORT_CAP)} rows match, more than are sorted in one statement, so these ${grouped(s.found)} are the server's choice and another run may show different ones.`}
                  {s.limit < MORE_ROWS && (
                    <button className="btn outline" disabled={busy} onClick={() => void more(tl.key, db, fetcher, s.id)}>
                      {s.restart ? `Read up to ${grouped(MORE_ROWS)}` : `Read the next ${grouped(Math.min(MORE_ROWS - s.found, (matchedOf(s) ?? Infinity) - s.found))}`}
                    </button>
                  )}
                </span>
              )}
              {(s.status === "failed" || s.status === "timeout" || s.status === "denied") && (
                <span className="et-step-x">
                  {s.error?.message}
                  {s.status !== "denied" && (
                    <button className="btn outline" disabled={busy} onClick={() => void retry(tl.key, db, fetcher, s.id)}>
                      Try again with a {duration(RETRY_MS)} limit
                    </button>
                  )}
                </span>
              )}
              {s.dropped > 0 && <span className="et-step-x">{plural(s.dropped, "source record")} skipped (a path matches at most {grouped(KEYS_PER_QUERY * 4)} per run).</span>}
              {s.missing > 0 && <span className="et-step-x">{s.missing} referenced {s.missing === 1 ? "record was" : "records were"} not found: an orphaned value, or a row this account cannot see.</span>}
            </li>
          ))}
        </ul>
      </section>

      {offered.length > 0 && (
        <section className="et-p-sec">
          <div className="label">
            Paths you can explore <span className="dim">{offered.length}</span>
          </div>
          <ul className="et-steps">
            {offered.map((s) => (
              <li key={s.id} className="et-step available">
                <span className="et-step-l mono">{stepLabel(s)}</span>
                <span className="et-step-x">{s.reason}</span>
                <span className="et-step-x">
                  <button className="btn outline" disabled={busy} onClick={() => void explore(tl.key, db, fetcher, [s.id])}>
                    Explore from {s.sources.length} {s.sources.length === 1 ? "record" : "records"}
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {(missing.length > 0 || noFk.length > 0 || attributes.length > 0 || unplaced.length > 0 || junctions.length > 0) && (
        <section className="et-p-sec">
          <div className="label">Not used</div>
          <ul className="et-notes">
            {missing.map((s) => (
              <li key={s.id}>{s.reason}</li>
            ))}
            {noFk.length > 0 && (
              <li>
                Named like links to {t.name} but with no foreign key, so not followed: <span className="mono">{noFk.join(", ")}</span>.
              </li>
            )}
            {attributes.length > 0 && (
              <li>
                Dates that describe the record rather than an event: <span className="mono">{attributes.join(", ")}</span>.
              </li>
            )}
            {unplaced.slice(0, 5).map((u) => (
              <li key={u}>
                Not a point in time that can be placed: <span className="mono">{u}</span>.
              </li>
            ))}
            {junctions.length > 0 && <li>Junction tables read as many-to-many links: {junctions.map((j) => <span key={j} className="mono">{j} </span>)}.</li>}
          </ul>
        </section>
      )}

      <section className="et-p-sec">
        <div className="label">Limits</div>
        <p className="et-p-note">
          Read-only transactions · one statement per relationship (at most {KEYS_PER_QUERY} keys each) · {STEP_ROWS} rows per path unless you ask for more · {tl.steps[0]?.timeoutMs ? tl.steps[0].timeoutMs / 1000 : 5} s per statement · only keys, links, times and a few context columns are read. Nothing refreshes on its own.
        </p>
        <p className="et-p-note">
          {grouped(totals(tl).queries)} statements · {grouped(totals(tl).rows)} rows · {grouped(tl.nodes.size)} records · {tl.ms ? `${(tl.ms / 1000).toFixed(1)} s` : "…"}
          {isJunction(t) ? " · this table is itself a junction" : ""}
        </p>
      </section>
    </div>
  );
}
