import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CaretDown, Copy, MagnifyingGlass, Robot, X } from "@phosphor-icons/react";
import { api, type AiActivity, type AiActivityQuery, type AiStatus } from "../data/api";
import { errorText, serviceLine, useAi, useAiWatch } from "../data/ai";
import { useLive } from "../data/live";
import { clock, dateTime, dayDate, grouped, plural, relative, took } from "../lib/format";
import { copy, useStore } from "../store";
import { EnvBadge } from "../ui/Env";
import { Seg, useSheetEscape } from "../ui/Controls";
import "../styles/ai.css";

const PAGE = 200;
/** The tools Loupe MCP serves (src-tauri/src/mcp/tools.rs), "connect" for a refused connection and "permission" for a change in Settings. */
const TOOLS: readonly (readonly [string, string])[] = [
  ["execute_query", "Query"],
  ["explain_query", "Explain"],
  ["list_tables", "Tables"],
  ["describe_table", "Describe"],
  ["sample_rows", "Sample"],
  ["list_databases", "Databases"],
  ["list_connections", "Connections"],
  ["preview_dashboard_query", "Preview"],
  ["list_dashboards", "Dashboards"],
  ["get_dashboard", "Dashboard"],
  ["create_dashboard", "Create dashboard"],
  ["update_dashboard", "Update dashboard"],
  ["delete_dashboard", "Delete dashboard"],
  ["add_dashboard_widget", "Add widget"],
  ["update_dashboard_widget", "Update widget"],
  ["remove_dashboard_widget", "Remove widget"],
  ["manage_dashboard_variables", "Variables"],
  ["open_in_loupe", "Hand over SQL"],
  ["connect", "Connect"],
  ["permission", "Permission"],
];
// "export" appears only in the live list: a finished export is recorded as execute_query.
const TOOL = Object.fromEntries([...TOOLS, ["export", "Export"]]) as Record<string, string>;
const STATUS: readonly (readonly [AiStatus | "", string])[] = [
  ["", "All"],
  ["ok", "Succeeded"],
  ["error", "Failed"],
  ["blocked", "Blocked"],
  ["cancelled", "Canceled"],
  ["unknown", "Outcome unknown"],
];
const WORD: Record<AiStatus, string> = { ok: "Succeeded", error: "Failed", blocked: "Blocked", cancelled: "Canceled", unknown: "Outcome unknown" };

type Item = { day: string; key: string } | { e: AiActivity };

const oneLine = (sql: string) => sql.trim().split("\n", 1)[0].replace(/\s+/g, " ");
const outcome = (e: AiActivity) => (e.status !== "ok" ? WORD[e.status] : e.rows != null ? plural(e.rows, "row") : e.affected != null ? `${plural(e.affected, "row")} affected` : "");

function dayLabel(at: number) {
  const d = new Date(at);
  const t = new Date();
  const diff = Math.round((new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return dayDate(at);
}

/** Mounted once by the shell; draws the sheet while the store's aiActivityOpen is set (Settings → AI Access, or the palette). */
export function AiActivityHost() {
  const open = useStore((s) => s.aiActivityOpen);
  return open ? <Sheet /> : null;
}

function Sheet() {
  useAiWatch();
  const scrim = useRef<HTMLDivElement>(null);
  const state = useAi((s) => s.state);
  const close = () => useStore.getState().set({ aiActivityOpen: false });
  useSheetEscape(scrim, close);
  const line = state ? serviceLine(state) : null;
  return createPortal(
    <div className="scrim ai-scrim" ref={scrim} onMouseDown={close}>
      <div className="ai-sheet" role="dialog" aria-modal="true" aria-label="AI Activity" onMouseDown={(e) => e.stopPropagation()}>
        <header className="ai-head">
          <span className="ai-title">AI Activity</span>
          {line && (
            <span className={`ai-st ${line.tone}`}>
              <i className="ai-dot" />
              {line.text}
            </span>
          )}
          <button className="btn icon" onClick={close} aria-label="Close AI Activity">
            <X size={14} weight="bold" />
          </button>
        </header>
        <Live />
        <History />
      </div>
    </div>,
    document.body,
  );
}

/* Live: agents connected and statements running now ----------------------------- */
function Live() {
  const { sessions, queries } = useAi((s) => s.live);
  const [err, setErr] = useState<string | null>(null);
  const [, tick] = useState(0);
  const running = queries.length > 0;
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [running]);
  if (!sessions.length && !queries.length) return null;
  const act = async (f: () => Promise<boolean>) => {
    setErr(null);
    try {
      await f();
    } catch (e) {
      setErr(errorText(e));
    }
  };
  const now = Date.now();
  return (
    <section className="ai-live" aria-label="Live">
      <div className="label ai-live-head">
        <i className="ai-dot live" />
        Live
      </div>
      {queries.map((q) => (
        <div key={q.id} className="ai-live-row">
          <span className="ai-who">{q.client}</span>
          <span className="ai-lconn">
            <EnvBadge env={q.environment} short />
            <span className="ai-cn">{q.connName}</span>
          </span>
          <span className="ai-liveop">
            {TOOL[q.tool] ?? q.tool} · <span className="mono">{q.operation}</span>
            {q.write && <span className="ai-tag">write</span>}
          </span>
          <span className="ai-ms mono">{took(Math.max(0, now - q.started))}</span>
          <span className="ai-sql mono">{q.sql ? oneLine(q.sql) : ""}</span>
          <button className="btn outline" aria-label={`Cancel ${q.operation} from ${q.client} on ${q.connName}`} data-tip="Stops this statement. A write rolls back, except MySQL schema changes, which commit by themselves." onClick={() => void act(() => api.aiCancel(q.id))}>
            Cancel
          </button>
        </div>
      ))}
      {sessions.map((s) => (
        <div key={s.id} className="ai-live-row">
          <span className="ai-who">{s.client}</span>
          <span className="ai-sess dim" data-tip="The program that launched Loupe's bridge, as macOS reports it. Any program running as you can start the bridge, so this is a record, not proof.">
            Started by {s.launcher || "an unknown program"} · bridge pid {s.pid} · since {clock(s.started)}
          </span>
          <button className="btn outline" aria-label={`End ${s.client} session started ${clock(s.started)}`} data-tip="Disconnects this agent session and stops its running statements. The agent can reconnect; to block it, revoke it in Settings → AI Access." onClick={() => void act(() => api.aiEndSession(s.id))}>
            End session
          </button>
        </div>
      ))}
      {err && <p className="ai-err" role="alert">{err}</p>}
    </section>
  );
}

/* History ------------------------------------------------------------------------- */
function Select({ value, onChange, all, options, label }: { value: string; onChange: (v: string) => void; all: string; options: readonly (readonly [string, string])[]; label: string }) {
  return (
    <label className="field ai-sel">
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
        <option value="">{all}</option>
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
      <CaretDown size={10} weight="bold" />
    </label>
  );
}

function History() {
  const configs = useLive((s) => s.configs);
  const clients = useAi((s) => s.clients);
  const rev = useAi((s) => s.rev);
  const [search, setSearch] = useState("");
  const [needle, setNeedle] = useState("");
  const [clientId, setClientId] = useState("");
  const [connId, setConnId] = useState("");
  const [tool, setTool] = useState("");
  const [status, setStatus] = useState<AiStatus | "">("");
  const [list, setList] = useState<{ rows: AiActivity[]; done: boolean }>({ rows: [], done: false });
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<number | null>(null);
  const gen = useRef(0);
  const seen = useRef(rev);

  useEffect(() => {
    const t = window.setTimeout(() => setNeedle(search.trim()), 220);
    return () => window.clearTimeout(t);
  }, [search]);

  const query = useMemo<AiActivityQuery>(
    () => ({ ...(needle ? { search: needle } : {}), ...(clientId ? { clientId } : {}), ...(connId ? { connId } : {}), ...(tool ? { tool } : {}), ...(status ? { status } : {}), limit: PAGE }),
    [needle, clientId, connId, tool, status],
  );

  // A new query replaces the list; older answers are dropped by generation.
  useEffect(() => {
    const g = ++gen.current;
    setLoading(true);
    api
      .aiActivity(query)
      .then((page) => {
        if (g !== gen.current) return;
        setList({ rows: page, done: page.length < PAGE });
        setError(null);
      })
      .catch((e) => {
        if (g !== gen.current) return;
        setList({ rows: [], done: true });
        setError(errorText(e));
      })
      .finally(() => g === gen.current && setLoading(false));
  }, [query]);

  // Something changed in the backend (an operation was recorded, entries were cleared): the newest page replaces the top of the list.
  useEffect(() => {
    if (rev === seen.current) return;
    seen.current = rev;
    const g = gen.current;
    api
      .aiActivity(query)
      .then((page) => {
        if (g !== gen.current) return;
        setList((cur) => {
          const fullPage = page.length === PAGE;
          const tail = fullPage ? cur.rows.filter((e) => e.id < page[page.length - 1].id) : [];
          return { rows: [...page, ...tail], done: fullPage ? (tail.length ? cur.done : false) : true };
        });
      })
      .catch(() => undefined);
  }, [rev]);

  const last = list.rows[list.rows.length - 1];
  const loadMore = async () => {
    if (!last || more) return;
    const g = gen.current;
    setMore(true);
    try {
      const page = await api.aiActivity({ ...query, beforeId: last.id });
      if (g === gen.current) setList((cur) => ({ rows: [...cur.rows, ...page], done: page.length < PAGE }));
    } catch (e) {
      if (g === gen.current) setError(errorText(e));
    } finally {
      setMore(false);
    }
  };

  const items = useMemo(() => {
    const out: Item[] = [];
    let day = "";
    for (const e of list.rows) {
      const d = new Date(e.at).toDateString();
      if (d !== day) {
        day = d;
        out.push({ day: dayLabel(e.at), key: d });
      }
      out.push({ e });
    }
    return out;
  }, [list.rows]);

  const clientOpts = useMemo(() => {
    const m = new Map<string, string>(clients.flatMap((c) => (c.clientId ? [[c.clientId, c.label] as const] : [])));
    for (const e of list.rows) if (e.clientId && !m.has(e.clientId)) m.set(e.clientId, e.clientId === "loupe" ? "Loupe (settings changes)" : e.clientName.startsWith("Unverified (") ? e.clientName : `${e.clientName} (revoked)`);
    return [...m];
  }, [clients, list.rows]);
  const connOpts = useMemo(() => {
    const m = new Map<string, string>(configs.map((c) => [c.id, c.name] as const));
    for (const e of list.rows) if (e.connId && !m.has(e.connId)) m.set(e.connId, `${e.connName ?? "Unknown connection"} (deleted)`);
    return [...m];
  }, [configs, list.rows]);

  const entry = list.rows.find((e) => e.id === sel) ?? null;
  const stop = entry?.id ?? list.rows[0]?.id;
  const move = (dir: 1 | -1) => {
    const from = list.rows.findIndex((r) => `ai-${r.id}` === document.activeElement?.id);
    const i = from >= 0 ? from : list.rows.findIndex((r) => r.id === sel);
    const next = list.rows[Math.min(list.rows.length - 1, Math.max(0, i + dir))];
    if (!next) return;
    setSel(next.id);
    const row = document.getElementById(`ai-${next.id}`);
    row?.focus();
    row?.scrollIntoView({ block: "nearest" });
  };

  const filtered = !!(needle || clientId || connId || tool || status);
  return (
    <div className="ai-hist">
      <div className="ai-bar">
        <label className="field ai-search">
          <MagnifyingGlass size={12} weight="bold" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search SQL, connection, message" spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off" aria-label="Search activity" />
        </label>
        <Select value={clientId} onChange={setClientId} all="All agents" options={clientOpts} label="Agent" />
        <Select value={connId} onChange={setConnId} all="All connections" options={connOpts} label="Connection" />
        <Select value={tool} onChange={setTool} all="All tools" options={TOOLS} label="Tool" />
        <Seg label="Status" value={status} options={STATUS} onChange={setStatus} />
        <span className="ai-count dim" role="status">{loading && !list.rows.length ? "" : list.done ? plural(list.rows.length, "operation") : `${grouped(list.rows.length)}+ operations`}</span>
      </div>

      <div className="ai-body">
        <div className="ai-listwrap">
          <div className="ai-cols ai-colhead label">
            <span>Time</span>
            <span>Agent</span>
            <span>Connection</span>
            <span>Tool</span>
            <span>Operation</span>
            <span className="ai-r">Took</span>
            <span className="ai-r">Result</span>
            <span />
            <span>SQL</span>
          </div>
          <div
            className="ai-list"
            role="group"
            aria-label="Recorded operations"
            onKeyDown={(ev) => {
              if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
                ev.preventDefault();
                move(ev.key === "ArrowDown" ? 1 : -1);
              }
            }}
          >
            {items.map((it) =>
              "e" in it ? (
                <button key={it.e.id} id={`ai-${it.e.id}`} className={`ai-cols ai-row${it.e.id === sel ? " on" : ""}`} data-status={it.e.status} tabIndex={it.e.id === stop ? 0 : -1} aria-current={it.e.id === sel ? "true" : undefined} onClick={() => setSel(it.e.id)}>
                  <span className="ai-time mono" data-tip={`${dateTime(it.e.at)}\n${relative(it.e.at)}`}>
                    {clock(it.e.at)}
                  </span>
                  <span className="ai-cell">{it.e.clientName}</span>
                  <span className="ai-lconn">
                    <EnvBadge env={it.e.environment} short />
                    <span className="ai-cn">{it.e.connName ?? "—"}</span>
                  </span>
                  <span className="ai-cell">{TOOL[it.e.tool] ?? it.e.tool}</span>
                  <span className="ai-op mono">{it.e.operation}</span>
                  <span className="ai-r ai-ms mono">{took(it.e.ms)}</span>
                  <span className="ai-r ai-ms ai-res mono" aria-hidden={it.e.status === "ok" ? undefined : true}>{outcome(it.e)}</span>
                  <span className="ai-sd" data-status={it.e.status} role="img" aria-label={WORD[it.e.status]} data-tip={WORD[it.e.status]} />
                  <span className="ai-sql mono">{it.e.sql ? oneLine(it.e.sql) : ""}</span>
                </button>
              ) : (
                <div key={it.key} className="ai-day label">
                  {it.day}
                </div>
              ),
            )}
            {!list.rows.length && (
              <div className="ai-blank">
                <Robot size={22} />
                {error ? <p className="ai-err" role="alert">{error}</p> : loading ? <p>Loading…</p> : filtered ? <p>No operations match these filters.</p> : <p>No agent operations yet. Anything agents run through Loupe MCP, and each change to access in Settings, is recorded here.</p>}
              </div>
            )}
            {!list.done && list.rows.length > 0 && (
              <div className="ai-more">
                <button className="btn outline" disabled={more} onClick={() => void loadMore()}>
                  {more ? "Loading…" : "Load more"}
                </button>
              </div>
            )}
          </div>
        </div>

        <aside className="ai-detail selectable">
          {entry ? (
            <Detail e={entry} />
          ) : (
            <div className="ai-blank">
              <p>Select an operation to read it in full.</p>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

/** One operation in full. The SQL is text in a <pre>: it is read here, never run and never rendered as markup. */
function Detail({ e }: { e: AiActivity }) {
  return (
    <div className="ai-d">
      <div className="ai-dh">
        <span className="ai-status" data-status={e.status}>
          {WORD[e.status]}
        </span>
        <span className="ai-op mono">{e.operation}</span>
      </div>
      {e.sql && (
        <div className="ai-acts">
          <button className="btn outline" onClick={() => copy(e.sql ?? "", "Copied SQL")}>
            <Copy size={13} />
            Copy SQL
          </button>
        </div>
      )}
      <dl className="ai-facts">
        <dt>When</dt>
        <dd>
          {dateTime(e.at)} <span className="dim">{relative(e.at)}</span>
        </dd>
        <dt>Agent</dt>
        <dd>{e.clientName}</dd>
        {e.launcher && (
          <>
            <dt data-tip="The program that launched Loupe's bridge, as macOS reports it. Any program running as you can start the bridge, so this is a record, not proof.">Started by</dt>
            <dd className="mono">{e.launcher}</dd>
          </>
        )}
        <dt>Connection</dt>
        <dd>
          {e.connName ? (
            <>
              <EnvBadge env={e.environment} /> {e.connName}
            </>
          ) : (
            <span className="dim">None</span>
          )}
        </dd>
        <dt>Tool</dt>
        <dd>
          {TOOL[e.tool] ?? e.tool} {(TOOL[e.tool] ?? e.tool).toLowerCase() !== e.tool && <span className="dim mono">{e.tool}</span>}
        </dd>
        <dt>Took</dt>
        <dd className="mono">{took(e.ms)}</dd>
        {e.rows != null && (
          <>
            <dt>Rows</dt>
            <dd className="mono">{grouped(e.rows)}</dd>
          </>
        )}
        {e.affected != null && (
          <>
            <dt>Rows affected</dt>
            <dd className="mono">{grouped(e.affected)}</dd>
          </>
        )}
      </dl>
      {e.message && (
        <div className="ai-msg" data-status={e.status}>
          {e.message}
        </div>
      )}
      {e.sql && (
        <>
          <div className="label">SQL</div>
          <pre className="ai-sqlbox">{e.sql}</pre>
        </>
      )}
    </div>
  );
}
