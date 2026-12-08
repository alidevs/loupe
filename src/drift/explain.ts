// Schema Drift Explorer: plain-English explanations, findings and counts for a Comparison. Built only from the
// comparison itself (rows, objects, notes, versions): deterministic, no backend calls. Text uses `backticks` for
// names and SQL; the views render those as code, so nothing inside a span may contain a backtick.
// Direction is always source → target: "added" exists only in the source, "removed" only in the target.
import type { Engine } from "../data/api";
import { quoteIdent } from "../sql/dialect";
import { plural } from "../lib/format";
import type { ColumnSnap, Comparison, ConstraintKind, ConstraintSnap, EnumSnap, FkRef, IndexKey, IndexSnap, Item, SeqSnap, ViewSnap } from "./types";

export type Risk = "none" | "structural" | "data" | "unknown";
export type Confidence = "high" | "medium" | "low";

export interface Explanation {
  headline: string;
  what: string;
  why: string;
  investigate: string[];
  risk: { level: Risk; text: string };
  compat: string[];
}

export interface Finding {
  key: string;
  title: string;
  detail: string;
  confidence: Confidence;
  risk: Risk;
  items: string[];
  category: "breaking" | "index" | "foreign-key" | "constraint" | "compatibility" | "destructive" | "manual" | "visibility";
}

export interface Summary {
  tables: { added: number; removed: number; modified: number };
  columns: number;
  indexes: number;
  constraints: number;
  views: number;
  enums: number;
  sequences: number;
  uncertain: number;
  same: number;
}

/* Shared with migrate.ts --------------------------------------------------------------------------------------- */

const ENGINE: Record<Engine, string> = { postgres: "PostgreSQL", mysql: "MySQL" };
export const code = (s: string) => `\`${s.replace(/`/g, "")}\``;
const list = (xs: string[]) => (xs.length < 3 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const uniq = <T>(xs: T[]) => [...new Set(xs)];

/** The target's name for a source schema. */
export const targetSchema = (cmp: Comparison, schema: string) => cmp.pairs.find((p) => p[0] === schema)?.[1] ?? schema;
/** An identifier the way the target engine spells it. */
export const sqlId = (cmp: Comparison, name: string) => quoteIdent(cmp.target.engine, name);
/** `schema.name` in the target, with the pair's target schema. */
export const sqlName = (cmp: Comparison, schema: string, name: string) => `${sqlId(cmp, targetSchema(cmp, schema))}.${sqlId(cmp, name)}`;

export function sideName(cmp: Comparison, side: "source" | "target"): string {
  const n = (x: "source" | "target") => cmp[x].connName.trim() || (x === "source" ? "Source" : "Target");
  return n("source") === n("target") ? `${n(side)} (${side})` : n(side);
}

/** Version `v` is at least `min` (compared part by part: [15] means 15.x, [8, 0, 29] means 8.0.29). */
export function atLeast(v: number[], min: number[]) {
  for (let i = 0; i < min.length; i++) if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) > min[i];
  return true;
}

/** `enum('a','b')` / `set(...)` → its members; null for any other type. */
export function enumList(type: string): string[] | null {
  const m = /^(?:enum|set)\((.*)\)$/is.exec(type.trim());
  return m ? [...m[1].matchAll(/'((?:[^']|'')*)'/g)].map((x) => x[1].replace(/''/g, "'")) : null;
}

interface Ty {
  base: string;
  args: number[];
  rest: string;
}
function ty(s: string): Ty {
  const m = /^([^([]*)(?:\(([^)]*)\))?(.*)$/s.exec(s.trim().toLowerCase())!;
  const flags = m[1].match(/\b(unsigned|zerofill)\b/g) ?? [];
  return {
    base: m[1].replace(/\s*\b(unsigned|zerofill)\b/g, "").trim(),
    args: (m[2] ?? "").split(",").map((x) => Number(x.trim())).filter((x) => !Number.isNaN(x)),
    rest: [...flags, m[3].trim()].join(" ").trim(),
  };
}
const WIDTH: Record<string, number> = { tinyint: 1, smallint: 2, mediumint: 3, int: 4, integer: 4, bigint: 8 };
const FLOATS: Record<string, number> = { real: 1, float: 1, "double precision": 2, double: 2 };

/** What changing a column from type `from` to type `to` does to the values it can hold. Only provable cases are
 *  widening or narrowing; every other change is "other". */
export function typeChange(from: string, to: string): "widen" | "narrow" | "other" {
  const a = ty(from);
  const b = ty(to);
  if (a.rest !== b.rest) return "other";
  const order = (x: number, y: number) => (y > x ? "widen" : y < x ? "narrow" : "other");
  if (a.base in WIDTH && b.base in WIDTH) return order(WIDTH[a.base], WIDTH[b.base]);
  if (a.base in FLOATS && b.base in FLOATS) return order(FLOATS[a.base], FLOATS[b.base]);
  const varchar = (t: Ty) => t.base === "varchar" || t.base === "character varying" || t.base === "text";
  if (varchar(a) && varchar(b)) return order(a.base === "text" ? Infinity : (a.args[0] ?? Infinity), b.base === "text" ? Infinity : (b.args[0] ?? Infinity));
  const fixed = (t: Ty) => t.base === "char" || t.base === "character";
  if (fixed(a) && fixed(b)) return order(a.args[0] ?? 1, b.args[0] ?? 1);
  if ((a.base === "numeric" || a.base === "decimal") && a.base === b.base) {
    // Digits before the point and digits after it; an unconstrained numeric holds any of both.
    const dims = (t: Ty) => (t.args.length ? [t.args[0] - (t.args[1] ?? 0), t.args[1] ?? 0] : [Infinity, Infinity]);
    const [i1, s1] = dims(a);
    const [i2, s2] = dims(b);
    if (i2 >= i1 && s2 >= s1) return i2 > i1 || s2 > s1 ? "widen" : "other";
    return i2 <= i1 && s2 <= s1 ? "narrow" : "other";
  }
  if (a.base === b.base && /^(timestamp|time|datetime|interval)$/.test(a.base) && a.args.length && b.args.length) return order(a.args[0], b.args[0]);
  return "other";
}

/* Version needs ------------------------------------------------------------------------------------------------ */

export interface Need {
  feature: string;
  min: number[];
  /** The statement fails below `min` (otherwise the server accepts it and ignores it). */
  blocks: boolean;
  effect: string;
}

/** Server-version features the source definition of `it` uses, met or not. Only items the target would receive. */
export function needs(it: Item, cmp: Comparison): Need[] {
  if (it.status !== "added" && it.status !== "modified") return [];
  const pg = cmp.target.engine === "postgres";
  const out: Need[] = [];
  const add = (feature: string, min: number[], blocks = true, effect = "") => out.push({ feature, min, blocks, effect });
  if (it.kind === "index") {
    const x = it.source as IndexSnap | null;
    if (x && pg && x.nullsNotDistinct) add("`NULLS NOT DISTINCT`", [15]);
    if (x && pg && x.include.length) add("An `INCLUDE` list", [11]);
    if (x && !pg && x.keys.some((k) => !k.column)) add("An index on an expression", [8, 0, 13]);
    if (x && !pg && x.keys.some((k) => k.desc)) add("A descending index key", [8, 0], false, "earlier versions accept `DESC` but store the key in ascending order.");
  } else if (it.kind === "constraint") {
    const x = it.source as ConstraintSnap | null;
    if (x && pg && x.nullsNotDistinct) add("`NULLS NOT DISTINCT`", [15]);
    if (x && !pg && x.kind === "check") add("An enforced `CHECK` constraint", [8, 0, 16], false, "earlier versions accept the clause but never enforce it.");
  } else if (it.kind === "column") {
    const x = it.source as ColumnSnap | null;
    if (x && pg && x.generated) x.generated.stored ? add("A stored generated column", [12]) : add("A virtual generated column", [18]);
    if (x && pg && x.identity) add("An identity column", [10]);
    if (x && !pg && x.extra.includes("INVISIBLE")) add("An invisible column", [8, 0, 23]);
    if (x && !pg && it.status === "added") {
      // INSTANT adds a column only as the last one before 8.0.29.
      const t = cmp.items.find((i) => i.id === it.parent)?.source as { columns?: unknown[] } | null | undefined;
      if (t?.columns && x.position < t.columns.length) add(`Adding \`${it.name}\` before the last column of its table with \`ALGORITHM=INSTANT\``, [8, 0, 29], false, "the preview adds the column at the end of the table; any other place rebuilds it.");
    }
  } else if (it.kind === "enum" && pg) {
    const s = it.source as EnumSnap | null;
    const t = it.target as EnumSnap | null;
    if (s && t && s.values.some((v) => !t.values.includes(v))) add("`ALTER TYPE … ADD VALUE` inside a transaction block", [12], false, "run it on its own, outside any `BEGIN … COMMIT`.");
  }
  return out;
}

export const unmet = (it: Item, cmp: Comparison) => needs(it, cmp).filter((n) => !atLeast(cmp.target.version, n.min));
export const needText = (n: Need, cmp: Comparison) =>
  `${n.feature} needs ${ENGINE[cmp.target.engine]} ${n.min.join(".")} or newer; ${sideName(cmp, "target")} runs ${cmp.target.serverVersion}${n.effect ? `, and ${n.effect}` : "."}`;

/* Analysis: every non-same item becomes parts, one per kind of difference ------------------------------------ */

export type Tag =
  | "table-missing" | "table-extra" | "table-changed"
  | "column-missing" | "column-extra" | "notnull-tighten" | "notnull-loosen" | "type-widen" | "type-narrow" | "type-other"
  | "default" | "identity" | "generated" | "collation" | "attributes" | "enum-append" | "enum-changed"
  | "index-missing" | "index-extra" | "index-changed" | "index-visibility"
  | "unique-added" | "unique-extra" | "pk" | "fk-added" | "fk-extra" | "fk-changed" | "check-added" | "check-extra" | "constraint-changed"
  | "view-missing" | "view-extra" | "view-changed" | "sequence-missing" | "sequence-extra" | "sequence-changed"
  | "schema" | "cosmetic" | "uncertain";

/** Read-only SQL worth running before a change; `sql` is spelled for the target engine. */
export interface Check {
  what: string;
  sql: string;
}

export interface Part {
  tag: Tag;
  label: string;
  level: Risk;
  breaking: boolean;
  headline: string;
  what: string;
  why: string;
  investigate: string[];
  checks: Check[];
  risk: string;
}

const mk = (p: Omit<Part, "checks" | "investigate"> & { investigate?: string[]; checks?: Check[] }): Part => ({
  ...p,
  checks: p.checks ?? [],
  investigate: [...(p.checks ?? []).map((c) => `${c.what}: ${code(c.sql)}`), ...(p.investigate ?? [])],
});

interface Cx {
  cmp: Comparison;
  it: Item;
  S: string;
  T: string;
  pg: boolean;
  /** The table as the text names it ("users", or "billing.invoices"). */
  tb: string;
  /** The table in the target, quoted. */
  tq: string;
  parts: Part[];
  /** Properties a handler has explained. */
  done: Set<string>;
  show(schema: string, name: string): string;
}

const qualifies = (cmp: Comparison, schema: string) => cmp.pairs.length > 1 || (cmp.source.engine === "postgres" && schema !== "public");

function context(it: Item, cmp: Comparison): Cx {
  const show = (schema: string, name: string) => (qualifies(cmp, schema) ? `${schema}.${name}` : name);
  const table = it.kind === "table" ? it.name : (it.table ?? it.name);
  return { cmp, it, S: sideName(cmp, "source"), T: sideName(cmp, "target"), pg: cmp.target.engine === "postgres", tb: show(it.schema, table), tq: sqlName(cmp, it.schema, table), parts: [], done: new Set(), show };
}

const changed = (it: Item, ...props: string[]) => it.rows.filter((r) => r.change === "changed" && props.includes(r.prop));
const val = (v: string | null) => (v == null ? "none" : code(v));
const keyText = (k: IndexKey) => `${k.expr}${k.prefix != null ? `(${k.prefix})` : ""}${k.desc ? " DESC" : ""}${k.nullsFirst == null ? "" : k.nullsFirst ? " NULLS FIRST" : " NULLS LAST"}`;
const keysOf = (x: IndexSnap) => x.keys.map(keyText).join(", ");
const colDesc = (c: ColumnSnap) =>
  [code(c.dataType), c.nullable ? "nullable" : "NOT NULL", c.default != null ? `default ${code(c.default)}` : null, c.identity ? `identity ${c.identity}` : null, c.generated ? `generated ${c.generated.stored ? "stored" : "virtual"}` : null]
    .filter(Boolean)
    .join(", ");

/** Rows that must be given a value when the column is added to a table that has rows. */
const needsValue = (c: ColumnSnap) => !c.nullable && c.default == null && !c.identity && !c.generated && !c.extra.includes("auto_increment");

/* Tables, schemas ----------------------------------------------------------------------------------------------- */

function table(cx: Cx) {
  const { it, S, T, tb, cmp } = cx;
  const c = code(tb);
  if (it.status === "added") {
    const s = it.source as { columns: unknown[]; indexes: unknown[]; constraints: unknown[] } | null;
    cx.parts.push(mk({
      tag: "table-missing", label: "missing table", level: "structural", breaking: true,
      headline: `${S} has table ${c}; ${T} does not`,
      what: `${c} exists in ${S}${s ? ` with ${plural(s.columns.length, "column")}, ${plural(s.indexes.length, "index", "indexes")} and ${plural(s.constraints.length, "constraint")}` : ""}, but ${T} has no table by that name.`,
      why: `Code written for ${S} that reads or writes ${c} fails in ${T} until the table exists. Creating a table does not touch existing data.`,
      investigate: [`Check whether the code deployed to ${T} already uses ${c}, or whether a migration that creates it has not run there yet.`, `Check whether ${T} has the table under another name (a rename that was not applied to ${S}).`],
      risk: `Known from the schema: anything that uses this table fails in ${T} until it is created. Creating it is additive.`,
    }));
  } else if (it.status === "removed") {
    cx.parts.push(mk({
      tag: "table-extra", label: "extra table", level: "data", breaking: true,
      headline: `${T} has table ${c}; ${S} does not`,
      what: `${c} exists in ${T} but not in ${S}.`,
      why: `It may be left over from an older release, created by hand, or added by a change that has not reached ${S} yet. Making ${T} match ${S} would drop the table with every row in it.`,
      checks: [{ what: `See how many rows ${T} holds in it`, sql: `SELECT count(*) FROM ${cx.tq};` }],
      investigate: [`Search the code and scheduled jobs for uses of ${c}.`, `Ask the owners of ${T} before anything is dropped: dropping cannot be undone without a backup.`],
      risk: `Dropping a table loses its rows, and views or foreign keys that depend on it can stop it. Whether anything still uses it depends on application code, which the comparison cannot see.`,
    }));
  } else {
    const rows = it.rows.filter((r) => r.change === "changed");
    if (!rows.length) {
      const kids = cmp.items.filter((i) => i.parent === it.id && i.status !== "same").length;
      cx.parts.push(mk({
        tag: "table-changed", label: "contents", level: "none", breaking: false,
        headline: `${c} has the same properties in ${S} and ${T}; ${plural(kids, "thing")} inside it ${kids === 1 ? "differs" : "differ"}`,
        what: `${c} itself matches in ${S} and ${T}. ${kids ? `${plural(kids, "column, index or constraint", "columns, indexes or constraints")} inside it ${kids === 1 ? "differs and is" : "differ and are"} listed under it.` : "Only reference properties differ."}`,
        why: `The differences are inside the table: open the ones listed under it.`,
        risk: `Nothing here changes by itself; the risk belongs to the differences inside the table.`,
      }));
    }
    for (const r of rows) {
      cx.done.add(r.prop);
      const engine = r.prop === "Engine";
      cx.parts.push(mk({
        tag: "table-changed", label: r.prop.toLowerCase(), level: "data", breaking: true,
        headline: `${c} has ${r.prop === "Kind" ? "a different kind" : `a different ${r.prop.toLowerCase()}`} in ${S} and ${T}`,
        what: `${r.prop} of ${c} is ${val(r.source)} in ${S} and ${val(r.target)} in ${T}.`,
        why: engine
          ? `The storage engine decides transactions, foreign keys and locking: InnoDB supports them, MyISAM does not. Code written for one behaves differently on the other.`
          : `This is a property of the whole table, so it can change how every query and write on it behaves; which of those the application depends on cannot be told from the schema.`,
        investigate: [`Read how ${S} sets ${r.prop.toLowerCase()} on ${c} (migration history, \`SHOW CREATE TABLE\` or \`pg_dump --schema-only\`) and why ${T} differs.`],
        risk: `Changing a whole-table property can rewrite the table or change what queries return; check it on a copy of ${T} first.`,
      }));
    }
  }
}

function schema(cx: Cx) {
  const { it, S, T } = cx;
  const c = code(it.name);
  if (it.status === "added" || it.status === "removed") {
    const [has, lacks] = it.status === "added" ? [S, T] : [T, S];
    cx.parts.push(mk({
      tag: "schema", label: "schema", level: it.status === "added" ? "structural" : "data", breaking: true,
      headline: `${has} has schema ${c}; ${lacks} does not`,
      what: `The schema ${c} exists in ${has} but not in ${lacks}.`,
      why: `Everything inside a schema is missing on the side that lacks it (the tables, views and other objects are listed separately).`,
      investigate: [`Check that ${lacks} should have the schema at all: some schemas belong to one environment only.`],
      risk: it.status === "added" ? `Anything that uses objects in this schema fails in ${T} until it exists.` : `Dropping a schema removes everything in it; the objects it holds are listed separately.`,
    }));
    return;
  }
  for (const r of changed(it)) {
    cx.done.add(r.prop);
    cx.parts.push(mk({
      tag: "schema", label: r.prop.toLowerCase(), level: "structural", breaking: false,
      headline: `${r.prop} of ${c} differs between ${S} and ${T}`,
      what: `${r.prop} of the schema ${c} is ${val(r.source)} in ${S} and ${val(r.target)} in ${T}.`,
      why: `A schema's default applies to objects created later without their own setting; existing tables and columns keep what they have. A mismatch usually means new tables get different defaults in each environment.`,
      investigate: [`Check which tables and columns in ${T} were created before and after the default changed.`],
      risk: `Known from the schema: it only affects objects created from now on.`,
    }));
  }
}

/* Columns ------------------------------------------------------------------------------------------------------- */

function column(cx: Cx) {
  const { it, S, T, cmp } = cx;
  const s = it.source as ColumnSnap | null;
  const t = it.target as ColumnSnap | null;
  const c = code(`${cx.tb}.${it.name}`);
  const bare = code(it.name);
  const col = sqlId(cmp, it.name);
  if (it.status === "added" && s) {
    const must = needsValue(s);
    cx.parts.push(mk({
      tag: "column-missing", label: "missing column", level: must ? "data" : "structural", breaking: true,
      headline: `${S} has column ${c}; ${T} does not`,
      what: `${c} exists in ${S} (${colDesc(s)}) but ${T} has no such column.`,
      why: `Code written for ${S} that selects or writes ${bare} fails in ${T} until the column exists.${must ? ` It is NOT NULL with no default, so adding it to a table that already has rows needs a value for every one of them.` : ""}`,
      checks: must ? [{ what: `Count the rows ${T} would have to give a value`, sql: `SELECT count(*) FROM ${cx.tq};` }] : [],
      investigate: [`Check whether the code deployed to ${T} already uses ${bare}, or whether a migration that adds it has not run there yet.`, ...(must ? [`Decide what existing rows should hold: a constant default, or a value worked out from other columns.`] : [])],
      risk: must ? `Adding a NOT NULL column without a default fails when ${T}'s table has rows; with an empty table it is fine. Row counts are not read.` : `Known from the schema: code that uses this column fails in ${T} until it is added. Adding a nullable column does not touch existing rows.`,
    }));
    return;
  }
  if (it.status === "removed" && t) {
    const must = needsValue(t);
    cx.parts.push(mk({
      tag: "column-extra", label: "extra column", level: "data", breaking: true,
      headline: `${T} has column ${c}; ${S} does not`,
      what: `${c} exists in ${T} (${colDesc(t)}) but not in ${S}.`,
      why: `It may be left over from an older release, or added by a change that has not reached ${S} yet. Making ${T} match ${S} would drop it along with the data it holds.${must ? ` Because it is NOT NULL with no default, inserts that do not mention it fail in ${T}.` : ""}`,
      checks: [{ what: `See how much data ${T} holds in it`, sql: `SELECT count(*) FROM ${cx.tq} WHERE ${col} IS NOT NULL;` }],
      investigate: [`Search the code, reports and scheduled jobs for uses of ${bare}.`],
      risk: `Dropping a column loses its data and cannot be undone without a backup. Whether anything still reads it depends on application code, which the comparison cannot see.`,
    }));
    return;
  }
  if (!s || !t) return;
  const same = (p: string) => cx.done.add(p);
  if (changed(it, "Nullable").length) {
    same("Nullable");
    const tighten = !s.nullable;
    cx.parts.push(tighten
      ? mk({
          tag: "notnull-tighten", label: "nullability", level: "data", breaking: true,
          headline: `${T} allows NULL in ${c}; ${S} does not`,
          what: `${c} is NOT NULL in ${S} but nullable in ${T}.`,
          why: `Code written for ${S} can assume the column always has a value. ${T} still accepts NULL there, and rows that already hold NULL stop the NOT NULL constraint from being added.`,
          checks: [{ what: `Count the rows in ${T} that hold NULL`, sql: `SELECT count(*) FROM ${cx.tq} WHERE ${col} IS NULL;` }],
          investigate: [`Look for code paths that can still write NULL: inserts that omit the column, imports, admin tools, older app versions.`, `If NULLs exist, decide what value they should hold (a default, or a value derived from other columns) before adding the constraint.`],
          risk: `Adding NOT NULL fails if any row holds NULL, and the database scans the table to find out. Whether NULLs exist depends on ${T}'s data, which was not read.`,
        })
      : mk({
          tag: "notnull-loosen", label: "nullability", level: "structural", breaking: true,
          headline: `${S} allows NULL in ${c}; ${T} does not`,
          what: `${c} is nullable in ${S} but NOT NULL in ${T}.`,
          why: `Code written for ${S} may store NULL here; ${T} rejects such a write with a NOT NULL violation. Dropping the constraint is quick and cannot fail on existing rows.`,
          investigate: [`Check whether the code deployed to ${T} can write NULL here (optional form fields, partial imports).`, `Confirm the NOT NULL constraint in ${T} is intended: sometimes it is added by hand during an incident.`],
          risk: `Known from the schema: a NULL written to this column fails in ${T}. Removing the constraint cannot fail on existing data.`,
        }));
  }
  if (changed(it, "Type").length) {
    same("Type");
    const sm = enumList(s.dataType);
    const tm = enumList(t.dataType);
    const kind = sm && tm ? null : typeChange(t.dataType, s.dataType);
    const both = `${c} is ${code(s.dataType)} in ${S} and ${code(t.dataType)} in ${T}.`;
    const headline = `${c} is ${code(s.dataType)} in ${S} but ${code(t.dataType)} in ${T}`;
    const dependents = `Check what depends on the column (views, indexes, foreign keys from other tables): some engines refuse to change a column's type while they exist.`;
    if (sm && tm) {
      const appended = tm.every((v, i) => sm[i] === v) && sm.length > tm.length;
      const usedSql = (vs: string[]) => `SELECT count(*) FROM ${cx.tq} WHERE ${col} IN (${vs.map((v) => `'${v.replace(/'/g, "''")}'`).join(", ")});`;
      cx.parts.push(appended
        ? mk({
            tag: "enum-append", label: "type", level: "structural", breaking: true, headline,
            what: `${both} ${S} lists ${plural(sm.length - tm.length, "extra value")} at the end: ${sm.slice(tm.length).map(code).join(", ")}.`,
            why: `Code written for ${S} may store ${sm.slice(tm.length).length === 1 ? "that value" : "those values"}; ${T} rejects any value outside its list. Adding values at the end of the list is usually done in place, without rewriting the table.`,
            investigate: [`Check whether the code deployed to ${T} can already write the new values.`],
            risk: `Known from the schema: writes of the new values fail in ${T} until the list is extended. Extending it does not touch existing rows.`,
          })
        : mk({
            tag: "enum-changed", label: "type", level: "data", breaking: true, headline,
            what: `${both} The lists differ in members or in order.`,
            why: `A removed or reordered member changes what stored values mean: an enum is stored by its position, so reordering can silently relabel existing rows, and rows holding a removed member can no longer be represented.`,
            checks: tm.filter((v) => !sm.includes(v)).length ? [{ what: `Count the rows in ${T} that use a value ${S} does not list`, sql: usedSql(tm.filter((v) => !sm.includes(v))) }] : [],
            investigate: [`Compare the two lists member by member and decide, for each member that differs, what its existing rows should become.`],
            risk: `Rows that hold a removed member, or a changed order, make this change data-dependent. No SQL is generated for it: review it by hand.`,
          }));
    } else if (kind === "widen") {
      cx.parts.push(mk({
        tag: "type-widen", label: "type", level: "structural", breaking: false, headline,
        what: `${both} ${S} allows larger or more precise values than ${T}.`,
        why: `Making ${T} match ${S} widens the type, which keeps every stored value valid, so this is usually straightforward. Some widenings still rewrite the whole table while holding a lock (an integer growing to a bigger integer does), and code or screens that assume the old size may need to follow.`,
        investigate: [dependents, `Look for code that validates or truncates to the old size (form limits, serializers, other tables' columns).`, `Check the size of the table in ${T}: the time a rewrite takes grows with it.`],
        risk: `Known from the types: every value that fits in ${T} fits in ${S}'s type. The change itself may take a lock; it cannot fail on existing rows.`,
      }));
    } else if (kind === "narrow") {
      const t1 = ty(s.dataType);
      const len = t1.args[0];
      const textual = /^(varchar|character varying|char|character)$/.test(t1.base) && len != null;
      cx.parts.push(mk({
        tag: "type-narrow", label: "type", level: "data", breaking: true, headline,
        what: `${both} ${T} stores larger or more precise values than ${S} allows.`,
        why: `Making ${T} match ${S} would shrink the type. Values already stored that do not fit are rejected by PostgreSQL, and MySQL either rejects them or, in non-strict mode, silently truncates them.`,
        checks: textual ? [{ what: `Count the rows in ${T} that are too long for ${code(s.dataType)}`, sql: `SELECT count(*) FROM ${cx.tq} WHERE char_length(${col}) > ${len};` }] : [],
        investigate: [...(textual ? [] : [`Find the largest and smallest values stored in ${code(it.name)} in ${T} and compare them with the range of ${code(s.dataType)}.`]), dependents],
        risk: `Data-dependent: the change fails, or loses data, if existing rows do not fit. ${T}'s rows are not read, so whether they do is unknown. The preview keeps the statement commented out.`,
      }));
    } else {
      cx.parts.push(mk({
        tag: "type-other", label: "type", level: "data", breaking: true, headline,
        what: `${both} These are different types, not a plain widening or narrowing.`,
        why: `A different type can change how values are compared, sorted and converted, and what the application receives from the driver. Converting existing values may need an explicit conversion and can fail on values that do not convert.`,
        investigate: [`Try the conversion on a copy of the data in ${T}, and look at rows that do not convert cleanly.`, `Check what the application expects: a number where text was returned (or the reverse) breaks comparisons.`, dependents],
        risk: `Data-dependent: whether every stored value converts is unknown. No SQL is generated for this change: review it by hand.`,
      }));
    }
  }
  if (changed(it, "Default").length) {
    same("Default");
    const fails = s.default != null && t.default == null && !t.nullable;
    cx.parts.push(mk({
      tag: "default", label: "default", level: "structural", breaking: fails,
      headline: s.default == null ? `${c} has a default in ${T} but not in ${S}` : t.default == null ? `${c} defaults to ${code(s.default)} in ${S}; ${T} has no default` : `${c} has a different default in ${S} and ${T}`,
      what: `The default of ${c} is ${val(s.default)} in ${S} and ${val(t.default)} in ${T}.`,
      why: `A default fills the column when an insert leaves it out, so the same code stores different values in each environment. Existing rows are not changed by a default.${fails ? ` ${T}'s column is NOT NULL with no default, so inserts that rely on ${S}'s default fail there.` : ""}`,
      investigate: [`Find the code paths that insert without naming ${bare}, and whether they depend on the default.`, `Check whether the default is part of business logic (a status, a timestamp, a flag) or only a convenience.`],
      risk: fails ? `Known from the schema: inserts that omit this column fail in ${T}.` : `Known from the schema: only inserts that omit the column are affected. Existing rows keep their values.`,
    }));
  }
  if (changed(it, "Identity").length) {
    same("Identity");
    cx.parts.push(mk({
      tag: "identity", label: "identity", level: "data", breaking: true,
      headline: `${c} ${s.identity ? `is an identity column in ${S}` : `is not an identity column in ${S}`}, ${t.identity ? `but is one in ${T}` : `but ${T} has none`}`,
      what: `Identity of ${c} is ${val(s.identity)} in ${S} and ${val(t.identity)} in ${T}.`,
      why: `An identity column numbers new rows by itself; ALWAYS refuses explicit values unless they are forced. Changing it changes how inserts work, and a new counter starts from its own position, which can collide with ids already stored.`,
      checks: [{ what: `Find the highest value stored in ${T}`, sql: `SELECT max(${col}) FROM ${cx.tq};` }],
      investigate: [`Check where the id counter currently stands, and make sure it is above the highest stored value.`, `Look for code that inserts explicit ids (imports, restores, copies between environments).`],
      risk: `Data-dependent: a counter that starts below existing ids causes duplicate-key errors on insert. No SQL is generated for this change: review it by hand.`,
    }));
  }
  if (changed(it, "Generated").length) {
    same("Generated");
    const g = (x: ColumnSnap) => (x.generated ? `${code(x.generated.expr)} (${x.generated.stored ? "stored" : "virtual"})` : "not generated");
    cx.parts.push(mk({
      tag: "generated", label: "generation", level: "data", breaking: true,
      headline: `${c} is computed differently in ${S} and ${T}`,
      what: `${c} is ${g(s)} in ${S} and ${g(t)} in ${T}.`,
      why: `A generated column's value is worked out by the database and cannot be written directly; a plain column holds what the application writes. Switching between them, or changing the expression, usually means recreating the column and its values.`,
      investigate: [`Check whether any code writes to this column directly (rejected for a generated column).`, `Compare the expressions side by side: a small change can alter every stored value.`],
      risk: `Data-dependent: existing values may change or be lost when a column becomes generated. No SQL is generated for this change: review it by hand.`,
    }));
  }
  if (changed(it, "Collation", "Charset").length) {
    for (const p of ["Collation", "Charset"]) same(p);
    const parts = changed(it, "Collation", "Charset").map((r) => `${r.prop.toLowerCase()} ${val(r.source)} in ${S} and ${val(r.target)} in ${T}`);
    cx.parts.push(mk({
      tag: "collation", label: "collation", level: "data", breaking: true,
      headline: `${c} uses different text rules in ${S} and ${T}`,
      what: `${c} has ${list(parts)}.`,
      why: `Collation decides how text sorts and compares (whether \`a\` equals \`A\`, how accents sort) and which values a unique index treats as duplicates. A character set that cannot hold some characters (4-byte emoji in a 3-byte set) loses them on conversion. Joins between columns with different collations can fail or skip indexes.`,
      investigate: [`Check the unique indexes and joins that involve ${bare}: values that differ today may compare as equal under the other collation.`, `Sort a sample of real values in both environments and compare the order.`],
      risk: `Data-dependent: duplicates can appear under the new rules, and index rebuilds take time. No SQL is generated for this change: review it by hand.`,
    }));
  }
  if (changed(it, "Extra").length) {
    same("Extra");
    const gain = s.extra.filter((x) => !t.extra.includes(x));
    const lose = t.extra.filter((x) => !s.extra.includes(x));
    const auto = gain.concat(lose).includes("auto_increment");
    cx.parts.push(mk({
      tag: "attributes", label: "attributes", level: "structural", breaking: auto,
      headline: `${c} has different attributes in ${S} and ${T}`,
      what: `${gain.length ? `${S} adds ${list(gain.map(code))}. ` : ""}${lose.length ? `${T} adds ${list(lose.map(code))}.` : ""}`.trim(),
      why: `\`auto_increment\` numbers new rows by itself; \`on update CURRENT_TIMESTAMP\` rewrites the column on every update; \`INVISIBLE\` hides the column from \`SELECT *\` and from inserts that do not name it. Code that relies on one behaves differently where it is missing.`,
      investigate: [`Check whether the code relies on the behavior of each attribute that differs.`],
      risk: `Known from the schema: the attribute decides how inserts and updates treat this column, so code behaves differently in each environment.`,
    }));
  }
  if (changed(it, "Enum type").length) {
    same("Enum type");
    cx.parts.push(mk({
      tag: "enum-changed", label: "enum type", level: "data", breaking: true,
      headline: `${c} uses a different enum type in ${S} and ${T}`,
      what: `The enum type of ${c} is ${val(s.enumType)} in ${S} and ${val(t.enumType)} in ${T}.`,
      why: `Two enum types accept different values and sort differently, even when their names look alike. Moving a column to another enum type has to convert every stored value.`,
      investigate: [`Compare the two types' values (see the enum items) and check that every value stored in ${T} exists in the other type.`],
      risk: `Data-dependent: values that do not exist in the new type cannot be converted. No SQL is generated for this change: review it by hand.`,
    }));
  }
}

/* Indexes ------------------------------------------------------------------------------------------------------- */

function dupCheck(cx: Cx, keys: IndexKey[], opts: { nulls: boolean; where: string | null }): Check {
  const exprs = keys.map((k) => (k.column ? sqlId(cx.cmp, k.expr) : k.expr));
  const cond = [...(opts.nulls ? [] : exprs.filter((_, i) => keys[i].column).map((e) => `${e} IS NOT NULL`)), ...(opts.where ? [`(${opts.where})`] : [])];
  return {
    what: `Look for duplicates in ${cx.T} (rows with a NULL in the columns do not count)`.replace(" (rows with a NULL in the columns do not count)", opts.nulls ? "" : " (a NULL never counts as a duplicate)"),
    sql: `SELECT ${exprs.join(", ")}, count(*) FROM ${cx.tq}${cond.length ? ` WHERE ${cond.join(" AND ")}` : ""} GROUP BY ${exprs.join(", ")} HAVING count(*) > 1 LIMIT 20;`,
  };
}

function index(cx: Cx) {
  const { it, S, T, tb, pg, cmp } = cx;
  const s = it.source as IndexSnap | null;
  const t = it.target as IndexSnap | null;
  const on = code(tb);
  const what = (x: IndexSnap) => `${x.unique ? "a unique " : "an "}${x.method} index ${code(x.name)} on ${on} (${code(keysOf(x))}${x.include.length ? `, including ${code(x.include.join(", "))}` : ""}${x.predicate ? `, only rows where ${code(x.predicate)}` : ""})`;
  const usage = (x: IndexSnap) =>
    pg
      ? `Check whether ${T} has used it: ${code(`SELECT idx_scan FROM pg_stat_user_indexes WHERE schemaname = '${targetSchema(cmp, it.schema)}' AND indexrelname = '${x.name}';`)}`
      : `Check whether ${T} has used it since it last started: ${code(`SELECT * FROM sys.schema_unused_indexes WHERE object_schema = '${targetSchema(cmp, it.schema)}' AND index_name = '${x.name}';`)}`;
  const unique = (has: string, lacks: string, x: IndexSnap, add: boolean): Part =>
    add
      ? mk({
          tag: "unique-added", label: "uniqueness", level: "data", breaking: true,
          headline: `${has} requires ${code(keysOf(x))} to be unique on ${on}; ${lacks} does not`,
          what: `${has} has ${what(x)}; ${lacks} has no unique index with that structure.`,
          why: `A unique index rejects a write that repeats a value, and code can use it to look rows up or to insert-or-update. If ${T} already holds duplicates, creating it fails.`,
          checks: [dupCheck(cx, x.keys, { nulls: x.nullsNotDistinct, where: x.predicate })],
          investigate: [`If duplicates exist, decide how to resolve them (merge, correct or delete): that is a data decision only you can make.`],
          risk: `Data-dependent: creating a unique index fails if ${T} has duplicates in these columns. ${T}'s rows are not read.`,
        })
      : mk({
          tag: "unique-extra", label: "uniqueness", level: "structural", breaking: true,
          headline: `${has} enforces uniqueness of ${code(keysOf(x))} on ${on}; ${lacks} does not`,
          what: `${has} has ${what(x)}; ${lacks} has no unique index with that structure.`,
          why: `Writes that ${lacks} accepts can be rejected by ${has} when they repeat a value. A unique index also serves lookups, so code may rely on it.`,
          investigate: [usage(x), `Find out who added it and why: ${code(x.definition)}`],
          risk: `Known from the schema: a write that repeats a value fails where the index exists. Removing it cannot fail on existing data.`,
        });
  if (it.status === "added" && s) {
    cx.parts.push(s.unique
      ? unique(S, T, s, true)
      : mk({
          tag: "index-missing", label: "missing index", level: "none", breaking: false,
          headline: `${S} has an index on ${code(keysOf(s))}, but ${T} does not`,
          what: `${S} has ${what(s)}; ${T} has no index with the same structure on ${on}.`,
          why: `An index lets the database find rows by those columns without reading the whole table, so filters, joins and sorts on them can be much faster. Whether this one helps depends on the queries that run, how large the table is and how varied the values are: it may matter a lot, or not at all.`,
          investigate: [`Find the queries in ${T} that filter, join or sort on ${code(keysOf(s))} (the slow query log, or ${pg ? code("pg_stat_statements") : "the performance schema"}).`, `Check how large ${on} is in ${T}: a small table rarely needs the index.`, `Compare the plans of one such query with ${code("EXPLAIN")} (without ANALYZE) in each environment.`],
          risk: `Not expected to change results or break queries: it only changes speed. Building it on a large table takes time and I/O${pg ? ", and blocks writes unless it is built CONCURRENTLY" : ""}.`,
        }));
    return;
  }
  if (it.status === "removed" && t) {
    cx.parts.push(t.unique
      ? unique(T, S, t, false)
      : mk({
          tag: "index-extra", label: "extra index", level: "none", breaking: false,
          headline: `${T} has an index on ${code(keysOf(t))}, but ${S} does not`,
          what: `${T} has ${what(t)}; ${S} has no index with the same structure on ${on}.`,
          why: `An extra index costs disk space and slows writes down a little, but queries in ${T} may depend on it: it may have been added by hand to speed up one slow query. Removing it is only easy to undo if its definition is kept.`,
          investigate: [usage(t), `Keep the definition before any removal: ${code(t.definition)}`],
          risk: `Not expected to break queries, but they could get slower if something relied on it. Dropping it frees space; recreating it later takes time on a large table.`,
        }));
    return;
  }
  if (!s || !t) return;
  if (changed(it, "Name").length || it.rows.some((r) => r.prop === "Name" && r.change === "info" && r.source !== r.target)) {
    cx.done.add("Name");
    cx.parts.push(mk({
      tag: "cosmetic", label: "name", level: "none", breaking: false,
      headline: `The same index has different names: ${code(s.name)} in ${S}, ${code(t.name)} in ${T}`,
      what: `${on} has an index on ${code(keysOf(s))} called ${code(s.name)} in ${S} and ${code(t.name)} in ${T}. Its structure is the same, so it is not counted as a difference.`,
      why: `A different name changes nothing for queries. It only matters to scripts that drop or rebuild the index by name.`,
      risk: `Not expected to break anything.`,
    }));
  }
  if (changed(it, "Unique").length) {
    cx.done.add("Unique");
    cx.parts.push(unique(s.unique ? S : T, s.unique ? T : S, s.unique ? s : t, s.unique));
  }
  const rows = changed(it, "Method", "Keys", "Include", "Predicate", "Nulls not distinct");
  if (rows.length) {
    for (const r of rows) cx.done.add(r.prop);
    const risky = s.unique || t.unique;
    cx.parts.push(mk({
      tag: "index-changed", label: "definition", level: risky ? "data" : "none", breaking: risky,
      headline: `${code(s.name)} is defined differently in ${S} and ${T}`,
      what: `The index ${code(s.name)} on ${on} differs: ${list(rows.map((r) => `${r.prop.toLowerCase()} is ${val(r.source)} in ${S} and ${val(r.target)} in ${T}`))}.`,
      why: `A query uses an index only when its columns, their order and its condition line up with what the query filters and sorts on, so a differently defined index can speed up some queries and not others. An index cannot be altered in place; it is rebuilt.${risky ? ` As it is unique, values that are distinct under one definition can collide under the other.` : ""}`,
      checks: s.unique ? [dupCheck(cx, s.keys, { nulls: s.nullsNotDistinct, where: s.predicate })] : [],
      investigate: [`Find the queries in ${T} that use ${code(t.name)} and check that they would still be served by ${S}'s definition.`],
      risk: risky ? `Data-dependent: rebuilding a unique index fails if ${T} holds rows that collide under the new definition.` : `Not expected to break queries; it changes which ones are fast. Rebuilding takes time on a large table.`,
    }));
  }
  if (changed(it, "Visible").length) {
    cx.done.add("Visible");
    cx.parts.push(mk({
      tag: "index-visibility", label: "visibility", level: "none", breaking: false,
      headline: `${code(s.name)} is ${s.visible ? "visible" : "invisible"} in ${S} and ${t.visible ? "visible" : "invisible"} in ${T}`,
      what: `The index ${code(s.name)} on ${on} is ${s.visible ? "visible" : "invisible"} in ${S} and ${t.visible ? "visible" : "invisible"} in ${T}.`,
      why: `An invisible index is still kept up to date on every write, but the optimizer ignores it. It is a way to test dropping an index safely, so an invisible one may be waiting to be removed or may have been hidden by mistake.`,
      investigate: [`Ask whether the invisible index is a deliberate step towards dropping it.`],
      risk: `Not expected to break queries; they may get slower where the index is invisible.`,
    }));
  }
}

/* Constraints --------------------------------------------------------------------------------------------------- */

const KIND: Record<ConstraintKind, string> = { "primary key": "a primary key", unique: "a unique constraint", "foreign key": "a foreign key", check: "a CHECK constraint", exclusion: "an exclusion constraint" };
const ACTIONS = `With ON DELETE CASCADE, deleting a parent row also deletes its child rows; with NO ACTION or RESTRICT the delete is refused while child rows exist; SET NULL keeps the children and empties their column.`;

function fkOf(cx: Cx, r: FkRef) {
  return `${code(cx.show(r.schema, r.table))} (${r.columns.join(", ")})`;
}

function constraint(cx: Cx) {
  const { it, S, T, tb, cmp } = cx;
  const s = it.source as ConstraintSnap | null;
  const t = it.target as ConstraintSnap | null;
  const on = code(tb);
  const orphan = (x: ConstraintSnap): Check => {
    const r = x.references!;
    const ref = sqlName(cmp, r.schema, r.table);
    const cols = x.columns.map((c, i) => [`c.${sqlId(cmp, c)}`, `p.${sqlId(cmp, r.columns[i] ?? c)}`]);
    return {
      what: `Count the rows in ${T} whose value has no parent row (a NULL never counts)`,
      sql: `SELECT count(*) FROM ${cx.tq} c LEFT JOIN ${ref} p ON ${cols.map(([a, b]) => `${b} = ${a}`).join(" AND ")} WHERE ${cols.map(([a]) => `${a} IS NOT NULL`).join(" AND ")} AND ${cols[0][1]} IS NULL;`,
    };
  };
  const cols = (x: ConstraintSnap) => x.columns.join(", ");
  const describe = (x: ConstraintSnap) =>
    x.kind === "foreign key" && x.references
      ? `a foreign key ${code(x.name)} from ${on} (${code(cols(x))}) to ${fkOf(cx, x.references)}, with ON DELETE ${x.references.onDelete} and ON UPDATE ${x.references.onUpdate}`
      : x.kind === "check"
        ? `a CHECK constraint ${code(x.name)} on ${on}: ${code(x.check ?? x.definition)}`
        : `${KIND[x.kind]} ${code(x.name)} on ${on} (${code(cols(x))})`;
  const added = (x: ConstraintSnap): Part => {
    const head = (what: string) => `${S} ${what}; ${T} does not`;
    switch (x.kind) {
      case "primary key":
        return mk({
          tag: "pk", label: "primary key", level: "data", breaking: true,
          headline: head(`has a primary key on ${code(cols(x))}`),
          what: `${on} has a primary key on ${code(cols(x))} in ${S}; ${T} has none.`,
          why: `A primary key guarantees every row can be told apart, and tools such as ORMs and replication rely on it. Without one, duplicate rows can appear and an update by key can touch several rows. Adding one needs unique, non-NULL values.`,
          checks: [
            { what: `Count the rows in ${T} with a NULL in the key columns`, sql: `SELECT count(*) FROM ${cx.tq} WHERE ${x.columns.map((c) => `${sqlId(cmp, c)} IS NULL`).join(" OR ")};` },
            { what: `Look for duplicates in ${T}`, sql: `SELECT ${x.columns.map((c) => sqlId(cmp, c)).join(", ")}, count(*) FROM ${cx.tq} GROUP BY ${x.columns.map((c) => sqlId(cmp, c)).join(", ")} HAVING count(*) > 1 LIMIT 20;` },
          ],
          investigate: [`If either check finds rows, decide how to fix them before adding the key.`],
          risk: `Data-dependent: adding a primary key fails if ${T} has NULLs or duplicates in these columns, and it builds an index on a possibly large table.`,
        });
      case "unique":
        return mk({
          tag: "unique-added", label: "uniqueness", level: "data", breaking: true,
          headline: head(`requires ${code(cols(x))} to be unique on ${on}`),
          what: `${S} has ${describe(x)}; ${T} has none.`,
          why: `A unique constraint rejects a write that repeats a value, and code can use it to look rows up or to insert-or-update. If ${T} already holds duplicates, adding it fails.`,
          checks: [dupCheck(cx, x.columns.map((c) => ({ expr: c, column: true, desc: false, nullsFirst: null, prefix: null, opclass: null, collation: null })), { nulls: x.nullsNotDistinct, where: null })],
          investigate: [`If duplicates exist, decide how to resolve them (merge, correct or delete): that is a data decision only you can make.`],
          risk: `Data-dependent: adding a unique constraint fails if ${T} has duplicates in these columns. ${T}'s rows are not read.`,
        });
      case "foreign key": {
        const r = x.references!;
        return mk({
          tag: "fk-added", label: "foreign key", level: "data", breaking: true,
          headline: head(`has a foreign key from ${code(`${tb} (${cols(x)})`)} to ${fkOf(cx, r)}`),
          what: `${S} has ${describe(x)}; ${T} has none.`,
          why: `A foreign key makes the database refuse a row whose value has no matching parent, and refuse deleting a parent that is still referenced. Without it ${T} can hold orphan rows, which would stop the key from being added. ${ACTIONS}`,
          checks: [orphan(x)],
          investigate: [`Check that the referenced table and columns exist in ${T}.`, `Look at how the code deletes parent rows: ON DELETE ${r.onDelete} decides whether that cascades, fails or empties the column.`, ...(cx.pg ? [`PostgreSQL does not index the referencing columns by itself; without an index, deleting a parent row scans the whole child table.`] : [])],
          risk: `Data-dependent: orphan rows in ${T} stop the key from being validated, and writes that used to succeed fail when the parent is missing. ${T}'s rows are not read.`,
        });
      }
      case "check":
        return mk({
          tag: "check-added", label: "check", level: "data", breaking: true,
          headline: head(`has a CHECK constraint on ${on}`),
          what: `${S} has ${describe(x)}; ${T} has none.`,
          why: `A CHECK constraint rejects rows that break a condition, so writes that ${T} accepts today can be refused. Existing rows that break it stop it from being added unless it is added without validating them.`,
          checks: x.check ? [{ what: `Count the rows in ${T} that break the constraint`, sql: `SELECT count(*) FROM ${cx.tq} WHERE NOT (${x.check});` }] : [],
          investigate: [`Look at the rows that break it and decide whether they are errors to fix or the constraint is too strict.`],
          risk: `Data-dependent: rows in ${T} that break the condition make adding it fail, or leave it unverified for old rows. ${T}'s rows are not read.`,
        });
      default:
        return mk({
          tag: "constraint-changed", label: "constraint", level: "unknown", breaking: true,
          headline: head(`has ${KIND[x.kind]} on ${on}`),
          what: `${S} has ${describe(x)}: ${code(x.definition)}; ${T} has none.`,
          why: `An exclusion constraint rejects rows that overlap another row under some rule, so writes can be refused.`,
          risk: `Whether existing rows in ${T} satisfy it is unknown. No SQL is generated for this: review it by hand.`,
        });
    }
  };
  const extra = (x: ConstraintSnap): Part => {
    const tag: Tag = x.kind === "unique" ? "unique-extra" : x.kind === "foreign key" ? "fk-extra" : x.kind === "check" ? "check-extra" : x.kind === "primary key" ? "pk" : "constraint-changed";
    return mk({
      tag, label: x.kind, level: "structural", breaking: true,
      headline: `${T} has ${KIND[x.kind]} on ${on}; ${S} does not`,
      what: `${T} has ${describe(x)}; ${S} has none.`,
      why: `Writes that ${S} accepts can be refused by ${T}. Making ${T} match ${S} would drop the constraint and the protection it gives${x.kind === "foreign key" ? ", so orphan rows could appear" : x.kind === "unique" || x.kind === "primary key" ? ", so duplicates could appear" : ""}.`,
      investigate: [`Find out who added it and why: ${code(x.definition)}`, `Check whether the application depends on it (for example an insert-or-update that names this key).`],
      risk: `Known from the schema: a write that breaks the constraint fails in ${T}. Removing the constraint cannot fail on existing data, but the protection is gone.`,
    });
  };
  if (it.status === "added" && s) return void cx.parts.push(added(s));
  if (it.status === "removed" && t) return void cx.parts.push(extra(t));
  if (!s || !t) return;
  if (it.rows.some((r) => r.prop === "Name" && r.change !== "same" && r.source !== r.target)) {
    cx.done.add("Name");
    cx.parts.push(mk({
      tag: "cosmetic", label: "name", level: "none", breaking: false,
      headline: `The same constraint has different names: ${code(s.name)} in ${S}, ${code(t.name)} in ${T}`,
      what: `${on} has ${KIND[s.kind]} on ${code(cols(s))} called ${code(s.name)} in ${S} and ${code(t.name)} in ${T}. Its definition is the same, so it is not counted as a difference.`,
      why: `A different name changes nothing for queries. It only matters to scripts that drop or rename the constraint by name.`,
      risk: `Not expected to break anything.`,
    }));
  }
  if (changed(it, "Kind").length) {
    cx.done.add("Kind");
    cx.parts.push(mk({
      tag: "constraint-changed", label: "kind", level: "data", breaking: true,
      headline: `${code(s.name)} is ${KIND[s.kind]} in ${S} but ${KIND[t.kind]} in ${T}`,
      what: `${code(s.name)} on ${on} is ${KIND[s.kind]} in ${S} and ${KIND[t.kind]} in ${T}.`,
      why: `These constraints protect different things, so the same name means different guarantees in each environment.`,
      risk: `Data-dependent. No SQL is generated for this change: review it by hand.`,
    }));
  }
  if (s.kind === "foreign key" && changed(it, "Columns", "References", "On update", "On delete", "Match").length) {
    const rows = changed(it, "Columns", "References", "On update", "On delete", "Match");
    for (const r of rows) cx.done.add(r.prop);
    const acts = rows.some((r) => r.prop === "On delete" || r.prop === "On update");
    cx.parts.push(mk({
      tag: "fk-changed", label: "foreign key", level: "data", breaking: true,
      headline: `The foreign key ${code(s.name)} on ${on} differs between ${S} and ${T}`,
      what: `${list(rows.map((r) => `${r.prop} is ${val(r.source)} in ${S} and ${val(r.target)} in ${T}`))}.`,
      why: `${rows.some((r) => r.prop === "References" || r.prop === "Columns") ? `The key points at different data, so it protects different rows. ` : ""}${acts ? `${ACTIONS} ` : ""}A foreign key cannot be altered in place: it is dropped and added again, and the new one has to be checked against the rows already stored.`,
      checks: s.references ? [orphan(s)] : [],
      investigate: [`Look at how the code deletes or updates parent rows, and whether it relies on cascading.`, `Make sure the referenced columns exist and are unique in ${T}.`],
      risk: `Data-dependent: a different action changes what deleting a parent does (a cascade can remove many rows), and orphans in ${T} stop the new key from validating.`,
    }));
  }
  if (s.kind === "primary key" && changed(it, "Columns").length) {
    cx.done.add("Columns");
    cx.parts.push(mk({
      tag: "pk", label: "primary key", level: "data", breaking: true,
      headline: `The primary key of ${on} covers different columns in ${S} and ${T}`,
      what: `The primary key of ${on} is ${code(cols(s))} in ${S} and ${code(cols(t))} in ${T}.`,
      why: `The key decides which rows are the same row. Other tables' foreign keys, ORMs, replication and upserts all rely on it, so changing it affects everything built on top.`,
      investigate: [`List the foreign keys that reference the key's columns.`, `Check that the new key's columns are unique and never NULL in ${T}.`],
      risk: `Data-dependent, and wide: dependents of the key have to change with it. No SQL is generated for this change: review it by hand.`,
    }));
  }
  if (s.kind === "unique" && changed(it, "Columns", "Nulls not distinct").length) {
    for (const p of ["Columns", "Nulls not distinct"]) cx.done.add(p);
    cx.parts.push(mk({
      tag: "unique-added", label: "uniqueness", level: "data", breaking: true,
      headline: `The unique constraint ${code(s.name)} on ${on} differs between ${S} and ${T}`,
      what: `${cols(s) === cols(t) ? `It covers ${code(cols(s))} on both sides` : `It covers ${code(cols(s))} in ${S} and ${code(cols(t))} in ${T}`}${s.nullsNotDistinct !== t.nullsNotDistinct ? `; NULLS NOT DISTINCT is ${s.nullsNotDistinct ? "on" : "off"} in ${S} and ${t.nullsNotDistinct ? "on" : "off"} in ${T}` : ""}.`,
      why: `${cols(s) !== cols(t) ? `The constraint rejects repeats of different columns on each side` : `With NULLS NOT DISTINCT, two rows holding NULL count as repeats and the second is rejected; without it, any number of NULLs is allowed`}, so values that are fine today can collide under the other definition. It is rebuilt rather than altered.`,
      checks: [dupCheck(cx, s.columns.map((c) => ({ expr: c, column: true, desc: false, nullsFirst: null, prefix: null, opclass: null, collation: null })), { nulls: s.nullsNotDistinct, where: null })],
      investigate: [`If duplicates exist, decide how to resolve them first.`],
      risk: `Data-dependent: rebuilding fails if ${T} holds rows that collide under the new definition.`,
    }));
  }
  const rest = changed(it, "Check", "Deferrable", "Validated", "Enforced", "Nulls not distinct").filter((r) => !cx.done.has(r.prop));
  for (const r of rest) {
    cx.done.add(r.prop);
    const bad = r.prop === "Validated" || r.prop === "Enforced";
    cx.parts.push(mk({
      tag: "constraint-changed", label: r.prop.toLowerCase(), level: "data", breaking: true,
      headline: `${code(s.name)} on ${on} has a different ${r.prop.toLowerCase()} setting in ${S} and ${T}`,
      what: `${r.prop} of ${code(s.name)} is ${val(r.source)} in ${S} and ${val(r.target)} in ${T}.`,
      why: r.prop === "Validated"
        ? `A constraint that is NOT VALID checks new and changed rows but has never been verified against the rows already stored, so they may still break it.`
        : r.prop === "Enforced"
          ? `A constraint that is not enforced is recorded but never checked, so rows can break it without an error.`
          : r.prop === "Check"
            ? `Rows that pass one expression can fail the other, so the same write can succeed in one environment and fail in the other. The comparison uses the text the catalog prints.`
            : `This changes when the constraint is checked or what counts as a duplicate, so the same write can behave differently in each environment.`,
      investigate: [`Compare the two definitions: ${code(s.definition)} in ${S} and ${code(t.definition)} in ${T}.`],
      risk: bad ? `Data-dependent: verifying or enforcing the constraint fails if existing rows in ${T} break it.` : `Data-dependent: a stricter constraint refuses writes the other environment accepts.`,
    }));
  }
}

/* Views, enums, sequences ---------------------------------------------------------------------------------------- */

function view(cx: Cx) {
  const { it, S, T, cmp } = cx;
  const s = it.source as ViewSnap | null;
  const t = it.target as ViewSnap | null;
  const v = code(cx.show(it.schema, it.name));
  const noun = (x: ViewSnap | null) => (x?.materialized ? "materialized view" : "view");
  if (it.status === "added" && s) {
    cx.parts.push(mk({
      tag: "view-missing", label: "missing view", level: "structural", breaking: true,
      headline: `${S} has ${noun(s)} ${v}; ${T} does not`,
      what: `The ${noun(s)} ${v} (${plural(s.columns.length, "column")}) exists in ${S} but not in ${T}.`,
      why: `Code that reads it fails in ${T} until it exists. Creating it also needs every table and column its query mentions to exist in ${T}.`,
      investigate: [`Read the definition and check that every table and column it uses exists in ${T}, including ones that are also listed as missing.`],
      risk: `Known from the schema: anything that reads this view fails in ${T} until it is created.`,
    }));
    return;
  }
  if (it.status === "removed" && t) {
    cx.parts.push(mk({
      tag: "view-extra", label: "extra view", level: "structural", breaking: true,
      headline: `${T} has ${noun(t)} ${v}; ${S} does not`,
      what: `The ${noun(t)} ${v} exists in ${T} but not in ${S}.`,
      why: `Reports, jobs or other views in ${T} may still read it. Making ${T} match ${S} would drop it, and other views that use it can stop the drop.`,
      investigate: [`Search the code, reports and other views for uses of ${v}.`, `Keep its definition before any removal.`],
      risk: `Anything that still reads it fails once it is dropped. The comparison cannot see that code.`,
    }));
    return;
  }
  if (!s || !t) return;
  const rows = changed(it, "Materialized", "Definition", "Columns");
  for (const r of rows) cx.done.add(r.prop);
  const added = s.columns.filter((c) => !t.columns.includes(c));
  const dropped = t.columns.filter((c) => !s.columns.includes(c));
  if (changed(it, "Materialized").length) {
    cx.parts.push(mk({
      tag: "view-changed", label: "materialized", level: "data", breaking: true,
      headline: `${v} is a ${noun(s)} in ${S} but a ${noun(t)} in ${T}`,
      what: `${v} is a ${noun(s)} in ${S} and a ${noun(t)} in ${T}.`,
      why: `A materialized view stores its result and goes stale until it is refreshed; a plain view runs its query every time. Code sees different data freshness and speed.`,
      investigate: [`Check how ${S} refreshes it, and whether ${T} needs the same schedule.`],
      risk: `Changing it means dropping and recreating the view. No SQL is generated for this change: review it by hand.`,
    }));
  }
  if (changed(it, "Definition", "Columns").length) {
    const cols = added.length || dropped.length;
    cx.parts.push(mk({
      tag: "view-changed", label: "definition", level: cols ? "structural" : "unknown", breaking: true,
      headline: `${v} is defined differently in ${S} and ${T}`,
      what: `The query behind ${v} differs between ${S} and ${T}.${added.length ? ` ${S} also returns ${list(added.map(code))}.` : ""}${dropped.length ? ` ${T} also returns ${list(dropped.map(code))}.` : ""}`,
      why: `Code reading the view gets different columns or rows. The comparison uses the text the catalog prints, so a reformatted but equivalent query shows up too: read both definitions before concluding that the logic differs. Replacing a view can also fail when other views depend on its columns.`,
      investigate: [`Read both definitions side by side and decide whether the difference is logic or formatting.`, `Check which views and reports read ${v}.`, `Run the same query against each environment and compare a few rows, if that is safe.`],
      risk: cols ? `Known from the schema: the columns the view returns differ, so code that names them can fail.` : `Whether the two queries return the same rows is unknown: the text differs, and it may only be formatting.`,
    }));
  }
  for (const r of it.rows.filter((x) => x.change === "changed" && !cx.done.has(x.prop))) {
    cx.done.add(r.prop);
    cx.parts.push(mk({
      tag: "view-changed", label: r.prop.toLowerCase(), level: "structural", breaking: true,
      headline: `${r.prop} of ${v} differs between ${S} and ${T}`,
      what: `${r.prop} of ${v} is ${val(r.source)} in ${S} and ${val(r.target)} in ${T}.`,
      why: `View options decide how the view is checked and whose privileges its query runs with, so it can show different rows or refuse writes in one environment.`,
      risk: `Known from the schema: the view behaves differently in each environment.`,
    }));
  }
  void cmp;
}

function enumType(cx: Cx) {
  const { it, S, T } = cx;
  const s = it.source as EnumSnap | null;
  const t = it.target as EnumSnap | null;
  const e = code(cx.show(it.schema, it.name));
  if (it.status === "added" && s) {
    cx.parts.push(mk({
      tag: "enum-append", label: "missing enum", level: "structural", breaking: true,
      headline: `${S} has enum type ${e}; ${T} does not`,
      what: `The enum type ${e} (${s.values.map(code).join(", ")}) exists in ${S} but not in ${T}.`,
      why: `Columns that use it, and code that writes its values, fail in ${T} until it exists.`,
      investigate: [`Check the columns listed as missing or changed: they probably use this type.`],
      risk: `Known from the schema: anything that uses this type fails in ${T} until it is created.`,
    }));
    return;
  }
  if (it.status === "removed" && t) {
    cx.parts.push(mk({
      tag: "enum-changed", label: "extra enum", level: "data", breaking: true,
      headline: `${T} has enum type ${e}; ${S} does not`,
      what: `The enum type ${e} (${t.values.map(code).join(", ")}) exists in ${T} but not in ${S}.`,
      why: `Columns in ${T} may still use it, and a type that is in use cannot be dropped.`,
      checks: [{ what: `Find the columns in ${T} that use it`, sql: `SELECT table_schema, table_name, column_name FROM information_schema.columns WHERE udt_schema = '${targetSchema(cx.cmp, it.schema)}' AND udt_name = '${it.name.replace(/'/g, "''")}';` }],
      investigate: [`Check the code for uses of the type's values.`],
      risk: `Dropping a type that columns use fails; dropping it after moving the columns loses nothing but the type itself.`,
    }));
    return;
  }
  if (!s || !t) return;
  cx.done.add("Values");
  const extra = s.values.filter((v) => !t.values.includes(v));
  const gone = t.values.filter((v) => !s.values.includes(v));
  const order = s.values.filter((v) => t.values.includes(v)).join("\u0000") !== t.values.filter((v) => s.values.includes(v)).join("\u0000");
  if (!gone.length && !order && extra.length) {
    cx.parts.push(mk({
      tag: "enum-append", label: "values", level: "structural", breaking: true,
      headline: `${e} has ${plural(extra.length, "more value")} in ${S} than in ${T}`,
      what: `${S} lists ${list(extra.map(code))} in ${e}; ${T} does not.`,
      why: `Code written for ${S} may store ${extra.length === 1 ? "that value" : "those values"}; ${T} refuses any value outside the type. Adding a value does not rewrite the table, and the new value cannot be used until the statement that adds it has been committed.`,
      investigate: [`Check whether the code deployed to ${T} can already write the new values.`],
      risk: `Known from the schema: writes of the new values fail in ${T} until they are added. Adding them cannot fail on existing rows.`,
    }));
    return;
  }
  cx.parts.push(mk({
    tag: "enum-changed", label: "values", level: "data", breaking: true,
    headline: `${e} has different values in ${S} and ${T}`,
    what: `${e} lists ${s.values.map(code).join(", ")} in ${S} and ${t.values.map(code).join(", ")} in ${T}.${gone.length ? ` Only ${T} has ${list(gone.map(code))}.` : ""}${order ? ` The shared values are in a different order.` : ""}`,
    why: `PostgreSQL cannot remove or reorder enum values in place. Rows holding a value the other side lacks cannot be represented there, and the order decides how values sort and compare.`,
    checks: gone.length ? [{ what: `Count the rows in ${T} that hold a value ${S} does not list (repeat per column that uses the type)`, sql: `SELECT count(*) FROM <table> WHERE <column> IN (${gone.map((v) => `'${v.replace(/'/g, "''")}'`).join(", ")});` }] : [],
    investigate: [`Find every column that uses the type, and decide what rows holding a removed value should become.`],
    risk: `Data-dependent: removing or reordering values needs a new type and a conversion of every column that uses it. No SQL is generated for this change: review it by hand.`,
  }));
}

function sequence(cx: Cx) {
  const { it, S, T } = cx;
  const s = it.source as SeqSnap | null;
  const t = it.target as SeqSnap | null;
  const q = code(cx.show(it.schema, it.name));
  if (it.status === "added" && s) {
    cx.parts.push(mk({
      tag: "sequence-missing", label: "missing sequence", level: "structural", breaking: true,
      headline: `${S} has sequence ${q}; ${T} does not`,
      what: `The sequence ${q} exists in ${S} but not in ${T}${s.ownedBy ? `; it belongs to ${code(s.ownedBy)}` : ""}.`,
      why: `Defaults and code that take numbers from it fail in ${T} until it exists. A new sequence starts from its own start value, so it needs to be set past the highest id already stored.`,
      investigate: [`Check the columns whose default uses this sequence.`],
      risk: `Known from the schema: anything that takes numbers from it fails in ${T} until it is created.`,
    }));
    return;
  }
  if (it.status === "removed" && t) {
    cx.parts.push(mk({
      tag: "sequence-extra", label: "extra sequence", level: "structural", breaking: true,
      headline: `${T} has sequence ${q}; ${S} does not`,
      what: `The sequence ${q} exists in ${T} but not in ${S}${t.ownedBy ? `; it belongs to ${code(t.ownedBy)}` : ""}.`,
      why: `Column defaults in ${T} may still take numbers from it; dropping it makes those inserts fail.`,
      checks: [{ what: `Find the column defaults in ${T} that use it`, sql: `SELECT table_schema, table_name, column_name FROM information_schema.columns WHERE column_default LIKE '%${it.name.replace(/'/g, "''")}%';` }],
      investigate: [`Check where the sequence's current value stands before anything is removed.`],
      risk: `Anything that still takes numbers from it fails once it is dropped. The comparison cannot see that code.`,
    }));
    return;
  }
  if (!s || !t) return;
  const rows = changed(it, "Type", "Start", "Increment", "Min", "Max", "Cache", "Cycle", "Owned by");
  for (const r of rows) cx.done.add(r.prop);
  if (!rows.length) return;
  cx.parts.push(mk({
    tag: "sequence-changed", label: "parameters", level: "structural", breaking: false,
    headline: `The sequence ${q} is set up differently in ${S} and ${T}`,
    what: `${list(rows.map((r) => `${r.prop} is ${val(r.source)} in ${S} and ${val(r.target)} in ${T}`))}.`,
    why: `These settings decide which numbers new rows get and when the sequence runs out or wraps around: a lower maximum is reached sooner, and a cycling sequence repeats numbers. The current value is not compared: it moves with every insert.`,
    investigate: [`Check where the sequence's current value stands in ${T}, and how much room is left before its maximum.`],
    risk: `Known from the schema: only numbers handed out from now on are affected. A lower maximum than the current value cannot be applied.`,
  }));
}

/* Putting it together -------------------------------------------------------------------------------------------- */

const HANDLERS: Record<Item["kind"], (cx: Cx) => void> = { schema, table, column, index, constraint, view, enum: enumType, sequence };

/** Every way `it` differs, as parts. Empty for items that are the same. */
export function analyze(it: Item, cmp: Comparison): Part[] {
  if (it.status === "same") return [];
  const cx = context(it, cmp);
  const subject = it.kind === "column" ? `${cx.tb}.${it.name}` : it.kind === "table" ? cx.tb : it.kind === "schema" ? it.name : cx.show(it.schema, it.name);
  if (it.status === "uncertain") {
    const unc = it.rows.filter((r) => r.change === "uncertain");
    cx.parts.push(mk({
      tag: "uncertain", label: "unclear", level: "unknown", breaking: false,
      headline: `Cannot tell whether ${code(subject)} differs between ${cx.S} and ${cx.T}`,
      what: `It could not be established whether ${code(subject)} is the same in ${cx.S} and ${cx.T}.${it.notes.length ? ` ${it.notes.join(" ")}` : ""}${unc.length ? ` Unsure about ${list(unc.map((r) => r.prop.toLowerCase()))}.` : ""}`,
      why: `Either a real difference is hidden (an object or definition this account may not read), or the two sides are written differently but may mean the same. It is counted neither as a difference nor as a match.`,
      investigate: [`Compare the two definitions in the detail view by eye.`, `If something is hidden, ask a user with wider privileges (the owner of the schema, or one who may read definitions) to check.`],
      risk: `Unknown whether this matters.`,
    }));
    return cx.parts;
  }
  HANDLERS[it.kind](cx);
  // An object on one side only is explained by its handler; its one-sided rows are not separate differences.
  const present = it.status === "modified";
  for (const r of it.rows.filter((x) => present && x.change === "changed" && !cx.done.has(x.prop) && !["Position", "Exists"].includes(x.prop))) {
    if (cx.parts.some((p) => p.tag === "table-changed" || p.tag === "schema")) break;
    cx.parts.push(mk({
      tag: "cosmetic", label: r.prop.toLowerCase(), level: "unknown", breaking: false,
      headline: `${r.prop} of ${code(subject)} differs between ${cx.S} and ${cx.T}`,
      what: `${r.prop} is ${val(r.source)} in ${cx.S} and ${val(r.target)} in ${cx.T}.`,
      why: `There is no specific guidance for this property: it differs, and whether that matters depends on how the application uses it.`,
      risk: `Unknown whether this matters.`,
    }));
  }
  const unc = it.rows.filter((r) => r.change === "uncertain");
  if (unc.length)
    cx.parts.push(mk({
      tag: "uncertain", label: "unclear", level: "unknown", breaking: false,
      headline: `Cannot tell whether ${list(unc.map((r) => r.prop.toLowerCase()))} of ${code(subject)} differ`,
      what: `${list(unc.map((r) => `${r.prop} is ${val(r.source)} in ${cx.S} and ${val(r.target)} in ${cx.T}`))}; they may only be written differently.`,
      why: `The two texts differ, but they cannot be proved to mean something different. They are counted neither as a difference nor as a match.`,
      investigate: [`Read the two values side by side and decide whether they mean the same.`],
      risk: `Unknown whether this matters.`,
    }));
  if (!cx.parts.length)
    cx.parts.push(mk({
      tag: "cosmetic", label: "reference", level: "none", breaking: false,
      headline: `${code(subject)} differs only in properties shown for reference`,
      what: `Only properties not counted as differences (a name, a position or a definer) differ between ${cx.S} and ${cx.T}.`,
      why: `They change nothing for queries.`,
      risk: `Not expected to break anything.`,
    }));
  return cx.parts;
}

const SEVERITY: Risk[] = ["none", "structural", "unknown", "data"];
const worst = (xs: Risk[]) => xs.reduce((a, b) => (SEVERITY.indexOf(b) > SEVERITY.indexOf(a) ? b : a), "none" as Risk);

export function explainItem(item: Item, cmp: Comparison): Explanation | null {
  if (item.status === "same") return null;
  const ps = analyze(item, cmp);
  const cx = context(item, cmp);
  const subject = item.kind === "column" ? `${cx.tb}.${item.name}` : item.kind === "table" ? cx.tb : item.kind === "schema" ? item.name : cx.show(item.schema, item.name);
  return {
    headline: ps.length === 1 ? ps[0].headline : `${code(subject)} differs between ${cx.S} and ${cx.T} in ${list(uniq(ps.map((p) => p.label)))}`,
    what: ps.map((p) => p.what).join(" "),
    why: uniq(ps.map((p) => p.why)).join(" "),
    investigate: uniq(ps.flatMap((p) => p.investigate)),
    risk: { level: worst(ps.map((p) => p.level)), text: uniq(ps.map((p) => p.risk)).join(" ") },
    compat: unmet(item, cmp).map((n) => needText(n, cmp)),
  };
}

export const breaking = (item: Item, cmp: Comparison) => analyze(item, cmp).some((p) => p.breaking);

export function summarize(cmp: Comparison): Summary {
  const out: Summary = { tables: { added: 0, removed: 0, modified: 0 }, columns: 0, indexes: 0, constraints: 0, views: 0, enums: 0, sequences: 0, uncertain: 0, same: 0 };
  for (const i of cmp.items) {
    if (i.status === "same") out.same++;
    else if (i.status === "uncertain") out.uncertain++;
    else if (i.kind === "table") out.tables[i.status]++;
    else if (i.kind === "column") out.columns++;
    else if (i.kind === "index") out.indexes++;
    else if (i.kind === "constraint") out.constraints++;
    else if (i.kind === "view") out.views++;
    else if (i.kind === "enum") out.enums++;
    else if (i.kind === "sequence") out.sequences++;
  }
  return out;
}

/* Findings ------------------------------------------------------------------------------------------------------- */

interface Group {
  category: Finding["category"];
  rank: number;
  confidence: Confidence;
  noun: string;
  /** The noun's plural, when it is not the noun and "s". */
  many?: string;
  /** What is true of the group (after "3 columns: "). */
  pred: (S: string, T: string, n: number) => string;
  detail: (S: string, T: string) => string;
  /** The finding rests on an object being absent, which a partial comparison cannot prove. */
  absence?: boolean;
}

const G: Partial<Record<Tag, Group>> = {
  pk: { category: "manual", rank: 9, confidence: "high", noun: "primary key", pred: (S, T, n) => `${n === 1 ? "differs" : "differ"} between ${S} and ${T}`, detail: (S, T) => `A primary key decides which rows are the same row, and other tables, tools and upserts rely on it. Check ${T}'s rows for NULLs and duplicates before adding or changing one.` },
  "notnull-tighten": { category: "breaking", rank: 10, confidence: "high", noun: "column", pred: (S, T) => `NOT NULL in ${S}, nullable in ${T}`, detail: (S, T) => `Adding NOT NULL to ${T} fails if any existing row holds NULL. Count the NULLs first, and check which code can still write them.` },
  "unique-added": { category: "constraint", rank: 11, confidence: "high", noun: "unique constraint", pred: (S, T) => `required by ${S}, missing or different in ${T}`, detail: (S, T) => `Creating a unique constraint fails if ${T} already holds duplicates in those columns. Look for duplicates before anything is created.` },
  "type-narrow": { category: "breaking", rank: 12, confidence: "high", noun: "column", pred: (S, T) => `narrower type in ${S} than in ${T}`, detail: (S, T) => `Shrinking a type in ${T} fails, or loses data, if stored values do not fit. Check the largest values stored.` },
  "enum-changed": { category: "manual", rank: 13, confidence: "high", noun: "enum difference", pred: (S, T) => `values or types differ between ${S} and ${T}`, detail: () => `Removing or reordering enum values needs a new type and a conversion of every column that uses it. Check which rows hold values that differ.` },
  "type-other": { category: "breaking", rank: 14, confidence: "high", noun: "column", pred: (S, T) => `different type in ${S} and ${T}`, detail: (S, T) => `A different type can change comparisons, sorting and what the application receives, and ${T}'s values may not all convert. Try the conversion on a copy.` },
  "fk-added": { category: "foreign-key", rank: 15, confidence: "high", noun: "foreign key", pred: (S, T) => `only in ${S}`, detail: (S, T) => `Adding a foreign key fails if ${T} has orphan rows (a value with no parent). Run the orphan check for each before anything is created.` },
  "fk-changed": { category: "foreign-key", rank: 16, confidence: "high", noun: "foreign key", pred: (S, T) => `defined differently in ${S} and ${T}`, detail: () => `A different ON DELETE or ON UPDATE action changes what deleting or changing a parent row does, and a cascade can remove many rows. Check how the code deletes parents.` },
  "check-added": { category: "constraint", rank: 17, confidence: "high", noun: "CHECK constraint", pred: (S, T) => `only in ${S}`, detail: (S, T) => `Adding a CHECK constraint fails if rows in ${T} break it. Count the violating rows first.` },
  identity: { category: "manual", rank: 18, confidence: "high", noun: "column", pred: (S, T) => `identity differs between ${S} and ${T}`, detail: () => `The counter of an identity column has to stay above the ids already stored. Review each by hand.` },
  generated: { category: "manual", rank: 19, confidence: "high", noun: "column", pred: (S, T) => `computed differently in ${S} and ${T}`, detail: () => `Switching a column between generated and plain, or changing its expression, usually means recreating it. Review each by hand.` },
  collation: { category: "manual", rank: 20, confidence: "high", noun: "column", pred: (S, T) => `different collation or character set in ${S} and ${T}`, detail: () => `Collation decides how text compares and which values a unique index sees as duplicates. Review each by hand.` },
  "table-missing": { category: "breaking", rank: 21, confidence: "high", noun: "table", pred: (S, T) => `in ${S}, missing from ${T}`, detail: (S, T) => `Code that uses these tables fails in ${T} until they exist. Creating a table does not touch existing data.`, absence: true },
  "column-missing": { category: "breaking", rank: 22, confidence: "high", noun: "column", pred: (S, T) => `in ${S}, missing from ${T}`, detail: (S, T) => `Code that uses these columns fails in ${T} until they exist. A NOT NULL column without a default also needs a value for every existing row.`, absence: true },
  "notnull-loosen": { category: "breaking", rank: 23, confidence: "high", noun: "column", pred: (S, T) => `nullable in ${S}, NOT NULL in ${T}`, detail: (S, T) => `Code written for ${S} may store NULL where ${T} refuses it. Dropping the constraint is quick and cannot fail on existing rows.` },
  "enum-append": { category: "breaking", rank: 24, confidence: "high", noun: "enum difference", pred: (S, T) => `${S} has more values or types than ${T}`, detail: (S, T) => `Code written for ${S} may write values that ${T} does not know. Adding values does not touch existing rows.`, absence: true },
  "view-missing": { category: "breaking", rank: 25, confidence: "high", noun: "view", pred: (S, T) => `in ${S}, missing from ${T}`, detail: (S, T) => `Code that reads these fails in ${T} until they exist, and each needs every table and column it uses to exist in ${T}.`, absence: true },
  "sequence-missing": { category: "breaking", rank: 26, confidence: "high", noun: "sequence", pred: (S, T) => `in ${S}, missing from ${T}`, detail: (S, T) => `Defaults and code that take numbers from them fail in ${T} until they exist.`, absence: true },
  "view-changed": { category: "breaking", rank: 27, confidence: "medium", noun: "view", pred: (S, T) => `defined differently in ${S} and ${T}`, detail: () => `Code reading these views gets different columns or rows. The comparison uses printed text, so a reformatted but equivalent query also shows up: read both definitions.` },
  "unique-extra": { category: "constraint", rank: 30, confidence: "high", noun: "unique constraint", pred: (S, T) => `only in ${T}`, detail: (S, T) => `${T} refuses writes that repeat a value; ${S} accepts them. Check whether the application depends on the constraint.`, absence: true },
  "fk-extra": { category: "foreign-key", rank: 31, confidence: "high", noun: "foreign key", pred: (S, T) => `only in ${T}`, detail: (S, T) => `${T} refuses rows with no parent that ${S} accepts. Making ${T} match would drop the protection.`, absence: true },
  "check-extra": { category: "constraint", rank: 32, confidence: "high", noun: "CHECK constraint", pred: (S, T) => `only in ${T}`, detail: (S, T) => `${T} refuses rows that ${S} accepts. Check why the constraint exists before removing it.`, absence: true },
  "constraint-changed": { category: "constraint", rank: 33, confidence: "high", noun: "constraint", pred: (S, T, n) => `${n === 1 ? "differs" : "differ"} between ${S} and ${T}`, detail: (S, T) => `The same write can succeed in one environment and fail in the other. Compare the definitions.` },
  default: { category: "breaking", rank: 40, confidence: "high", noun: "column", pred: (S, T) => `default differs between ${S} and ${T}`, detail: () => `Inserts that leave the column out get different values in each environment. Existing rows are not changed.` },
  attributes: { category: "breaking", rank: 41, confidence: "high", noun: "column", pred: (S, T) => `attributes differ between ${S} and ${T}`, detail: () => `Auto-increment, update triggers and invisibility change how inserts and updates treat the column.` },
  "type-widen": { category: "breaking", rank: 42, confidence: "high", noun: "column", pred: (S, T) => `wider type in ${S} than in ${T}`, detail: () => `Widening keeps every stored value valid and is usually straightforward. Some widenings rewrite the table under a lock.` },
  "table-changed": { category: "breaking", rank: 43, confidence: "high", noun: "table", pred: (S, T) => `properties differ between ${S} and ${T}`, detail: () => `Whole-table properties such as the storage engine change how every query and write behaves.` },
  "table-extra": { category: "destructive", rank: 50, confidence: "high", noun: "table", pred: (S, T) => `only in ${T}`, detail: (S, T) => `Making ${T} match ${S} would drop these tables with every row in them. Ask who owns them first.`, absence: true },
  "column-extra": { category: "destructive", rank: 51, confidence: "high", noun: "column", pred: (S, T) => `only in ${T}`, detail: (S, T) => `Making ${T} match ${S} would drop these columns and their data. A NOT NULL column without a default also makes inserts from code that does not know it fail.`, absence: true },
  "view-extra": { category: "destructive", rank: 52, confidence: "high", noun: "view", pred: (S, T) => `only in ${T}`, detail: (S, T) => `Reports or jobs in ${T} may still read these. Search for uses before any are dropped.`, absence: true },
  "sequence-extra": { category: "destructive", rank: 53, confidence: "high", noun: "sequence", pred: (S, T) => `only in ${T}`, detail: (S, T) => `Column defaults in ${T} may still take numbers from these.`, absence: true },
  "sequence-changed": { category: "breaking", rank: 54, confidence: "high", noun: "sequence", pred: (S, T) => `set up differently in ${S} and ${T}`, detail: () => `Sequence settings decide which numbers new rows get and when the numbers run out. The current value is not compared.` },
  "index-changed": { category: "index", rank: 60, confidence: "medium", noun: "index", many: "indexes", pred: (S, T) => `defined differently in ${S} and ${T}`, detail: () => `A differently defined index serves different queries. Compare it with the queries that use it.` },
  "index-missing": { category: "index", rank: 61, confidence: "medium", noun: "index", many: "indexes", pred: (S, T) => `in ${S}, missing from ${T}`, detail: (S, T) => `An index helps queries that filter, join or sort on its columns. Whether these help in ${T} depends on the queries, the table sizes and how varied the values are.`, absence: true },
  "index-extra": { category: "index", rank: 62, confidence: "medium", noun: "index", many: "indexes", pred: (S, T) => `only in ${T}`, detail: (S, T) => `Extra indexes cost space and slow writes, but ${T}'s queries may depend on them. Check their usage before removing any.`, absence: true },
  "index-visibility": { category: "index", rank: 63, confidence: "medium", noun: "index", many: "indexes", pred: (S, T) => `visibility differs between ${S} and ${T}`, detail: () => `An invisible index is maintained but ignored by the optimizer.` },
  schema: { category: "breaking", rank: 64, confidence: "high", noun: "schema difference", pred: (S, T) => `between ${S} and ${T}`, detail: () => `Schema-level differences affect objects created from now on, or everything inside the schema.` },
  uncertain: { category: "manual", rank: 80, confidence: "low", noun: "difference", pred: (S, T, n) => (n === 1 ? "cannot tell whether it differs" : "cannot tell whether they differ"), detail: (S, T) => `Either something is hidden from this account, or the two sides are written differently but may mean the same. They are not counted as differences.` },
};

const PARTIAL = ` This comparison is partial, so an object reported as missing may exist but be hidden from this account.`;

export function findings(cmp: Comparison): Finding[] {
  const S = sideName(cmp, "source");
  const T = sideName(cmp, "target");
  const groups = new Map<Tag, { parts: Part[]; ids: string[] }>();
  const compat = new Map<string, string[]>();
  for (const it of cmp.items) {
    for (const p of analyze(it, cmp)) {
      const g = groups.get(p.tag) ?? { parts: [], ids: [] };
      g.parts.push(p);
      if (!g.ids.includes(it.id)) g.ids.push(it.id);
      groups.set(p.tag, g);
    }
    for (const n of unmet(it, cmp)) compat.set(it.id, [...(compat.get(it.id) ?? []), needText(n, cmp)]);
  }
  const ranked: [number, Finding][] = [];
  for (const [tag, g] of groups) {
    const def = G[tag];
    if (!def) continue;
    const n = g.ids.length;
    const single = n === 1 && g.parts.length === 1;
    ranked.push([
      def.rank,
      {
        key: tag,
        title: single ? g.parts[0].headline : `${plural(n, def.noun, def.many)}: ${def.pred(S, T, n)}`,
        detail: `${single ? g.parts[0].why : def.detail(S, T)}${!cmp.complete && def.absence ? PARTIAL : ""}`,
        confidence: !cmp.complete && def.absence && def.confidence === "high" ? "medium" : def.confidence,
        risk: worst(g.parts.map((p) => p.level)),
        items: g.ids,
        category: def.category,
      },
    ]);
  }
  if (compat.size) {
    const notes = uniq([...compat.values()].flat());
    ranked.push([70, { key: "compat", title: `${plural(compat.size, "difference")} use${compat.size === 1 ? "s" : ""} features ${T}'s version may not support`, detail: notes.slice(0, 3).join(" ") + (notes.length > 3 ? ` ${notes.length - 3} more ${notes.length - 3 === 1 ? "is" : "are"} listed in the details.` : ""), confidence: "high", risk: "structural", items: [...compat.keys()], category: "compatibility" }]);
  }
  const [sv, tv] = [cmp.source.version, cmp.target.version];
  const series = cmp.target.engine === "postgres" ? 1 : 2;
  if (cmp.source.engine === cmp.target.engine && sv.slice(0, series).join(".") !== tv.slice(0, series).join(".")) {
    const older = !atLeast(tv, sv.slice(0, series));
    ranked.push([71, {
      key: "versions",
      title: `${S} runs ${cmp.source.serverVersion}; ${T} runs ${cmp.target.serverVersion}`,
      detail: `Servers of different versions can print definitions and defaults differently, so a few differences may come from the version rather than from a schema change.${older ? ` ${T} is the older server: features that ${S} uses may not exist there.` : ""}`,
      confidence: "medium", risk: older ? "structural" : "none", items: [], category: "compatibility",
    }]);
  }
  ranked.sort((a, b) => a[0] - b[0] || b[1].items.length - a[1].items.length);
  const out = ranked.map((r) => r[1]);
  if (!cmp.complete) {
    const hidden = uniq([
      ...cmp.source.schemas.filter((x) => !x.exists || !x.complete).map((x) => `${code(x.name)} in ${S}: ${x.exists ? (x.reason ?? "not every object was visible") : "the schema does not exist"}`),
      ...cmp.target.schemas.filter((x) => !x.exists || !x.complete).map((x) => `${code(x.name)} in ${T}: ${x.exists ? (x.reason ?? "not every object was visible") : "the schema does not exist"}`),
    ]);
    out.unshift({
      key: "visibility",
      title: `This comparison is partial${hidden.length ? `: not everything in ${plural(hidden.length, "schema")} was visible` : ""}`,
      detail: `${hidden.length ? `${hidden.map((h) => h.replace(/\.$/, "")).join("; ")}. ` : ""}Objects that are hidden from this account do not appear here, so an object reported as missing may exist, and differences inside hidden objects are not shown. Read the findings below with that in mind.`,
      confidence: "low", risk: "unknown",
      items: cmp.items.filter((i) => i.kind === "schema").map((i) => i.id),
      category: "visibility",
    });
  }
  return out;
}
