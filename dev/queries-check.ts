// Checks saved query text (src/data/queries.ts) against a backend that is slow, fails, or cannot be read: earlier
// versions' localStorage entries are carried over once and left in place; saves of one entry never overlap and the last
// change always reaches the disk; a failed save is said and sent again; nothing is saved over entries that could not
// be read.
// Run: bun dev/queries-check.ts
import assert from "node:assert/strict";
import { mock } from "bun:test";

const store = new Map<string, string>();
const listeners: Record<string, (() => void)[]> = {};
Object.assign(globalThis, {
  window: { __TAURI_INTERNALS__: {}, matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener: (t: string, f: () => void) => (listeners[t] ??= []).push(f), removeEventListener() {}, setTimeout, clearTimeout },
  document: { documentElement: { dataset: {}, classList: { add() {}, remove() {} } }, addEventListener() {} },
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  },
});

// The backend: what is on disk per entry, every save in the order it was received, and saves running now per entry.
const disk = new Map<string, string>();
const received: { key: string; saved: string }[] = [];
const running = new Map<string, number>();
let load: () => Promise<unknown> = async () => ({ entries: [...disk].map(([key, saved]) => ({ key, saved: JSON.parse(saved) })), unreadable: [] });
let failNext = 0;
const realCore = await import("@tauri-apps/api/core");
const realEvent = await import("@tauri-apps/api/event");
mock.module("@tauri-apps/api/event", () => ({ ...realEvent, listen: async () => () => {} }));
mock.module("@tauri-apps/api/core", () => ({
  ...realCore,
  invoke: async (cmd: string, a: { key: string; saved: string }) => {
    if (cmd === "queries_load") return load();
    if (cmd !== "queries_save") return null;
    const n = (running.get(a.key) ?? 0) + 1;
    running.set(a.key, n);
    assert.equal(n, 1, `two saves of ${a.key} at once`);
    await new Promise((r) => setTimeout(r, Math.random() * 4));
    running.set(a.key, n - 1);
    if (failNext > 0) {
      failNext--;
      throw { kind: "input", message: "No space left on device (os error 28)" };
    }
    received.push(a);
    disk.set(a.key, a.saved);
  },
}));

// Imported after the globals and mocks above exist: these modules read them as they load.
const { useStore } = await import("../src/store");
const toasts: string[] = [];
useStore.subscribe((s, p) => s.toast !== p.toast && s.toast && toasts.push(s.toast.text));
const q = await import("../src/data/queries");

const saved = (texts: string[]) => ({ tabs: texts.map((text, i) => ({ id: `q${i + 1}`, name: `Query ${i + 1}`, text })), active: "q1", next: texts.length + 1 });
const textOf = (key: string) => (JSON.parse(disk.get(key)!) as { tabs: { text: string }[] }).tabs.map((t) => t.text);
// Until every queued save has reached the backend: no save running and none arriving for 50 ms.
const settle = async () => {
  for (let seen = -1; seen !== received.length || [...running.values()].some((n) => n > 0); ) {
    seen = received.length;
    await new Promise((r) => setTimeout(r, 50));
  }
};

// 1. Launch: the backend's entries, then what earlier versions left in localStorage (one entry each, and the 0.13 blob).
disk.set("c/a", JSON.stringify(saved(["from disk"])));
store.set("loupe.sql.tabs.v2:c/a", JSON.stringify(saved(["older, in localStorage"])));
store.set("loupe.sql.tabs.v2:c/b", JSON.stringify(saved(["only in localStorage", "second page"])));
store.set("loupe.sql.tabs.v1", JSON.stringify({ "c/c": saved(["in the 0.13 blob"]), "c/b": saved(["older blob copy"]) }));
store.set("loupe.sql.tabs.v2:c/bad", "{ half");
// Every page of c/closed was closed after the upgrade: its file holds no pages, and its old localStorage copy stays.
disk.set("c/closed", JSON.stringify({ tabs: [], active: "", next: 1 }));
store.set("loupe.sql.tabs.v2:c/closed", JSON.stringify(saved(["closed after the upgrade"])));
await q.hydrate();
assert.deepEqual(q.memory.get("c/a")?.tabs.map((t) => t.text), ["from disk"], "the file wins over localStorage");
assert.deepEqual(textOf("c/b"), ["only in localStorage", "second page"], "carried over");
assert.deepEqual(textOf("c/c"), ["in the 0.13 blob"], "carried over from the blob");
assert.equal(disk.has("c/bad"), false);
assert.ok(store.has("loupe.sql.tabs.v2:c/b") && store.has("loupe.sql.tabs.v1"), "the localStorage copies stay, for a downgrade");
assert.equal(received.length, 2, "only the entries the disk did not have");
assert.equal(q.memory.has("c/closed"), false, "an entry on disk, even empty, is never replaced by an old localStorage copy");
// A reload right away (pagehide) sends nothing: everything in memory is what is on disk.
for (const f of listeners.pagehide ?? []) f();
await settle();
assert.equal(received.length, 2, "nothing unchanged is sent again");

// 2. Typing: 500 changes to one entry, as fast as they come, while each save takes a few ms. Saves never overlap (the
// backend asserts it), nothing unchanged is sent twice, and the last change is on disk.
received.length = 0;
let text = "";
for (let i = 0; i < 500; i++) {
  text += `select ${i};\n`;
  q.persist("c/a", saved([text]));
  if (i % 7 === 0) q.persist("c/a", saved([text])); // the same state again
  if (i % 50 === 0) await new Promise((r) => setTimeout(r, 1));
}
await settle();
assert.equal(textOf("c/a")[0], text, "the last change reached the disk");
assert.equal(new Set(received.map((r) => r.saved)).size, received.length, "no state was sent twice");

// 3. Several entries at once, interleaved: each ends with its own last change.
const last = new Map<string, string>();
for (let i = 0; i < 300; i++) {
  const key = `c/k${i % 5}`;
  last.set(key, `page ${key} v${i}`);
  q.persist(key, saved([last.get(key)!]));
}
await settle();
for (const [key, t] of last) assert.deepEqual(textOf(key), [t], key);

// 4. A save that fails is said once, and the same text is sent again with the next persist (here: pagehide's).
toasts.length = 0;
failNext = 1;
q.memory.set("c/a", saved(["after the failure"])); // as the page keeps it
q.persist("c/a", q.memory.get("c/a")!);
await settle();
assert.equal(textOf("c/a")[0], text, "not on disk yet");
assert.ok(toasts.some((t) => t.startsWith("Your queries could not be saved (No space left on device (os error 28)).")), toasts.join(" | "));
for (const f of listeners.pagehide ?? []) f();
await settle();
assert.deepEqual(textOf("c/a"), ["after the failure"], "sent again");
assert.ok(toasts.includes("Your queries are saved again."), toasts.join(" | "));

// 5. A launch that cannot read the saved queries saves nothing over them (last: this state stays for the session).
load = async () => {
  throw { kind: "input", message: "Permission denied" };
};
received.length = 0;
toasts.length = 0;
await q.hydrate();
q.persist("c/a", saved(["would replace what could not be read"]));
await settle();
assert.equal(received.length, 0);
assert.ok(toasts.some((t) => t.includes("could not be read") && t.includes("Queries are not saved in this session")), toasts.join(" | "));

console.log("queries-check: ok");
