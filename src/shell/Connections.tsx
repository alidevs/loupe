import { CaretDown, Check, CheckCircle, DotsThree, MagnifyingGlass, Minus, Plus, WarningCircle, X } from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { api, isDbError, requestId, type ConnConfig, type DbError, type Discovered, type Engine, type Environment, type ImportCandidate, type ImportOutcome, type ImportPreview, type SslMode } from "../data/api";
import { connSig, needsReconnect, useLive, type SessionState } from "../data/live";
import { connectTab, openConnectionTab } from "../data/tabs";
import { useLoc, useStore } from "../store";
import { plural } from "../lib/format";
import { ENV_LABEL, EnvBadge } from "../ui/Env";
import { Popover, usePop } from "../ui/Popover";
import "../styles/connections.css";

const PORT: Record<Engine, number> = { postgres: 5432, mysql: 3306 };
const ENGINE_NAME: Record<Engine, string> = { postgres: "PostgreSQL", mysql: "MySQL" };
const SSL: { mode: SslMode; note: string }[] = [
  { mode: "disable", note: "No encryption." },
  { mode: "prefer", note: "Use TLS if the server offers it; otherwise connect without encryption." },
  { mode: "require", note: "Always encrypt; the certificate is not checked." },
  { mode: "verify-ca", note: "Encrypt and check the certificate against the CA file, or against the certificates macOS trusts if none is chosen." },
  { mode: "verify-full", note: "As verify-ca, and check that the certificate matches the host name." },
];
const ENVS: Environment[] = ["production", "staging", "local"];
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i;

const Mark = ({ engine }: { engine: Engine }) => <span className={`engine ${engine}`}>{engine === "postgres" ? "PG" : "My"}</span>;

const errText = (e: unknown) => (isDbError(e) ? e.message + (e.code ? ` (${e.code})` : "") : String(e));

/** A failure that a different password could fix. */
const needsPassword = (e: DbError) => e.kind === "keychain" || ["28P01", "28000", "1045"].includes(e.code ?? "") || /password|authentication|access denied/i.test(e.message);

/* Environments ----------------------------------------------------------------- */

/** Production, staging or local as a segmented control. No value selected until the user chooses. */
function EnvSeg({ value, onPick, label, small = false }: { value: Environment | null; onPick: (e: Environment) => void; label: string; small?: boolean }) {
  return (
    <div className={`seg ${small ? "sm" : ""}`} role="group" aria-label={label} onClick={(e) => e.stopPropagation()}>
      {ENVS.map((e) => (
        <button key={e} type="button" className={e === value ? "on" : ""} aria-pressed={e === value} onClick={() => onPick(e)}>
          {ENV_LABEL[e]}
        </button>
      ))}
    </div>
  );
}

const ENV_WORDS: Record<string, Environment> = { prod: "production", production: "production", staging: "staging", stg: "staging", local: "local", dev: "local" };

/** The environment a connection's name states as a whole word. None when it says nothing, or says two different things. */
function envFromName(name: string): Environment | null {
  const found = new Set(name.toLowerCase().split(/[^a-z0-9]+/).flatMap((w) => (Object.hasOwn(ENV_WORDS, w) ? [ENV_WORDS[w]] : [])));
  return found.size === 1 ? [...found][0] : null;
}

/** The quiet way to give an existing connection an environment: three choices, saved at once. */
export function SetEnvironment({ c }: { c: ConnConfig }) {
  const pop = usePop();
  const choose = async (environment: Environment) => {
    pop.close();
    try {
      await useLive.getState().save({ ...c, environment }, null);
    } catch (e) {
      useStore.getState().notify(`Could not save the environment: ${errText(e)}`);
    }
  };
  return (
    <>
      <button className="cs-act" onClick={pop.open} data-tip="Production, staging or local. Shown on the tab and in history.">
        Set environment
      </button>
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} width={180}>
          {ENVS.map((e) => (
            <button key={e} className="item" onClick={() => choose(e)}>
              <span className="grow">{ENV_LABEL[e]}</span>
            </button>
          ))}
        </Popover>
      )}
    </>
  );
}

/* Sheets, opened from anywhere ------------------------------------------------- */
type Importing = { path: string; preview: ImportPreview };
/** copyOf: the name of the connection this unsaved one was duplicated from (its password is not copied). */
type Sheet = { cfg: ConnConfig | null; copyOf?: string };
const useSheets = create<{ sheet: Sheet | null; importing: Importing | null }>(() => ({ sheet: null, importing: null }));

/** Open the connection sheet: a saved connection to edit, or null for a new one. */
export const editConnection = (cfg: ConnConfig | null) => useSheets.setState({ sheet: { cfg } });

/** A new, unsaved connection with another's settings. Nothing is saved, and no password comes along, until the user saves. */
export const duplicateConnection = (c: ConnConfig) =>
  useSheets.setState({ sheet: { cfg: { ...c, id: crypto.randomUUID(), name: `${c.name} copy`, allowWrite: false }, copyOf: c.name } });

/** Native picker, then the import preview. Cancelling the picker does nothing. */
export async function importConnections() {
  try {
    const path = await api.pickImportFile();
    if (path) useSheets.setState({ importing: { path, preview: await api.previewImport(path) } });
  } catch (e) {
    useStore.getState().notify(`Could not read the export: ${errText(e)}`);
  }
}

/** Mounted once in App. */
export function ConnSheets() {
  const { sheet, importing } = useSheets();
  return (
    <>
      {sheet && <ConnectionSheet initial={sheet.cfg} copyOf={sheet.copyOf} onClose={() => useSheets.setState({ sheet: null })} />}
      {importing && <ImportSheet {...importing} onClose={() => useSheets.setState({ importing: null })} />}
    </>
  );
}

/* What went wrong, said plainly --------------------------------------------------- */

/** A failure as a headline and the server's own words. Never echoes a password: the backend's messages hold none. */
export function explainError(e: unknown, where?: { host: string; port: number }): { title: string; detail: string | null } {
  if (!isDbError(e)) return { title: String(e), detail: null };
  const said = e.message + (e.code ? ` (${e.code})` : "");
  const at = where ? `${where.host}:${where.port}` : "the server";
  if (e.kind === "keychain") return { title: "Could not access the Keychain.", detail: said };
  // 28000 also covers a host or role the server does not allow, so only 28P01 and 1045 claim the credentials are wrong.
  if (e.code === "28P01" || e.code === "1045") return { title: "The server rejected the user name or password.", detail: said };
  if (e.code === "28000") return { title: "The server refused the sign-in.", detail: said };
  // A timeout's own message says what timed out and after how long; a guess at why would contradict it.
  if (e.kind === "timeout") return { title: e.message, detail: null };
  if (e.kind === "connection" && /tls|ssl|certificate|handshake/i.test(e.message)) return { title: "The encrypted (TLS) connection failed.", detail: `${said.replace(/\.?$/, ".")} Check the TLS mode and CA certificate.` };
  if (e.kind === "connection") return { title: `Could not reach ${at}.`, detail: said };
  if (["42501", "1044", "1142", "3D000", "1049"].includes(e.code ?? "")) return { title: e.code === "3D000" || e.code === "1049" ? "That database does not exist on the server." : "The server refused this account access to the database.", detail: said };
  return { title: said, detail: null };
}

/** A failure as one line: the headline, then the server's own words. */
const oneLine = (e: unknown, where: { host: string; port: number }) => {
  const { title, detail } = explainError(e, where);
  return detail ? `${title} ${detail}` : title;
};

function Problem({ e, where }: { e: unknown; where?: { host: string; port: number } }) {
  const { title, detail } = explainError(e, where);
  return (
    <div className="cs-result bad" role="alert">
      <WarningCircle size={14} weight="fill" />
      <div>
        <b>{title}</b>
        {detail && <div className="cs-result-detail">{detail}</div>}
      </div>
    </div>
  );
}

/* The connection sheet --------------------------------------------------------- */
function Labeled({ label, children, note }: { label: string; children: ReactNode; note?: ReactNode }) {
  return (
    <label className="cs-f">
      <span className="label">{label}</span>
      {children}
      {note && <span className="cs-note">{note}</span>}
    </label>
  );
}

function Section({ title, children, note }: { title: string; children: ReactNode; note?: ReactNode }) {
  return (
    <section className="cs-sec">
      <h3>{title}</h3>
      <div className="cs-sec-body">
        {children}
        {note && <span className="cs-note">{note}</span>}
      </div>
    </section>
  );
}

const text = { autoComplete: "off", autoCorrect: "off", autoCapitalize: "off", spellCheck: false } as const;

export function ConnectionSheet({ initial, copyOf, onClose }: { initial: ConnConfig | null; copyOf?: string; onClose: () => void }) {
  // A duplicate arrives with its own fresh id and is new until saved.
  const [id] = useState(() => initial?.id ?? crypto.randomUUID());
  const [exists, setExists] = useState(!!initial && !copyOf);
  const [engine, setEngine] = useState<Engine>(initial?.engine ?? "postgres");
  const [name, setName] = useState(initial?.name ?? "");
  const [host, setHost] = useState(initial?.host ?? "");
  const [port, setPort] = useState(String(initial?.port ?? PORT.postgres));
  const [database, setDatabase] = useState(initial?.database ?? "");
  const [user, setUser] = useState(initial?.user ?? "");
  const [password, setPassword] = useState("");
  const [ssl, setSsl] = useState<SslMode>(initial?.ssl ?? "prefer");
  const [ca, setCa] = useState(initial?.sslRootCert ?? "");
  const [chosen, setChosen] = useState<Environment | null>(initial?.environment ?? null);
  const [allowWrite, setAllowWrite] = useState(initial?.allowWrite ?? false);
  const [busy, setBusy] = useState<null | "test" | "save" | "connect">(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [test, setTest] = useState<{ ok: true; text: string } | { ok: false; error: unknown } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [picking, setPicking] = useState(false);
  const session = useLive((s) => (exists ? s.sessions[id] : undefined));
  const live = session?.status === "open" || session?.status === "lost" || session?.status === "connecting";
  const tabs = useStore((s) => s.tabs.filter((t) => t.id === id).length);

  // A new connection has no default environment, except a server on this Mac, which is local until the user says otherwise.
  const environment = chosen ?? (!initial && LOOPBACK.test(host.trim()) ? "local" : null);
  const verifies = ssl === "verify-ca" || ssl === "verify-full";
  const reachable = host.trim() !== "" && user.trim() !== "" && /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
  const valid = reachable && (exists || environment !== null);
  const cfg: ConnConfig = {
    id,
    name: name.trim() || host.trim(),
    engine,
    host: host.trim(),
    port: Number(port),
    database: database.trim(),
    user: user.trim(),
    ssl,
    sslRootCert: verifies && ca.trim() ? ca.trim() : null,
    environment,
    // Only a Production connection carries the permission (the backend drops it from any other).
    allowWrite: environment === "production" && allowWrite,
  };
  const where = { host: cfg.host, port: cfg.port };
  // The session runs with what was saved when it opened; these edits wait for a reconnect.
  // A typed password is saved to the Keychain and also waits for a reconnect; so does one saved earlier.
  const newPassword = live && (password !== "" || !!session?.credentials);
  const pending = live && ((!!session?.applied && session.applied !== connSig(cfg)) || newPassword);
  // Save & Reconnect failed while the earlier session kept running: say which one is on screen.
  const [kept, setKept] = useState(false);
  // A test result describes the settings it ran with: any change makes it stale.
  const testedWith = connSig(cfg) + password;
  useEffect(() => setTest(null), [testedWith]);

  const switchEngine = (e: Engine) => {
    if (e === engine) return;
    if (port === String(PORT[engine])) setPort(String(PORT[e]));
    setEngine(e);
    setPicking(false);
  };

  const run = async (kind: "test" | "save" | "connect") => {
    if (!valid || busy) return;
    setBusy(kind);
    setError(null);
    setKept(false);
    setTest(null);
    try {
      if (kind === "test") {
        const r = await api.testConnection(cfg, password || null);
        setTest({ ok: true, text: `${r.serverVersion} · ${r.ms} ms` });
        return;
      }
      const before = initial && exists ? connSig(initial) : null;
      const saved = await useLive.getState().save(cfg, password || null);
      setExists(true);
      if (kind === "save") {
        const st = useLive.getState().sessions[saved.id];
        if (needsReconnect(saved, st))
          useStore.getState().notify(
            st?.credentials === "new"
              ? `Saved. The new password is in the Keychain; ${saved.name} keeps its current session until you reconnect.`
              : st?.credentials === "cleared"
                ? `Saved. The password was removed; ${saved.name} keeps its current session until you reconnect.`
              : `Saved. ${saved.name} keeps its current session until you reconnect.`,
          );
        return onClose();
      }
      useStore.getState().openTab(saved.id);
      // A changed database is the one to open; otherwise the tab returns to the database it was last in.
      const dbChanged = before !== null && JSON.parse(before)[3] !== saved.database;
      const st = await connectTab(saved.id, { password: password || null, ...(dbChanged ? { database: saved.database || null } : {}) });
      if (st.status === "open") {
        // Its open transactions were kept: the settings are saved, and the session runs on the earlier ones until a reconnect.
        if (st.declined) useStore.getState().notify(`Saved. ${saved.name} keeps its current session and open transactions until you reconnect.`);
        return onClose();
      }
      setError(st.error ?? "Could not connect.");
      // The failed attempt never replaces a usable session; that one still runs on the earlier settings.
      setKept(useLive.getState().sessions[saved.id]?.status === "open");
    } catch (e) {
      if (kind === "test") setTest({ ok: false, error: e });
      else setError(e);
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    setBusy("save");
    try {
      if (await useLive.getState().remove(id)) return onClose();
      setConfirmDelete(false);
      setBusy(null);
    } catch (e) {
      // Only its Keychain password is left (live.remove): the connection is gone, so the sheet closes and the toast says why.
      if (isDbError(e) && e.kind === "keychain") {
        useStore.getState().notify(e.message);
        return onClose();
      }
      setError(e);
      setConfirmDelete(false);
      setBusy(null);
    }
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      // Escape closes the database list first, then the sheet.
      if (document.querySelector(".dbp")) setPicking(false);
      else onClose();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);

  const title = exists ? "Edit connection" : copyOf ? "Duplicate connection" : "New connection";
  return createPortal(
    <div className="scrim cs-scrim">
      <div
        className="cs"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !(e.target instanceof HTMLButtonElement) && !(e.target instanceof HTMLSelectElement)) {
            e.preventDefault();
            void run("connect");
          }
        }}
      >
        <div className="cs-head">
          <div>
            <div className="cs-title">{title}</div>
            {copyOf && <div className="cs-sub">From {copyOf}. Nothing is saved until you save.</div>}
          </div>
          <div className="seg" role="group" aria-label="Engine">
            {(["postgres", "mysql"] as const).map((e) => (
              <button key={e} type="button" className={e === engine ? "on" : ""} aria-pressed={e === engine} onClick={() => switchEngine(e)}>
                {ENGINE_NAME[e]}
              </button>
            ))}
          </div>
        </div>
        <div className="cs-body">
          {live && (
            <div className={`cs-live ${pending ? "warn" : ""}`} role="status">
              <span className="cm-dot open" />
              {pending
                ? newPassword
                  ? "The current session is signed in with the previous password. Save stores the new one in the Keychain and keeps this session running; the new password is used from the next connect. Save & reconnect signs in again with it now."
                  : "The current session runs with the previous settings. Save keeps it running; Save & reconnect opens a new session with these settings."
                : "Connected now. Saving the name or environment applies at once; server, database, user and TLS changes apply when you reconnect."}
            </div>
          )}
          <Section title="General">
            <Labeled label="Name">
              <div className="field">
                <input {...text} autoFocus={!exists} value={name} onChange={(e) => setName(e.target.value)} placeholder={host.trim() || "Optional"} />
              </div>
            </Labeled>
            <div className="cs-f">
              <span className="label">Environment</span>
              <EnvSeg value={environment} onPick={setChosen} label="Environment" />
              <span className="cs-note">
                {environment === "production"
                  ? "Shown in red on the tab and in history. On Production, coding agents cannot write unless you allow them below."
                  : environment
                    ? "Shown on the tab and in history so you always know where you are. It never blocks anything."
                    : "Choose an environment to save or connect. It appears on the tab and in history."}
              </span>
              {environment === "production" && (
                <>
                  <label className="toggle cs-analyze">
                    <input type="checkbox" checked={allowWrite} onChange={(e) => setAllowWrite(e.target.checked)} aria-describedby={`agents-${id}`} />
                    <span className="tg">{allowWrite && <Check size={9} weight="bold" />}</span>
                    Let coding agents write here
                  </label>
                  <span className="cs-note" id={`agents-${id}`}>
                    Coding agents reach Loupe through Loupe MCP and can then be given Read &amp; write on this connection in Settings → AI Access, which still asks you to authenticate. Your own changes in Loupe need no setting.
                  </span>
                </>
              )}
            </div>
          </Section>
          <Section title="Server">
            <div className="cs-two host">
              <Labeled label="Host">
                <div className="field">
                  <input {...text} className="mono" value={host} onChange={(e) => setHost(e.target.value)} placeholder="127.0.0.1" />
                </div>
              </Labeled>
              <Labeled label="Port">
                <div className="field">
                  <input {...text} className="mono" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.trim())} />
                </div>
              </Labeled>
            </div>
          </Section>
          <Section title="Credentials">
            <div className="cs-two">
              <Labeled label="User">
                <div className="field">
                  <input {...text} className="mono" value={user} onChange={(e) => setUser(e.target.value)} />
                </div>
              </Labeled>
              <Labeled label="Password" note={exists ? "Saved in the Keychain. Leave empty to keep it." : copyOf ? "Not copied from the original. Enter one to save it for this connection." : "Saved in the macOS Keychain."}>
                <div className="field">
                  <input {...text} autoFocus={exists} type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={exists ? "Unchanged" : ""} />
                </div>
              </Labeled>
            </div>
          </Section>
          <Section title="Security">
            <div className={verifies ? "cs-two" : ""}>
              <Labeled label="TLS mode" note={SSL.find((s) => s.mode === ssl)!.note}>
                <div className="field">
                  <select value={ssl} onChange={(e) => setSsl(e.target.value as SslMode)}>
                    {SSL.map((s) => (
                      <option key={s.mode} value={s.mode}>
                        {s.mode}
                      </option>
                    ))}
                  </select>
                  <CaretDown size={10} weight="bold" className="dim" />
                </div>
              </Labeled>
              {verifies && (
                <Labeled label="CA certificate" note="Leave empty to use the certificates macOS trusts.">
                  <div className="dbf-row">
                    <div className="field">
                      <input {...text} className="mono" aria-label="CA certificate" value={ca.split("/").pop() ?? ""} readOnly placeholder="None chosen" title={ca || undefined} />
                    </div>
                    {ca && (
                      <button type="button" className="btn outline" onClick={() => setCa("")} aria-label="Remove the CA certificate">
                        <X size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn outline"
                      onClick={() =>
                        void api
                          .pickCaFile()
                          .then((p) => p && setCa(p))
                          .catch((e) => useStore.getState().notify(isDbError(e) ? e.message : String(e)))
                      }
                    >
                      Choose…
                    </button>
                  </div>
                </Labeled>
              )}
            </div>
          </Section>
          <Section title="Database">
            <DatabaseField engine={engine} value={database} onChange={setDatabase} cfg={cfg} password={password} ready={reachable} open={picking} setOpen={setPicking} where={where} />
          </Section>
          {test?.ok && (
            <div className="cs-result ok" role="status">
              <CheckCircle size={14} weight="fill" />
              <div>
                <b>Connection works.</b> {test.text}
                {cfg.database && ` · database ${cfg.database}`}
                <div className="cs-result-detail">Only a test: nothing was saved and no tab was opened.</div>
              </div>
            </div>
          )}
          {test && !test.ok && <Problem e={test.error} where={where} />}
          {error != null && <Problem e={error} where={where} />}
          {error != null && kept && (
            <div className="cs-note cs-kept">
              Your changes are saved{password ? ", including the new password in the Keychain" : ""}. {cfg.name} keeps its current session, signed in with the previous settings; nothing was reconnected. Fix the problem and try Save & reconnect again, or reconnect later from Connections.
            </div>
          )}
        </div>
        <div className="cs-foot">
          <div className="cs-left">
            {exists &&
              (confirmDelete ? (
                <>
                  <span className="cs-confirm" role="alert">
                    Delete <b>{initial?.name ?? cfg.name}</b>?{live ? ` Its session closes${tabs ? " and its tab goes away" : ""}.` : ""} The saved password is removed from the Keychain. This cannot be undone.
                  </span>
                  <button type="button" className="btn outline cs-danger" disabled={!!busy} onClick={remove}>
                    Delete
                  </button>
                  <button type="button" className="btn" autoFocus onClick={() => setConfirmDelete(false)}>
                    Cancel
                  </button>
                </>
              ) : (
                <button type="button" className="btn cs-danger" disabled={!!busy} onClick={() => setConfirmDelete(true)}>
                  Delete…
                </button>
              ))}
            {!confirmDelete && (
              <button type="button" className="btn outline" disabled={!reachable || !!busy} onClick={() => run("test")}>
                {busy === "test" ? "Testing…" : "Test connection"}
              </button>
            )}
          </div>
          {/* While the delete is being confirmed, its own Delete and Cancel are the only actions: no second Cancel beside them. */}
          {!confirmDelete && (
            <>
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn outline" disabled={!valid || !!busy} onClick={() => run("save")}>
                {busy === "save" ? "Saving…" : "Save"}
              </button>
              <button type="button" className="btn primary" disabled={!valid || !!busy} onClick={() => run("connect")}>
                {busy === "connect" ? "Connecting…" : live ? "Save & reconnect" : "Save & connect"}
              </button>
            </>
          )}
        </div>
        <div className="cs-fine">Passwords stay in the macOS Keychain and never appear in messages. Reads run in read-only transactions. A change runs in a transaction that waits for your Commit or Roll Back, and on Production asks before it runs and before it commits.</div>
      </div>
    </div>,
    document.body,
  );
}

/* The database field, with server-side discovery -------------------------------- */

const SLOW_MS = 3000;

function DatabaseField({
  engine,
  value,
  onChange,
  cfg,
  password,
  ready,
  open,
  setOpen,
  where,
}: {
  engine: Engine;
  value: string;
  onChange: (v: string) => void;
  cfg: ConnConfig;
  password: string;
  ready: boolean;
  open: boolean;
  setOpen: (v: boolean) => void;
  where: { host: string; port: number };
}) {
  const [state, setState] = useState<{ phase: "idle" } | { phase: "loading"; rid: string; slow: boolean } | { phase: "done"; found: Discovered; key: string } | { phase: "error"; error: unknown }>({ phase: "idle" });
  const [q, setQ] = useState("");
  const [all, setAll] = useState(false);
  const [hot, setHot] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const noteId = useId();
  // A list read with other settings no longer describes this server.
  const key = JSON.stringify([cfg.engine, cfg.host, cfg.port, cfg.user, cfg.ssl, cfg.sslRootCert]);

  const browse = async () => {
    const rid = requestId("dbs");
    setOpen(true);
    setQ("");
    setState({ phase: "loading", rid, slow: false });
    const t = window.setTimeout(() => setState((s) => (s.phase === "loading" && s.rid === rid ? { ...s, slow: true } : s)), SLOW_MS);
    try {
      const found = await api.discoverDatabases(cfg, password || null, rid);
      setState((s) => (s.phase === "loading" && s.rid === rid ? { phase: "done", found, key } : s));
    } catch (error) {
      setState((s) => (s.phase === "loading" && s.rid === rid ? (isDbError(error) && error.kind === "cancelled" ? { phase: "idle" } : { phase: "error", error }) : s));
    } finally {
      window.clearTimeout(t);
    }
  };
  const stop = () => {
    if (state.phase === "loading") void api.cancelDiscovery(state.rid);
    setState({ phase: "idle" });
    setOpen(false);
  };
  // Closing the list (Escape, engine switch) also abandons a lookup still running.
  useEffect(() => {
    if (!open && state.phase === "loading") stop();
  }, [open]);

  const found = state.phase === "done" && state.key === key ? state.found : null;
  const visible = found ? found.databases.filter((d) => all || (!d.system && d.canConnect)) : [];
  const hidden = found ? found.databases.length - found.databases.filter((d) => !d.system && d.canConnect).length : 0;
  const needle = q.trim().toLowerCase();
  const shown = visible.filter((d) => d.name.toLowerCase().includes(needle));
  useEffect(() => setHot(0), [needle, all]);
  useEffect(() => {
    listRef.current?.querySelector(".hot")?.scrollIntoView({ block: "nearest" });
  }, [hot]);

  const pick = (name: string) => {
    onChange(name);
    setOpen(false);
  };
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") (e.preventDefault(), setHot((h) => Math.min(shown.length - 1, h + 1)));
    else if (e.key === "ArrowUp") (e.preventDefault(), setHot((h) => Math.max(0, h - 1)));
    else if (e.key === "Enter") {
      // Enter picks from the list; it never submits the form from here.
      e.preventDefault();
      e.stopPropagation();
      if (shown[hot]) pick(shown[hot].name);
    }
  };

  const pg = engine === "postgres";
  return (
    <div className="dbf">
      <div className="cs-f">
        <span className="label">Database</span>
        <div className="dbf-row">
          <div className="field">
            <input {...text} className="mono" aria-label="Database" value={value} onChange={(e) => onChange(e.target.value)} placeholder={pg ? "postgres" : "Optional"} />
          </div>
          <button type="button" className="btn outline" disabled={!ready} onClick={() => (open ? stop() : void browse())} aria-expanded={open} aria-describedby={ready ? undefined : noteId}>
            <MagnifyingGlass size={12} /> {open ? "Close list" : "Browse databases"}
          </button>
        </div>
        <span className="cs-note" id={noteId}>
          {pg
            ? "The database this connection opens. Its schemas are chosen in the sidebar, not here. Leave empty to use postgres."
            : "Unqualified table names resolve here. Leave empty to open the first database the account can see."}{" "}
          Browsing connects once with the settings above, reads only the list, and changes nothing.
          {!ready && " Enter the host, port and user first to browse."}
        </span>
      </div>
      {open && (
        <div className="dbp" role="group" aria-label="Databases on the server">
          {state.phase === "loading" && (
            <div className="dbp-msg">
              <span className="spin" aria-hidden />
              <span>
                Asking {where.host}:{where.port} for its databases…{state.slow && " Still waiting; giving up after 15 s."}
              </span>
              <button type="button" className="btn" onClick={stop}>
                Cancel
              </button>
            </div>
          )}
          {state.phase === "error" && (
            <div className="dbp-err">
              <Problem e={state.error} where={where} />
              <div className="dbp-acts">
                <button type="button" className="btn outline" onClick={() => void browse()}>
                  Try again
                </button>
                <span className="cs-note">The form is unchanged. You can type the database name instead.</span>
              </div>
            </div>
          )}
          {state.phase === "done" && !found && (
            <div className="dbp-msg">
              <span>The server settings changed since this list was read.</span>
              <button type="button" className="btn outline" onClick={() => void browse()}>
                Try again
              </button>
            </div>
          )}
          {found && (
            <>
              <div className="dbp-search field">
                <MagnifyingGlass size={12} className="dim" />
                <input {...text} autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={keys} placeholder={`Search ${visible.length} ${visible.length === 1 ? "database" : "databases"}`} aria-label="Search databases" />
              </div>
              <div className="dbp-list" ref={listRef} role="listbox" aria-label="Databases">
                {shown.map((d, i) => (
                  <button
                    key={d.name}
                    type="button"
                    role="option"
                    aria-selected={d.name === value}
                    className={`dbp-item ${i === hot ? "hot" : ""} ${d.name === value ? "on" : ""}`}
                    onMouseMove={() => setHot(i)}
                    onClick={() => pick(d.name)}
                  >
                    <span className="mono grow">{d.name}</span>
                    {d.system && <span className="tag">{pg ? "template" : "system"}</span>}
                    {pg && !d.canConnect && <span className="tag warn">no access</span>}
                    {d.name === value && <Check size={11} weight="bold" />}
                  </button>
                ))}
                {!found.databases.length && <div className="dbp-empty">This account sees no databases on the server.</div>}
                {found.databases.length > 0 && !visible.length && <div className="dbp-empty">Only {pg ? "templates or databases this account cannot connect to" : "system databases"} are visible.</div>}
                {visible.length > 0 && !shown.length && <div className="dbp-empty">No database matches “{q}”. Type it in the field above if it exists.</div>}
              </div>
              <div className="dbp-foot">
                <span className="cs-note">
                  {pg
                    ? `${found.serverVersion}. Read from the ${found.via} database. ${hidden ? `${hidden} hidden: templates and databases this account has no CONNECT on.` : ""}`
                    : found.limited
                      ? `${found.serverVersion}. This account lists only the databases it holds privileges on; the server may have others.`
                      : `${found.serverVersion}.`}
                </span>
                {hidden > 0 && (
                  <label className="toggle">
                    <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
                    <span className="tg">{all && <Check size={9} weight="bold" />}</span>
                    {pg ? "Show templates and databases without access" : "Show system databases"}
                  </label>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/* Import from Tabularis -------------------------------------------------------- */
const STATUS: Record<ImportCandidate["status"], { text: string; tone: string }> = {
  new: { text: "New", tone: "good" },
  existing: { text: "Already saved", tone: "neutral" },
  duplicate: { text: "Duplicate", tone: "neutral" },
  unsupported: { text: "Not supported", tone: "bad" },
};
const RESULT: Record<ImportOutcome["result"], { text: string; tone: string }> = {
  imported: { text: "Imported", tone: "good" },
  skipped: { text: "Skipped", tone: "neutral" },
  failed: { text: "Failed", tone: "bad" },
};

function ImportSheet({ path, preview, onClose }: Importing & { onClose: () => void }) {
  const rows = preview.candidates;
  const importable = useMemo(() => rows.filter((c) => c.status === "new").map((c) => c.key), [rows]);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(importable));
  // From the export when it names one, else from the connection's name when that is unambiguous, else the user decides.
  const [envs, setEnvs] = useState<Record<string, Environment | null>>(() => Object.fromEntries(rows.map((c) => [c.key, c.environment ?? envFromName(c.name || c.sourceName)])));
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Record<string, ImportOutcome> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const count = (s: ImportCandidate["status"]) => rows.filter((c) => c.status === s).length;
  const all = picked.size === importable.length && importable.length > 0;
  const missing = [...picked].filter((k) => !envs[k]).length;
  const toggle = (key: string) => setPicked((p) => (p.has(key) ? new Set([...p].filter((k) => k !== key)) : new Set(p).add(key)));

  const run = async () => {
    if (busy || !picked.size || missing) return;
    setBusy(true);
    setError(null);
    try {
      const keys = [...picked];
      const out = await api.importConnections(path, keys, Object.fromEntries(keys.map((k) => [k, envs[k]!])));
      setResults(Object.fromEntries(out.map((o) => [o.key, o])));
      await useLive.getState().load();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || busy) return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose, busy]);

  const done = results ? Object.values(results) : [];
  const tally = (r: ImportOutcome["result"]) => done.filter((o) => o.result === r).length;

  return createPortal(
    <div className="scrim">
      <div className="cs im" role="dialog" aria-modal="true" aria-label="Import connections">
        <div className="cs-head">
          <div className="cs-title">{results ? "Import finished" : "Import connections"}</div>
          <span className="im-file mono dim" title={path}>
            {preview.file}
          </span>
        </div>
        <div className="im-bar">
          {results ? (
            <span>
              {plural(tally("imported"), "imported", "imported")} · {plural(tally("skipped"), "skipped", "skipped")} · {plural(tally("failed"), "failed", "failed")}
            </span>
          ) : (
            <>
              <label className="toggle im-all">
                <input type="checkbox" disabled={!importable.length} checked={all} onChange={() => setPicked(all ? new Set() : new Set(importable))} />
                <span className={`tg ${!all && picked.size > 0 ? "mixed" : ""}`}>{all ? <Check size={9} weight="bold" /> : picked.size > 0 && <Minus size={9} weight="bold" />}</span>
                {!importable.length ? "Nothing new to import" : all ? "All new selected" : `${picked.size} of ${importable.length} new selected`}
              </label>
              <span className="dim">
                {plural(rows.length, "connection")}
                {count("existing") > 0 && ` · ${count("existing")} already saved`}
                {count("duplicate") > 0 && ` · ${count("duplicate")} duplicate`}
                {count("unsupported") > 0 && ` · ${count("unsupported")} not supported`}
              </span>
            </>
          )}
        </div>
        <div className="im-list">
          {rows.map((c) => {
            const r = results?.[c.key];
            const st = r ? RESULT[r.result] : STATUS[c.status];
            const selectable = !results && c.status === "new";
            const target = `${c.user || "?"}@${c.host || "?"}${c.port ? ":" + c.port : ""}${c.database ? "/" + c.database : ""}`;
            return (
              <div key={c.key} className={`im-row ${c.status !== "new" && !r ? "off" : ""}`} onClick={() => selectable && toggle(c.key)}>
                <label className="toggle im-chk" onClick={(e) => e.stopPropagation()}>
                  <input type="checkbox" disabled={!selectable} checked={picked.has(c.key) && c.status === "new"} onChange={() => toggle(c.key)} aria-label={`Import ${c.name}`} />
                  <span className="tg">{picked.has(c.key) && c.status === "new" && <Check size={9} weight="bold" />}</span>
                </label>
                {c.engine ? <Mark engine={c.engine} /> : <span className="engine">{(c.driver || "?").slice(0, 1).toUpperCase() + (c.driver || "").slice(1, 2)}</span>}
                <div className="im-main">
                  <div className="im-name">
                    <span>{c.name || c.host}</span>
                    {c.group && <span className="dim im-group">{c.group}</span>}
                  </div>
                  <div className="im-target mono">
                    <span className="dim">{c.engine ? ENGINE_NAME[c.engine] : c.driver}</span> {target}
                    {c.ssl && <span className="dim"> · TLS {c.ssl}</span>}
                  </div>
                  {r ? (
                    <div className={`im-flag ${r.result === "failed" ? "bad" : r.result === "imported" ? "" : "dim"}`}>{r.message}</div>
                  ) : (
                    <>
                      {c.matches && <div className="im-flag dim">{c.status === "existing" ? `Already saved as ${c.matches}.` : `Same server, user and database as ${c.matches} earlier in this file.`}</div>}
                      {c.blockers.map((b) => (
                        <div key={b} className="im-flag bad">
                          {b}
                        </div>
                      ))}
                      {c.status === "new" &&
                        c.notes.map((n) => (
                          <div key={n} className="im-flag warn">
                            {n}
                          </div>
                        ))}
                      {c.status === "new" && picked.has(c.key) && !envs[c.key] && <div className="im-flag warn">Choose an environment.</div>}
                    </>
                  )}
                </div>
                {selectable ? <EnvSeg small value={envs[c.key] ?? null} onPick={(e) => setEnvs({ ...envs, [c.key]: e })} label={`Environment for ${c.name}`} /> : <EnvBadge env={envs[c.key]} />}
                <span className={`tag ${st.tone}`}>{st.text}</span>
              </div>
            );
          })}
        </div>
        {error && <div className="cs-result bad im-error" role="alert">{error}</div>}
        <div className="cs-foot">
          <div className={`cs-left cs-confirm ${!results && missing ? "warn" : ""}`}>
            {results ? "Imported connections are not opened. Connect when you need them." : missing ? `Choose an environment for ${plural(missing, "selected connection")}.` : "Passwords go to the macOS Keychain. Nothing connects during import."}
          </div>
          {results ? (
            <button type="button" className="btn primary" onClick={onClose}>
              Done
            </button>
          ) : (
            <>
              <button type="button" className="btn" disabled={busy} onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn primary" disabled={busy || !picked.size || missing > 0} onClick={run}>
                {busy ? "Importing…" : picked.size ? `Import ${plural(picked.size, "connection")}` : "Import"}
              </button>
            </>
          )}
        </div>
        <div className="cs-fine">Tabularis groups are not kept. The export file is only read, never changed.</div>
      </div>
    </div>,
    document.body,
  );
}

/* A tab whose connection has no session: calm, with the one thing to do --------- */
export function TabState() {
  const active = useStore((s) => s.active);
  const loc = useLoc();
  const c = useLive((s) => s.configs.find((x) => x.id === active));
  const s = useLive((x) => x.sessions[active]);
  const [pw, setPw] = useState("");
  if (!c) return null;
  const err = s?.status === "error" ? s.error : undefined;
  const connecting = s?.status === "connecting";
  const ask = !!err && needsPassword(err);
  const why = err ? explainError(err, c) : null;
  const remembered = !!loc.db;
  const retry = () => void connectTab(c.id, { password: pw || null });
  const dbName = loc.db || c.database;
  return (
    <div className="ts">
      <div className="ts-in">
        <div className="ts-id">
          <Mark engine={c.engine} />
          <span>{c.name}</span>
          <EnvBadge env={c.environment} />
        </div>
        <div className="ts-target mono dim">{`${c.user}@${c.host}:${c.port}${dbName ? "/" + dbName : ""}`}</div>
        {connecting ? (
          <p className="wl-note">
            Connecting to {c.host}:{c.port}…
          </p>
        ) : why ? (
          <p className="wl-err" role="alert">
            {why.title}
            {why.detail ? ` ${why.detail}` : ""}
          </p>
        ) : (
          <p className="wl-note">{remembered ? "This tab is not connected. Reconnect to pick up where you left off. Tabs never reconnect on their own." : "This tab is not connected."}</p>
        )}
        {ask && (
          <div className="wl-pw">
            <div className="field">
              <input {...text} autoFocus type="password" aria-label="Password" placeholder="Password" value={pw} onChange={(e) => setPw(e.target.value)} onKeyDown={(e) => e.key === "Enter" && pw && retry()} />
            </div>
            <button className="btn primary" disabled={!pw || connecting} onClick={retry}>
              Try again
            </button>
            <span className="wl-note">Used for this session. Edit the connection to save it in the Keychain.</span>
          </div>
        )}
        <div className="ts-acts">
          {!ask && (
            <button className="btn primary" disabled={connecting} onClick={retry}>
              {err ? "Try again" : remembered ? "Reconnect" : "Connect"}
            </button>
          )}
          <button className="btn outline" onClick={() => editConnection(c)}>
            Edit connection…
          </button>
          {!c.environment && <SetEnvironment c={c} />}
        </div>
      </div>
    </div>
  );
}

/* The Connection Manager --------------------------------------------------------- */

type EnvFilter = "all" | Environment | "none";
const FILTERS: { id: EnvFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "production", label: "Production" },
  { id: "staging", label: "Staging" },
  { id: "local", label: "Local" },
  { id: "none", label: "No environment" },
];
const GROUPS = FILTERS.filter((f): f is { id: Exclude<EnvFilter, "all">; label: string } => f.id !== "all");
const isLive = (st: SessionState | undefined) => st?.status === "open" || st?.status === "lost" || st?.status === "connecting";

/** Arrow keys move between cards as they sit on screen: left/right in reading order, up/down to the nearest card in the row above or below. */
function moveFocus(e: React.KeyboardEvent<HTMLElement>) {
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
  const cards = [...e.currentTarget.querySelectorAll<HTMLElement>(".cm-open")];
  const i = cards.indexOf(document.activeElement as HTMLElement);
  if (i < 0) return;
  e.preventDefault();
  const box = (k: number) => cards[k].closest(".cm-card")!.getBoundingClientRect();
  let to = e.key === "ArrowLeft" ? i - 1 : e.key === "ArrowRight" ? i + 1 : e.key === "Home" ? 0 : e.key === "End" ? cards.length - 1 : i;
  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    const r = box(i), down = e.key === "ArrowDown", cx = r.left + r.width / 2;
    const others = cards.map((_, k) => ({ k, b: box(k) })).filter(({ b }) => (down ? b.top > r.top + 4 : b.top < r.top - 4));
    if (others.length) {
      const row = down ? Math.min(...others.map((o) => o.b.top)) : Math.max(...others.map((o) => o.b.top));
      to = others.filter((o) => Math.abs(o.b.top - row) < 4).sort((a, b) => Math.abs(a.b.left + a.b.width / 2 - cx) - Math.abs(b.b.left + b.b.width / 2 - cx))[0].k;
    }
  }
  cards[Math.max(0, Math.min(cards.length - 1, to))].focus();
}

/** Main area with no tab open: the same list, in place. */
export const Welcome = () => <ConnectionManager embedded />;

/**
 * Every saved connection: find, create, edit, test, connect, disconnect, duplicate, delete.
 * As a layer (⌘0, the rail, the palette) it covers the workspace, which stays mounted underneath exactly as it was; it never
 * connects or disconnects anything by itself.
 */
export function ConnectionManager({ embedded = false }: { embedded?: boolean }) {
  const configs = useLive((s) => s.configs);
  const loaded = useLive((s) => s.loaded);
  const loadError = useLive((s) => s.loadError);
  const sessions = useLive((s) => s.sessions);
  const set = useStore((s) => s.set);
  const [q, setQ] = useState("");
  const [env, setEnv] = useState<EnvFilter>("all");
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!useLive.getState().loaded) void useLive.getState().load();
  }, []);

  // Escape returns to the workspace, unless a sheet, menu or popover above has it.
  useEffect(() => {
    if (embedded) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector(".scrim:not(.cm-layer), .pop")) return;
      e.preventDefault();
      set({ manager: false });
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [embedded, set]);

  const of = (c: ConnConfig): EnvFilter => c.environment ?? "none";
  const count = (f: EnvFilter) => (f === "all" ? configs.length : configs.filter((c) => of(c) === f).length);
  const needle = q.trim().toLowerCase();
  // Search reaches details the cards do not show (database, host, user), so a server can be found by its address.
  const shown = configs.filter((c) => (env === "all" || of(c) === env) && (!needle || [c.name, c.database, c.host, c.user, c.environment ? ENV_LABEL[c.environment] : "no environment"].some((s) => s.toLowerCase().includes(needle))));
  const connected = configs.filter((c) => sessions[c.id]?.status === "open").length;
  const active = useStore((s) => s.active);
  // All: what is open comes first, then each environment, keeping the saved order inside every group.
  const groups: { id: string; label: string | null; items: ConnConfig[] }[] =
    env === "all"
      ? [{ id: "live", label: "Connected", items: shown.filter((c) => isLive(sessions[c.id])) }, ...GROUPS.map((g) => ({ id: g.id, label: g.label, items: shown.filter((c) => of(c) === g.id && !isLive(sessions[c.id])) }))].filter((g) => g.items.length)
      : [{ id: env, label: null, items: shown }];

  const body = (
    <div className="cm">
      <header className="cm-head">
        <div>
          <h2 className="cm-title">Connections</h2>
          {configs.length > 0 && (
            <div className="cm-sub">
              {plural(configs.length, "connection")}
              {connected > 0 && ` · ${connected} connected`}
            </div>
          )}
        </div>
        <div className="cm-acts">
          <button className="btn" onClick={() => void importConnections()}>
            Import connections…
          </button>
          <button className="btn primary" onClick={() => editConnection(null)}>
            <Plus size={12} weight="bold" /> New connection
          </button>
          {!embedded && (
            <button className="btn icon" onClick={() => set({ manager: false })} aria-label="Back to the workspace" data-tip="Back to the workspace  Esc">
              <X size={14} />
            </button>
          )}
        </div>
      </header>
      {!loaded && <div className="wl-note">Loading connections…</div>}
      {loadError && <div className="wl-err" role="alert">{errText(loadError)}</div>}
      {loaded && configs.length === 0 && !loadError && (
        <div className="cm-empty">
          <p className="wl-note">Add a PostgreSQL or MySQL server to browse its tables, follow relations and inspect JSON. Reads run in read-only transactions; a change waits for your Commit or Roll Back.</p>
          <div className="wl-acts">
            <button className="btn primary" onClick={() => editConnection(null)}>
              New connection
            </button>
            <button className="btn outline" onClick={() => void importConnections()}>
              Import connections…
            </button>
          </div>
        </div>
      )}
      {configs.length > 0 && (
        <>
          <div className="cm-bar">
            <div className="field cm-search">
              <MagnifyingGlass size={12} className="dim" />
              <input
                {...text}
                ref={search}
                autoFocus={!embedded}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  // Escape clears the search first; the next one leaves. ↓ moves into the gallery.
                  if (e.key === "Escape" && q) (e.stopPropagation(), e.nativeEvent.stopImmediatePropagation(), setQ(""));
                  if (e.key === "ArrowDown") (e.preventDefault(), document.querySelector<HTMLElement>(".cm-gallery .cm-open")?.focus());
                }}
                placeholder="Search connections"
                aria-label="Search connections by name, database, host or environment"
              />
            </div>
            <div className="seg cm-filter" role="group" aria-label="Environment">
              {FILTERS.map((f) => (
                <button key={f.id} type="button" className={`${env === f.id ? "on" : ""} ${f.id === "production" ? "prod" : ""}`} aria-pressed={env === f.id} onClick={() => setEnv(f.id)}>
                  {f.label} <span className="cm-n">{count(f.id)}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="cm-gallery" onKeyDown={moveFocus}>
            {groups.map((g) => (
              <section key={g.id} className="cm-group" aria-label={g.label ?? undefined}>
                {g.label && (
                  <h3 className="cm-group-h">
                    {g.label} <span className="cm-n">{g.items.length}</span>
                  </h3>
                )}
                <div className="cm-grid" role="list">
                  {g.items.map((c) => (
                    <ConnCard key={c.id} c={c} st={sessions[c.id]} current={c.id === active} />
                  ))}
                </div>
              </section>
            ))}
            {!shown.length && (
              <div className="cm-none">
                No connection matches{needle ? ` “${q}”` : ""}
                {env !== "all" ? ` in ${FILTERS.find((f) => f.id === env)!.label}` : ""}.{" "}
                <button className="cs-act" onClick={() => (setQ(""), setEnv("all"), search.current?.focus())}>
                  Show all
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
  if (embedded) return <div className="wl">{body}</div>;
  // .scrim: the workspace's own key handlers stand down while this covers it (the same rule every sheet uses).
  return (
    <div className="scrim cm-layer" role="region" aria-label="Connections">
      {body}
    </div>
  );
}

function Status({ c, st }: { c: ConnConfig; st: SessionState | undefined }) {
  if (!st)
    return (
      <span className="cm-st idle" data-tip="Not connected">
        <span className="cm-dot idle" role="img" aria-label="Not connected" />
      </span>
    );
  if (st.status === "open")
    return (
      <span className="cm-st open" data-tip={st.session?.database && st.session.database !== c.database ? `Connected to ${st.session.database}` : undefined}>
        <span className="cm-dot open" />
        Connected
      </span>
    );
  if (st.status === "connecting")
    return (
      <span className="cm-st">
        <span className="cm-dot busy" />
        Connecting…
      </span>
    );
  const why = st.error ? oneLine(st.error, c) : undefined;
  return (
    <span className="cm-st bad" data-tip={why}>
      <span className="cm-dot bad" />
      {st.status === "lost" ? "Connection lost" : "Could not connect"}
    </span>
  );
}

/** One connection: its name, engine, environment and state. The card opens it; everything else is in its ··· menu. */
function ConnCard({ c, st, current }: { c: ConnConfig; st: SessionState | undefined; current: boolean }) {
  const pop = usePop();
  const [test, setTest] = useState<{ ok: true; text: string } | { ok: false; error: unknown } | "busy" | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const hasTab = useStore((s) => s.tabs.some((t) => t.id === c.id));
  const live = isLive(st);
  const pending = needsReconnect(c, st);

  const runTest = async () => {
    setTest("busy");
    try {
      const r = await api.testConnection(c, null);
      setTest({ ok: true, text: `${r.serverVersion} · ${r.ms} ms` });
    } catch (error) {
      setTest({ ok: false, error });
    }
  };
  // Applying saved edits: a changed database is opened; otherwise the tab returns to the database it was in.
  // A failed reconnect leaves the earlier session running (live.connect never drops a usable one); say why here.
  const [failed, setFailed] = useState<unknown>(null);
  const reconnect = async () => {
    setFailed(null);
    const was = st?.applied ? (JSON.parse(st.applied) as unknown[])[3] : c.database;
    const r = await connectTab(c.id, was !== c.database ? { database: c.database || null } : {});
    if (r.status !== "open") setFailed(r.error ?? "Could not connect.");
  };
  const remove = async () => {
    setBusy(true);
    try {
      // Closes the session first, then forgets the settings and the Keychain password; its tab goes with it.
      if (!(await useLive.getState().remove(c.id))) (setBusy(false), setConfirm(false));
    } catch (e) {
      // A Keychain failure after the connection was removed: it is gone, and the message says so (live.remove).
      useStore.getState().notify(isDbError(e) && e.kind === "keychain" ? e.message : `Could not delete ${c.name}: ${errText(e)}`);
      setBusy(false);
      setConfirm(false);
    }
  };
  const act = (f: () => void) => () => (pop.close(), f());

  return (
    <div className={`cm-card${live ? " live" : ""}${current && live ? " cur" : ""}${pop.at ? " menu" : ""}`} role="listitem">
      <div className="cm-top">
        <span className="cm-eng" data-tip={ENGINE_NAME[c.engine]}>
          <Mark engine={c.engine} />
        </span>
        <button className="cm-open" onClick={() => void openConnectionTab(c.id)} data-tip={c.name.length > 28 ? c.name : undefined}>
          <span className="cm-nm">{c.name}</span>
        </button>
        <button className="btn icon cm-more" onClick={pop.open} aria-label={`Actions for ${c.name}`} aria-haspopup="menu">
          <DotsThree size={16} weight="bold" />
        </button>
      </div>
      <div className="cm-meta">
        {c.environment ? <EnvBadge env={c.environment} /> : <SetEnvironment c={c} />}
        <Status c={c} st={st} />
      </div>
      {pending && (
        <div className="cm-pending">
          {st?.credentials === "new"
            ? "New password saved. The current session still uses the previous one until you reconnect."
            : st?.credentials === "cleared"
              ? "Password removed. The current session still signs in with the previous one until you reconnect."
              : "Saved changes apply when you reconnect."}{" "}
          <button className="cs-act" disabled={st?.status === "connecting"} onClick={() => void reconnect()}>
            {st?.status === "connecting" ? "Reconnecting…" : "Reconnect now"}
          </button>
        </div>
      )}
      {failed != null && (
        <div className="cm-test bad">
          <WarningCircle size={12} weight="fill" /> Reconnect failed. {oneLine(failed, c)}
          {st?.status === "open" ? " The current session is still running." : ""}
        </div>
      )}
      {test === "busy" && <div className="cm-test dim">Testing…</div>}
      {test && test !== "busy" && test.ok && (
        <div className="cm-test ok">
          <CheckCircle size={12} weight="fill" /> Connection works · {test.text}
        </div>
      )}
      {test && test !== "busy" && !test.ok && (
        <div className="cm-test bad">
          <WarningCircle size={12} weight="fill" /> {oneLine(test.error, c)}
        </div>
      )}
      {confirm && (
        <div className="cm-confirm" role="alert">
          <span>
            Delete <b>{c.name}</b>?{live ? ` Its session closes${hasTab ? " and its tab goes away" : ""}.` : ""} The saved password is removed from the Keychain. This cannot be undone.
          </span>
          <button className="btn outline cs-danger" disabled={busy} onClick={() => void remove()}>
            Delete
          </button>
          <button className="btn" autoFocus disabled={busy} onClick={() => setConfirm(false)}>
            Cancel
          </button>
        </div>
      )}
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} align="end" width={200}>
          <button className="item" onClick={act(() => void openConnectionTab(c.id))}>
            <span className="grow">{live ? "Open" : "Connect"}</span>
          </button>
          <hr />
          <button className="item" disabled={test === "busy"} onClick={act(() => void runTest())} data-tip="Connect once with the saved settings and close again. Opens no tab.">
            <span className="grow">Test</span>
          </button>
          <button className="item" onClick={act(() => editConnection(c))}>
            <span className="grow">Edit…</span>
          </button>
          <button className="item" onClick={act(() => duplicateConnection(c))}>
            <span className="grow">Duplicate…</span>
          </button>
          {live && (
            <button className="item" onClick={act(() => void useLive.getState().disconnect(c.id))} data-tip="Close the session. Its tab stays, ready to reconnect.">
              <span className="grow">Disconnect</span>
            </button>
          )}
          <hr />
          <button className="item cs-danger" onClick={act(() => setConfirm(true))}>
            <span className="grow">Delete…</span>
          </button>
        </Popover>
      )}
    </div>
  );
}
