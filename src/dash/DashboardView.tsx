// The Dashboards workspace: the connection's Dashboard Library, or one dashboard. Definitions are local and need no
// session, so the library and the saved layouts show while disconnected; only running needs the connection.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as RKeyboardEvent, type MouseEvent as RMouseEvent } from "react";
import { ArrowSquareOut, CircleNotch, Copy, DotsThree, MagnifyingGlass, PencilSimple, Plus, Trash, X } from "@phosphor-icons/react";
import { useLive } from "../data/live";
import { pageLoc, useLoc, useStore } from "../store";
import { Popover, usePop } from "../ui/Popover";
import { plural, relative } from "../lib/format";
import { Board } from "./Board";
import { blankDashboard, COLS, duplicate, fit, NOT_SAVED, openDashboard, useDashboards, type Dashboard, type Viz } from "./model";
import { openConnectionTab } from "../data/tabs";
import { isDbError } from "../data/api";
import "react-grid-layout/css/styles.css";
import "react-resizable/css/styles.css";
import "../styles/dash.css";

export default function DashboardView() {
  const loc = useLoc();
  const cfg = useLive((s) => s.configs.find((c) => c.id === loc.conn));
  const { all, loaded, error, load } = useDashboards();
  useEffect(() => void (!loaded && load()), [loaded]);
  if (!cfg) return null;
  if (!loaded)
    return (
      <div className="dh-wait">
        <CircleNotch size={16} className="spin" />
      </div>
    );
  if (error) return <div className="dh-wait bad" role="alert">{error}</div>;
  const d = loc.query ? all.find((x) => x.id === loc.query) : undefined;
  if (loc.query && !d) return <Gone />;
  if (d && d.connection !== cfg.id) return <Elsewhere d={d} here={cfg.id} />;
  if (d) return <Board key={d.id} saved={d} conn={cfg} />;
  return <Library />;
}

function Gone() {
  const go = useStore((s) => s.go);
  return (
    <div className="dh-wait">
      <p>This dashboard no longer exists.</p>
      <button className="btn" onClick={() => go({ query: null })}>
        All dashboards
      </button>
    </div>
  );
}

/** A dashboard opened from another connection's tab: it runs only on its own connection. */
function Elsewhere({ d, here }: { d: Dashboard; here: string }) {
  const owner = useLive((s) => s.configs.find((c) => c.id === d.connection));
  const hereName = useLive((s) => s.configs.find((c) => c.id === here)?.name);
  const save = useDashboards((s) => s.save);
  return (
    <div className="dh-wait">
      <p>
        “{d.name}” belongs to {owner ? owner.name : "a deleted connection"}.
      </p>
      {owner ? (
        <button className="btn primary" onClick={() => void openConnectionTab(owner.id).then(() => openDashboard(d.id))}>
          Open it in {owner.name}
        </button>
      ) : (
        <button className="btn" onClick={() => void save({ ...d, connection: here })}>
          Move it to {hereName}
        </button>
      )}
    </div>
  );
}

const openInNewTab = (id: string) => useStore.getState().openPage({ ws: "dashboard", query: id }, { reuse: false });

type Order = "recent" | "name";

/** Every dashboard of the connection: search, open (here or in a new tab), create, rename, duplicate, delete. */
function Library() {
  const loc = useLoc();
  const go = useStore((s) => s.go);
  const notify = useStore((s) => s.notify);
  // Dashboards open in this connection's pages, so the library can say which are already open.
  const openKey = useStore((s) => s.pages.map((p) => pageLoc(s, p)).flatMap((l) => (l?.ws === "dashboard" && l.query ? [l.query] : [])).join("\n"));
  const openSet = openKey.split("\n");
  const cfg = useLive((s) => s.configs.find((c) => c.id === loc.conn))!;
  const configs = useLive((s) => s.configs);
  const db = useLive((s) => s.sessions[loc.conn]?.session?.database) ?? cfg.database ?? "";
  const { all, save, remove } = useDashboards();
  const [q, setQ] = useState("");
  const [order, setOrder] = useState<Order>("recent");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmOrphan, setConfirmOrphan] = useState<string | null>(null);
  const mine = useMemo(() => all.filter((d) => d.connection === cfg.id), [all, cfg.id]);
  const needle = q.trim().toLowerCase();
  const shown = useMemo(
    () =>
      mine
        .filter((d) => !needle || [d.name, d.description, ...d.widgets.map((w) => w.title)].some((t) => t.toLowerCase().includes(needle)))
        .sort((a, b) => (order === "name" ? a.name.localeCompare(b.name, undefined, { numeric: true }) : b.updated - a.updated)),
    [mine, needle, order],
  );
  // Dashboards whose connection was deleted: kept, and can be moved to this one.
  const orphans = all.filter((d) => !configs.some((c) => c.id === d.connection));

  const create = async () => {
    const taken = new Set(mine.map((d) => d.name));
    let name = "Untitled dashboard";
    for (let n = 2; taken.has(name); n++) name = `Untitled dashboard ${n}`;
    const d = blankDashboard(cfg.id, db, name);
    try {
      await save(d);
      go({ query: d.id });
    } catch (e) {
      notify(`Could not create the dashboard: ${isDbError(e) ? e.message : e}`);
    }
  };
  const act = (f: () => Promise<void>) => void f().catch((e) => notify(e?.kind === "conflict" ? NOT_SAVED : `Dashboards: ${e?.message ?? e}`));
  const open = (d: Dashboard, e?: RMouseEvent) => (e && (e.metaKey || e.button === 1) ? openInNewTab(d.id) : go({ query: d.id }));

  // Arrow keys move between cards, as in the connection gallery.
  const grid = useRef<HTMLDivElement>(null);
  const move = (e: RKeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step || (e.target as HTMLElement).tagName === "INPUT") return;
    const cards = [...grid.current!.querySelectorAll<HTMLElement>(".dx-open")];
    const i = cards.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return;
    e.preventDefault();
    cards[Math.max(0, Math.min(cards.length - 1, i + step))]?.focus();
  };

  return (
    <div className="dx">
      <header className="dx-head">
        <div className="dx-titles">
          <h1>Dashboards</h1>
          <p className="dim">
            {cfg.name}
            {db ? ` · ${db}` : ""} · {plural(mine.length, "dashboard")}, saved on this Mac
          </p>
        </div>
        <button className="btn primary" onClick={() => void create()}>
          <Plus size={12} weight="bold" /> New dashboard
        </button>
      </header>
      {mine.length > 0 && (
        <div className="dx-tools">
          <div className="field dx-search">
            <MagnifyingGlass size={13} />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search dashboards and their widgets" aria-label="Search dashboards" />
            {q && (
              <button className="df-x" onClick={() => setQ("")} aria-label="Clear search">
                <X size={10} weight="bold" />
              </button>
            )}
          </div>
          <div className="seg dseg" role="radiogroup" aria-label="Sort by">
            {(
              [
                ["recent", "Recently edited"],
                ["name", "Name"],
              ] as [Order, string][]
            ).map(([id, l]) => (
              <button key={id} role="radio" aria-checked={order === id} className={order === id ? "on" : ""} onClick={() => setOrder(id)}>
                {l}
              </button>
            ))}
          </div>
        </div>
      )}
      {mine.length ? (
        shown.length ? (
          <div className="dx-grid" ref={grid} onKeyDown={move} role="list">
            {shown.map((d) => (
              <Card
                key={d.id}
                d={d}
                isOpen={openSet.includes(d.id)}
                renaming={renaming === d.id}
                onOpen={(e) => open(d, e)}
                onNewTab={() => openInNewTab(d.id)}
                onRename={() => setRenaming(d.id)}
                onRenamed={(name) => (setRenaming(null), name && name !== d.name && act(() => save({ ...d, name })))}
                onDuplicate={() => act(() => save(duplicate(d, copyName(d.name, mine))))}
                onDelete={() => act(() => remove(d.id))}
              />
            ))}
          </div>
        ) : (
          <div className="dx-none">
            No dashboard matches “{q}”.{" "}
            <button className="cs-act" onClick={() => setQ("")}>
              Clear the search
            </button>
          </div>
        )
      ) : (
        <div className="dh-empty">
          <div className="dh-empty-art" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
          </div>
          <h2>No dashboards for {cfg.name} yet</h2>
          <p>A dashboard is a page of numbers and charts, each one a read-only query, with filters every widget can share. Make as many as you like; each opens in its own tab.</p>
          <div className="dh-empty-acts">
            <button className="btn primary" onClick={() => void create()}>
              <Plus size={12} weight="bold" /> New dashboard
            </button>
          </div>
        </div>
      )}
      {orphans.length > 0 && (
        <section className="dx-orphans">
          <h2 className="label">From deleted connections</h2>
          <ul className="dx-list">
            {orphans.map((d) => (
              <li key={d.id} className="dx-row orphan">
                <span className="dx-name">{d.name}</span>
                <span className="dim">
                  {plural(d.widgets.length, "widget")} · {d.database || "no database"}
                </span>
                <span className="grow" />
                {confirmOrphan === d.id ? (
                  <>
                    <span>Delete “{d.name}”? This cannot be undone.</span>
                    <button className="btn cs-danger" onClick={() => (setConfirmOrphan(null), act(() => remove(d.id)))}>
                      Delete
                    </button>
                    <button className="btn" onClick={() => setConfirmOrphan(null)} autoFocus>
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button className="btn" onClick={() => act(() => save({ ...d, connection: cfg.id, database: d.database || db }))}>
                      Move to {cfg.name}
                    </button>
                    <button className="btn icon" onClick={() => setConfirmOrphan(d.id)} aria-label={`Delete ${d.name}`} data-tip="Delete…">
                      <Trash size={12} />
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** "Sales copy", then "Sales copy 2"…: a duplicate never takes a name already in the library. */
function copyName(name: string, all: Dashboard[]) {
  const taken = new Set(all.map((d) => d.name));
  let n = `${name} copy`;
  for (let i = 2; taken.has(n); i++) n = `${name} copy ${i}`;
  return n;
}

/** A dashboard's layout in miniature: each widget a block where it sits, numbers and text lighter than charts. */
function Thumb({ d }: { d: Dashboard }) {
  const widgets = fit(d.widgets);
  const rows = Math.max(8, ...widgets.map((w) => w.at.y + w.at.h));
  const tone = (v: Viz) => (v === "kpi" || v === "gauge" ? "k" : v === "text" ? "t" : v === "table" ? "b" : "c");
  return (
    <svg className="dx-thumb" viewBox={`0 0 ${COLS * 10} ${Math.min(rows, 36) * 4}`} preserveAspectRatio="xMidYMin slice" aria-hidden="true">
      {widgets.map((w) => (
        <rect key={w.id} className={`t-${tone(w.viz)}`} x={w.at.x * 10 + 0.8} y={w.at.y * 4 + 0.8} width={Math.max(1, w.at.w * 10 - 1.6)} height={Math.max(1, w.at.h * 4 - 1.6)} rx="1.6" />
      ))}
    </svg>
  );
}

function Card(p: { d: Dashboard; isOpen: boolean; renaming: boolean; onOpen: (e?: RMouseEvent) => void; onNewTab: () => void; onRename: () => void; onRenamed: (name: string | null) => void; onDuplicate: () => void; onDelete: () => void }) {
  const { d } = p;
  const pop = usePop();
  const [confirm, setConfirm] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (p.renaming) input.current?.select();
  }, [p.renaming]);
  const vars = d.variables.length;
  return (
    <div className={`dx-card${pop.at ? " menu" : ""}`} role="listitem">
      <div className="dx-thumbs">{d.widgets.length ? <Thumb d={d} /> : <span className="dx-blank">Empty</span>}</div>
      {p.renaming ? (
        <input
          ref={input}
          className="dx-rename"
          defaultValue={d.name}
          aria-label="Dashboard name"
          onBlur={(e) => p.onRenamed(e.target.value.trim() || null)}
          onKeyDown={(e) => {
            if (e.key === "Enter") p.onRenamed(e.currentTarget.value.trim() || null);
            if (e.key === "Escape") p.onRenamed(null);
          }}
        />
      ) : (
        <button className="dx-open" onClick={(e) => p.onOpen(e)} onAuxClick={(e) => e.button === 1 && p.onOpen(e)} data-tip="Open  ·  ⌘-click: in a new tab">
          <span className="dx-name">{d.name}</span>
          {d.description && <span className="dx-desc">{d.description}</span>}
        </button>
      )}
      <div className="dx-meta">
        <span>
          {plural(d.widgets.length, "widget")}
          {vars ? ` · ${plural(vars, "variable")}` : ""} · edited {relative(d.updated)}
        </span>
        {p.isOpen && <span className="dx-badge">Open</span>}
      </div>
      {confirm ? (
        <div className="dx-confirm">
          <span className="grow">Delete “{d.name}”{d.widgets.length ? ` and its ${plural(d.widgets.length, "widget")}` : ""}? This cannot be undone.</span>
          <button className="btn cs-danger" onClick={p.onDelete}>
            Delete
          </button>
          <button className="btn" onClick={() => setConfirm(false)} autoFocus>
            Cancel
          </button>
        </div>
      ) : (
        <button className="btn icon dx-more" onClick={pop.open} aria-label={`Actions for ${d.name}`} aria-haspopup="menu">
          <DotsThree size={16} weight="bold" />
        </button>
      )}
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} width={200} align="end">
          <button className="item" onClick={() => (pop.close(), p.onNewTab())}>
            <ArrowSquareOut size={13} /> <span className="grow">Open in New Tab</span>
          </button>
          <button className="item" onClick={() => (pop.close(), p.onRename())}>
            <PencilSimple size={13} /> <span className="grow">Rename</span>
          </button>
          <button className="item" onClick={() => (pop.close(), p.onDuplicate())}>
            <Copy size={13} /> <span className="grow">Duplicate</span>
          </button>
          <hr />
          <button className="item cs-danger" onClick={() => (pop.close(), setConfirm(true))}>
            <Trash size={13} /> <span className="grow">Delete…</span>
          </button>
        </Popover>
      )}
    </div>
  );
}
