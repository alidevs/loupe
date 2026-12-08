import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { menuKey, openMenu } from "../ui/ContextMenu";
import { ArrowClockwise, BracketsCurly, CaretDown, CaretLeft, CaretRight, ChartBar, ClockCounterClockwise, Code, GitDiff, Graph, IdentificationCard, MagnifyingGlass, Path, PencilSimple, Plugs, Plus, Rows, X } from "@phosphor-icons/react";
import type { ConnConfig } from "../data/api";
import { shortId, tableById, titleOf } from "../data/model";
import { pathText } from "../lib/json";
import { recordOf, resolve, useLoc, useStore, type Loc } from "../store";
import { recKey, useLive, type SessionState } from "../data/live";
import { closeOtherTabs, closeTab, connectTab, NEW_TAB_EVENT, openConnectionTab } from "../data/tabs";
import { EnvBadge } from "../ui/Env";
import { Popover, usePop } from "../ui/Popover";
import { editConnection, importConnections } from "./Connections";
import { databaseMenu } from "./menus";
import { dashboardById, useDashboards } from "../dash/model";
import { queryName, queryTarget, useQueryNames } from "../views/SqlView";
import { useTx } from "../sql/tx";
import { OptionList, SearchBox } from "../ui/Options";

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** What a place in the trail is: where (a table, a query, a dashboard), and what in it (a record, a JSON path), with the
 *  sentence its tooltip reads. `group`: stops with the same group collapse into one (drilling inside a document is one stop). */
export interface Place {
  kind: "table" | "record" | "json" | "diff" | "sql" | "map" | "timeline" | "dashboard" | "history" | "drift";
  where: string;
  what?: string;
  tip: string;
  group: string;
}
export function placeOf(l: Loc): Place {
  const open = resolve(l);
  const t = open ? tableById(open.db, l.table) : undefined;
  const short = l.table.split(".").pop() ?? l.table;
  const base = `${l.conn}|${l.db}|`;
  if (l.doc) {
    const group = `${base}json:${l.doc.table}:${l.doc.pk}:${l.doc.col}:${l.compare ? l.compare.pk + l.compare.col : ""}`;
    const docTable = l.doc.table.split(".").pop() ?? l.doc.table;
    const what = pathText(l.path, l.doc.col);
    return { kind: l.compare ? "diff" : "json", where: docTable, what, tip: `${l.compare ? "Comparing" : "JSON"} ${what} of a ${docTable} record`, group };
  }
  if (l.ws === "history") return { kind: "history", where: "History", tip: "Query history", group: "history" };
  if (l.ws === "drift") return { kind: "drift", where: "Schema drift", tip: "Compare the schemas of two connections", group: "drift" };
  if (l.ws === "dashboard") {
    const name = l.query ? (dashboardById(l.query)?.name ?? "Dashboard") : "Dashboards";
    return { kind: "dashboard", where: name, tip: l.query ? `Dashboard ${name}` : "Dashboards of this connection", group: `${base}dashboard:${l.query ?? ""}` };
  }
  if (l.ws === "sql") {
    const name = queryName(l.conn, l.db, l.query);
    const db = queryTarget(l.conn, l.db, l.query) ?? l.db;
    return { kind: "sql", where: db, what: name, tip: `${name}, a query page running in ${db}`, group: `${base}sql:${l.query ?? ""}` };
  }
  if (l.ws === "schema") return { kind: "map", where: short, tip: `Relationships of ${l.table}`, group: `${base}map:${l.table}` };
  if (l.ws === "timeline") return { kind: "timeline", where: short, what: shortId(l.pk ?? ""), tip: `Timeline of ${l.table} ${l.pk}`, group: `${base}timeline:${l.table}:${l.pk}` };
  if (l.pk != null) {
    // A record without a name column reads as its short key.
    const rec = open && t?.title ? recordOf(l.conn, open.db, l.table, l.pk) : null;
    const what = rec ? titleOf(rec.table, rec.row) : shortId(l.pk);
    return { kind: "record", where: short, what, tip: `Selected record in ${l.table}: ${what}\nKey ${l.pk}`, group: `${base}rec:${l.table}:${l.pk}` };
  }
  return { kind: "table", where: short, tip: `Table ${l.table}, no record selected`, group: `${base}table:${l.table}` };
}

const PLACE_ICON: Record<Place["kind"], typeof Rows> = {
  table: Rows,
  record: IdentificationCard,
  json: BracketsCurly,
  diff: GitDiff,
  sql: Code,
  map: Graph,
  timeline: Path,
  dashboard: ChartBar,
  history: ClockCounterClockwise,
  drift: GitDiff,
};

/** One place: its icon, where it is (dim) and what in it (strong). */
function PlaceText({ p }: { p: Place }) {
  const Icon = PLACE_ICON[p.kind];
  return (
    <>
      <Icon size={12} className="loc-ic" />
      <span className={`loc-where ${p.what ? "" : "only"}`}>{p.where}</span>
      {p.what && (
        <>
          <span className="loc-sep" aria-hidden>
            /
          </span>
          <span className="loc-what">{p.what}</span>
        </>
      )}
    </>
  );
}

export function EngineMark({ engine }: { engine: "postgres" | "mysql" }) {
  return <span className={`engine ${engine}`}>{engine === "postgres" ? "PG" : "My"}</span>;
}

/** Width of an element, kept current. */
function useWidth() {
  const ref = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

const STATE_TEXT = {
  open: "Connected",
  connecting: "Connecting…",
  lost: "Connection lost",
  error: "Could not connect",
  closed: "Not connected",
};
const ENV_TEXT: Record<string, string> = {
  production: "Production",
  staging: "Staging",
  local: "Local",
};

/** A tab's right-click menu. */
function tabMenu(e: Parameters<typeof openMenu>[0], id: string) {
  const st = useLive.getState().sessions[id];
  const cfg = useLive.getState().configs.find((c) => c.id === id);
  const busy = st?.status === "connecting";
  openMenu(e, [
    { label: "Reconnect", icon: <ArrowClockwise size={14} />, disabled: busy, action: () => void connectTab(id) },
    { label: "Disconnect", icon: <Plugs size={14} />, disabled: !st || busy, action: () => void useLive.getState().disconnect(id) },
    "-",
    { label: "Edit Connection…", icon: <PencilSimple size={14} />, disabled: !cfg, action: () => cfg && editConnection(cfg) },
    "-",
    { label: "Close Tab", icon: <X size={14} />, action: () => closeTab(id) },
    { label: "Close Other Tabs", disabled: useStore.getState().tabs.length <= 1, action: () => closeOtherTabs(id) },
  ]);
}

/** The active tab's database, which is also where databases are switched. */
function DbMenu({ c, s }: { c: ConnConfig; s: SessionState }) {
  const pop = usePop();
  const [q, setQ] = useState("");
  const database = s.session!.database;
  const pick = async (d: string) => {
    pop.close();
    const st = await connectTab(c.id, { database: d });
    if (st.status === "error") useStore.getState().notify(`Could not open ${d}: ${st.error?.message ?? "unknown error"}`);
  };
  return (
    <>
      <button
        className="tab-db"
        onClick={(e) => {
          e.stopPropagation();
          setQ("");
          pop.open(e);
        }}
        data-tip="Switch database"
        aria-label={`Database ${database}. Switch database`}
      >
        <span className="tab-db-t">{database}</span>
        <CaretDown size={9} weight="bold" />
      </button>
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} width={240}>
          <SearchBox value={q} onChange={setQ} placeholder="Search databases" />
          <OptionList opts={s.session!.databases.map((d) => ({ value: d, label: d }))} value={database} filter={q} choose={(d) => (d == null || d === database ? pop.close() : void pick(d))} onContext={(e, d) => databaseMenu(e, d, pop.close)} />
          <div className="head dim" style={{ fontSize: 11 }}>
            {s.session!.serverVersion} · read-only session
          </div>
        </Popover>
      )}
    </>
  );
}

/** The `+` and ⌘K picker (the connection switcher): every saved connection, open or closed, then New and Import. */
function Picker({ at, onClose }: { at: DOMRect; onClose: () => void }) {
  const configs = useLive((s) => s.configs);
  const sessions = useLive((s) => s.sessions);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    body.current?.querySelector<HTMLElement>(".item")?.focus();
  }, []);
  const then = (fn: () => void) => () => {
    onClose();
    fn();
  };
  const arrows = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...body.current!.querySelectorAll<HTMLElement>(".item")];
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };
  return (
    <Popover at={at} onClose={onClose} width={320}>
      <div ref={body} onKeyDown={arrows}>
        <div className="cs-list">
          {configs.map((c) => {
            const state = sessions[c.id]?.status ?? "closed";
            return (
              <div key={c.id} className="cs-row">
                <button className="item" onClick={then(() => void openConnectionTab(c.id))}>
                  <EngineMark engine={c.engine} />
                  <span className="grow">{c.name}</span>
                  <EnvBadge env={c.environment} short />
                  <span className={`cs-st ${state}`}>{STATE_TEXT[state]}</span>
                </button>
                <button className="cs-act" aria-label={`Edit ${c.name}`} onClick={then(() => editConnection(c))}>
                  Edit…
                </button>
              </div>
            );
          })}
        </div>
        {configs.length > 0 && <hr />}
        <button className="item" onClick={then(() => editConnection(null))}>
          <span className="grow">New Connection…</span>
        </button>
        <button className="item" onClick={then(() => void importConnections())}>
          <span className="grow">Import connections…</span>
        </button>
      </div>
    </Popover>
  );
}

function Tabs() {
  const tabs = useStore((s) => s.tabs);
  const active = useStore((s) => s.active);
  const activate = useStore((s) => s.activate);
  const cur = useLoc();
  const configs = useLive((s) => s.configs);
  const sessions = useLive((s) => s.sessions);
  // Connections holding uncommitted changes in some query page (a string, so the selector's answer is stable).
  const held = useTx((s) => Object.values(s.open).map((p) => ` ${p.connId} `).join(""));
  const pick = usePop();
  const add = useRef<HTMLButtonElement>(null);
  const strip = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const open = () => add.current && pick.open({ currentTarget: add.current });
    window.addEventListener(NEW_TAB_EVENT, open);
    return () => window.removeEventListener(NEW_TAB_EVENT, open);
  }, []);
  // The tab in front stays in view, clear of the fades, when the strip scrolls (scrollIntoView leaves this strip where it
  // is in WebKit); a strip with more tabs than fit fades at the side that has more, as the page strip does.
  useLayoutEffect(() => {
    const box = strip.current;
    const el = box?.querySelector(".tab.on");
    if (!box || !el) return;
    const r = el.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const edge = box.scrollWidth > box.clientWidth ? 24 : 0;
    if (r.left < b.left + edge) box.scrollLeft -= b.left + edge - r.left;
    else if (r.right > b.right - edge) box.scrollLeft += r.right - (b.right - edge);
  }, [active, tabs.length]);
  useLayoutEffect(() => {
    const box = strip.current;
    if (!box) return;
    const fade = () => {
      box.classList.toggle("fade-l", box.scrollLeft > 1);
      box.classList.toggle("fade-r", box.scrollLeft + box.clientWidth < box.scrollWidth - 1);
    };
    fade();
    box.addEventListener("scroll", fade, { passive: true });
    const ro = new ResizeObserver(fade);
    ro.observe(box);
    return () => (box.removeEventListener("scroll", fade), ro.disconnect());
  }, [tabs.length]);

  return (
    <>
      <div className="tabs" role="tablist" ref={strip}>
        {tabs.map((t) => {
          const c = configs.find((x) => x.id === t.id);
          if (!c) return null;
          const s = sessions[t.id];
          const on = t.id === active;
          const loc = on ? cur : t.work?.history[t.work.cursor];
          const state = s?.status ?? "closed";
          const database = s?.session?.database ?? loc?.db ?? c.database;
          return (
            <div
              key={t.id}
              role="tab"
              aria-selected={on}
              tabIndex={0}
              className={`tab ${on ? "on" : ""} ${held.includes(` ${t.id} `) ? "tx" : ""}`}
              data-tip={`${c.name}${database ? ` / ${database}` : ""}\n${ENV_TEXT[c.environment ?? ""] ?? "No environment"} · ${STATE_TEXT[state]}${held.includes(` ${t.id} `) ? "\nUncommitted changes waiting for Commit or Roll Back" : ""}\n${c.user}@${c.host}:${c.port}`}
              aria-label={[c.name, database, ENV_TEXT[c.environment ?? ""], STATE_TEXT[state], held.includes(` ${t.id} `) && "uncommitted changes"].filter(Boolean).join(", ")}
              onClick={() => activate(t.id)}
              onAuxClick={(e) => e.button === 1 && closeTab(t.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                tabMenu(e, t.id);
              }}
              onKeyDown={(e) => {
                // Keys pressed in the tab's own buttons (database, close) are theirs.
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  activate(t.id);
                } else menuKey(e, (under) => tabMenu(under, t.id));
              }}
            >
              <span className="tab-mark">
                <EngineMark engine={c.engine} />
                <i className={`tab-dot ${state}`} role="img" aria-label={STATE_TEXT[state]} />
              </span>
              <span className="tab-name">{c.name}</span>
              {held.includes(` ${t.id} `) && <i className="tab-tx" role="img" aria-label="Uncommitted changes" />}
              {on && s?.session ? (
                <DbMenu c={c} s={s} />
              ) : (
                database && (
                  <span className="tab-db">
                    <span className="tab-db-t">{database}</span>
                  </span>
                )
              )}
              <EnvBadge env={c.environment} short />
              <button
                className="tab-x"
                aria-label={`Close ${c.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(t.id);
                }}
              >
                <X size={10} weight="bold" />
              </button>
            </div>
          );
        })}
      </div>
      <button ref={add} className="tab-add" onClick={pick.open} data-tip="Switch connection  ⌘K" aria-label="Switch connection">
        <Plus size={12} weight="bold" />
      </button>
      {pick.at && <Picker at={pick.at} onClose={pick.close} />}
    </>
  );
}

const lights = typeof window !== "undefined" && !inTauri;

/**
 * The titlebar's centre, like a Mac window title: where you are now (a table, the selected record in it, a query, a
 * dashboard). It changes when you go somewhere: a table opened, a record selected, a JSON path followed. Clicking it
 * lists the places visited in this window, the same ones ⌘[ and ⌘] walk.
 */
function Location() {
  const history = useStore((s) => s.history);
  const cursor = useStore((s) => s.cursor);
  const jump = useStore((s) => s.jump);
  // placeOf reads these outside React: sessions (tables), records (a record's name fills in once it loads), dashboard and query names.
  useLive((s) => s.sessions);
  useLive(useShallow((s) => history.map((h) => (h.pk == null ? undefined : s.records[recKey(h.conn, h.table, h.pk)]))));
  useDashboards((d) => d.all);
  useQueryNames((n) => n.v);
  const [ref, width] = useWidth();
  const pop = usePop();
  const all: (Place & { i: number })[] = [];
  history.forEach((h, i) => {
    if (h.ws !== "history" && h.ws !== "drift" && (!h.conn || (!h.table && h.ws !== "sql" && h.ws !== "dashboard"))) return; // not yet anywhere
    const p = placeOf(h);
    const prev = all[all.length - 1];
    if (prev && prev.group === p.group) {
      if (i <= cursor) Object.assign(prev, { i, ...p });
      return;
    }
    all.push({ i, ...p });
  });
  const at = all.findLastIndex((x) => x.i <= cursor);
  const now = all[at];
  return (
    <div className="loc-wrap" ref={ref as React.RefObject<HTMLDivElement>} data-tauri-drag-region>
      {now && width >= 72 && (
        <button className={`loc ${pop.at ? "on" : ""}`} onClick={pop.open} data-tip={`${now.tip}\nClick: places visited in this window  ⌘[ ⌘]`} aria-label={`Current place: ${now.tip}. Show places visited`}>
          <PlaceText p={now} />
          {all.length > 1 && <CaretDown size={9} weight="bold" className="loc-caret" />}
        </button>
      )}
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} width={340}>
          <div className="head dim">Places visited · ⌘[ back · ⌘] forward</div>
          <div className="cs-list">
            {all
              .slice()
              .reverse()
              .map((p) => (
                <button key={p.i} className={`item loc-item ${p.i === now?.i ? "hot" : p.i > (now?.i ?? 0) ? "ahead" : ""}`} onClick={() => (pop.close(), jump(p.i))} data-tip={p.tip}>
                  <PlaceText p={p} />
                </button>
              ))}
          </div>
        </Popover>
      )}
    </div>
  );
}

export function Titlebar() {
  const back = useStore((s) => s.back);
  const forward = useStore((s) => s.forward);
  const set = useStore((s) => s.set);
  const atStart = useStore((s) => s.cursor === 0);
  const atEnd = useStore((s) => s.cursor >= s.history.length - 1);
  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="lights" data-tauri-drag-region>
        {lights && (
          <>
            <i style={{ background: "#ff5f57" }} />
            <i style={{ background: "#febc2e" }} />
            <i style={{ background: "#28c840" }} />
          </>
        )}
      </div>
      <div className="nav">
        <button className="btn icon" aria-label="Back" disabled={atStart} onClick={back} data-tip="Back  ⌘[">
          <CaretLeft size={14} weight="bold" />
        </button>
        <button className="btn icon" aria-label="Forward" disabled={atEnd} onClick={forward} data-tip="Forward  ⌘]">
          <CaretRight size={14} weight="bold" />
        </button>
      </div>
      <Tabs />
      <Location />
      <button className="goto" onClick={() => set({ palette: true })}>
        <MagnifyingGlass size={12} weight="bold" />
        <span>Go to anything</span>
        <kbd>⌘P</kbd>
      </button>
    </header>
  );
}
