import { Fragment, useEffect, useMemo, useState } from "react";
import { MagnifyingGlass } from "@phosphor-icons/react";
import { api, type AiClient, type AiLimits, type AiPermission, type AiState, type ConnConfig } from "../data/api";
import { errorText, serviceLine, useAi, useAiWatch } from "../data/ai";
import { useLive } from "../data/live";
import { grouped, plural } from "../lib/format";
import { useStore, writeClipboard } from "../store";
import { EnvBadge } from "../ui/Env";
import { Row, Seg, Switch } from "../ui/Controls";
import { EngineMark } from "./Titlebar";
import "../styles/ai.css";

/** Settings → AI Access: the service, what agents may reach, which agents are set up, their limits and their activity. */
export function AiAccess() {
  useAiWatch();
  const state = useAi((s) => s.state);
  const error = useAi((s) => s.error);
  if (!state) return <p className="ai-note">{error ? error.message : "Loading…"}</p>;
  return (
    <>
      <Service state={state} />
      <Connections state={state} />
      <Agents />
      <Limits state={state} />
      <ActivitySettings state={state} />
      <p className="ai-fine">
        Read-only is enforced by checking each statement and running it in a read-only transaction. A function can still have side effects, so for the strongest protection give agents a database user that can only read. Read &amp; write asks you to authenticate and ends when Loupe quits. Any program running as you can use this access while Loupe is open, as it could start an agent itself. Loupe cannot control what an agent does with a terminal or with credentials it finds elsewhere. Someone who has your Keychain password and runs code as you could also let agents read a connection you left Disabled.
      </p>
    </>
  );
}

/* Service --------------------------------------------------------------------- */
function Service({ state }: { state: AiState }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const line = serviceLine(state);
  const toggle = async (on: boolean) => {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      useAi.getState().put({ state: await api.aiSetEnabled(on) });
    } catch (e) {
      // Turning it on is saved even when the socket could not open; read the real state back.
      setErr(errorText(e));
      void useAi.getState().load();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ai-svc">
      <div className="ai-svc-top">
        <div className="st-lab">
          <div className="st-name">Loupe MCP</div>
          <div className="st-hint">Lets coding agents use the databases you enable below, only while Loupe is open. Any program running as you can use that access too.</div>
        </div>
        <Switch label="Loupe MCP" on={state.enabled} onChange={(v) => void toggle(v)} />
      </div>
      <div className="ai-svc-foot">
        <span className={`ai-st ${line.tone}`}>
          <i className="ai-dot" />
          {line.text}
        </span>
        <button className="btn outline" onClick={() => useStore.getState().set({ aiActivityOpen: true })}>
          Show AI Activity
        </button>
      </div>
      {line.detail && <p className="ai-err">{line.detail}</p>}
      {err && <p className="ai-err" role="alert">{err}</p>}
      {state.notice && <p className="ai-err">{state.notice}</p>}
    </div>
  );
}

/* Connections ----------------------------------------------------------------- */
const PERMS: readonly (readonly [AiPermission, string])[] = [
  ["off", "Disabled"],
  ["read", "Read-only"],
  ["write", "Read & write"],
];
const LOCKED: readonly AiPermission[] = ["write"];
const NONE: readonly AiPermission[] = [];
const ALL: readonly AiPermission[] = ["off", "read", "write"];
/** The backend refuses Read & write on a Production connection that has not turned on “Let coding agents write here”. */
const locked = (c: ConnConfig) => c.environment === "production" && !c.allowWrite;

function Connections({ state }: { state: AiState }) {
  const configs = useLive((s) => s.configs);
  const [q, setQ] = useState("");
  const [err, setErr] = useState<{ id: string; text: string } | null>(null);
  // Read & write lets agents commit changes without asking, so it is granted only after this confirmation.
  const [ask, setAsk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const perm = (id: string): AiPermission => state.permissions[id] ?? "off";
  const reach = configs.filter((c) => perm(c.id) !== "off").length;
  const write = configs.filter((c) => perm(c.id) === "write").length;
  const shown = useMemo(() => {
    const n = q.trim().toLowerCase();
    return n ? configs.filter((c) => c.name.toLowerCase().includes(n)) : configs;
  }, [configs, q]);
  const choose = async (c: ConnConfig, p: AiPermission, confirmed = false) => {
    if (busy || p === perm(c.id)) return;
    if (p === "write" && !confirmed) return setAsk(c.id);
    setAsk(null);
    setErr(null);
    setBusy(true);
    try {
      await api.aiSetPermission(c.id, p);
    } catch (e) {
      setErr({ id: c.id, text: errorText(e) });
    } finally {
      // Always show what the backend now holds, never an answer that a later change may already have replaced.
      await useAi.getState().load();
      setBusy(false);
    }
  };
  return (
    <>
      <div className="st-sub">Connections</div>
      <p className="ai-note">
        Agents see only the connections you enable. Read-only allows reads, inside read-only transactions. Read &amp; write also lets agents commit changes as they make them, with no confirmation; schema changes are allowed outside Production only. Granting Read &amp; write asks you to authenticate and lasts until Loupe quits. Changes apply at once, to connected agents too.
      </p>
      <div className="ai-summary">
        {configs.length === 0
          ? "No saved connections yet."
          : `${reach} of ${plural(configs.length, "connection")} ${state.enabled ? "available to agents" : "enabled"}${write ? ` · ${write} with Read & write` : ""}${state.enabled ? "" : " · agents cannot reach any while Loupe MCP is off"}`}
      </div>
      {configs.length > 8 && (
        <label className="field ai-search">
          <MagnifyingGlass size={12} weight="bold" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search connections" aria-label="Search connections" spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off" />
        </label>
      )}
      {configs.length > 0 && (
        <div className="ai-conns" role="list">
          {shown.map((c) => {
            const p = perm(c.id);
            return (
              <div key={c.id} className="ai-conn" role="listitem" data-perm={p}>
                <div className="ai-conn-id">
                  <EngineMark engine={c.engine} />
                  <span className="ai-conn-name">{c.name}</span>
                  <EnvBadge env={c.environment} />
                </div>
                <Seg className="ai-perm" label={`Agent access to ${c.name}`} value={p} options={PERMS} disabled={busy ? ALL : locked(c) ? LOCKED : NONE} describedBy={locked(c) ? `ai-lock-${c.id}` : undefined} onChange={(v) => void choose(c, v)} />
                {ask === c.id && (
                  <div className="st-actions ai-confirm">
                    <span className="cs-confirm">
                      {c.environment === "production"
                        ? `Allow Read & write on ${c.name}, a Production connection? Agents can commit data changes such as INSERT, UPDATE and DELETE without asking, until Loupe quits. Schema changes stay unavailable on Production. Any program running as you can use this access while Loupe is open. macOS will ask you to authenticate.`
                        : `Allow Read & write on ${c.name}? Agents can commit data changes such as INSERT, UPDATE and DELETE, and schema changes such as CREATE, ALTER, DROP and TRUNCATE, without asking, until Loupe quits. Any program running as you can use this access while Loupe is open. macOS will ask you to authenticate.`}
                    </span>
                    <button className="btn" onClick={() => setAsk(null)}>
                      Cancel
                    </button>
                    <button className="btn outline cs-danger" onClick={() => void choose(c, "write", true)}>
                      Allow Read &amp; write
                    </button>
                  </div>
                )}
                {locked(c) && (
                  <p className="ai-note" id={`ai-lock-${c.id}`}>
                    Read &amp; write needs “Let coding agents write here” in this connection's settings first.
                  </p>
                )}
                {err?.id === c.id && <p className="ai-err" role="alert">{err.text}</p>}
              </div>
            );
          })}
          {shown.length === 0 && <div className="ai-conn-none">No connection matches.</div>}
        </div>
      )}
      {configs.some(locked) && <p className="ai-fine">Read &amp; write is unavailable on Production connections until you turn on “Let coding agents write here” in their settings.</p>}
      <Dashboards state={state} />
      <Exports state={state} />
    </>
  );
}

/** Dashboards are definitions, not data: editing them is its own permission, and never lets a query write. */
function Dashboards({ state }: { state: AiState }) {
  const [err, setErr] = useState<string | null>(null);
  const set = async (on: boolean) => {
    setErr(null);
    try {
      useAi.getState().put({ state: await api.aiSetDashboards(on) });
    } catch (e) {
      setErr(errorText(e));
      void useAi.getState().load();
    }
  };
  return (
    <>
      <Row label="Allow agents to manage dashboards" hint="Agents may create, change and delete dashboards on the connections enabled above, Read-only ones included. Their queries run when you open a dashboard and still only read; saving one never runs it. Every change shows in AI Activity.">
        <Switch label="Allow agents to manage dashboards" on={state.dashboards} onChange={(v) => void set(v)} />
      </Row>
      {err && <p className="ai-err" role="alert">{err}</p>}
    </>
  );
}

/** Exports put whole results in files on this Mac: their own permission, and Production's apart from it. */
function Exports({ state }: { state: AiState }) {
  const [err, setErr] = useState<string | null>(null);
  const set = async (on: boolean, production: boolean) => {
    setErr(null);
    try {
      useAi.getState().put({ state: await api.aiSetExports(on, production) });
    } catch (e) {
      setErr(errorText(e));
      void useAi.getState().load();
    }
  };
  return (
    <>
      <Row label="Allow agents to export results to files" hint="Agents may write the whole result of a read to a CSV or JSON Lines file in Loupe's exports folder, within the export limits below. The file holds the real rows, unmasked. Only reads; files are readable only by your macOS account and deleted after 7 days; every export shows in AI Activity.">
        <Switch label="Allow agents to export results to files" on={state.exports} onChange={(v) => void set(v, v && state.productionExports)} />
      </Row>
      {state.exports && (
        <Row label="Allow agents to export Production results" hint="Lets agents write Production query results to files on this Mac, within Production's lower export limits. Production exports run only where the server can end an export by itself if Loupe or the network goes away: PostgreSQL 12 or later on Linux, reached directly. Production MySQL, and Production PostgreSQL through a connection pooler, a tunnel or a proxy, stay refused.">
          <Switch label="Allow agents to export Production results" on={state.productionExports} onChange={(v) => void set(true, v)} />
        </Row>
      )}
      {err && <p className="ai-err" role="alert">{err}</p>}
    </>
  );
}

/* Agents ---------------------------------------------------------------------- */
const OMP_NOTE = "OMP also reads Claude Code's and OpenCode's settings. OMP's own “loupe” entry takes precedence, and a session that uses another agent's entry is refused, so set OMP up here. Loupe writes to OMP's default profile only.";

/** The home folder as ~, for display only. */
const home = (p: string) => p.replace(/^\/Users\/[^/]+/, "~");

function standing(c: AiClient): { text: string; tone: "on" | "warn" | "idle" } {
  const more = c.connected ? ` · ${c.connected} connected` : "";
  switch (c.configured) {
    case "current":
      return c.connected ? { text: `Connected · ${c.connected}`, tone: "on" } : { text: "Set up", tone: "idle" };
    case "outdated":
      return { text: `Configuration outdated${more}`, tone: "warn" };
    case "foreign":
      return { text: `“loupe” already in use${more}`, tone: "warn" };
    case "unreadable":
      return { text: `Configuration unreadable${more}`, tone: "warn" };
    default:
      // An identity without an entry: the configuration was copied (or removed by hand) but is not in place.
      return { text: c.clientId ? "Not in its settings" : c.installed ? "Not set up" : "Not detected", tone: "idle" };
  }
}

function Agents() {
  const clients = useAi((s) => s.clients);
  return (
    <>
      <div className="st-sub">Agents</div>
      <p className="ai-note">Each agent you set up gets its own secret, kept in the Keychain, so you can revoke one without affecting the others.</p>
      <div className="ai-clients">
        {clients.map((c) => (
          <ClientBlock key={c.kind} c={c} />
        ))}
      </div>
    </>
  );
}

function ClientBlock({ c }: { c: AiClient }) {
  const [busy, setBusy] = useState<"setup" | "copy" | "revoke" | null>(null);
  const [ask, setAsk] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const st = standing(c);
  const canSetUp = c.configured === "missing" || c.configured === "outdated";
  const run = async (what: "setup" | "copy" | "revoke") => {
    setBusy(what);
    setResult(null);
    setAsk(false);
    try {
      if (what === "copy") {
        const text = await api.aiSnippet(c.kind);
        setResult((await writeClipboard(text)) ? { ok: true, text: `Copied configuration. Merge it into ${home(c.configPath)}, keeping the file's other servers. ${c.kind === "claude-code" ? "Close Claude Code first: it rewrites that file while it runs. Then start a new session." : c.reconnect}` } : { ok: false, text: "Could not copy the configuration. The clipboard is not available." });
        // Copying sets the agent up in Loupe (its identity), which the list should show.
        void useAi.getState().load();
      } else if (what === "setup") {
        const next = await api.aiConfigure(c.kind);
        useAi.getState().put({ clients: next });
        setResult({ ok: true, text: `${c.configured === "outdated" ? "Updated" : "Set up"}. ${next.find((x) => x.kind === c.kind)?.reconnect ?? c.reconnect}` });
      } else {
        const left = await api.aiRevoke(c.kind);
        useAi.getState().put({ clients: left });
        setResult({ ok: true, text: `Revoked. ${c.label} can no longer connect.${left.find((x) => x.kind === c.kind)?.configured === "missing" ? ` Its “loupe” entry is no longer in ${home(c.configPath)}.` : ""}` });
      }
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="ai-client">
      <div className="ai-client-top">
        <div className="ai-client-id">
          <span className="ai-client-name">{c.label}</span>
          <span className={`ai-st ${st.tone}`}>
            <i className="ai-dot" />
            {st.text}
          </span>
        </div>
        {ask ? (
          <div className="st-actions">
            <span className="cs-confirm">
              Revoke {c.label}? Its sessions end now and statements it is running stop. A write in progress rolls back, except a MySQL schema change, which commits by itself. Loupe also deletes its secret from the Keychain{c.configured === "current" ? ` and removes its “loupe” entry from ${home(c.configPath)}` : ""}.
            </span>
            <button className="btn" aria-label={`Cancel revoking ${c.label}`} onClick={() => setAsk(false)}>
              Cancel
            </button>
            <button className="btn outline cs-danger" aria-label={`Revoke ${c.label}`} onClick={() => void run("revoke")}>
              Revoke
            </button>
          </div>
        ) : (
          <div className="st-actions">
            {canSetUp && (
              <button className="btn primary" aria-label={`${c.configured === "outdated" ? "Update" : "Set up"} ${c.label}`} disabled={!!busy} onClick={() => void run("setup")}>
                {busy === "setup" ? (c.configured === "outdated" ? "Updating…" : "Setting up…") : c.configured === "outdated" ? "Update" : "Set up"}
              </button>
            )}
            <button className="btn outline" aria-label={`Copy configuration for ${c.label}`} disabled={!!busy} onClick={() => void run("copy")}>
              Copy configuration
            </button>
            {c.clientId && (
              <button className="btn outline cs-danger" aria-label={`Revoke ${c.label}`} disabled={!!busy} onClick={() => (setResult(null), setAsk(true))}>
                Revoke…
              </button>
            )}
          </div>
        )}
      </div>
      <div className="ai-client-path mono selectable">{home(c.configPath)}</div>
      {c.configured === "foreign" && <p className="ai-note">Another server named “loupe” is already in this file, so Loupe leaves it alone. Copy the configuration to merge it yourself, or rename the other server first.</p>}
      {c.configured === "outdated" && <p className="ai-note">The “loupe” entry in {home(c.configPath)} belongs to another copy of Loupe or an earlier setup of this agent. Update rewrites it.</p>}
      {c.note && <p className="ai-err">{c.note}</p>}
      {result && <p className={result.ok ? "ai-note" : "ai-err"} role={result.ok ? "status" : "alert"}>{result.text}</p>}
      {c.kind === "omp" && <p className="ai-note">{OMP_NOTE}</p>}
    </div>
  );
}

/* Limits ---------------------------------------------------------------------- */
function Num({ value, label, onCommit }: { value: number; label: string; onCommit: (n: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  // The backend clamps to its own ranges and answers with what it kept, which is what shows afterwards.
  const commit = () => {
    const n = Math.round(Number(text.replace(/[,\s]/g, "")));
    if (Number.isFinite(n) && n >= 1 && n <= 1_000_000 && n !== value) onCommit(n);
    else setText(String(value));
  };
  return (
    <label className="field st-num">
      <input inputMode="numeric" value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off" aria-label={label} />
    </label>
  );
}

const PER_ENV: readonly (readonly [string, keyof AiLimits["standard"]])[] = [
  ["Statement time limit (s)", "timeoutS"],
  ["Rows per result", "maxRows"],
  ["Response size (KB)", "maxKb"],
];
const SHARED: readonly (readonly [string, "concurrent" | "perClient" | "maxTables"])[] = [
  ["Statements at once, all agents", "concurrent"],
  ["Statements at once, per agent", "perClient"],
  ["Tables listed per answer", "maxTables"],
];
const EXPORT: readonly (readonly [string, keyof AiLimits["export"]])[] = [
  ["Export time limit (s)", "timeoutS"],
  ["Rows per export", "maxRows"],
  ["Export size (MB)", "maxMb"],
];

function Limits({ state }: { state: AiState }) {
  const [err, setErr] = useState<string | null>(null);
  const l = state.limits;
  const save = async (next: AiLimits) => {
    setErr(null);
    try {
      useAi.getState().put({ state: await api.aiSetLimits(next) });
    } catch (e) {
      setErr(errorText(e));
      void useAi.getState().load();
    }
  };
  return (
    <>
      <div className="st-sub">Limits</div>
      <p className="ai-note">Agents cannot go past these, whatever they ask for. Connections labeled Production use the stricter column; every other connection uses Standard.</p>
      <div className="ai-lim">
        <span />
        <span className="label">Standard</span>
        <span className="label">Production</span>
        {PER_ENV.map(([name, f]) => (
          <Fragment key={f}>
            <span>{name}</span>
            <Num value={l.standard[f]} label={`${name}, Standard`} onCommit={(n) => void save({ ...l, standard: { ...l.standard, [f]: n } })} />
            <Num value={l.production[f]} label={`${name}, Production`} onCommit={(n) => void save({ ...l, production: { ...l.production, [f]: n } })} />
          </Fragment>
        ))}
      </div>
      <div className="ai-lim ai-lim-one">
        {SHARED.map(([name, f]) => (
          <Fragment key={f}>
            <span>{name}</span>
            <Num value={l[f]} label={name} onCommit={(n) => void save({ ...l, [f]: n })} />
          </Fragment>
        ))}
      </div>
      <div className="ai-lim">
        <span />
        <span className="label">Standard</span>
        <span className="label">Production</span>
        {EXPORT.map(([name, f]) => (
          <Fragment key={f}>
            <span>{name}</span>
            <Num value={l.export[f]} label={`${name}, Standard`} onCommit={(n) => void save({ ...l, export: { ...l.export, [f]: n } })} />
            <Num value={l.productionExport[f]} label={`${name}, Production`} onCommit={(n) => void save({ ...l, productionExport: { ...l.productionExport, [f]: n } })} />
          </Fragment>
        ))}
      </div>
      <p className="ai-note">
        Production exports can be lowered but not raised: the ceiling is {grouped(state.productionExportCeiling.maxRows)} rows, {state.productionExportCeiling.maxMb} MB and {state.productionExportCeiling.timeoutS} s.
      </p>
      {err && <p className="ai-err" role="alert">{err}</p>}
    </>
  );
}

/* Activity -------------------------------------------------------------------- */
const DAYS = [7, 30, 90, 365];

function ActivitySettings({ state }: { state: AiState }) {
  const [ask, setAsk] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  // A period set outside Loupe (mcp.json) still shows as the chosen one.
  const days = DAYS.includes(state.retentionDays) ? DAYS : [...DAYS, state.retentionDays].sort((a, b) => a - b);
  const keep = async (n: number) => {
    setResult(null);
    try {
      useAi.getState().put({ state: await api.aiSetRetention(n) });
    } catch (e) {
      setResult(errorText(e));
    }
  };
  const clear = async () => {
    setAsk(false);
    try {
      const n = await api.aiActivityClear(null);
      setResult(n === 0 ? "Nothing to remove." : `Removed ${plural(n, "entry", "entries")}.`);
    } catch (e) {
      setResult(errorText(e));
    }
  };
  return (
    <>
      <div className="st-sub">AI Activity</div>
      <Row label="Keep AI Activity for" hint="Older entries are removed, now and as they age.">
        <Seg label="AI Activity retention" value={state.retentionDays} options={days.map((n) => [n, plural(n, "day")] as const)} onChange={(n) => void keep(n)} />
      </Row>
      <Row label="Clear AI Activity" hint="Remove every recorded agent operation. This cannot be undone.">
        {ask ? (
          <div className="st-actions">
            <span className="cs-confirm">Remove all AI Activity entries? This cannot be undone.</span>
            <button className="btn" onClick={() => setAsk(false)}>
              Cancel
            </button>
            <button className="btn outline cs-danger" onClick={() => void clear()}>
              Clear AI Activity
            </button>
          </div>
        ) : (
          <button className="btn outline cs-danger" onClick={() => (setResult(null), setAsk(true))}>
            Clear AI Activity…
          </button>
        )}
        {result && <span className="st-result" role="status">{result}</span>}
      </Row>
    </>
  );
}
