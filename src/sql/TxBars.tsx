// Open transactions, above the workspace wherever the person is: what each holds, how long it has been open, and Commit
// or Roll Back. One stays in view through scrolling, the editor or the results, another page or another connection tab,
// so changes waiting for a decision are never out of sight. The page that holds one comes first; the others name it and
// lead back to it.
import { useEffect, useState } from "react";
import { ArrowCounterClockwise, Check, Lock } from "@phosphor-icons/react";
import { useLive } from "../data/live";
import { duration, plural } from "../lib/format";
import { pageLoc, useStore } from "../store";
import { EnvBadge } from "../ui/Env";
import { queryName, queryTarget } from "../views/SqlView";
import { commitTx, rollbackTx, rowsLine, useTx, type Pending } from "./tx";
import { CommitConfirm } from "./WriteMode";

/** Bring the query page holding transaction `k` to the front, switching connection tab if need be. */
function show(k: string) {
  const [conn, , q] = k.split("/");
  if (useStore.getState().active !== conn) useStore.getState().activate(conn);
  const s = useStore.getState();
  const p = s.pages.find((x) => {
    const l = pageLoc(s, x);
    return l?.ws === "sql" && l.query === q;
  });
  if (p) s.activatePage(p.id);
}

export function TxBars() {
  const open = useTx((s) => s.open);
  const deciding = useTx((s) => s.deciding);
  const configs = useLive((s) => s.configs);
  const active = useStore((s) => s.active);
  const here = useStore((s) => s.history[s.cursor]);
  const [asking, setAsking] = useState<string | null>(null);
  const [now, setNow] = useState(performance.now());
  const any = Object.keys(open).length > 0;
  useEffect(() => {
    if (!any) return;
    const i = setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(i);
  }, [any]);
  if (!any) return null;

  const mine = (k: string) => {
    const [c, d, q] = k.split("/");
    return here?.ws === "sql" && here.conn === c && here.query === q && (!here.db || here.db === d);
  };
  // The page in front first, then its connection's, then the rest.
  const rank = (k: string, p: Pending) => (mine(k) ? 0 : p.connId === active ? 1 : 2);
  const rows = Object.entries(open).sort(([a, p], [b, q]) => rank(a, p) - rank(b, q));
  const ask = asking ? open[asking] : undefined;
  const askConn = ask && configs.find((c) => c.id === ask.connId);

  return (
    <div className="wm-bars">
      {rows.map(([k, p]) => {
        const conn = configs.find((c) => c.id === p.connId);
        if (!conn) return null;
        const [c, d, q] = k.split("/");
        const prod = conn.environment === "production";
        const where = `${c === active ? "" : `${conn.name} · `}${queryName(c, d, q)}`;
        return (
          <div key={k} className={`wm-bar ${prod ? "prod" : ""}`} role="status" aria-label={`Uncommitted changes in ${conn.name}, ${queryName(c, d, q)}`}>
            <Lock size={13} weight="fill" />
            <b>Uncommitted changes</b>
            <span className="wm-stat">{plural(p.statements, "statement")}</span>
            <span className="wm-stat" data-tip={p.beyond.length ? `Some statements may change rows they do not report:\n${p.beyond.slice(0, 5).map((b) => `${b.sql} — ${b.why}`).join("\n")}${p.beyond.length > 5 ? `\n+${p.beyond.length - 5} more` : ""}` : conn.engine === "mysql" ? "As MySQL counts them: an UPDATE counts the rows it matched, changed or not" : undefined}>
              {rowsLine(p)}
            </span>
            {p.risks.length > 0 && (
              <span className="wm-stat wm-risk" data-tip={p.risks.join("\n")}>
                checks relaxed
              </span>
            )}
            {!mine(k) && (
              <button className="link wm-page" onClick={() => show(k)} data-tip="Go to the query page that holds it">
                in {where}
              </button>
            )}
            <span className="wm-stat" data-tip={`${p.isolation} · rolled back after ${duration(p.idleMs)} with nothing running`}>
              open {duration(now - p.t0)}
            </span>
            {conn.environment && conn.environment !== "local" && <EnvBadge env={conn.environment} />}
            <span className="sql-fill" />
            <button className="btn outline" disabled={!!deciding[k]} onClick={() => void rollbackTx(k)}>
              <ArrowCounterClockwise size={12} />
              Roll Back
            </button>
            {/* Production asks once more before a commit; elsewhere the button is the decision. */}
            <button className="btn primary wm-go" disabled={!!deciding[k] || p.busy} onClick={() => (prod ? setAsking(k) : void commitTx(k))} data-tip={p.busy ? "A statement is still running" : undefined} aria-label={p.busy ? "Commit, unavailable: a statement is still running" : undefined}>
              <Check size={12} weight="bold" />
              {prod ? "Commit…" : "Commit"}
            </button>
          </div>
        );
      })}
      {asking && ask && askConn && (
        <CommitConfirm
          conn={askConn}
          database={(() => {
            const [c, d, q] = asking.split("/");
            return queryTarget(c, d, q) ?? d;
          })()}
          pending={ask}
          onClose={() => setAsking(null)}
          onCommit={() => {
            const k = asking;
            setAsking(null);
            void commitTx(k);
          }}
        />
      )}
    </div>
  );
}
