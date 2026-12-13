// Checks that SQL handed over by coding agents (open_in_loupe, src/sql/handoff.ts) never takes the user away from what
// they are working on: the tab, page and editor in front stay as they are, the script waits (listed for HandoffBar) and
// a toast says so; the same script again is not added twice; only the user's Open makes it a query page.
// Run: bun dev/handoff-check.ts
import assert from "node:assert/strict";
import { mock } from "bun:test";

const store = new Map<string, string>();
Object.assign(globalThis, {
  window: { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout },
  document: { documentElement: { dataset: {}, classList: { add() {}, remove() {} } }, addEventListener() {} },
  localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
});

// The window's side of the request: what Loupe's backend emits, and the answer it gets back.
let emit: (payload: unknown) => void = () => {};
type Reply = { id: string; ok: boolean; value: { page?: string; waiting?: boolean } };
const replies: Reply[] = [];
const realEvent = await import("@tauri-apps/api/event");
const realCore = await import("@tauri-apps/api/core");
mock.module("@tauri-apps/api/event", () => ({
  ...realEvent,
  listen: async (_: string, f: (e: { payload: unknown }) => void) => {
    emit = (payload) => f({ payload });
    return () => {};
  },
}));
mock.module("@tauri-apps/api/core", () => ({ ...realCore, invoke: async (_: string, a: unknown) => void replies.push(a as Reply) }));

// Imported after the globals and mocks above exist: these modules read them as they load.
const { useStore } = await import("../src/store");
const { useLive } = await import("../src/data/live");
const { startHandoffs, openHandoff, useHandoffs } = await import("../src/sql/handoff");

const conn = (id: string, environment: string) => ({ id, name: id.toUpperCase(), engine: "postgres", environment, host: "h", port: 5432, user: "u", database: "app" });
const open = { status: "open", db: "app", session: { database: "app" } };
// Only the fields handoff.ts reads: a whole ConnConfig and SessionState would be noise here.
useLive.setState({ configs: [conn("a", "staging"), conn("b", "production")], sessions: { a: open, b: open } } as never);
// The user works in tab a, on a query page of their own.
useStore.getState().openTab("a");
useStore.getState().openPage({ ws: "sql", db: "app" }, { reuse: false });
const before = () => {
  const s = useStore.getState();
  return { active: s.active, page: s.page, tabs: s.tabs.map((t) => t.id), sqlText: s.sqlText, manager: s.manager };
};
const working = before();
startHandoffs();
await Promise.resolve();

const send = (id: string, connection: string, sql: string) => {
  emit({ id, op: "open", payload: { connection, database: null, sql, title: `fix ${id}`, client: "OMP", expires: Date.now() + 10_000 } });
  return replies.find((r) => r.id === id)!;
};

// Into another tab (Production) and into the very tab in front: nothing in front changes.
const r1 = send("1", "b", "update t set x = 1;");
const r2 = send("2", "a", "select 1;");
assert.deepEqual([r1.ok, r1.value.page, r1.value.waiting, r2.ok, r2.value.page, r2.value.waiting], [true, "new", true, true, "new", true]);
assert.deepEqual(before(), working, "the user's tab, page and editor stay in front");
assert.deepEqual(
  useHandoffs.getState().list.map((h) => [h.conn, h.page, !!h.wanted]),
  [["b", null, false], ["a", null, false]],
  "both wait for the user",
);
assert.match(useStore.getState().toast?.text ?? "", /OMP sent “fix 2” for A\. It waits above the workspace/);

// The same script again: not added twice, still nothing in front changes.
const r3 = send("3", "b", "update t set x = 1;");
assert.deepEqual([r3.value.page, r3.value.waiting], ["existing", true]);
assert.equal(useHandoffs.getState().list.length, 2);
assert.deepEqual(before(), working);

// A connection's tab changes only when the user opens a script: then it becomes a query page there.
// The page opens in a task of its own (never nested in the render of the page before it).
const tick = () => new Promise((r) => setTimeout(r, 0));
const waiting = useHandoffs.getState().list.find((h) => h.conn === "b")!;
openHandoff(waiting);
await tick();
const s = useStore.getState();
assert.equal(s.active, "b", "Open brings the script's tab to the front");
assert.equal(s.sqlText, "update t set x = 1;", "and hands the script to a new query page");
const pageB = useHandoffs.getState().list.find((h) => h.conn === "b")!.page;
assert.notEqual(pageB, null);
assert.equal(useHandoffs.getState().list.find((h) => h.conn === "a")!.page, null, "the other one still waits");

// Opened while the previous script has not been taken by its page yet: it waits for that, then gets a page of its own.
const second = send("4", "b", "delete from t where id = 2;");
assert.equal(second.ok, true);
openHandoff(useHandoffs.getState().list.find((h) => h.sql === "delete from t where id = 2;")!);
await tick();
assert.equal(useStore.getState().sqlText, "update t set x = 1;", "one at a time: the first script is still being handed over");
useStore.getState().set({ sqlText: "", sqlName: "", sqlFrom: null }); // its page took it (SqlView)
await tick();
const h4 = useHandoffs.getState().list.find((h) => h.sql === "delete from t where id = 2;")!;
assert.equal(useStore.getState().sqlText, "delete from t where id = 2;");
assert.ok(h4.page && h4.page !== pageB, "a page of its own");
// Several in the same millisecond stay distinct.
const ats = useHandoffs.getState().list.map((h) => h.at);
assert.equal(new Set(ats).size, ats.length, "every handoff has its own arrival time");

console.log("handoff-check: ok");
// The store's timers would keep the process alive.
process.exit(0);
