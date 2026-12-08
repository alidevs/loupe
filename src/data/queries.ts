// Saved queries: each connection/database's query pages (text, name, target database), kept by the backend in Loupe's
// data folder (src-tauri/src/queries.rs), one atomic file per connection/database. Read once at launch (hydrate), then
// served from memory. A change is saved to disk, one save per entry at a time; a save that fails is said, never dropped,
// and the next change tries again.
//
// Earlier versions kept them in localStorage, which is capped for all of Loupe and failed silently once full. Those
// entries are carried over at the first launch that finds them, and the localStorage copies are left as they were.
import { api, isDbError, type QueriesLoaded } from "./api";
import { txKey } from "../sql/tx";
import { useStore } from "../store";

export interface Tab {
  id: string;
  name: string;
  text: string;
  /** The database this query runs in, when it is not the connection tab's own. */
  db?: string;
  /** The text it started with: closing its page asks only when the text now differs from it and is not empty. */
  base?: string;
  /** Where its caret and scroll were last (saved with it, so they come back after a restart). */
  anchor?: number;
  head?: number;
  top?: number;
  /** Handed over by a coding agent (open_in_loupe): the page says so. */
  agent?: { client: string; at: number };
}

export interface Saved {
  tabs: Tab[];
  active: string;
  next: number; // number for the next "Query n"
}

/** Every connection/database's queries, as the pages hold them now. */
export const memory = new Map<string, Saved>();
/** Where each query's caret and scroll were last (key: txKey). Saved apart from the text: the caret moves all the time. */
export const views = new Map<string, { anchor: number; head: number; top: number }>();

const TABS = "loupe.sql.tabs.v2:";
const LEGACY = "loupe.sql.tabs.v1";
const VIEWS = "loupe.sql.views.v1:";

let tabSeq = 0;
export const tabId = () => `q${++tabSeq}`;

const valid = (s: unknown): s is Saved =>
  !!s && typeof s === "object" && Array.isArray((s as Saved).tabs) && (s as Saved).tabs.length > 0 && (s as Saved).tabs.every((t) => typeof t?.id === "string" && typeof t.text === "string" && typeof t.name === "string");

function adopt(key: string, s: Saved) {
  for (const t of s.tabs) {
    tabSeq = Math.max(tabSeq, Number(t.id.slice(1)) || 0);
    if (typeof t.anchor === "number" && typeof t.head === "number") views.set(txKey(key, t.id), { anchor: t.anchor, head: t.head, top: t.top ?? 0 });
  }
  memory.set(key, s);
}

/** Set when the saved queries could not be read at launch: saving then would replace them with the empty ones shown. */
let unreadable = false;
const say = (text: string) => useStore.getState().notify(text);

/** Reads every saved query before the first render, and carries over what earlier versions kept in localStorage. */
export async function hydrate() {
  let loaded: QueriesLoaded;
  try {
    loaded = await api.queriesLoad();
  } catch (e) {
    unreadable = true;
    say(`Your saved queries could not be read (${isDbError(e) ? e.message : String(e)}). Queries are not saved in this session, so what is on disk stays as it is.`);
    return;
  }
  for (const e of loaded.entries) if (valid(e.saved)) adopt(e.key, e.saved);
  // An entry on disk is the only one of its key from now on, even emptied (all its pages closed): the localStorage copy
  // an earlier version left is never read again.
  const onDisk = new Set(loaded.entries.map((e) => e.key));
  if (loaded.unreadable.length) say(`A saved queries file could not be read, so its queries are missing. Loupe kept it aside: ${loaded.unreadable.join(", ")}`);

  const local = (k: string) => {
    try {
      return JSON.parse(localStorage.getItem(k) ?? "null") as unknown;
    } catch {
      return null;
    }
  };
  const legacy = (local(LEGACY) ?? {}) as Record<string, unknown>;
  const keys = new Set(Object.keys(legacy));
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k?.startsWith(TABS)) keys.add(k.slice(TABS.length));
  }
  const carried: Promise<void>[] = [];
  for (const key of keys) {
    if (memory.has(key) || onDisk.has(key)) continue;
    const s = local(TABS + key) ?? legacy[key];
    if (!valid(s)) continue;
    adopt(key, s);
    carried.push(write(key, s));
  }
  await Promise.all(carried);

  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k?.startsWith(VIEWS)) continue;
    const key = k.slice(VIEWS.length);
    for (const [id, v] of Object.entries((local(k) ?? {}) as Record<string, { anchor: number; head: number; top: number }>)) views.set(txKey(key, id), v);
  }
  // What is on disk now: a later save of the same state (a reload's pagehide) is not sent again.
  for (const e of loaded.entries) if (memory.has(e.key)) sent.set(e.key, saving(e.key, memory.get(e.key)!));
}

/** The text last handed to the backend per entry (what is on disk once its save resolves), and each entry's saves in order. */
const sent = new Map<string, string>();
const chains = new Map<string, Promise<void>>();
let failing = false;

/** An entry as it is saved: its pages with where their carets were. */
const saving = (key: string, s: Saved) => JSON.stringify({ ...s, tabs: s.tabs.map((t) => ({ ...t, ...views.get(txKey(key, t.id)) })) });

function write(key: string, s: Saved): Promise<void> {
  const json = saving(key, s);
  if (sent.get(key) === json) return chains.get(key) ?? Promise.resolve();
  sent.set(key, json);
  const next = (chains.get(key) ?? Promise.resolve()).then(() =>
    api.queriesSave(key, json).then(
      () => {
        if (failing) say("Your queries are saved again.");
        failing = false;
      },
      (e) => {
        // Not on disk: the next change (or this one again) is sent anew.
        if (sent.get(key) === json) sent.delete(key);
        if (!failing) say(`Your queries could not be saved (${isDbError(e) ? e.message : String(e)}). They stay open here; Loupe tries again with the next change.`);
        failing = true;
      },
    ),
  );
  chains.set(key, next);
  return next;
}

/** Saves a connection/database's queries (in the background; see write). */
export function persist(key: string, s: Saved) {
  if (!unreadable) void write(key, s);
}

/** Saves where the carets and scrolls are: small, separate from the text, so moving the caret never rewrites the queries. */
let viewTimer = 0;
export function saveViewsSoon(key: string) {
  window.clearTimeout(viewTimer);
  viewTimer = window.setTimeout(() => {
    const s = memory.get(key);
    if (!s) return;
    const mine = Object.fromEntries(s.tabs.flatMap((t) => (views.has(txKey(key, t.id)) ? [[t.id, views.get(txKey(key, t.id))]] : [])));
    try {
      localStorage.setItem(VIEWS + key, JSON.stringify(mine));
    } catch {
      /* the text is saved apart; only where the caret was is not restored */
    }
  }, 800);
}

/** Sends every entry not saved yet and waits for its save, at most `ms` (quitting: src/sql/guard.tsx). */
export async function flush(ms = 2000) {
  memory.forEach((s, key) => persist(key, s));
  await Promise.race([Promise.all(chains.values()), new Promise((r) => setTimeout(r, ms))]);
}

// A reload (the crash screen's, or ⌘R) sends what is not saved yet. Quitting does not reach the page: see flush.
window.addEventListener("pagehide", () => memory.forEach((s, key) => persist(key, s)));
