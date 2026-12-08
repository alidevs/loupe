// Writing from a query page: the confirmation shown before a run (Production, a change to every row of a table, or a
// statement Smart Run cannot hold), and the confirmation before a Production commit. One click decides: nothing to
// type or tick. Cancel holds the focus in both sheets, Escape cancels, Enter never reaches a confirm button it is not
// on, and a confirm acts once, so neither a shortcut nor a double click can run or commit a change twice or on its own.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CaretRight, Check, PencilSimple, WarningCircle } from "@phosphor-icons/react";
import type { ConnConfig } from "../data/api";
import { duration, grouped } from "../lib/format";
import { EnvBadge } from "../ui/Env";
import { unbounded, type Piece } from "./scope";
import { TX_IDLE, type Pending } from "./tx";

/** What a SET @name = … in a transaction means, wherever it is explained. */
export const VARS_NOTE = "User variables (@name) last until this transaction ends: they belong to its own connection, which closes on Commit or Roll Back, so no other query sees them. Roll Back does not undo the assignments, only the table changes.";
/** What a CREATE TEMP TABLE in a transaction means, wherever it is explained. */
export const TEMP_NOTE = "Temporary tables last until this transaction ends: they belong to its own connection, so no other query sees them, and Commit or Roll Back removes them. While one exists, it is the table that name means in this transaction.";

export interface Checked extends Piece {
  write: boolean;
  /** MySQL SET @name = …: runs in the transaction (later statements read the variables) but changes no data. */
  vars: boolean;
  /** PostgreSQL CREATE TEMP TABLE: runs in the transaction (later statements use the table) but changes no data. */
  temp: boolean;
  /** USE or a session setting (SET search_path, SET NAMES …): runs in the transaction, on its own connection, and changes no data. */
  session?: boolean;
  /** A PostgreSQL schema change: Roll Back undoes it, and its table stays locked until Commit or Roll Back. */
  schema?: boolean;
  /** What it does to the database's own checks (foreign_key_checks = 0, a non-strict sql_mode …), said before it runs. */
  risk?: string | null;
  refused: string | null;
  /** The script's own outer BEGIN or COMMIT: Loupe's transaction stands in for it, and it is not sent. */
  boundary?: "begin" | "commit" | null;
  /** Before the script's own BEGIN or after its COMMIT: it runs in Loupe's one transaction all the same. */
  outside?: "before" | "after" | null;
}

/** Changes outside the script's own BEGIN … COMMIT, which would each commit on their own: Loupe holds them for Commit too. */
export const moved = (ps: Checked[]) => ps.filter((p) => p.outside && (p.write || p.temp || p.schema));
/** A read after the script's COMMIT. It runs before your Commit, so it sees pending changes, not committed data. */
export const pendingRead = (p: Partial<Checked>) => p.outside === "after" && !p.write && !p.temp && !p.vars && !p.session && !p.schema && !p.refused;
export const PENDING_NOTE = "Runs before your Commit, so it reads this transaction's pending changes, not committed data.";

/**
 * A confirmation sheet's keys and its one-shot confirm. Cancel takes the focus; Escape cancels; Enter is swallowed
 * unless a button of the sheet has the focus (a click on the sheet's text leaves the focus on the page, where Enter
 * would reach the grid or the editor behind it). `confirm` acts only the first time.
 */
export function useSheet(onClose: () => void, focus: React.RefObject<HTMLButtonElement | null>, onConfirm: () => void) {
  const [sent, setSent] = useState(false);
  const once = useRef(false);
  useEffect(() => {
    focus.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") return (e.stopPropagation(), onClose());
      const own = e.target instanceof HTMLButtonElement && e.target.closest(".wm");
      if (e.key === "Enter" && !own) (e.preventDefault(), e.stopPropagation());
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  const confirm = () => {
    if (once.current) return;
    once.current = true;
    setSent(true);
    onConfirm();
  };
  return { sent, confirm };
}

export function Banner({ conn }: { conn: ConnConfig }) {
  if (conn.environment !== "production" && conn.environment !== "staging") return null;
  return (
    <div className={`az-prod wm-env ${conn.environment}`}>
      <WarningCircle size={14} weight="fill" /> {conn.environment === "production" ? "Production: these changes reach live data that people are using." : "Staging: these changes reach a shared database."}
    </div>
  );
}

/** Statement numbers as tags, so "3" never reads as part of the sentence (.mg-at); a long list shows its first ones and how many more. */
export function Tags({ ns, max = 8 }: { ns: number[]; max?: number }) {
  return (
    <>
      {ns.slice(0, max).map((n) => (
        <span key={n} className="mg-at">
          {n}
        </span>
      ))}
      {ns.length > max && <span className="mg-dim">+{ns.length - max}</span>}
    </>
  );
}
const tags = (ps: Checked[]) => <Tags ns={ps.map((p) => p.n)} />;
const kindOf = (p: Checked) =>
  p.boundary ? "" : p.write ? "Changes data" : p.schema ? "Changes the schema" : p.vars ? "Sets variables" : p.session ? "Changes the session" : p.temp ? "Creates a temporary table" : pendingRead(p) ? "Reads pending changes" : "Reads";

/**
 * Before a write run: where it goes, what each statement does, then only what this run needs said — a change outside
 * the script's own BEGIN … COMMIT, statements without WHERE — and the statements themselves in a disclosure. What Smart
 * Run cannot hold in its transaction is said once per reason, and nothing runs: Smart Run never hands over to Run Script.
 */
export function WriteConfirm({ conn, database, pieces, pending, onRun, onClose }: { conn: ConnConfig; database: string; pieces: Checked[]; pending: Pending | null; onRun: () => void; onClose: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const refused = pieces.filter((p) => p.refused);
  const { sent, confirm } = useSheet(onClose, cancel, onRun);
  const prod = conn.environment === "production";
  const mv = refused.length ? [] : moved(pieces);
  const wide = refused.length ? [] : pieces.filter((p) => p.write && unbounded(p.sql, conn.engine));
  const locks = refused.length ? [] : pieces.filter((p) => p.schema);
  const handled = pieces.filter((p) => p.boundary);
  const sends = pieces.filter((p) => !p.boundary);
  const kinds = [...new Set(sends.map(kindOf))].map((k) => [k, sends.filter((p) => kindOf(p) === k)] as const);
  // Each reason once, with the statements it stops.
  const reasons = [...new Set(refused.map((p) => p.refused!))].map((why) => [why, refused.filter((p) => p.refused === why)] as const);
  const one = (ps: Checked[], a: string, b: string) => (ps.length === 1 ? a : b);
  return createPortal(
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`cs az wm mg ${prod ? "prod" : ""}`} role="alertdialog" aria-modal="true" aria-labelledby="wm-title" aria-describedby="wm-body">
        <Banner conn={conn} />
        <div className="cs-head">
          <div className="cs-title" id="wm-title">
            <PencilSimple size={14} /> {refused.length ? "Smart Run cannot run this" : mv.length ? "Run as one transaction?" : sends.length === 1 ? "Run in a transaction?" : `Run ${sends.length} statements in a transaction?`}
          </div>
          <div className="mg-meta">
            {conn.name} <EnvBadge env={conn.environment} /> <span className="mg-sep">·</span> <span className="mono">{database}</span>
            {pending && (
              <>
                <span className="mg-sep">·</span> open transaction, {pending.statements} so far
              </>
            )}
          </div>
        </div>
        <div className="cs-body" id="wm-body">
          {refused.length > 0 ? (
            <>
              <div className="mg-banner warn">
                <WarningCircle size={14} weight="fill" />
                <div>
                  <span>
                    Smart Run holds every change in one transaction for your Commit or Roll Back. {refused.length === 1 ? "This statement cannot run that way:" : `${refused.length} statements cannot run that way:`}
                  </span>
                  <ul>
                    {reasons.slice(0, 3).map(([why, ps]) => (
                      <li key={why}>
                        <Tags ns={ps.map((p) => p.n)} /> {why}
                      </li>
                    ))}
                  </ul>
                  {reasons.length > 3 && (
                    <details className="mg-plan">
                      <summary>
                        <CaretRight size={9} weight="bold" /> {reasons.length - 3} more {reasons.length === 4 ? "reason" : "reasons"}
                      </summary>
                      <ul>
                        {reasons.slice(3).map(([why, ps]) => (
                          <li key={why}>
                            <Tags ns={ps.map((p) => p.n)} /> {why}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
              </div>
              <p className="mg-dim">
                Nothing ran{pending ? "; your open transaction is unchanged" : ""}. Fix {one(refused, "the statement", "these statements")}, or, if the script should control its own commits, choose Run Script in the Run menu: it runs as written, with no Commit or Roll Back.
              </p>
            </>
          ) : (
            <ul className="mg-sum">
              {kinds.map(([k, ps]) => (
                <li key={k}>
                  {k} {tags(ps)}
                </li>
              ))}
            </ul>
          )}
          {mv.length > 0 && (
            <div className="mg-risk">
              <WarningCircle size={14} weight="fill" />
              <div>
                <p>
                  {tags(mv)} {one(mv, "is", "are")} outside the script's BEGIN … COMMIT and would commit on {one(mv, "its", "their")} own. Here {one(mv, "it waits", "they wait")} for your Commit, and Roll Back undoes {one(mv, "it", "them")} too.
                </p>
                <p className="mg-dim">Running this commits nothing: the whole script waits for your Commit or Roll Back.</p>
              </div>
            </div>
          )}
          {wide.length > 0 && (
            <p className="mg-banner warn">
              <WarningCircle size={14} weight="fill" />
              <span>
                {tags(wide)} {one(wide, "has", "have")} no WHERE clause: every row of {one(wide, "its table", "their tables")} changes.
              </span>
            </p>
          )}
          {locks.length > 0 && prod && (
            <p className="mg-banner warn">
              <WarningCircle size={14} weight="fill" />
              <span>
                {tags(locks)} {one(locks, "locks its table", "lock their tables")} until you Commit or Roll Back: queries that need {one(locks, "it", "them")} wait meanwhile.
              </span>
            </p>
          )}
          {!refused.length &&
            pieces
              .filter((p) => p.risk)
              .map((p) => (
                <p key={`risk${p.n}`} className="mg-banner warn">
                  <WarningCircle size={14} weight="fill" />
                  <span>
                    {tags([p])} {p.risk}
                  </span>
                </p>
              ))}
          {!refused.length && (
            <ul className="mg-notes">
              <li>
                Nothing commits until you choose Commit. A failed statement, a canceled run, or {duration(pending?.idleMs ?? TX_IDLE.ms)} with nothing running rolls everything back.
              </li>
              {handled.length > 0 && <li>The script's BEGIN and COMMIT are not sent: Loupe's transaction stands in for them.</li>}
              {pieces.some((p) => p.vars) && <li>@variables end with the transaction; Roll Back does not undo the assignments.</li>}
              {pieces.some((p) => p.temp) && <li>Temporary tables end with the transaction.</li>}
              {pieces.some((p) => p.session) && <li>USE and session settings last until the transaction ends, on its own connection only.</li>}
            </ul>
          )}
          {!refused.length && (
            <details className="mg-plan">
              <summary>
                <CaretRight size={9} weight="bold" /> Statements <span className="mg-dim">{pieces.length}</span>
              </summary>
              <ol className="mg-steps">
                {pieces.map((p) => (
                  <li key={p.n} className={p.boundary ? "skip" : ""}>
                    <div className="mg-row">
                      <span className="mg-n">{p.n}</span>
                      {p.boundary ? <span className="mono mg-obj">{p.sql.trim().replace(/;$/, "")}</span> : <span className="mg-kind">{kindOf(p)}</span>}
                      {p.boundary && <span className="mg-dim">not sent</span>}
                      {p.outside && !p.boundary && <span className="mg-dim">{p.outside} the script's transaction</span>}
                    </div>
                    {!p.boundary && <pre className="az-sql mono">{p.sql.trim()}</pre>}
                  </li>
                ))}
              </ol>
            </details>
          )}
        </div>
        <div className="cs-foot">
          <button ref={cancel} className="btn" onClick={onClose}>
            {refused.length ? "Close" : "Cancel"}
          </button>
          {!refused.length && (
            <button className="btn primary wm-go" disabled={sent} onClick={confirm}>
              <PencilSimple size={12} />
              {prod ? "Confirm & Run" : mv.length ? "Run as one transaction" : sends.length === 1 ? "Run in transaction" : `Run ${sends.length} in transaction`}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function CommitConfirm({ conn, database, pending, onCommit, onClose }: { conn: ConnConfig; database: string; pending: Pending; onCommit: () => void; onClose: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const { sent, confirm } = useSheet(onClose, cancel, onCommit);
  return createPortal(
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`cs az wm ${conn.environment === "production" ? "prod" : ""}`} role="alertdialog" aria-modal="true" aria-labelledby="wc-title" aria-describedby="wc-body">
        <Banner conn={conn} />
        <div className="cs-head">
          <div className="cs-title" id="wc-title">
            Commit this transaction?
          </div>
        </div>
        <div className="cs-body" id="wc-body">
          <dl className="wm-where">
            <dt>Database</dt>
            <dd>
              <span className="mono">{database}</span> <EnvBadge env={conn.environment} />
            </dd>
            <dt>Statements</dt>
            <dd>{grouped(pending.statements)}</dd>
            <dt>{pending.temp ? "Persistent rows affected" : "Rows affected"}</dt>
            <dd>
              {grouped(pending.affected)}
              {pending.beyond.length > 0 && " or more"}
            </dd>
            {pending.temp && (
              <>
                <dt>Temporary rows affected</dt>
                <dd>{grouped(pending.temporary)}</dd>
              </>
            )}
          </dl>
          <p>
            Committing makes the {pending.temp ? "persistent " : ""}changes permanent and visible to everyone{pending.temp ? "; temporary tables and their rows are discarded" : ""}. It cannot be undone.
          </p>
          {pending.unattributed.length > 0 && (
            <div className="wm-warn">
              Counted as persistent: {pending.unattributed.length === 1 ? "this statement's target" : "these statements' targets"} could not be told apart from a temporary table.
              <ul className="az-list mono">{pending.unattributed.map((s, i) => <li key={i}>{s}</li>)}</ul>
            </div>
          )}
          {pending.beyond.length > 0 && (
            <div className="wm-warn">
              {pending.temp ? "The persistent count" : "The count"} is a minimum: {pending.beyond.length === 1 ? "this statement" : "these statements"} may change rows {pending.beyond.length === 1 ? "it does" : "they do"} not report. How many is not estimated.
              <ul className="az-list">
                {pending.beyond.map((b, i) => (
                  <li key={i}>
                    <span className="mono">{b.sql}</span> — {b.why}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {pending.risks.length > 0 && (
            <div className="wm-warn">
              Written with the database's checks relaxed: Commit keeps these rows as they are.
              <ul className="az-list">{pending.risks.map((r, i) => <li key={i}>{r}</li>)}</ul>
            </div>
          )}
        </div>
        <div className="cs-foot">
          <button ref={cancel} className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary wm-go" disabled={sent} onClick={confirm}>
            <Check size={12} weight="bold" />
            {conn.environment === "production" ? "Confirm & Commit" : "Commit"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
