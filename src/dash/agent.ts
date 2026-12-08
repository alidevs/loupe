// Dashboards as Loupe MCP changes them (src-tauri/src/mcp/dashboards.rs). The backend checks the agent's permission, reads
// the stored dashboard, asks this window to apply the change, checks the answer again and saves it with the revision
// it started from. Applying happens here so agents get exactly the dashboard model the editor uses: the same widget
// defaults, grid, variable rules, column detection and visualization recommendations. Nothing here runs SQL or saves.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { DashParam, DashResult, Engine, ResultColumn } from "../data/api";
import { detect, mapFor, recommend, switchViz } from "./detect";
import { blankDashboard, COLS, INTERVALS, minSize, normalize, overlap, place, PROD_MIN_SECONDS, SIZE, uid, VAR_TYPES, VIZ, type Dashboard, type DashVar, type Viz, type Widget } from "./model";
import { misfit } from "./shape";
import { bind, kindOf, rangeDays, refs, varFor, varProblems, type Values } from "./vars";
import { plural } from "../lib/format";

/** Thrown for anything the agent sent that a dashboard cannot hold; the message goes back to the agent as is. */
class Refused extends Error {}
function no(msg: string): never {
  throw new Refused(msg);
}

const MAX_WIDGETS = 60;
const MAX_VARS = 20;
const MAX_H = 40;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, what: string, max = 20_000): string => (typeof v === "string" && v.length <= max ? v : no(`${what} must be text${max < 20_000 ? ` of at most ${max} characters` : ""}.`));
const optStr = (v: unknown, what: string): string | null => (v == null ? null : str(v, what, 200));
const bool = (v: unknown, what: string): boolean => (typeof v === "boolean" ? v : no(`${what} must be true or false.`));
const int = (v: unknown, what: string, lo: number, hi: number): number => (Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? (v as number) : no(`${what} must be a whole number from ${lo} to ${hi}.`));
const oneOf = <T extends string>(v: unknown, what: string, all: readonly T[]): T => (all.includes(v as T) ? (v as T) : no(`${what} must be one of ${all.join(", ")}.`));
const names = (v: unknown, what: string): string[] => (typeof v === "string" ? [v] : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : no(`${what} must be a column name or a list of them.`));

/* Widgets ------------------------------------------------------------------------------------------------------ */

const VIZ_IDS = VIZ.map((v) => v.id);
const ROLES = ["num", "time", "cat", "bool", "id", "json"] as const;
const NUM_FORMATS = ["auto", "number", "currency", "percent", "compact"] as const;
/** Mapping keys: supplying any of them makes the mapping the agent's own ("manual"), as choosing in the editor does. */
const MAPPING = ["x", "y", "group", "y2", "compare"];

/** Each setting a widget has, checked as the editor would hold it. `at` is checked with the grid. */
const SETTINGS: Record<Exclude<keyof Widget, "id" | "at">, (v: unknown) => unknown> = {
  title: (v) => str(v, "title", 200),
  description: (v) => str(v, "description", 2000),
  viz: (v) => oneOf(v, "viz", VIZ_IDS),
  sql: (v) => str(v, "sql", 100_000),
  markdown: (v) => str(v, "markdown", 20_000),
  x: (v) => optStr(v, "x"),
  y: (v) => names(v, "y"),
  group: (v) => optStr(v, "group"),
  agg: (v) => oneOf(v, "agg", ["sum", "avg", "min", "max", "count", "first"] as const),
  stacked: (v) => bool(v, "stacked"),
  horizontal: (v) => bool(v, "horizontal"),
  sort: (v) => oneOf(v, "sort", ["none", "x", "value-desc", "value-asc"] as const),
  top: (v) => (v == null ? null : int(v, "top", 1, 1000)),
  numFormat: (v) => oneOf(v, "numFormat", NUM_FORMATS),
  decimals: (v) => (v == null ? null : int(v, "decimals", 0, 10)),
  currency: (v) => (typeof v === "string" && /^[A-Z]{3}$/.test(v) ? v : no("currency must be a three-letter ISO code such as USD or SAR.")),
  dateFormat: (v) => oneOf(v, "dateFormat", ["auto", "date", "datetime", "month", "year"] as const),
  legend: (v) => bool(v, "legend"),
  compare: (v) => optStr(v, "compare"),
  lowerIsBetter: (v) => bool(v, "lowerIsBetter"),
  step: (v) => bool(v, "step"),
  y2: (v) => names(v, "y2"),
  dualAxis: (v) => bool(v, "dualAxis"),
  bins: (v) => (v == null ? null : int(v, "bins", 1, 200)),
  goal: (v) => (v == null ? null : typeof v === "number" && Number.isFinite(v) ? v : no("goal must be a number.")),
  total: (v) => bool(v, "total"),
  roles: (v) => (isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, r]) => [k, oneOf(r, `roles.${k}`, ROLES)])) : no("roles maps column names to num, time, cat, bool, id or json.")),
  columns: (v) =>
    isObj(v)
      ? Object.fromEntries(
          Object.entries(v).map(([k, c]) => {
            if (!isObj(c) || Object.keys(c).some((x) => x !== "hidden" && x !== "format")) no(`columns.${k} holds hidden (true/false) and format.`);
            const o = c as Obj;
            return [k, { ...(o.hidden != null && { hidden: bool(o.hidden, `columns.${k}.hidden`) }), ...(o.format != null && { format: oneOf(o.format, `columns.${k}.format`, NUM_FORMATS) }) }];
          }),
        )
      : no("columns maps a table's column names to {hidden, format}."),
  mapping: (v) => oneOf(v, "mapping", ["auto", "manual"] as const),
};
const KEYS = [...Object.keys(SETTINGS), "at"];

/** A grid position: whole cells, inside the 12 columns, no smaller than the visualization can draw in (the grid would
 *  draw it larger, over its neighbours). Missing x and y: the widget is placed. */
function cell(v: unknown, base: Widget["at"] | null, viz: Viz): { at: Widget["at"]; placed: boolean } {
  if (v != null && (!isObj(v) || Object.keys(v).some((k) => !["x", "y", "w", "h"].includes(k)))) no("at is {x, y, w, h} in grid cells: 12 columns, rows of 30 px.");
  const a = (v ?? {}) as Obj;
  const min = minSize(viz);
  const w = a.w != null ? int(a.w, "at.w", min.w, COLS) : Math.max(base?.w ?? SIZE[viz].w, min.w);
  const h = a.h != null ? int(a.h, "at.h", min.h, MAX_H) : Math.max(base?.h ?? SIZE[viz].h, min.h);
  if ((a.x == null) !== (a.y == null)) no("at needs both x and y, or neither (then the widget is placed in the first free spot).");
  // An existing widget keeps its spot when it still fits there; otherwise it is placed again.
  if (a.x == null) return base ? { at: { ...base, w, h }, placed: base.x + w > COLS } : { at: { x: 0, y: 0, w, h }, placed: true };
  const x = int(a.x, "at.x", 0, COLS - 1);
  if (x + w > COLS) no(`at.x + at.w is ${x + w}: the grid has ${COLS} columns.`);
  return { at: { x, y: int(a.y, "at.y", 0, 10_000), w, h }, placed: false };
}

/** A widget from what the agent sent, on top of `base` (an existing widget) or a new one. `sized`: the agent chose its
 *  width or height. `mapped`: it chose the mapping (any of x, y, group, y2, compare). */
function widgetFrom(input: unknown, base: Widget | null): { w: Widget; placed: boolean; sized: boolean; mapped: boolean } {
  if (!isObj(input)) no("A widget is an object of settings.");
  const unknown = Object.keys(input).filter((k) => !KEYS.includes(k) && k !== "id");
  if (unknown.length) no(`Unknown widget setting${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}. Settings: ${KEYS.join(", ")}.`);
  const viz = input.viz != null ? oneOf(input.viz, "viz", VIZ_IDS) : (base?.viz ?? no("viz is required: one of " + VIZ_IDS.join(", ") + "."));
  const w: Widget = base ? structuredClone(base) : normalize({ id: uid("w"), viz, at: { x: 0, y: 0, ...SIZE[viz] } });
  for (const [k, v] of Object.entries(input)) if (k in SETTINGS) (w as unknown as Obj)[k] = SETTINGS[k as keyof typeof SETTINGS](v);
  w.viz = viz;
  if (!base && viz === "text" && input.markdown == null) no("A text widget needs markdown.");
  if (viz !== "text" && !w.sql.trim()) no(`A ${viz} widget needs sql: one read-only statement.`);
  const mapped = MAPPING.some((k) => k in input);
  if (input.mapping == null && mapped) w.mapping = "manual";
  if (!base && input.mapping == null && !mapped) w.mapping = "auto";
  const { at, placed } = cell(input.at, base?.at ?? null, viz);
  w.at = at;
  const a = isObj(input.at) ? input.at : {};
  return { w, placed, sized: a.w != null || a.h != null, mapped };
}

/** Notes for the agent about a widget that is valid but will not draw as it stands. */
function hints(w: Widget): string[] {
  if (w.viz === "text" || w.viz === "table") return [];
  const out: string[] = [];
  const named = w.title || w.id;
  if (!w.y.length) out.push(`${named}: no value column (y) is mapped, so it will ask the user to choose one. Pass y (and x where the chart has an axis), or take a mapping from preview_dashboard_query.`);
  else if (["line", "area", "bar", "combo", "waterfall", "donut", "funnel", "treemap", "heatmap", "calendar"].includes(w.viz) && !w.x) out.push(`${named}: a ${w.viz} needs x (its axis or label column).`);
  if (w.viz === "heatmap" && !w.group) out.push(`${named}: a heatmap needs group (the y axis category).`);
  if (w.viz === "combo" && !w.y2.length) out.push(`${named}: a combo draws y as bars and y2 as lines; y2 is empty.`);
  if (w.viz === "scatter" && w.y.length < 2 && !w.x) out.push(`${named}: a scatter needs two numbers: x and y.`);
  return out;
}

/* Variables ---------------------------------------------------------------------------------------------------- */

const VAR_KEYS = ["id", "name", "label", "type", "required", "default", "valueKind", "options", "sql", "maxOptions"];

function varFrom(input: unknown, base: DashVar | null): DashVar {
  if (!isObj(input)) no("A variable is an object.");
  const unknown = Object.keys(input).filter((k) => !VAR_KEYS.includes(k));
  if (unknown.length) no(`Unknown variable setting${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}. Settings: ${VAR_KEYS.slice(1).join(", ")}.`);
  const v: DashVar = base ? structuredClone(base) : { id: uid("v"), name: "", label: "", type: "text", required: false, default: null };
  if (input.name != null) v.name = str(input.name, "name", 60);
  if (input.label != null) v.label = str(input.label, "label", 120);
  if (!v.label) v.label = v.name.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
  if (input.type != null) v.type = oneOf(input.type, "type", VAR_TYPES.map((t) => t.id));
  if (input.required != null) v.required = bool(input.required, "required");
  if ("default" in input) v.default = input.default == null || input.default === "" ? null : typeof input.default === "number" || typeof input.default === "boolean" ? String(input.default) : str(input.default, "default", 500);
  if (input.valueKind != null) v.valueKind = oneOf(input.valueKind, "valueKind", ["text", "number"] as const);
  if (input.options != null) {
    if (!Array.isArray(input.options) || input.options.length > 500) no("options is a list of up to 500 choices: {value, label} or plain text.");
    v.options = (input.options as unknown[]).map((o) => (typeof o === "string" || typeof o === "number" ? { value: String(o), label: String(o) } : isObj(o) ? { value: str(String(o.value ?? ""), "option value", 500), label: str(String(o.label ?? o.value ?? ""), "option label", 500) } : no("Each option is {value, label} or text.")));
  }
  if (input.sql != null) v.sql = str(input.sql, "sql", 100_000);
  if (input.maxOptions != null) v.maxOptions = int(input.maxOptions, "maxOptions", 1, 1000);
  // Only the settings of its own type are kept, as the editor does when the type changes.
  if (v.type !== "select") delete v.options;
  if (v.type !== "query") (delete v.sql, delete v.maxOptions);
  if (v.type !== "select" && v.type !== "query") delete v.valueKind;
  const d = v.default;
  if (d != null) {
    if (v.type === "boolean" && d !== "true" && d !== "false") no(`${v.name}: a yes/no default is true or false.`);
    if (v.type === "date" && !rangeDays(`${d}..${d}`)) no(`${v.name}: a date default is YYYY-MM-DD.`);
    if (v.type === "daterange" && !rangeDays(d)) no(`${v.name}: a date range default is a preset (today, yesterday, last7, last30, last90, month, lastmonth, year, last365) or YYYY-MM-DD..YYYY-MM-DD.`);
  }
  return v;
}

const findVar = (vars: DashVar[], key: unknown) => (typeof key === "string" ? (vars.find((v) => v.id === key) ?? vars.find((v) => v.name === key)) : undefined);

/* The whole dashboard ------------------------------------------------------------------------------------------ */

/** Everything the editor would refuse to save, or that would fail every run. */
function check(d: Dashboard, engine: Engine, production: boolean) {
  if (!d.name.trim()) no("A dashboard needs a name.");
  if (d.widgets.length > MAX_WIDGETS) no(`A dashboard holds at most ${MAX_WIDGETS} widgets.`);
  if (d.variables.length > MAX_VARS) no(`A dashboard holds at most ${MAX_VARS} variables.`);
  const bad = Object.entries(varProblems(d.variables, engine));
  if (bad.length) no(bad.map(([id, m]) => (id ? `${d.variables.find((v) => v.id === id)?.name}: ${m}` : m)).join(" "));
  if (!INTERVALS.includes(d.refresh.seconds)) no(`refresh.seconds is one of ${INTERVALS.join(", ")}.`);
  if (production && d.refresh.live) no("Production dashboards never refresh on their own: live refresh stays off for agents. The user can turn it on in Loupe.");
  if (production && d.refresh.seconds < PROD_MIN_SECONDS) no(`Production dashboards refresh at most every ${PROD_MIN_SECONDS} seconds.`);
  const unknownIn = (sql: string, allow: string[] = []) => [...new Set(refs(sql, engine))].filter((n) => !allow.includes(n) && !varFor(d.variables, n));
  for (const v of d.variables) {
    const u = v.type === "query" && v.sql ? unknownIn(v.sql, ["search"]) : [];
    if (u.length) no(`Variable ${v.name}: its query uses ${u.map((n) => `:${n}`).join(", ")}, which no variable answers to.`);
  }
  for (const w of d.widgets) {
    const u = unknownIn(w.sql);
    if (w.viz !== "text" && u.length) no(`${w.title || w.id}: its query uses ${u.map((n) => `:${n}`).join(", ")}, which no variable answers to. Add the variables first (manage_dashboard_variables), or create them with the dashboard.`);
  }
  for (const [i, a] of d.widgets.entries())
    for (const b of d.widgets.slice(i + 1)) if (overlap(a.at, b.at)) no(`${a.title || a.id} and ${b.title || b.id} overlap on the grid. Move one (update_dashboard layout) or leave x and y out to have it placed.`);
}

/**
 * Small numbers share a row evenly (a lone one keeps its compact size), charts go two to a row (a lone one takes the
 * row), tables, calendars and text take the full width. Widgets in `sized` keep the width and height the agent gave
 * them; the others share what is left. Rows keep the order given.
 */
export function arrange(ws: Widget[], sized: Set<string> = new Set()): Widget[] {
  const kind = (w: Widget) => (w.viz === "kpi" || w.viz === "gauge" ? "small" : SIZE[w.viz].w === COLS ? "full" : "chart");
  const out: Widget[] = [];
  let y = 0;
  const row = (items: Widget[]): void => {
    const fixed = items.filter((w) => sized.has(w.id));
    const fixedW = fixed.reduce((s, w) => s + w.at.w, 0);
    if (fixedW > COLS && items.length > 1) return items.forEach((w) => row([w]));
    const free = items.filter((w) => !sized.has(w.id));
    // Too little room left beside the sized widgets: the others take a row of their own, never a cell under their minimum.
    if (fixed.length && free.length && COLS - fixedW < free.reduce((s, w) => s + minSize(w.viz).w, 0)) return (row(fixed), row(free));
    const lone = items.length === 1 && free.length === 1 && kind(free[0]) === "small";
    const left = COLS - fixedW;
    const share = (i: number) => (lone ? SIZE[free[0].viz].w : Math.round(((i + 1) * left) / free.length) - Math.round((i * left) / free.length));
    const h = Math.max(...free.map((w) => w.at.h), 1);
    let x = 0;
    let f = 0;
    for (const w of items) {
      const own = sized.has(w.id);
      const at = { x, y, w: own ? w.at.w : share(f++), h: own ? w.at.h : h };
      out.push({ ...w, at });
      x += at.w;
    }
    y += Math.max(...out.slice(-items.length).map((w) => w.at.h));
  };
  for (let i = 0; i < ws.length; ) {
    const k = kind(ws[i]);
    let j = i;
    while (j < ws.length && kind(ws[j]) === k) j++;
    const run = ws.slice(i, j);
    if (k === "full") run.forEach((w) => row([w]));
    else {
      const per = k === "small" ? 4 : 2;
      const rows = Math.ceil(run.length / per);
      // Balanced: 5 numbers make rows of 3 and 2, not 4 and 1.
      for (let r = 0, at = 0; r < rows; r++) {
        const n = Math.ceil((run.length - at) / (rows - r));
        row(run.slice(at, at + n));
        at += n;
      }
    }
    i = j;
  }
  return out;
}

const reading = (ws: Widget[]) => [...ws].sort((a, b) => a.at.y - b.at.y || a.at.x - b.at.x);

/** What the server said a query returns (its PREPARE, nothing run), or why it could not say. */
type Described = ResultColumn[] | { error: string; kind: string };

interface Ctx {
  engine: Engine;
  production: boolean;
  connection: string;
  database: string;
  /** By SQL text. Absent: no columns can be read (nothing is inferred or checked against them). */
  columns?: Record<string, Described>;
}

interface Applied {
  dashboard: Dashboard;
  summary: string;
  /** Widgets the change added or touched, by id. */
  widgets: string[];
  warnings: string[];
}

/** The queries whose columns the backend should read before the change can be applied. */
interface Need {
  need: { sql: string; params: DashParam[] }[];
}

/** Every variable a query uses, bound as NULL of its kind: enough for the server to describe the query. */
const nullParams = (vars: DashVar[], sql: string, engine: Engine): DashParam[] =>
  [...new Set(refs(sql, engine))].flatMap((name) => {
    const v = varFor(vars, name);
    return v ? [{ name, kind: v.type === "daterange" ? ("date" as const) : kindOf(v), value: null }] : [];
  });

/**
 * Widgets whose query, visualization or mapping changed are checked against the columns their query returns, read
 * from the server without running it. A widget the agent left unmapped gets the mapping the editor would suggest for
 * its visualization (or keeps what still fits when only the visualization changed); one that still cannot draw is
 * refused, naming the columns there are. Returns the queries to describe first, if any.
 */
function resolve(d: Dashboard, content: Map<string, { mapped: boolean; switched: boolean }>, ctx: Ctx): Need | null {
  if (!ctx.columns) return null;
  const need: Need["need"] = [];
  for (const [i, w] of d.widgets.entries()) {
    const how = content.get(w.id);
    if (!how || w.viz === "text") continue;
    const cols = ctx.columns[w.sql];
    if (cols === undefined) {
      if (!need.some((n) => n.sql === w.sql)) need.push({ sql: w.sql, params: nullParams(d.variables, w.sql, ctx.engine) });
      continue;
    }
    if (need.length) continue;
    const name = w.title ? `“${w.title}”` : `The ${w.viz} widget`;
    if (!Array.isArray(cols)) {
      if (!["connection", "timeout", "skipped", "keychain"].includes(cols.kind)) no(`${name}: the server refused the query: ${cols.error}`);
      if (hints(w).length) no(`${name}: ${cols.error} Without its columns Loupe cannot choose the mapping: pass x and y (preview_dashboard_query suggests them).`);
      continue;
    }
    const r: Pick<DashResult, "columns" | "rows"> = { columns: cols, rows: [] };
    let next = w;
    if (!how.mapped && w.viz !== "table") next = how.switched ? switchViz(w, w.viz, r) : ({ ...w, ...mapFor(w.viz, detect(r, w.roles), r) } as Widget);
    const bad = misfit(next, r);
    if (bad) {
      const fields = detect(r, w.roles).map((f) => `${f.name} (${f.role})`);
      no(`${name} (${w.viz}): ${bad} Its query returns ${fields.join(", ") || "no columns"}. Pass a mapping that fits, or another viz; preview_dashboard_query lists the visualizations that fit.`);
    }
    d.widgets[i] = next;
  }
  return need.length ? { need } : null;
}

export function apply(op: string, current: Dashboard | null, args: Obj, ctx: Ctx): Applied | Need {
  const label = (w: Widget) => `“${w.title || w.viz}” (${w.viz}, ${w.id})`;
  /** Widgets whose query, visualization or mapping this change sets: checked against their columns (resolve). */
  const content = new Map<string, { mapped: boolean; switched: boolean }>();
  if (op === "create") {
    const d = blankDashboard(ctx.connection, ctx.database, str(args.name ?? "", "name", 200).trim());
    d.description = args.description != null ? str(args.description, "description", 2000) : "";
    if (args.refresh != null) d.refresh = refreshFrom(args.refresh, d.refresh);
    if (args.variables != null) d.variables = list(args.variables, "variables").map((v) => varFrom(v, null));
    const made = list(args.widgets ?? [], "widgets").map((w) => widgetFrom(w, null));
    for (const m of made) content.set(m.w.id, { mapped: m.mapped, switched: false });
    const fixed = made.filter((m) => !m.placed).map((m) => m.w);
    if (!fixed.length) d.widgets = arrange(made.map((m) => m.w), new Set(made.filter((m) => m.sized).map((m) => m.w.id)));
    else {
      d.widgets = fixed;
      for (const m of made.filter((m) => m.placed)) d.widgets.push({ ...m.w, at: place(d.widgets, m.w.at.w, m.w.at.h) });
    }
    check(d, ctx.engine, ctx.production);
    const need = resolve(d, content, ctx);
    if (need) return need;
    return { dashboard: d, summary: `created with ${plural(d.widgets.length, "widget")} and ${plural(d.variables.length, "variable")}`, widgets: d.widgets.map((w) => w.id), warnings: d.widgets.flatMap(hints) };
  }
  const d = structuredClone(current ?? no("No such dashboard."));
  d.widgets = d.widgets.map(normalize);
  const widget = (key: unknown) => d.widgets.find((w) => w.id === key) ?? no(`No widget ${String(key)} on this dashboard. get_dashboard lists its widgets.`);
  let summary = "";
  let touched: string[] = [];
  switch (op) {
    case "update": {
      const parts: string[] = [];
      if (args.name != null) (d.name = str(args.name, "name", 200).trim()), parts.push("name");
      if (args.description != null) (d.description = str(args.description, "description", 2000)), parts.push("description");
      if (args.refresh != null) (d.refresh = refreshFrom(args.refresh, d.refresh)), parts.push("refresh");
      if (args.layout != null) {
        const moves = list(args.layout, "layout");
        const placed: Widget[] = [];
        for (const m of moves) {
          if (!isObj(m)) no("layout is a list of {widget, x, y, w, h}.");
          const w = widget(m.widget);
          const at = Object.fromEntries(Object.entries(m).filter(([k]) => k !== "widget"));
          const c = cell(at, w.at, w.viz);
          w.at = c.at;
          if (c.placed) placed.push(w);
          touched.push(w.id);
        }
        for (const w of placed) w.at = place(d.widgets.filter((x) => x !== w), w.at.w, w.at.h);
        // Widgets the layout did not name make room, as dragging in the editor's grid does: each moves down below what it now overlaps.
        const moved = d.widgets.filter((w) => touched.includes(w.id));
        for (const [i, a] of moved.entries()) for (const b of moved.slice(i + 1)) if (overlap(a.at, b.at)) no(`${a.title || a.id} and ${b.title || b.id} would overlap. Give them separate cells.`);
        const settled = [...moved];
        for (const w of reading(d.widgets.filter((w) => !touched.includes(w.id)))) {
          for (let hit = settled.filter((s) => overlap(s.at, w.at)); hit.length; hit = settled.filter((s) => overlap(s.at, w.at))) w.at = { ...w.at, y: Math.max(...hit.map((s) => s.at.y + s.at.h)) };
          settled.push(w);
        }
        parts.push(`layout of ${plural(moves.length, "widget")}`);
      }
      if (args.arrange != null && bool(args.arrange, "arrange")) {
        const order = args.order != null ? list(args.order, "order").map(widget) : [];
        const rest = reading(d.widgets).filter((w) => !order.includes(w));
        d.widgets = arrange([...order, ...rest]);
        touched = d.widgets.map((w) => w.id);
        parts.push("arranged every widget");
      }
      if (!parts.length) no("Nothing to change: pass name, description, refresh, layout or arrange.");
      summary = `updated ${parts.join(", ")}`;
      break;
    }
    case "add_widget": {
      const { w, placed, mapped } = widgetFrom(args.widget, null);
      if (placed) w.at = place(d.widgets, w.at.w, w.at.h);
      content.set(w.id, { mapped, switched: false });
      d.widgets.push(w);
      touched = [w.id];
      summary = `added ${label(w)}`;
      break;
    }
    case "update_widget": {
      const w = widget(args.widget);
      if (!isObj(args.changes) || !Object.keys(args.changes).length) no("changes holds the settings to change.");
      const { w: next, placed, mapped } = widgetFrom(args.changes, w);
      const switched = next.viz !== w.viz;
      if (["sql", "viz", "roles", ...MAPPING].some((k) => k in (args.changes as Obj))) content.set(w.id, { mapped: mapped || (!switched && !hints(next).length), switched });
      if (placed) next.at = place(d.widgets.filter((x) => x.id !== w.id), next.at.w, next.at.h);
      d.widgets = d.widgets.map((x) => (x.id === w.id ? next : x));
      touched = [w.id];
      summary = `changed ${Object.keys(args.changes).join(", ")} of ${label(next)}`;
      break;
    }
    case "remove_widget": {
      const w = widget(args.widget);
      d.widgets = d.widgets.filter((x) => x.id !== w.id);
      summary = `removed ${label(w)}`;
      break;
    }
    case "variables": {
      const parts: string[] = [];
      for (const key of list(args.remove ?? [], "remove")) {
        const v = findVar(d.variables, key) ?? no(`No variable ${String(key)}.`);
        d.variables = d.variables.filter((x) => x !== v);
        parts.push(`removed :${v.name}`);
      }
      for (const u of list(args.update ?? [], "update")) {
        if (!isObj(u)) no("update is a list of {variable, changes}.");
        const v = findVar(d.variables, u.variable) ?? no(`No variable ${String(u.variable)}.`);
        const next = varFrom(u.changes, v);
        d.variables = d.variables.map((x) => (x === v ? next : x));
        parts.push(`changed :${next.name}`);
      }
      for (const a of list(args.add ?? [], "add")) {
        const v = varFrom(a, null);
        d.variables.push(v);
        parts.push(`added :${v.name} (${v.type})`);
      }
      if (!parts.length) no("Nothing to change: pass add, update or remove.");
      summary = parts.join(", ");
      break;
    }
    default:
      no(`Unknown operation ${op}.`);
  }
  check(d, ctx.engine, ctx.production);
  const need = resolve(d, content, ctx);
  if (need) return need;
  return { dashboard: d, summary, widgets: touched, warnings: d.widgets.filter((w) => touched.includes(w.id)).flatMap(hints) };
}

function list(v: unknown, what: string): unknown[] {
  return Array.isArray(v) ? v : no(`${what} must be a list.`);
}

function refreshFrom(v: unknown, base: Dashboard["refresh"]): Dashboard["refresh"] {
  if (!isObj(v) || Object.keys(v).some((k) => k !== "live" && k !== "seconds")) no("refresh is {live, seconds}.");
  const o = v as Obj;
  return { live: o.live != null ? bool(o.live, "refresh.live") : base.live, seconds: o.seconds != null ? int(o.seconds, "refresh.seconds", 1, 86_400) : base.seconds };
}

/* Query inspection --------------------------------------------------------------------------------------------- */

/** What the editor shows after a run: each column's detected role, and every visualization that fits, best first, with the mapping the editor would start from. */
function inspect(r: Pick<DashResult, "columns" | "rows">, widget: unknown, sql: string) {
  const fields = detect(r);
  const recs = recommend(r, fields);
  const out: Obj = {
    columns: fields.map((f) => ({ name: f.name, type: f.dbType, role: f.role, kind: f.kind, nulls: f.nulls, distinct: f.distinct, alternatives: f.alternatives, doubt: f.doubt })),
    recommendations: recs.map((x) => {
      const m = mapFor(x.viz, fields, r) as Partial<Widget>;
      const mapping = Object.fromEntries(Object.entries(m).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length)));
      return { viz: x.viz, score: x.score, why: x.why, widget: { viz: x.viz, ...mapping, mapping: "auto", at: { w: SIZE[x.viz].w, h: SIZE[x.viz].h } } };
    }),
  };
  if (widget != null) {
    // The widget is checked against this query's result, so the previewed SQL stands in for its own.
    const { w } = widgetFrom(isObj(widget) && widget.sql == null ? { ...widget, sql } : widget, null);
    out.widgetCheck = misfit(w, r) ?? "This widget can draw the result.";
  }
  return out;
}

/** What a query binds: the dashboard's variables at the given values (their defaults otherwise). */
function bound(vars: unknown, values: unknown, sql: string, engine: Engine, purpose: string) {
  const vs = list(vars ?? [], "variables").map((v) => (isObj(v) && typeof v.id === "string" && typeof v.type === "string" ? (v as unknown as DashVar) : varFrom(v, null)));
  const given = (isObj(values) ? values : {}) as Obj;
  const vals: Values = Object.fromEntries(vs.map((v) => [v.name, given[v.name] != null ? String(given[v.name]) : v.default]));
  const extra = purpose === "options" && refs(sql, engine).includes("search") ? [{ name: "search", kind: "text" as const, value: given.search != null ? String(given.search) : "" }] : [];
  const b = bind(vs, vals, sql, engine, extra);
  if (b.unknown.length) no(`The query uses ${b.unknown.map((n) => `:${n}`).join(", ")}, which no variable answers to (or a date range value is not valid).`);
  if (b.missing.length) no(`Required variable${b.missing.length > 1 ? "s" : ""} ${b.missing.map((v) => v.name).join(", ")} ha${b.missing.length > 1 ? "ve" : "s"} no value: pass values.`);
  return b.params;
}

/* The backend's requests ---------------------------------------------------------------------------------------- */

interface Request {
  id: string;
  op: "apply" | "inspect" | "bind";
  payload: Obj;
}

function answer(req: Request): unknown {
  const p = req.payload;
  switch (req.op) {
    case "apply":
      return apply(String(p.op), (p.dashboard as Dashboard) ?? null, (p.args as Obj) ?? {}, p.ctx as unknown as Ctx);
    case "inspect":
      return inspect(p.result as DashResult, p.widget, String(p.sql ?? ""));
    case "bind":
      return bound(p.variables, p.values, String(p.sql), p.engine as Engine, String(p.purpose));
  }
}

if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window)
  void listen<Request>("dash-agent", ({ payload: req }) => {
    let reply: { ok: boolean; value: unknown };
    try {
      reply = { ok: true, value: answer(req) };
    } catch (e) {
      reply = { ok: false, value: e instanceof Refused ? e.message : `Loupe could not apply this: ${String(e)}` };
    }
    void invoke("dash_agent_reply", { id: req.id, ok: reply.ok, value: reply.value });
  });
