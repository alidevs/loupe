// The Activity workspace's reading of snapshots (src/activity/model.ts): durations, counts, statuses, the blocking
// forest and chains, the session list. Run: bun dev/activity-check.ts
import assert from "node:assert/strict";
import type { ActivitySession, ActivitySnapshot, ActivityWait } from "../src/data/api";
import type { Node } from "../src/activity/model";
// model.ts reaches settings.ts through format.ts, which touches window and localStorage on load: stub them first (see profile-check.ts).
Object.assign(globalThis, {
  window: { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {} },
  document: { documentElement: { dataset: {}, classList: { add() {}, remove() {} } } },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
});
const { chainOf, countsOf, fmtDur, forestOf, graphOf, intervalsFor, listOf, statusOf } = await import("../src/activity/model");

// Durations read at a glance, never with more precision than helps.
assert.deepEqual(
  [null, 0, 850, 4260, 9990, 38_400, 185_000, 3_600_000 * 2 + 14 * 60_000, 86_400_000 * 3 + 3_600_000 * 4].map(fmtDur),
  ["–", "0 ms", "850 ms", "4.26 s", "9.99 s", "38 s", "3 min 5 s", "2 h 14 min", "3 d 4 h"],
);

const ses = (id: string, p: Partial<ActivitySession> = {}): ActivitySession => ({ id, db: "app", user: "u", app: "", client: "", state: "idle", kind: "client", hidden: false, queryMs: null, xactMs: null, stateMs: 1000, wait: null, lockWait: false, sql: null, sqlRunning: false, ...p });
const wait = (waiter: string, blocker: string, p: Partial<ActivityWait> = {}): ActivityWait => ({ waiter, blocker, kind: "row", object: "public.t", mode: "ShareLock", waitMs: 5000, ...p });

// 10 is idle in a transaction holding a row; 11 waits for it, 12 waits for 11; 13 waits for both 10 and 14; 14 runs long.
const sessions = [
  ses("10", { state: "idle in transaction", xactMs: 300_000, stateMs: 290_000, sql: "update t set n = 1" }),
  ses("11", { state: "active", queryMs: 40_000, lockWait: true, sqlRunning: true }),
  ses("12", { state: "active", queryMs: 20_000, lockWait: true, sqlRunning: true }),
  ses("13", { state: "active", queryMs: 3_000, lockWait: true, sqlRunning: true }),
  ses("14", { state: "active", queryMs: 95_000, sqlRunning: true, sql: "select pg_sleep(100)" }),
  ses("15", { hidden: true, state: "hidden" }),
  ses("16", { kind: "autovacuum", state: "active", queryMs: 900_000 }),
  ses("17"),
];
const waits = [wait("11", "10"), wait("12", "11"), wait("13", "10"), wait("13", "14", { kind: "table", mode: "AccessExclusiveLock" })];
const snap: ActivitySnapshot = { engine: "postgres", scope: "server", user: "me", notes: [], locks: true, transactions: true, total: 8, sessions, waits, ms: 4 };
const g = graphOf(waits);

assert.deepEqual(sessions.map((s) => statusOf(s, g)), ["blocking", "blocked", "blocked", "blocked", "blocking", "hidden", "active", "idle"]);
// The overview counts client sessions; autovacuum is listed but not counted, nor is its long run "long-running".
assert.deepEqual(countsOf(snap, g), { connections: 7, active: 4, idle: 1, long: 2, blocked: 3, idleTx: 1, longIdleTx: 1, hidden: 1 });

// The forest: roots are blockers that wait for nobody, biggest tree first; 13 shows under both of its blockers.
const f = forestOf(g);
const shape = (n: Node): unknown => [n.id, n.children.map(shape)];
assert.deepEqual(f.map(shape), [["10", [["11", [["12", []]]], ["13", []]]], ["14", [["13", []]]]]);
assert.deepEqual(f.map((n) => n.weight), [3, 1]);
assert.equal(f[0].children[0].wait?.waiter, "11");
// One session waiting for three holders that sit in one tree: one row, under the nearest of them.
const multi = forestOf(graphOf([wait("31", "30"), wait("32", "31"), wait("33", "30"), wait("33", "31"), wait("33", "32")]));
assert.deepEqual(multi.map(shape), [["30", [["31", [["32", []]]], ["33", []]]]]);
assert.deepEqual([multi[0].weight, multi[0].children.find((c) => c.id === "33")?.also], [3, 2]);

// The chain above 12: its blocker 11, then 10 at the root; above 13: both roots at depth 0.
assert.deepEqual(chainOf("12", g).map((c) => [c.wait.blocker, c.depth, c.root]), [["11", 0, false], ["10", 1, true]]);
assert.deepEqual(chainOf("13", g).map((c) => [c.wait.blocker, c.root]), [["10", true], ["14", true]]);
assert.deepEqual(chainOf("17", g), []);

// A deadlock (each waits for the other) still shows, broken at the lowest id, with the cycle marked.
const dl = forestOf(graphOf([wait("21", "20"), wait("20", "21")]));
assert.equal(dl.length, 1);
assert.deepEqual([dl[0].id, dl[0].children[0].id, dl[0].children[0].children[0].cycle], ["20", "21", true]);
assert.deepEqual(chainOf("20", graphOf([wait("21", "20"), wait("20", "21")])).map((c) => c.wait.blocker), ["21"]);

// The list: priority puts the blocked first (longest-running first), then blockers by transaction age, idle last.
const ids = (l: ActivitySession[]) => l.map((s) => s.id);
assert.deepEqual(ids(listOf(sessions, g, "", "all", { key: "priority", dir: 1 })), ["11", "12", "13", "10", "14", "16", "17", "15"]);
assert.deepEqual(ids(listOf(sessions, g, "", "blocked", { key: "priority", dir: 1 })), ["11", "12", "13"]);
assert.deepEqual(ids(listOf(sessions, g, "", "idle-tx", { key: "priority", dir: 1 })), ["10"]);
assert.deepEqual(ids(listOf(sessions, g, "", "long", { key: "priority", dir: 1 })), ["11", "14"]);
assert.deepEqual(ids(listOf(sessions, g, "pg_sleep", "all", { key: "priority", dir: 1 })), ["14"]);
assert.deepEqual(ids(listOf(sessions, g, "", "all", { key: "query", dir: -1 })).slice(0, 3), ["16", "10", "14"]);
assert.deepEqual(ids(listOf(sessions, g, "", "all", { key: "id", dir: -1 })).slice(0, 2), ["17", "16"]);

// Production never polls faster than every 5 seconds, and starts slower.
assert.deepEqual([intervalsFor(true).initial, Math.min(...intervalsFor(true).options), intervalsFor(false).initial], [10_000, 5000, 5000]);

console.log("activity-check: ok");
