// What a result holds, and what to draw it as. Each column's role starts from the type the server reported (the
// result metadata), and only then looks at the values: to tell an identifier from a measure, to notice text that holds
// ISO dates, and to count NULLs. A name never decides a type: `created_at` is a time only when the server says so.
// The user can read any column differently (widget.roles); those overrides win everywhere.
import type { DashResult, ResultColumn } from "../data/api";
import { dec, timeVal } from "./format";
import { VIZ, type Role, type Viz, type Widget } from "./model";

export interface Field {
  name: string;
  /** The server's spelling: "numeric(10,1)", "timestamp with time zone", "DATETIME". */
  dbType: string;
  category: ResultColumn["category"];
  /** What Loupe uses the column as (an override wins). */
  role: Role;
  /** What it was detected as, before any override. */
  detected: Role;
  /** A short human label for the column's type. */
  kind: string;
  nulls: number;
  /** Distinct non-NULL values among the rows inspected. */
  distinct: number;
  /** Detected roles a user may reasonably prefer, best first (offered as overrides). */
  alternatives: Role[];
  /** Why the detection may be wrong, when it may. */
  doubt: string | null;
  /** Times: every value falls on midnight (one per day or coarser). */
  daily: boolean;
  zoned: boolean;
}

/** Rows looked at for value inspection: enough to judge, cheap on a 10,000-row result. */
const INSPECT = 2000;
const ISO = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?\s?(Z|[+-]\d{2}(:?\d{2})?)?$/;
const MIDNIGHT = /^\d{4}-\d{2}-\d{2}([ T]00:00(:00(\.0+)?)?)?\s?(Z|[+-]\d{2}(:?\d{2})?)?$/;
const ID_NAME = /^(id|uuid|guid)$|_(id|uuid|key)$|^(id|uuid)_|[a-z]Id$/;

function kindOf(c: ResultColumn): string {
  const t = c.type.toLowerCase();
  switch (c.category) {
    case "int":
      return "Integer";
    case "num":
    case "money":
      return "Decimal";
    case "date":
      return "Date";
    case "time":
      return /time zone|tz/.test(t) ? "Timestamp (zoned)" : /^time\b/.test(t) && !/stamp/.test(t) ? "Time of day" : "Timestamp";
    case "bool":
      return "Boolean";
    case "json":
      return "JSON";
    case "array":
      return "Array";
    case "uuid":
      return "UUID";
    case "enum":
      return "Enum";
    case "text":
      return "Text";
    default:
      return c.type || "Other";
  }
}

function detectedRole(c: ResultColumn): Role {
  switch (c.category) {
    case "int":
    case "num":
    case "money":
      return "num";
    case "date":
      return "time";
    case "time":
      // A time of day (no date) cannot be placed on a calendar axis.
      return /^time\b/i.test(c.type) && !/stamp/i.test(c.type) ? "cat" : "time";
    case "bool":
      return "bool";
    case "json":
    case "array":
      return "json";
    case "uuid":
      return "id";
    default:
      return "cat";
  }
}

const cache = new WeakMap<object, Field[]>();

/** The result's columns, profiled. Cached per result; overrides applied on top. */
export function detect(r: Pick<DashResult, "columns" | "rows">, roles: Widget["roles"] = {}): Field[] {
  let base = cache.get(r);
  if (!base) {
    base = r.columns.map((c, i) => profile(c, i, r.rows));
    cache.set(r, base);
  }
  return base.map((f) => (roles[f.name] && roles[f.name] !== f.role ? { ...f, role: roles[f.name] } : f));
}

function profile(c: ResultColumn, i: number, rows: unknown[][]): Field {
  let nulls = 0;
  let isoText = 0;
  let midnight = 0;
  let zoned = false;
  let numText = 0;
  const seen = new Set<string>();
  const n = Math.min(rows.length, INSPECT);
  for (let k = 0; k < n; k++) {
    const v = rows[k][i];
    if (v == null) {
      nulls++;
      continue;
    }
    const s = typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v);
    if (seen.size < 5000) seen.add(s);
    if (typeof v === "string") {
      if (ISO.test(v.trim())) {
        isoText++;
        if (MIDNIGHT.test(v.trim())) midnight++;
        zoned ||= !!timeVal(v)?.zoned;
      } else if (dec(v)) numText++;
    }
  }
  const filled = n - nulls;
  let role = detectedRole(c);
  const alternatives: Role[] = [];
  let doubt: string | null = null;
  const unique = filled > 1 && seen.size === filled;
  if (role === "num" && c.category === "int" && ID_NAME.test(c.name) && (unique || filled <= 1)) {
    // An integer key: counting or summing it means nothing, but it can label rows.
    role = "id";
    alternatives.push("num", "cat");
  } else if (role === "num") {
    alternatives.push("cat");
    if (c.category === "int" && filled && seen.size <= 2 && [...seen].every((s) => s === "0" || s === "1")) {
      doubt = "Only 0 and 1: possibly a yes/no column.";
      alternatives.unshift("bool");
    } else if (c.category === "int" && /year/i.test(c.name)) doubt = "Holds years: read it as a category to label bars instead of summing.";
  } else if (role === "cat" && (c.category === "text" || c.category === "other") && filled && isoText === filled) {
    doubt = "Text that holds ISO dates: read it as time for a time axis.";
    alternatives.push("time");
  } else if (role === "cat" && filled && numText === filled && c.category !== "enum") {
    doubt = "Text that holds numbers: read it as a number to chart it.";
    alternatives.push("num");
  } else if (role === "time") alternatives.push("cat");
  else if (role === "cat") alternatives.push("id");
  else if (role === "bool") alternatives.push("cat");
  else if (role === "id") alternatives.push("cat");
  return {
    name: c.name,
    dbType: c.type,
    category: c.category,
    role,
    detected: role,
    kind: kindOf(c),
    nulls,
    distinct: seen.size,
    alternatives,
    doubt,
    daily: filled > 0 && midnight === filled,
    zoned,
  };
}

export const ROLE_LABEL: Record<Role, string> = { num: "Number", time: "Time", cat: "Category", bool: "Boolean", id: "Identifier", json: "JSON" };

/* Recommendations ------------------------------------------------------------------------------------------------ */

export interface Pools {
  nums: string[];
  times: string[];
  /** Categories, yes/no columns and identifiers, in that order of preference. */
  cats: string[];
  rows: number;
}

export function pools(fields: Field[], rows: number): Pools {
  const of = (r: Role) => fields.filter((f) => f.role === r).map((f) => f.name);
  return { nums: of("num"), times: of("time"), cats: [...of("cat"), ...of("bool"), ...of("id")], rows };
}

/** Why a visualization cannot show this result at all, or null when it can. */
export function unfit(viz: Viz, p: Pools): string | null {
  const need = (ok: boolean, why: string) => (ok ? null : why);
  const dims = p.cats.length + p.times.length;
  switch (viz) {
    case "table":
    case "text":
      return null;
    case "kpi":
    case "gauge":
      return need(p.nums.length > 0, "Needs a number column.");
    case "line":
    case "area":
    case "bar":
    case "waterfall":
      return need(p.nums.length > 0, "Needs a number column.") ?? need(dims > 0, "Needs a time or category column for the axis.");
    case "combo":
      return need(p.nums.length > 1, "Needs two number columns: one for the bars, one for the line.") ?? need(dims > 0, "Needs a time or category column for the axis.");
    case "calendar":
      return need(p.times.length > 0, "Needs a date or timestamp column.") ?? need(p.nums.length > 0, "Needs a number column.");
    case "heatmap":
      return need(p.nums.length > 0, "Needs a number column.") ?? need(dims > 1, "Needs two columns to cross: categories or times.");
    case "donut":
    case "funnel":
    case "treemap":
      return need(p.nums.length > 0, "Needs a number column.") ?? need(dims > 0, "Needs a label column.");
    case "histogram":
    case "boxplot":
      return need(p.nums.length > 0, "Needs a number column.") ?? need(p.rows > 1, "Needs more than one row.");
    case "scatter":
      return need(p.nums.length > 1, "Needs two number columns.");
  }
}

const descending = (r: Pick<DashResult, "columns" | "rows">, col: string) => {
  const i = r.columns.findIndex((c) => c.name === col);
  let prev = Infinity;
  for (const row of r.rows) {
    const n = Number(row[i]);
    if (!Number.isFinite(n) || n > prev) return false;
    prev = n;
  }
  return r.rows.length > 1;
};
const hasNegative = (r: Pick<DashResult, "columns" | "rows">, col: string) => {
  const i = r.columns.findIndex((c) => c.name === col);
  return r.rows.some((row) => Number(row[i]) < 0);
};
const magnitude = (r: Pick<DashResult, "columns" | "rows">, col: string) => {
  const i = r.columns.findIndex((c) => c.name === col);
  return r.rows.reduce((m, row) => Math.max(m, Math.abs(Number(row[i]) || 0)), 0);
};

/** A first mapping for a visualization from what the result holds. */
export function mapFor(viz: Viz, fields: Field[], r: Pick<DashResult, "columns" | "rows">): Partial<Widget> {
  const p = pools(fields, r.rows.length);
  // Missing columns stay unset (never `undefined` inside a list): the widget then explains what to choose.
  const n0 = p.nums[0] as string;
  const n1 = p.nums[1] as string;
  const one = (n: string | undefined) => (n ? [n] : []);
  const axis = p.times[0] ?? p.cats[0] ?? null;
  const clean = { x: null, y: [], group: null, compare: null, y2: [], stacked: false, horizontal: false, sort: "none" as const, top: null };
  const lab = p.cats[0] ?? p.times[0] ?? null;
  // A column worth splitting series by: a handful of distinct values (status, method), never an order number.
  const distinct = (n: string) => fields.find((f) => f.name === n)?.distinct ?? 0;
  const splitter = (exclude: string | null) => p.cats.find((c) => c !== exclude && distinct(c) >= 2 && distinct(c) <= 12 && distinct(c) * 2 <= r.rows.length) ?? null;
  switch (viz) {
    case "kpi":
      return { ...clean, y: one(n0), compare: r.rows.length === 1 ? (n1 ?? null) : null, x: r.rows.length > 1 ? (p.times[0] ?? null) : null };
    case "gauge":
      return { ...clean, y: one(n0), compare: n1 ?? null };
    case "line":
    case "area": {
      const by = p.nums.length === 1 && p.times[0] ? splitter(null) : null;
      return { ...clean, x: axis, y: by ? one(n0) : p.nums.filter((n) => n !== axis).slice(0, 4), group: by, stacked: viz === "area" && !!by };
    }
    case "combo":
      return { ...clean, x: axis, y: one(n0), y2: one(n1), dualAxis: !!n1 && (magnitude(r, n0) > 8 * magnitude(r, n1) || magnitude(r, n1) > 8 * magnitude(r, n0)) };
    case "calendar":
      return { ...clean, x: p.times[0] ?? null, y: one(n0) };
    case "bar": {
      const one1 = p.nums.length === 1;
      // One number and two dimensions: stacked bars, the second dimension (a few values) as the series.
      const byTime = one1 && p.times[0] ? splitter(null) : null;
      const byCat = one1 && !byTime && p.cats[0] ? splitter(p.cats[0]) : null;
      const [x, split] = byTime ? [p.times[0], byTime] : byCat ? [p.cats[0], byCat] : [lab, null];
      const time = !!x && p.times.includes(x);
      return { ...clean, x, y: split ? one(n0) : p.nums.slice(0, 4), group: split, stacked: !!split, horizontal: !time && !split && r.rows.length > 12, sort: time || split ? "none" : "value-desc" };
    }
    case "waterfall":
      return { ...clean, x: axis, y: one(n0) };
    case "heatmap": {
      // The two dimensions with the fewest distinct values cross best.
      const dims = [...p.cats, ...p.times].sort((a, b) => distinct(a) - distinct(b));
      return { ...clean, x: dims[1] ?? dims[0] ?? null, group: dims[1] ? dims[0] : null, y: one(n0) };
    }
    case "donut":
      return { ...clean, x: lab, y: one(n0), sort: "value-desc", top: r.rows.length > 8 ? 7 : null };
    case "funnel":
      return { ...clean, x: lab, y: one(n0) };
    case "treemap":
      return { ...clean, x: p.cats[p.cats.length > 1 ? 1 : 0] ?? p.times[0] ?? null, group: p.cats.length > 1 ? (splitter(p.cats[1]) ?? p.cats[0]) : null, y: one(n0) };
    case "histogram":
      return { ...clean, y: one(n0), bins: null };
    case "boxplot":
      return { ...clean, y: one(n0), x: p.cats.find((c) => distinct(c) <= 30) ?? null };
    case "scatter":
      return { ...clean, x: n0 ?? null, y: one(n1) };
    default:
      return clean;
  }
}

/**
 * The widget drawn as another visualization: a mapping made for that chart (its options too: order, stacking, axes),
 * keeping the number the user chose and their axis column where they play the same part in the new chart.
 */
export function switchViz(w: Widget, viz: Viz, r: Pick<DashResult, "columns" | "rows">): Widget {
  const fields = detect(r, w.roles);
  const role = (n: string | null) => fields.find((f) => f.name === n)?.role;
  const fresh = mapFor(viz, fields, r);
  const next = { ...w, viz, ...fresh } as Widget;
  if (w.mapping !== "manual" || viz === "table") return next;
  const measure = w.y[0];
  if (measure && role(measure) === "num" && viz !== "scatter" && next.y.length && measure !== next.x) next.y = [measure, ...next.y.filter((n) => n !== measure)].slice(0, Math.max(1, next.y.length));
  if (w.x && fresh.x && w.x !== fresh.group && role(w.x) === role(fresh.x) && !next.y.includes(w.x)) next.x = w.x;
  if (viz === "combo") {
    next.y2 = next.y2.filter((n) => !next.y.includes(n));
    if (!next.y2.length) {
      const other = fields.find((f) => f.role === "num" && !next.y.includes(f.name) && f.name !== next.x);
      if (other) next.y2 = [other.name];
    }
  }
  return next;
}

export interface Rec {
  viz: Viz;
  score: number;
  why: string;
}

/** Every visualization that can show the result, best first. The first is the recommendation. */
export function recommend(r: Pick<DashResult, "columns" | "rows">, fields: Field[]): Rec[] {
  const p = pools(fields, r.rows.length);
  const rows = r.rows.length;
  const out: Rec[] = [];
  const add = (viz: Viz, score: number, why: string) => !unfit(viz, p) && out.push({ viz, score, why });
  const n = p.nums.length;
  const timeF = fields.find((f) => f.role === "time");
  const cat0 = fields.find((f) => f.name === p.cats[0]);
  if (rows === 1 && n) {
    add("kpi", 100, n > 1 ? "One row: a headline number, compared with the second number." : "One row with one number.");
    add("gauge", n > 1 ? 70 : 40, n > 1 ? "Progress of the first number toward the second." : "Progress toward a target you set.");
  }
  if (timeF && n) {
    const by = mapFor("line", fields, r).group;
    const series = by ? ` split by ${by}` : n > 1 ? ` for ${n} numbers` : "";
    add("line", 90, `A time column and numbers: a trend over ${timeF.name}${series}.`);
    add("area", 72, "The same trend, with the volume filled.");
    add("bar", 62, "One bar per period.");
    add("combo", n > 1 ? 74 : 0, "Bars for one number, a line for another.");
    add("calendar", timeF.daily && n === 1 && !p.cats.length && rows > 20 ? 82 : 30, timeF.daily ? "One value per day on a calendar." : "Values per day on a calendar.");
    add("kpi", 45, "The latest value with its trend.");
    add("waterfall", 25, "Period-to-period changes adding up.");
    add("heatmap", p.cats.length ? 50 : 0, `${timeF.name} across ${p.cats[0]}.`);
  }
  if (!timeF && p.cats.length && n) {
    const few = rows <= 8;
    add("bar", few ? 85 : 92, `${p.cats[0]} with ${n === 1 ? p.nums[0] : `${n} numbers`}: compare across categories.`);
    if (n === 1) {
      add("donut", few && !hasNegative(r, p.nums[0]) ? 90 : 35, "A few categories as shares of the total.");
      add("funnel", descending(r, p.nums[0]) && rows <= 12 ? 84 : 30, "Values that fall stage by stage.");
      add("waterfall", hasNegative(r, p.nums[0]) ? 80 : 30, "Positive and negative changes adding up.");
      add("treemap", p.cats.length > 1 ? 76 : rows > 12 ? 70 : 40, p.cats.length > 1 ? `${p.cats[1]} grouped by ${p.cats[0]}.` : "Many categories sized by value.");
      add("heatmap", p.cats.length > 1 ? 86 : 0, `${p.cats[0]} by ${p.cats[1]}.`);
      if (cat0 && cat0.distinct * 3 <= rows) add("boxplot", 70, `The spread of ${p.nums[0]} within each ${p.cats[0]}.`);
    }
    if (n > 1) add("combo", 55, "Bars for one number, a line for another.");
    add("line", 35, "A line across the categories.");
  }
  if (!timeF && rows > 1 && n) {
    if (n > 1) add("scatter", p.cats.length ? 60 : 88, `How ${p.nums[0]} and ${p.nums[1]} relate, row by row.`);
    add("histogram", !p.cats.length ? (n === 1 ? 90 : 75) : 45, `How the values of ${p.nums[0]} spread.`);
    add("boxplot", !p.cats.length ? 55 : 40, "Median, quartiles and outliers.");
  }
  add("table", n ? 10 : 100, n ? "Every row, exactly." : "Nothing to chart: show the rows.");
  const best = new Map<Viz, Rec>();
  for (const x of out) if (x.score > 0 && (!best.has(x.viz) || best.get(x.viz)!.score < x.score)) best.set(x.viz, x);
  return [...best.values()].sort((a, b) => b.score - a.score || VIZ.findIndex((v) => v.id === a.viz) - VIZ.findIndex((v) => v.id === b.viz));
}

/** The columns a widget's mapping refers to. */
export const usedColumns = (w: Widget) => [w.x, w.group, w.compare, ...w.y, ...w.y2].filter((n): n is string => !!n);

/**
 * A result arrived for a widget. Auto mappings follow it (best visualization, fresh mapping); manual ones keep every
 * choice that still exists and only fill what the new result took away. Returns the widget and what changed, in words.
 */
export function follow(w: Widget, r: Pick<DashResult, "columns" | "rows">): { w: Widget; changed: string | null } {
  if (w.viz === "text") return { w, changed: null };
  const fields = detect(r, w.roles);
  const names = new Set(fields.map((f) => f.name));
  const roles = Object.fromEntries(Object.entries(w.roles).filter(([k]) => names.has(k)));
  if (w.mapping === "auto") {
    const viz = recommend(r, fields)[0]?.viz ?? "table";
    const next = { ...w, roles, viz, ...mapFor(viz, fields, r) } as Widget;
    return { w: next, changed: null };
  }
  const gone = usedColumns(w).filter((n) => !names.has(n));
  if (!gone.length) return { w: { ...w, roles }, changed: null };
  const fresh = mapFor(w.viz, fields, r);
  const keep = (n: string | null) => (n && names.has(n) ? n : null);
  const next: Widget = {
    ...w,
    roles,
    x: keep(w.x) ?? (w.x ? (fresh.x ?? null) : null),
    group: keep(w.group),
    compare: keep(w.compare),
    y: w.y.filter((n) => names.has(n)).length ? w.y.filter((n) => names.has(n)) : (fresh.y ?? []),
    y2: w.y2.filter((n) => names.has(n)).length || !w.y2.length ? w.y2.filter((n) => names.has(n)) : (fresh.y2 ?? []),
  };
  const now = usedColumns(next).filter((n) => !usedColumns(w).includes(n));
  return { w: next, changed: `${gone.join(", ")} ${gone.length === 1 ? "is" : "are"} no longer in the result${now.length ? `; using ${now.join(", ")} instead` : ""}. Everything else you chose is kept.` };
}
