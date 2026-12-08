// Analyze runs the query. This sheet says so, plainly, before anything is sent. Cancel has the focus, so ↵ never
// confirms by accident, and no shortcut opens or confirms it.
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Gauge, WarningCircle } from "@phosphor-icons/react";
import type { ConnConfig, Engine } from "../data/api";
import { leadingWord } from "../sql/scope";
import { duration } from "../lib/format";
import { EnvBadge } from "../ui/Env";

const ANALYZABLE = new Set(["select", "with", "values", "table"]);
/** A plain read at the top level: what Analyze accepts (the backend checks again, more thoroughly). */
export const readsOnly = (sql: string, engine: Engine) => ANALYZABLE.has(leadingWord(sql, engine) ?? "");

export function AnalyzeConfirm({ conn, database, sql, timeoutMs, onRun, onClose }: { conn: ConnConfig; database: string; sql: string; timeoutMs: number; onRun: () => void; onClose: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const reads = readsOnly(sql, conn.engine);
  const prod = conn.environment === "production";
  useEffect(() => {
    cancel.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  const lines = sql.trim().split("\n");
  return createPortal(
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="cs az" role="alertdialog" aria-modal="true" aria-labelledby="az-title" aria-describedby="az-body">
        {prod && reads && (
          <div className="az-prod">
            <WarningCircle size={14} weight="fill" /> This is a Production database. Analyze runs the query against live data that people are using.
          </div>
        )}
        <div className="cs-head">
          <div className="cs-title" id="az-title">
            {reads ? "Run this query to measure its plan?" : "Analyze cannot run this statement"}
          </div>
        </div>
        <div className="cs-body" id="az-body">
          {reads && (
            <p>
              Analyze runs the query on <span className="mono">{database}</span> <EnvBadge env={conn.environment} /> and records what each step of the plan really did: rows, loops and time.
            </p>
          )}
          {reads ? (
            <ul className="az-list">
              <li>It does all of the query's work: it reads the data and uses the server's CPU, memory and disk for as long as the query takes. A heavy query can slow the database for everyone else using it.</li>
              <li>It runs inside a read-only transaction that is then rolled back, so the database refuses to change table data.</li>
              <li>A rollback cannot undo everything. Functions the query calls do run, and some act outside the transaction: they can wait, hold locks, write to the server's logs or reach other systems (for example through foreign tables).</li>
              <li>It stops after {duration(timeoutMs)}, or when you cancel (⌘.).</li>
            </ul>
          ) : (
            <p className="az-no">
              Analyze runs only SELECT, WITH, VALUES and TABLE statements. This one can change data, so Loupe does not run it. Use Explain to see its plan without running anything.
            </p>
          )}
          <pre className="az-sql mono">{lines.slice(0, 8).join("\n") + (lines.length > 8 ? "\n…" : "")}</pre>
        </div>
        <div className="cs-foot">
          <button ref={cancel} className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!reads} onClick={onRun}>
            <Gauge size={12} />
            Run and measure
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
