// Migration previews: the SQL that would make the target match the source for one item. Preview only: Loupe never
// runs it. SQL is written only where the objects represent the statement accurately; everything else becomes a
// `manual` explanation. Destructive statements are always commented out (every line prefixed `-- `).
import { literal } from "../sql/dialect";
import { analyze, code, enumList, needText, sideName, sqlId, sqlName, targetSchema, typeChange, unmet } from "./explain";
import type { ColumnSnap, Comparison, ConstraintSnap, EnumSnap, IndexSnap, Item, SchemaProps, SeqSnap, TableSnap, ViewSnap } from "./types";

export type StmtKind = "safe" | "locking" | "data" | "destructive";
export interface Stmt {
  sql: string;
  kind: StmtKind;
  note: string;
  commented: boolean;
}
export interface Migration {
  statements: Stmt[];
  /** What Loupe will not write SQL for, and why. */
  manual: string[];
  /** Read-only SQL the user can run first; Loupe never runs it. */
  prechecks: string[];
}

type Draft = Omit<Stmt, "commented">;

/** Something that cannot be written as SQL; the message becomes a manual entry. */
class Skip extends Error {}

interface C {
  cmp: Comparison;
  it: Item;
  out: Migration;
  pg: boolean;
  S: string;
  T: string;
  /** The item's table in the target, quoted. */
  tq: string;
  id(name: string): string;
  add(kind: StmtKind, sql: string, note?: string): void;
  manual(text: string): void;
  /** Throws unless `text`, copied from the source catalog, can be pasted into SQL for the target. */
  guard(text: string | null | undefined, what: string): void;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** MySQL prints expressions with backslash-escaped quotes and character-set prefixes (`_latin1\'new\'`). */
const ESCAPED = /\\['"]|(?:^|[^\w])_(?:latin1|utf8mb4|utf8mb3|utf8|ascii|binary)\b/i;
/** A MySQL default that is written bare: a quoted literal, a number, or the current time. Other expressions need parentheses. */
const MY_PLAIN = /^(?:'.*'|-?\d+(?:\.\d+)?|(?:current_timestamp|now|localtime|localtimestamp)(?:\(\d*\))?)$/is;
const word = (v: string | undefined) => (v && /^\w+$/.test(v) ? v : null);
const stmt = (kind: StmtKind, sql: string, note = ""): Draft => ({ kind, sql, note });

export function migration(item: Item, cmp: Comparison): Migration {
  const out: Migration = { statements: [], manual: [], prechecks: [] };
  if (item.status === "same") return out;
  const pg = cmp.target.engine === "postgres";
  const S = sideName(cmp, "source");
  const T = sideName(cmp, "target");
  const table = item.kind === "table" ? item.name : (item.table ?? item.name);
  const c: C = {
    cmp, it: item, out, pg, S, T,
    tq: sqlName(cmp, item.schema, table),
    id: (n) => sqlId(cmp, n),
    add: (kind, sql, note = "") => void out.statements.push(kind === "destructive" ? { sql: sql.split("\n").map((l) => `-- ${l}`).join("\n"), kind, note, commented: true } : { sql, kind, note, commented: false }),
    manual: (text) => void out.manual.push(text),
    guard(text, what) {
      if (!text) return;
      if (!pg && ESCAPED.test(text)) throw new Skip(`No SQL was written for ${code(what)}: MySQL prints it with escaped quotes or character-set prefixes that cannot be pasted back as written. Take it from ${code("SHOW CREATE TABLE")} in ${S}.`);
      const hit = cmp.pairs.find(([a, b]) => a !== b && new RegExp(`(?:^|[^\\w$])["\`]?${esc(a)}["\`]?\\s*\\.`, "i").test(text));
      if (hit) throw new Skip(`No SQL was written for ${code(what)}: it names the schema ${code(hit[0])}, which is ${code(hit[1])} in ${T}.`);
    },
  };
  out.prechecks = [...new Set(analyze(item, cmp).flatMap((p) => p.checks.map((k) => k.sql)))];
  if (item.status === "uncertain") {
    c.manual(`It could not be established whether ${code(item.name)} differs between ${S} and ${T}, so no SQL is written for it. ${item.notes.join(" ")}`.trim());
    return out;
  }
  const blocked = unmet(item, cmp).filter((n) => n.blocks);
  if (blocked.length) {
    for (const n of blocked) c.manual(`${needText(n, cmp)} No SQL is written that the server cannot run.`);
    return out;
  }
  const handlers = { schema, table: tableItem, column, index, constraint, view, enum: enumType, sequence };
  try {
    handlers[item.kind](c);
  } catch (e) {
    if (!(e instanceof Skip)) throw e;
    c.manual(e.message);
  }
  return out;
}

const rowsChanged = (it: Item) => new Set(it.rows.filter((r) => r.change === "changed").map((r) => r.prop));

/* Schemas, tables ------------------------------------------------------------------------------------------------ */

function schema(c: C) {
  const { it, pg } = c;
  const s = it.source as SchemaProps | null;
  const name = sqlId(c.cmp, targetSchema(c.cmp, it.name));
  const prop = (k: string) => word(s?.props.find((p) => p.key === k)?.value);
  const charset = prop("Default charset");
  const collation = prop("Default collation");
  const defaults = `${charset ? ` CHARACTER SET ${charset}` : ""}${collation ? ` COLLATE ${collation}` : ""}`;
  if (it.status === "added") {
    return pg ? c.add("safe", `CREATE SCHEMA ${name};`, "Creates the empty schema; its tables and other objects are listed separately.") : c.add("safe", `CREATE DATABASE ${name}${defaults};`, "Creates the empty database; its tables and other objects are listed separately.");
  }
  if (it.status === "removed") {
    return c.add("destructive", pg ? `DROP SCHEMA ${name};` : `DROP DATABASE ${name};`, pg ? "Fails while the schema still holds objects. Dropping it removes the schema's name; every table and row must be dealt with first." : "Deletes every table, view and row in the database.");
  }
  if (!pg && defaults) return c.add("safe", `ALTER DATABASE ${name}${defaults};`, "Only affects tables created from now on; existing tables and columns keep their own character set and collation.");
  c.manual(`The schema ${code(it.name)} differs in ${[...rowsChanged(it)].join(", ").toLowerCase()}. ${pg ? "Encoding, collation and ctype belong to the whole database and cannot be changed in place." : "The values it would need could not be read."} No SQL is written for it.`);
}

/** MySQL table options for CREATE TABLE. */
function tableOptions(s: TableSnap) {
  const p = (k: string) => word(s.props.find((x) => x.key === k)?.value);
  const collation = p("Collation");
  return [p("Engine") && `ENGINE = ${p("Engine")}`, collation && `DEFAULT CHARSET = ${collation.split("_")[0]} COLLATE = ${collation}`, p("Row format") && `ROW_FORMAT = ${p("Row format")}`].filter(Boolean).join(" ");
}

function tableItem(c: C) {
  const { it, pg, S, T } = c;
  if (it.status === "removed") return c.add("destructive", `DROP TABLE ${c.tq};`, `Deletes the table with every row, index, constraint and trigger on it. Views and foreign keys from other tables that use it ${pg ? "stop the statement" : "break"} unless they are dealt with first.`);
  if (it.status === "added" && it.source) return createTable(c, it.source as TableSnap);
  for (const r of it.rows.filter((x) => x.change === "changed")) {
    if (!pg && r.prop === "Engine" && word(r.source ?? undefined)) c.add("locking", `ALTER TABLE ${c.tq} ENGINE = ${r.source};`, "Rebuilds the whole table in the new engine; its time grows with the table. The engines differ in transactions, foreign keys and locking.");
    else c.manual(`${r.prop} of ${code(it.name)} is ${r.source == null ? "not set" : code(r.source)} in ${S} and ${r.target == null ? "not set" : code(r.target)} in ${T}. No SQL is written for it: changing a whole-table property can rewrite the table.`);
  }
}

function createTable(c: C, s: TableSnap) {
  const { it, pg, id } = c;
  const what = it.name;
  // Every piece must be representable, or the whole statement would describe a different table.
  const kids: Item[] = [...s.columns.map((x) => ["column", x] as const), ...s.indexes.map((x) => ["index", x] as const), ...s.constraints.map((x) => ["constraint", x] as const)].map(([kind, o]) => ({ ...it, kind, name: o.name, source: o, target: null, status: "modified", rows: [] }));
  const blocked = kids.flatMap((k) => unmet(k, c.cmp).filter((n) => n.blocks));
  if (blocked.length) throw new Skip(`No CREATE TABLE was written for ${code(what)}: ${blocked.map((n) => needText(n, c.cmp)).join(" ")}`);
  const unsupported = s.kind !== "table" ? `it is a ${s.kind}` : pg ? ["Partition key", "Partition of", "Persistence", "Access method"].find((k) => s.props.some((p) => p.key === k && p.value)) : s.props.some((p) => p.key === "Create options" && p.value) ? "it has create options such as partitioning" : null;
  if (unsupported) throw new Skip(`No CREATE TABLE was written for ${code(what)}: ${unsupported}${pg && s.kind === "table" ? " (a table property that cannot be copied accurately)" : ""}. ${pg ? "Take the definition from `pg_dump --schema-only`" : "Take the definition from `SHOW CREATE TABLE`"} in ${c.S}.`);
  const lines = [...s.columns].sort((a, b) => a.position - b.position).map((x) => colSql(c, x, `${what}.${x.name}`));
  const pk = s.constraints.find((k) => k.kind === "primary key");
  if (pk) lines.push(pg ? `CONSTRAINT ${id(pk.name)} PRIMARY KEY (${pk.columns.map(id).join(", ")})` : `PRIMARY KEY (${pk.columns.map(id).join(", ")})`);
  for (const k of s.constraints.filter((x) => x.kind === "unique" || x.kind === "check")) {
    if (k.kind === "unique") lines.push(`CONSTRAINT ${id(k.name)} UNIQUE${k.nullsNotDistinct ? " NULLS NOT DISTINCT" : ""} (${k.columns.map(id).join(", ")})${k.deferrable ? ` ${k.deferrable}` : ""}`);
    else lines.push(`CONSTRAINT ${id(k.name)} ${checkSql(c, k, `${what}.${k.name}`)}`);
  }
  const indexes = s.indexes.map((x) => createIndex(c, x, true));
  const fks = s.constraints.filter((x) => x.kind === "foreign key").flatMap((k) => addConstraint(c, k, true));
  const other = s.constraints.find((x) => x.kind === "exclusion");
  if (other) throw new Skip(`No CREATE TABLE was written for ${code(what)}: it has an exclusion constraint (${code(other.definition)}). Add the table and that constraint by hand.`);
  const seqs = s.columns.some((x) => x.default?.includes("nextval("));
  c.add("safe", `CREATE TABLE ${c.tq} (\n${lines.map((l) => `  ${l}`).join(",\n")}\n)${pg ? "" : ` ${tableOptions(s)}`.trimEnd()};`, seqs ? "A column default takes numbers from a sequence: create that sequence first (it is listed separately)." : "");
  for (const d of [...indexes, ...fks]) c.add(d.kind, d.sql, d.note);
}

/* Columns --------------------------------------------------------------------------------------------------------- */

function colSql(c: C, x: ColumnSnap, what: string, nullable = x.nullable): string {
  for (const t of [x.dataType, x.default, x.generated?.expr]) c.guard(t, what);
  const id = c.id;
  if (c.pg) {
    const gen = x.generated ? `GENERATED ALWAYS AS (${x.generated.expr}) ${x.generated.stored ? "STORED" : "VIRTUAL"}` : x.identity ? `GENERATED ${x.identity} AS IDENTITY` : "";
    return [id(x.name), x.dataType, x.collation && `COLLATE ${id(x.collation)}`, gen, !nullable && "NOT NULL", x.default != null && !gen && `DEFAULT ${x.default}`].filter(Boolean).join(" ");
  }
  if (x.generated) throw new Skip(`No SQL was written for ${code(what)}: it is a generated column, and MySQL prints generation expressions with escaped quotes and character-set prefixes, so they are not copied. Take it from ${code("SHOW CREATE TABLE")} in ${c.S}.`);
  const on = x.extra.filter((e) => /^on update/i.test(e)).map((e) => e.replace(/^on update/i, "ON UPDATE"));
  return [id(x.name), x.dataType, x.charset && `CHARACTER SET ${x.charset}`, x.collation && `COLLATE ${x.collation}`, nullable ? "NULL" : "NOT NULL", x.default != null && `DEFAULT ${MY_PLAIN.test(x.default) ? x.default : `(${x.default})`}`, ...on, x.extra.includes("auto_increment") && "AUTO_INCREMENT", x.extra.includes("INVISIBLE") && "INVISIBLE"].filter(Boolean).join(" ");
}

const MODIFY_NOTE = "`MODIFY COLUMN` restates the whole column definition: a column comment or any other attribute the comparison does not read would be reset, so compare with `SHOW CREATE TABLE` first. MySQL may rebuild the table.";

function column(c: C) {
  const { it, pg, S, T } = c;
  const s = it.source as ColumnSnap | null;
  const t = it.target as ColumnSnap | null;
  const what = `${it.table}.${it.name}`;
  const col = c.id(it.name);
  const alter = (rest: string) => `ALTER TABLE ${c.tq} ${rest};`;
  if (it.status === "removed") return c.add("destructive", alter(`DROP COLUMN ${col}`), `Deletes the column and every value in it. Indexes and constraints on it go with it or stop the statement, and views that name it break.`);
  if (!s) return;
  if (it.status === "added") {
    const need = !s.nullable && s.default == null && !s.identity && !s.generated && !s.extra.includes("auto_increment");
    const def = colSql(c, s, what, pg && need ? true : s.nullable);
    if (!pg) return c.add(need ? "data" : "safe", alter(`ADD COLUMN ${def}`), need ? `The column is NOT NULL with no default: existing rows get MySQL's implicit value (0, an empty string, ...), which may not be what you want.` : "Added as the last column of the table; column order does not affect queries that name their columns.");
    const slow = s.default != null || !!s.generated || !!s.identity;
    c.add(slow ? "locking" : "safe", alter(`ADD COLUMN ${def}`), slow ? "A constant default is stored without rewriting the table on PostgreSQL 11 and newer; a volatile default, an identity or a stored generated column rewrites it under an exclusive lock." : "Adding a nullable column without a default only changes the catalog.");
    if (need) {
      c.add("data", alter(`ALTER COLUMN ${col} SET NOT NULL`), "Run only after every existing row has a value. It fails if any row holds NULL, and blocks writes while it checks the table.");
      c.manual(`${code(what)} is NOT NULL with no default in ${S}. Decide what existing rows in ${T} should hold and update them between the two statements; the values cannot be chosen automatically.`);
    }
    return;
  }
  if (!t) return;
  const ch = rowsChanged(it);
  const sm = enumList(s.dataType);
  const tm = enumList(t.dataType);
  const tc = !ch.has("Type") ? null : sm && tm ? (tm.every((v, i) => sm[i] === v) && sm.length > tm.length ? "enum" : "other") : typeChange(t.dataType, s.dataType);
  const gone = (what2: string, why: string) => c.manual(`${what2} of ${code(what)} differs between ${S} and ${T}. No SQL is written for it: ${why}`);
  if (ch.has("Identity")) gone("Identity", "switching identity needs the counter set past the highest stored id.");
  if (ch.has("Generated")) gone("Generation", "turning a column into a generated one, or back, usually means recreating it and its values.");
  if (ch.has("Enum type")) gone("The enum type", "every stored value has to be converted to the other type.");
  if (ch.has("Collation") || ch.has("Charset")) gone("Collation or character set", `a conversion rewrites the column and its indexes, and can make different values equal.${pg ? "" : " (A `MODIFY COLUMN` for the other changes is not written either, since it would restate the collation.)"}`);
  if (tc === "other") gone("The type", "it is not a plain widening or narrowing, so existing values may need an explicit conversion.");
  const narrow = tc === "narrow";
  const NARROW = "Values that do not fit are rejected, or silently truncated by MySQL in non-strict mode; the data may be lost. Run the checks first.";
  if (pg) {
    if (tc === "widen" || narrow) {
      c.guard(s.dataType, what);
      c.add(narrow ? "destructive" : "locking", alter(`ALTER COLUMN ${col} TYPE ${s.dataType}`), narrow ? NARROW : "Some widenings rewrite the whole table under an exclusive lock (an integer growing to a bigger integer does); increasing a varchar length does not.");
    }
    if (ch.has("Nullable")) s.nullable ? c.add("safe", alter(`ALTER COLUMN ${col} DROP NOT NULL`), "Quick and cannot fail on existing rows.") : c.add("data", alter(`ALTER COLUMN ${col} SET NOT NULL`), "Fails if any row holds NULL, and blocks writes while it checks the table.");
    // Switching to or from identity replaces the default (nextval) too: that belongs to the manual change above, and
    // dropping the default on its own would leave inserts without ids.
    if (ch.has("Default") && !ch.has("Identity") && !ch.has("Generated")) {
      c.guard(s.default, what);
      c.add("safe", alter(s.default == null ? `ALTER COLUMN ${col} DROP DEFAULT` : `ALTER COLUMN ${col} SET DEFAULT ${s.default}`), "Only affects rows inserted from now on; existing rows keep their values.");
    }
    return;
  }
  if (ch.has("Collation") || ch.has("Charset")) return;
  if (ch.has("Nullable") || tc === "widen" || narrow || tc === "enum" || ch.has("Extra")) {
    const tighten = ch.has("Nullable") && !s.nullable;
    return c.add(narrow ? "destructive" : tighten ? "data" : "locking", alter(`MODIFY COLUMN ${colSql(c, s, what)}`), `${narrow ? `${NARROW} ` : tighten ? "Fails if any row holds NULL. " : ""}${MODIFY_NOTE}`);
  }
  if (ch.has("Default")) {
    c.guard(s.default, what);
    c.add("safe", alter(s.default == null ? `ALTER COLUMN ${col} DROP DEFAULT` : `ALTER COLUMN ${col} SET DEFAULT ${MY_PLAIN.test(s.default) ? s.default : `(${s.default})`}`), "Only affects rows inserted from now on; existing rows keep their values.");
  }
}

/* Indexes, constraints ---------------------------------------------------------------------------------------------- */

function createIndex(c: C, x: IndexSnap, fresh = false): Draft {
  const { id, pg } = c;
  const what = `${c.it.table ?? c.it.name}.${x.name}`;
  for (const k of x.keys) if (!k.column) c.guard(k.expr, what);
  c.guard(x.predicate, what);
  if (pg) {
    const keys = x.keys.map((k) => [k.column ? id(k.expr) : `(${k.expr})`, k.collation && `COLLATE ${id(k.collation)}`, k.opclass, k.desc && "DESC", k.nullsFirst != null && (k.nullsFirst ? "NULLS FIRST" : "NULLS LAST")].filter(Boolean).join(" "));
    const sql = `CREATE ${x.unique ? "UNIQUE " : ""}INDEX ${fresh ? "" : "CONCURRENTLY "}${id(x.name)} ON ${c.tq} USING ${x.method} (${keys.join(", ")})${x.include.length ? ` INCLUDE (${x.include.map(id).join(", ")})` : ""}${x.nullsNotDistinct ? " NULLS NOT DISTINCT" : ""}${x.predicate ? ` WHERE ${x.predicate}` : ""};`;
    if (fresh) return stmt("safe", sql);
    const how = "`CONCURRENTLY` builds the index without blocking writes, but it takes longer, cannot run inside a transaction block, and leaves an invalid index behind if it fails (drop it and retry). A plain `CREATE INDEX` is quicker but blocks writes while it builds.";
    return x.unique ? stmt("data", sql, `Fails if the table already holds duplicate values in these columns. ${how}`) : stmt("locking", sql, how);
  }
  const type = x.method === "fulltext" ? "FULLTEXT " : x.method === "spatial" ? "SPATIAL " : x.unique ? "UNIQUE " : "";
  const parts = x.keys.map((k) => `${k.column ? `${id(k.expr)}${k.prefix != null ? `(${k.prefix})` : ""}` : `(${k.expr})`}${k.desc ? " DESC" : ""}`);
  const sql = `CREATE ${type}INDEX ${id(x.name)} ON ${c.tq} (${parts.join(", ")})${x.method === "hash" ? " USING HASH" : ""}${x.visible ? "" : " INVISIBLE"};`;
  if (fresh) return stmt("safe", sql);
  return stmt(x.unique ? "data" : "locking", sql, `${x.unique ? "Fails if the table already holds duplicate values in these columns. " : ""}InnoDB builds most indexes while the table stays readable and writable, but it waits for metadata locks at the start and end, and the build takes time and I/O in proportion to the table size.`);
}

function index(c: C) {
  const { it, pg, S, T } = c;
  const s = it.source as IndexSnap | null;
  const t = it.target as IndexSnap | null;
  const tName = it.targetName ?? it.name;
  const drop = (note: string): Draft => stmt("destructive", pg ? `DROP INDEX ${sqlName(c.cmp, it.schema, tName)};` : `DROP INDEX ${c.id(tName)} ON ${c.tq};`, note);
  const emit = (...ds: Draft[]) => ds.forEach((d) => c.add(d.kind, d.sql, d.note));
  if (it.status === "removed") return emit(drop(`Removes the index; queries that relied on it get slower. Keep its definition to recreate it: ${t ? code(t.definition) : ""}`));
  if (!s) return;
  if (it.status === "added") return emit(createIndex(c, s));
  const ch = rowsChanged(it);
  if (["Unique", "Method", "Keys", "Include", "Predicate", "Nulls not distinct"].some((p) => ch.has(p))) {
    const create = createIndex(c, s);
    return emit(drop(`An index cannot be altered in place: drop the old one, then create the new one. Between the two statements queries lose the index; on a busy table, create the new one under a temporary name first, drop the old one, then rename.`), { ...create, note: `Run after the commented DROP above. ${create.note}`.trim() });
  }
  if (ch.has("Visible") && !pg) emit(stmt("safe", `ALTER TABLE ${c.tq} ALTER INDEX ${c.id(tName)} ${s.visible ? "VISIBLE" : "INVISIBLE"};`, "An invisible index is still maintained on writes, but the optimizer ignores it."));
  if (s.name !== tName) emit(stmt("safe", pg ? `ALTER INDEX ${sqlName(c.cmp, it.schema, tName)} RENAME TO ${c.id(s.name)};` : `ALTER TABLE ${c.tq} RENAME INDEX ${c.id(tName)} TO ${c.id(s.name)};`, `The structure is the same in ${S} and ${T}; only the name differs.`));
}

function checkSql(c: C, x: ConstraintSnap, what: string) {
  if (!c.pg) throw new Skip(`No SQL was written for the CHECK constraint ${code(what)}: MySQL prints the condition with escaped quotes and character-set prefixes that cannot be pasted back as written. Take it from ${code("SHOW CREATE TABLE")} in ${c.S}.`);
  if (!x.check) throw new Skip(`No SQL was written for the CHECK constraint ${code(what)}: its condition was not available.`);
  c.guard(x.check, what);
  return `CHECK (${x.check})`;
}

/** The statements that add `x`: on an existing table a foreign key or CHECK goes in NOT VALID and is validated after. */
function addConstraint(c: C, x: ConstraintSnap, fresh = false): Draft[] {
  const { id, pg } = c;
  const what = `${c.it.table ?? c.it.name}.${x.name}`;
  const cols = x.columns.map(id).join(", ");
  const add = (rest: string) => `ALTER TABLE ${c.tq} ADD ${rest}`;
  const named = `CONSTRAINT ${id(x.name)}`;
  const validate = (kind: StmtKind, sql: string, note: string): Draft[] => {
    if (fresh || !pg) return [stmt(fresh ? "safe" : kind, `${sql};`, fresh ? "The table is new and empty, so nothing has to be checked." : note)];
    return [
      stmt("data", `${sql} NOT VALID;`, "`NOT VALID` adds the constraint for new and changed rows without checking the rows already stored, so it is quick and takes only a short lock."),
      ...(x.validated ? [stmt("data", `ALTER TABLE ${c.tq} VALIDATE CONSTRAINT ${id(x.name)};`, "Checks the existing rows; fails if any breaks the constraint. It does not block normal reads and writes while it runs.")] : []),
    ];
  };
  if (x.kind === "primary key") return [stmt("data", `${add(pg ? `${named} PRIMARY KEY (${cols})` : `PRIMARY KEY (${cols})`)};`, "Fails if any row has NULL or a duplicate in these columns, and builds an index over the whole table.")];
  if (x.kind === "unique") return [stmt("data", `${add(`${named} UNIQUE${x.nullsNotDistinct ? " NULLS NOT DISTINCT" : ""} (${cols})${pg && x.deferrable ? ` ${x.deferrable}` : ""}`)};`, "Fails if the table already holds duplicates in these columns, and builds an index over the whole table.")];
  if (x.kind === "foreign key" && x.references) {
    const r = x.references;
    const fk = `${add(`${named} FOREIGN KEY (${cols}) REFERENCES ${sqlName(c.cmp, r.schema, r.table)} (${r.columns.map(id).join(", ")})${pg && r.matchType === "FULL" ? " MATCH FULL" : ""} ON UPDATE ${r.onUpdate} ON DELETE ${r.onDelete}${pg && x.deferrable ? ` ${x.deferrable}` : ""}`)}`;
    return validate("data", fk, "Fails if any existing row has no matching parent; the referenced table must exist first.");
  }
  if (x.kind === "check") return validate("data", add(`${named} ${checkSql(c, x, what)}`), "Fails if any existing row breaks the condition.");
  throw new Skip(`No SQL was written for ${code(what)}: ${x.kind === "exclusion" ? `it is an exclusion constraint (${code(x.definition)})` : "its definition is incomplete"}. Add it by hand.`);
}

function constraint(c: C) {
  const { it, pg, S, T } = c;
  const s = it.source as ConstraintSnap | null;
  const t = it.target as ConstraintSnap | null;
  const tName = it.targetName ?? it.name;
  const dropOf = (x: ConstraintSnap, name: string): Draft => {
    const lost = { "primary key": "the key and the index behind it; foreign keys that reference it stop the statement", unique: "the unique constraint and its index: duplicates can appear", "foreign key": "the protection against rows with no parent: orphans can appear", check: "the constraint: rows that break it can be written", exclusion: "the constraint: overlapping rows can be written" }[x.kind];
    const sql = pg ? `ALTER TABLE ${c.tq} DROP CONSTRAINT ${c.id(name)};` : `ALTER TABLE ${c.tq} ${{ "primary key": "DROP PRIMARY KEY", "foreign key": `DROP FOREIGN KEY ${c.id(name)}`, check: `DROP CHECK ${c.id(name)}`, unique: `DROP INDEX ${c.id(name)}`, exclusion: `DROP CONSTRAINT ${c.id(name)}` }[x.kind]};`;
    return stmt("destructive", sql, `Removes ${lost}.`);
  };
  const emit = (...ds: Draft[]) => ds.forEach((d) => c.add(d.kind, d.sql, d.note));
  if (it.status === "removed" && t) return emit(dropOf(t, tName));
  if (!s) return;
  if (it.status === "added") return emit(...addConstraint(c, s));
  if (!t) return;
  const ch = rowsChanged(it);
  const only = (...ps: string[]) => [...ch].every((p) => ps.includes(p));
  if (s.kind === "primary key" && ch.size) return c.manual(`The primary key of ${code(it.table ?? it.name)} differs between ${S} and ${T}. No SQL is written for it: foreign keys, replication and every upsert that names the key depend on it.`);
  if (pg && ch.has("Validated") && only("Validated")) {
    if (s.validated) return emit(stmt("data", `ALTER TABLE ${c.tq} VALIDATE CONSTRAINT ${c.id(tName)};`, "Checks the existing rows; fails if any breaks the constraint."));
    return c.manual(`${code(s.name)} is NOT VALID in ${S} but validated in ${T}. A validated constraint cannot be turned back into a NOT VALID one except by dropping and adding it again; no SQL is written for it.`);
  }
  if (!pg && s.kind === "check" && ch.has("Enforced") && only("Enforced")) return emit(stmt("data", `ALTER TABLE ${c.tq} ALTER CHECK ${c.id(tName)} ${s.enforced ? "ENFORCED" : "NOT ENFORCED"};`, "Enforcing checks the existing rows; it fails if any breaks the condition."));
  if (!ch.size && s.name !== tName) {
    if (pg) return emit(stmt("safe", `ALTER TABLE ${c.tq} RENAME CONSTRAINT ${c.id(tName)} TO ${c.id(s.name)};`, `The definition is the same in ${S} and ${T}; only the name differs.`));
    return c.manual(`${code(s.name)} has a different name in ${S} and ${T}. MySQL cannot rename a constraint in place; no SQL is written for it.`);
  }
  const adds = addConstraint(c, s);
  emit(dropOf(t, tName), ...adds.map((d, i) => (i ? d : { ...d, note: `Run after the commented DROP above. ${d.note}`.trim() })));
}

/* Views, enums, sequences ------------------------------------------------------------------------------------------- */

function view(c: C) {
  const { it, S, T } = c;
  const s = it.source as ViewSnap | null;
  const t = it.target as ViewSnap | null;
  const name = sqlName(c.cmp, it.schema, it.name);
  const body = (v: ViewSnap) => {
    if (v.definition == null) throw new Skip(`The definition of ${code(it.name)} in ${S} could not be read, so no SQL is written for it.`);
    c.guard(v.definition, it.name);
    return v.definition.trim().replace(/;+\s*$/, "");
  };
  if (it.status === "removed" && t) return c.add("destructive", `DROP ${t.materialized ? "MATERIALIZED " : ""}VIEW ${name};`, `Removes the view; anything that still reads it, including other views that depend on it, breaks or stops the statement. Keep its definition to recreate it.`);
  if (!s) return;
  const options = s.props.filter((p) => !p.info);
  const note = options.length ? `View options (${options.map((p) => `${p.key} = ${p.value}`).join(", ")}) are not part of this statement: add them by hand.` : "";
  if (it.status === "added") return c.add(s.materialized ? "locking" : "safe", `CREATE ${s.materialized ? "MATERIALIZED " : ""}VIEW ${name} AS\n${body(s)};`, `${s.materialized ? "Runs the query and stores its result, which can take long; its indexes are separate items. " : "The tables and columns it reads must exist in the target. "}${note}`.trim());
  const ch = rowsChanged(it);
  if (ch.has("Materialized") || s.materialized) return c.manual(`${code(it.name)} differs between ${S} and ${T} and at least one side is a materialized view. No SQL is written for it: it means dropping and recreating the view, and its indexes.`);
  c.add("safe", `CREATE OR REPLACE VIEW ${name} AS\n${body(s)};`, `${c.pg ? "PostgreSQL can only add columns at the end: if columns are removed, renamed or reordered it fails, and the view has to be dropped and created again. " : ""}Views that depend on this one can stop it from being replaced. ${note}`.trim());
}

function enumType(c: C) {
  const { it, S, T } = c;
  const s = it.source as EnumSnap | null;
  const t = it.target as EnumSnap | null;
  const name = sqlName(c.cmp, it.schema, it.name);
  if (it.status === "removed") return c.add("destructive", `DROP TYPE ${name};`, "Removes the type; it fails while any column still uses it.");
  if (!s) return;
  if (it.status === "added") return c.add("safe", `CREATE TYPE ${name} AS ENUM (${s.values.map((v) => literal("postgres", v)).join(", ")});`);
  if (!t) return;
  const anchor = s.values.find((v) => t.values.includes(v));
  const missing = s.values.filter((v) => !t.values.includes(v));
  const same = t.values.every((v, i) => s.values.filter((x) => t.values.includes(x))[i] === v) && t.values.length === s.values.length - missing.length;
  if (!same || !missing.length) return c.manual(`The values of ${code(it.name)} are not simply extended: ${S} lists ${s.values.map(code).join(", ")} and ${T} lists ${t.values.map(code).join(", ")}. PostgreSQL cannot remove or reorder enum values in place; no SQL is written for it. The usual route is a new type, a conversion of every column that uses it, then dropping the old type.`);
  for (const v of missing) {
    const i = s.values.indexOf(v);
    const where = i > 0 ? ` AFTER ${literal("postgres", s.values[i - 1])}` : anchor ? ` BEFORE ${literal("postgres", anchor)}` : "";
    c.add("safe", `ALTER TYPE ${name} ADD VALUE ${literal("postgres", v)}${where};`, "Does not rewrite any table. The new value cannot be used until the statement that adds it has been committed; before PostgreSQL 12 it also cannot run inside a transaction block.");
  }
}

function sequence(c: C) {
  const { it, S, T } = c;
  const s = it.source as SeqSnap | null;
  const t = it.target as SeqSnap | null;
  const name = sqlName(c.cmp, it.schema, it.name);
  if (it.status === "removed") return c.add("destructive", `DROP SEQUENCE ${name};`, "Removes the sequence; column defaults that take numbers from it fail, and its current position is lost.");
  if (!s) return;
  if (s.identity) return c.manual(`${code(it.name)} belongs to an identity column. Its settings are managed through the column, so no SQL is written for the sequence itself.`);
  const nums = [s.start, s.increment, s.min, s.max, s.cache];
  if (!nums.every((n) => /^-?\d+$/.test(n)) || !word(s.dataType.replace(/ /g, "_"))) throw new Skip(`The settings of ${code(it.name)} could not be read as numbers, so no SQL is written for it.`);
  const owner = (x: string | null) => {
    const i = x ? x.lastIndexOf(".") : -1;
    return x && i > 0 ? `${sqlName(c.cmp, it.schema, x.slice(0, i))}.${c.id(x.slice(i + 1))}` : "NONE";
  };
  if (it.status === "added") {
    c.add("safe", `CREATE SEQUENCE ${name} AS ${s.dataType} INCREMENT BY ${s.increment} MINVALUE ${s.min} MAXVALUE ${s.max} START WITH ${s.start} CACHE ${s.cache} ${s.cycle ? "" : "NO "}CYCLE;`, "A new sequence starts from its start value: set it past the highest id already stored before anything uses it.");
    if (s.ownedBy) c.add("safe", `ALTER SEQUENCE ${name} OWNED BY ${owner(s.ownedBy)};`, "The column must exist first; it is listed separately.");
    return;
  }
  const ch = rowsChanged(it);
  const set = [ch.has("Type") && `AS ${s.dataType}`, ch.has("Increment") && `INCREMENT BY ${s.increment}`, ch.has("Min") && `MINVALUE ${s.min}`, ch.has("Max") && `MAXVALUE ${s.max}`, ch.has("Start") && `START WITH ${s.start}`, ch.has("Cache") && `CACHE ${s.cache}`, ch.has("Cycle") && `${s.cycle ? "" : "NO "}CYCLE`].filter(Boolean);
  if (set.length) c.add(ch.has("Type") || ch.has("Min") || ch.has("Max") ? "data" : "safe", `ALTER SEQUENCE ${name} ${set.join(" ")};`, ch.has("Type") || ch.has("Min") || ch.has("Max") ? "Fails if the new limits do not contain the sequence's current value. Only numbers handed out from now on are affected." : "Only numbers handed out from now on are affected; the current value does not change.");
  if (ch.has("Owned by")) c.add("safe", `ALTER SEQUENCE ${name} OWNED BY ${owner(s.ownedBy)};`, `Changes which column owns the sequence (${S}: ${s.ownedBy ? code(s.ownedBy) : "none"}, ${T}: ${t?.ownedBy ? code(t.ownedBy) : "none"}); dropping the owner column drops the sequence.`);
}
