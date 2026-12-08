// Checks Entity Timeline's traversal (src/timeline/discover.ts, run.ts) on a small in-memory copy of the fixture's
// shape (dev/seed/timeline.*.sql): what belongs to the record and what must never leak in through shared parents,
// cycles, dedupe, junctions, composite keys, caps, costly and forbidden paths, cancellation, naming and the summary.
// Run: bun dev/timeline-check.ts
import assert from "node:assert/strict";
import type { DbError, TimelineFetch } from "../src/data/api";
import type { Database, ForeignKey, Table } from "../src/data/model";
import type { TEvent } from "../src/timeline/discover";
import type { Fetcher } from "../src/timeline/run";
// discover.ts reaches settings.ts through format.ts, which touches window and localStorage on load: stub them first (see activity-check.ts).
Object.assign(globalThis, {
  window: { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {} },
  document: { documentElement: { dataset: {}, classList: { add() {}, remove() {} } } },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
});
const { AUTO_DEPTH, comparableTimes, orderKnown, orderTimes, coverage, eventsOf, isJunction, lifecycleMeaning, longDay, meaning, pathText, pathTo, placer, summarize, entityName, wallToEpoch } = await import("../src/timeline/discover");
const { cancel, ensure, explore, more, start, timelineKey, useTimelines } = await import("../src/timeline/run");

type Col = [name: string, kind?: string, type?: string];
const T = (name: string, cols: Col[], pk: string[], fks: [string, string[], string, string[]][] = [], opt: { estimate?: number; noIndex?: string[][]; schema?: string } = {}): Table => {
  const schema = opt.schema ?? "t";
  const foreignKeys: ForeignKey[] = fks.map(([n, columns, table, refColumns]) => ({ name: n, columns, table: table.includes(".") ? table : `t.${table}`, refColumns }));
  const noIndex = (opt.noIndex ?? []).map((c) => c.join());
  return {
    id: `${schema}.${name}`, schema, name, kind: "table", estimate: opt.estimate ?? 100, sizeBytes: null, pk, constraints: [], foreignKeys,
    columns: cols.map(([n, kind = "text", type = kind === "time" ? "timestamp with time zone" : kind === "date" ? "date" : "text"]) => ({ name: n, kind: kind as never, type, pk: pk.includes(n) })),
    indexes: foreignKeys.filter((f) => !noIndex.includes(f.columns.join())).map((f) => ({ name: `${f.name}_idx`, columns: f.columns.map((c) => (c === "UserId" ? '"UserId"' : c)), method: "btree" })),
  };
};
const db: Database = {
  name: "lab", engine: "postgres", schemas: ["t"],
  tables: [
    T("orgs", [["id", "int"], ["name"], ["created_at", "time"]], ["id"]),
    T("users", [["id", "int"], ["organization_id", "int"], ["referred_by", "int"], ["region_id", "int"], ["full_name"], ["created_at", "time"], ["updated_at", "time"], ["last_seen_local", "time", "timestamp without time zone"], ["birth_date", "date"]], ["id"], [["users_org", ["organization_id"], "orgs", ["id"]], ["users_ref", ["referred_by"], "users", ["id"]], ["users_region", ["region_id"], "private.regions", ["id"]]]),
    T("programs", [["id", "int"], ["title"], ["created_at", "time"]], ["id"]),
    T("applications", [["id", "int"], ["user_id", "int"], ["program_id", "int"], ["status", "enum"], ["created_at", "time"], ["submitted_at", "time"], ["approved_at", "time"], ["updated_at", "time"]], ["id"], [["app_user", ["user_id"], "users", ["id"]], ["app_program", ["program_id"], "programs", ["id"]]]),
    T("payments", [["id", "int"], ["application_id", "int"], ["user_id", "int"], ["amount", "num"], ["created_at", "time"], ["paid_at", "time"]], ["id"], [["pay_app", ["application_id"], "applications", ["id"]], ["pay_user", ["user_id"], "users", ["id"]]]),
    T("refunds", [["id", "int"], ["payment_id", "int"], ["created_at", "time"]], ["id"], [["ref_pay", ["payment_id"], "payments", ["id"]]]),
    T("attempts", [["exam_id", "int"], ["attempt_no", "int"], ["user_id", "int"], ["started_at", "time"]], ["exam_id", "attempt_no"], [["att_user", ["user_id"], "users", ["id"]]]),
    T("submissions", [["id", "int"], ["exam_id", "int"], ["attempt_no", "int"], ["score", "num"], ["SubmittedAt", "time"]], ["id"], [["sub_att", ["exam_id", "attempt_no"], "attempts", ["exam_id", "attempt_no"]]]),
    T("reviews", [["id", "int"], ["submission_id", "int"], ["created_at", "time"]], ["id"], [["rev_sub", ["submission_id"], "submissions", ["id"]]]),
    T("cohorts", [["id", "int"], ["name"], ["created_at", "time"]], ["id"]),
    T("members", [["cohort_id", "int"], ["user_id", "int"], ["joined_at", "time"]], ["cohort_id", "user_id"], [["mem_cohort", ["cohort_id"], "cohorts", ["id"]], ["mem_user", ["user_id"], "users", ["id"]]]),
    T("audit", [["id", "int"], ["user_id", "int"], ["occurred_at", "time"]], ["id"], [["audit_user", ["user_id"], "users", ["id"]]], { estimate: 60_000, noIndex: [["user_id"]] }),
    T("cards", [["id", "int"], ["user_id", "int"], ["created_at", "time"]], ["id"], [["card_user", ["user_id"], "users", ["id"]]]),
    T("attendance", [["id", "int"], ["user_id", "int"], ["checked_in_at", "time", "timestamp without time zone"]], ["id"], [["att_user2", ["user_id"], "users", ["id"]]]),
    T("Certificates", [["Id", "int"], ["UserId", "int"], ["IssuedAt", "time"], ["CreatedOn", "time"]], ["Id"], [["cert_user", ["UserId"], "users", ["id"]]]),
  ],
};
const tb = (n: string) => db.tables.find((t) => t.name === n)!;

const z = (d: string) => `${d}+00`;
const rows: Record<string, Record<string, string | null>[]> = {
  orgs: [{ id: "1", name: "Engines", created_at: z("2019-03-01 10:00:00") }],
  users: [
    { id: "1", organization_id: "1", referred_by: "2", region_id: "7", full_name: "Ada", created_at: z("2025-10-12 09:30:00"), updated_at: z("2025-11-02 08:00:00"), last_seen_local: "2025-10-20 21:15:00", birth_date: "1990-12-10" },
    { id: "2", organization_id: "1", referred_by: null, region_id: null, full_name: "Charles", created_at: z("2025-09-01 08:00:00"), updated_at: null, last_seen_local: null, birth_date: null },
    { id: "3", organization_id: "1", referred_by: "1", region_id: null, full_name: "Grace", created_at: z("2025-11-05 12:00:00"), updated_at: null, last_seen_local: null, birth_date: null },
  ],
  programs: [{ id: "1", title: "Data", created_at: z("2025-01-10 09:00:00") }, { id: "2", title: "Security", created_at: z("2025-02-10 09:00:00") }],
  applications: [
    { id: "55", user_id: "1", program_id: "1", status: "approved", created_at: z("2025-10-14 07:55:00"), submitted_at: z("2025-10-14 08:05:00"), approved_at: z("2025-10-16 12:00:00"), updated_at: z("2025-10-16 12:00:00") },
    { id: "56", user_id: "1", program_id: "2", status: "draft", created_at: z("2025-10-14 23:30:00"), submitted_at: null, approved_at: null, updated_at: z("2025-10-14 23:30:00") },
    { id: "57", user_id: "1", program_id: "2", status: "approved", created_at: z("2025-10-15 09:00:00"), submitted_at: z("2025-10-15 09:10:00"), approved_at: null, updated_at: null },
    { id: "900", user_id: "2", program_id: "1", status: "submitted", created_at: z("2025-09-03 09:00:00"), submitted_at: null, approved_at: null, updated_at: null },
  ],
  payments: [
    { id: "901", application_id: "55", user_id: "1", amount: "1500.00", created_at: z("2025-10-15 10:00:00"), paid_at: z("2025-10-15 10:02:31.482117") },
    { id: "902", application_id: "57", user_id: null, amount: "250.00", created_at: z("2025-10-16 08:00:00"), paid_at: null },
    { id: "990", application_id: "900", user_id: "2", amount: "1500.00", created_at: z("2025-09-04 10:00:00"), paid_at: null },
  ],
  refunds: [{ id: "1", payment_id: "901", created_at: z("2025-10-20 10:00:00") }, { id: "2", payment_id: "990", created_at: z("2025-09-10 10:00:00") }],
  attempts: [{ exam_id: "1", attempt_no: "1", user_id: "1", started_at: z("2025-10-18 09:00:00") }, { exam_id: "1", attempt_no: "2", user_id: "1", started_at: z("2025-10-18 11:00:00") }, { exam_id: "1", attempt_no: "3", user_id: "2", started_at: z("2025-10-18 09:00:00") }],
  submissions: [{ id: "7001", exam_id: "1", attempt_no: "1", score: "87", SubmittedAt: z("2025-10-18 10:30:00") }, { id: "7002", exam_id: "1", attempt_no: "3", score: "64", SubmittedAt: z("2025-10-18 09:51:00") }],
  reviews: [{ id: "1", submission_id: "7001", created_at: z("2025-10-19 14:00:00") }, { id: "2", submission_id: "7002", created_at: z("2025-10-19 15:00:00") }],
  cohorts: [{ id: "1", name: "Fall", created_at: z("2025-06-01 09:00:00") }, { id: "2", name: "Spring", created_at: z("2024-12-01 09:00:00") }],
  members: [{ cohort_id: "1", user_id: "1", joined_at: z("2025-10-13 06:00:00") }, { cohort_id: "1", user_id: "2", joined_at: z("2025-09-05 06:00:00") }, { cohort_id: "2", user_id: "2", joined_at: z("2025-03-01 06:00:00") }],
  audit: [{ id: "1", user_id: "1", occurred_at: z("2025-10-13 00:00:00") }],
  cards: [{ id: "1", user_id: "1", created_at: z("2025-10-15 09:58:00") }],
  attendance: Array.from({ length: 250 }, (_, i) => 249 - i).map((i) => ({ id: String(i + 1), user_id: "1", checked_in_at: `2025-10-${String(13 + Math.floor(i / 12)).padStart(2, "0")} 08:${String(i % 60).padStart(2, "0")}:00` })),
  Certificates: [{ Id: "1", UserId: "1", IssuedAt: z("2025-10-21 09:00:00"), CreatedOn: z("2025-10-21 08:59:00") }, { Id: "2", UserId: "2", IssuedAt: z("2025-09-03 09:00:00"), CreatedOn: z("2025-09-03 09:00:00") }],
};

const calls: TimelineFetch[] = [];
let hold: { rid: string; reject: (e: DbError) => void } | null = null;
const err = (kind: DbError["kind"], code: string | null = null): DbError => ({ kind, message: kind, code, position: null, detail: null, hint: null });
const fetcher: Fetcher = (f, rid) => {
  calls.push(f);
  assert.ok(f.keys.length >= 1 && f.keys.length <= 500, "keys per statement");
  if (f.table === "cards") return Promise.reject(err("db", "42501"));
  if (f.table === "reviews" && slow) {
    const { promise, reject } = Promise.withResolvers<never>();
    hold = { rid, reject };
    return promise;
  }
  // As the backend reads: the matching set (at most cap + 1 rows), sorted by primary key, after the cursor, one page.
  const t = tb(f.table);
  const cmp = (a: Record<string, string | null>, b: Record<string, string | null>) => {
    for (const c of t.pk) {
      const [x, y] = [a[c] ?? "", b[c] ?? ""];
      const d = /^\d+$/.test(x) && /^\d+$/.test(y) ? +x - +y : x.localeCompare(y);
      if (d) return d;
    }
    return 0;
  };
  const all = (rows[f.table] ?? []).filter((r) => f.keys.some((k) => f.by.every((c, i) => r[c] === k[i])));
  const cap = sortCap[f.table] ?? 10_000;
  const ordered = all.length <= cap;
  const set = (ordered ? all : [...all].reverse().slice(0, cap + 1)).sort(cmp);
  const after = f.after ? Object.fromEntries(t.pk.map((c, i) => [c, f.after![i]])) : null;
  const rest = after ? set.filter((r) => cmp(r, after) > 0) : set;
  const page = rest.slice(0, f.limit);
  const capped = rest.length > f.limit || !ordered;
  return Promise.resolve({ rows: page.map((r) => f.columns.map((c) => r[c] ?? null)), capped, total: ordered ? all.length : null, ordered, next: capped && ordered ? t.pk.map((c) => page[page.length - 1][c]!) : null, ms: 1 });
};
/** Tables whose matching rows are more than the backend sorts. */
const sortCap: Record<string, number> = {};
let slow = false;
const canceller = async (rid: string) => {
  if (hold?.rid === rid) hold.reject(err("cancelled"));
};
const parse = placer("utc", null);

const users = tb("users");
const key = timelineKey("c", "lab", users.id, "1");
ensure(key, "c", "lab", users, "1", ["1"]);
await start(key, db, users, fetcher);
const tl = () => useTimelines.getState().all[key];
const ids = (table: string) => [...tl().nodes.values()].filter((n) => n.table.name === table).map((n) => n.key).sort();
const node = (table: string, k: string) => [...tl().nodes.values()].find((n) => n.table.name === table && n.key === k)!;
const step = (table: string, fk?: string) => tl().steps.find((s) => s.table.name === table && (!fk || s.edge?.fk.name === fk))!;

// What belongs to Ada, and only that: never Charles's application, payment, refund, attempt, or cohort row.
assert.equal(tl().status, "done");
assert.deepEqual(ids("applications"), ["55", "56", "57"]);
assert.deepEqual(ids("payments"), ["901", "902"]);
assert.deepEqual(ids("refunds"), ["1"]);
assert.deepEqual(ids("attempts"), ['["1","1"]', '["1","2"]']);
assert.deepEqual(ids("submissions"), ["7001"], "composite foreign key, second level");
assert.deepEqual(ids("members"), ['["1","1"]']);
assert.deepEqual(ids("cohorts"), ["1"], "the far side of her junction row, not the other cohort");
assert.deepEqual(ids("Certificates"), ["1"], "quoted PascalCase index columns count as indexed");
assert.deepEqual(ids("orgs"), ["1"]);
assert.equal(node("orgs", "1").role, "parent");
// Shared parents are terminal: nothing was read through the organization, the referrer or the cohort.
assert.ok(calls.every((f) => !(f.table === "users" && f.by[0] === "organization_id")), "never the organization's other users");
assert.deepEqual(ids("users"), ["1", "2", "3"]);
assert.equal(node("users", "2").role, "parent", "her referrer, for context");
assert.equal(node("users", "3").role, "related", "a user she referred: shown, not explored");
assert.ok(calls.every((f) => !(f.table !== "users" && f.keys.some((k) => k.includes("2") && f.by.some((c) => c === "user_id")))), "no step starts from another user");
assert.deepEqual(ids("programs"), [], "an application's program is optional context");
assert.equal(step("programs").status, "available");

// One statement per relationship step, never one per record; the record itself is one more.
const read = tl().steps.filter((s) => s.queries > 0);
assert.equal(calls.length, read.reduce((n, s) => n + s.queries, 0));
assert.ok(calls.length <= 20, `${calls.length} statements`);
assert.ok(calls.every((f) => f.columns.length < 20), "only keys, links, times and a little context");

// Reached two ways, recorded once with both paths; the shown path is the shorter one.
const p901 = node("payments", "901");
assert.equal(p901.via.length, 2);
assert.equal(p901.depth, 1);
assert.equal(pathText(pathTo(tl().nodes, node("payments", "902"))), "users.id → applications.user_id → payments.application_id");
assert.equal(pathText(pathTo(tl().nodes, node("submissions", "7001"))), "users.id → attempts.user_id → submissions.(exam_id, attempt_no)");
assert.equal(pathText(pathTo(tl().nodes, node("cohorts", "1"))), "users.id → members.user_id, members.cohort_id → cohorts.id");
assert.equal(pathText(pathTo(tl().nodes, node("users", "2"))), "users.referred_by → users.id");

// Limits, costs and permissions are stated, and make the result partial.
assert.equal(step("attendance").status, "capped");
assert.equal(step("attendance").found, 200);
assert.equal(step("audit").status, "available", "no index on a large table: asked, not read");
assert.match(step("audit").reason!, /No index.*60,000/);
assert.equal(step("cards").status, "denied");
assert.equal(tl().steps.find((s) => s.status === "unavailable")?.reason, "users.region_id references private.regions, which this account cannot see.");
assert.ok(!tl().steps.some((s) => s.edge?.dir === "up" && s.table.name === "applications"), "a parent already on the timeline is not offered again");
assert.ok(!tl().steps.some((s) => s.edge?.dir === "up" && s.table.name === "users" && s.depth > 1), "no step for a link no record has a value for");
assert.equal(step("reviews").status, "available", `three relationships away (default depth ${AUTO_DEPTH})`);
const ev = eventsOf("postgres", tl().nodes.values(), parse);
const report = coverage(tl().steps, false, ev.unplaced.length);
assert.equal(report.state, "partial");
for (const g of ["attendance.user_id: the first 200 of 250 rows by primary key were read", "cards.user_id: this account may not read cards", "audit.user_id: not read (costly without an index)"]) assert.ok(report.gaps.includes(g), g);

// Events: one per stored time, none twice, in order; a birth date is not an event; equal created/updated fold.
assert.equal(new Set(ev.events.map((e) => e.id)).size, ev.events.length);
assert.ok(ev.events.every((e, i) => i === 0 || ev.events[i - 1].ms <= e.ms));
assert.deepEqual(ev.attributes, ["users.birth_date"]);
const a56 = ev.events.filter((e) => e.node.key === "56" && e.node.table.name === "applications");
assert.deepEqual(a56.map((e) => [e.column, e.same]), [["created_at", ["updated_at"]]]);
assert.ok(!ev.events.some((e) => e.node.key === "57" && e.column === "approved_at"), "status approved without a time is no approval event");
assert.equal(ev.events.find((e) => e.column === "last_seen_local")!.form, "local");
assert.equal(ev.events.find((e) => e.column === "SubmittedAt")!.title, "Submission submitted");
assert.equal(ev.events.find((e) => e.column === "IssuedAt")!.title, "Certificate issued");

// The summary says what the rows say.
const said = summarize(node("users", "1"), ev.events.filter((e) => e.node.role !== "parent" && e.node.role !== "linked"), report);
assert.equal(said[0], "This user record was created on October 12, 2025.");
assert.ok(said.some((s) => /^Coverage is partial/.test(s)));
assert.ok(!said.join(" ").includes("approved on"), "no approval claims beyond approved_at");

// Deliberate expansion: reviews of her submission only; more rows; cancellation.
await explore(key, db, fetcher, [step("reviews").id]);
assert.deepEqual(ids("reviews"), ["1"]);
const firstPage = ids("attendance");
assert.deepEqual(firstPage.map(Number).sort((a, b) => a - b), Array.from({ length: 200 }, (_, i) => i + 1), "the first 200 by primary key, whatever the storage order");
const before = calls.length;
await more(key, db, fetcher, step("attendance").id);
const next = calls.slice(before).filter((f) => f.table === "attendance");
assert.deepEqual(next.map((f) => [f.after, f.limit]), [[["200"], 1800]], "continues after the last row read, for the rest of the 2,000");
assert.equal(ids("attendance").length, 250);
assert.ok(firstPage.every((id) => ids("attendance").includes(id)), "nothing read before is replaced");
assert.equal(step("attendance").found, 250);
assert.equal(step("attendance").status, "done");

// Same data, same timeline: two fresh reconstructions give identical events, in identical order.
const evIds = async (k: string) => {
  ensure(k, "c", "lab", users, "1", ["1"]);
  await start(k, db, users, fetcher);
  return eventsOf("postgres", useTimelines.getState().all[k].nodes.values(), parse).events.map((e) => e.id);
};
const runA = await evIds(timelineKey("c", "lab", users.id, "det-a"));
const runB = await evIds(timelineKey("c", "lab", users.id, "det-b"));
assert.ok(runA.length > 200);
assert.deepEqual(runA, runB);

// More rows than the backend sorts: an unordered subset, said so, and "more" starts over without losing anything.
sortCap.attendance = 100;
const keyU = timelineKey("c", "lab", users.id, "unordered");
ensure(keyU, "c", "lab", users, "1", ["1"]);
await start(keyU, db, users, fetcher);
const tu = () => useTimelines.getState().all[keyU];
const att = tu().steps.find((s) => s.table.name === "attendance")!;
assert.deepEqual([att.status, att.ordered, att.restart, att.found], ["capped", false, true, 101]);
assert.ok(coverage(tu().steps, false, 0).gaps.some((g) => /attendance\.user_id: 101 rows read of more than 10,000, in no reliable order/.test(g)));
const seenU = [...tu().nodes.values()].filter((n) => n.table.name === "attendance").map((n) => n.key);
await more(keyU, db, fetcher, att.id);
const afterU = [...tu().nodes.values()].filter((n) => n.table.name === "attendance").map((n) => n.key);
assert.ok(seenU.every((k) => afterU.includes(k)) && new Set(afterU).size === afterU.length);
delete sortCap.attendance;
slow = true;
const key2 = timelineKey("c", "lab", users.id, "1b");
ensure(key2, "c", "lab", users, "1", ["1"]);
const t2 = () => useTimelines.getState().all[key2];
await start(key2, db, users, fetcher);
const rev = t2().steps.find((s) => s.table.name === "reviews")!;
const running = explore(key2, db, fetcher, [rev.id]);
await new Promise((r) => setTimeout(r, 10));
assert.equal(t2().status, "running");
await cancel(key2, canceller);
await running;
assert.equal(t2().status, "cancelled");
assert.equal(rev.status, "cancelled");
assert.equal(coverage(t2().steps, false, 0).state, "partial", "a cancelled timeline is never complete");

// Names.
const m = (c: string) => meaning(c) && [meaning(c)!.category, meaning(c)!.phrase];
assert.deepEqual(m("created_at"), ["created", "record created"]);
assert.deepEqual(m("CreatedOn"), ["created", "record created"]);
assert.deepEqual(m("DateCreated"), ["created", "record created"]);
assert.deepEqual(m("updated_at"), ["modified", "record last modified"]);
assert.deepEqual(m("LastModifiedDate"), ["modified", "record last modified"]);
assert.deepEqual(m("password_changed_at"), ["modified", "password changed (latest)"]);
assert.deepEqual(m("SubmittedAt"), ["submitted", "submitted"]);
assert.deepEqual(m("approved_at"), ["decision", "approved"]);
assert.deepEqual(m("paid_at"), ["payment", "paid"]);
assert.deepEqual(m("checked_in_at"), ["progress", "checked in"]);
assert.deepEqual(m("last_login_at"), ["activity", "last login"]);
assert.deepEqual(m("expires_at"), ["scheduled", "expires"]);
assert.deepEqual(m("deleted_at"), ["removed", "deleted"]);
assert.deepEqual(m("registered_at"), ["created", "registered"]);
assert.deepEqual(m("shipped_on"), ["progress", "shipped"]);
assert.deepEqual(m("tstamp"), ["other", "tstamp"]);
assert.equal(meaning("birth_date"), null);
assert.equal(meaning("DateOfBirth"), null);
assert.deepEqual(["exam_submissions", "Certificates", "attendance", "categories", "statuses", "addresses", "boxes"].map((n) => entityName({ name: n } as Table)), ["exam submission", "certificate", "attendance", "category", "status", "address", "box"]);
assert.ok(isJunction(tb("members")));
assert.ok(!isJunction(tb("payments")));
assert.ok(!isJunction(tb("applications")));

// Time. An instant is exact; a clock reading without a zone, or a date, is a range until the user names its zone.
const H = 3_600_000;
const mac = placer("local", null, "Asia/Riyadh");
const z0 = mac("2025-10-15 10:02:31.482117+00", "zoned")!;
assert.deepEqual([z0.ms, z0.us, z0.exact, z0.day], [Date.UTC(2025, 9, 15, 10, 2, 31, 482), 117, true, "2025-10-15"]);
assert.equal(mac("2025-10-15 22:30:00+00", "zoned")!.day, "2025-10-16", "grouped by its day in the zone times are shown in");
assert.equal(mac("1900-01-01 00:00:00+03:06:52", "zoned")!.ms, Date.UTC(1899, 11, 31, 20, 53, 8), "offsets with seconds");
assert.equal(mac("2025-10-12 09:30:00Z", "zoned")!.ms, Date.UTC(2025, 9, 12, 9, 30));
const l0 = mac("2025-10-13 08:00:00.250", "local")!;
assert.deepEqual([l0.ms, l0.exact, l0.lo, l0.hi, l0.day], [Date.UTC(2025, 9, 13, 8, 0, 0, 250), false, Date.UTC(2025, 9, 13, 8, 0, 0, 250) - 14 * H, Date.UTC(2025, 9, 13, 8, 0, 0, 250) + 12 * H, "2025-10-13"]);
const d0 = mac("2025-10-19", "date")!;
assert.deepEqual([d0.exact, d0.hi - d0.lo, d0.day], [false, 50 * H, "2025-10-19"]);
for (const bad of ["infinity", "-infinity", "0000-00-00 00:00:00", "0000-00-00", "0044-03-15 12:00:00 BC"]) assert.equal(mac(bad, "local"), null, bad);
assert.equal(placer("utc", null)("0099-06-01 00:00:00+00", "zoned")!.ms, new Date("0099-06-01T00:00:00Z").getTime(), "years below 100 stay themselves");
// Named zone: exact, DST-aware, stored value untouched.
const riyadh = placer("local", "Asia/Riyadh", "Asia/Riyadh")("2025-10-13 08:00:00", "local")!;
assert.deepEqual([riyadh.ms, riyadh.exact, riyadh.day], [Date.UTC(2025, 9, 13, 5), true, "2025-10-13"]);
const ny = placer("utc", "America/New_York");
assert.equal(ny("2025-07-01 12:00:00", "local")!.ms, Date.UTC(2025, 6, 1, 16));
assert.equal(ny("2025-12-01 12:00:00", "local")!.ms, Date.UTC(2025, 11, 1, 17));
assert.equal(ny("2025-11-02 01:30:00", "local")!.ms, Date.UTC(2025, 10, 2, 5, 30), "an hour that happens twice: the earlier");
assert.equal(ny("2025-03-09 02:30:00", "local")!.ms, Date.UTC(2025, 2, 9, 7, 30), "an hour that never happens: moved past the gap");
assert.equal(wallToEpoch(Date.UTC(2025, 0, 1), "UTC"), Date.UTC(2025, 0, 1));
const nyDay = ny("2025-10-19", "date")!;
assert.deepEqual([nyDay.lo, nyDay.hi, nyDay.exact], [Date.UTC(2025, 9, 19, 4), Date.UTC(2025, 9, 20, 4), false]);

// Order: an inexact time is marked only where an instant falls inside its range; naming the zone removes the mark.
const one = (t: Table, v: Record<string, string | null>) => ({ id: `${t.id}\u0000${v.id}`, table: t, key: v.id, values: v, depth: 1, role: "owned" as const, via: [] });
const att2 = tb("attendance");
const pay2 = tb("payments");
const mix = [one(pay2, { id: "1", application_id: null, user_id: null, amount: null, created_at: "2025-10-13 06:00:00+00", paid_at: null }), one(att2, { id: "7", user_id: "1", checked_in_at: "2025-10-13 08:00:00" }), one(att2, { id: "8", user_id: "1", checked_in_at: "2025-11-20 08:00:00" })];
const at = (evs: TEvent[], id: string) => evs.find((e) => e.node.key === id)!;
const loose = eventsOf("postgres", mix, placer("utc", null)).events;
assert.deepEqual([at(loose, "7").uncertain, at(loose, "8").uncertain, at(loose, "1").uncertain], [true, false, false]);
const named = eventsOf("postgres", mix, placer("utc", "Asia/Riyadh")).events;
assert.deepEqual([at(named, "7").uncertain, at(named, "7").exact, at(named, "7").raw], [false, true, "2025-10-13 08:00:00"]);
assert.deepEqual(named.map((e) => e.node.key), ["7", "1", "8"], "08:00 in Riyadh is 05:00 UTC, before the 06:00 UTC payment");
assert.deepEqual(loose.map((e) => e.node.key), ["1", "7", "8"], "unspecified: by clock reading, with 7 marked");
const said2 = summarize({ ...one(tb("users"), { id: "1" }), role: "root", depth: 0 }, loose, coverage([], false, 0));
assert.ok(said2.some((x) => x === "attendance.checked_in_at carries no time zone (a date, or a time stored without one), so its order against the other events is not certain."), said2.join(" | "));
assert.ok(said2.some((x) => /on October 13 \(clock time, zone not recorded\)/.test(x)), said2.join(" | "));

// The inspector's Lifecycle: events, not every date-shaped column.
const life = (c: string) => !!lifecycleMeaning(c);
for (const c of ["CreatedAt", "UpdatedAt", "LastLoginAt", "KeycloakSyncAttemptedAt", "MicrosoftGuestAccountInvitationRedeemedAt", "deleted_at", "EmailVerifiedAt", "occurred_at", "PaidOn", "GradedOn", "LockedOutAt", "last_seen_local"]) assert.ok(life(c), c);
for (const c of ["DateOfBirth", "birth_date", "ExpiresAt", "DueDate", "ValidUntil", "StartsOn", "session_date", "HireDate", "ts", "Timestamp", "SeedDate"]) assert.ok(!life(c), c);

// Lifecycle order (one row): instants in true order, a zoneless time placed by its clock reading and marked ≈ only
// where an instant could fall either side; durations only between comparable times.
const lp = placer("local", null, "Asia/Riyadh");
const lo = (xs: [string, string, TEvent["form"]][]) => orderTimes(xs.map(([item, raw, form]) => ({ item, raw, form })), lp);
const pgRow = lo([["Updated", "2026-08-11 06:02:10.5+00", "zoned"], ["Created", "2026-08-09 08:41:44.482117+00", "zoned"], ["Sync", "2026-08-09 11:45:02.250001", "local"], ["Login", "2026-08-12 19:30:00.125+00", "zoned"], ["Far", "2026-09-30 10:00:00", "local"], ["Signed", "2026-08-08", "date"]]);
assert.deepEqual(pgRow.map((x) => x.item), ["Signed", "Created", "Sync", "Updated", "Login", "Far"]);
assert.deepEqual(pgRow.map((x) => x.uncertain), [true, false, true, false, false, false]);
assert.ok(comparableTimes(pgRow[1], pgRow[3]) && !comparableTimes(pgRow[1], pgRow[2]));
assert.ok(!orderKnown(pgRow[1], pgRow[2]) && orderKnown(pgRow[4], pgRow[5]));
assert.equal(pgRow[2].raw, "2026-08-09 11:45:02.250001", "stored text untouched");
// MySQL TIMESTAMPs printed in the session zone compare with each other, never with DATETIME.
const myRow = lo([["Created", "2026-08-09 08:41:44.482117", "zoned"], ["Updated", "2026-08-11 06:02:10.500000", "zoned"], ["Login", "2026-08-12 19:30:00.125", "local"]]);
assert.deepEqual(myRow.map((x) => x.cls), ["server", "server", "local"]);
assert.ok(comparableTimes(myRow[0], myRow[1]) && !comparableTimes(myRow[1], myRow[2]));
assert.deepEqual(myRow.map((x) => x.uncertain), [false, false, false], "no instant to be unsure against, and ranges apart");
// Microseconds order.
assert.deepEqual(lo([["b", "2026-01-01 00:00:00.000002+00", "zoned"], ["a", "2026-01-01 00:00:00.000001+00", "zoned"]]).map((x) => x.item), ["a", "b"]);
// Counts agree with their nouns; a day is written the way the Mac's region writes it.
assert.deepEqual(coverage([{ ...step("applications"), status: "done", dropped: 1 }], false, 0).gaps, ["applications.user_id: 1 source record skipped"]);
assert.deepEqual(coverage([{ ...step("applications"), status: "done", dropped: 3 }], false, 0).gaps, ["applications.user_id: 3 source records skipped"]);
assert.equal(longDay("2025-10-12", true, true), "Sunday, October 12, 2025");
assert.equal(longDay("2025-10-12", false), "October 12");
console.log(`timeline-check: ok (${calls.length} statements)`);
