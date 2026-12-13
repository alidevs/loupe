// The confirmation before SQL that commits as it runs (run plan "script", src-tauri/src/lib.rs run_plan): shown on
// Production, when it removes data, when it ends inside a transaction of its own, or when it cannot run now. It names
// the risks the statements carry, read from them before anything runs, then one click (Production: Confirm & Run).
// MySQL DELIMITER lines are the client's: listed, never sent.
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CaretRight, FileSql, WarningCircle, XCircle } from "@phosphor-icons/react";
import type { ConnConfig, ScriptEffect, ScriptReview } from "../data/api";
import { EnvBadge } from "../ui/Env";
import { Banner, Tags, useSheet } from "./WriteMode";
import type { Piece } from "./scope";

const KIND: Record<ScriptEffect, string> = { read: "Reads", session: "Session", change: "Changes", control: "Transaction" };

export function ScriptConfirm({ conn, database, pieces, review: r, onRun, onClose }: { conn: ConnConfig; database: string; pieces: Piece[]; review: ScriptReview; onRun: () => void; onClose: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const [listed, setListed] = useState(false);
  const prod = conn.environment === "production";
  const sent = pieces.filter((p) => !p.directive);
  const { sent: clicked, confirm } = useSheet(onClose, cancel, onRun);
  const open = r.blocks.find(([, end]) => end == null);
  const effect = new Map(sent.map((p, i) => [p.n, r.effects[i]]));
  // What the server decides as it runs: its tables (a CALL, an EXECUTE of SQL built at run time), and whether it commits.
  const late = [...new Set([...r.dynamic, ...r.unsure])].sort((a, b) => a - b);
  const warn = (key: string, body: React.ReactNode) => (
    <p key={key} className="mg-banner warn">
      <WarningCircle size={14} weight="fill" />
      <span>{body}</span>
    </p>
  );
  return createPortal(
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`cs az wm mg ${prod ? "prod" : ""}`} role="alertdialog" aria-modal="true" aria-labelledby="sc-title" aria-describedby="sc-body">
        <Banner conn={conn} />
        <div className="cs-head">
          <div className="cs-title" id="sc-title">
            <FileSql size={14} /> {r.blocked ? "Cannot run this now" : sent.length === 1 ? "Run this statement?" : `Run ${sent.length} statements?`}
          </div>
          <div className="mg-meta">
            {conn.name} <EnvBadge env={conn.environment} /> <span className="mg-sep">·</span> <span className="mono">{r.database || database}</span>
          </div>
        </div>
        <div className="cs-body" id="sc-body">
          {r.blocked ? (
            <p className="mg-banner bad">
              <XCircle size={14} weight="fill" /> {r.blocked}
            </p>
          ) : (
            <>
              {r.autocommit.length > 0 &&
                warn(
                  "commit",
                  <>
                    <b>
                      {r.autocommit.length === sent.length ? (sent.length === 1 ? "It commits as it runs" : "They commit as they run") : <><Tags ns={r.autocommit} /> {r.autocommit.length === 1 ? "commits as it runs" : "commit as they run"}</>}: Roll Back cannot undo {r.autocommit.length === 1 ? "it" : "them"}.
                    </b>
                  </>,
                )}
              {r.destructive.length > 0 &&
                warn(
                  "destroy",
                  <>
                    {sent.length > 1 ? <><Tags ns={r.destructive} /> {r.destructive.length === 1 ? "removes" : "remove"}</> : "Removes"} data: dropped tables or columns, truncated tables, or every row of a DELETE or UPDATE without WHERE.
                  </>,
                )}
              {r.implicit.length > 0 &&
                warn(
                  "implicit",
                  <>
                    MySQL commits the open transaction at <Tags ns={r.implicit} />, so the changes before {r.implicit.length === 1 ? "it" : "them"} are committed even if a later statement fails.
                  </>,
                )}
              {open && warn("open", <>The transaction begun at <Tags ns={[open[0]]} /> is never committed: its changes are rolled back when the run ends.</>)}
              {late.length > 0 &&
                warn(
                  "late",
                  <>
                    <Tags ns={late} /> {late.length === 1 ? "runs code that decides" : "run code that decides"} what changes and whether it commits (CALL, EXECUTE).
                  </>,
                )}
              {r.targets.length > 1 && (
                <p className="mg-dim">
                  Databases: <span className="mono">{r.targets.join(", ")}</span>
                </p>
              )}
              {sent.length > 1 && <p className="mg-dim">The first error stops the rest.</p>}
              <details className="mg-plan" onToggle={(e) => setListed(e.currentTarget.open)}>
                <summary>
                  <CaretRight size={9} weight="bold" /> Statements <span className="mg-dim">{sent.length}</span>
                </summary>
                {listed && (
                  <ol className="mg-steps">
                    {pieces.map((p) => (
                      <li key={p.n}>
                        <div className="mg-row">
                          <span className="mg-n">{p.n}</span>
                          <span className="mg-kind">{p.directive ? "Client · not sent" : KIND[effect.get(p.n) ?? "change"]}</span>
                        </div>
                        <pre className="az-sql mono">{p.sql.trim()}</pre>
                      </li>
                    ))}
                  </ol>
                )}
              </details>
            </>
          )}
        </div>
        <div className="cs-foot">
          <button ref={cancel} className="btn" onClick={onClose}>
            {r.blocked ? "Close" : "Cancel"}
          </button>
          {!r.blocked && (
            <button className="btn primary wm-go" disabled={clicked} onClick={confirm}>
              <FileSql size={12} />
              {prod ? "Confirm & Run" : sent.length === 1 ? "Run" : `Run ${sent.length} statements`}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
