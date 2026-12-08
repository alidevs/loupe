// The Activity workspace: what the server is doing now, for diagnosing a slow database. An overview of the sessions,
// who blocks whom (the blocking chains, root blocker first), every session in a sortable list, and an inspector for
// one. Read-only: it reads snapshots (src-tauri/src/activity.rs) and never kills, cancels or runs anything; SQL can be
// copied or opened in a query page, never run from here. Snapshots are polled one at a time, only while this page is
// on screen, the window is visible and the connection is open; only the latest is kept, and never persisted.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowClockwise, ArrowSquareOut, CircleNotch, Copy, Info, LockSimple, MagnifyingGlass, Pause, Play, Pulse, WarningCircle, X } from "@phosphor-icons/react";
import { api, requestId, type ActivitySession, type ActivitySnapshot, type ActivityWait, type DbError } from "../data/api";
import { useLive } from "../data/live";
import { duration, grouped, plural } from "../lib/format";
import { useDb, useStore, writeClipboard } from "../store";
import { InspectorPane } from "../browse/Inspector";
import { ROW_H, rowWindow } from "../browse/cells";
import { lexSql, Toks } from "../ui/Syntax";
import { EnvBadge } from "../ui/Env";
import { busyFor, chainOf, countsOf, fmtDur, forestOf, graphOf, idleInTx, intervalsFor, isActive, listOf, LONG_IDLE_TX_MS, LONG_QUERY_MS, statusOf, type Filter, type Graph, type Node, type Sort, type SortKey, type Status } from "./model";
import "../styles/activity.css";

/** Each refresh's time limit on the server. */
const TIMEOUT_MS = 5000;

/** The latest snapshot per connection, so coming back to the page shows it at once (one each, never more). */
const latest = new Map<string, { snap: ActivitySnapshot; at: number }>();
/** The interval chosen per connection, for this run of the app only. */
const chosen = new Map<string, number>();

const STATUS_LABEL: Record<Status, string> = { blocked: "Waiting on a lock", blocking: "Blocking others", active: "Running", "idle-tx": "Idle in transaction", idle: "Idle", hidden: "Details hidden", other: "" };
/** The qualifier on counts that cover only the sessions this account can see. */
const AMONG = "among sessions you can see";

function useVisible() {
  const [v, setV] = useState(document.visibilityState !== "hidden");
  useEffect(() => {
    const on = () => setV(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return v;
}

export function ActivityView() {
  const { conn } = useDb();
  const open = useLive((s) => s.sessions[conn.id]?.status === "open");
  const visible = useVisible();
  const prod = conn.environment === "production";
  const iv = intervalsFor(prod);
  const [interval, setIntervalMs] = useState(() => chosen.get(conn.id) ?? iv.initial);
  const [paused, setPaused] = useState(false);
  const [state, setState] = useState<{ snap: ActivitySnapshot | null; at: number; error: DbError | null }>(() => ({ snap: latest.get(conn.id)?.snap ?? null, at: latest.get(conn.id)?.at ?? 0, error: null }));
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);
  const live = open && visible && !paused;

  // One request at a time: the next is scheduled when the last has answered; leaving, pausing or a manual refresh
  // cancels the one in flight on the server. While paused, only a manual refresh reads.
  const asked = useRef(nonce);
  useEffect(() => {
    const manual = asked.current !== nonce;
    asked.current = nonce;
    if (!open || !visible || (paused && !manual)) return;
    let gone = false;
    let timer = 0;
    let rid = "";
    const tick = async () => {
      rid = requestId("activity");
      setBusy(true);
      try {
        const snap = await api.activitySnapshot(conn.id, rid, TIMEOUT_MS);
        if (gone) return;
        const at = Date.now();
        latest.set(conn.id, { snap, at });
        setState({ snap, at, error: null });
      } catch (e) {
        if (!gone && (e as DbError).kind !== "cancelled") setState((s) => ({ ...s, error: e as DbError }));
      } finally {
        if (!gone) {
          setBusy(false);
          if (!paused) timer = window.setTimeout(tick, interval);
        }
      }
    };
    void tick();
    return () => {
      gone = true;
      window.clearTimeout(timer);
      void api.cancel(rid).catch(() => undefined);
    };
  }, [conn.id, open, visible, paused, interval, nonce]);

  const snap = state.snap;
  const g = useMemo(() => graphOf(snap?.waits ?? []), [snap]);
  const byId = useMemo(() => new Map((snap?.sessions ?? []).map((s) => [s.id, s])), [snap]);
  const [sel, setSel] = useState<string | null>(null);
  // A session that went away stays in the inspector as it was last seen, marked as gone.
  const lastSeen = useRef<ActivitySession | null>(null);
  const selected = sel ? (byId.get(sel) ?? (lastSeen.current?.id === sel ? lastSeen.current : null)) : null;
  if (selected && byId.has(selected.id)) lastSeen.current = selected;
  const choose = (id: string | null) => {
    setSel(id);
    if (id) useStore.getState().set({ inspector: true });
  };
  const showInspector = useStore((s) => s.inspector) && !!selected;

  return (
    <div className="act">
      <div className="act-main">
        <header className="act-head">
          <div className="act-title">
            <Pulse size={15} weight="bold" />
            <b>Sessions</b>
            <span className="act-conn">{conn.name}</span>
            <EnvBadge env={conn.environment} />
            {snap && <Scope snap={snap} />}
          </div>
          <span className="grow" />
          <span className="act-stamp" aria-live="polite">
            {busy ? <CircleNotch size={11} className="spin" /> : <span className={`act-live ${live ? "on" : ""}`} />}
            {!open ? "Not connected" : !visible ? "Paused while hidden" : paused ? <>Paused{state.at ? <> · <Ago at={state.at} /></> : null}</> : state.at ? <>Updated <Ago at={state.at} /></> : "Reading…"}
            {snap && <span className="dim" data-tip="How long the last refresh took on the server"> · {snap.ms} ms</span>}
          </span>
          <div className="seg" role="radiogroup" aria-label="Refresh every">
            {iv.options.map((ms) => (
              <button key={ms} role="radio" aria-checked={interval === ms} className={interval === ms ? "on" : ""} onClick={() => (chosen.set(conn.id, ms), setIntervalMs(ms))} data-tip={`Refresh every ${ms / 1000} seconds`}>
                {ms / 1000}s
              </button>
            ))}
          </div>
          <button className="btn" onClick={() => setPaused((p) => !p)} disabled={!open} data-tip={paused ? "Resume refreshing" : "Stop refreshing; the last snapshot stays"}>
            {paused ? <Play size={12} weight="fill" /> : <Pause size={12} weight="fill" />} {paused ? "Resume" : "Pause"}
          </button>
          <button className="btn icon" onClick={() => setNonce((n) => n + 1)} disabled={!open || busy} aria-label="Refresh now" data-tip="Refresh now">
            <ArrowClockwise size={13} />
          </button>
        </header>
        {state.error && (
          <div className="act-msg bad" role="alert">
            <WarningCircle size={14} weight="fill" />
            <span>
              <b>{state.error.kind === "timeout" ? "The server did not answer within 5 seconds." : state.error.message}</b>
              {snap && <span className="dim"> The figures below are from {fmtDur(Date.now() - state.at)} ago.</span>}
            </span>
            <button className="btn outline" onClick={() => setNonce((n) => n + 1)} disabled={busy}>
              Try again
            </button>
          </div>
        )}
        {!snap ? (
          state.error ? null : (
            <div className="act-skel" aria-label="Reading the server's sessions">
              <i />
              <i />
              <i />
            </div>
          )
        ) : (
          <Body snap={snap} g={g} byId={byId} sel={sel} onSelect={choose} stale={!!state.error} />
        )}
      </div>
      {showInspector && selected && snap && (
        <InspectorPane>
          <SessionInspector s={selected} gone={!byId.has(selected.id)} snap={snap} g={g} byId={byId} onSelect={choose} onClose={() => setSel(null)} />
        </InspectorPane>
      )}
    </div>
  );
}

function Ago({ at }: { at: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, []);
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return <span className="mono">{s < 2 ? "just now" : `${duration(s * 1000)} ago`}</span>;
}

/** Whose sessions these are: said plainly, so a partial view is never read as the whole server. */
function Scope({ snap }: { snap: ActivitySnapshot }) {
  if (snap.scope === "server") return <span className="act-scope" data-tip={`Every session on the server, read as ${snap.user}`}>All sessions</span>;
  if (snap.scope === "limited") return <span className="act-scope part" data-tip={snap.notes[0]}>Other users' details hidden</span>;
  return <span className="act-scope part" data-tip={snap.notes[0]}>Only {snap.user.split("@")[0]}'s sessions</span>;
}

function Body({ snap, g, byId, sel, onSelect, stale }: { snap: ActivitySnapshot; g: Graph; byId: Map<string, ActivitySession>; sel: string | null; onSelect: (id: string | null) => void; stale: boolean }) {
  const c = useMemo(() => countsOf(snap, g), [snap, g]);
  const part = snap.scope !== "server";
  const forest = useMemo(() => forestOf(g), [g]);
  const [filter, setFilter] = useState<Filter>("all");
  const highlight = useMemo(() => new Set(sel ? [sel, ...chainOf(sel, g).map((x) => x.wait.blocker)] : []), [sel, g]);
  return (
    <div className={`act-body${stale ? " stale" : ""}`}>
      {snap.notes.length > 0 && (
        <div className="act-notes">
          {snap.notes.map((n, i) => (
            <p key={i}>
              <Info size={12} /> {n}
            </p>
          ))}
        </div>
      )}
      <section className="act-ov" aria-label="Overview">
        <Tile label="All" tip="Show all sessions" value={c.connections} sub={c.hidden ? `${c.hidden} without details` : snap.total > snap.sessions.length ? `first ${grouped(snap.sessions.length)} of ${grouped(snap.total)}` : "client sessions"} onClick={() => setFilter("all")} on={filter === "all"} />
        <Tile label="Active" tip="Show active sessions" value={c.active} sub={part ? AMONG : "running a statement"} onClick={() => setFilter("active")} on={filter === "active"} />
        <Tile label="Idle" tip="Show idle sessions" value={c.idle} sub={part ? AMONG : "waiting for the client"} onClick={() => setFilter("idle")} on={filter === "idle"} />
        <Tile label="Long-running" tip={part ? `Show long-running sessions (over ${fmtDur(LONG_QUERY_MS)})` : "Show long-running sessions"} value={c.long} sub={part ? AMONG : `over ${fmtDur(LONG_QUERY_MS)}`} tone={c.long ? "warn" : undefined} onClick={() => setFilter("long")} on={filter === "long"} />
        <Tile label="Blocked" tip="Show blocked sessions" value={snap.locks || snap.engine === "postgres" ? c.blocked : null} sub={!snap.locks ? "lock waits not visible" : part ? AMONG : "waiting on a lock"} tone={c.blocked ? "bad" : undefined} onClick={() => setFilter("blocked")} on={filter === "blocked"} />
        <Tile label="Idle in transaction" tip={part && c.longIdleTx ? `Show sessions idle in transaction (${c.longIdleTx} over ${fmtDur(LONG_IDLE_TX_MS)})` : "Show sessions idle in transaction"} value={snap.transactions ? c.idleTx : null} sub={!snap.transactions ? "transactions not visible" : part ? AMONG : c.longIdleTx ? `${c.longIdleTx} over ${fmtDur(LONG_IDLE_TX_MS)}` : "holding a transaction open"} tone={c.longIdleTx ? "warn" : undefined} onClick={() => setFilter("idle-tx")} on={filter === "idle-tx"} />
      </section>
      {forest.length > 0 && <Blocking forest={forest} g={g} byId={byId} sel={sel} highlight={highlight} onSelect={onSelect} />}
      <Sessions snap={snap} g={g} sel={sel} onSelect={onSelect} filter={filter} setFilter={setFilter} />
    </div>
  );
}

function Tile({ label, tip, value, sub, tone, onClick, on }: { label: string; tip: string; value: number | null; sub: string; tone?: "warn" | "bad"; onClick: () => void; on: boolean }) {
  return (
    <button className={`act-tile${tone ? ` ${tone}` : ""}${on ? " on" : ""}`} onClick={onClick} aria-pressed={on} data-tip={tip}>
      <span className="act-tl">{label}</span>
      <span className="act-tv">{value == null ? <span className="dim">–</span> : grouped(value)}</span>
      <span className="act-ts">{sub}</span>
    </button>
  );
}

/* Blocking -------------------------------------------------------------------------------------------------------- */

const waitText = (w: ActivityWait) => `${w.kind === "metadata" ? "metadata lock" : w.kind === "row" ? "row lock" : w.kind === "table" ? "table lock" : w.kind === "transaction" ? "transaction" : w.kind === "advisory" ? "advisory lock" : "lock"}${w.object ? ` on ${w.object}` : ""}`;

function Blocking({ forest, g, byId, sel, highlight, onSelect }: { forest: Node[]; g: Graph; byId: Map<string, ActivitySession>; sel: string | null; highlight: Set<string>; onSelect: (id: string) => void }) {
  const waiting = g.up.size;
  return (
    <section className="act-sec act-block" aria-label="Blocking">
      <div className="act-h">
        <LockSimple size={12} weight="bold" />
        Blocking
        <span className="act-hn">
          {plural(waiting, "session")} {waiting === 1 ? "waits" : "wait"} · {plural(forest.length, "root blocker")}
        </span>
      </div>
      <div className="bk-list">
        {forest.map((n) => (
          <div key={n.id} className="bk-tree">
            <BkNode n={n} depth={0} byId={byId} sel={sel} highlight={highlight} onSelect={onSelect} />
          </div>
        ))}
      </div>
    </section>
  );
}

function BkNode({ n, depth, byId, sel, highlight, onSelect }: { n: Node; depth: number; byId: Map<string, ActivitySession>; sel: string | null; highlight: Set<string>; onSelect: (id: string) => void }) {
  const s = byId.get(n.id);
  const root = depth === 0;
  const holdingIdle = !!s && idleInTx(s);
  return (
    <>
      <button className={`bk-row${root ? " root" : ""}${n.id === sel ? " sel" : ""}${highlight.has(n.id) ? " hl" : ""}`} style={{ paddingLeft: 10 + depth * 22 }} onClick={() => onSelect(n.id)} disabled={!s}>
        {depth > 0 && <span className="bk-elbow" style={{ left: depth * 22 - 6 }} />}
        <span className={`act-dot ${root ? "blocking" : "blocked"}`} role="img" aria-label={root ? STATUS_LABEL.blocking : STATUS_LABEL.blocked} />
        <span className="bk-id mono">{n.id}</span>
        <span className="bk-who">{s ? `${s.user || "unknown user"}${s.db ? ` · ${s.db}` : ""}` : "not visible to this account"}</span>
        {root ? (
          s && (
            <span className={`bk-state${holdingIdle ? " warn" : ""}`}>
              {holdingIdle ? `idle in transaction ${fmtDur(s.xactMs ?? s.stateMs)}` : isActive(s) ? `running ${fmtDur(s.queryMs)}` : s.state || s.kind}
              <span className="dim"> · blocks {plural(n.weight, "session")}</span>
            </span>
          )
        ) : (
          n.wait && (
            <span className="bk-state">
              waiting <b>{fmtDur(n.wait.waitMs)}</b> for {waitText(n.wait)}
              {n.cycle && <span className="bad"> · closes a deadlock cycle</span>}
              {n.also > 0 && <span className="dim"> · also waits for {n.also} more</span>}
            </span>
          )
        )}
        <span className={`bk-sql mono${s?.sqlRunning ? "" : " last"}`} dir="ltr">
          {s?.sql ? (s.sqlRunning ? "" : "last: ") + oneLine(s.sql) : ""}
        </span>
      </button>
      {!n.cycle && n.children.map((c) => <BkNode key={`${c.id}<${n.id}`} n={c} depth={depth + 1} byId={byId} sel={sel} highlight={highlight} onSelect={onSelect} />)}
    </>
  );
}

const oneLine = (sql: string) => sql.replace(/\s+/g, " ").trim().slice(0, 300);

/* Sessions -------------------------------------------------------------------------------------------------------- */

const COLS: { key: SortKey; label: string; tip?: string; right?: boolean }[] = [
  { key: "id", label: "Session", tip: "Process / connection id" },
  { key: "state", label: "State" },
  { key: "user", label: "User" },
  { key: "db", label: "Database" },
  { key: "app", label: "Application" },
  { key: "query", label: "Duration", tip: "How long the running statement has run, or how long an idle session has been idle", right: true },
  { key: "xact", label: "Transaction", tip: "How long its transaction has been open", right: true },
  { key: "wait", label: "Waiting for" },
];

const FILTERS: [Filter, string][] = [
  ["all", "All"],
  ["active", "Active"],
  ["blocked", "Blocked"],
  ["idle-tx", "Idle in transaction"],
  ["long", "Long-running"],
  ["idle", "Idle"],
];

function Sessions({ snap, g, sel, onSelect, filter, setFilter }: { snap: ActivitySnapshot; g: Graph; sel: string | null; onSelect: (id: string | null) => void; filter: Filter; setFilter: (f: Filter) => void }) {
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort>({ key: "priority", dir: 1 });
  const rows = useMemo(() => listOf(snap.sessions, g, q, filter, sort), [snap, g, q, filter, sort]);
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, h: 600 });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setView({ top: el.scrollTop, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [start, end] = rowWindow(view.top, view.h, rows.length);
  const by = (key: SortKey) => setSort((s) => (s.key === key ? (s.dir === -1 ? { key: "priority", dir: 1 } : { key, dir: -1 }) : { key, dir: key === "query" || key === "xact" ? -1 : 1 }));
  const move = (d: number) => {
    const at = rows.findIndex((r) => r.id === sel);
    const next = rows[Math.max(0, Math.min(rows.length - 1, at < 0 ? 0 : at + d))];
    if (!next) return;
    onSelect(next.id);
    const el = box.current;
    const i = rows.indexOf(next);
    if (el) {
      if (i * ROW_H < el.scrollTop) el.scrollTop = i * ROW_H;
      else if ((i + 2) * ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = (i + 2) * ROW_H - el.clientHeight;
    }
  };
  return (
    <section className="act-sec act-ses" aria-label="Sessions">
      <div className="act-tools">
        <div className="act-h">
          Sessions <span className="act-hn">{rows.length === snap.sessions.length ? grouped(rows.length) : `${grouped(rows.length)} of ${grouped(snap.sessions.length)}`}</span>
        </div>
        <div className="act-chips" role="radiogroup" aria-label="Show">
          {FILTERS.map(([f, label]) => (
            <button key={f} role="radio" aria-checked={filter === f} className={`act-chip${filter === f ? " on" : ""}`} onClick={() => setFilter(f)}>
              {label}
            </button>
          ))}
        </div>
        <span className="grow" />
        <label className="field act-search">
          <MagnifyingGlass size={12} weight="bold" />
          <input placeholder="Search sessions, users, SQL" aria-label="Search sessions" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (setQ(""), (e.target as HTMLInputElement).blur())} spellCheck={false} />
        </label>
      </div>
      <div className="act-table" role="grid" aria-rowcount={rows.length}>
        <div className="act-tr act-th" role="row">
          <span />
          {COLS.map((c) => (
            <button key={c.key} role="columnheader" className={`${c.right ? "right" : ""}${sort.key === c.key ? " on" : ""}`} onClick={() => by(c.key)} data-tip={c.tip} aria-sort={sort.key === c.key ? (sort.dir === 1 ? "ascending" : "descending") : "none"}>
              {c.label}
              {sort.key === c.key && <span className="act-arrow">{sort.dir === 1 ? "↑" : "↓"}</span>}
            </button>
          ))}
          <span role="columnheader">SQL</span>
        </div>
        <div
          className="act-rows"
          ref={box}
          tabIndex={0}
          onScroll={(e) => {
            const el = e.currentTarget;
            const [s0] = rowWindow(el.scrollTop, el.clientHeight, Infinity);
            if (s0 !== start || el.clientHeight !== view.h) setView({ top: el.scrollTop, h: el.clientHeight });
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), move(1));
            else if (e.key === "ArrowUp") (e.preventDefault(), move(-1));
            else if (e.key === "Escape") onSelect(null);
          }}
        >
          {!rows.length ? (
            <div className="act-empty">{snap.sessions.length ? "No sessions match. Clear the search or choose All." : snap.scope === "own" ? "No other sessions of this account are connected." : "No other sessions are connected."}</div>
          ) : (
            <>
              {start > 0 && <div style={{ height: start * ROW_H }} />}
              {rows.slice(start, end).map((s) => (
                <Row key={s.id} s={s} status={statusOf(s, g)} sel={s.id === sel} onClick={() => onSelect(s.id)} />
              ))}
              {end < rows.length && <div style={{ height: (rows.length - end) * ROW_H }} />}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

function StateBadge({ s, status }: { s: ActivitySession; status: Status }) {
  const label = s.hidden ? "details hidden" : idleInTx(s) ? (s.state.includes("aborted") ? "idle in transaction (aborted)" : "idle in transaction") : s.state || s.kind;
  return <span className={`act-badge ${status}`}>{label}</span>;
}

function Row({ s, status, sel, onClick }: { s: ActivitySession; status: Status; sel: boolean; onClick: () => void }) {
  const dur = busyFor(s);
  const longQ = isActive(s) && s.kind === "client" && (s.queryMs ?? 0) >= LONG_QUERY_MS;
  const longTx = idleInTx(s) && (s.xactMs ?? 0) >= LONG_IDLE_TX_MS;
  return (
    <div className={`act-tr${sel ? " sel" : ""}${s.kind !== "client" ? " sys" : ""}`} role="row" aria-selected={sel} onClick={onClick} onDoubleClick={onClick}>
      <span className={`act-dot ${status}`} data-tip={STATUS_LABEL[status] || undefined} role={STATUS_LABEL[status] ? "img" : undefined} aria-label={STATUS_LABEL[status] || undefined} />
      <span className="mono">{s.id}</span>
      <span>
        <StateBadge s={s} status={status} />
        {s.kind !== "client" && <span className="act-kind">{s.kind}</span>}
      </span>
      <span className="trunc">{s.user}</span>
      <span className="trunc">{s.db}</span>
      <span className="trunc dim" data-tip={s.client ? `${s.app || "—"}\n${s.client}` : undefined}>
        {s.app || s.client}
      </span>
      <span className={`right mono${longQ ? " warn" : ""}${isActive(s) ? "" : " dim"}`} data-tip={isActive(s) ? "Running for" : s.hidden ? undefined : "Idle for"}>
        {s.hidden ? "" : isActive(s) ? fmtDur(dur) : dur == null ? "–" : `idle ${fmtDur(dur)}`}
      </span>
      <span className={`right mono${longTx ? " warn" : ""}`}>{s.xactMs == null ? <span className="dim">–</span> : fmtDur(s.xactMs)}</span>
      <span className={`trunc${s.lockWait ? " bad" : " dim"}`}>{s.wait ?? ""}</span>
      <span className={`trunc mono act-sql${s.sqlRunning ? "" : " last"}`} dir="ltr">
        {s.sql ? oneLine(s.sql) : ""}
      </span>
    </div>
  );
}

/* Inspector ------------------------------------------------------------------------------------------------------- */

function Fact({ label, children, tip }: { label: string; children: ReactNode; tip?: string }) {
  return (
    <>
      <dt data-tip={tip}>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

function SessionInspector({ s, gone, snap, g, byId, onSelect, onClose }: { s: ActivitySession; gone: boolean; snap: ActivitySnapshot; g: Graph; byId: Map<string, ActivitySession>; onSelect: (id: string) => void; onClose: () => void }) {
  const status = statusOf(s, g);
  const chain = chainOf(s.id, g);
  const blocking = g.down.get(s.id) ?? [];
  const copy = () => s.sql && void writeClipboard(s.sql).then((ok) => useStore.getState().notify(ok ? "Copied SQL" : "Could not copy. The clipboard is not available."));
  const toEditor = () => {
    if (!s.sql) return;
    useStore.getState().set({ sqlText: s.sql, sqlName: `Session ${s.id}` });
    useStore.getState().openPage({ ws: "sql" }, { reuse: false });
  };
  return (
    <div className="si">
      <div className="si-head">
        <span className={`act-dot ${status}`} role={STATUS_LABEL[status] ? "img" : undefined} aria-label={STATUS_LABEL[status] || undefined} />
        <h2 className="si-title">
          Session <span className="mono">{s.id}</span>
        </h2>
        <StateBadge s={s} status={status} />
        <button className="btn icon si-x" onClick={onClose} aria-label="Close inspector" data-tip="Close">
          <X size={13} />
        </button>
      </div>
      <div className="si-body">
        {gone && <p className="si-note">This session is no longer connected. What is shown is how it was last seen.</p>}
        {s.hidden && <p className="si-note">{snap.notes[0] ?? "This account cannot see this session's details."}</p>}
        <dl className="si-dl">
          <Fact label="User">{s.user || "–"}</Fact>
          <Fact label="Database">{s.db || "–"}</Fact>
          <Fact label="Application">{s.app || "–"}</Fact>
          <Fact label="Client">{s.client ? <span className="mono">{s.client}</span> : "–"}</Fact>
          <Fact label="State">
            {s.state || s.kind}
            {s.kind !== "client" && <span className="dim"> · {s.kind}</span>}
          </Fact>
          {isActive(s) ? (
            <Fact label="Running for" tip="Since the current statement began">
              <span className="mono">{fmtDur(s.queryMs)}</span>
            </Fact>
          ) : (
            <Fact label="Idle for" tip="Since its state last changed">
              <span className="mono">{fmtDur(s.stateMs)}</span>
            </Fact>
          )}
          <Fact label="Transaction" tip="How long its transaction has been open">
            {s.xactMs == null ? <span className="dim">{snap.transactions ? "none open" : "not visible to this account"}</span> : <span className={`mono${idleInTx(s) && s.xactMs >= LONG_IDLE_TX_MS ? " warn" : ""}`}>open {fmtDur(s.xactMs)}</span>}
          </Fact>
          <Fact label="Waiting for">{s.wait ? <span className={s.lockWait ? "bad" : ""}>{s.wait}</span> : <span className="dim">nothing</span>}</Fact>
        </dl>

        {chain.length > 0 && (
          <section className="si-sec">
            <div className="act-h">
              Blocked by <span className="act-hn">{chain.length}</span>
            </div>
            <ol className="si-chain">
              {chain.map(({ wait, depth, root }) => {
                const b = byId.get(wait.blocker);
                return (
                  <li key={`${wait.waiter}>${wait.blocker}`} style={{ marginLeft: depth * 14 }}>
                    <span className="si-why">
                      {wait.waiter === s.id ? "waits" : <>session <span className="mono">{wait.waiter}</span> waits</>} <b>{fmtDur(wait.waitMs)}</b> for {waitText(wait)}
                      {wait.mode && <span className="dim mono"> ({wait.mode})</span>} held by
                    </span>
                    <button className={`si-link${root ? " root" : ""}`} onClick={() => b && onSelect(b.id)} disabled={!b}>
                      <span className="mono">{wait.blocker}</span> {b ? `${b.user}${b.db ? ` · ${b.db}` : ""}` : "not visible to this account"}
                      {b && <StateBadge s={b} status={statusOf(b, g)} />}
                      {root && <span className="si-root">root blocker</span>}
                    </button>
                    {root && b && idleInTx(b) && (
                      <p className="si-hint">
                        It is idle inside a transaction opened {fmtDur(b.xactMs ?? b.stateMs)} ago: until it commits or rolls back, its locks stay held.
                        {b.sql && <> Its last statement: <span className="mono">{oneLine(b.sql).slice(0, 120)}</span></>}
                      </p>
                    )}
                  </li>
                );
              })}
            </ol>
          </section>
        )}
        {blocking.length > 0 && (
          <section className="si-sec">
            <div className="act-h">
              Blocking <span className="act-hn">{blocking.length}</span>
            </div>
            <ul className="si-chain">
              {blocking.map((w) => {
                const b = byId.get(w.waiter);
                return (
                  <li key={w.waiter}>
                    <button className="si-link" onClick={() => b && onSelect(b.id)} disabled={!b}>
                      <span className="mono">{w.waiter}</span> {b ? `${b.user}${b.db ? ` · ${b.db}` : ""}` : "not visible to this account"}
                    </button>
                    <span className="si-why">
                      waiting <b>{fmtDur(w.waitMs)}</b> for {waitText(w)}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <section className="si-sec">
          <div className="act-h">
            {s.sql ? (s.sqlRunning ? "Running statement" : "Last statement") : "SQL"}
            {s.sql && !s.sqlRunning && <span className="act-hn">finished; the session is not running it now</span>}
          </div>
          {s.sql ? (
            <>
              <pre className="si-sql">
                <Toks toks={lexSql(s.sql)} />
              </pre>
              <div className="si-acts">
                <button className="btn" onClick={copy}>
                  <Copy size={12} /> Copy SQL
                </button>
                <button className="btn" onClick={toEditor} data-tip="Opens a new query page with this SQL. Nothing runs until you run it.">
                  <ArrowSquareOut size={12} /> Open in new query
                </button>
              </div>
            </>
          ) : (
            <p className="dim si-none">{s.hidden ? "Not visible to this account." : snap.engine === "mysql" && !snap.locks ? "Not available: last statements need performance_schema." : "No statement to show."}</p>
          )}
        </section>
      </div>
    </div>
  );
}
