// From a result to what a visualization draws: whether the mapping fits the result, and the series, bins, boxes and
// cells a chart plots (NULLs, duplicate x values, groups, sorting and top-N handled here, never by the chart library).
import type { DashResult } from "../data/api";
import { detect } from "./detect";
import { approx, dec, decAdd, decCmp, timeVal, utcLabels, type Dec } from "./format";
import { aggWord, type Agg, type Role, type Widget } from "./model";

/** A column's role in this widget: detected from the result, or as the widget reads it. */
export const roleIn = (w: Pick<Widget, "roles">, r: Pick<DashResult, "columns" | "rows">, name: string | null): Role | null => (name ? (detect(r, w.roles).find((f) => f.name === name)?.role ?? null) : null);

const NEEDS_X: Partial<Record<Widget["viz"], string>> = {
  line: "Choose the column for the x axis.",
  area: "Choose the column for the x axis.",
  bar: "Choose the column for the categories.",
  combo: "Choose the column for the x axis.",
  waterfall: "Choose the column that names each step.",
  donut: "Choose the column that labels the slices.",
  funnel: "Choose the column that names the stages.",
  treemap: "Choose the column that labels the tiles.",
  heatmap: "Choose the column for the heatmap's columns.",
  calendar: "Choose the date column.",
  scatter: "Choose the number for the x axis.",
};

/** Why a visualization cannot draw this result with this mapping, or null when it can. */
export function misfit(w: Widget, r: Pick<DashResult, "columns" | "rows">): string | null {
  const has = (n: string | null) => !!n && r.columns.some((c) => c.name === n);
  const role = (n: string | null) => roleIn(w, r, n);
  if (w.viz === "table" || w.viz === "text") return null;
  // A chosen column the result no longer has (renamed in the SQL) is named, not just "choose one".
  const gone = [...w.y, ...(w.viz === "combo" ? w.y2 : []), w.x, w.group, w.compare].find((n) => n && !has(n));
  if (gone) return `The result has no column ${gone}: choose another in the widget's settings.`;
  const ys = w.viz === "combo" ? [...w.y, ...w.y2] : w.y.slice(0, w.viz === "line" || w.viz === "area" || w.viz === "bar" ? 99 : 1);
  if (!ys.length) return w.viz === "kpi" || w.viz === "gauge" ? "Choose the column that holds the number." : "Choose a value column.";
  const notNum = ys.find((y) => role(y) !== "num");
  if (notNum && w.viz !== "heatmap") return `${notNum} is not read as a number. Choose a number column, or set ${notNum} to be read as Number under Query › Result columns.`;
  if (w.viz === "gauge" && !has(w.compare) && w.goal == null) return "Set a target: a column that holds it, or a fixed number.";
  if (w.viz === "kpi" || w.viz === "gauge" || w.viz === "histogram" || w.viz === "boxplot") return null;
  if (!has(w.x)) return NEEDS_X[w.viz] ?? "Choose an x column.";
  if (w.viz === "scatter" && role(w.x) !== "num") return `${w.x} is not a number column: a scatter plot needs numbers on both axes.`;
  if (w.viz === "calendar" && role(w.x) !== "time") return `${w.x} is not a date or timestamp: a calendar needs one.`;
  if (w.viz === "heatmap" && !has(w.group)) return "Choose a column for the heatmap's rows.";
  return null;
}

/* KPI change ----------------------------------------------------------------------------------------------------- */

/**
 * A KPI against what it is compared with. `none`: nothing to compare (no value, or no comparison chosen).
 * `unavailable`: a comparison is expected but its value is NULL or not a number. Otherwise the exact difference as
 * decimal text, its sign, and the change in percent of the baseline: null when the baseline is 0 (no percentage of
 * nothing). `tone` reads the change by what the metric means: up is good unless lower is better; no change is flat.
 */
export type Change = { kind: "none" } | { kind: "unavailable" } | { kind: "change"; delta: string; sign: -1 | 0 | 1; pct: number | null; tone: "good" | "bad" | "flat" };

const decString = (d: Dec): string => {
  const s = (d.int < 0n ? -d.int : d.int).toString().padStart(d.scale + 1, "0");
  return `${d.int < 0n ? "-" : ""}${d.scale ? `${s.slice(0, -d.scale)}.${s.slice(-d.scale)}` : s}`;
};

export function kpiChange(value: unknown, before: unknown, expected: boolean, lowerIsBetter: boolean): Change {
  const a = dec(value);
  if (!a || !expected) return { kind: "none" };
  const b = dec(before);
  if (!b) return { kind: "unavailable" };
  const d = decAdd(a, { int: -b.int, scale: b.scale });
  const sign = d.int === 0n ? 0 : d.int > 0n ? 1 : -1;
  const bn = approx(before)!.n;
  const pct = bn === 0 ? null : (approx(decString(d))!.n / Math.abs(bn)) * 100;
  // A change too small to show as a percentage (0.0%) is flat, not good or bad.
  const tone = sign === 0 || (pct != null && Math.abs(pct) < 0.05) ? "flat" : sign > 0 !== lowerIsBetter ? "good" : "bad";
  return { kind: "change", delta: decString(d), sign, pct, tone };
}

/* Series --------------------------------------------------------------------------------------------------------- */

export interface Point {
  /** For drawing. */
  n: number | null;
  /** For reading: the exact value (null when only an approximation exists, e.g. an average). */
  exact: string | null;
  /** Rows combined into this point. */
  rows: number;
}

export interface Shaped {
  axis: "time" | "category" | "value";
  /** Category labels, or time positions (ms), or numbers. */
  xs: (string | number)[];
  /** The raw x values, for tooltips (time: as stored). */
  rawX: unknown[];
  series: { name: string; points: Point[] }[];
  zoned: boolean;
  /** Plain sentences on what was left out or rounded. */
  notes: string[];
}

const exactText = (d: Dec) => {
  const neg = d.int < 0n;
  const s = (neg ? -d.int : d.int).toString().padStart(d.scale + 1, "0");
  const t = d.scale ? `${s.slice(0, s.length - d.scale)}.${s.slice(s.length - d.scale)}` : s;
  return neg ? `-${t}` : t;
};

/** Combine the values of one point. Exact where the arithmetic is exact (sum, min, max, count, first). */
function combine(values: unknown[], agg: Agg): Point {
  const ds = values.map(dec).filter((d): d is Dec => d !== null);
  if (agg === "count") return { n: values.length, exact: String(values.length), rows: values.length };
  if (!ds.length) return { n: null, exact: null, rows: values.length };
  let out: Dec;
  switch (agg) {
    case "first":
      out = ds[0];
      break;
    case "min":
      out = ds.reduce((a, b) => (decCmp(a, b) <= 0 ? a : b));
      break;
    case "max":
      out = ds.reduce((a, b) => (decCmp(a, b) >= 0 ? a : b));
      break;
    case "avg": {
      const s = ds.reduce(decAdd);
      const n = Number(exactText(s)) / ds.length;
      return { n, exact: ds.length === 1 ? exactText(ds[0]) : null, rows: values.length };
    }
    default:
      out = ds.reduce(decAdd);
  }
  const t = exactText(out);
  return { n: approx(t)?.n ?? null, exact: t, rows: values.length };
}

const OTHER = "Other";

export function shape(w: Widget, r: DashResult): Shaped {
  const idx = (n: string | null) => (n ? r.columns.findIndex((c) => c.name === n) : -1);
  const xi = idx(w.x);
  const gi = idx(w.group);
  const ys = (w.viz === "combo" ? [...w.y, ...w.y2] : w.y).map(idx).filter((i) => i >= 0);
  const notes: string[] = [];
  // A scatter plots every row: two rows with the same x are two points, never one combined value.
  if (w.viz === "scatter") {
    const rows = r.rows.filter((row) => dec(row[xi]) !== null);
    const skipped = r.rows.length - rows.length;
    if (skipped) notes.push(`${skipped} ${skipped === 1 ? "row has" : "rows have"} no number in ${w.x} and ${skipped === 1 ? "is" : "are"} not drawn.`);
    if (rows.some((row) => [xi, ...ys].some((i) => approx(row[i])?.lossy))) notes.push("Some values have more digits than a chart can draw exactly; tooltips show them in full.");
    const point = (v: unknown): Point => {
      const d = dec(v);
      return { n: approx(v)?.n ?? null, exact: d ? exactText(d) : null, rows: 1 };
    };
    return { axis: "value", xs: rows.map((row) => approx(row[xi])!.n), rawX: rows.map((row) => row[xi]), series: ys.map((i) => ({ name: r.columns[i].name, points: rows.map((row) => point(row[i])) })), zoned: false, notes };
  }
  const xRole = roleIn(w, r, w.x);
  // A time axis for lines and areas; bars (and a combo's bars) need one slot per value, so they stay categories.
  const axis: "time" | "category" = xRole === "time" && (w.viz === "line" || w.viz === "area") ? "time" : "category";
  let zoned = false;

  // One key per x (time: its position; categories: the text, NULL as its own key).
  const keyOf = (v: unknown): string | null => {
    if (axis === "time") {
      const t = timeVal(v);
      if (!t) return null;
      zoned ||= t.zoned;
      return String(t.ms);
    }
    return v == null ? "∅" : typeof v === "string" ? v : JSON.stringify(v);
  };
  const order: string[] = [];
  const firstRaw = new Map<string, unknown>();
  // series name → x key → values
  const buckets = new Map<string, Map<string, unknown[]>>();
  let skipped = 0;
  for (const row of r.rows) {
    const k = keyOf(row[xi]);
    if (k === null) {
      skipped++;
      continue;
    }
    if (!firstRaw.has(k)) {
      firstRaw.set(k, row[xi]);
      order.push(k);
    }
    const names = gi >= 0 ? [row[gi] == null ? "NULL" : String(row[gi])] : ys.map((i) => r.columns[i].name);
    names.forEach((name, j) => {
      const yi = gi >= 0 ? ys[0] : ys[j];
      if (!buckets.has(name)) buckets.set(name, new Map());
      const b = buckets.get(name)!;
      if (!b.has(k)) b.set(k, []);
      b.get(k)!.push(row[yi]);
    });
  }
  if (skipped) notes.push(`${skipped} ${skipped === 1 ? "row has" : "rows have"} no readable time in ${w.x} and ${skipped === 1 ? "is" : "are"} not drawn.`);

  let keys = order;
  if (axis === "time") keys = [...order].sort((a, b) => Number(a) - Number(b));
  let series = [...buckets].map(([name, b]) => ({ name, points: keys.map((k) => (b.has(k) ? combine(b.get(k)!, w.agg) : { n: null, exact: null, rows: 0 })) }));
  const dupes = [...buckets.values()].some((b) => [...b.values()].some((v) => v.length > 1));
  if (dupes && w.agg !== "first") notes.push(`Rows with the same ${w.x}${gi >= 0 ? ` and ${w.group}` : ""} are combined (${aggWord(w.agg)}).`);

  // Categories: sort and top-N on the first series' totals — only where order is the user's choice. A waterfall's
  // steps and a funnel's stages keep the query's order (a funnel sorts in the chart when asked).
  if (axis === "category" && (w.viz === "bar" || w.viz === "donut")) {
    const total = (i: number) => series.reduce((s, x) => s + (x.points[i].n ?? 0), 0);
    let ix = keys.map((_, i) => i);
    if (w.sort === "x") ix.sort((a, b) => keys[a].localeCompare(keys[b], undefined, { numeric: true }));
    else if (w.sort === "value-desc") ix.sort((a, b) => total(b) - total(a));
    else if (w.sort === "value-asc") ix.sort((a, b) => total(a) - total(b));
    if (w.top && ix.length > w.top) {
      const rest = ix.slice(w.top);
      ix = ix.slice(0, w.top);
      if (w.viz === "donut") {
        series = series.map((s) => ({ ...s, points: [...ix.map((i) => s.points[i]), combine(rest.flatMap((i) => (s.points[i].exact != null ? [s.points[i].exact] : [])), "sum")] }));
        keys = [...ix.map((i) => keys[i]), OTHER];
        firstRaw.set(OTHER, OTHER);
        notes.push(`${rest.length} smaller ${rest.length === 1 ? "slice is" : "slices are"} combined as Other.`);
        return out();
      }
      notes.push(`Showing the first ${w.top} of ${keys.length} ${w.x} values.`);
    }
    series = series.map((s) => ({ ...s, points: ix.map((i) => s.points[i]) }));
    keys = ix.map((i) => keys[i]);
  }
  if (series.length > 12) notes.push(`${series.length} series: only the first 12 are drawn.`);
  series = series.slice(0, 12);
  const lossy = r.rows.some((row) => ys.some((i) => approx(row[i])?.lossy));
  if (lossy) notes.push("Some values have more digits than a chart can draw exactly; tooltips show them in full.");
  return out();

  function out(): Shaped {
    return {
      axis,
      xs: keys.map((k) => (axis === "category" ? (k === "∅" ? "NULL" : k) : Number(k))),
      rawX: keys.map((k) => firstRaw.get(k)),
      series,
      zoned,
      notes,
    };
  }
}

/** Heatmap cells: x by y, each value combined with the widget's aggregation. */
export function cells(w: Widget, r: DashResult) {
  const xi = r.columns.findIndex((c) => c.name === w.x);
  const yi = r.columns.findIndex((c) => c.name === w.group);
  const vi = r.columns.findIndex((c) => c.name === w.y[0]);
  const label = (v: unknown) => (v == null ? "NULL" : typeof v === "string" ? v : JSON.stringify(v));
  const xs: string[] = [];
  const ys: string[] = [];
  const m = new Map<string, unknown[]>();
  for (const row of r.rows) {
    const x = label(row[xi]);
    const y = label(row[yi]);
    if (!xs.includes(x)) xs.push(x);
    if (!ys.includes(y)) ys.push(y);
    const k = `${x}\u0000${y}`;
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(row[vi]);
  }
  const byNum = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
  if (roleIn(w, r, w.x) !== "cat") xs.sort(byNum);
  if (roleIn(w, r, w.group) !== "cat") ys.sort(byNum);
  const data = [...m].map(([k, vs]) => {
    const [x, y] = k.split("\u0000");
    return { x: xs.indexOf(x), y: ys.indexOf(y), p: combine(vs, w.agg) };
  });
  return { xs, ys, data };
}

/* Distributions, calendars, hierarchies --------------------------------------------------------------------------- */

/** The numbers of one column as doubles (for geometry), and how many rows held none. */
function numbers(r: DashResult, col: string | null) {
  const i = r.columns.findIndex((c) => c.name === col);
  const vals: number[] = [];
  let lossy = false;
  for (const row of r.rows) {
    const a = approx(row[i]);
    if (!a) continue;
    vals.push(a.n);
    lossy ||= a.lossy;
  }
  return { vals, missing: r.rows.length - vals.length, lossy };
}

const missingNote = (n: number, col: string | null) => (n ? `${n} ${n === 1 ? "row has" : "rows have"} no number in ${col} and ${n === 1 ? "is" : "are"} not drawn.` : null);

/** A round step near `raw`: 1, 2, 2.5 or 5 times a power of ten. */
function niceStep(raw: number) {
  if (!(raw > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(raw));
  return p * ([1, 2, 2.5, 5, 10].find((m) => m * p >= raw) ?? 10);
}

function quantile(sorted: number[], q: number) {
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (at - lo);
}

export interface Bins {
  /** Bin i spans [edges[i], edges[i+1]); the last one includes its upper edge. */
  edges: number[];
  counts: number[];
  /** Integer bins of width 1: labelled by their value, not a range. */
  unit: boolean;
  /** A long tail: values from here up are counted in the last bin (its label reads "and above"). */
  tail: number | null;
  notes: string[];
}

/** A histogram's bins: round edges; integers that span few values get one bin each. */
export function bins(w: Widget, r: DashResult): Bins {
  const { vals, missing, lossy } = numbers(r, w.y[0]);
  const notes = [missingNote(missing, w.y[0])].filter((n): n is string => !!n);
  if (lossy) notes.push("Some values have more digits than a chart can hold exactly; they are binned by their nearest value.");
  if (!vals.length) return { edges: [], counts: [], unit: false, tail: null, notes };
  const sorted = [...vals].sort((a, b) => a - b);
  const min = sorted[0];
  const top = sorted[sorted.length - 1];
  // A few far values would leave every bin but the first few empty: the range ends at the 99th percentile and the
  // rest share an "and above" bin, said in a note.
  const p99 = quantile(sorted, 0.99);
  const tail = !w.bins && sorted.length >= 50 && p99 > min && top - p99 > 2 * (p99 - min) ? p99 : null;
  const max = tail ?? top;
  const integer = sorted.every(Number.isInteger);
  let step: number;
  let unit = false;
  if (w.bins) step = niceStep((max - min) / w.bins || 1);
  else if (integer && max - min < 40) {
    step = 1;
    unit = true;
  } else {
    // Freedman–Diaconis, kept between 5 and 60 bins; Sturges when the quartiles coincide.
    const iqr = quantile(sorted, 0.75) - quantile(sorted, 0.25);
    const fd = iqr > 0 ? 2 * iqr * sorted.length ** (-1 / 3) : 0;
    const k = Math.min(60, Math.max(5, fd > 0 ? Math.ceil((max - min) / fd) : Math.ceil(Math.log2(sorted.length) + 1)));
    step = niceStep((max - min) / k || 1);
  }
  if (integer) step = Math.max(1, Math.round(step));
  const start = unit ? min : Math.floor(min / step) * step;
  const n = Math.max(1, unit ? max - min + 1 : Math.floor((max - start) / step) + 1);
  const counts = new Array<number>(n).fill(0);
  for (const v of vals) counts[Math.min(n - 1, Math.floor((v - start) / step))]++;
  const edges = Array.from({ length: n + 1 }, (_, i) => +(start + i * step).toPrecision(12));
  if (tail != null) {
    const above = vals.filter((v) => v >= edges[n - 1] + step).length;
    if (above) notes.push(`${above.toLocaleString("en-US")} values above ${+edges[n].toPrecision(6)} (up to ${+top.toPrecision(6)}) are counted in the last bin.`);
  }
  return { edges, counts, unit, tail: tail == null ? null : edges[n - 1], notes };
}

export interface Box {
  name: string;
  n: number;
  /** Whisker ends (the furthest values within 1.5 × IQR), quartiles and median. */
  lo: number;
  q1: number;
  med: number;
  q3: number;
  hi: number;
  outliers: number[];
}

const MAX_BOXES = 30;
const MAX_OUTLIERS = 1500;

/** Box plot statistics, per category of `x` (or one box). Quartiles interpolate linearly between ranked values. */
export interface Boxes {
  boxes: Box[];
  notes: string[];
}
export function boxes(w: Widget, r: DashResult): Boxes {
  const vi = r.columns.findIndex((c) => c.name === w.y[0]);
  const gi = w.x ? r.columns.findIndex((c) => c.name === w.x) : -1;
  const groups = new Map<string, number[]>();
  let missing = 0;
  for (const row of r.rows) {
    const a = approx(row[vi]);
    if (!a) {
      missing++;
      continue;
    }
    const g = gi < 0 ? (w.y[0] ?? "") : row[gi] == null ? "NULL" : String(row[gi]);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(a.n);
  }
  const notes = [missingNote(missing, w.y[0])].filter((n): n is string => !!n);
  let entries = [...groups];
  if (gi >= 0) entries.sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
  if (entries.length > MAX_BOXES) {
    notes.push(`${entries.length} categories: the ${MAX_BOXES} with the most rows are drawn.`);
    entries = entries.sort((a, b) => b[1].length - a[1].length).slice(0, MAX_BOXES);
  }
  let outlierBudget = MAX_OUTLIERS;
  let dropped = 0;
  const out = entries.map(([name, vs]) => {
    const s = vs.sort((a, b) => a - b);
    const q1 = quantile(s, 0.25);
    const q3 = quantile(s, 0.75);
    const iqr = q3 - q1;
    const inside = s.filter((v) => v >= q1 - 1.5 * iqr && v <= q3 + 1.5 * iqr);
    const far = s.filter((v) => v < q1 - 1.5 * iqr || v > q3 + 1.5 * iqr);
    const kept = far.slice(0, Math.max(0, outlierBudget));
    outlierBudget -= kept.length;
    dropped += far.length - kept.length;
    return { name, n: s.length, lo: inside[0] ?? s[0], q1, med: quantile(s, 0.5), q3, hi: inside[inside.length - 1] ?? s[s.length - 1], outliers: kept };
  });
  if (dropped) notes.push(`${dropped} more outliers are not drawn.`);
  // Outliers far beyond every whisker would flatten the boxes into lines: the scale stops at three whisker spans
  // past the whiskers, and what lies beyond is counted instead of drawn.
  const lo = Math.min(...out.map((b) => b.lo));
  const hi = Math.max(...out.map((b) => b.hi));
  const span = Math.max(hi - lo, Number.EPSILON);
  let far = 0;
  for (const b of out) {
    const kept = b.outliers.filter((v) => v >= lo - 3 * span && v <= hi + 3 * span);
    far += b.outliers.length - kept.length;
    b.outliers = kept;
  }
  if (far) notes.push(`${far} ${far === 1 ? "outlier lies" : "outliers lie"} far beyond the whiskers and ${far === 1 ? "is" : "are"} left off the scale.`);
  return { boxes: out, notes };
}

/** A calendar's days: each date's value combined; dates as the calendar shows them (zoned values in the app's zone). */
export interface Days {
  days: { day: string; p: Point }[];
  from: string;
  to: string;
  notes: string[];
}
export function days(w: Widget, r: DashResult): Days {
  const ti = r.columns.findIndex((c) => c.name === w.x);
  const vi = r.columns.findIndex((c) => c.name === w.y[0]);
  const by = new Map<string, unknown[]>();
  let skipped = 0;
  for (const row of r.rows) {
    const t = timeVal(row[ti]);
    if (!t) {
      skipped++;
      continue;
    }
    const d = new Date(t.ms);
    const utc = utcLabels(t.zoned);
    const day = utc ? d.toISOString().slice(0, 10) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    if (!by.has(day)) by.set(day, []);
    by.get(day)!.push(row[vi]);
  }
  const notes: string[] = [];
  if (skipped) notes.push(`${skipped} ${skipped === 1 ? "row has" : "rows have"} no readable date and ${skipped === 1 ? "is" : "are"} not drawn.`);
  let all = [...by].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  if ([...by.values()].some((v) => v.length > 1) && w.agg !== "first") notes.push(`Rows on the same day are combined (${aggWord(w.agg)}).`);
  if (all.length) {
    // One calendar holds a year: longer spans show their last 12 months.
    const last = new Date(`${all[all.length - 1][0]}T00:00:00Z`);
    const cut = new Date(Date.UTC(last.getUTCFullYear() - 1, last.getUTCMonth(), last.getUTCDate() + 1)).toISOString().slice(0, 10);
    const before = all.length;
    all = all.filter(([d]) => d >= cut);
    if (all.length < before) notes.push(`Showing the last 12 months; ${before - all.length} earlier days are not drawn.`);
  }
  const list = all.map(([day, vs]) => ({ day, p: combine(vs, w.agg) }));
  return { days: list, from: list[0]?.day ?? "", to: list[list.length - 1]?.day ?? "", notes };
}

export interface Tile {
  name: string;
  value: number;
  p: Point;
  children?: Tile[];
}

const MAX_TILES = 600;

/** Treemap tiles: `x` labels the tiles, `group` (optional) the parents they sit in. Non-positive values cannot be drawn. */
export interface Tiles {
  tiles: Tile[];
  notes: string[];
}
export function tiles(w: Widget, r: DashResult): Tiles {
  const xi = r.columns.findIndex((c) => c.name === w.x);
  const gi = w.group ? r.columns.findIndex((c) => c.name === w.group) : -1;
  const vi = r.columns.findIndex((c) => c.name === w.y[0]);
  const label = (v: unknown) => (v == null ? "NULL" : typeof v === "string" ? v : JSON.stringify(v));
  const by = new Map<string, Map<string, unknown[]>>();
  for (const row of r.rows) {
    const g = gi >= 0 ? label(row[gi]) : "";
    const x = label(row[xi]);
    if (!by.has(g)) by.set(g, new Map());
    const m = by.get(g)!;
    if (!m.has(x)) m.set(x, []);
    m.get(x)!.push(row[vi]);
  }
  const notes: string[] = [];
  let dropped = 0;
  let count = 0;
  const leaves = (m: Map<string, unknown[]>) =>
    [...m]
      .map(([name, vs]) => ({ name, p: combine(vs, w.agg) }))
      .filter((t) => {
        const ok = t.p.n != null && t.p.n > 0;
        if (!ok) dropped++;
        return ok;
      })
      .sort((a, b) => b.p.n! - a.p.n!)
      .filter(() => count++ < MAX_TILES)
      .map((t) => ({ ...t, value: t.p.n! }));
  let out: Tile[];
  if (gi < 0) out = leaves(by.get("") ?? new Map());
  else
    out = [...by]
      .map(([name, m]) => {
        const children = leaves(m);
        const sum = children.reduce((s, c) => s + c.value, 0);
        return { name, value: sum, p: { n: sum, exact: null, rows: children.reduce((s, c) => s + c.p.rows, 0) }, children };
      })
      .filter((t) => t.children.length)
      .sort((a, b) => b.value - a.value);
  if (dropped) notes.push(`${dropped} ${dropped === 1 ? "value is" : "values are"} zero, negative or NULL and cannot be a tile.`);
  if (count > MAX_TILES) notes.push(`Only the ${MAX_TILES} largest tiles are drawn.`);
  return { tiles: out, notes };
}
