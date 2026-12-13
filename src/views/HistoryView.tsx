import { useEffect, useMemo, useRef, useState } from "react";
import { CaretDown, Check, ClockCounterClockwise, Copy, MagnifyingGlass } from "@phosphor-icons/react";
import { api, INTERNAL_ORIGINS, isDbError, type HistoryEntry, type HistoryQuery, type QueryOrigin, type ScriptFate, type ScriptRecord, type ScriptRunHead } from "../data/api";
import { useLive } from "../data/live";
import { settings } from "../data/settings";
import { openConnectionTab } from "../data/tabs";
import { clock, dateTime, dateTimeShort, dayDate, grouped, plural, relative, took } from "../lib/format";
import { copy, useStore } from "../store";
import { EnvBadge } from "../ui/Env";
import { Popover, usePop } from "../ui/Popover";
import "../styles/history.css";

const PAGE = 200;
const USER: [QueryOrigin, string][] = [
  ["query", "Query"],
  ["write", "Write"],
  ["browse", "Browse"],
  ["filter", "Filter"],
  ["count", "Count"],
  ["edit", "Edit"],
  ["export", "Export"],
  ["timeline", "Timeline"],
  ["explore", "Explore"],
];
const OWN: [QueryOrigin, string][] = [
  ["record", "Record load"],
  ["titles", "Display names"],
  ["references", "References"],
  ["introspection", "Schema"],
  ["connect", "Connect"],
  ["validate", "Filter check"],
  ["dashboard", "Dashboard"],
];
const LABEL = Object.fromEntries([...USER, ...OWN]) as Record<QueryOrigin, string>;

type Item = { day: string; key: string } | { e: HistoryEntry };

const firstLine = (sql: string) => sql.trim().split("\n", 1)[0].replace(/\s+/g, " ");
/** An entry whose result Loupe does not know: a COMMIT sent without an answer ("Outcome unknown: …", tx.rs) or a script statement without one ("No answer: …", script.rs). It is never shown as a plain failure: the change may have happened. */
const unsure = (e: HistoryEntry) => (e.ok ? null : e.error?.startsWith("Outcome unknown:") ? "Outcome unknown" : e.error?.startsWith("No answer:") ? "No answer" : null);
const outcome = (e: HistoryEntry) => (!e.ok ? (unsure(e) ?? "Failed").toLowerCase() : e.rows != null ? plural(e.rows, "row") : e.affected != null ? `${grouped(e.affected)} changed` : "");

function dayLabel(at: number) {
  const d = new Date(at);
  const t = new Date();
  const diff = Math.round((new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return dayDate(at);
}

export function HistoryView() {
  const [mode, setMode] = useState<"statements" | "scripts">("statements");
  const configs = useLive((s) => s.configs);
  const [search, setSearch] = useState("");
  const [needle, setNeedle] = useState("");
  const [connId, setConnId] = useState<string | null>(null);
  const [origins, setOrigins] = useState<QueryOrigin[]>([]);
  const [status, setStatus] = useState<"ok" | "error" | null>(null);
  const [internal, setInternal] = useState(() => settings().historyShowInternal);
  const [rows, setRows] = useState<HistoryEntry[]>([]);
  const [done, setDone] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<number | null>(null);
  const gen = useRef(0);
  const paging = useRef(false);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const pop = usePop();

  useEffect(() => {
    const t = window.setTimeout(() => setNeedle(search.trim()), 220);
    return () => window.clearTimeout(t);
  }, [search]);

  const query = useMemo<HistoryQuery>(() => ({ search: needle || null, connId, origins: origins.length ? origins : null, status, includeInternal: internal, limit: PAGE }), [needle, connId, origins, status, internal]);

  // A new query replaces the list; older answers are dropped by generation.
  useEffect(() => {
    const g = ++gen.current;
    setLoading(true);
    api
      .historyList(query)
      .then((page) => {
        if (g !== gen.current) return;
        setRows(page);
        setDone(page.length < PAGE);
        setError(null);
      })
      .catch((e) => {
        if (g !== gen.current) return;
        setRows([]);
        setDone(true);
        setError(isDbError(e) ? e.message : String(e));
      })
      .finally(() => g === gen.current && setLoading(false));
  }, [query]);

  // Statements run elsewhere in the app appear on their own: on focus, and every few seconds while visible.
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      const g = gen.current;
      api
        .historyList(query)
        .then((page) => {
          if (g !== gen.current) return;
          const top = rowsRef.current[0]?.id ?? 0;
          const fresh = page.filter((e) => e.id > top);
          if (fresh.length) setRows((r) => [...fresh, ...r]);
        })
        .catch(() => undefined);
    };
    const timer = window.setInterval(tick, 3000);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, [query]);

  const onScroll = (ev: React.UIEvent<HTMLDivElement>) => {
    const el = ev.currentTarget;
    const last = rowsRef.current[rowsRef.current.length - 1];
    if (done || paging.current || !last || el.scrollTop + el.clientHeight < el.scrollHeight - 600) return;
    paging.current = true;
    const g = gen.current;
    api
      .historyList({ ...query, beforeId: last.id })
      .then((page) => {
        if (g !== gen.current) return;
        setRows((r) => [...r, ...page]);
        setDone(page.length < PAGE);
      })
      .catch(() => setDone(true))
      .finally(() => (paging.current = false));
  };

  const items = useMemo(() => {
    const out: Item[] = [];
    let day = "";
    for (const e of rows) {
      const d = new Date(e.at).toDateString();
      if (d !== day) {
        day = d;
        out.push({ day: dayLabel(e.at), key: d });
      }
      out.push({ e });
    }
    return out;
  }, [rows]);

  const conns = useMemo(() => {
    const known = new Map(configs.map((c) => [c.id, c.name]));
    for (const e of rows) if (!known.has(e.connId)) known.set(e.connId, `${e.connName} (removed)`);
    return [...known];
  }, [configs, rows]);

  const entry = rows.find((e) => e.id === sel) ?? null;
  const move = (dir: 1 | -1) => {
    const i = rows.findIndex((r) => r.id === sel);
    const next = rows[Math.min(rows.length - 1, Math.max(0, i + dir))];
    if (!next) return;
    setSel(next.id);
    document.getElementById(`hv-${next.id}`)?.scrollIntoView({ block: "nearest" });
  };
  const toggle = (o: QueryOrigin) => setOrigins((cur) => (cur.includes(o) ? cur.filter((x) => x !== o) : [...cur, o]));
  const openInEditor = async (e: HistoryEntry) => {
    if (!(await openConnectionTab(e.connId))) return; // the connection was removed
    useStore.getState().set({ sqlText: e.sql });
    useStore.getState().openPage({ ws: "sql" }, { reuse: false });
  };

  const filtered = !!(needle || connId || origins.length || status);
  return (
    <div className="hv">
      <div className="hv-bar">
        <span className="hv-title">History</span>
        <div className="seg" role="radiogroup" aria-label="Show">
          {([["statements", "Statements"], ["scripts", "Script runs"]] as const).map(([v, text]) => (
            <button key={v} role="radio" aria-checked={mode === v} className={mode === v ? "on" : ""} onClick={() => setMode(v)}>
              {text}
            </button>
          ))}
        </div>
        <label className="field hv-search">
          <MagnifyingGlass size={12} weight="bold" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={mode === "scripts" ? "Search statements" : "Search SQL"} spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off" aria-label="Search history" />
        </label>
        <label className="field hv-sel">
          <select value={connId ?? ""} onChange={(e) => setConnId(e.target.value || null)} aria-label="Connection">
            <option value="">All connections</option>
            {conns.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <CaretDown size={10} weight="bold" />
        </label>
        {mode === "statements" && (
          <>
            <button className={`btn outline${origins.length ? " on" : ""}`} onClick={pop.open}>
              {origins.length ? `${origins.length} ${origins.length === 1 ? "origin" : "origins"}` : "All origins"}
              <CaretDown size={10} weight="bold" />
            </button>
            {pop.at && (
              <Popover at={pop.at} onClose={pop.close} width={230}>
                <div className="head label">Your statements</div>
                {USER.map(([o, text]) => (
                  <button key={o} className="item" onClick={() => toggle(o)}>
                    <span className={`hv-chk${origins.includes(o) ? " on" : ""}`}>{origins.includes(o) && <Check size={9} weight="bold" />}</span>
                    {text}
                  </button>
                ))}
                {internal && (
                  <>
                    <hr />
                    <div className="head label">Internal reads</div>
                    {OWN.map(([o, text]) => (
                      <button key={o} className="item" onClick={() => toggle(o)}>
                        <span className={`hv-chk${origins.includes(o) ? " on" : ""}`}>{origins.includes(o) && <Check size={9} weight="bold" />}</span>
                        {text}
                      </button>
                    ))}
                  </>
                )}
                {origins.length > 0 && (
                  <>
                    <hr />
                    <button className="item" onClick={() => setOrigins([])}>
                      Show all origins
                    </button>
                  </>
                )}
              </Popover>
            )}
            <div className="seg" role="radiogroup" aria-label="Status">
              {([[null, "All"], ["ok", "Succeeded"], ["error", "Failed"]] as const).map(([v, text]) => (
                <button key={text} role="radio" aria-checked={status === v} className={status === v ? "on" : ""} onClick={() => setStatus(v)}>
                  {text}
                </button>
              ))}
            </div>
            <label className="toggle" data-tip="Include the reads made to draw schemas, names and records">
              <input
                type="checkbox"
                checked={internal}
                onChange={(e) => {
                  setInternal(e.target.checked);
                  if (!e.target.checked) setOrigins((cur) => cur.filter((o) => !INTERNAL_ORIGINS.includes(o)));
                }}
              />
              <span className="tg">{internal && <Check size={9} weight="bold" />}</span>
              Internal reads
            </label>
            <span className="hv-count dim">{loading && !rows.length ? "" : `${grouped(rows.length)}${done ? "" : "+"} ${rows.length === 1 && done ? "statement" : "statements"}`}</span>
          </>
        )}
      </div>

      {mode === "scripts" ? (
        <ScriptRuns needle={needle} connId={connId} />
      ) : (
        <div className="hv-body">
          <div className="hv-listwrap">
            <div className="hv-cols hv-head label">
              <span>Time</span>
              <span>Connection</span>
              <span>Origin</span>
              <span className="hv-ms">Took</span>
              <span className="hv-n">Result</span>
              <span />
              <span>SQL</span>
            </div>
            <div
              className="hv-list"
              tabIndex={0}
              onScroll={onScroll}
              onKeyDown={(ev) => {
                if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
                  ev.preventDefault();
                  move(ev.key === "ArrowDown" ? 1 : -1);
                }
              }}
            >
              {items.map((it) =>
                "e" in it ? (
                  <button
                    key={it.e.id}
                    id={`hv-${it.e.id}`}
                    className={`hv-cols hv-row${it.e.internal ? " internal" : ""}${it.e.ok ? "" : " failed"}${it.e.id === sel ? " on" : ""}`}
                    onClick={() => setSel(it.e.id)}
                    onDoubleClick={() => openInEditor(it.e)}
                  >
                    <span className="hv-time mono" data-tip={`${dateTime(it.e.at)}\n${relative(it.e.at)}`}>
                      {clock(it.e.at)}
                    </span>
                    <span className="hv-conn">
                      <EnvBadge env={it.e.environment} short />
                      <span className="hv-cn">{it.e.connName}</span>
                    </span>
                    <span className={`hv-origin${it.e.internal ? " int" : ""}`}>{it.e.internal ? `internal · ${LABEL[it.e.origin] ?? it.e.origin}` : (LABEL[it.e.origin] ?? it.e.origin)}</span>
                    <span className="hv-ms mono">{took(it.e.ms)}</span>
                    <span className="hv-n mono">{outcome(it.e)}</span>
                    <span className={`hv-dot ${it.e.ok ? "ok" : unsure(it.e) ? "warn" : "bad"}`} role="img" aria-label={it.e.ok ? "Succeeded" : (unsure(it.e) ?? "Failed")} data-tip={it.e.ok ? "Succeeded" : (it.e.error ?? "Failed")} />
                    <span className="hv-sql mono">{firstLine(it.e.sql)}</span>
                  </button>
                ) : (
                  <div key={it.key} className="hv-day label">
                    {it.day}
                  </div>
                ),
              )}
              {!rows.length && (
                <div className="hv-empty">
                  <ClockCounterClockwise size={22} />
                  {error ? (
                    <p className="hv-fail">{error}</p>
                  ) : loading ? (
                    <p>Loading…</p>
                  ) : filtered ? (
                    <p>No statements match these filters.</p>
                  ) : (
                    <p>Statements you run, and the ones run for you, show up here.</p>
                  )}
                </div>
              )}
            </div>
          </div>

          <aside className="hv-detail selectable">
            {entry ? (
              <Detail e={entry} canOpen={configs.some((c) => c.id === entry.connId)} onOpen={() => openInEditor(entry)} />
            ) : (
              <div className="hv-empty">
                <p>Select a statement to read it in full.</p>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

type RunState = ScriptRunHead["outcome"];
const runState = (r: ScriptRecord): RunState =>
  r.state === "interrupted" ? "interrupted" : r.steps.some((s) => s.status === "unknown" || s.fate === "unknown") ? "unknown" : r.steps.some((s) => s.status === "failed" || s.status === "cancelled") ? "bad" : "ok";
const RUN_TEXT: Record<RunState, string> = { ok: "Ran", bad: "Stopped", unknown: "Outcome unknown", interrupted: "Interrupted" };
/** Runs listed at first, and added each time the list is scrolled to its end. */
const RUNS_PAGE = 50;
const STEP_TEXT: Record<ScriptRecord["steps"][number]["status"], string> = { ok: "Ran", failed: "Failed", cancelled: "Canceled", unknown: "No answer", skipped: "Not run", pending: "Not run", running: "Running" };
const STEP_DOT: Record<ScriptRecord["steps"][number]["status"], string> = { ok: "ok", failed: "bad", cancelled: "bad", unknown: "warn", skipped: "off", pending: "off", running: "warn" };
const FATE: Record<ScriptFate, string> = { pending: "in transaction", committed: "committed", rolledBack: "rolled back", unknown: "outcome unknown" };

/** Script runs (src-tauri/src/script.rs History): SQL run as written, then the Migration Runner's of Loupe 0.14, newest first.
 *  The list holds each run's facts only; the selected run is read whole. */
function ScriptRuns({ needle, connId }: { needle: string; connId: string | null }) {
  const configs = useLive((s) => s.configs);
  const [runs, setRuns] = useState<ScriptRunHead[] | null>(null);
  const [limit, setLimit] = useState(RUNS_PAGE);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [run, setRun] = useState<ScriptRecord | null>(null);
  const gen = useRef(0);
  useEffect(() => setLimit(RUNS_PAGE), [needle, connId]);
  // A run in progress elsewhere updates on its own: on focus, and every few seconds while visible. Answers to an
  // earlier filter are dropped.
  useEffect(() => {
    const g = ++gen.current;
    const load = () => {
      if (document.visibilityState !== "visible") return;
      api.scriptRuns(connId, needle, limit).then(
        (r) => g === gen.current && (setRuns(r), setError(null)),
        (e) => g === gen.current && setError(isDbError(e) ? e.message : String(e)),
      );
    };
    const soon = window.setTimeout(load, needle ? 150 : 0);
    const timer = window.setInterval(load, 5000);
    window.addEventListener("focus", load);
    return () => {
      window.clearTimeout(soon);
      window.clearInterval(timer);
      window.removeEventListener("focus", load);
    };
  }, [connId, needle, limit]);
  const head = runs?.find((r) => r.id === sel) ?? null;
  // The selected run, read again while it runs or when it ends.
  useEffect(() => {
    if (!head) return setRun(null);
    let live = true;
    api.scriptRunRecord(head.id).then((r) => live && setRun(r), () => undefined);
    return () => {
      live = false;
    };
  }, [head?.id, head?.state, head?.finishedAt, head?.state === "running" && runs]);
  // More runs are read when the list is scrolled near its end, or when it does not fill its pane (a tall window).
  const list = useRef<HTMLDivElement>(null);
  const more = (el: HTMLDivElement | null) => {
    if (el && runs && runs.length >= limit && el.scrollTop + el.clientHeight >= el.scrollHeight - 300) setLimit(limit + RUNS_PAGE);
  };
  useEffect(() => more(list.current), [runs]);
  return (
    <div className="hv-body">
      <div className="hv-listwrap">
        <div className="hv-cols hv-runs hv-head label">
          <span>Started</span>
          <span>Connection</span>
          <span>Type</span>
          <span className="hv-ms">Took</span>
          <span className="hv-n">Statements</span>
          <span />
          <span>Outcome</span>
        </div>
        <div className="hv-list" tabIndex={0} ref={list} onScroll={(e) => more(e.currentTarget)}>
          {(runs ?? []).map((r) => {
            const st = r.outcome;
            return (
              <button key={r.id} className={`hv-cols hv-runs hv-row${st === "ok" ? "" : " failed"}${r.id === sel ? " on" : ""}`} onClick={() => setSel(r.id)}>
                <span className="hv-time mono" data-tip={`${dateTime(r.startedAt)}\n${relative(r.startedAt)}`}>
                  {dateTimeShort(r.startedAt)}
                </span>
                <span className="hv-conn">
                  <EnvBadge env={r.environment} short />
                  <span className="hv-cn">{r.connName}</span>
                </span>
                <span className="hv-origin">{r.kind === "migration" ? "Migration Runner" : "As written"}</span>
                <span className="hv-ms mono">{r.finishedAt ? took(r.finishedAt - r.startedAt) : ""}</span>
                <span className="hv-n mono">{grouped(r.count)}</span>
                <span className={`hv-dot ${st === "ok" ? "ok" : st === "bad" ? "bad" : "warn"}`} role="img" aria-label={RUN_TEXT[st]} data-tip={RUN_TEXT[st]} />
                <span className="hv-sql">{r.summary || "Running…"}</span>
              </button>
            );
          })}
          {!runs?.length && (
            <div className="hv-empty">
              <ClockCounterClockwise size={22} />
              {error ? <p className="hv-fail">{error}</p> : !runs ? <p>Loading…</p> : needle || connId ? <p>No script runs match these filters.</p> : <p>SQL that runs as written, with its own commits, shows up here, with what each statement did.</p>}
            </div>
          )}
        </div>
      </div>
      <aside className="hv-detail selectable">
        {run && run.id === sel ? (
          <RunDetail r={run} removed={!configs.some((c) => c.id === run.connId)} />
        ) : (
          <div className="hv-empty">
            <p>{head ? "Loading…" : "Select a run to read what each statement did."}</p>
          </div>
        )}
      </aside>
    </div>
  );
}

function RunDetail({ r, removed }: { r: ScriptRecord; removed: boolean }) {
  const st = runState(r);
  return (
    <div className="hv-d">
      <div className="hv-dh">
        <span className={`hv-status ${st === "ok" ? "ok" : "bad"}`}>{RUN_TEXT[st]}</span>
        <span className="hv-origin">{r.kind === "migration" ? "Migration Runner (Loupe 0.14)" : "Ran as written"}</span>
      </div>
      <p className="hv-summary">{r.summary || "Running…"}</p>
      <dl className="hv-facts">
        <dt>Started</dt>
        <dd>
          {dateTime(r.startedAt)} <span className="dim">{relative(r.startedAt)}</span>
        </dd>
        <dt>Connection</dt>
        <dd>
          <EnvBadge env={r.environment} /> {r.connName}
          <span className="dim">
            {" "}
            · {r.engine === "postgres" ? "PostgreSQL" : "MySQL"}
            {removed && " · removed"}
          </span>
        </dd>
        <dt>{r.targets.length > 1 ? "Databases" : "Database"}</dt>
        <dd className="mono">{r.targets.join(", ") || r.database || "none selected"}</dd>
        {r.finishedAt != null && (
          <>
            <dt>Took</dt>
            <dd className="mono">{took(r.finishedAt - r.startedAt)}</dd>
          </>
        )}
      </dl>
      <div className="label">
        Statements <span className="dim">{grouped(r.steps.length)} · values not kept</span>
      </div>
      <ol className="hv-steps">
        {r.steps.map((s) => (
          <li key={s.n}>
            <div className="hv-step">
              <span className="hv-sn mono">{s.n}</span>
              <span className={`hv-dot ${STEP_DOT[s.status]}`} />
              <span className="hv-st">
                {STEP_TEXT[s.status]}
                {s.fate && <span className={`hv-fate ${s.fate}`}> · {FATE[s.fate]}</span>}
              </span>
              {s.ms != null && <span className="hv-sms mono dim">{took(s.ms)}</span>}
            </div>
            <code className="hv-shape mono">{s.shape}</code>
            {s.error ? (
              <div className="hv-err">
                {s.error}
                {s.code && <span className="dim"> ({s.code})</span>}
              </div>
            ) : (
              s.note && <div className="hv-snote dim">{s.note}</div>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Detail({ e, canOpen, onOpen }: { e: HistoryEntry; canOpen: boolean; onOpen: () => void }) {
  return (
    <div className="hv-d">
      <div className="hv-dh">
        <span className={`hv-status ${e.ok ? "ok" : unsure(e) ? "warn" : "bad"}`}>{e.ok ? "Succeeded" : (unsure(e) ?? "Failed")}</span>
        <span className={`hv-origin${e.internal ? " int" : ""}`}>{e.internal ? `internal · ${LABEL[e.origin] ?? e.origin}` : (LABEL[e.origin] ?? e.origin)}</span>
      </div>
      <div className="hv-acts">
        <button className="btn outline" onClick={() => copy(e.sql, "Copied SQL")}>
          <Copy size={13} />
          Copy SQL
        </button>
        <button className="btn primary" disabled={!canOpen} onClick={onOpen} data-tip={canOpen ? undefined : "This connection has been removed"}>
          Open in new query page
        </button>
      </div>
      <dl className="hv-facts">
        <dt>When</dt>
        <dd>
          {dateTime(e.at)} <span className="dim">{relative(e.at)}</span>
        </dd>
        <dt>Connection</dt>
        <dd>
          <EnvBadge env={e.environment} /> {e.connName}
          <span className="dim">
            {" "}
            · {e.database} · {e.engine === "postgres" ? "PostgreSQL" : "MySQL"}
          </span>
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
            <dt>Changed</dt>
            <dd className="mono">{grouped(e.affected)}</dd>
          </>
        )}
      </dl>
      {!e.ok && e.error && (
        <div className="hv-err">
          {e.error}
          {e.errorCode && <span className="dim"> ({e.errorCode})</span>}
        </div>
      )}
      <div className="label">SQL</div>
      <pre className="hv-sqlbox">{e.sql}</pre>
      {e.params && e.params.length > 0 && (
        <>
          <div className="label">Parameters</div>
          <div className="hv-params mono">
            {e.params.map((p, i) => (
              <div key={i}>
                <span className="dim">{i + 1}</span>
                {p === null ? <span className="dim">NULL</span> : typeof p === "string" ? p : JSON.stringify(p)}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
