// Explain Insights: plain-English explanations of a plan, built only from the plan itself and Loupe's catalog
// (table size estimates and indexes). Deterministic: the same plan always reads the same way. Text uses `backticks`
// for names and conditions; the views render those as code.
import type { Database, Table } from "../data/model";
import { actualTotal, elapsedMs, inclusiveMs, ms, num, reads, selfMs, type Plan, type PlanNode } from "./model";
import { plural } from "../lib/format";

export type Confidence = "high" | "medium" | "low";
export type Tone = "fine" | "watch" | "concern" | "unknown";

export interface Insight {
  key: string;
  node: number;
  title: string;
  observed: string;
  matters: string;
  investigate: string[];
  confidence: Confidence;
  /** Why Loupe is this sure. */
  basis: string;
}

export type Diagram = "scan" | "lookup" | "bitmap" | "nested" | "hash" | "merge" | "sort" | "aggregate" | "limit" | "store";

export interface NodeText {
  title: string;
  what: string;
  whatMore?: string;
  why: string[];
  problem: { tone: Tone; text: string; /** Replaces the tone's word when nothing was assessed. */ label?: string };
  check: string[];
  diagram?: Diagram;
  /** The read table's indexes, those that bear on this step's filter first. */
  indexes?: IndexSet;
}

/** How an index relates to a filter: it can search for it, maybe (Loupe cannot tell), barely (not by its first key), or not. */
export type Fit = "fits" | "maybe" | "weak" | "no";
export interface IndexNote {
  name: string;
  keys: string[];
  method: string;
  unique: boolean;
  primary: boolean;
  where?: string;
  /** Key positions that are expressions, not plain columns. */
  expr: number[];
  fit?: Fit;
  /** One or two short sentences on how it relates to the filter. */
  note?: string;
}
export interface IndexSet {
  table: string;
  total: number;
  filter?: string;
  /** At most three, best first. */
  relevant: IndexNote[];
  other: IndexNote[];
}

export interface Explanation {
  summary: string[];
  insights: Insight[];
  nodes: NodeText[];
}

/* Names and catalog evidence ---------------------------------------------------------------------- */

const ENGINE = { postgres: "PostgreSQL", mysql: "MySQL" } as const;
const code = (s: string) => `\`${s.replace(/`/g, "")}\``;

/** The catalog table a plan node reads, if Loupe can tell which one it is. */
export function tableOf(plan: Plan, db: Database, n: PlanNode): Table | null {
  if (!n.table || n.table.startsWith("<")) return null;
  const byName = (name: string) => {
    const hits = db.tables.filter((t) => t.name.toLowerCase() === name.toLowerCase());
    return hits.length === 1 ? hits[0] : (hits.find((t) => t.schema === "public") ?? null);
  };
  const direct = byName(n.table);
  if (direct) return direct;
  // MySQL names tables by their alias: find `table [AS] alias` in the statement.
  const alias = n.table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const m of plan.sql.matchAll(new RegExp(`([\\w.\`"]+)\\s+(?:as\\s+)?[\`"]?${alias}[\`"]?(?![\\w.])`, "gi"))) {
    const name = m[1].replace(/[`"]/g, "").split(".").pop()!;
    const t = byName(name);
    if (t) return t;
  }
  return null;
}

/** "orders" or "orders (o)", as the plan and catalog name it. */
function nameOf(plan: Plan, db: Database, n: PlanNode) {
  const t = tableOf(plan, db, n);
  const base = t ? (t.schema && t.schema !== "public" && plan.engine === "postgres" ? `${t.schema}.${t.name}` : t.name) : n.table ?? "the table";
  // PostgreSQL names the relation and its alias; MySQL names the alias only.
  const alias = plan.engine === "postgres" ? n.alias : n.table;
  return alias && alias !== (t?.name ?? n.table) ? `${base} (${alias})` : base;
}

/** Column names of `t` that a condition mentions: bare names, or names qualified by this table or its alias. Text in
 *  quotes is a value, not a column; `r.id` in a condition on another table is that table's column. */
function columnsIn(t: Table, text: string, alias?: string): string[] {
  const own = new Set([t.name.toLowerCase(), alias?.toLowerCase()]);
  const words = new Set<string>();
  for (const m of text.replace(/'(?:[^']|'')*'/g, "''").matchAll(/(?:([A-Za-z_][\w$]*)\.)?([A-Za-z_][\w$]*)/g)) {
    if (!m[1] || own.has(m[1].toLowerCase())) words.add(m[2].toLowerCase());
  }
  return t.columns.filter((c) => words.has(c.name.toLowerCase())).map((c) => c.name);
}

/** Indexes of `t` whose first column is `col`. */
const leadingOn = (t: Table, col: string) => t.indexes.filter((i) => i.columns[0]?.replace(/"/g, "").toLowerCase() === col.toLowerCase());

/** Columns of `cols` the condition wraps in a function, e.g. `lower(method)`: an index on the bare column cannot serve those. */
const wrapped = (text: string, cols: string[]) =>
  cols.flatMap((c) => {
    const m = new RegExp(`\\b([a-z_][\\w]*)\\(\\s*\\(*(?:\\w+\\.)?[\`"]?${c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\`"]?\\)?(?:::[a-z_][\\w ]*)?\\s*[,)]`, "i").exec(text);
    return m && !/^(cast|coalesce)$/i.test(m[1]) ? [{ c, fn: m[1] }] : [];
  });
const wrappedText = (w: { c: string; fn: string }[]) =>
  `The condition applies ${w.map((x) => code(`${x.fn}(${x.c})`)).join(" and ")}: an index on the plain column cannot search for that; an index on the same expression could.`;
const filterOf = (n: PlanNode) => n.details.find((d) => d.label === "Filter")?.text;
const detail = (n: PlanNode, ...labels: string[]) => n.details.find((d) => labels.includes(d.label))?.text;

/** The catalog's description of an index, by name. */
function indexMeta(db: Database, name: string): { t: Table; i: Table["indexes"][number] } | null {
  for (const t of db.tables) for (const i of t.indexes) if (i.name === name) return { t, i };
  return null;
}

/** A PostgreSQL index condition that leaves out the index's first column: the search cannot start at the matching entries. */
function skipsLeading(db: Database, n: PlanNode): { t: Table; index: string; first: string; used: string[] } | null {
  const cond = n.engine === "postgres" ? n.details.find((d) => d.label === "Index Cond")?.text : undefined;
  const m = cond && n.index ? indexMeta(db, n.index) : null;
  if (!m || m.i.columns.length < 2 || m.i.method !== "btree") return null;
  const first = m.i.columns[0].replace(/"/g, "");
  const used = columnsIn(m.t, cond!);
  return used.length && !used.some((c) => c.toLowerCase() === first.toLowerCase()) ? { t: m.t, index: n.index!, first, used } : null;
}

const skipText = (s: NonNullable<ReturnType<typeof skipsLeading>>) =>
  `The index ${code(s.index)} starts with ${code(s.first)}, but the condition uses only ${s.used.map(code).join(", ")}. A B-tree is ordered by its first column, so PostgreSQL cannot jump to the matching entries; it reads through the whole index to find them (PostgreSQL 18 can sometimes skip through it instead).`;

/* Indexes against a filter ---------------------------------------------------------------------------- */

const bare = (k: string) => k.replace(/["`]/g, "");
const isColumn = (t: Table, k: string) => t.columns.some((c) => c.name.toLowerCase() === bare(k).toLowerCase());
/** An expression as text to compare: no spaces, quotes, qualifiers, casts or parentheses, lower case. Heuristic: a match
 *  means "looks the same", which is why the notes say so. */
const flat = (s: string) =>
  s
    .toLowerCase()
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/["`]/g, "")
    .replace(/::\s*[a-z_][\w ]*?(\(\d+(,\d+)?\))?(\[\])?(?=[\s),=<>!]|$)/g, "")
    .replace(/[a-z_][\w$]*\.(?=[a-z_])/g, "")
    .replace(/[()]/g, "")
    .replace(/\s+/g, " ")
    .trim();
/** The operators a filter applies to a key (a column name or a flattened expression), as written after it. */
const opsOn = (cond: string, key: string) =>
  [...cond.matchAll(new RegExp(`(?:^|[^\\w$])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*(<>|!=|<=|>=|=|<|>|!~~\\*|!~~|~~\\*|~~|not ilike|not like|ilike|like|not in|in|between|is|@>|<@|\\?\\||\\?&|\\?|&&|@@|->>|->|#>>|#>)`, "g"))].map((m) => m[1]);
const ordinal = (n: number) => ["first", "second", "third", "fourth", "fifth"][n] ?? `${n + 1}th`;

/** What each index's method can search for, when that is not ordinary comparison. */
function methodNote(method: string, engine: Plan["engine"]): string | null {
  const m = method.toLowerCase();
  if (m === "btree") return null;
  if (m === "hash") return "A hash index can find only equal values (`=`), not ranges or sort order.";
  if (m === "gin") return "A GIN index serves containment and search operators (such as `@>`, `?`, `@@` and `&&`), not `=`, `<` or `>` on the whole value.";
  if (m === "gist" || m === "spgist") return `A ${method.toUpperCase()} index serves geometric, range, similarity and similar operators; whether it fits depends on the operator, which is not checked.`;
  if (m === "brin") return "A BRIN index keeps a summary per block of pages; it helps only when the column's values follow the table's physical order.";
  if (m === "fulltext") return "A FULLTEXT index serves only `MATCH … AGAINST`.";
  if (m === "spatial") return "A SPATIAL index serves only spatial functions.";
  return engine === "mysql" && m === "btree" ? null : `Which conditions a ${method} index serves is not assessed.`;
}

/**
 * The table's indexes against one filter: which could search for it, which cannot and why, and the rest. Grounded only in
 * the catalog (key order, expressions, method, partial predicate) and the filter's text; never a promise the planner will
 * use an index, which also depends on how many rows match.
 */
export function indexSet(engine: Plan["engine"], t: Table, filter: string | undefined, alias?: string): IndexSet {
  const E = ENGINE[engine];
  const cols = filter ? columnsIn(t, filter, alias).map((c) => c.toLowerCase()) : [];
  const wraps = filter ? wrapped(filter, cols) : [];
  const cond = filter ? flat(filter) : "";
  const rank: Record<Fit, number> = { fits: 0, maybe: 1, weak: 2, no: 3 };
  const notes: IndexNote[] = t.indexes.map((i) => {
    const keys = i.columns;
    const n: IndexNote = { name: i.name, keys, method: i.method, unique: !!i.unique, primary: !!i.primary || i.name === "PRIMARY", where: i.where, expr: keys.flatMap((k, at) => (isColumn(t, k) ? [] : [at])) };
    if (!filter || !keys.length) return n;
    const plain = (k: string) => isColumn(t, k) && cols.includes(bare(k).toLowerCase());
    const first = keys[0];
    const wrap = isColumn(t, first) ? wraps.find((w) => w.c.toLowerCase() === bare(first).toLowerCase()) : undefined;
    const also = keys.slice(1).filter(plain).map((k) => code(bare(k)));
    if (plain(first) && !wrap) {
      n.fit = "fits";
      n.note = `Starts with ${code(bare(first))}, which the filter compares.${also.length ? ` Its later key${also.length > 1 ? "s" : ""} ${also.join(", ")} ${also.length > 1 ? "are" : "is"} in the filter too.` : ""}`;
    } else if (plain(first) && wrap) {
      n.fit = "no";
      n.note = `Starts with the plain column ${code(bare(first))}, but the filter applies ${code(`${wrap.fn}(${wrap.c})`)}. An index on the column cannot search for the result of a function.`;
    } else if (!isColumn(t, first)) {
      const mentioned = cols.filter((c) => new RegExp(`\\b${c}\\b`, "i").test(first));
      if (!mentioned.length) return n;
      if (cond.includes(flat(first))) {
        n.fit = "fits";
        n.note = `Built on the expression ${code(first)}, which the filter appears to use as written. ${E} uses an expression index only when the query's expression matches it.`;
      } else if (wraps.some((w) => mentioned.includes(w.c.toLowerCase()) && new RegExp(`^\\(*${w.fn}\\(`, "i").test(first))) {
        n.fit = "maybe";
        n.note = `Built on ${code(first)}; the filter uses a similar expression, and it is not possible to tell whether the two match exactly (casts and argument types count).`;
      } else {
        n.fit = "no";
        n.note = `Built on the expression ${code(first)}. The filter uses ${mentioned.map(code).join(", ")} ${wraps.length ? "in a different expression" : "directly"}, which this index cannot search for.`;
      }
    } else {
      const at = keys.findIndex(plain);
      if (at < 0) return n;
      n.fit = "weak";
      const skip = engine === "postgres" ? " (PostgreSQL 18 can sometimes skip through it)" : " (MySQL 8.0.13 and later can sometimes use a skip scan)";
      n.note = `${code(bare(keys[at]))} is its ${ordinal(at)} key, after ${code(bare(first))}. Without a condition on ${code(bare(first))}, it cannot go straight to the matching entries${skip}.`;
    }
    // A key the index can search for still needs an operator it can search with.
    if (n.fit === "fits") {
      const ops = opsOn(cond, isColumn(t, first) ? bare(first).toLowerCase() : flat(first));
      if (ops.length && !ops.some((o) => /^(=|<|>|<=|>=|in|between|is)$/.test(o))) {
        if (ops.every((o) => o === "<>" || o === "!=")) {
          n.fit = "no";
          n.note += " But the filter compares it only with `<>`, which an index cannot search for: nearly every entry would match.";
        } else if (ops.every((o) => o === "~~" || o === "like")) {
          n.fit = "maybe";
          n.note +=
            engine === "postgres"
              ? " The comparison is LIKE: a B-tree index serves it only for a fixed prefix (`'abc%'`) and only with the C collation or a `text_pattern_ops` index. Neither is checked."
              : " The comparison is LIKE: an index serves it only for a fixed prefix (`'abc%'`), not a leading wildcard.";
        } else {
          n.fit = "maybe";
          n.note += ` It is not known whether this index supports the filter's operator (${[...new Set(ops)].map(code).join(", ")}).`;
        }
      }
    }
    const m = methodNote(i.method, engine);
    if (m && n.fit !== "no") (n.note += ` ${m}`), (n.fit = n.fit === "fits" ? "maybe" : n.fit);
    if (i.where && n.fit !== "no") {
      n.note += ` It is a partial index: it holds only rows where ${code(i.where)}, so ${E} can use it only when the query's conditions imply that. This is not checked.`;
      if (n.fit === "fits") n.fit = "maybe";
    }
    return n;
  });
  const bearing = notes.filter((n) => n.fit).sort((a, b) => rank[a.fit!] - rank[b.fit!]);
  const relevant = bearing.slice(0, 3);
  return { table: t.name, total: notes.length, filter, relevant, other: notes.filter((n) => !relevant.includes(n)) };
}

/** For a MySQL Filter over a read (or a PostgreSQL scan with its own filter): the reading node and its condition. */
function readWithFilter(n: PlanNode): { read: PlanNode; filter?: string; filterNode?: PlanNode } | null {
  if (reads(n)) return { read: n, filter: filterOf(n) };
  if (n.op === "filter" && n.children.length >= 1 && reads(n.children[0])) return { read: n.children[0], filter: filterOf(n), filterNode: n };
  return null;
}

/** Rows a read looked at and rows it kept, over all loops, when measured. */
function sifted(read: PlanNode, filterNode?: PlanNode): { looked: number; kept: number } | null {
  if (!read.act || read.act.never) return null;
  if (filterNode?.act && !filterNode.act.never) return { looked: actualTotal(read), kept: actualTotal(filterNode) };
  if (read.removed?.filter != null) return { looked: (read.act.rows + read.removed.filter) * read.act.loops, kept: actualTotal(read) };
  return null;
}

const parentOf = (plan: Plan, n: PlanNode) => plan.nodes.find((p) => p.children.includes(n));

/** "3 runs", or for parallel work "3 parallel processes" / "9 runs in 3 parallel processes". */
const runsOf = (n: PlanNode, what = "run") => {
  const loops = n.act?.loops ?? 0;
  if (n.processes <= 1) return plural(loops, what);
  return loops === n.processes ? `${num(n.processes)} parallel processes` : `${plural(loops, what)} in ${num(n.processes)} parallel processes`;
};

/* Insights: evidence first, then what it may mean ------------------------------------------------- */

/**
 * How far a measured row count is from the estimate (the ratio, both per loop), or 0 when not far enough to matter.
 * Fewer rows than expected is no misestimate when something above stopped asking: a LIMIT, a merge join that ran out
 * of the other input, or a semi or anti join that needed one match.
 */
export function estimateOff(plan: Plan, n: PlanNode): number {
  if (!n.act || n.act.never || n.est.rows == null) return 0;
  const [a, e] = [n.act.rows, n.est.rows];
  const hi = Math.max(a, e);
  const ratio = hi / Math.max(Math.min(a, e), 1);
  if (ratio < 10 || hi < 100) return 0;
  if (a < e) {
    for (let c = n, p = parentOf(plan, n); p; c = p, p = parentOf(plan, p)) {
      if (p.op === "limit" || p.op === "merge-join" || (p.op === "nested-loop" && /semi|anti/i.test(p.joinType ?? "") && p.children[1] === c)) return 0;
    }
  }
  return ratio;
}

function insights(plan: Plan, db: Database): Insight[] {
  const out: Insight[] = [];
  const E = ENGINE[plan.engine];
  const total = plan.executionMs ?? (plan.root ? inclusiveMs(plan.root) : undefined);
  const done = new Set<number>();

  // 1. Estimates far from what happened. Only the deepest node of a chain: above it, the error is inherited.
  const off = (n: PlanNode) => estimateOff(plan, n);
  for (const n of plan.nodes) {
    const r = off(n);
    if (!r) continue;
    const below = (x: PlanNode): boolean => x.children.some((c) => off(c) > 0 || below(c));
    if (below(n)) continue;
    const under = n.act!.rows > n.est.rows!;
    const stats = plan.engine === "postgres" ? "when the table was last analyzed (`pg_stat_user_tables.last_analyze`, `last_autoanalyze`), and run `ANALYZE` on it if its data changed a lot since" : "whether the table's statistics are current (`ANALYZE TABLE`), and whether a histogram exists for the filtered columns (`ANALYZE TABLE … UPDATE HISTOGRAM ON …`)";
    out.push({
      key: `est-${n.id}`,
      node: n.id,
      title: n.act!.rows === 0 ? `${E} expected about ${plural(n.est.rows!, "row")} from ${n.label}${n.table ? ` on ${code(nameOf(plan, db, n))}` : ""}; it produced none` : `${E} ${under ? "under" : "over"}estimated the rows from ${n.label}${n.table ? ` on ${code(nameOf(plan, db, n))}` : ""} by ${num(r)}×`,
      observed: `Expected about ${plural(n.est.rows!, "row")} per execution; measured ${plural(n.act!.rows, "row")}${n.act!.loops > 1 ? ` per execution, over ${runsOf(n, "execution")}` : ""}.`,
      matters: `The optimizer picks join methods, join order and memory from these estimates. An estimate this far off can lead it to a plan that suits a very different number of rows${under ? ", for example a nested loop that repeats far more often than it planned" : ""}. The operations above this one inherit the error.`,
      investigate: (() => {
        const cond = detail(n, "Filter", "Index Cond", "Lookup", "Range", "Hash Cond", "Hash condition", "Merge Cond", "Join Filter", "Recheck Cond");
        const t = tableOf(plan, db, n);
        const wraps = cond && t ? wrapped(cond, columnsIn(t, cond)) : [];
        // A function of a column has no statistics of its own: the planner falls back to a fixed guess.
        if (wraps.length)
          return [
            `The condition ${code(cond!)} applies ${wraps.map((w) => code(`${w.fn}(${w.c})`)).join(", ")}. ${E} keeps statistics for columns, not for expressions of them, so it guessed how many rows match.${plan.engine === "postgres" ? " An index on the expression, or `CREATE STATISTICS` on it (PostgreSQL 14 and later), gives it real statistics after the next `ANALYZE`." : " An index on the expression gives the optimizer something better to estimate with."}`,
            `Check ${stats}.`,
          ];
        return [`Check ${stats}.`, `Look at the condition${cond ? ` (${code(cond)})` : ""}: functions, casts, or several columns that depend on each other are hard to estimate${plan.engine === "postgres" ? "; correlated columns can be described with `CREATE STATISTICS`" : ""}.`];
      })(),
      confidence: r >= 100 ? "high" : "medium",
      basis: "Measured row counts compared with the optimizer's own estimate, both per execution.",
    });
  }

  // 2. Work that repeats and takes a large share of the time. Counted from where the repetition starts (the inner side
  // of a join, a subquery run per row), naming the heaviest step inside it. Parallel workers are not repetitions.
  const repeats = (n: PlanNode) => (n.act && !n.act.never ? n.act.loops / n.processes : 0);
  for (const n of plan.nodes) {
    const times = repeats(n);
    const parent = parentOf(plan, n);
    if (times < 2 || (parent && repeats(parent) >= times)) continue;
    const t = elapsedMs(n);
    if (t == null || total == null || t < 5 || t < total * 0.2) continue;
    const inside: PlanNode[] = [];
    const collect = (x: PlanNode) => (inside.push(x), x.children.forEach(collect));
    collect(n);
    const heavy = inside.reduce((a, b) => ((selfMs(b) ?? 0) > (selfMs(a) ?? 0) ? b : a));
    done.add(heavy.id);
    const what = n.role === "SubPlan" ? "A subquery" : parent?.op === "nested-loop" || parent?.op === "memoize" ? "The inner side of a nested loop" : `${n.label}`;
    out.push({
      key: `loops-${n.id}`,
      node: heavy.id,
      title: `${what} ran ${num(times)} times${heavy.table ? `, with ${heavy.label} on ${code(nameOf(plan, db, heavy))} each time` : ""}`,
      observed: `It ran ${plural(times, "time")}${n.processes > 1 ? ` in each of ${n.processes} parallel processes` : ""}, about ${ms(n.act!.lastMs)} each: ${n.processes > 1 ? `about ${ms(t)} of elapsed time (${ms(inclusiveMs(n))} of process time added up over the processes)` : `${ms(t)} in total`}, ${Math.round((t / total) * 100)}% of the query's ${ms(total)}.${heavy.act && heavy.removed?.filter != null ? ` Each run of ${heavy.label} read about ${plural(heavy.act.rows + heavy.removed.filter, "row")} and kept ${plural(heavy.act.rows, "row")}.` : ""}`,
      matters: "Repeated work grows with the number of rows that drive it: each extra driving row adds another run.",
      investigate: [
        n.role === "SubPlan" ? "Whether the subquery can become a join (or a lateral join), which lets the planner choose how to combine the rows instead of running it once per row." : "How many rows drive the repetition (the first input of the join above), and whether their estimate was right.",
        reads(heavy) && heavy.op !== "table-scan" ? `It already uses the index ${code(heavy.index ?? "")}; check that each lookup returns few rows.` : heavy.op === "table-scan" ? `Whether an index on the columns in ${code(filterOf(heavy) ?? "its condition")} would let each run find its rows directly.` : "Which step inside the repetition does the most work.",
      ],
      confidence: "high",
      basis: "Measured loops and time.",
    });
  }

  // 3. A nested loop repeating a scan of a large table (estimated plans too: the inner side runs once per outer row).
  for (const n of plan.nodes) {
    if (n.op !== "nested-loop" || n.children.length < 2) continue;
    const [outer, inner] = n.children;
    const innerRead = readWithFilter(inner) ?? (inner.op === "materialize" ? null : null);
    if (!innerRead || innerRead.read.op !== "table-scan") continue;
    const size = tableOf(plan, db, innerRead.read)?.estimate ?? null;
    const reps = innerRead.read.act ? innerRead.read.act.loops : (outer.est.rows ?? 0);
    const perScan = innerRead.read.act ? innerRead.read.act.rows + (innerRead.read.removed?.filter ?? 0) : size;
    if (reps < 10 || perScan == null || perScan < 1000 || done.has(innerRead.read.id)) continue;
    done.add(innerRead.read.id);
    const measured = !!innerRead.read.act;
    out.push({
      key: `nlscan-${n.id}`,
      node: innerRead.read.id,
      title: `A nested loop reads all of ${code(nameOf(plan, db, innerRead.read))} once per outer row`,
      observed: measured
        ? `The scan of ${code(nameOf(plan, db, innerRead.read))} ran ${plural(reps, "time")}, reading about ${plural(perScan, "row")} each time.`
        : `The planner expects about ${plural(reps, "row")} from the outer side, and ${code(nameOf(plan, db, innerRead.read))} holds about ${plural(perScan, "row")} (catalog estimate). Each outer row repeats the full read.`,
      matters: "Reading a large table once per outer row multiplies the work: rows read ≈ outer rows × table rows.",
      investigate: [`Whether ${code(nameOf(plan, db, innerRead.read))} has an index on the join columns${innerRead.filter ? ` (the condition here: ${code(innerRead.filter)})` : ""}.`, "Whether the outer row estimate is right: the planner may expect far fewer outer rows than there are."],
      confidence: measured ? "high" : "medium",
      basis: measured ? "Measured loops and rows." : "Planner estimates and the catalog's table size; nothing ran.",
    });
  }

  // 4. Big reads that keep few rows; with what the catalog says about indexes on the filtered columns.
  for (const n of plan.nodes) {
    const rf = readWithFilter(n);
    if (!rf || rf.read.op !== "table-scan" || !rf.filter || done.has(rf.read.id) || (n.op !== "filter" && parentOf(plan, n)?.op === "filter")) continue;
    const t = tableOf(plan, db, rf.read);
    const s = sifted(rf.read, rf.filterNode);
    const size = t?.estimate ?? null;
    let observed: string;
    let confidence: Confidence;
    if (s) {
      if (s.looked < 10_000 || s.kept > s.looked * 0.1) continue;
      observed = `It read ${plural(s.looked, "row")} and kept ${plural(s.kept, "row")} (${s.looked ? ((s.kept / s.looked) * 100).toFixed(s.kept / s.looked < 0.01 ? 2 : 1) : 0}%) with the filter ${code(rf.filter)}.`;
      confidence = "medium";
    } else {
      const expected = (rf.filterNode ?? rf.read).est.rows;
      if (size == null || size < 10_000 || expected == null || expected > size * 0.01) continue;
      observed = `The planner expects about ${plural(expected, "row")} to match ${code(rf.filter)}, out of about ${plural(size, "row")} in the table (catalog estimate), and reads the whole table to find them.`;
      confidence = "low";
    }
    done.add(rf.read.id);
    const cols = t ? columnsIn(t, rf.filter, rf.read.alias ?? rf.read.table) : [];
    const indexed = t ? cols.flatMap((c) => leadingOn(t, c).map((i) => ({ c, i: i.name }))) : [];
    const investigate: string[] = [];
    let title = `Full read of ${code(nameOf(plan, db, rf.read))} to keep few rows`;
    const wraps = wrapped(rf.filter, cols);
    if (t && wraps.length) {
      investigate.push(`${wrappedText(wraps)} Check whether an expression index (or comparing the stored value directly) fits this query.`);
      title += ": the filter wraps the column in a function";
    } else if (t && cols.length && !indexed.length) {
      investigate.push(`No index on ${code(t.name)} starts with ${cols.map(code).join(" or ")}. An index there may let ${ENGINE[plan.engine]} find the matching rows directly; check how selective the condition is first.`);
      title += ": no index starts with the filtered column";
    } else if (indexed.length) {
      investigate.push(`${indexed.map((x) => `${code(x.i)} starts with ${code(x.c)}`).join("; ")}, yet the table was read in full. Check whether the condition can use it as written: a function or cast on the column, a different type on either side, or an OR across columns can stop an index from being used.`);
      title += " although an index exists";
    } else investigate.push("Which columns the condition uses, and whether an index could find those rows directly.");
    investigate.push(s ? "Whether this query runs often enough for this to matter." : "Analyze… (runs the query) shows how many rows really match.");
    out.push({
      key: `scan-${rf.read.id}`,
      node: rf.read.id,
      title,
      observed,
      matters: "Reading every row to keep a few does work proportional to the whole table. That is fine for small tables and rare queries, and grows with the table.",
      investigate,
      confidence: indexed.length ? "low" : confidence,
      basis: s ? "Measured rows read and kept; indexes from the catalog." : "Planner estimates and catalog statistics; nothing ran.",
    });
  }

  // 5. PostgreSQL index searches that leave out the index's first column, on large tables.
  for (const n of plan.nodes) {
    const s = skipsLeading(db, n);
    if (!s || (s.t.estimate ?? 0) < 10_000) continue;
    out.push({
      key: `lead-${n.id}`,
      node: n.id,
      title: `${code(s.index)} is searched without its first column, ${code(s.first)}`,
      observed: `The index condition ${code(n.details.find((d) => d.label === "Index Cond")!.text)} uses ${s.used.map(code).join(", ")}; the index starts with ${code(s.first)}.${n.buffers ? ` The scan touched ${plural(n.buffers.hit + n.buffers.read, "index page")}.` : ""}`,
      matters: `A B-tree is ordered by its first column, so without it PostgreSQL searches the whole index rather than going straight to the matching entries. On ${code(s.t.name)} (about ${plural(s.t.estimate!, "row")}) that is far more index than the matches need.`,
      investigate: [`Whether an index that starts with ${s.used.map(code).join(" or ")} would serve this query (and others like it).`, "How selective the condition is: an index helps most when it picks out few rows."],
      confidence: "medium",
      basis: "The plan's index condition and the index's columns from the catalog.",
    });
  }

  // 6. Spills to disk, as PostgreSQL reports them.
  for (const n of plan.nodes) {
    if (n.sort?.disk) {
      out.push({
        key: `sortdisk-${n.id}`,
        node: n.id,
        title: "The sort ran out of memory and used temporary files",
        observed: `Sort Method: ${code(n.sort.method ?? "external")}${n.sort.kb != null ? `, ${num(n.sort.kb)} kB on disk` : ""}.`,
        matters: "Sorting on disk reads and writes temporary files and is much slower than sorting in memory.",
        investigate: ["How many rows and columns reach the sort: fewer of either needs less memory.", "Whether an index in the sort order could deliver the rows already sorted.", "The `work_mem` setting for this session or role (raising it affects every sort and hash, per operation)."],
        confidence: "high",
        basis: "Reported by PostgreSQL.",
      });
    }
    if (n.hash?.batches != null && n.hash.batches > 1) {
      out.push({
        key: `hashdisk-${n.id}`,
        node: n.id,
        title: `The hash table did not fit in memory and was split into ${num(n.hash.batches)} batches`,
        observed: `Hash Batches: ${num(n.hash.batches)}${n.hash.originalBatches && n.hash.originalBatches !== n.hash.batches ? ` (planned ${num(n.hash.originalBatches)})` : ""}${n.hash.kb != null ? `, peak memory ${num(n.hash.kb)} kB` : ""}.`,
        matters: "Each extra batch writes part of both inputs to temporary files and reads them back.",
        investigate: ["The number of rows on the build side, and whether its estimate was right.", "`work_mem` and `hash_mem_multiplier` for this session."],
        confidence: "high",
        basis: "Reported by PostgreSQL.",
      });
    }
  }

  // 7. PostgreSQL: index-only scans that still visit the table.
  for (const n of plan.nodes) {
    if (n.op !== "index-only-scan" || !n.act || n.heapFetches == null) continue;
    const rows = actualTotal(n);
    if (n.heapFetches < 1000 || n.heapFetches < rows * 0.1) continue;
    out.push({
      key: `heap-${n.id}`,
      node: n.id,
      title: "The index-only scan still read many table rows",
      observed: `Heap Fetches: ${num(n.heapFetches)} for ${plural(rows, "row")} returned.`,
      matters: "An index-only scan avoids the table only for pages the visibility map marks all-visible. Recently changed pages need a table visit, which removes most of its advantage.",
      investigate: ["When the table was last vacuumed (`pg_stat_user_tables.last_vacuum`, `last_autovacuum`): vacuum updates the visibility map."],
      confidence: "high",
      basis: "Reported by PostgreSQL.",
    });
  }

  // 8. MySQL comparing values of different types: it converts both sides (to double, for a string and a number).
  for (const n of plan.nodes) {
    const text = n.details.map((d) => d.text).join(" ");
    const m = plan.engine === "mysql" ? /cast\(([\w.]+) as double\)\s*=\s*cast\(([\w.]+) as double\)/i.exec(text) : null;
    if (!m) continue;
    out.push({
      key: `cast-${n.id}`,
      node: n.id,
      title: `${code(m[1])} and ${code(m[2])} are compared after converting both to numbers`,
      observed: `MySQL rewrote the comparison as ${code(m[0])}: the two columns have different types (typically a string and a number).`,
      matters: "Converting before comparing can stop an index on the converted column from being used, and string-to-number conversion matches loosely (`'12abc'` and `12` compare equal).",
      investigate: [`The types of ${code(m[1])} and ${code(m[2])}: a join between columns of the same type needs no conversion.`, "Whether the query joins the columns it intends to."],
      confidence: "medium",
      basis: "The condition as MySQL printed it in the plan.",
    });
  }

  // 9. Parallel workers planned but not started.
  for (const n of plan.nodes) {
    if (n.workers?.planned && n.workers.launched != null && n.workers.launched < n.workers.planned) {
      out.push({
        key: `workers-${n.id}`,
        node: n.id,
        title: `${num(n.workers.planned)} parallel workers planned, ${num(n.workers.launched)} started`,
        observed: `Workers Planned: ${n.workers.planned}, Workers Launched: ${n.workers.launched}.`,
        matters: "The plan was costed for more workers than ran, so this part did more of its work in fewer processes.",
        investigate: ["Whether the server was at `max_parallel_workers` or `max_worker_processes` when the query ran."],
        confidence: "high",
        basis: "Reported by PostgreSQL.",
      });
    }
  }

  const rank = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => rank[a.confidence] - rank[b.confidence]);
}

/* What each operation is ------------------------------------------------------------------------------- */

function nodeText(plan: Plan, db: Database, n: PlanNode, found: Insight[]): NodeText {
  const E = ENGINE[plan.engine];
  const pg = plan.engine === "postgres";
  const t = tableOf(plan, db, n);
  const T = code(nameOf(plan, db, n));
  const I = n.index ? code(n.index) : "";
  const size = t?.estimate ?? null;
  const sizeText = size != null ? `about ${plural(size, "row")} (catalog estimate)` : null;
  const est = n.est.rows;
  // MySQL shows the condition on the Filter above the read; it is still this read's filter.
  const filter = filterOf(n) ?? (reads(n) && parentOf(plan, n)?.op === "filter" && parentOf(plan, n)!.children[0] === n ? filterOf(parentOf(plan, n)!) : undefined);
  const mine = found.filter((x) => x.node === n.id);
  const why: string[] = [];
  const check: string[] = [];
  let what = "";
  let whatMore: string | undefined;
  let title = n.label;
  let diagram: Diagram | undefined;
  let indexes: IndexSet | undefined;
  let problem: NodeText["problem"] = { tone: "unknown", text: "" };
  const noted = mine.length ? { tone: mine.some((m) => m.confidence !== "low") ? ("concern" as const) : ("watch" as const), text: `${mine.map((m) => m.title).join(". ")}. The insight lists the evidence.` } : null;

  switch (n.op) {
    case "table-scan": {
      title = `${pg ? "Sequential scan" : "Full table scan"} of ${T}`;
      diagram = "scan";
      what = pg
        ? `PostgreSQL reads through every row of ${T}${filter ? ` and checks each one against ${code(filter)}` : ""}, instead of locating rows through an index.`
        : `MySQL reads every row of ${T}${parentOf(plan, n)?.op === "filter" ? " and passes each to the filter above it" : ""}, instead of locating rows through an index.`;
      whatMore = pg
        ? "A sequential scan reads the table's pages (8 kB each) from start to end. It needs no index, reads pages in order (which the operating system can read ahead), and gets faster when the pages are in PostgreSQL's buffer cache."
        : "With InnoDB, the table is stored in its primary-key index (the clustered index), so a full scan walks that index from start to end and visits every row.";
      if (size != null && size < 1000) why.push(`The table is small: ${sizeText}. Reading it whole costs little, often less than an index lookup.`);
      else if (!filter && parentOf(plan, n)?.op !== "filter") why.push(`There is no condition on ${T} at this step, so the query needs its rows anyway.`);
      if (t) indexes = indexSet(plan.engine, t, filter, n.alias ?? n.table);
      if (t && filter && !(size != null && size < 1000)) {
        const cols = columnsIn(t, filter, n.alias ?? n.table);
        const wraps = wrapped(filter, cols);
        const fits = indexes!.relevant.filter((i) => i.fit === "fits");
        if (wraps.length) why.push(wrappedText(wraps));
        else if (cols.length && !cols.some((c) => leadingOn(t, c).length)) why.push(`No index on ${code(t.name)} starts with ${cols.map(code).join(" or ")}, the column${cols.length > 1 ? "s" : ""} the filter uses.`);
        else if (fits.length) why.push(`${fits.map((i) => code(i.name)).join(", ")} ${fits.length > 1 ? "start" : "starts"} with a column the filter compares, but the planner judged reading the table cheaper: usually because it expects many rows to match${est != null && size ? ` (it expects ${num(est)} of ${num(size)})` : ""}, or because the condition's form keeps the index out.`);
      }
      if (!why.length) why.push(`${E} estimated that reading the whole table is the cheapest way to get the rows this step needs.`);
      check.push(`Table size: ${sizeText ?? "unknown"}.`, filter ? `The filter: ${code(filter)}. How many rows match it?` : "Whether the query really needs every row.");
      if (t && !t.indexes.length) check.push(`${code(t.name)} has no indexes.`);
      else if (!t) check.push("Which indexes the table has: this step could not be matched to a table in the catalog.");
      check.push(plan.measured ? "Estimated against actual rows below." : "Analyze… (runs the query) shows how many rows really match.");
      problem = noted ?? (size != null && size < 10_000 ? { tone: "fine", text: `The table is small: ${sizeText}. Reading it whole is normal.` } : { tone: "unknown", text: `A full read is the right choice when most rows are needed or the table is small. It deserves a look when the table is large and only a few rows match${size != null ? `; this table has ${sizeText}` : ""}.` });
      break;
    }
    case "index-scan": {
      const cond = detail(n, "Index Cond");
      diagram = "lookup";
      if (pg) {
        title = `Index scan on ${T} using ${I}`;
        what = cond ? `PostgreSQL searches the index ${I} for entries matching ${code(cond)}, then fetches each matching row from ${T}.` : `PostgreSQL reads ${T} in the order of the index ${I}, fetching each row from the table as it goes.`;
        whatMore = `The index condition narrows the search inside the index.${filter ? ` The filter ${code(filter)} is then checked on each fetched row; it cannot use the index.` : ""} Each match costs a visit to the table, so an index scan is cheapest when few rows match.`;
        why.push(cond ? `The planner expects few rows to match${est != null ? ` (about ${plural(est, "row")})` : ""}, so finding them through the index is cheaper than reading the table.` : "The rows are wanted in the index's order (an ORDER BY, a merge join, or a LIMIT that stops early), and the index already holds them in that order.");
        const skip = skipsLeading(db, n);
        if (skip) why.push(skipText(skip));
      } else {
        title = `Full index scan of ${T} using ${I}`;
        diagram = "scan";
        what = `MySQL reads all of the index ${I}, from start to end, in index order${n.strategy === "covering" ? "; the index holds every column the query needs, so the table rows are not read" : ", reading each row it points to"}.`;
        why.push(n.strategy === "covering" ? "The index is smaller than the table and covers the query." : "The rows are wanted in this index's order (for ORDER BY or GROUP BY), which avoids a separate sort.");
      }
      check.push(`How many rows match: ${est != null ? `estimated ${num(est)}` : "unknown"}${n.act ? `, measured ${num(n.act.rows)} per execution` : ""}.`, filter ? `Whether the filter ${code(filter)} could be part of the index.` : "Whether the index columns are in the order the query uses them.");
      problem = noted ?? { tone: "fine", text: "Using an index to find a few rows, or to read rows already in order, is what indexes are for." };
      break;
    }
    case "index-only-scan": {
      title = `Index-only scan on ${T} using ${I}`;
      diagram = "lookup";
      what = `PostgreSQL answers from the index ${I} alone, without reading rows from ${T}, because the index holds every column this step needs.`;
      whatMore = "PostgreSQL still visits the table for a row when the visibility map does not mark its page as visible to every transaction. Heap Fetches counts those visits; vacuum keeps the visibility map up to date.";
      why.push("Every column the query needs from this table is in the index.");
      check.push(n.heapFetches != null ? `Heap Fetches: ${num(n.heapFetches)}. Close to zero is the goal.` : "Heap Fetches (reported when the query is run with Analyze…).");
      problem = noted ?? { tone: "fine", text: "This is usually the cheapest way to read these rows." };
      break;
    }
    case "bitmap-index": {
      title = `Bitmap index scan on ${I}`;
      diagram = "bitmap";
      what = `PostgreSQL searches the index ${I}${detail(n, "Index Cond") ? ` for ${code(detail(n, "Index Cond")!)}` : ""} and marks which table pages hold matching rows. It reads no table rows itself; the Bitmap Heap Scan above it does.`;
      why.push(`The planner expects ${est != null ? `about ${plural(est, "matching row")}` : "a moderate number of matching rows"}: too many to fetch one at a time through the index, too few to read the whole table. Collecting the pages first lets the table be read in physical order, each page once.`);
      {
        const skip = skipsLeading(db, n);
        if (skip) why.push(skipText(skip));
      }
      check.push(`Estimated ${num(est)} matching rows${n.act ? `, measured ${num(n.act.rows)}` : ""}.`);
      problem = noted ?? { tone: "fine", text: "It is one half of a bitmap scan." };
      break;
    }
    case "bitmap-heap": {
      title = `Bitmap heap scan of ${T}`;
      diagram = "bitmap";
      what = `PostgreSQL reads the pages of ${T} that the bitmap index scan below marked, in physical order, and checks the rows on them${detail(n, "Recheck Cond") ? ` against ${code(detail(n, "Recheck Cond")!)}` : ""}${filter ? `, then applies the filter ${code(filter)}` : ""}.`;
      whatMore = "Recheck Cond applies again when the bitmap only remembered pages, not rows (a lossy bitmap, which happens when it would not fit in `work_mem`). A BitmapAnd or BitmapOr below combines several indexes.";
      {
        const marked = n.children.find((c) => c.op === "bitmap-index" || c.op === "bitmap-combine")?.est.rows;
        why.push(`It reads only the table pages the index marked, which suits a moderate number of matches spread over the table${marked != null ? ` (the planner expected about ${plural(marked, "row")} to match the index)` : ""}.`);
      }
      if (n.removed?.filter) check.push(`Rows removed by the filter: ${num(n.removed.filter)} per execution. The filter's columns are not in the index used.`);
      check.push(`Rows: estimated ${num(est)}${n.act ? `, measured ${num(n.act.rows)}` : ""}.`);
      problem = noted ?? { tone: "fine", text: "" };
      break;
    }
    case "bitmap-combine":
      title = n.label;
      diagram = "bitmap";
      what = `PostgreSQL combines the bitmaps of the index scans below: ${n.label === "BitmapAnd" ? "pages that every index marked" : "pages that any index marked"}.`;
      why.push("The condition uses several indexed columns, and combining their indexes is cheaper than reading the table.");
      problem = noted ?? { tone: "fine", text: "" };
      break;
    case "index-lookup":
    case "unique-lookup":
    case "index-range": {
      const cond = detail(n, "Lookup", "Range");
      diagram = "lookup";
      title = n.op === "unique-lookup" ? `Single-row lookup in ${T}${I ? ` using ${I}` : ""}` : n.op === "index-range" ? `Index range scan of ${T} using ${I}` : `Index lookup on ${T} using ${I}`;
      what =
        n.op === "unique-lookup" ? `MySQL uses ${I ? `the unique index ${I}` : "a unique key"} to find the one row of ${T}${cond ? ` where ${code(cond)}` : ""}, if it exists.`
        : n.op === "index-range" ? `MySQL reads the part of the index ${I} that falls in the range${cond ? ` ${code(cond)}` : ""}${n.strategy === "covering" ? "; the index covers the query, so table rows are not read" : ", then reads each row it points to"}.`
        : `MySQL uses the index ${I} to find every row of ${T} where ${code(cond ?? "the key matches")}${n.strategy === "covering" ? "; the index covers the query, so table rows are not read" : ""}.`;
      whatMore = n.strategy === "covering" ? undefined : "With InnoDB, a secondary index stores the primary key; reading the row means a second lookup in the primary key (clustered) index.";
      why.push(n.op === "unique-lookup" ? "The condition gives every column of a unique index, so at most one row can match." : "The condition matches the start of the index, so MySQL can go straight to the matching entries.");
      if (parentOf(plan, n)?.op === "nested-loop" && n.role === "Inner") why.push("It runs once for each row from the first input of the join above.");
      check.push(`Rows per lookup: estimated ${num(est)}${n.act ? `, measured ${num(n.act.rows)} over ${plural(n.act.loops, "loop")}` : ""}.`);
      problem = noted ?? { tone: "fine", text: "This is MySQL finding rows by index." };
      break;
    }
    case "nested-loop": {
      const [outer, inner] = n.children;
      title = `Nested loop${n.joinType ? ` (${n.joinType.toLowerCase()} join)` : ""}`;
      diagram = "nested";
      what = `For each row from its first input${outer?.table ? ` (${code(nameOf(plan, db, outer))})` : ""}, ${E} runs the second input${inner && (readWithFilter(inner)?.read.table) ? ` (${code(nameOf(plan, db, readWithFilter(inner)!.read))})` : ""} again to find matching rows.`;
      whatMore = pg
        ? "Nested loops start returning rows at once and need no extra memory. They are the only method for some join conditions (no equality). Their cost is about outer rows × the cost of one inner run."
        : "This is MySQL's standard join. Since 8.0.18 MySQL uses a hash join instead when the second input has no usable index for an equality join.";
      if (outer?.est.rows != null) why.push(`The optimizer expects ${plural(outer.est.rows, "row")} from the first input, so the second runs about that many times.`);
      const ir = inner && readWithFilter(inner)?.read;
      if (ir && ir.op !== "table-scan") why.push(`Each inner run is an index lookup${ir.index ? ` (${code(ir.index)})` : ""}, which is cheap per row.`);
      if (n.act && outer?.act) check.push(`Outer rows: ${num(actualTotal(outer))} measured (estimated ${num(outer.est.rows)}).`);
      check.push("Whether the inner side uses an index for the join condition.", "How the number of outer rows will grow with your data.");
      problem = noted ?? { tone: outer?.est.rows != null && outer.est.rows < 1000 ? "fine" : "unknown", text: outer?.est.rows != null && outer.est.rows < 1000 ? `The optimizer expects ${plural(outer.est.rows, "row")} to drive it, and nested loops suit few driving rows.` : "Nested loops are efficient with few driving rows and an indexed inner side; they get expensive when both sides are large." };
      break;
    }
    case "hash-join": {
      title = `Hash join${n.joinType ? ` (${n.joinType.toLowerCase()})` : ""}`;
      diagram = "hash";
      const cond = detail(n, "Hash Cond", "Hash condition");
      const build = n.children[1];
      const probe = n.children[0];
      const buildRead = build?.children[0] ? readWithFilter(build.children[0])?.read : undefined;
      const probeRead = probe ? readWithFilter(probe)?.read : undefined;
      what = `${E} builds an in-memory hash table from ${buildRead?.table ? code(nameOf(plan, db, buildRead)) : "the rows of one input"}, keyed on the join columns. Then it takes each row ${probeRead?.table ? `of ${code(nameOf(plan, db, probeRead))}` : "from its other input"} and looks it up in that table${cond ? `, matching ${code(cond)}` : ""}.`;
      whatMore = pg
        ? "Building costs memory (`work_mem` × `hash_mem_multiplier`). If the table does not fit, PostgreSQL splits it into batches on disk (Hash Batches above 1 in a measured plan)."
        : "If the build input does not fit in `join_buffer_size`, MySQL writes both inputs to chunk files on disk. EXPLAIN ANALYZE does not report whether that happened.";
      why.push("An equality join over inputs where looking up rows one at a time would cost more than building a table once.");
      check.push(`Build side rows: estimated ${num(build?.est.rows)}${build?.act ? `, measured ${num(actualTotal(build))}` : ""}. The smaller input should be the one built.`);
      problem = noted ?? { tone: "fine", text: "Hash joins suit large, unsorted inputs joined on equality." };
      break;
    }
    case "merge-join":
      title = `Merge join${n.joinType ? ` (${n.joinType.toLowerCase()})` : ""}`;
      diagram = "merge";
      what = `PostgreSQL reads both inputs sorted on the join key and walks them side by side, pairing rows with equal keys${detail(n, "Merge Cond") ? ` (${code(detail(n, "Merge Cond")!)})` : ""}.`;
      why.push("Both inputs are already in key order (often from indexes), or are large enough that sorting them beats hashing.");
      check.push("Whether the inputs below are Sort operations: sorting large inputs is where a merge join's cost goes.");
      problem = noted ?? { tone: "fine", text: "" };
      break;
    case "hash":
      title = "Hash (build side)";
      diagram = "hash";
      what = `${E} builds the in-memory hash table for the hash join above from the rows below.`;
      if (n.hash) check.push(`Batches: ${num(n.hash.batches)}${n.hash.kb != null ? `, peak memory ${num(n.hash.kb)} kB` : ""}.`);
      why.push("It is the build half of the hash join above.");
      problem = noted ?? { tone: "fine", text: n.hash?.batches === 1 ? "It fit in memory (one batch)." : "" };
      break;
    case "sort":
    case "incremental-sort": {
      const key = detail(n, "Sort Key", "Sort key");
      title = `Sort${key ? ` by ${key}` : ""}`;
      diagram = "sort";
      what = `${E} puts the rows in order${key ? ` by ${code(key)}` : ""}${n.sort?.limit ? `, keeping only the first ${num(n.sort.limit)} it needs` : ""}.`;
      whatMore = pg
        ? `${n.op === "incremental-sort" ? "An incremental sort takes rows already sorted on the leading key and sorts only within each group. " : ""}Sort Method tells how: quicksort in memory, top-N heapsort when a LIMIT means only the first rows are kept, external merge when it ran out of \`work_mem\` and used temporary files.`
        : "MySQL calls this a filesort, although it runs in memory while the rows fit in `sort_buffer_size`. EXPLAIN ANALYZE does not report whether it used disk.";
      why.push(key ? "The query needs rows in this order (ORDER BY, or a GROUP BY, DISTINCT or merge join above), and in this plan they do not arrive in that order, so they are sorted." : "An operation above needs sorted input.");
      // A sort's work is its input: a top-N sort returns only a few of the rows it read.
      const input = n.children[0];
      const inRows = input?.act && !input.act.never ? actualTotal(input) : (input?.est.rows ?? est);
      check.push(`Rows sorted: ${inRows != null ? `${input?.act ? "" : "about "}${num(inRows)}${input?.act ? " (measured)" : " (estimated)"}` : "not reported"}.`);
      if (n.sort?.method) check.push(`Sort Method: ${code(n.sort.method)}${n.sort.kb != null ? `, ${num(n.sort.kb)} kB ${n.sort.disk ? "on disk" : "of memory"}` : ""}.`);
      check.push("Whether an index in this order would deliver the rows already sorted.");
      problem =
        noted ??
        (n.sort && !n.sort.disk && n.sort.method
          ? { tone: "fine", text: `It fit in memory (${n.sort.method}${n.sort.kb != null ? `, ${num(n.sort.kb)} kB` : ""}).` }
          : inRows == null
            ? { tone: "unknown", text: "The plan does not say how many rows reach the sort. Sorting a few thousand rows in memory is quick; very large sorts can spill to disk." }
            : inRows < 100_000
              ? { tone: "fine", text: `Sorting ${input?.act ? "" : "about "}${plural(inRows, "row")} is quick.` }
              : { tone: "unknown", text: `${plural(inRows, "row")} may not fit in memory, and a sort that spills to disk is much slower.` });
      break;
    }
    case "aggregate": {
      const key = detail(n, "Group Key");
      const s = (n.strategy ?? "").toLowerCase();
      title = n.label;
      diagram = "aggregate";
      const partial = detail(n, "Partial Mode");
      what =
        partial === "Partial" ? `Each parallel worker groups its own share of the rows${key ? ` by ${code(key)}` : ""}${s === "hashed" ? " in a hash table" : s === "sorted" ? " as they arrive sorted" : ""}. These are partial results: the Finalize step above combines them.`
        : partial === "Finalize" ? `PostgreSQL combines the partial groups the parallel workers produced${key ? `, by ${code(key)}` : ""}, into the final result.`
        : s === "hashed" ? `PostgreSQL groups the rows in a hash table${key ? ` by ${code(key)}` : ""} and computes the aggregates for each group.`
        : s === "sorted" ? `${E} groups rows that arrive already sorted${key ? ` by ${code(key)}` : ""}, finishing each group as the next begins.`
        : s === "temporary table" ? `MySQL groups the rows in an internal temporary table, one row per group, updating each group's aggregates as rows arrive.`
        : s === "plain" || (pg && !key) ? `${E} computes ${detail(n, "Computes") ? code(detail(n, "Computes")!) : "the aggregates"} over all its input rows, producing one row.`
        : `${E} computes aggregates${key ? ` grouped by ${code(key)}` : ""}.`;
      whatMore = s === "temporary table" ? "The temporary table lives in memory and moves to disk if it grows past MySQL's limit for internal temporary tables." : s === "hashed" ? "The hash table needs memory for every group at once; when it would exceed `work_mem` × `hash_mem_multiplier`, PostgreSQL spills groups to disk." : undefined;
      why.push("The query uses GROUP BY, DISTINCT or aggregate functions.");
      check.push(`Groups: estimated ${num(est)}${n.act ? `, measured ${num(actualTotal(n))}` : ""}.`);
      problem = noted ?? { tone: "fine", text: "It does the work the query asks for." };
      break;
    }
    case "window":
      title = n.label;
      diagram = "aggregate";
      what = `${E} computes window functions (OVER …) for each row, using the rows around it in its partition.`;
      why.push("The query uses window functions.");
      problem = noted ?? { tone: "fine", text: "" };
      break;
    case "unique":
      what = `${E} removes duplicate rows from sorted input.`;
      why.push("The query uses DISTINCT, UNION or a set operation.");
      problem = noted ?? { tone: "fine", text: "" };
      break;
    case "limit":
      title = `Limit${detail(n, "Limit") ? `: ${detail(n, "Limit")}` : ""}`;
      diagram = "limit";
      what = `${E} stops asking for rows once it has ${detail(n, "Limit") ? code(detail(n, "Limit")!) : "as many as the LIMIT allows"}.`;
      whatMore = "Operations below can stop early too, unless one of them (a sort, a hash, an aggregate) has to see every row first.";
      why.push("The query has a LIMIT.");
      problem = noted ?? { tone: "fine", text: "" };
      break;
    case "filter":
      title = "Filter";
      what = `MySQL keeps only the rows that satisfy ${code(filterOf(n) ?? "the condition")} and passes them up. MySQL shows a filter as its own step; PostgreSQL attaches filters to the operation that reads.`;
      why.push("Part of the WHERE (or ON) condition could not be answered by an index, so it is checked row by row.");
      check.push(`Rows kept: estimated ${num(est)}${n.act ? `, measured ${num(actualTotal(n))}` : ""}${n.children[0] ? ` of ${n.children[0].act ? `${num(actualTotal(n.children[0]))} read` : `${num(n.children[0].est.rows)} expected`}` : ""}.`);
      problem = noted ?? { tone: "fine", text: "See the read below it." };
      break;
    case "materialize":
      diagram = "store";
      what = pg ? "PostgreSQL stores the rows from below in memory (spilling to disk if large) so the operation above can read them again without repeating the work." : `MySQL runs the part below once and stores its rows in a temporary table${detail(n, "CTE") ? ` (the CTE ${code(detail(n, "CTE")!)})` : ""}, so they can be read from there.`;
      why.push(pg ? "Usually the inner side of a nested loop, which would otherwise redo this work for every outer row." : "A derived table, CTE or subquery is used as a table.");
      problem = noted ?? { tone: "fine", text: "It avoids repeated work." };
      break;
    case "memoize":
      diagram = "store";
      what = "PostgreSQL caches the inner side's results per key value, so repeated keys from the outer side are answered from the cache instead of running the lookup again.";
      why.push("The planner expects the outer side to repeat the same key values.");
      problem = noted ?? { tone: "fine", text: "It saves repeated lookups." };
      break;
    case "temp-scan":
      title = "Read back the temporary table";
      what = "MySQL reads the rows of the internal temporary table that the step below filled (for example the groups of an aggregation).";
      why.push("The step below collected its results in a temporary table.");
      problem = noted ?? { tone: "fine", text: "" };
      break;
    case "derived-scan":
      title = `${n.label}${detail(n, "CTE Name", "Function Name") ? ` ${detail(n, "CTE Name", "Function Name")}` : n.alias ? ` ${n.alias}` : ""}`;
      what = `PostgreSQL reads rows produced inside the query (${n.label.replace(" Scan", "").toLowerCase()}) rather than from a table.`;
      why.push("The query reads from a CTE, subquery, function or VALUES list.");
      problem = noted ?? { tone: "fine", text: "" };
      break;
    case "gather":
      title = n.label;
      what = `PostgreSQL runs the part below in ${n.workers?.planned != null ? `${n.workers.planned} parallel worker${n.workers.planned === 1 ? "" : "s"}` : "parallel workers"} plus itself, and collects their rows${n.label === "Gather Merge" ? ", keeping them in order" : ""}.`;
      why.push("The planner expects enough work below for parallel processes to finish sooner.");
      problem = noted ?? { tone: "fine", text: "" };
      break;
    case "append":
      what = `${E} returns the rows of each input in turn: the parts of a UNION ALL, or the partitions of a partitioned table.`;
      why.push("The query combines several inputs.");
      problem = noted ?? { tone: "fine", text: "" };
      break;
    case "modify":
      what = `${n.label}: PostgreSQL would change the rows found below. Explain only plans it; nothing was changed.`;
      why.push("The statement changes data.");
      problem = noted ?? { tone: "unknown", label: "Not assessed", text: "See the operations below, which find the rows to change." };
      break;
    case "result":
      what = n.label === "Stream results" ? "MySQL passes rows up as they arrive, without storing them." : `${E} produces rows without reading a table here (constants, or a step that needs no input).`;
      why.push("Part of how the engine assembles the result.");
      problem = noted ?? { tone: "fine", text: "" };
      break;
    default:
      what = `${E} runs ${code(n.label)}${n.details[0] ? `: ${code(n.details[0].text)}` : ""}. There is no plain-English description for this operation yet; the raw details below show what ${E} reported.`;
      why.push("See the engine's documentation for this operation.");
      problem = noted ?? { tone: "unknown", label: "Not assessed", text: "No assessment is available for this operation." };
  }
  if (n.act?.never) problem = { tone: "fine", text: "It never ran: an operation above did not need its rows." };
  return { title, what, whatMore, why, problem, check, diagram, indexes };
}

/* The whole query, start to finish ------------------------------------------------------------------- */

function summary(plan: Plan, db: Database, found: Insight[]): string[] {
  const E = ENGINE[plan.engine];
  const steps: string[] = [];
  const T = (n: PlanNode) => code(nameOf(plan, db, n));
  const rowsOf = (n: PlanNode, what = "row") =>
    n.act && !n.act.never ? ` (${plural(actualTotal(n), what)}${n.act.loops > 1 ? ` over ${runsOf(n)}` : ""})` : n.est.rows != null ? ` (about ${plural(n.est.rows, what)} expected)` : "";

  /** One read, with the filter above it on MySQL. */
  const readPhrase = (rf: { read: PlanNode; filter?: string; filterNode?: PlanNode }, withCount = true) => {
    const n = rf.read;
    const keep = rf.filter ? ` and keeps those where ${code(rf.filter)}` : "";
    const counted = (x: PlanNode) => (withCount ? rowsOf(x) : "");
    const out = rf.filterNode ?? n;
    switch (n.op) {
      case "table-scan":
        return `reads every row of ${T(n)}${keep}${counted(out)}`;
      case "index-scan":
        return plan.engine === "postgres" && detail(n, "Index Cond") ? `uses the index ${code(n.index!)} to find rows of ${T(n)} where ${code(detail(n, "Index Cond")!)}${keep}${counted(out)}` : `reads ${T(n)} in the order of the index ${code(n.index ?? "")}${keep}${counted(out)}`;
      case "index-only-scan":
        return `answers from the index ${code(n.index ?? "")} alone${detail(n, "Index Cond") ? ` for ${code(detail(n, "Index Cond")!)}` : ""}, without reading ${T(n)}${keep}${counted(out)}`;
      case "bitmap-heap": {
        const ix = n.children.find((c) => c.op === "bitmap-index");
        return `uses ${ix?.index ? `the index ${code(ix.index)}` : "indexes"} to mark the pages of ${T(n)} holding rows where ${code(detail(n, "Recheck Cond") ?? "the condition holds")}, then reads those pages${keep}${counted(out)}`;
      }
      case "unique-lookup":
        return `looks up the single matching row of ${T(n)}${n.index ? ` through ${code(n.index)}` : ""}${detail(n, "Lookup") ? ` (${code(detail(n, "Lookup")!)})` : ""}${keep}`;
      case "index-lookup":
        return `looks up the rows of ${T(n)} with ${code(n.index ?? "an index")} where ${code(detail(n, "Lookup") ?? "the key matches")}${keep}${counted(out)}`;
      case "index-range":
        return `reads a range of the index ${code(n.index ?? "")} on ${T(n)}${detail(n, "Range") ? ` (${code(detail(n, "Range")!)})` : ""}${keep}${counted(out)}`;
      default:
        return `reads ${T(n)}`;
    }
  };

  /** A subquery's own steps, as one clause ("uses …, then computes …"), kept out of the main sequence. */
  const clause = (s: PlanNode): string | null => {
    const outer = steps.splice(0);
    walk(s);
    const mine = steps.splice(0, steps.length, ...outer);
    return mine.length ? mine.join(", then ") : null;
  };
  /** Subqueries hang off the step that uses them: an InitPlan runs once, before it; a SubPlan once per row of it. */
  const walk = (n: PlanNode): void => {
    if (n.act?.never) return;
    const subs = n.children.filter((c) => (c.role === "InitPlan" || c.role === "SubPlan") && !c.act?.never);
    for (const s of subs.filter((s) => s.role === "InitPlan")) {
      const c = clause(s);
      if (c) steps.push(`runs a subquery once, before the rest: it ${c}`);
    }
    step(n);
    for (const s of subs.filter((s) => s.role === "SubPlan")) {
      const c = clause(s);
      if (c) steps.push(`runs a subquery for each of those rows: it ${c}${s.act ? ` (the subquery ran ${plural(s.act.loops, "time")})` : ""}`);
    }
  };
  const step = (n: PlanNode): void => {
    const rf = readWithFilter(n);
    if (rf) return void steps.push(readPhrase(rf));
    const kids = n.children.filter((c) => c.role !== "InitPlan" && c.role !== "SubPlan");
    switch (n.op) {
      case "nested-loop": {
        const [outer, inner] = kids;
        if (outer) walk(outer);
        const ir = inner && readWithFilter(inner);
        const reps = inner?.act ? ` (${plural(inner.act.loops, "time")})` : "";
        if (ir) steps.push(`${readPhrase(ir, false)}, once for each of those rows${reps}`);
        else if (inner) {
          walk(inner);
          steps.push(`repeats that once for each row of the first input (a nested loop)${reps}`);
        }
        return;
      }
      case "hash-join": {
        const [probe, build] = kids;
        const b = build?.op === "hash" ? build.children[0] : build;
        const brf = b && readWithFilter(b);
        const cond = detail(n, "Hash Cond", "Hash condition");
        if (brf) steps.push(`${readPhrase(brf)} and puts them in a hash table`);
        else {
          if (b) walk(b);
          steps.push("puts those rows in a hash table");
        }
        if (probe) walk(probe);
        steps.push(`looks up each of those rows in the hash table${brf ? ` of ${T(brf.read)}` : ""}${cond ? ` on ${code(cond)}` : ""} (a hash join)${rowsOf(n)}`);
        return;
      }
      case "merge-join":
        kids.forEach(walk);
        return void steps.push(`walks both inputs in key order, pairing equal keys (a merge join)${rowsOf(n)}`);
      default:
        kids.forEach(walk);
    }
    const key = detail(n, "Sort Key", "Sort key");
    switch (n.op) {
      case "sort":
      case "incremental-sort":
        return void steps.push(`sorts the rows${key ? ` by ${code(key)}` : ""}${n.sort?.limit ? `, keeping the first ${num(n.sort.limit)}` : ""}${n.sort?.disk ? ", using temporary files on disk" : ""}`);
      case "aggregate":
        return void steps.push(
          detail(n, "Partial Mode") === "Partial" ? `groups each worker's share of the rows by ${code(detail(n, "Group Key") ?? "the group key")}${rowsOf(n, "partial group")}`
          : detail(n, "Partial Mode") === "Finalize" ? `combines the workers' partial groups${detail(n, "Group Key") ? ` by ${code(detail(n, "Group Key")!)}` : ""}${rowsOf(n, "group")}`
          : detail(n, "Group Key") ? `groups the rows by ${code(detail(n, "Group Key")!)}${n.strategy === "Hashed" ? " in a hash table" : ""}${rowsOf(n, "group")}`
          : n.strategy === "temporary table" ? `groups the rows in a temporary table${rowsOf(n, "group")}`
          : `computes ${detail(n, "Computes") ? code(detail(n, "Computes")!) : "the aggregates"} over them`,
        );
      case "window":
        return void steps.push("computes the window functions");
      case "unique":
        return void steps.push("removes duplicates");
      case "limit":
        return void steps.push(detail(n, "Limit") ? `stops after ${code(detail(n, "Limit")!)}` : n.act && !n.act.never ? `returns the first ${plural(actualTotal(n), "row")} and stops` : `stops after the rows the LIMIT asks for${n.est.rows != null ? ` (about ${plural(n.est.rows, "row")})` : ""}`);
      case "filter":
        return void steps.push(`keeps only rows where ${code(filterOf(n) ?? "the condition holds")}`);
      case "gather":
        return void steps.push(`collects the rows from the ${n.workers?.launched ?? n.workers?.planned ?? "parallel"} parallel workers that shared this work`);
      case "append":
        return void steps.push("combines the rows of those parts");
      case "materialize":
        return void (plan.engine === "mysql" && steps.push("stores them in a temporary table"));
      case "modify":
        return void steps.push(`would ${(n.label.split(" ")[0] ?? "change").toLowerCase()} those rows of ${code(n.table ?? "the table")}`);
      case "derived-scan":
        return void steps.push(`reads the rows of ${code(detail(n, "CTE Name", "Function Name") ?? n.alias ?? n.label)}`);
    }
  };
  walk(plan.root);

  const lead = ["First", "Then", "Next", "After that"];
  const flow = steps.map((s, i) => (i === steps.length - 1 && i > 0 ? `Finally, it ${s}.` : `${i === 0 ? `First, ${E}` : `${lead[1 + ((i - 1) % 3)]}, it`} ${s}.`)).join(" ");
  const out = [flow || `${E} reported a single ${code(plan.root.label)} operation.`];
  const top = found.filter((x) => x.confidence !== "low").slice(0, 2);
  if (top.length) out.push(`Worth investigating: ${top.map((x) => x.title).join("; ")}. Each insight below lists the evidence.`);
  else if (found.length) out.push(`Nothing clearly stands out. Confidence is low for ${found.length === 1 ? "the signal" : "the signals"} below${plan.measured ? "" : "; Analyze… (runs the query) would measure what really happens"}.`);
  else out.push(plan.measured ? "Nothing in the measured plan stands out: estimates were close and no step dominated in a way that suggests a problem." : "Nothing in the estimated plan stands out. Estimates can be wrong. Analyze… runs the query to measure what really happens.");
  if (!plan.measured) out.push("This is the optimizer's estimated plan: nothing ran. Row counts and costs are predictions.");
  return out;
}

export function explain(plan: Plan, db: Database): Explanation {
  const found = insights(plan, db);
  return { summary: summary(plan, db, found), insights: found, nodes: plan.nodes.map((n) => nodeText(plan, db, n, found)) };
}

/** For bars in the plan view: each node's share of the query, by self time (measured) or own cost (estimated). */
export function weights(plan: Plan): number[] {
  if (plan.measured) {
    const self = plan.nodes.map((n) => selfMs(n) ?? 0);
    const all = self.reduce((a, b) => a + b, 0) || 1;
    return self.map((s) => s / all);
  }
  // A nested loop's inner side is costed per run and runs once per outer row: scale it by the outer row estimate, so
  // the cost a step stands for includes its repetitions. Nodes without a cost (MySQL's top steps) count as none.
  const runs = new Map<number, number>();
  const visit = (n: PlanNode, k: number) => {
    runs.set(n.id, k);
    n.children.forEach((c, i) => visit(c, n.op === "nested-loop" && i === 1 ? k * Math.max(1, n.children[0].est.rows ?? 1) : k));
  };
  visit(plan.root, 1);
  const total = (n: PlanNode) => (n.est.cost ?? 0) * runs.get(n.id)!;
  const own = plan.nodes.map((n) => (n.est.cost == null ? 0 : Math.max(0, total(n) - n.children.reduce((s, c) => s + total(c), 0))));
  const all = own.reduce((a, b) => a + b, 0) || 1;
  return own.map((c) => c / all);
}
