// Loupe MCP as the UI sees it: the service, the agents Loupe set up, and what they are doing now. The backend owns all of
// it and emits "mcp-changed" (no payload) whenever any of it changes; this mirrors it for the views that show it.
import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { api, isDbError, type AiClient, type AiLiveQuery, type AiLiveSession, type AiState, type DbError } from "./api";
import { plural } from "../lib/format";

interface Ai {
  state: AiState | null;
  clients: AiClient[];
  live: { sessions: AiLiveSession[]; queries: AiLiveQuery[] };
  /** Counts the loads that finished: a view of the activity list fetches again when it moves. */
  rev: number;
  /** The last load failed (outside the desktop app it always does). */
  error: DbError | null;
  load: () => Promise<void>;
  /** Take what an action answered. A load still in flight would overwrite it with older data, so it is dropped. */
  put: (patch: Partial<Pick<Ai, "state" | "clients">>) => void;
}

export const errorText = (e: unknown) => (isDbError(e) ? e.message : String(e));

let gen = 0;

export const useAi = create<Ai>((set, get) => ({
  state: null,
  clients: [],
  live: { sessions: [], queries: [] },
  rev: 0,
  error: null,

  async load() {
    const g = ++gen;
    try {
      const [state, clients, live] = await Promise.all([api.aiState(), api.aiClients(), api.aiLive()]);
      if (g === gen) set({ state, clients, live, error: null, rev: get().rev + 1 });
    } catch (e) {
      if (g === gen) set({ error: isDbError(e) ? e : { kind: "db", message: String(e), code: null, position: null, detail: null, hint: null } });
    }
  },
  put(patch) {
    gen++;
    set(patch);
  },
}));

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
let watchers = 0;
let stop: (() => void) | null = null;

function begin() {
  void useAi.getState().load();
  if (!inTauri) return;
  let timer = 0;
  // A statement starting, finishing and being recorded is three events: one reload answers the burst.
  const soon = () => {
    if (timer) return;
    timer = window.setTimeout(() => {
      timer = 0;
      void useAi.getState().load();
    }, 150);
  };
  const off = listen("mcp-changed", soon);
  // Agent configuration files can change outside Loupe; coming back to the window reads them again.
  window.addEventListener("focus", soon);
  stop = () => {
    void off.then((f) => f());
    window.removeEventListener("focus", soon);
    window.clearTimeout(timer);
  };
}

/** Keeps the store current while a view that shows it is mounted: one load, then one per burst of "mcp-changed" and on window focus. Nothing runs while no such view is on screen. */
export function useAiWatch() {
  useEffect(() => {
    if (watchers++ === 0) begin();
    return () => {
      if (--watchers === 0) {
        stop?.();
        stop = null;
      }
    };
  }, []);
}

/** The service in a few words: whether it runs and how many agents are connected. */
export function serviceLine(s: AiState): { text: string; tone: "on" | "idle" | "bad"; detail?: string } {
  if (!s.enabled) return { text: "Off", tone: "idle" };
  if (!s.running) return { text: "On, but agents cannot connect", tone: "bad", detail: "Loupe is not listening for agents. Turn Loupe MCP off and on again." };
  return { text: `Running · ${s.sessions === 0 ? "no agents connected" : `${plural(s.sessions, "agent")} connected`}`, tone: "on" };
}
