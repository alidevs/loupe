// Checks Schema drift's explanations, findings and migration previews (src/drift/explain.ts, migrate.ts) on real
// comparisons of the drift fixtures (dev/seed/drift.*.sql), captured in dev/drift-fixtures.json:
//   pg      PostgreSQL 16 drift_staging → drift_prod (public, billing)
//   pg14    PostgreSQL 16 → PostgreSQL 14 (public)
//   my      MySQL 8.4 drift_staging → drift_prod
//   limited MySQL 8.4 → drift_prod read by loupe_limited (SELECT on two tables only)
//   same    MySQL 8.4 drift_prod → MySQL 8.0.28 drift_prod (identical)
// Run: bun dev/drift-check.ts
import assert from "node:assert/strict";
import fixtures from "./drift-fixtures.json";
import type { Comparison, Item } from "../src/drift/types";
// explain.ts reaches settings.ts through format.ts, which touches window and localStorage on load: stub them first (see activity-check.ts).
Object.assign(globalThis, {
  window: { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {} },
  document: { documentElement: { dataset: {}, classList: { add() {}, remove() {} } } },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
});
const { explainItem, findings, summarize } = await import("../src/drift/explain");
const { migration } = await import("../src/drift/migrate");

const { pg, pg14, my, limited, same } = fixtures as unknown as Record<string, Comparison>;
const item = (cmp: Comparison, id: string): Item => {
  const i = cmp.items.find((x) => x.id === id);
  assert.ok(i, `${id} is in the comparison`);
  return i;
};
const sql = (cmp: Comparison, id: string) => migration(item(cmp, id), cmp).statements;
const live = (cmp: Comparison, id: string) => sql(cmp, id).filter((s) => !s.sql.startsWith("--")).map((s) => s.sql);

// Never anything to run that destroys: every destructive statement, in every comparison, is commented out line by line.
for (const cmp of [pg, pg14, my, limited, same])
  for (const i of cmp.items.filter((x) => x.status !== "same")) {
    const m = migration(i, cmp);
    for (const s of m.statements.filter((x) => x.kind === "destructive")) assert.ok(s.sql.split("\n").every((l) => l.startsWith("-- ")), `${i.id}: ${s.sql}`);
    for (const s of m.statements) assert.doesNotMatch(s.sql, /^\s*(DROP|TRUNCATE|DELETE)\b/im, `${i.id} runs nothing destructive`);
    // Direction: SQL changes the target, named by its own schema.
    for (const s of m.statements) assert.doesNotMatch(s.sql, /\bdrift_staging\./, `${i.id} targets drift_prod`);
  }

// Narrowing to NOT NULL: a precheck, a widening that only locks, then the data-dependent rule.
assert.deepEqual(live(pg, "c:public.users.email"), ["ALTER TABLE public.users ALTER COLUMN email TYPE character varying(320);", "ALTER TABLE public.users ALTER COLUMN email SET NOT NULL;"]);
assert.ok(migration(item(pg, "c:public.users.email"), pg).prechecks.includes("SELECT count(*) FROM public.users WHERE email IS NULL;"));
assert.equal(explainItem(item(pg, "c:public.users.email"), pg)!.risk.level, "data");

// Identity vs serial: manual review only; never a lone DROP DEFAULT that would leave inserts without ids.
assert.deepEqual(live(pg, "c:public.users.id"), []);
assert.equal(migration(item(pg, "c:public.users.id"), pg).manual.length, 1);

// Foreign keys and checks are added NOT VALID, then validated.
assert.match(live(pg, "k:public.memberships.memberships_org_id_org_region_fkey")[0], /ON DELETE CASCADE NOT VALID;$/);
assert.match(live(pg, "k:public.memberships.memberships_org_id_org_region_fkey")[1], /VALIDATE CONSTRAINT/);
assert.deepEqual(live(pg, "k:public.invoices.invoices_amount_check"), ["ALTER TABLE public.invoices VALIDATE CONSTRAINT invoices_amount_check;"]);

// Indexes are built concurrently; an appended enum value keeps its place; a reordered enum is manual.
assert.match(live(pg, "i:public.users.users_live_status_idx")[0], /^CREATE INDEX CONCURRENTLY users_live_status_idx .* WHERE \(deleted_at IS NULL\);$/);
assert.deepEqual(live(pg, "e:public.mood"), ["ALTER TYPE public.mood ADD VALUE 'ecstatic' AFTER 'happy';"]);
assert.deepEqual(live(pg, "e:public.tier"), []);

// NULLS NOT DISTINCT: explained as a NULL rule, not as different columns.
const nnd = explainItem(item(pg, "k:public.invoices.invoices_ref_key"), pg)!;
assert.match(nnd.what, /covers `ref` on both sides/);
assert.match(nnd.why, /two rows holding NULL/);

// Headlines name the source first.
assert.match(explainItem(item(pg, "c:public.users.email"), pg)!.headline, /between Core Staging and Core Production/);

// Across versions: NULLS NOT DISTINCT cannot be written for PostgreSQL 14, and is said so.
const n14 = explainItem(item(pg14, "k:public.invoices.invoices_ref_key"), pg14)!;
assert.ok(n14.compat.some((c) => /PostgreSQL 15/.test(c)));
assert.deepEqual(live(pg14, "k:public.invoices.invoices_ref_key"), []);
// PostgreSQL 14 qualifies columns in view text (`users.id`): that alone is uncertain, never a difference.
assert.equal(item(pg14, "v:public.user_emails").status, "uncertain");
assert.equal(item(pg14, "v:public.active_users").status, "modified");

// MySQL: display widths are not differences; collation and type changes are manual; DESC index rebuilt.
assert.ok(my.items.every((i) => !i.rows.some((r) => r.change === "changed" && /^\w*int\(\d+\)/.test(r.source ?? "") && r.source?.replace(/\(\d+\)/, "") === r.target?.replace(/\(\d+\)/, ""))));
assert.deepEqual(live(my, "c:drift_staging.users.bio"), []);
assert.deepEqual(live(my, "i:drift_staging.users.users_created_idx"), ["CREATE INDEX users_created_idx ON drift_prod.users (created_at DESC);"]);
assert.deepEqual(live(my, "i:drift_staging.users.users_score_idx"), ["ALTER TABLE drift_prod.users ALTER INDEX users_score_idx INVISIBLE;"]);

// A user who cannot see everything: nothing missing is called removed or added, and findings lead with that.
assert.equal(limited.complete, false);
assert.ok(limited.items.every((i) => i.status !== "removed" && i.status !== "added"));
assert.equal(item(limited, "t:drift_staging.audit_log").status, "uncertain");
assert.equal(findings(limited)[0].key, "visibility");
assert.equal(findings(limited)[0].confidence, "low");

// Identical schemas: nothing differs, and only the version note is found.
assert.ok(same.items.every((i) => i.status === "same"));
assert.deepEqual(summarize(same).tables, { added: 0, removed: 0, modified: 0 });
assert.ok(findings(same).every((f) => f.items.length === 0 || f.key === "versions"));

// Finding titles agree with their counts ("3 indexes", "1 primary key: differs") and use the database's own terms.
for (const cmp of [pg, pg14, my, limited, same]) for (const f of findings(cmp)) assert.doesNotMatch(f.title, /indexs|\b1 [^:]*: differ\b|\b(?:[02-9]|\d\d+) [^:]*: differs\b|\brule\b/, f.title);
console.log("drift-check: ok");
