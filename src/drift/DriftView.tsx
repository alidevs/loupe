// The Schema Drift Explorer: choose a source and a target connection, compare their schema metadata, and explore the
// differences: an overview with findings, a filterable object tree, and a side-by-side detail with a plain-English
// explanation and a migration SQL preview. Read-only end to end; nothing here can run the SQL it shows.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { ArrowRight, ArrowsLeftRight, CaretRight, Check, Copy, Eye, GitDiff, ListBullets, MagnifyingGlass, Table as TableIcon, WarningCircle } from "@phosphor-icons/react";
import { create } from "zustand";
import { api, isDbError, requestId, type ConnConfig, type DbError } from "../data/api";
import { useLive } from "../data/live";
import { clock } from "../lib/format";
import { copy, useStore } from "../store";
import { EnvBadge } from "../ui/Env";
import { EngineMark } from "../shell/Titlebar";
import { lexJson, Toks } from "../ui/Syntax";
import { breaking, explainItem, findings, sideName, summarize, type Finding, type Risk } from "./explain";
import { migration, type Stmt } from "./migrate";
import type { Comparison, Item, Kind, Row, Status, Step } from "./types";
import "../styles/drift.css";

const TIMEOUT_MS = 120_000;
const SAVED = "loupe.drift.v1";

type Filter = "diff" | "added" | "removed" | "modified" | "breaking" | "uncertain" | "all";
interface Pair {
  src: string;
  dst: string;
  on: boolean;
}
interface PageState {
  source: string;
  target: string;
  pairs: Pair[];
  phase: "setup" | "running" | "done" | "error";
  rid: string | null;
  progress: { source?: Step; target?: Step };
  result: Comparison | null;
  error: DbError | null;
  sel: string | null;
  filter: Filter;
  q: string;
  open: Record<string, boolean>;
}

const saved = (): { source: string; target: string } => {
  try {
    const v = JSON.parse(localStorage.getItem(SAVED) ?? "{}");
    return { source: typeof v.source === "string" ? v.source : "", target: typeof v.target === "string" ? v.target : "" };
  } catch {
    return { source: "", target: "" };
  }
};

/** Each comparison page keeps its own state across page switches (not across restarts: results go stale). */
const useDrift = create<{ pages: Record<string, PageState>; patch: (page: string, p: Partial<PageState> | ((s: PageState) => Partial<PageState>)) => void }>((set) => ({
  pages: {},
  patch: (page, p) =>
    set((s) => {
      const cur = s.pages[page] ?? fresh();
      return { pages: { ...s.pages, [page]: { ...cur, ...(typeof p === "function" ? p(cur) : p) } } };
    }),
}));
const fresh = (): PageState => ({ ...saved(), pairs: [], phase: "setup", rid: null, progress: {}, result: null, error: null, sel: null, filter: "diff", q: "", open: {} });

/** Text with `code` spans. */
function Rich({ s }: { s: string }) {
  const parts = s.split("`");
  return <>{parts.map((p, i) => (i % 2 ? <code key={i}>{p}</code> : p))}</>;
}

const errText = (e: unknown) => (isDbError(e) ? e.message : String(e));

export function DriftView() {
  const page = useStore((s) => s.page) || "none";
  const st = useDrift((s) => s.pages[page]) ?? fresh();
  const patch = (p: Partial<PageState> | ((s: PageState) => Partial<PageState>)) => useDrift.getState().patch(page, p);

  // Progress events for this page's comparison.
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const off = listen<{ requestId: string; side: "source" | "target" } & Step>("drift-progress", (e) => {
      const cur = useDrift.getState().pages[page];
      if (!cur || cur.rid !== e.payload.requestId) return;
      const { side, done, total, label } = e.payload;
      patch((s) => ({ progress: { ...s.progress, [side]: { done, total, label } } }));
    });
    return () => void off.then((f) => f());
  }, [page]);

  if (st.phase === "done" && st.result) return <Results st={st} patch={patch} />;
  return <Setup st={st} patch={patch} />;
}

/* Setup ---------------------------------------------------------------------------------------------------------- */

function ConnPick({ label, hint, value, onPick, configs, other }: { label: string; hint: string; value: string; onPick: (id: string) => void; configs: ConnConfig[]; other: ConnConfig | undefined }) {
  const c = configs.find((x) => x.id === value);
  const status = useLive((s) => (value ? s.sessions[value]?.status : undefined));
  return (
    <div className="dr-pick">
      <span className="label">{label}</span>
      <span className="dim">{hint}</span>
      <label className="field">
        <select value={value} onChange={(e) => onPick(e.target.value)} aria-label={label}>
          <option value="">Choose a connection…</option>
          {configs.map((x) => (
            <option key={x.id} value={x.id} disabled={!!other && other.engine !== x.engine}>
              {x.name}
              {x.environment ? ` · ${x.environment}` : ""}
              {other && other.engine !== x.engine ? " (other engine)" : ""}
            </option>
          ))}
        </select>
      </label>
      {c && (
        <div className="dr-pick-meta">
          <EngineMark engine={c.engine} />
          <EnvBadge env={c.environment} />
          <span className="mono dim">{`${c.host}:${c.port}${c.database ? "/" + c.database : ""}`}</span>
          <span className={`dr-st ${status ?? "closed"}`}>{status === "open" ? "connected" : status === "connecting" ? "connecting…" : status === "lost" ? "connection lost" : "not connected"}</span>
        </div>
      )}
    </div>
  );
}

function Setup({ st, patch }: { st: PageState; patch: (p: Partial<PageState> | ((s: PageState) => Partial<PageState>)) => void }) {
  const configs = useLive((s) => s.configs);
  const sessions = useLive((s) => s.sessions);
  const src = configs.find((c) => c.id === st.source);
  const dst = configs.find((c) => c.id === st.target);
  const open = (id: string) => sessions[id]?.status === "open";
  const ready = !!src && !!dst && open(src.id) && open(dst.id);
  const [lists, setLists] = useState<{ src: string[]; dst: string[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const pick = (side: "source" | "target", id: string) => {
    patch({ [side]: id, pairs: [], phase: "setup", error: null } as Partial<PageState>);
    setLists(null);
    setErr(null);
    const s = saved();
    localStorage.setItem(SAVED, JSON.stringify({ ...s, [side]: id }));
  };

  // With both connected: their schema lists, and a default pairing (same names; MySQL: the two connected databases).
  useEffect(() => {
    if (!ready) return;
    let gone = false;
    (async () => {
      try {
        const [a, b] = await Promise.all([api.driftSchemas(src!.id, requestId("drift-ls")), api.driftSchemas(dst!.id, requestId("drift-ls"))]);
        if (gone) return;
        setLists({ src: a, dst: b });
        if (!st.pairs.length) {
          const sdb = sessions[src!.id]?.session?.database ?? "";
          const ddb = sessions[dst!.id]?.session?.database ?? "";
          const pairs =
            src!.engine === "mysql"
              ? a.map((n) => ({ src: n, dst: n === sdb ? ddb || n : b.includes(n) ? n : n, on: n === sdb }))
              : a.map((n) => ({ src: n, dst: n, on: b.includes(n) && (n === "public" || !a.includes("public")) }));
          patch({ pairs });
        }
      } catch (e) {
        if (!gone) setErr(errText(e));
      }
    })();
    return () => void (gone = true);
  }, [ready, src?.id, dst?.id]);

  const connectBoth = async () => {
    setErr(null);
    for (const c of [src!, dst!]) {
      if (open(c.id)) continue;
      setBusy(`Connecting to ${c.name}…`);
      const r = await useLive.getState().connect(c.id);
      if (r.status !== "open") {
        setBusy(null);
        return setErr(`${c.name}: ${r.error ? errText(r.error) : "could not connect."}`);
      }
    }
    setBusy(null);
  };

  const chosen = st.pairs.filter((p) => p.on);
  const run = async () => {
    const rid = requestId("drift");
    patch({ phase: "running", rid, progress: {}, error: null, result: null, sel: null });
    try {
      const result = await api.compareSchemas(src!.id, dst!.id, chosen.map((p) => [p.src, p.dst]), rid, TIMEOUT_MS);
      // A newer comparison (or a closed page) has taken over: this result is no longer wanted.
      if (!Object.values(useDrift.getState().pages).some((p) => p.rid === rid)) return;
      patch({ phase: "done", result, open: {} });
    } catch (e) {
      patch({ phase: "error", error: isDbError(e) ? e : { kind: "db", message: String(e), code: null, position: null, detail: null, hint: null } });
    }
  };
  const cancel = () => st.rid && void api.cancelComparison(st.rid);

  const running = st.phase === "running";
  return (
    <div className="dr-setup">
      <div className="dr-setup-in">
        <span className="label">Schema drift</span>
        <h2 className="dr-h">Compare two connections' schemas</h2>
        <p className="dr-note">
          Reads both servers' catalogs, read-only, and shows what would have to change in the <b>target</b> to match the <b>source</b>. Table rows are never read, and Loupe does not run any migration.
        </p>
        <div className="dr-pair">
          <ConnPick label="Source" hint="The connection to match." value={st.source} onPick={(id) => pick("source", id)} configs={configs} other={dst} />
          <button className="btn icon dr-swap" aria-label="Swap source and target" data-tip="Swap" disabled={running} onClick={() => (pick("source", st.target), pick("target", st.source))}>
            <ArrowsLeftRight size={14} />
          </button>
          <ConnPick label="Target" hint="The connection to change." value={st.target} onPick={(id) => pick("target", id)} configs={configs} other={src} />
        </div>
        {src && dst && (
          <div className="dr-dir">
            <b>{src.name}</b> <ArrowRight size={12} /> <b>{dst.name}</b>
            <span className="dim"> · what {dst.name} would need to match {src.name}</span>
          </div>
        )}
        {src && dst && !ready && (
          <div className="dr-connect">
            <p className="dr-note">Both connections must be open to list their schemas. Connecting does not change any open workspace.</p>
            <button className="btn primary" disabled={!!busy} onClick={() => void connectBoth()}>
              {busy ?? "Connect both"}
            </button>
          </div>
        )}
        {ready && lists && (
          <div className="dr-schemas">
            <div className="dr-sch-head">
              <span>Schemas to compare</span>
              <span className="dim">
                {src!.name} <ArrowRight size={10} /> {dst!.name}
              </span>
            </div>
            <div className="dr-sch-list">
              {st.pairs.map((p, i) => (
                <div key={p.src} className="dr-sch">
                  <label className="toggle">
                    <input type="checkbox" checked={p.on} disabled={running} onChange={() => patch((s) => ({ pairs: s.pairs.map((x, j) => (j === i ? { ...x, on: !x.on } : x)) }))} />
                    <span className="tg">{p.on && <Check size={9} weight="bold" />}</span>
                    <span className="mono">{p.src}</span>
                  </label>
                  <ArrowRight size={11} className="dim" />
                  <label className="field">
                    <select value={p.dst} disabled={running} onChange={(e) => patch((s) => ({ pairs: s.pairs.map((x, j) => (j === i ? { ...x, dst: e.target.value } : x)) }))} aria-label={`Target schema for ${p.src}`}>
                      {!lists.dst.includes(p.src) && <option value={p.src}>{p.src} (not in target)</option>}
                      {lists.dst.map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              ))}
            </div>
          </div>
        )}
        {ready && !lists && !err && <p className="dim">Listing schemas…</p>}
        {err && <p className="dr-err" role="alert">{err}</p>}
        {st.phase === "error" && st.error && (
          <p className="dr-err" role="alert">
            {st.error.kind === "cancelled" ? "Comparison canceled. Nothing was compared." : `The comparison stopped: ${st.error.message.replace(/\.?\s*$/, ".")} Nothing partial is shown.`}
          </p>
        )}
        {running ? (
          <div className="dr-run">
            {(["source", "target"] as const).map((side) => {
              const p = st.progress[side];
              const c = side === "source" ? src : dst;
              return (
                <div key={side} className="dr-prog">
                  <span className="dr-prog-n">{c?.name}</span>
                  <span className="dr-bar">
                    <i style={{ width: `${p ? Math.round((p.done / Math.max(p.total, 1)) * 100) : 4}%` }} />
                  </span>
                  <span className="dim">{p ? (p.done >= p.total ? "done" : `reading ${p.label}…`) : "starting…"}</span>
                </div>
              );
            })}
            <button className="btn outline" onClick={cancel}>
              Cancel <kbd>⌘.</kbd>
            </button>
          </div>
        ) : (
          ready &&
          lists && (
            <div className="dr-go">
              <button className="btn primary" disabled={!chosen.length} onClick={() => void run()}>
                <GitDiff size={12} /> Compare {chosen.length > 1 ? `${chosen.length} schemas` : ""}
              </button>
              <span className="dim">Reads metadata only. Both sides are read at about the same time, not at the same instant.</span>
            </div>
          )
        )}
      </div>
      <CancelKey on={running} cancel={cancel} />
    </div>
  );
}

/** Tree rows: Enter or Space opens one; ↑/↓ move between visible rows and open them. */
function rowKey(e: React.KeyboardEvent<HTMLElement>, open: () => void) {
  if (e.key === "Enter" || e.key === " ") return void (e.preventDefault(), open());
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  e.preventDefault();
  const rows = [...(e.currentTarget.closest(".dr-tree")?.querySelectorAll<HTMLElement>(".dr-row") ?? [])];
  const next = rows[rows.indexOf(e.currentTarget) + (e.key === "ArrowDown" ? 1 : -1)];
  next?.focus();
  next?.click();
}

function CancelKey({ on, cancel }: { on: boolean; cancel: () => void }) {
  useEffect(() => {
    if (!on) return;
    const k = (e: KeyboardEvent) => e.key === "." && (e.metaKey || e.ctrlKey) && (e.preventDefault(), cancel());
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [on]);
  return null;
}

/* Results -------------------------------------------------------------------------------------------------------- */

const KIND_LABEL: Record<Kind, string> = { schema: "Schema", table: "Table", column: "Column", index: "Index", constraint: "Constraint", view: "View", enum: "Enum type", sequence: "Sequence" };
const MARK: Record<Status, string> = { added: "+", removed: "−", modified: "~", same: "=", uncertain: "?" };
const FILTERS: [Filter, string][] = [
  ["diff", "All differences"],
  ["added", "Only in source"],
  ["removed", "Only in target"],
  ["modified", "Differs"],
  ["breaking", "Potentially breaking"],
  ["uncertain", "Can't tell"],
  ["all", "Everything"],
];

/** "Only in Core Staging" etc.: statuses said with the connections' names. */
function statusText(s: Status, cmp: Comparison) {
  if (s === "added") return `Only in ${sideName(cmp, "source")}`;
  if (s === "removed") return `Only in ${sideName(cmp, "target")}`;
  if (s === "modified") return "Differs";
  if (s === "uncertain") return "Can't tell";
  return "Same";
}

const qualified = (it: Item) => [it.schema, it.table, it.kind === "table" || it.kind === "schema" ? null : it.name].filter(Boolean).join(".") || it.name;

function Results({ st, patch }: { st: PageState; patch: (p: Partial<PageState> | ((s: PageState) => Partial<PageState>)) => void }) {
  const cmp = st.result!;
  const byId = useMemo(() => new Map(cmp.items.map((i) => [i.id, i])), [cmp]);
  const kids = useMemo(() => {
    const m = new Map<string, Item[]>();
    for (const i of cmp.items) if (i.parent) m.set(i.parent, [...(m.get(i.parent) ?? []), i]);
    return m;
  }, [cmp]);
  const isBreaking = useMemo(() => new Set(cmp.items.filter((i) => i.status !== "same" && breaking(i, cmp)).map((i) => i.id)), [cmp]);
  const sel = st.sel ? byId.get(st.sel) ?? null : null;

  const matches = (i: Item) => {
    const f = st.filter;
    const ok = f === "all" ? true : f === "diff" ? i.status !== "same" : f === "breaking" ? isBreaking.has(i.id) : i.status === f;
    if (!ok) return false;
    const q = st.q.trim().toLowerCase();
    return !q || qualified(i).toLowerCase().includes(q);
  };
  // An item shows when it matches, or when something under it does (so its table is there to expand).
  const visible = useMemo(() => {
    const keep = new Set<string>();
    for (const i of cmp.items) {
      if (i.kind === "schema" || !matches(i)) continue;
      keep.add(i.id);
      for (let p = i.parent; p; p = byId.get(p)?.parent ?? null) keep.add(p);
    }
    return keep;
  }, [cmp, st.filter, st.q, isBreaking]);
  const searching = !!st.q.trim() || st.filter !== "diff";

  const pick = (id: string | null) => patch({ sel: id });
  const toggle = (id: string) => patch((s) => ({ open: { ...s.open, [id]: !s.open[id] } }));
  const { source: a, target: b } = cmp;

  const groups: [string, Kind[]][] = [
    ["Tables", ["table"]],
    ["Views", ["view"]],
    ["Types", ["enum"]],
    ["Sequences", ["sequence"]],
  ];
  const schemas = cmp.items.filter((i) => i.kind === "schema");

  return (
    <div className="dr">
      <header className="dr-head">
        <div className="dr-title">
          <span className="dr-side">
            <EngineMark engine={a.engine} /> <b>{a.connName}</b> <EnvBadge env={a.environment} short />
          </span>
          <ArrowRight size={13} className="dr-arrow" />
          <span className="dr-side">
            <b>{b.connName}</b> <EnvBadge env={b.environment} short />
          </span>
        </div>
        <div className="dr-meta dim">
          <span>
            {a.serverVersion} → {b.serverVersion}
          </span>
          <span>·</span>
          <span>
            {Math.max(a.finishedMs, b.finishedMs) - Math.min(a.startedMs, b.startedMs) < 60_000
              ? `read at ${clock(Math.min(a.startedMs, b.startedMs))}, both within ${Math.max(1, Math.round((Math.max(a.finishedMs, b.finishedMs) - Math.min(a.startedMs, b.startedMs)) / 1000))} s`
              : `read ${clock(a.startedMs)}–${clock(a.finishedMs)} and ${clock(b.startedMs)}–${clock(b.finishedMs)}`}
          </span>
          <span>·</span>
          <span>{cmp.pairs.map(([s, t]) => (s === t ? s : `${s} → ${t}`)).join(", ")}</span>
        </div>
        <span className="dr-fill" />
        <button className="btn outline" onClick={() => patch({ phase: "setup", result: null, sel: null })}>
          Change comparison…
        </button>
      </header>
      {!cmp.complete && (
        <div className="banner" role="status">
          <WarningCircle size={14} weight="fill" />
          <span className="banner-text">
            <b>Partial comparison.</b> This account cannot see every object in some schemas, so objects missing on one side are shown as “Can't tell”, not as differences.
          </span>
        </div>
      )}
      <div className="dr-body">
        <aside className="dr-tree" aria-label="Compared objects">
          <div className="dr-search">
            <label className="field">
              <MagnifyingGlass size={12} weight="bold" />
              <input placeholder="Find an object" aria-label="Find an object" value={st.q} onChange={(e) => patch({ q: e.target.value })} />
            </label>
            <div className="dr-filters" role="radiogroup" aria-label="Show">
              {FILTERS.map(([f, label]) => (
                <button key={f} role="radio" aria-checked={st.filter === f} className={`dr-chip${st.filter === f ? " on" : ""}`} onClick={() => patch({ filter: f })}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="dr-list">
            <button className={`dr-row top${!sel ? " on" : ""}`} onClick={() => pick(null)} onKeyDown={(e) => rowKey(e, () => pick(null))}>
              <ListBullets size={13} /> Overview
            </button>
            {schemas.map((s) => (
              <section key={s.id}>
                <button className={`dr-row sch ${s.status}${st.sel === s.id ? " on" : ""}`} onClick={() => pick(s.id)} onKeyDown={(e) => rowKey(e, () => pick(s.id))}>
                  <span className="dr-mark" role="img" aria-label={statusText(s.status, cmp)}>{MARK[s.status]}</span>
                  <span className="mono">{s.name}</span>
                  {s.targetName && <span className="dim mono"> → {s.targetName}</span>}
                </button>
                {groups.map(([label, kinds]) => {
                  const rows = cmp.items.filter((i) => i.parent === s.id && kinds.includes(i.kind) && visible.has(i.id));
                  if (!rows.length) return null;
                  return (
                    <div key={label} className="dr-grp">
                      <div className="dr-grp-h">
                        {label} <span className="dim">{rows.length}</span>
                      </div>
                      {rows.map((i) => {
                        const children = (kids.get(i.id) ?? []).filter((c) => visible.has(c.id));
                        const expanded = st.open[i.id] ?? (searching && children.length > 0 && children.length <= 12);
                        return (
                          <div key={i.id}>
                            <div className={`dr-row ${i.status}${st.sel === i.id ? " on" : ""}`} onClick={() => pick(i.id)} role="button" tabIndex={0} onKeyDown={(e) => rowKey(e, () => pick(i.id))}>
                              {children.length ? (
                                <button className={`dr-car${expanded ? " open" : ""}`} aria-label={`${expanded ? "Collapse" : "Expand"} ${i.name}`} aria-expanded={expanded} onClick={(e) => (e.stopPropagation(), toggle(i.id))}>
                                  <CaretRight size={9} weight="bold" />
                                </button>
                              ) : (
                                <span className="dr-car" />
                              )}
                              <span className="dr-mark" role="img" aria-label={statusText(i.status, cmp)}>{MARK[i.status]}</span>
                              {i.kind === "view" ? <Eye size={12} className="ico" /> : <TableIcon size={12} className="ico" />}
                              <span className="dr-nm mono">{i.name}</span>
                              {isBreaking.has(i.id) && <WarningCircle size={11} weight="fill" className="dr-warn" role="img" aria-label="Potentially breaking" />}
                              {children.length > 0 && <span className="dr-ct dim">{children.filter((c) => c.status !== "same").length || ""}</span>}
                            </div>
                            {expanded &&
                              children.map((c) => (
                                <div key={c.id} className={`dr-row kid ${c.status}${st.sel === c.id ? " on" : ""}`} onClick={() => pick(c.id)} role="button" tabIndex={0} onKeyDown={(e) => rowKey(e, () => pick(c.id))}>
                                  <span className="dr-mark" role="img" aria-label={statusText(c.status, cmp)}>{MARK[c.status]}</span>
                                  <span className="dr-k dim">{c.kind === "column" ? "col" : c.kind === "index" ? "idx" : "con"}</span>
                                  <span className="dr-nm mono">{c.name}</span>
                                  {isBreaking.has(c.id) && <WarningCircle size={11} weight="fill" className="dr-warn" role="img" aria-label="Potentially breaking" />}
                                </div>
                              ))}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </section>
            ))}
            {visible.size === 0 && <p className="dr-none dim">{st.filter === "diff" && !st.q ? "No differences detected in the inspected metadata." : "No objects match. Clear the search or choose All differences."}</p>}
          </div>
          <div className="dr-legend dim">
            <span>
              <b className="added">+</b> only in {a.connName}
            </span>
            <span>
              <b className="removed">−</b> only in {b.connName}
            </span>
            <span>
              <b className="modified">~</b> differs
            </span>
            <span>
              <b className="uncertain">?</b> can't tell
            </span>
          </div>
        </aside>
        <section className="dr-detail" key={st.sel ?? "overview"}>
          {sel ? <Detail item={sel} cmp={cmp} kids={kids.get(sel.id) ?? []} onPick={pick} /> : <Overview cmp={cmp} onPick={pick} />}
        </section>
      </div>
    </div>
  );
}

/* Overview ------------------------------------------------------------------------------------------------------- */

const RISK: Record<Risk, string> = { none: "Unlikely to break anything", structural: "Follows from the schema", data: "Depends on existing data", unknown: "Can't tell" };
const CONF = { high: "High confidence", medium: "Medium confidence", low: "Low confidence" };

/** "2 only in Core Staging · 1 only in Core Production · 3 differ", for one or more kinds of object. */
const split = (cmp: Comparison, ...kinds: Kind[]) => {
  const xs = cmp.items.filter((i) => kinds.includes(i.kind));
  const n = (s: Status) => xs.filter((i) => i.status === s).length;
  return `${n("added")} only in ${cmp.source.connName} · ${n("removed")} only in ${cmp.target.connName} · ${n("modified")} differ`;
};

function Overview({ cmp, onPick }: { cmp: Comparison; onPick: (id: string) => void }) {
  const sum = useMemo(() => summarize(cmp), [cmp]);
  const found = useMemo(() => findings(cmp), [cmp]);
  const byId = useMemo(() => new Map(cmp.items.map((i) => [i.id, i])), [cmp]);
  const differences = cmp.items.some((i) => i.status !== "same" && i.kind !== "schema") || cmp.items.some((i) => i.kind === "schema" && i.status !== "same");
  const cards: [string, ReactNode, string][] = [
    ["Tables", sum.tables.added + sum.tables.removed + sum.tables.modified, `${sum.tables.added} only in ${cmp.source.connName} · ${sum.tables.removed} only in ${cmp.target.connName} · ${sum.tables.modified} differ`],
    ["Columns", sum.columns, split(cmp, "column")],
    ["Indexes", sum.indexes, split(cmp, "index")],
    ["Constraints", sum.constraints, split(cmp, "constraint")],
    ["Views", sum.views, split(cmp, "view")],
    ["Types & sequences", sum.enums + sum.sequences, split(cmp, "enum", "sequence")],
  ];
  return (
    <div className="dr-ov">
      {differences ? (
        <div className="dr-cards">
          {cards.map(([t, n, sub]) => (
            <div key={t} className={`dr-card${n ? "" : " zero"}`}>
              <span className="label">{t}</span>
              <b>{n}</b>
              <span className="dim">{sub}</span>
            </div>
          ))}
          {sum.uncertain > 0 && (
            <div className="dr-card unc">
              <span className="label">Can't tell</span>
              <b>{sum.uncertain}</b>
              <span className="dim">not provably equal or different</span>
            </div>
          )}
        </div>
      ) : (
        <div className="dr-clean">
          <h3>No differences detected in the inspected metadata.</h3>
          <p>
            Compared tables, columns, indexes, constraints{cmp.source.engine === "postgres" ? ", views, enum types and sequences" : " and views"} in {cmp.pairs.length === 1 ? "this schema" : "these schemas"}. This does not mean the databases are operationally identical: data, privileges, functions, triggers and server settings were not compared.
          </p>
        </div>
      )}
      {found.length > 0 && (
        <section className="dr-finds">
          <h4>Findings</h4>
          {found.map((f) => (
            <FindingCard key={f.key} f={f} byId={byId} onPick={onPick} />
          ))}
        </section>
      )}
      <p className="dr-foot dim">
        {cmp.source.connName} was read at {clock(cmp.source.startedMs)} and {cmp.target.connName} at {clock(cmp.target.startedMs)}. The two reads were close in time but not simultaneous; a change made meanwhile would not show. {cmp.items.filter((i) => i.status === "same" && i.kind !== "schema").length} objects compared equal.
      </p>
    </div>
  );
}

function FindingCard({ f, byId, onPick }: { f: Finding; byId: Map<string, Item>; onPick: (id: string) => void }) {
  return (
    <article className={`dr-find ${f.risk}`}>
      <div className="dr-find-h">
        <WarningCircle size={13} weight="fill" />
        <b>
          <Rich s={f.title} />
        </b>
        <span className={`dr-conf ${f.confidence}`}>{CONF[f.confidence]}</span>
      </div>
      <p>
        <Rich s={f.detail} />
      </p>
      {f.items.length > 0 && (
        <div className="dr-find-items">
          {f.items.slice(0, 12).map((id) => {
            const i = byId.get(id);
            return i ? (
              <button key={id} className="dr-pill mono" onClick={() => onPick(id)}>
                {qualified(i)}
              </button>
            ) : null;
          })}
          {f.items.length > 12 && <span className="dim">and {f.items.length - 12} more</span>}
        </div>
      )}
    </article>
  );
}

/* Detail --------------------------------------------------------------------------------------------------------- */

function PropTable({ rows, cmp }: { rows: Row[]; cmp: Comparison }) {
  const [all, setAll] = useState(false);
  // Differences first; matching properties (and ones neither side has) wait behind a toggle, so the table shows what changed.
  const loud = (r: Row) => r.change === "changed" || r.change === "uncertain" || (r.change === "info" && r.source !== r.target);
  const present = rows.filter((r) => r.source != null || r.target != null);
  const key = present.filter(loud);
  const quiet = present.filter((r) => !loud(r));
  const shown = key.length && !all ? key : [...key, ...quiet];
  if (!present.length) return null;
  return (
    <>
      <table className="dr-props">
        <thead>
          <tr>
            <th>Property</th>
            <th>{cmp.source.connName}</th>
            <th>{cmp.target.connName}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => (
            <tr key={r.prop} className={r.change}>
              <th scope="row">
                {r.prop}
                {r.change === "info" && r.source !== r.target && (
                  <span className="dr-tag" data-tip="Shown for reference; not counted as a difference">
                    not counted
                  </span>
                )}
                {r.change === "uncertain" && <span className="dr-tag unc">can't tell</span>}
              </th>
              <td className="mono">{r.source ?? <span className="dr-absent">—</span>}</td>
              <td className="mono">{r.target ?? <span className="dr-absent">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {key.length > 0 && quiet.length > 0 && (
        <button className="dr-more-rows" aria-expanded={all} onClick={() => setAll((x) => !x)}>
          <CaretRight size={9} weight="bold" /> {all ? "Hide" : "Show"} {quiet.length} matching {quiet.length === 1 ? "property" : "properties"}
        </button>
      )}
    </>
  );
}

/** A definition worth reading whole, per kind. */
function definition(item: Item, side: "source" | "target"): string | null {
  const o = item[side] as Record<string, unknown> | null;
  if (!o) return null;
  if (typeof o.definition === "string") return o.definition;
  return JSON.stringify(o, null, 2);
}

function Detail({ item, cmp, kids, onPick }: { item: Item; cmp: Comparison; kids: Item[]; onPick: (id: string) => void }) {
  const ex = useMemo(() => explainItem(item, cmp), [item, cmp]);
  const [sql, setSql] = useState(false);
  const changed = kids.filter((k) => k.status !== "same");
  const defs = [definition(item, "source"), definition(item, "target")];
  return (
    <div className="dr-d">
      <div className="dr-d-kicker">
        <span>{KIND_LABEL[item.kind]}</span>
        <span className={`dr-status ${item.status}`}>{statusText(item.status, cmp)}</span>
      </div>
      <h3 className="dr-d-title mono">{qualified(item)}</h3>
      {item.targetName && (
        <p className="dr-d-sub dim">
          Called <span className="mono">{item.targetName}</span> in {cmp.target.connName}.
        </p>
      )}
      {ex && (
        <p className="dr-headline">
          <Rich s={ex.headline} />
        </p>
      )}

      <PropTable rows={item.rows} cmp={cmp} />
      {item.notes.length > 0 && (
        <ul className="dr-notes">
          {item.notes.map((n, i) => (
            <li key={i}>
              <Rich s={n} />
            </li>
          ))}
        </ul>
      )}

      {changed.length > 0 && (
        <section className="dr-sec">
          <h4>Differences inside</h4>
          <div className="dr-inside">
            {changed.map((k) => (
              <button key={k.id} className={`dr-row ${k.status}`} onClick={() => onPick(k.id)}>
                <span className="dr-mark" role="img" aria-label={statusText(k.status, cmp)}>{MARK[k.status]}</span>
                <span className="dr-k dim">{KIND_LABEL[k.kind].toLowerCase()}</span>
                <span className="dr-nm mono">{k.name}</span>
                <span className="dim">{statusText(k.status, cmp)}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {ex && (
        <section className="dr-sec dr-ex">
          <h4>What changed?</h4>
          <p>
            <Rich s={ex.what} />
          </p>
          <h4>Why might it matter?</h4>
          <p>
            <Rich s={ex.why} />
          </p>
          {ex.investigate.length > 0 && (
            <>
              <h4>What should I investigate?</h4>
              <ul>
                {ex.investigate.map((s, i) => (
                  <li key={i}>
                    <Rich s={s} />
                  </li>
                ))}
              </ul>
            </>
          )}
          <h4>Could this break something?</h4>
          <p className={`dr-risk ${ex.risk.level}`}>
            <span className="dr-risk-t">{RISK[ex.risk.level]}</span>
            <span>
              <Rich s={ex.risk.text} />
            </span>
          </p>
          {ex.compat.length > 0 && (
            <>
              <h4>{cmp.target.serverVersion} considerations</h4>
              <ul>
                {ex.compat.map((s, i) => (
                  <li key={i}>
                    <Rich s={s} />
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}

      {item.status !== "same" && item.kind !== "schema" && (
        <div className="dr-actions">
          <button className="btn outline" onClick={() => setSql(true)}>
            Preview migration SQL
          </button>
          <span className="dim">
            {cmp.source.connName} → {cmp.target.connName}. A preview only. Loupe does not run it.
          </span>
        </div>
      )}

      {(defs[0] || defs[1]) && (
        <details className="dr-more">
          <summary>
            <CaretRight size={9} weight="bold" /> Full definitions
          </summary>
          <div className="dr-defs">
            {(["source", "target"] as const).map((side, i) => (
              <div key={side}>
                <span className="label">{side === "source" ? cmp.source.connName : cmp.target.connName}</span>
                {defs[i] ? <pre className="mono">{defs[i]!.startsWith("{") ? <Toks toks={lexJson(defs[i]!)} /> : defs[i]}</pre> : <p className="dim">Not present.</p>}
              </div>
            ))}
          </div>
        </details>
      )}
      {sql && <MigrationSheet item={item} cmp={cmp} onClose={() => setSql(false)} />}
    </div>
  );
}

/* Migration preview ---------------------------------------------------------------------------------------------- */

const STMT: Record<Stmt["kind"], string> = { safe: "Low risk", locking: "Locks or rewrites", data: "Depends on data", destructive: "Destructive · commented out" };

function MigrationSheet({ item, cmp, onClose }: { item: Item; cmp: Comparison; onClose: () => void }) {
  const m = useMemo(() => migration(item, cmp), [item, cmp]);
  const close = useRef<HTMLButtonElement>(null);
  const text = m.statements.map((s) => (s.note ? `-- ${s.note.replace(/`/g, "").replace(/\n/g, "\n-- ")}\n${s.sql}` : s.sql)).join("\n\n");
  useEffect(() => {
    close.current?.focus();
    const k = (e: KeyboardEvent) => e.key === "Escape" && (e.stopPropagation(), onClose());
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  }, []);
  return createPortal(
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="cs dr-mig" role="dialog" aria-modal="true" aria-labelledby="dr-mig-t">
        <div className="cs-head">
          <div className="cs-title" id="dr-mig-t">
            Migration SQL preview · <span className="mono">{qualified(item)}</span>
          </div>
        </div>
        <div className="cs-body">
          <p className="dr-mig-dir">
            To make <b>{cmp.target.connName}</b> match <b>{cmp.source.connName}</b>. Loupe does not run this SQL. Review it, test it on a copy, and run it with your usual migration tooling.
          </p>
          {m.prechecks.length > 0 && (
            <section>
              <span className="label">Check first (read-only, run these yourself)</span>
              {m.prechecks.map((p, i) => (
                <pre key={i} className="dr-sql mono">
                  {p}
                </pre>
              ))}
            </section>
          )}
          {m.statements.map((s, i) => (
            <section key={i} className={`dr-stmt ${s.kind}`}>
              <span className={`dr-stmt-k ${s.kind}`}>{STMT[s.kind]}</span>
              {s.note && (
                <p>
                  <Rich s={s.note} />
                </p>
              )}
              <pre className="dr-sql mono">{s.sql}</pre>
            </section>
          ))}
          {m.manual.length > 0 && (
            <section className="dr-manual">
              <span className="label">Needs manual review</span>
              <ul>
                {m.manual.map((s, i) => (
                  <li key={i}>
                    <Rich s={s} />
                  </li>
                ))}
              </ul>
            </section>
          )}
          {!m.statements.length && !m.manual.length && <p className="dim">Nothing to generate for this difference.</p>}
        </div>
        <div className="cs-foot">
          <button className="btn outline" disabled={!m.statements.length} onClick={() => void copy(text, "Copied SQL")}>
            <Copy size={12} /> Copy SQL
          </button>
          <span style={{ flex: 1 }} />
          <button ref={close} className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
