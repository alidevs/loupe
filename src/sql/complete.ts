import { plural } from "../lib/format";
// Engine-aware completion for the SQL editor and the filter bar. Reads the cached catalog only: no query runs while typing.
import { startCompletion, type Completion, type CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import type { EditorState } from "@codemirror/state";
import type { Engine } from "../data/api";
import type { Column, Database, Table } from "../data/model";
import { tableById } from "../data/model";
import { FUNCTIONS, KEYWORDS, OPERATORS, PHRASES, RESERVED, TYPES, quoteIdent, valueLiteral, type OpGroup } from "./dialect";
import { analyze, type Analysis, type Source, type Tok } from "./scope";

export interface CompleteEnv {
  db: () => Database;
  upper: () => boolean; // keyword case
  /** Filter bar: the text is the WHERE of this table; nothing else is in scope. */
  only?: () => Table;
  /** Values already loaded for a column, most frequent first. */
  samples?: (col: Column) => string[];
  /** Dashboard variables: `:` offers them by name. */
  vars?: () => string[];
  /** The statement's slot around a position ([after the semicolon before it, its own semicolon or the end]): completion reads only that, not a long script's whole text. */
  slot?: (state: EditorState, pos: number) => [number, number];
}

/** The catalog table a FROM item names. Unqualified names resolve to `public` first. */
export function tableFor(db: Database, s: { name: string; schema?: string }): Table | undefined {
  const n = s.name.toLowerCase();
  const sc = s.schema?.toLowerCase();
  const c = db.tables.filter((t) => t.name.toLowerCase() === n && (!sc || t.schema.toLowerCase() === sc));
  return c.find((t) => t.schema === "public") ?? c[0];
}

export const columnNames = (db: Database) => (schema: string | undefined, name: string) => tableFor(db, { name, schema })?.columns.map((c) => c.name);

/** A short alias for a table that collides with nothing in scope: order_items becomes oi. */
export function aliasFor(engine: Engine, name: string, taken: Set<string>): string {
  const parts = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const head = parts[0] ?? "t";
  const ok = (s: string) => !taken.has(s) && !RESERVED[engine].has(s) && s !== "by";
  for (const c of [parts.length > 1 ? parts.map((p) => p[0]).join("") : head[0], head.slice(0, 2), head.slice(0, 3)]) if (ok(c)) return c;
  for (let i = 2; ; i++) if (ok(head[0] + i)) return head[0] + i;
}

const opGroup = (kind: string): OpGroup | null => {
  if (kind === "text") return "text";
  if (kind === "int" || kind === "num" || kind === "money") return "num";
  if (kind === "date" || kind === "time") return "time";
  return kind === "json" || kind === "array" || kind === "bool" ? kind : null;
};

const pad = (n: number) => String(n).padStart(2, "0");
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const COMPARE = new Set(["=", "<>", "!=", "<", ">", "<=", ">=", "<=>", "~", "~*", "!~", "!~*", "like", "ilike", "regexp", "rlike", "between", "and"]);
const EXPR_CLAUSES = new Set(["select", "where", "on", "having", "group", "order", "limit", "set", "values", "returning", "using", "window", "for", "other"]);
const START = { postgres: ["select", "with", "insert into", "update", "delete from", "explain", "values", "table", "show"], mysql: ["select", "with", "insert into", "update", "delete from", "explain", "describe", "show", "values", "table"] };
const KIND_ORDER = ["table", "view", "cte"];

/** `cast(x as |)`: walks back over balanced parentheses to the one that opens the call. */
function inCastAs(b: Tok[]): boolean {
  if (b[b.length - 1]?.s.toLowerCase() !== "as") return false;
  let depth = 0;
  for (let i = b.length - 2; i >= 0; i--) {
    if (b[i].s === ")") depth++;
    else if (b[i].s === "(") {
      if (depth === 0) return b[i - 1]?.s.toLowerCase() === "cast";
      depth--;
    }
  }
  return false;
}

export function sqlCompletion(env: CompleteEnv): CompletionSource {
  return (cx: CompletionContext) => {
    // `:name` is a dashboard variable; `::` is a PostgreSQL cast and offers nothing.
    const vars = env.vars?.();
    if (vars?.length) {
      const m = /(^|[^:\w]):(\w*)$/.exec(cx.state.sliceDoc(Math.max(0, cx.pos - 64), cx.pos));
      if (m) return { from: cx.pos - m[2].length, options: vars.map((n) => ({ label: n, type: "variable", detail: "variable", boost: 10 })), validFor: /^\w*$/ };
    }
    const db = env.db();
    const engine = db.engine;
    const only = env.only?.();
    const prefix = only ? `select 1 from ${quoteIdent(engine, only.schema)}.${quoteIdent(engine, only.name)} where ` : "";
    const [lo, hi] = env.slot?.(cx.state, cx.pos) ?? [0, cx.state.doc.length];
    const a = analyze(prefix + cx.state.sliceDoc(lo, hi), cx.pos - lo + prefix.length, engine, columnNames(db));
    if (a.inLiteral) return null;
    const quoted = a.word.quoted;
    const from = a.word.from - prefix.length + lo + (quoted ? 1 : 0);
    const kc = (w: string) => (env.upper() ? w.toUpperCase() : w.toLowerCase());
    const ident = (n: string) => (quoted ? n + (engine === "postgres" ? '"' : "`") : quoteIdent(engine, n));
    const options = build(a, { db, engine, only, kc, ident, samples: env.samples, explicit: cx.explicit, filterMode: !!only });
    if (!options) return null;
    return { from, options, validFor: quoted ? undefined : /^[\w$]*$/ };
  };
}

interface Cx {
  db: Database;
  engine: Engine;
  only?: Table;
  kc: (w: string) => string;
  ident: (n: string) => string;
  samples?: (col: Column) => string[];
  explicit: boolean;
  filterMode: boolean;
}

const afterAccept = (text: string, more: boolean) => (view: EditorView, _c: Completion, from: number, to: number) => {
  view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, userEvent: "input.complete" });
  if (more) startCompletion(view);
};

function build(a: Analysis, c: Cx): Completion[] | null {
  const { db, engine, kc, ident } = c;
  const out: Completion[] = [];
  const typed = a.word.text.length > 0;
  const b = a.before;
  const last = b[b.length - 1];

  const columnsOf = (s: Source) => {
    const t = tableFor(db, s.kind === "table" ? s : { name: "\u0000" });
    return t ? t.columns.map((col) => ({ name: col.name, col })) : (s.columns ?? []).map((name) => ({ name, col: undefined as Column | undefined }));
  };
  const tableItem = (t: Table, boost: number): Completion => {
    const qualify = engine === "postgres" && t.schema !== "public";
    return {
      label: t.name,
      type: t.kind.includes("view") ? "view" : "table",
      detail: qualify ? t.schema : undefined,
      apply: qualify ? `${ident(t.schema)}.${ident(t.name)}` : ident(t.name),
      info: [t.comment, `${plural(t.columns.length, "column")}${t.estimate != null ? `, about ${plural(t.estimate, "row")}` : ""}`].filter(Boolean).join("\n"),
      boost,
    };
  };
  const columnItems = (s: Source, boost: number, qualifyAll: boolean, dup: Set<string>) =>
    columnsOf(s).map(({ name, col }): Completion => ({
      label: name,
      type: "column",
      detail: dup.has(name.toLowerCase()) ? `${s.alias} · ${col?.type ?? ""}` : (col?.type ?? s.alias),
      apply: qualifyAll || dup.has(name.toLowerCase()) ? `${ident(s.alias)}.${ident(name)}` : ident(name),
      info: col?.comment,
      boost: boost + (col?.pk ? 2 : 0),
    }));

  /* 1. After a dot: columns of an alias, tables of a schema, columns of an unaliased table. */
  if (a.qualifier.length) {
    const q = a.qualifier.map((x) => x.toLowerCase());
    const src = q.length === 1 ? a.sources.find((s) => s.alias.toLowerCase() === q[0]) : undefined;
    if (src) return columnItems(src, 60, true, new Set()).map((o) => ({ ...o, apply: ident(o.label) }));
    if (q.length === 2) {
      const t = db.tables.find((x) => x.schema.toLowerCase() === q[0] && x.name.toLowerCase() === q[1]);
      if (t) return t.columns.map((col) => ({ label: col.name, type: "column", detail: col.type, apply: ident(col.name), info: col.comment, boost: 60 }));
    }
    const inSchema = db.tables.filter((t) => t.schema.toLowerCase() === q[0]);
    if (q.length === 1 && inSchema.length) return inSchema.map((t) => ({ ...tableItem(t, 50), detail: undefined, apply: ident(t.name) }));
    const t = q.length === 1 ? tableFor(db, { name: a.qualifier[0] }) : undefined;
    if (t) return t.columns.map((col) => ({ label: col.name, type: "column", detail: col.type, apply: ident(col.name), info: col.comment, boost: 60 }));
    return null;
  }

  /* 2. A relation goes here: tables, schemas, CTEs, and joins the foreign keys suggest. */
  if (a.expectRelation) {
    if (!typed && !c.explicit) return null;
    if (a.clause === "join" || (a.clause === "from" && a.sources.length)) {
      const taken = new Set(a.sources.map((s) => s.alias.toLowerCase()));
      const join = (o: Table, cond: (al: string) => string, why: string) => {
        const al = aliasFor(engine, o.name, taken);
        const qualify = engine === "postgres" && o.schema !== "public";
        const ref = qualify ? `${ident(o.schema)}.${ident(o.name)}` : ident(o.name);
        out.push({ label: o.name, type: "join", detail: `on ${cond(al)}`, apply: `${ref} ${al} ${kc("on")} ${cond(al)}`, info: why, boost: 90 });
      };
      for (const s of a.sources) {
        const st = tableFor(db, s);
        if (!st) continue;
        for (const col of st.columns) {
          const o = col.fk && tableById(db, col.fk.table);
          if (col.fk && o) join(o, (al) => `${al}.${quoteIdent(engine, col.fk!.column)} = ${s.alias}.${quoteIdent(engine, col.name)}`, `${st.name}.${col.name} references ${o.name}`);
        }
        for (const o of db.tables)
          for (const col of o.columns)
            if (col.fk?.table === st.id) join(o, (al) => `${al}.${quoteIdent(engine, col.name)} = ${s.alias}.${quoteIdent(engine, col.fk!.column)}`, `${o.name}.${col.name} references ${st.name}`);
      }
    }
    for (const s of a.ctes) out.push({ label: s.name, type: "cte", detail: s.columns?.length ? plural(s.columns.length, "column") : "cte", apply: ident(s.name), boost: 55 });
    if (engine === "postgres") for (const sc of db.schemas) if (sc !== "public") out.push({ label: sc, type: "schema", apply: afterAccept(`${ident(sc)}.`, true), boost: 40 });
    for (const t of db.tables) out.push(tableItem(t, 50));
    return out;
  }

  /* 3. Casts: types. */
  if (last?.s === "::" || inCastAs(b)) return TYPES[engine].map((t) => ({ label: kc(t), type: "type", apply: kc(t), boost: 30 }));
  if (last?.s.toLowerCase() === "as" && a.clause === "select") return null; // naming a column

  /* 4. The statement has not started. */
  if (a.clause === "start") return typed || c.explicit ? START[engine].map((k) => ({ label: kc(k), type: "keyword", apply: kc(k) + " " })) : null;

  /* 5. Operators after a column, values after an operator. */
  const operand = (end: number): { source?: Source; col?: Column } | null => {
    const t = b[end];
    if (!t || (t.k !== "word" && t.k !== "qid")) return null;
    const name = t.k === "qid" ? t.s.slice(1, -1) : t.s;
    const qual = b[end - 1]?.s === "." && b[end - 2] ? (b[end - 2].k === "qid" ? b[end - 2].s.slice(1, -1) : b[end - 2].s) : null;
    const pool = qual ? a.sources.filter((s) => s.alias.toLowerCase() === qual.toLowerCase()) : a.sources;
    for (const s of pool) {
      const col = columnsOf(s).find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (col) return { source: s, col: col.col };
    }
    return null;
  };
  const exprClause = EXPR_CLAUSES.has(a.clause);
  const valueOps = ["is", "not"];
  if (exprClause && last) {
    const lw = last.s.toLowerCase();
    // value: …col = |   …col is |   …col in (|
    const isIn = lw === "(" && ["in", "any"].includes(b[b.length - 2]?.s.toLowerCase() ?? "");
    const left = isIn ? operand(b.length - 3) : last.k === "op" || (COMPARE.has(lw) && !(lw === "and" && c.filterMode)) || valueOps.includes(lw) ? operand(b.length - 2) : null;
    if (left?.col) {
      const col = left.col;
      const vals: Completion[] = [];
      const lit = (v: string) => valueLiteral(engine, col.kind, v);
      if (lw === "is" || (lw === "not" && b[b.length - 2]?.s.toLowerCase() === "is")) {
        for (const k of lw === "is" ? ["null", "not null", "true", "false"] : ["null", "true", "false"]) vals.push({ label: kc(k), type: "value", apply: kc(k) });
        if (engine === "postgres" && lw === "is") vals.push({ label: kc("distinct from"), type: "keyword", apply: kc("distinct from") });
      } else if (lw !== "not") {
        if (col.kind === "bool") for (const k of ["true", "false"]) vals.push({ label: kc(k), type: "value", detail: "boolean", apply: kc(k), boost: 50 });
        for (const v of col.values ?? []) vals.push({ label: lit(v), type: "value", detail: "enum", apply: lit(v), boost: 50 });
        if (col.kind === "date" || col.kind === "time") {
          vals.push({ label: `'${today()}'`, type: "value", detail: "today", apply: `'${today()}'`, boost: 50 });
          const ago = engine === "postgres" ? (n: number) => `now() - interval '${n} day${n > 1 ? "s" : ""}'` : (n: number) => `now() - interval ${n} day`;
          for (const n of [1, 7, 30]) vals.push({ label: kc(ago(n)), type: "value", detail: "relative", apply: kc(ago(n)), boost: 45 });
        }
        for (const v of c.samples?.(col) ?? []) vals.push({ label: lit(v), type: "value", detail: "loaded", apply: lit(v), boost: 40 });
        if (lw === "like" || lw === "ilike") vals.push({ label: "'%%'", type: "value", detail: "pattern", apply: afterAccept("'%%'", false), boost: 20 });
      }
      if (vals.length) return vals;
    }
    // operator: …col |
    const right = last.k === "word" || last.k === "qid" ? operand(b.length - 1) : null;
    if (right && (typed || c.explicit || c.filterMode)) {
      const g = right.col ? opGroup(right.col.kind) : null;
      // Operators for this kind of column first, the general ones after; CodeMirror breaks ties alphabetically, so each gets its own boost.
      const ops = [...(g ? OPERATORS[engine][g] : []).map((o) => ({ o, boost: 82 })), ...OPERATORS[engine].all.map((o) => ({ o, boost: 80 }))];
      const items: Completion[] = ops.map(({ o, boost }, i) => {
        const text = /^[a-z]/.test(o.op) ? kc(o.op) : o.op;
        return { label: text, type: "operator", detail: o.info, apply: afterAccept(text + (o.op.endsWith("(") ? "" : " "), !o.op.endsWith("(")), boost: boost - i * 0.01 };
      });
      for (const k of ["and", "or", "order by", "group by", "limit"]) items.push({ label: kc(k), type: "keyword", apply: kc(k) + " ", boost: -5 });
      return items;
    }
  }

  /* 6. Expressions: aliases, columns, functions, keywords. */
  // Filter bar: a condition is starting (after where / and / or / not / "("), so the columns are offered before a letter is typed.
  const starts = c.filterMode && (!last || ["where", "and", "or", "(", ...(b[b.length - 2]?.s.toLowerCase() === "is" ? [] : ["not"])].includes(last.s.toLowerCase()));
  if (!typed && !c.explicit && !starts) return null;
  if (exprClause || a.clause === "insert-cols" || a.clause === "other") {
    const target = a.target && (a.clause === "insert-cols" || a.clause === "set" || a.clause === "returning");
    const pool = target ? [a.target!] : a.sources;
    const seen = new Map<string, number>();
    for (const s of pool) for (const x of columnsOf(s)) seen.set(x.name.toLowerCase(), (seen.get(x.name.toLowerCase()) ?? 0) + 1);
    const dup = new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k));
    const aliases = new Set<string>();
    for (const s of pool) {
      if (!aliases.has(s.alias.toLowerCase())) {
        aliases.add(s.alias.toLowerCase());
        if (!c.filterMode && !target) out.push({ label: s.alias, type: "alias", detail: s.kind === "table" ? s.name : s.kind, apply: ident(s.alias), boost: 70 });
      }
      // Filter bar: columns first, whatever keyword or function also matches (CodeMirror's case-folded and substring penalties are in the hundreds).
      out.push(...columnItems(s, c.filterMode ? 1000 : 60, false, target ? new Set() : dup));
    }
    if (a.clause === "insert-cols" || (!typed && !c.explicit)) return out;
  }
  const fnItems = FUNCTIONS[engine].map((f): Completion => {
    const zero = /\(\)/.test(f.sig) || !f.sig.includes("(");
    const text = zero && f.sig.includes("(") ? `${f.name}()` : f.sig.includes("(") ? `${f.name}()` : f.name;
    return {
      label: kc(f.name),
      type: "function",
      detail: f.sig,
      info: f.info,
      apply: (view, _c, from, to) => view.dispatch({ changes: { from, to, insert: kc(text) }, selection: { anchor: from + kc(f.name).length + (zero ? 2 : 1) }, userEvent: "input.complete" }),
      boost: 10,
    };
  });
  out.push(...fnItems);
  const words = [...new Set([...PHRASES[engine], ...KEYWORDS[engine]])];
  for (const w of words) out.push({ label: kc(w), type: "keyword", apply: kc(w) + (w.endsWith("(") ? "" : " "), boost: a.clause === "from" || a.clause === "join" ? 5 : KIND_ORDER.includes(w) ? 0 : -2 });
  return out;
}
