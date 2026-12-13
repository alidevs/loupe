// The one question asked before anything that would end open transactions: reconnecting, switching database,
// disconnecting, closing a connection tab, saving a connection's settings, deleting it, quitting. It names each
// transaction it would end and only ever rolls back: nothing here commits.
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { ArrowCounterClockwise } from "@phosphor-icons/react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { api } from "../data/api";
import { flush as flushQueries } from "../data/queries";
import { onDiscardCheck, useLive } from "../data/live";
import { queryName, queryTarget, scriptsRunning } from "../views/SqlView";
import { useStore } from "../store";
import { NOT_CONFIRMED, rowsLine, settle, useTx } from "./tx";

interface Ask {
  /** What the user asked for, as the sentence's subject: "Reconnecting Storefront". */
  doing: string;
  /** The transactions it would end, by their useTx key. */
  keys: string[];
  /** Some of their connections are lost: the server may have ended them already. */
  lost: boolean;
  answer: (go: boolean) => void;
}

const useAsk = create<{ ask: Ask | null; busy: boolean }>(() => ({ ask: null, busy: false }));

/** The verb that names what continues, from the first word of `doing`: "Quitting Loupe" gives "Roll Back and Quit". */
const VERB: Record<string, string> = { Quitting: "Quit", Reconnecting: "Reconnect", Disconnecting: "Disconnect", Switching: "Switch", Closing: "Close", Deleting: "Delete" };

/** Open transactions of these connections (all of them for null), by useTx key. */
export const openOn = (conns: string[] | null) => Object.entries(useTx.getState().open).filter(([, p]) => !conns || conns.includes(p.connId)).map(([k]) => k);

/**
 * Before `doing` ends the open transactions of `conns` (null: every connection): resolves true at once when there are
 * none, else asks. "Roll Back and …" (named for what continues) rolls each back first and then resolves true; "Cancel" resolves false
 * and nothing changes. A transaction of another connection is never touched.
 */
export function confirmDiscard(conns: string[] | null, doing: string): Promise<boolean> {
  const keys = openOn(conns);
  if (!keys.length) return Promise.resolve(true);
  const sessions = useLive.getState().sessions;
  const lost = keys.some((k) => sessions[useTx.getState().open[k].connId]?.status === "lost");
  // A second question while one is open answers no: one decision at a time.
  if (useAsk.getState().ask) return Promise.resolve(false);
  return new Promise((resolve) => useAsk.setState({ ask: { doing, keys, lost, answer: resolve } }));
}

onDiscardCheck(confirmDiscard);

// Quitting (⌘Q, the Dock, closing the window): the backend holds the quit and asks here. The query text typed in the
// last moment is saved first (data/queries.ts flush). With transactions open the page asks; a running script is never
// abandoned mid-statement: the quit is simply not done, and the page says so.
if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
  void listen("quit-requested", async () => {
    await flushQueries();
    if (scriptsRunning()) return useStore.getState().notify("SQL is running as written, with its own commits. Cancel it, or let it finish, before quitting Loupe.");
    if (await confirmDiscard(null, "Quitting Loupe")) await invoke("quit_app");
  });
}

/** Which query page a transaction belongs to, and the database it runs in. */
function describe(key: string) {
  const [conn, db, q] = key.split("/");
  return { name: queryName(conn, db, q), db: queryTarget(conn, db, q) ?? db, conn: useLive.getState().configs.find((c) => c.id === conn)?.name ?? conn };
}

export function DiscardGuard() {
  const { ask, busy } = useAsk();
  const keep = useRef<HTMLButtonElement>(null);
  const open = useTx((s) => s.open);
  useEffect(() => {
    if (!ask) return;
    keep.current?.focus();
    const key = (e: KeyboardEvent) => e.key === "Escape" && (e.preventDefault(), done(false));
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [ask]);
  // A transaction that ended meanwhile (committed in its page, timed out) is no longer anyone's to lose; once none is left, go ahead.
  const left = ask ? ask.keys.filter((k) => open[k]) : [];
  useEffect(() => {
    if (ask && !left.length) done(true);
  }, [ask, left.length]);
  if (!ask || !left.length) return null;
  const many = new Set(left.map((k) => open[k].connId)).size > 1;

  function done(go: boolean) {
    const a = useAsk.getState().ask;
    useAsk.setState({ ask: null, busy: false });
    a?.answer(go);
  }
  async function rollBack() {
    useAsk.setState({ busy: true });
    // One at a time, each by its own id: exactly the transactions listed, nothing else of the connection.
    for (const k of left) {
      const p = useTx.getState().open[k];
      if (!p) continue;
      try {
        const e = await api.txRollback(p.txId);
        if (e) settle(e, true);
        else settle({ txId: p.txId, connId: p.connId, outcome: "rolled back", reason: "user", message: "Rolled back." }, false);
      } catch {
        // The server could not be reached to say ROLLBACK. A transaction never committed ends with its connection: nothing was kept.
        settle({ txId: p.txId, connId: p.connId, outcome: "rolled back", reason: "disconnected", message: `Could not reach the server to roll back. ${NOT_CONFIRMED}` }, false);
      }
    }
    done(true);
  }

  return createPortal(
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && !busy && done(false)}>
      <div className="cs az wm" role="alertdialog" aria-modal="true" aria-labelledby="dg-title" aria-describedby="dg-body">
        <div className="cs-head">
          <div className="cs-title" id="dg-title">
            {left.length === 1 ? "Roll back the open transaction?" : `Roll back ${left.length} open transactions?`}
          </div>
        </div>
        <div className="cs-body" id="dg-body">
          <p>
            {ask.doing} ends {left.length === 1 ? "this transaction" : "these transactions"}. {left.length === 1 ? "Its changes were" : "Their changes were"} never committed and are discarded:
          </p>
          <ul className="dg-list">
            {left.map((k) => {
              const d = describe(k);
              const p = open[k];
              return (
                <li key={k}>
                  <b>{d.name}</b> <span className="mono dim">{many ? `${d.conn} · ${d.db}` : d.db}</span>
                  <span className="dim">
                    {" "}
                    · {p.statements} {p.statements === 1 ? "statement" : "statements"}, {rowsLine(p)}
                  </span>
                </li>
              );
            })}
          </ul>
          {ask.lost ? (
            <p className="dim">The connection to the server was lost. The server may already have rolled these changes back, so they may not be there to keep. Nothing is committed.</p>
          ) : (
            <p className="dim">Nothing is committed. To keep the changes, choose Cancel, then Commit in the transaction bar.</p>
          )}
        </div>
        <div className="cs-foot">
          <button ref={keep} className="btn" disabled={busy} onClick={() => done(false)}>
            Cancel
          </button>
          <button className="btn primary wm-go" disabled={busy} onClick={() => void rollBack()}>
            <ArrowCounterClockwise size={12} />
            Roll Back and {VERB[ask.doing.split(" ", 1)[0]] ?? "Continue"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
