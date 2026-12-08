// Variables in dashboard SQL: which `:name`s a query uses (the same rules as the backend's lex::placeholders), what
// a variable's current value binds as, and the date-range presets. Nothing here runs SQL.
import type { DashParam, Engine } from "../data/api";
import { tokenize, unquote } from "../sql/scope";
import type { DashVar } from "./model";
import { dayDate } from "../lib/format";

/** Every `:name` outside strings, quoted names and comments, in order. Not `x::int`, `:=`, or `a[lo:hi]`. */
export function refs(sql: string, engine: Engine): string[] {
  const toks = tokenize(sql, engine);
  const out: string[] = [];
  let bracket = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === "p" && t.s === "[") bracket++;
    else if (t.k === "p" && t.s === "]") bracket = Math.max(0, bracket - 1);
    else if (t.k === "op" && t.s === ":" && !bracket) {
      const w = toks[i + 1];
      if (w?.k === "word" && w.from === t.to) out.push(w.s);
    }
  }
  return out;
}

/** The names a variable answers to in SQL. */
export const namesOf = (v: DashVar) => (v.type === "daterange" ? [`${v.name}_start`, `${v.name}_end`] : [v.name]);

/** The variable behind a name used in SQL. */
export const varFor = (vars: DashVar[], name: string) => vars.find((v) => namesOf(v).includes(name));

/** The variables a query depends on (each once, in the order the dashboard lists them). */
export const usedVars = (vars: DashVar[], sql: string, engine: Engine) => {
  const names = new Set(refs(sql, engine));
  return vars.filter((v) => namesOf(v).some((n) => names.has(n)));
};

const END = new Set(["from", "where", "group", "order", "limit", "having", "union", "intersect", "except", "into", "window", "offset", "fetch"]);

/** The `:name`s each output column of the outermost SELECT uses, by column name (lower case). Columns read through
 *  `*`, or a query without a top-level SELECT, are simply absent. */
export function columnRefs(sql: string, engine: Engine): Map<string, string[]> {
  const toks = tokenize(sql, engine).filter((t) => t.k !== "ws" && t.k !== "cm");
  const out = new Map<string, string[]>();
  const word = (t: (typeof toks)[number], ...w: string[]) => t.k === "word" && w.includes(t.s.toLowerCase());
  let depth = 0;
  let at = -1;
  for (let i = 0; i < toks.length && at < 0; i++) {
    if (toks[i].s === "(") depth++;
    else if (toks[i].s === ")") depth--;
    else if (depth === 0 && word(toks[i], "select")) at = i;
  }
  if (at < 0) return out;
  depth = 0;
  let item: typeof toks = [];
  const close = () => {
    const last = item[item.length - 1];
    if (last && (last.k === "word" || last.k === "qid")) out.set(unquote(last).toLowerCase(), refs(sql.slice(item[0].from, last.to), engine));
    item = [];
  };
  for (const t of toks.slice(at + 1)) {
    if (t.s === "(") depth++;
    else if (t.s === ")") depth--;
    if (depth === 0 && (t.s === ";" || (t.k === "word" && END.has(t.s.toLowerCase())))) break;
    if (depth === 0 && t.s === ",") close();
    else item.push(t);
  }
  close();
  return out;
}

/**
 * Whether a KPI's comparison column was left unchosen in the run that produced a result: its expression uses a
 * variable the value column does not, and that variable was bound as NULL ("Any"). A query like
 * `count(*) … where event = :compare_event` then answers 0, which is no comparison, not a baseline of zero.
 */
export function comparisonUnset(sql: string, engine: Engine, value: string, compare: string, params: DashParam[]): boolean {
  const cols = columnRefs(sql, engine);
  const c = cols.get(compare.toLowerCase());
  if (!c) return false;
  const own = new Set(cols.get(value.toLowerCase()) ?? []);
  return c.some((n) => !own.has(n) && params.some((p) => p.name === n && p.value == null));
}

export const isIdent = (s: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);

/** "A", "A and B", "A, B and C". */
export const andList = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** The one sentence for a query that uses a name no variable answers to. */
export const unknownText = (name: string) => `The query uses :${name}, which is not a variable of this dashboard. Add it under Variables or correct the name.`;

/** Why queries are not running now: no connection, Production waiting for Run queries, or the connection reads another database. */
export type Idle = { why: "connect" } | { why: "arm" } | { why: "database"; reads: string; on: string };

/** What a control that has to run a query says while none can; `to` finishes "Connect to …". */
export const idleText = (idle: Idle | null, to: string) => (idle?.why === "arm" ? "Nothing runs on Production until you choose Run queries." : idle?.why === "database" ? `This dashboard reads ${idle.reads}; the connection is on ${idle.on}.` : `Connect to ${to}.`);

/* Dates ------------------------------------------------------------------------------------------------------- */

const pad = (n: number) => String(n).padStart(2, "0");
export const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const parseYmd = (s: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
};

/** Presets resolve on this Mac's calendar when a query runs, so "Last 7 days" stays the last 7 days. */
export const PRESETS: { id: string; label: string; range: (today: Date) => [Date, Date] }[] = [
  { id: "today", label: "Today", range: (t) => [t, t] },
  { id: "yesterday", label: "Yesterday", range: (t) => [addDays(t, -1), addDays(t, -1)] },
  { id: "last7", label: "Last 7 days", range: (t) => [addDays(t, -6), t] },
  { id: "last30", label: "Last 30 days", range: (t) => [addDays(t, -29), t] },
  { id: "last90", label: "Last 90 days", range: (t) => [addDays(t, -89), t] },
  { id: "month", label: "This month", range: (t) => [new Date(t.getFullYear(), t.getMonth(), 1), t] },
  { id: "lastmonth", label: "Last month", range: (t) => [new Date(t.getFullYear(), t.getMonth() - 1, 1), new Date(t.getFullYear(), t.getMonth(), 0)] },
  { id: "year", label: "This year", range: (t) => [new Date(t.getFullYear(), 0, 1), t] },
  { id: "last365", label: "Last 365 days", range: (t) => [addDays(t, -364), t] },
];

/** A range value as first and last day, inclusive. Values: a preset id, or "YYYY-MM-DD..YYYY-MM-DD". */
export function rangeDays(value: string, today = new Date()): [string, string] | null {
  const p = PRESETS.find((x) => x.id === value);
  if (p) {
    const [a, b] = p.range(new Date(today.getFullYear(), today.getMonth(), today.getDate()));
    return [ymd(a), ymd(b)];
  }
  const [a, b] = value.split("..");
  return a && b && parseYmd(a) && parseYmd(b) ? (a <= b ? [a, b] : [b, a]) : null;
}

export function rangeLabel(value: string): string {
  const p = PRESETS.find((x) => x.id === value);
  if (p) return p.label;
  const r = rangeDays(value);
  if (!r) return value;
  const f = (s: string) => dayDate(parseYmd(s)!.getTime(), { month: "short", day: "numeric", year: "numeric" });
  return r[0] === r[1] ? f(r[0]) : `${f(r[0])} – ${f(r[1])}`;
}

/* Binding ----------------------------------------------------------------------------------------------------- */

export type Values = Record<string, string | null>;

const empty = (v: string | null | undefined) => v == null || v === "";

/** The value a variable starts with when a dashboard opens. */
export const initial = (v: DashVar): string | null => (empty(v.default) ? null : v.default!);

export interface Bound {
  params: DashParam[];
  /** Required variables the query uses that have no value: it does not run. */
  missing: DashVar[];
  /** Names the query uses that no variable answers to. */
  unknown: string[];
}

/** What a query binds, given the dashboard's variables and their current values. */
export function bind(vars: DashVar[], values: Values, sql: string, engine: Engine, extra: DashParam[] = []): Bound {
  const params: DashParam[] = [...extra];
  const missing: DashVar[] = [];
  const unknown: string[] = [];
  for (const name of new Set(refs(sql, engine))) {
    if (extra.some((p) => p.name === name)) continue;
    const v = varFor(vars, name);
    if (!v) {
      unknown.push(name);
      continue;
    }
    const raw = values[v.name];
    if (empty(raw)) {
      if (v.required) {
        if (!missing.includes(v)) missing.push(v);
      } else params.push({ name, kind: kindOf(v), value: null });
      continue;
    }
    if (v.type === "daterange") {
      const r = rangeDays(raw!);
      if (!r) {
        unknown.push(name);
        continue;
      }
      // The end is exclusive (the day after the last day), so `t >= :p_start and t < :p_end` holds whole days of timestamps.
      const end = ymd(addDays(parseYmd(r[1])!, 1));
      params.push({ name, kind: "date", value: name.endsWith("_start") ? r[0] : end });
    } else params.push({ name, kind: kindOf(v), value: raw! });
  }
  return { params, missing, unknown };
}

export function kindOf(v: DashVar): DashParam["kind"] {
  switch (v.type) {
    case "number":
      return "number";
    case "boolean":
      return "bool";
    case "date":
    case "daterange":
      return "date";
    case "select":
    case "query":
      return v.valueKind === "number" ? "number" : "text";
    default:
      return "text";
  }
}

/** A dropdown query that depends on other variables: refuse a cycle (a dropdown waiting on itself, directly or not). */
export function cycle(vars: DashVar[], engine: Engine): string[] | null {
  const deps = new Map(vars.filter((v) => v.type === "query" && v.sql).map((v) => [v.name, usedVars(vars, v.sql!, engine).map((d) => d.name)]));
  const seen = new Set<string>();
  const walk = (n: string, path: string[]): string[] | null => {
    if (path.includes(n)) return [...path.slice(path.indexOf(n)), n];
    if (seen.has(n)) return null;
    seen.add(n);
    for (const d of deps.get(n) ?? []) {
      const c = walk(d, [...path, n]);
      if (c) return c;
    }
    return null;
  };
  for (const n of deps.keys()) {
    const c = walk(n, []);
    if (c) return c;
  }
  return null;
}

/** What is wrong with the variables as a whole, per variable id (and "" for the set). The variable editor and agents (agent.ts) both check with this. */
export function varProblems(vars: DashVar[], engine: Engine): Record<string, string> {
  const out: Record<string, string> = {};
  const seen = new Map<string, string>();
  for (const v of vars) {
    if (!isIdent(v.name)) out[v.id] = "The name must start with a letter or _ and hold only letters, digits and _.";
    else if (v.name === "search") out[v.id] = ":search is reserved for the text typed into a searchable dropdown.";
    for (const n of namesOf(v)) {
      if (seen.has(n) && seen.get(n) !== v.id) out[v.id] ??= `:${n} is already used by another variable.`;
      seen.set(n, v.id);
    }
    if (v.type === "select" && !v.options?.length) out[v.id] ??= "Add at least one choice.";
    if (v.type === "query" && !v.sql?.trim()) out[v.id] ??= "Write the query that lists the choices.";
    if (v.type === "number" && v.default != null && !/^-?\d+(\.\d+)?$/.test(v.default)) out[v.id] ??= "The default is not a number.";
    if (v.type === "select" && v.default != null && !v.options?.some((o) => o.value === v.default)) out[v.id] ??= "The default is not one of the choices.";
    if (v.type === "query" && v.sql && refs(v.sql, engine).includes(v.name)) out[v.id] ??= "A dropdown cannot use its own value.";
  }
  const loop = cycle(vars, engine);
  if (loop) out[""] = `These dropdowns wait on each other: ${loop.map((n) => `:${n}`).join(" → ")}.`;
  return out;
}
