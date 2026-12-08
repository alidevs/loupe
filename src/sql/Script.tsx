// Run Script's one confirmation (see src-tauri/src/script.rs): where the script goes and what it does to its
// transactions, read from its statements before anything runs, then one click (Production: Confirm & Run). The script
// controls its own commits: no Smart Run transaction, no Commit bar. MySQL DELIMITER lines are the client's: listed,
// never sent. The run itself happens in the query page, statement by statement, with the results below the editor.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CaretRight, CircleNotch, FileSql, WarningCircle, XCircle } from "@phosphor-icons/react";
import { api, type ConnConfig, type ScriptEffect, type ScriptReview } from "../data/api";
import { EnvBadge } from "../ui/Env";
import { Banner, Tags, useSheet } from "./WriteMode";
import type { Piece } from "./scope";
import { plural } from "../lib/format";

const KIND: Record<ScriptEffect, string> = { read: "Reads", session: "Session", change: "Changes", control: "Transaction" };

export function ScriptConfirm({ conn, database, target, pieces, onRun, onClose }: { conn: ConnConfig; database: string; target: string | null; pieces: Piece[]; onRun: () => void; onClose: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<ScriptReview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [listed, setListed] = useState(false);
  const prod = conn.environment === "production";
  const sent = pieces.filter((p) => !p.directive);
  const directives = pieces.length - sent.length;
  useEffect(() => {
    api.scriptReview(conn.id, target, sent.map((p) => [p.n, p.sql])).then(setReview, (e) => setErr(e?.message ?? String(e)));
  }, []);
  const { sent: clicked, confirm } = useSheet(onClose, cancel, onRun);
  const r = review;
  const open = r?.blocks.find(([, end]) => end == null);
  const ready = !!r && !r.blocked;
  const effect = new Map(sent.map((p, i) => [p.n, r?.effects[i]]));
  // What the server decides as it runs: its tables (a CALL, an EXECUTE of SQL built at run time), and whether it commits.
  const late = r ? [...new Set([...r.dynamic, ...r.unsure])].sort((a, b) => a - b) : [];
  return createPortal(
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`cs az wm mg ${prod ? "prod" : ""}`} role="alertdialog" aria-modal="true" aria-labelledby="sc-title" aria-describedby="sc-body">
        <Banner conn={conn} />
        <div className="cs-head">
          <div className="cs-title" id="sc-title">
            <FileSql size={14} /> {sent.length === 1 ? "Run as written?" : `Run ${sent.length} statements as a script?`}
          </div>
          <div className="mg-meta">
            {conn.name} <EnvBadge env={conn.environment} /> <span className="mg-sep">·</span> <span className="mono">{r?.database || database}</span>
          </div>
        </div>
        <div className="cs-body" id="sc-body">
          {err && (
            <p className="mg-banner bad">
              <XCircle size={14} weight="fill" /> {err}
            </p>
          )}
          {!r && !err && (
            <p className="mg-dim">
              <CircleNotch size={12} className="spin" /> Reading the script…
            </p>
          )}
          {r?.blocked && (
            <p className="mg-banner bad">
              <XCircle size={14} weight="fill" /> {r.blocked}
            </p>
          )}
          {r && (
            <>
              <ul className="mg-sum">
                <li>
                  <b>The script controls its own commits.</b> BEGIN, COMMIT and implicit commits act as written; there is no Commit or Roll Back bar afterwards.
                </li>
                <li>In order, exactly as written, on a connection of its own. The first error stops the rest.</li>
                {r.targets.length > 0 && (
                  <li>
                    {r.targets.length === 1 ? "Database" : `${r.targets.length} databases`}: <span className="mono">{r.targets.join(", ")}</span>
                  </li>
                )}
                <li>{r.changes ? `${plural(r.changes, "statement")} ${r.changes === 1 ? "changes" : "change"} data or schema` : "Reads only: nothing changes"}</li>
                {r.blocks.length > 0 && (
                  <li>
                    {plural(r.blocks.length, "transaction")}:{" "}
                    {r.blocks.slice(0, 6).map(([s, e], i) => (
                      <span key={s} className="mono">
                        {i > 0 && ", "}
                        {s}–{e ?? "end"}
                      </span>
                    ))}
                    {r.blocks.length > 6 && ` and ${r.blocks.length - 6} more`}
                  </li>
                )}
                {r.autocommit.length > 0 && (
                  <li>
                    Cannot be rolled back: <Tags ns={r.autocommit} /> {r.autocommit.length === 1 ? "commits as it runs" : "commit as they run"}
                  </li>
                )}
                {directives > 0 && <li>{plural(directives, "DELIMITER line")}: the mysql client's, followed by Loupe and never sent</li>}
              </ul>
              {r.destructive.length > 0 && (
                <p className="mg-banner warn">
                  <WarningCircle size={14} weight="fill" />
                  <span>
                    <Tags ns={r.destructive} /> {r.destructive.length === 1 ? "removes or overwrites" : "remove or overwrite"} data: DROP, TRUNCATE, or DELETE or UPDATE without WHERE.
                  </span>
                </p>
              )}
              {late.length > 0 && (
                <p className="mg-banner warn">
                  <WarningCircle size={14} weight="fill" />
                  <span>
                    <Tags ns={late} /> {late.length === 1 ? "decides as it runs what it changes and whether it commits" : "decide as they run what they change and whether they commit"} (CALL, EXECUTE of SQL built at run time): {late.length === 1 ? "it" : "they"} may reach databases not listed here. The results say what was committed.
                  </span>
                </p>
              )}
              {r.implicit.length > 0 && (
                <p className="mg-banner warn">
                  <WarningCircle size={14} weight="fill" />
                  <span>
                    MySQL commits implicitly at <Tags ns={r.implicit} />: the open transaction ends there, so START TRANSACTION … COMMIT around {r.implicit.length === 1 ? "it" : "them"} is not atomic.
                  </span>
                </p>
              )}
              {open && (
                <p className="mg-banner warn">
                  <WarningCircle size={14} weight="fill" />
                  <span>
                    The script ends inside the transaction begun at <Tags ns={[open[0]]} />: it is rolled back when the script ends.
                  </span>
                </p>
              )}
              <ul className="mg-notes">
                <li>Loupe cannot undo what the script commits, and never retries a statement.</li>
                <li>A statement waits at most 30 s for another session's lock.</li>
                {r.effects.includes("session") && <li>USE, variables and prepared statements last for this run only.</li>}
              </ul>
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
            Cancel
          </button>
          {r && !r.blocked && (
            <button className="btn primary wm-go" disabled={!ready || clicked} onClick={confirm}>
              <FileSql size={12} />
              {prod ? "Confirm & Run" : sent.length === 1 ? "Run as written" : `Run ${sent.length} statements`}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
