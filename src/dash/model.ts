// Dashboards: saved definitions (dashboards.json through the backend) and the vocabulary every dashboard file shares.
// A definition holds SQL, variables, visualization settings, layout and refresh settings. Never results, never
// credentials: a dashboard names its connection by the connection's stable id.
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { api } from "../data/api";
import { useStore } from "../store";
import { duration } from "../lib/format";

export type VarType = "text" | "number" | "boolean" | "date" | "daterange" | "select" | "query";
export const VAR_TYPES: { id: VarType; label: string }[] = [
  { id: "text", label: "Text" },
  { id: "number", label: "Number" },
  { id: "boolean", label: "Boolean" },
  { id: "date", label: "Date" },
  { id: "daterange", label: "Date range" },
  { id: "select", label: "Dropdown" },
  { id: "query", label: "Dropdown from SQL" },
];

export interface DashVar {
  id: string;
  /** Referenced as `:name` (a date range as `:name_start` and `:name_end`). */
  name: string;
  label: string;
  type: VarType;
  /** Required: queries that use it wait until it has a value. Optional: unset binds NULL. */
  required: boolean;
  /** As the control stores it: text, a number's text, "true"/"false", YYYY-MM-DD, a range preset id or "from..to". */
  default: string | null;
  /** Dropdowns: how the chosen value is bound. */
  valueKind?: "text" | "number";
  /** Static dropdown. */
  options?: { value: string; label: string }[];
  /** Dropdown from SQL: `value` and `label` columns (a single column is both). `:search` makes it searchable. */
  sql?: string;
  /** Most options it returns when the query has no LIMIT of its own (the server enforces it). */
  maxOptions?: number;
}

export type Viz = "kpi" | "gauge" | "line" | "area" | "bar" | "combo" | "waterfall" | "donut" | "funnel" | "treemap" | "scatter" | "histogram" | "boxplot" | "heatmap" | "calendar" | "table" | "text";
/** In picker order, grouped by what the chart answers. */
export const VIZ: { id: Viz; label: string; group: "Single value" | "Trends" | "Comparison" | "Parts of a whole" | "Distribution" | "Detail"; hint: string }[] = [
  { id: "kpi", label: "Big number", group: "Single value", hint: "One headline value, optionally compared with another" },
  { id: "gauge", label: "Gauge", group: "Single value", hint: "One value as progress toward a target" },
  { id: "line", label: "Line", group: "Trends", hint: "Values over time or an ordered axis" },
  { id: "area", label: "Area", group: "Trends", hint: "Volume over time; stack series to show totals" },
  { id: "combo", label: "Combo", group: "Trends", hint: "Bars and lines together, with an optional second axis" },
  { id: "calendar", label: "Calendar", group: "Trends", hint: "One value per day, laid out as a calendar" },
  { id: "bar", label: "Bar", group: "Comparison", hint: "Compare values across categories" },
  { id: "waterfall", label: "Waterfall", group: "Comparison", hint: "How positive and negative changes add up" },
  { id: "heatmap", label: "Heatmap", group: "Comparison", hint: "A value for each pair of two categories" },
  { id: "donut", label: "Donut", group: "Parts of a whole", hint: "A few categories as shares of a total" },
  { id: "funnel", label: "Funnel", group: "Parts of a whole", hint: "Stages and the conversion between them" },
  { id: "treemap", label: "Treemap", group: "Parts of a whole", hint: "Many categories, optionally grouped, sized by value" },
  { id: "histogram", label: "Histogram", group: "Distribution", hint: "How one number's values spread across bins" },
  { id: "boxplot", label: "Box plot", group: "Distribution", hint: "Median, quartiles and outliers, optionally per category" },
  { id: "scatter", label: "Scatter", group: "Distribution", hint: "How two numbers relate, row by row" },
  { id: "table", label: "Table", group: "Detail", hint: "Every row and column, exactly" },
  { id: "text", label: "Text", group: "Detail", hint: "A heading or note in Markdown" },
];

export type NumFormat = "auto" | "number" | "currency" | "percent" | "compact";
export type DateFormat = "auto" | "date" | "datetime" | "month" | "year";
export type Agg = "sum" | "avg" | "min" | "max" | "count" | "first";

/** The ways rows sharing a label combine, as the editor names them (chart notes say them in lower case). */
export const AGGS: [Agg, string][] = [
  ["sum", "Sum"],
  ["avg", "Average"],
  ["min", "Minimum"],
  ["max", "Maximum"],
  ["count", "Count"],
  ["first", "First"],
];
export const aggWord = (a: Agg) => AGGS.find(([id]) => id === a)![1].toLowerCase();

/** What a person reads when a save is refused because the stored dashboard moved on (the backend's own text names revisions, for agents). */
export const NOT_SAVED = "Not saved: this dashboard was changed elsewhere (by an agent or another tab). Reopen it to see the current version.";
/** What a result column is used as. `id` and `json` are never values; `bool` reads as a category. */
export type Role = "num" | "time" | "cat" | "bool" | "id" | "json";

export interface Widget {
  id: string;
  title: string;
  description: string;
  viz: Viz;
  sql: string;
  /** Text widgets: Markdown. */
  markdown: string;
  /** Category or time column (charts), label column (donut, funnel, treemap), x of a heatmap, the date of a calendar;
   *  KPI: the trend's time column; box plot: the optional category to split by. */
  x: string | null;
  /** Value columns: one series each (charts); KPI, gauge, donut, histogram and the like use the first. Combo: the bars. */
  y: string[];
  /** Long data: one series per distinct value of this column. Heatmap: the y axis. Treemap: the parent level. */
  group: string | null;
  /** Rows sharing an x (and group) are combined this way. */
  agg: Agg;
  stacked: boolean;
  horizontal: boolean;
  sort: "none" | "x" | "value-desc" | "value-asc";
  /** Show at most this many categories (bar, donut: the rest become "Other" in a donut). */
  top: number | null;
  numFormat: NumFormat;
  decimals: number | null;
  currency: string;
  dateFormat: DateFormat;
  legend: boolean;
  /** KPI: a column in the same row to compare against (the previous period, a target). Gauge: the target column. */
  compare: string | null;
  /** KPI, gauge: a larger value is bad (errors, latency). */
  lowerIsBetter: boolean;
  /** Line and area: steps instead of slopes. */
  step: boolean;
  /** Combo: the value columns drawn as lines over the bars. */
  y2: string[];
  /** Combo: the lines read against their own axis on the right. */
  dualAxis: boolean;
  /** Histogram: how many bins (null: chosen from the data). */
  bins: number | null;
  /** Gauge: a fixed target when no column holds one. */
  goal: number | null;
  /** Waterfall: a closing bar with the running total. */
  total: boolean;
  /** A column read differently from what was detected (a year number as a category, ISO text as dates). */
  roles: Record<string, Role>;
  /** Table: per column, hidden or with its own number format. */
  columns: Record<string, { hidden?: boolean; format?: NumFormat }>;
  /** "auto": the mapping is Loupe's suggestion and may follow the result when it changes; "manual": the user chose it. */
  mapping: "auto" | "manual";
  at: { x: number; y: number; w: number; h: number };
}

export interface Dashboard {
  id: string;
  version: 1;
  name: string;
  description: string;
  /** The connection's stable id: renaming the connection never breaks its dashboards. */
  connection: string;
  /** The database the queries read, as the session names it. */
  database: string;
  variables: DashVar[];
  widgets: Widget[];
  refresh: { live: boolean; seconds: number };
  created: number;
  updated: number;
  /** Counts saves, kept by the backend: a save made from an older revision is refused, so no edit overwrites another unseen. */
  revision?: number;
}

export const COLS = 12;
export const ROW_H = 30;

export const uid = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

/** Every widget setting at its default. Options added after 0.3.0 are optional in saved files; this fills them in. */
const DEFAULTS: Omit<Widget, "id" | "viz" | "at"> = { title: "", description: "", sql: "", markdown: "", x: null, y: [], group: null, agg: "sum", stacked: false, horizontal: false, sort: "none", top: null, numFormat: "auto", decimals: null, currency: "USD", dateFormat: "auto", legend: true, compare: null, lowerIsBetter: false, step: false, y2: [], dualAxis: false, bins: null, goal: null, total: false, roles: {}, columns: {}, mapping: "manual" };

export function newWidget(viz: Viz, at: Widget["at"]): Widget {
  return { ...structuredClone(DEFAULTS), id: uid("w"), viz, markdown: viz === "text" ? "## Section\nWhat the widgets below show." : "", mapping: "auto", at };
}

/** A widget as saved by any version, with every option present. Mappings saved before provenance existed are manual. */
export const normalize = (w: Partial<Widget> & Pick<Widget, "id" | "viz" | "at">): Widget => ({ ...structuredClone(DEFAULTS), ...w });

export function newVar(taken: string[]): DashVar {
  let n = 1;
  while (taken.includes(`var${n}`)) n++;
  return { id: uid("v"), name: `var${n}`, label: `Variable ${n}`, type: "text", required: false, default: null };
}

/** Grid size a visualization starts with: numbers small, charts half a row, tables and text the full width. */
export const SIZE: Record<Viz, { w: number; h: number }> = { kpi: { w: 3, h: 4 }, gauge: { w: 3, h: 6 }, line: { w: 6, h: 8 }, area: { w: 6, h: 8 }, bar: { w: 6, h: 8 }, combo: { w: 6, h: 8 }, waterfall: { w: 6, h: 8 }, donut: { w: 4, h: 8 }, funnel: { w: 4, h: 8 }, treemap: { w: 6, h: 9 }, scatter: { w: 6, h: 8 }, histogram: { w: 6, h: 8 }, boxplot: { w: 6, h: 8 }, heatmap: { w: 6, h: 9 }, calendar: { w: 12, h: 6 }, table: { w: 12, h: 9 }, text: { w: 12, h: 3 } };

/** The first free spot, reading left to right then down, so a new widget fills the gap a row has before starting a new one. */
export function place(widgets: Widget[], w: number, h: number): Widget["at"] {
  const taken = (x: number, y: number) => widgets.some(({ at: a }) => x < a.x + a.w && x + w > a.x && y < a.y + a.h && y + h > a.y);
  for (let y = 0; ; y++) for (let x = 0; x + w <= COLS; x++) if (!taken(x, y)) return { x, y, w, h };
}

/** The smallest cell a visualization can draw in. The grid enforces it while drawing, so a smaller saved cell would spill over its neighbours. */
export const minSize = (viz: Viz) => ({ w: viz === "kpi" || viz === "gauge" ? 2 : 3, h: viz === "text" ? 2 : 3 });

export const overlap = (a: Widget["at"], b: Widget["at"]) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * The layout as the grid can draw it: every cell whole, inside the 12 columns and at least its visualization's minimum,
 * and no two cells sharing space. Widgets settle in reading order (`first` before all others, as the one just dragged
 * or resized), each moving down below whatever it would cover; sizes and order are kept. Widgets already in place come
 * back as the same objects, so a valid layout is returned unchanged.
 */
export function fit(widgets: Widget[], first?: string): Widget[] {
  const whole = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(n) ? Math.round(n) : lo));
  const cells = widgets.map((w, i) => {
    const min = minSize(w.viz);
    const cw = whole(w.at.w, min.w, COLS);
    return { w, i, at: { x: whole(w.at.x, 0, COLS - cw), y: whole(w.at.y, 0, Infinity), w: cw, h: whole(w.at.h, min.h, Infinity) } };
  });
  cells.sort((a, b) => Number(b.w.id === first) - Number(a.w.id === first) || a.at.y - b.at.y || a.at.x - b.at.x || a.i - b.i);
  const out: Widget[] = new Array(widgets.length);
  const settled: Widget["at"][] = [];
  for (let { w, i, at } of cells) {
    for (let hit = settled.filter((s) => overlap(s, at)); hit.length; hit = settled.filter((s) => overlap(s, at))) at = { ...at, y: Math.max(...hit.map((s) => s.y + s.h)) };
    settled.push(at);
    out[i] = at.x === w.at.x && at.y === w.at.y && at.w === w.at.w && at.h === w.at.h ? w : { ...w, at };
  }
  return out.every((w, i) => w === widgets[i]) ? widgets : out;
}

/* Refresh ---------------------------------------------------------------------------------------------------- */

export const INTERVALS = [10, 30, 60, 300, 900];
/** Production polls no faster than this, and never starts polling on its own. */
export const PROD_MIN_SECONDS = 60;
export const intervalLabel = (s: number) => duration(s * 1000);

/* Store ------------------------------------------------------------------------------------------------------ */

interface Dashboards {
  all: Dashboard[];
  loaded: boolean;
  error: string | null;
  load: () => Promise<void>;
  save: (d: Dashboard) => Promise<void>;
  remove: (id: string) => Promise<void>;
}

const valid = (v: unknown): v is Dashboard => !!v && typeof v === "object" && typeof (v as Dashboard).id === "string" && typeof (v as Dashboard).connection === "string" && Array.isArray((v as Dashboard).widgets);
const loaded = (d: Dashboard): Dashboard => ({ ...d, variables: d.variables ?? [], refresh: d.refresh ?? { live: false, seconds: 60 }, widgets: d.widgets.map(normalize) });

export const useDashboards = create<Dashboards>((set, get) => ({
  all: [],
  loaded: false,
  error: null,
  async load() {
    try {
      const all = (await api.dashboardsList()).filter(valid).map(loaded);
      set({ all, loaded: true, error: null });
    } catch (e) {
      set({ loaded: true, error: e && typeof e === "object" && "message" in e ? String(e.message) : String(e) });
    }
  },
  async save(d) {
    // The backend refuses a save based on an older revision (an agent changed it meanwhile) and answers with the stored copy.
    const next = loaded((await api.dashboardsSave({ ...d, updated: Date.now() })) as Dashboard);
    set({ all: get().all.some((x) => x.id === d.id) ? get().all.map((x) => (x.id === d.id ? next : x)) : [...get().all, next] });
  },
  async remove(id) {
    await api.dashboardsDelete(id);
    set({ all: get().all.filter((x) => x.id !== id) });
  },
}));

// Agents change dashboards through Loupe MCP (agent.ts): open dashboards follow at once.
if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) void listen("dashboards-changed", () => void (useDashboards.getState().loaded && useDashboards.getState().load()));

export const dashboardById = (id: string | null) => (id ? useDashboards.getState().all.find((d) => d.id === id) : undefined);

export function blankDashboard(connection: string, database: string, name: string): Dashboard {
  const now = Date.now();
  return { id: uid("d"), version: 1, name, description: "", connection, database, variables: [], widgets: [], refresh: { live: false, seconds: 60 }, created: now, updated: now };
}

/** A copy with new ids throughout, so the two never share anything. */
export function duplicate(d: Dashboard, name: string): Dashboard {
  const now = Date.now();
  return { ...structuredClone(d), id: uid("d"), name, created: now, updated: now, widgets: d.widgets.map((w) => ({ ...structuredClone(w), id: uid("w") })), variables: d.variables.map((v) => ({ ...structuredClone(v), id: uid("v") })) };
}

/** Open a dashboard in a page of the active tab: the page that already shows it, else a new one. */
export const openDashboard = (id: string) => useStore.getState().openPage({ ws: "dashboard", query: id });
