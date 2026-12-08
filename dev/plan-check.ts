// Checks the plan readers (src/plan/pg.ts, mysql.ts) and Explain Insights (src/plan/explain.ts) on plans the dev
// databases really produced. Run: bun dev/plan-check.ts
import assert from "node:assert/strict";
import type { Database, Table } from "../src/data/model";
import { actualTotal, elapsedMs, inclusiveMs, selfMs } from "../src/plan/model";
import { readMysql } from "../src/plan/mysql";
import { readPg } from "../src/plan/pg";
// explain.ts reaches settings.ts through format.ts, which touches window and localStorage on load: stub them first (see activity-check.ts).
Object.assign(globalThis, {
  window: { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {} },
  document: { documentElement: { dataset: {}, classList: { add() {}, remove() {} } } },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
});
const { explain, indexSet } = await import("../src/plan/explain");

const table = (schema: string, name: string, estimate: number, columns: string[], indexes: [string, string[]][] = []): Table => ({
  id: `${schema}.${name}`, schema, name, kind: "table", estimate, sizeBytes: null, pk: [], constraints: [], foreignKeys: [],
  columns: columns.map((c) => ({ name: c, type: "", kind: "text" })),
  indexes: indexes.map(([n, cols]) => ({ name: n, columns: cols, method: "btree" })),
});
const plain = (s: string) => s.replace(/`/g, "");

/* MySQL: EXPLAIN ANALYZE, with a time printed in scientific notation and a Filter above the read. */
const myRaw = `-> Limit: 5 row(s)  (actual time=0.117..0.118 rows=5 loops=1)
    -> Sort: \`count(*)\` DESC, limit input to 5 row(s) per chunk  (actual time=0.117..0.117 rows=5 loops=1)
        -> Table scan on <temporary>  (actual time=0.105..0.107 rows=22 loops=1)
            -> Aggregate using temporary table  (actual time=0.104..0.104 rows=22 loops=1)
                -> Nested loop inner join  (cost=21.2 rows=19.7) (actual time=0.0323..0.0804 rows=27 loops=1)
                    -> Filter: (o.\`status\` = 'shipped')  (cost=14.3 rows=19.7) (actual time=0.025..0.0531 rows=27 loops=1)
                        -> Table scan on o  (cost=14.3 rows=118) (actual time=0.022..0.0438 rows=118 loops=1)
                    -> Single-row index lookup on c using PRIMARY (id=o.customer_id)  (cost=0.255 rows=1) (actual time=796e-6..821e-6 rows=1 loops=27)`;
const mySql = "select c.email, count(*) from customers c join orders o on o.customer_id = c.id where o.status='shipped' group by c.email order by 2 desc limit 5";
const my = readMysql(myRaw, mySql, "", true, 0);
assert.deepEqual(my.nodes.map((n) => n.op), ["limit", "sort", "temp-scan", "aggregate", "nested-loop", "filter", "table-scan", "unique-lookup"]);
const lookup = my.nodes[7];
assert.deepEqual([lookup.table, lookup.index, lookup.act?.loops, lookup.act?.lastMs, lookup.role], ["c", "PRIMARY", 27, 821e-6, "Inner"]);
assert.deepEqual([my.nodes[6].est.rows, my.nodes[6].act?.rows, my.nodes[1].sort?.limit], [118, 118, 5]);
assert.ok(selfMs(my.nodes[4])! >= 0);
const myDb: Database = { name: "storefront", engine: "mysql", schemas: [], tables: [table("storefront", "customers", 64, ["id", "email"]), table("storefront", "orders", 118, ["id", "customer_id", "status"], [["idx_customer_placed", ["customer_id", "placed_at"]]])] };
const myX = explain(my, myDb);
assert.equal(
  plain(myX.summary[0]),
  "First, MySQL reads every row of orders (o) and keeps those where (o.status = 'shipped') (27 rows). Then, it looks up the single matching row of customers (c) through PRIMARY (id=o.customer_id), once for each of those rows (27 times). Next, it groups the rows in a temporary table (22 groups). After that, it sorts the rows by count(*) DESC, keeping the first 5. Finally, it stops after 5 row(s).",
);
assert.equal(myX.insights.length, 0, "a small, well-estimated plan raises nothing");
// A full scan of a small table is not called a problem; its filter (on the Filter above it) is still its filter.
assert.equal(myX.nodes[6].problem.tone, "fine");
assert.match(plain(myX.nodes[6].what), /reads every row of orders \(o\)/);

/* PostgreSQL: a correlated subquery that reads a large table once per outer row, with a misestimate-free plan. */
const sub = { "Node Type": "Seq Scan", "Parent Relationship": "Outer", "Relation Name": "request_log", Alias: "l", "Plan Rows": 35556, "Total Cost": 17000, "Startup Cost": 0, "Actual Rows": 35556, "Actual Loops": 9, "Actual Startup Time": 0.01, "Actual Total Time": 40, Filter: "(actor_id = r.id)", "Rows Removed by Filter": 284444 };
const pgRaw = JSON.stringify([{ Plan: { "Node Type": "Seq Scan", "Relation Name": "reviewers", Alias: "r", "Plan Rows": 9, "Total Cost": 160000, "Startup Cost": 0, "Actual Rows": 9, "Actual Loops": 1, "Actual Startup Time": 0.02, "Actual Total Time": 380, Plans: [{ "Node Type": "Aggregate", Strategy: "Plain", "Parent Relationship": "SubPlan", "Plan Rows": 1, "Total Cost": 17800, "Actual Rows": 1, "Actual Loops": 9, "Actual Total Time": 41, Plans: [sub] }] }, "Planning Time": 0.2, "Execution Time": 400 }]);
const pg = readPg(pgRaw, "select r.email, (select count(*) from audit.request_log l where l.actor_id = r.id) from reviewers r", "", true, 0);
assert.deepEqual([pg.nodes.length, pg.nodes[2].removed?.filter, actualTotal(pg.nodes[2]), pg.executionMs], [3, 284444, 320004, 400]);
const pgDb: Database = { name: "assessments", engine: "postgres", schemas: [], tables: [table("public", "reviewers", 9, ["id", "email"]), table("audit", "request_log", 320000, ["id", "actor_id", "method"], [["request_log_pkey", ["id"]]])] };
const pgX = explain(pg, pgDb);
assert.match(plain(pgX.summary[0]), /^First, PostgreSQL reads every row of reviewers \(r\) \(9 rows\)\. Finally, it runs a subquery for each of those rows: it reads every row of audit\.request_log \(l\).*, then computes the aggregates over them \(the subquery ran 9 times\)\.$/);
assert.equal(pgX.insights[0].key, "loops-1", "the repeated subquery is the first insight");
assert.equal(pgX.insights[0].node, 2, "and it points at the scan doing the work");
assert.equal(pgX.insights[0].confidence, "high");
// `r.id` belongs to reviewers: request_log's own `id` index is not offered as serving `actor_id = r.id`.
assert.ok(!pgX.nodes[2].why.join(" ").includes("request_log_pkey"), pgX.nodes[2].why.join(" "));
assert.match(plain(pgX.nodes[2].why.join(" ")), /No index on request_log starts with actor_id/);

/* Estimates: a function of a column has no statistics, and the insight says so. */
const est = readPg(JSON.stringify([{ Plan: { "Node Type": "Seq Scan", "Relation Name": "request_log", Alias: "request_log", "Plan Rows": 1600, "Total Cost": 8000, "Startup Cost": 0, "Actual Rows": 160002, "Actual Loops": 1, "Actual Total Time": 60, Filter: "(lower(method) = 'get'::text)", "Rows Removed by Filter": 159998 } }]), "select * from audit.request_log where lower(method) = 'get'", "", true, 0);
const estX = explain(est, pgDb);
assert.match(plain(estX.insights[0].title), /underestimated the rows from Seq Scan on audit\.request_log by 100×/);
assert.match(plain(estX.insights[0].investigate[0]), /applies lower\(method\)\. PostgreSQL keeps statistics for columns, not for expressions/);
// A sort under a LIMIT stops after the rows asked for: fewer rows than estimated is not a misestimate there.
const limited = readPg(JSON.stringify([{ Plan: { "Node Type": "Limit", "Plan Rows": 25, "Total Cost": 30, "Actual Rows": 25, "Actual Loops": 1, "Actual Total Time": 1, Plans: [{ "Node Type": "Sort", "Parent Relationship": "Outer", "Sort Key": ["score DESC"], "Sort Method": "top-N heapsort", "Sort Space Type": "Memory", "Sort Space Used": 29, "Plan Rows": 292, "Total Cost": 29, "Actual Rows": 25, "Actual Loops": 1, "Actual Total Time": 0.9 }] } }]), "select * from attempts order by score desc limit 25", "", true, 0);
assert.equal(explain(limited, pgDb).insights.length, 0);
assert.equal(explain(limited, pgDb).nodes[1].problem.tone, "fine");
// Half the table matched: reading all of it is not flagged as a wasteful scan.
assert.ok(!estX.insights.some((i) => i.key.startsWith("scan-")));
// Parallel work: two workers and the leader each spend ~90 ms in the scan. That is 270 ms of process time but ~90 ms on
// the clock, and the Gather above (100 ms elapsed) must not look like it spent no time of its own.
const par = readPg(JSON.stringify([{ "Execution Time": 101, Plan: { "Node Type": "Gather", "Workers Planned": 2, "Workers Launched": 2, "Plan Rows": 3, "Total Cost": 9, "Actual Rows": 3, "Actual Loops": 1, "Actual Total Time": 100, Plans: [{ "Node Type": "Aggregate", "Strategy": "Plain", "Partial Mode": "Partial", "Parent Relationship": "Outer", "Plan Rows": 1, "Total Cost": 8, "Actual Rows": 1, "Actual Loops": 3, "Actual Total Time": 95, Plans: [{ "Node Type": "Seq Scan", "Parallel Aware": true, "Relation Name": "request_log", "Alias": "request_log", "Parent Relationship": "Outer", "Plan Rows": 100000, "Total Cost": 7, "Actual Rows": 106667, "Actual Loops": 3, "Actual Total Time": 90 }] }] } }]), "select count(*) from audit.request_log", "", true, 0);
const [gather, partial, pscan] = par.nodes;
assert.deepEqual(par.nodes.map((n) => n.processes), [1, 3, 3]);
assert.deepEqual([inclusiveMs(pscan), elapsedMs(pscan), selfMs(pscan), selfMs(partial), selfMs(gather)], [270, 90, 90, 5, 5]);
assert.match(plain(explain(par, pgDb).summary[0]), /\(320,001 rows over 3 parallel processes\)/);
// Index applicability on a table with many indexes: precise about expressions, key order, partial and non-B-tree indexes.
const users: Table = {
  ...table("public", "users", 500_000, ["id", "username", "email", "status", "org_id", "deleted_at", "meta", "created_at"]),
  indexes: [
    { name: "users_pkey", columns: ["id"], method: "btree", unique: true, primary: true },
    { name: "users_lower_username_idx", columns: ["lower((username)::text)"], method: "btree" },
    { name: "users_org_status_idx", columns: ["org_id", "status"], method: "btree" },
    { name: "users_live_status_idx", columns: ["status"], method: "btree", where: "(deleted_at IS NULL)" },
    { name: "users_meta_gin", columns: ["meta"], method: "gin" },
    { name: "users_email_key", columns: ["email"], method: "btree", unique: true },
    { name: "users_created_brin", columns: ["created_at"], method: "brin" },
  ],
};
const byName = (s: ReturnType<typeof indexSet>) => Object.fromEntries([...s.relevant, ...s.other].map((n) => [n.name, n]));
const lowered = indexSet("postgres", users, "((status = 'active'::text) AND (lower((username)::text) = 'ali'::text))");
assert.deepEqual(lowered.relevant.map((n) => [n.name, n.fit]), [["users_lower_username_idx", "fits"], ["users_live_status_idx", "maybe"], ["users_org_status_idx", "weak"]]);
assert.equal(lowered.total, 7);
assert.match(plain(byName(lowered).users_live_status_idx.note!), /partial index: it holds only rows where \(deleted_at IS NULL\).*This is not checked/);
assert.match(plain(byName(lowered).users_org_status_idx.note!), /status is its second key, after org_id/);
assert.ok(!byName(lowered).users_email_key.fit, "an index the filter does not touch is not called relevant");
// lower(username) does not serve a filter on plain username, and a plain username index would not serve lower(username).
const bareName = indexSet("postgres", users, "((username)::text = 'Ali'::text)");
assert.equal(byName(bareName).users_lower_username_idx.fit, "no");
assert.match(plain(byName(bareName).users_lower_username_idx.note!), /uses username directly, which this index cannot search for/);
const withPlain: Table = { ...users, indexes: [{ name: "users_username_idx", columns: ["username"], method: "btree" }] };
assert.equal(indexSet("postgres", withPlain, "(lower((username)::text) = 'ali'::text)").relevant[0].fit, "no");
// A GIN index is never promised for a filter: Loupe does not check operator classes.
assert.equal(indexSet("postgres", users, "(meta @> '{\"a\": 1}'::jsonb)").relevant[0].fit, "maybe");
// The operator matters too: `<>` cannot be searched, LIKE only for a prefix (and in PostgreSQL only with C collation or pattern ops).
assert.equal(indexSet("postgres", withPlain, "((username)::text <> 'x'::text)").relevant[0].fit, "no");
assert.match(plain(indexSet("postgres", withPlain, "((username)::text ~~ 'ali%'::text)").relevant[0].note!), /fixed prefix .* text_pattern_ops/);
assert.equal(indexSet("postgres", withPlain, "((username)::text = 'ali'::text)").relevant[0].fit, "fits");
// No filter: nothing is relevant, every index is listed.
assert.deepEqual([indexSet("postgres", users, undefined).relevant.length, indexSet("postgres", users, undefined).other.length], [0, 7]);
// A verdict never opens by repeating its own label (Unlikely, It depends…).
for (const x of [myX, pgX, estX]) for (const n of x.nodes) assert.doesNotMatch(n.problem.text, /^(No|Not likely|Not necessarily|Not by itself|Usually not)\b/, n.problem.text);
console.log("plan: ok");
