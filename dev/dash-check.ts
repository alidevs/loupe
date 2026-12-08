// Checks Dashboards' client logic (src/dash/): exact numbers, variable references and binding, dropdown cycles,
// column detection, recommendations and mappings that follow a changing result, the chart shaping (duplicates, NULLs,
// top-N, Other, bins, boxes, calendar days, treemap tiles), misfits, saved-widget compatibility, and the runner's
// dedupe, concurrency limit and cancellation against a fake backend.
// Run: bun dev/dash-check.ts
import assert from "node:assert/strict";
import type { DashRequest, DashResult, ResultColumn } from "../src/data/api";
import type { DashVar, Widget } from "../src/dash/model";

// format.ts reads the time-zone setting, whose module applies the theme to the page on load: just enough page for that.
// The modules are imported after it, dynamically: static imports would evaluate before these globals exist.
const store = new Map<string, string>();
Object.assign(globalThis, {
  window: { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {} },
  document: { documentElement: { dataset: {}, classList: { add() {}, remove() {} } } },
  localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
});
const { api } = await import("../src/data/api");
const { approx, dec, decAdd, fmtNum, timeVal } = await import("../src/dash/format");
const { aggWord, fit, minSize, newVar, newWidget, normalize, overlap, place } = await import("../src/dash/model");
const { CANCELLED, Runner } = await import("../src/dash/run");
const { bins, boxes, days, kpiChange, misfit, shape, tiles } = await import("../src/dash/shape");
const { detect, follow, mapFor, recommend } = await import("../src/dash/detect");
const suggest = (r: DashResult) => {
  const f = detect(r);
  const viz = recommend(r, f)[0].viz;
  return { viz, ...mapFor(viz, f, r) };
};
const { andList, bind, columnRefs, comparisonUnset, cycle, idleText, rangeDays, refs, usedVars } = await import("../src/dash/vars");

const col = (name: string, category: string, type = category): ResultColumn => ({ name, category, type }) as unknown as ResultColumn;
const result = (columns: ResultColumn[], rows: unknown[][]): DashResult => ({ columns, rows, ms: 1, truncated: false, cap: 10_000 }) as DashResult;
const W = (p: Partial<Widget>): Widget => ({ ...newWidget("bar", { x: 0, y: 0, w: 6, h: 8 }), ...p });
const V = (p: Partial<DashVar>): DashVar => ({ ...newVar([]), ...p });

/* Numbers: exact, never through a double ------------------------------------------------------------------------ */
{
  const big = "12345678901234567890.123456789";
  assert.equal(fmtNum(big, { format: "auto", decimals: null, currency: "USD" }), "12,345,678,901,234,567,890.123456789", "every digit the server returned");
  assert.equal(fmtNum(big, { format: "number", decimals: 2, currency: "USD" }), "12,345,678,901,234,567,890.12");
  const s = decAdd(dec("0.1")!, dec("0.2")!);
  assert.deepEqual([s.int, s.scale], [3n, 1], "0.1 + 0.2 is exactly 0.3");
  assert.equal(approx("0.1")!.lossy, false);
  assert.equal(approx("9007199254740993")!.lossy, true, "past 2^53 a double cannot hold it");
  assert.equal(dec("abc"), null);
  assert.equal(dec(true), null);
  assert.equal(timeVal("2026-03-01 10:00:00")!.zoned, false);
  assert.equal(timeVal("2026-03-01T10:00:00Z")!.zoned, true);
}

/* Variables -------------------------------------------------------------------------------------------------------- */
{
  const sql = `select :a, ':b', "c:d", x::int, :e -- :f\n /* :g */ from t where y = :a and arr[1:2] is not null`;
  assert.deepEqual(refs(sql, "postgres"), ["a", "e", "a"], "strings, quoted names, comments, casts and slices are not variables");
  assert.deepEqual(refs("select @x := 1, :y", "mysql"), ["y"]);

  const period = V({ name: "period", type: "daterange", required: true });
  const status = V({ name: "status", type: "select", options: [{ value: "1", label: "Open" }], valueKind: "number" });
  const q = "select * from t where at >= :period_start and at < :period_end and (:status is null or s = :status)";
  const missing = bind([period, status], {}, q, "postgres");
  assert.deepEqual(missing.missing.map((v) => v.name), ["period"], "a required variable without a value holds the query back");
  const ok = bind([period, status], { period: "2026-01-01..2026-01-31", status: null }, q, "postgres");
  assert.deepEqual(ok.missing, []);
  assert.deepEqual(
    ok.params,
    [
      { name: "period_start", kind: "date", value: "2026-01-01" },
      { name: "period_end", kind: "date", value: "2026-02-01" },
      { name: "status", kind: "number", value: null },
    ],
    "the end is exclusive; an optional variable binds NULL with its type",
  );
  assert.deepEqual(bind([], {}, "select :nope", "postgres").unknown, ["nope"]);
  assert.deepEqual(bind([], {}, "select :search", "postgres", [{ name: "search", kind: "text", value: "x" }]).unknown, [], "search comes from the dropdown");
  assert.deepEqual(rangeDays("last7", new Date(2026, 0, 10)), ["2026-01-04", "2026-01-10"]);
  assert.equal(usedVars([period, status], q, "postgres").length, 2);

  // Dropdowns that wait on each other.
  const a = V({ name: "a", type: "query", sql: "select id from x where p = :b" });
  const b = V({ name: "b", type: "query", sql: "select id from y where q = :c" });
  const c = V({ name: "c", type: "query", sql: "select id from z where r = :a" });
  assert.deepEqual(cycle([a, b, c], "postgres"), ["a", "b", "c", "a"]);
  assert.equal(cycle([a, b, V({ name: "c", type: "text" })], "postgres"), null, "a chain is fine");
}

/* What a person is told: why nothing runs, how names are listed, how a combine is named ------------------------------ */
{
  assert.equal(andList(["A"]), "A");
  assert.equal(andList(["A", "B"]), "A and B");
  assert.equal(andList(["A", "B", "C"]), "A, B and C");
  assert.equal(idleText({ why: "connect" }, "run the query"), "Connect to run the query.");
  assert.equal(idleText({ why: "arm" }, "run the query"), "Nothing runs on Production until you choose Run queries.", "the Production gate is not a connection fault");
  assert.equal(idleText({ why: "database", reads: "app", on: "other" }, "load the choices"), "This dashboard reads app; the connection is on other.");
  assert.equal(aggWord("avg"), "average", "a note says what the setting says");
}

/* Shaping ---------------------------------------------------------------------------------------------------------- */
{
  const r = result(
    [col("team", "text"), col("n", "num", "numeric")],
    [["a", "0.1"], ["a", "0.2"], [null, "5"], ["b", "1"], ["c", "3"], ["d", "2"]],
  );
  const s = shape(W({ viz: "bar", x: "team", y: ["n"], agg: "sum" }), r);
  assert.deepEqual(s.xs, ["a", "NULL", "b", "c", "d"], "NULL is its own category, in order of appearance");
  assert.equal(s.series[0].points[0].exact, "0.3", "duplicates are summed exactly, not as 0.30000000000000004");
  assert.ok(s.notes.some((n) => n.includes("combined")), "combining duplicates is said out loud");

  const top = shape(W({ viz: "donut", x: "team", y: ["n"], sort: "value-desc", top: 2 }), r);
  assert.deepEqual(top.xs, ["NULL", "c", "Other"]);
  assert.equal(top.series[0].points[2].exact, "3.3", "Other is the exact sum of the rest");

  const t = result([col("day", "date", "date"), col("v", "int", "integer")], [["2026-01-03", 3], ["2026-01-01", 1], ["nope", 9]]);
  const ts = shape(W({ viz: "line", x: "day", y: ["v"] }), t);
  assert.equal(ts.axis, "time");
  assert.deepEqual(ts.series[0].points.map((p) => p.n), [1, 3], "time sorts; an unreadable time is left out");
  assert.ok(ts.notes.some((n) => n.includes("not drawn")));

  const sc = shape(W({ viz: "scatter", x: "a", y: ["b"] }), result([col("a", "int"), col("b", "num")], [[1, "2.5"], [1, "3"], [null, "4"]]));
  assert.deepEqual(sc.xs, [1, 1], "a scatter keeps every row, even two with the same x");
  assert.deepEqual(sc.series[0].points.map((p) => p.exact), ["2.5", "3"]);
  assert.ok(sc.notes.some((n) => n.includes("not drawn")) && !sc.notes.some((n) => n.includes("combined")));

  assert.equal(suggest(t).viz, "line");
  assert.equal(suggest(result([col("n", "int")], [[1]])).viz, "kpi");
  const cats = (n: number) => result([col("k", "text"), col("n", "int")], Array.from({ length: n }, (_, i) => [`k${i}`, i]));
  assert.equal(suggest(cats(1)).viz, "kpi", "one row is a number, whatever labels it");
  assert.equal(suggest(cats(5)).viz, "donut");
  assert.equal(suggest(cats(20)).viz, "bar");
  assert.equal(suggest(cats(20)).horizontal, true, "many categories read better as rows");
  assert.equal(suggest(result([col("a", "text"), col("b", "text")], [["a", "b"]])).viz, "table");
  assert.ok(misfit(W({ viz: "line", x: "missing", y: ["v"] }), t), "a column the result lacks is explained");
  assert.equal(misfit(W({ viz: "line", x: "day", y: ["v"] }), t), null);
}

/* Detection: types from the server first, values second, names never alone ------------------------------------------- */
{
  const r = result(
    [col("id", "int", "int8"), col("created_at", "text"), col("day", "text"), col("at", "time", "timestamp with time zone"), col("total", "num", "numeric(12,2)"), col("ok", "bool"), col("meta", "json"), col("flag", "int", "TINYINT")],
    [
      [1, "yesterday", "2026-01-01", "2026-01-01 10:00:00+03", "1.50", true, { a: 1 }, 0],
      [2, "today", "2026-01-02", "2026-01-02 10:00:00+03", null, false, null, 1],
      [3, "now", "2026-01-03", "2026-01-03 10:00:00+03", "2.25", true, null, 1],
    ],
  );
  const f = Object.fromEntries(detect(r).map((x) => [x.name, x]));
  assert.equal(f.id.role, "id", "a unique integer named id labels rows; it is not a measure");
  assert.equal(f.created_at.role, "cat", "a name ending in _at is not a time unless the values are");
  assert.equal(f.day.role, "cat", "ISO text stays text…");
  assert.ok(f.day.alternatives.includes("time") && f.day.doubt, "…but is offered as time");
  assert.equal(f.at.role, "time");
  assert.equal(f.at.zoned, true);
  assert.equal(f.at.kind, "Timestamp (zoned)");
  assert.equal(f.total.role, "num");
  assert.equal(f.total.nulls, 1, "NULLs are counted");
  assert.equal(f.ok.role, "bool");
  assert.equal(f.meta.role, "json");
  assert.ok(f.flag.doubt && f.flag.alternatives[0] === "bool", "0/1 integers are offered as yes/no");
  assert.equal(detect(r, { day: "time" }).find((x) => x.name === "day")!.role, "time", "an override wins");

  const series = result([col("day", "date", "date"), col("n", "int", "int8")], Array.from({ length: 40 }, (_, i) => [`2026-01-${String((i % 28) + 1).padStart(2, "0")}`, i]));
  assert.equal(recommend(series, detect(series))[0].viz, "line", "a time column and a number: a trend");
  const one = result([col("n", "num", "numeric")], Array.from({ length: 50 }, (_, i) => [String(i * 1.5)]));
  assert.equal(recommend(one, detect(one))[0].viz, "histogram", "one number over many rows: its distribution");
  const two = result([col("a", "num"), col("b", "num")], Array.from({ length: 50 }, (_, i) => [String(i), String(i * 2)]));
  assert.equal(recommend(two, detect(two))[0].viz, "scatter");
  const stages = result([col("stage", "text"), col("n", "int")], [["Visited", 1000], ["Signed up", 400], ["Paid", 90], ["Renewed", 40]]);
  assert.ok(recommend(stages, detect(stages)).slice(0, 3).some((x) => x.viz === "funnel"), "falling values offer a funnel");
  const changes = result([col("month", "text"), col("delta", "num")], [["Jan", "10"], ["Feb", "-4"], ["Mar", "6"]]);
  assert.ok(recommend(changes, detect(changes)).some((x) => x.viz === "waterfall" && x.score >= 80), "signed changes offer a waterfall");
  const target = result([col("done", "int"), col("goal", "int")], [[70, 100]]);
  assert.equal(recommend(target, detect(target))[0].viz, "kpi");
  assert.ok(recommend(target, detect(target)).some((x) => x.viz === "gauge"));
  assert.ok(!recommend(target, detect(target)).some((x) => x.viz === "histogram"), "nothing that cannot draw one row");

  // A result whose schema changes: auto mappings follow it; manual ones keep what still exists and say what moved.
  const before = result([col("day", "date", "date"), col("orders", "int")], [["2026-01-01", 1], ["2026-01-02", 2]]);
  const after = result([col("day", "date", "date"), col("revenue", "num"), col("region", "text"), col("order_no", "text")], ["01", "02", "03"].flatMap((d, i) => ["N", "S"].map((g, j) => [`2026-01-${d}`, `${i + j}.5`, g, `A-${i}${j}`])));
  const auto = follow({ ...W({}), mapping: "auto" }, before).w;
  assert.deepEqual([auto.viz, auto.x, auto.y], ["line", "day", ["orders"]]);
  const followed = follow(auto, after).w;
  assert.deepEqual([followed.x, followed.y, followed.group], ["day", ["revenue"], "region"]);
  const unique = result([col("day", "date", "date"), col("total", "num"), col("order_no", "text")], ["01", "02", "03", "04"].map((d) => [`2026-01-${d}`, "1", `A-${d}`]));
  assert.equal(mapFor("line", detect(unique), unique).group, null, "never one series per order number");
  const manual = { ...auto, mapping: "manual" as const, viz: "bar" as const, title: "Mine", stacked: true };
  const kept = follow(manual, after);
  assert.equal(kept.w.x, "day", "a choice that still exists is kept");
  assert.equal(kept.w.viz, "bar");
  assert.ok(kept.w.stacked);
  assert.deepEqual(kept.w.y, ["revenue"], "a column that left is replaced…");
  assert.match(kept.changed!, /orders/, "…and the change is said");
  assert.equal(follow(manual, before).changed, null, "nothing to say when nothing left");
}

/* New visualizations: their data ----------------------------------------------------------------------------------- */
{
  const ints = result([col("score", "int")], [[1], [2], [2], [3], [null], [3], [3]]);
  const b = bins(W({ viz: "histogram", y: ["score"] }), ints);
  assert.ok(b.unit, "a few integers: one bin each");
  assert.deepEqual(b.counts, [1, 2, 3]);
  assert.ok(b.notes.some((n) => n.includes("no number")), "NULL rows are counted out loud");
  const wide = result([col("ms", "num")], Array.from({ length: 1000 }, (_, i) => [String((i * 7.3) % 997)]));
  const wb = bins(W({ viz: "histogram", y: ["ms"] }), wide);
  assert.equal(wb.counts.reduce((s, n) => s + n, 0), 1000, "every value lands in a bin");
  assert.ok(wb.counts.length >= 5 && wb.counts.length <= 60);
  assert.ok(wb.edges.every((e) => Number.isFinite(e)));
  assert.equal(bins(W({ viz: "histogram", y: ["ms"], bins: 10 }), wide).counts.length <= 12, true, "a chosen bin count is honoured, on round edges");

  const box = boxes(W({ viz: "boxplot", y: ["v"], x: "g" }), result([col("g", "text"), col("v", "int")], [...[1, 2, 3, 4, 5, 6, 7, 8, 9, 20, 100].map((v) => ["a", v]), ["b", 5]]));
  const a = box.boxes.find((x) => x.name === "a")!;
  assert.deepEqual([a.q1, a.med, a.q3], [3.5, 6, 8.5], "quartiles interpolate between ranked values");
  assert.deepEqual(a.outliers, [20], "beyond 1.5 × IQR is an outlier; far beyond the whiskers is off the scale…");
  assert.ok(box.notes.some((n) => n.includes("left off the scale")), "…and counted");
  assert.equal(a.hi, 9, "the whisker stops at the last value inside");

  const cal = days(W({ viz: "calendar", x: "t", y: ["n"] }), result([col("t", "time", "timestamp"), col("n", "int")], [["2026-03-01 23:30:00", 1], ["2026-03-01 00:10:00", 2], ["2026-03-02 00:00:00", 5], ["bad", 9]]));
  assert.deepEqual(cal.days.map((d) => [d.day, d.p.exact]), [["2026-03-01", "3"], ["2026-03-02", "5"]], "a time without a zone is dated as stored, never shifted");
  assert.ok(cal.notes.some((n) => n.includes("no readable date")));

  const tr = tiles(W({ viz: "treemap", x: "city", group: "region", y: ["n"] }), result([col("region", "text"), col("city", "text"), col("n", "int")], [["N", "A", 3], ["N", "B", 2], ["S", "C", 7], ["S", "D", 0]]));
  assert.deepEqual(tr.tiles.map((t) => [t.name, t.value, t.children!.length]), [["S", 7, 1], ["N", 5, 2]], "parents sum their tiles, largest first");
  assert.ok(tr.notes.some((n) => n.includes("cannot be a tile")), "a zero is left out, and said");

  const one = result([col("v", "int"), col("goal", "int")], [[70, 100]]);
  assert.match(misfit(W({ viz: "gauge", y: ["v"], compare: null, goal: null }), one)!, /target/);
  assert.equal(misfit(W({ viz: "gauge", y: ["v"], compare: "goal" }), one), null);
  assert.match(misfit(W({ viz: "calendar", x: "v", y: ["v"] }), one)!, /date/);
  assert.equal(misfit(W({ viz: "combo", x: "v", y: ["v"], y2: ["goal"] }), one), null);

  // A 0.3.0 widget (none of the new options) loads with every default, and its mapping is treated as the user's.
  const old = { id: "w1", viz: "bar", at: { x: 0, y: 0, w: 6, h: 8 }, title: "Old", x: "k", y: ["n"] } as unknown as Widget;
  const n = normalize(old);
  assert.deepEqual([n.title, n.x, n.mapping, n.y2, n.step, n.roles], ["Old", "k", "manual", [], false, {}]);
}

/* Layout ----------------------------------------------------------------------------------------------------------- */
{
  const a = W({ at: { x: 0, y: 0, w: 6, h: 4 } });
  assert.deepEqual(place([a], 6, 4), { x: 6, y: 0, w: 6, h: 4 }, "a new widget fills the gap in the row");
  assert.deepEqual(place([a, W({ at: { x: 6, y: 0, w: 6, h: 4 } })], 12, 3), { x: 0, y: 4, w: 12, h: 3 });

  // fit: the layout the grid draws. A valid layout comes back as it is (the same array: nothing to save).
  const ok = [W({ at: { x: 0, y: 0, w: 6, h: 8 } }), W({ at: { x: 6, y: 0, w: 6, h: 8 } }), W({ viz: "kpi", at: { x: 0, y: 8, w: 2, h: 3 } })];
  assert.equal(fit(ok), ok);
  // Saved layouts that would overlap on screen: zero-wide cells (an agent layout bug of 0.7), cells past the edge or
  // under their minimum, two widgets on one spot, garbage numbers.
  const bad = [
    W({ id: "a", at: { x: 0, y: 0, w: 12, h: 8 } }),
    W({ id: "b", viz: "area", at: { x: 12, y: 0, w: 0, h: 8 } }),
    W({ id: "c", at: { x: 0, y: 8, w: 6, h: 8 } }),
    W({ id: "d", at: { x: 0, y: 8, w: 6, h: 8 } }),
    W({ id: "e", viz: "kpi", at: { x: 10, y: 2, w: 1, h: 1 } }),
    W({ id: "f", viz: "text", at: { x: -3, y: -2, w: 40, h: 0 } }),
    W({ id: "g", at: { x: Number.NaN, y: 2.6, w: 4.4, h: 8 } }),
  ];
  const out = fit(bad);
  assert.deepEqual(out.map((w) => w.id), bad.map((w) => w.id), "order kept");
  for (const [i, w] of out.entries()) {
    const m = minSize(w.viz);
    assert.ok(Number.isInteger(w.at.x) && Number.isInteger(w.at.y) && Number.isInteger(w.at.w) && Number.isInteger(w.at.h), `${w.id}: whole cells`);
    assert.ok(w.at.x >= 0 && w.at.y >= 0 && w.at.x + w.at.w <= 12 && w.at.w >= m.w && w.at.h >= m.h, `${w.id}: inside the grid, at least its minimum`);
    for (const v of out.slice(i + 1)) assert.ok(!overlap(w.at, v.at), `${w.id} and ${v.id} overlap`);
  }
  assert.deepEqual(out.find((w) => w.id === "a")!.at, bad[0].at, "a widget in a valid spot stays there");
  assert.deepEqual([out[2].at, out[3].at].map((a) => [a.w, a.h]), [[6, 8], [6, 8]], "sizes kept when moving apart");
  assert.equal(fit(out), out, "fitting twice changes nothing");
  // The one just resized keeps its cell; the ones it now covers move down.
  const grown = [W({ id: "x", at: { x: 0, y: 0, w: 6, h: 4 } }), W({ id: "y", at: { x: 6, y: 0, w: 6, h: 4 } })];
  grown[0] = { ...grown[0], at: { x: 0, y: 0, w: 12, h: 4 } };
  assert.deepEqual(fit(grown, "x").map((w) => w.at), [{ x: 0, y: 0, w: 12, h: 4 }, { x: 6, y: 4, w: 6, h: 4 }]);
  // Randomized: whatever was saved, the result never overlaps and is stable.
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n) - 2;
  for (let t = 0; t < 300; t++) {
    const ws = Array.from({ length: 1 + (t % 20) }, (_, k) => W({ id: `r${k}`, viz: (["kpi", "bar", "text", "table"] as const)[k % 4], at: { x: rnd(16), y: rnd(20), w: rnd(16), h: rnd(12) } }));
    const f = fit(ws);
    for (const [i, w] of f.entries()) for (const v of f.slice(i + 1)) assert.ok(!overlap(w.at, v.at), `random ${t}: ${w.id} x ${v.id}`);
    assert.equal(fit(f), f);
  }
}

/* KPI comparison: no comparison, unavailable, zero baseline, exact differences, tone by meaning --------------------- */
{
  const c = (a: unknown, b: unknown, lower = false) => kpiChange(a, b, true, lower);
  assert.deepEqual(kpiChange(10, 0, false, false), { kind: "none" }, "no comparison chosen: the number alone");
  assert.deepEqual(c(null, 5), { kind: "none" }, "no value: nothing to compare");
  assert.deepEqual(c(10, null), { kind: "unavailable" });
  assert.deepEqual(c("12", "abc"), { kind: "unavailable" });
  assert.deepEqual(c(12, 0), { kind: "change", delta: "12", sign: 1, pct: null, tone: "good" }, "a zero baseline has no percentage");
  assert.deepEqual(c(0, 0), { kind: "change", delta: "0", sign: 0, pct: null, tone: "flat" });
  assert.deepEqual(c("280", "280"), { kind: "change", delta: "0", sign: 0, pct: 0, tone: "flat" });
  assert.deepEqual(c(110, 100), { kind: "change", delta: "10", sign: 1, pct: 10, tone: "good" });
  assert.deepEqual(c(90, 100), { kind: "change", delta: "-10", sign: -1, pct: -10, tone: "bad" });
  assert.equal(c(90, 100, true).kind === "change" && c(90, 100, true).tone, "good", "lower is better: a drop is good");
  assert.equal(c(110, 100, true).kind === "change" && c(110, 100, true).tone, "bad");
  assert.equal(c("0.3", "0.1").kind === "change" && (c("0.3", "0.1") as { delta: string }).delta, "0.2", "exact decimals, not 0.19999…");
  assert.equal((c(-5, -10) as { pct: number }).pct, 50, "a negative baseline: the change in percent of its size");
  assert.equal((c(100.001, 100) as { tone: string }).tone, "flat", "too small to show as a percentage");

  // Which variables each output column uses, and whether the comparison column's own variable is unset.
  const sql = "select (select count(*) from invitations where EventId=:event) as value, (select count(*) from invitations where EventId=:compare_event) as `compared` from dual";
  assert.deepEqual(Object.fromEntries(columnRefs(sql, "mysql")), { value: ["event"], compared: ["compare_event"] });
  const p = (e: string | null, ce: string | null) => [{ name: "event", kind: "text" as const, value: e }, { name: "compare_event", kind: "text" as const, value: ce }];
  assert.equal(comparisonUnset(sql, "mysql", "value", "compared", p("a", null)), true, "Compare with: Any");
  assert.equal(comparisonUnset(sql, "mysql", "value", "compared", p("a", "b")), false);
  const shared = "with t as (select 1) select sum(n) filter (where :status is null or s = :status) as value, sum(m) as prev from t where k = :status";
  assert.equal(comparisonUnset(shared, "postgres", "value", "prev", [{ name: "status", kind: "text", value: null }]), false, "an optional filter the value uses too");
  assert.equal(comparisonUnset("select * from kpis where e = :compare_event", "postgres", "value", "compared", p("a", null)), false, "a column behind * cannot be read: shown as before");
}

/* Runner: one flight per identical request, at most `max` at once, cancelled when nobody waits ---------------------- */
{
  let running = 0;
  let peak = 0;
  let calls = 0;
  const cancelled: string[] = [];
  const pending = new Map<string, () => void>();
  // A fake backend: each query waits until the check releases it; a cancel releases it at once.
  Object.assign(api, {
    dashQuery: (_id: string, req: DashRequest, rid: string) => {
      calls++;
      running++;
      peak = Math.max(peak, running);
      return new Promise<DashResult>((ok) =>
        pending.set(rid, () => {
          running--;
          ok(result([col("sql", "text")], [[req.sql]]));
        }),
      );
    },
    cancel: async (rid: string) => {
      cancelled.push(rid);
      pending.get(rid)?.();
      pending.delete(rid);
      return true;
    },
  });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const req = (sql: string): DashRequest => ({ sql, params: [], purpose: "widget", limit: null });
  const r = new Runner("c", "db", 2, 1000);

  const one = r.run("w1", req("select 1"));
  const same = r.run("w2", req("select 1"));
  r.run("w3", req("select 2")).catch(() => undefined);
  r.run("w4", req("select 3")).catch(() => undefined);
  await tick();
  assert.equal(calls, 2, "two widgets asking the same thing share one query; the third waits for a slot");
  assert.equal(peak, 2);

  // w3 now wants something else: its running query is cancelled on the server, and the queued one gets its slot.
  const replaced = r.run("w3", req("select 22"));
  await tick();
  assert.equal(cancelled.length, 1);
  for (const f of [...pending.values()]) f();
  await tick();
  const [a, b] = await Promise.all([one, same]);
  assert.equal(a, b, "both owners receive the one result");
  for (const f of [...pending.values()]) f();
  await tick();
  for (const f of [...pending.values()]) f();
  assert.equal((await replaced).result.rows[0][0], "select 22");
  assert.ok(peak <= 2, "never more than the limit at once");

  const late = r.run("w9", req("select 9"));
  r.dispose();
  await assert.rejects(late, (e) => e === CANCELLED, "closing the dashboard cancels what is still running");
  await assert.rejects(r.run("w10", req("select 10")), (e) => e === CANCELLED);
}

console.log("dash-check: ok");
