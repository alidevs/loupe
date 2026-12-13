import { memo, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { ArrowClockwise, CaretRight, ClockCounterClockwise, Code, Database as DbIcon, Eye, MagnifyingGlass, PushPin, Table as TableIcon } from "@phosphor-icons/react";
import { titleOf, type Database, type Engine, type Table } from "../data/model";
import { useLive } from "../data/live";
import { SIDEBAR_WIDTH, useSettings } from "../data/settings";
import { count } from "../lib/format";
import { openSqlEditor, recordOf, useDb, useLoc, useStore } from "../store";
import { startDrag } from "../ui/drag";
import { menuKey } from "../ui/ContextMenu";
import { refreshTables, sidebarMenu, stalePinMenu, tableMenu, useRefreshing } from "./menus";
import { movePin, pinKey, usePins, type Pin } from "./pins";

export { INSERT_EVENT } from "./menus";

const NO_PINS: Pin[] = [];
/** A pinned row's height (.side-item): dragging moves a pin one place per row passed. */
const PIN_H = 26;

/** Table names in natural order: t2 before t10. */
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** A table opens in Browse whatever is in front, and a query is never touched (its context menu inserts the name instead). The relationship map recenters on it, as before. */
function openTable(id: string) {
  const s = useStore.getState();
  if (s.history[s.cursor].ws === "schema") s.go({ table: id, pk: null });
  else s.openPage({ ws: "browse", table: id, pk: null });
}

/** One table in the list. Memoised: moving to another table re-renders the two rows whose highlight changes, not thousands. */
const TableRow = memo(function TableRow({ t, on, engine, pk, top }: { t: Table; on: boolean; engine: Engine; pk: string; top: number }) {
  return (
    <button className={`side-item ${on ? "on" : ""}`} style={{ top }} onClick={() => openTable(t.id)} onContextMenu={(e) => (e.preventDefault(), tableMenu(e, t, engine, pk))} onKeyDown={(e) => menuKey(e, (under) => tableMenu(under, t, engine, pk))} data-tip={t.comment}>
      {t.kind === "table" || t.kind === "partitioned table" ? <TableIcon size={13} className="ico" /> : <Eye size={13} className="ico" />}
      <span className={`nm ${t.kind.includes("view") ? "view" : ""}`}>{t.name}</span>
      <span className="ct mono" data-tip={t.estimate == null ? undefined : "Estimated rows"}>{t.estimate == null ? "" : count(t.estimate)}</span>
    </button>
  );
});

/** Row pitch of the list (.side-head and .side-item are both this tall) and the space above every schema but the first. */
const LINE_H = 26;
const GROUP_GAP = 6;
/** Rows rendered beyond the visible ones on either side; the window moves in steps of this many, so a small scroll renders nothing. */
const OVERSCAN = 10;
type Line = { head: string; n: number; closed: boolean } | { t: Table };

/**
 * Every schema's tables, filtered by `q`, as one virtual list: only the rows near the scroller's view are in the DOM (a
 * catalog of thousands of tables keeps a few dozen buttons), each placed at its offset. Rows keep their document order, so
 * Tab walks them, and the browser scrolls the focused one into view, which moves the window with it.
 */
const SchemaList = memo(function SchemaList({ db, q, current, engine, pk }: { db: Database; q: string; current: string; engine: Engine; pk: string }) {
  const [closed, setClosed] = useState<string[]>([]);
  // Each schema's tables in natural order, worked out once per catalog.
  const bySchema = useMemo(() => {
    const m = new Map<string, Table[]>();
    for (const t of db.tables.slice().sort((a, b) => natural.compare(a.name, b.name))) {
      const list = m.get(t.schema);
      if (list) list.push(t);
      else m.set(t.schema, [t]);
    }
    return m;
  }, [db]);
  const { lines, tops, height } = useMemo(() => {
    const needle = q.toLowerCase();
    const lines: Line[] = [];
    const tops: number[] = [];
    let y = 0;
    for (const schema of db.schemas) {
      const all = bySchema.get(schema) ?? [];
      const tables = needle ? all.filter((t) => t.name.toLowerCase().includes(needle)) : all;
      if (!tables.length) continue;
      if (lines.length) y += GROUP_GAP;
      const isClosed = closed.includes(schema) && !q;
      tops.push(y);
      lines.push({ head: schema, n: tables.length, closed: isClosed });
      y += LINE_H;
      if (!isClosed)
        for (const t of tables) {
          tops.push(y);
          lines.push({ t });
          y += LINE_H;
        }
    }
    return { lines, tops, height: y };
  }, [db.schemas, bySchema, q, closed]);

  const box = useRef<HTMLDivElement>(null);
  const [win, setWin] = useState<[number, number]>([0, 4 * OVERSCAN]);
  useLayoutEffect(() => {
    // The scroller is found from the list itself: a ref on it (it belongs to Sidebar) is still empty here when both mount
    // together, since React fills a parent's refs after its children's layout effects. The window then never moved.
    const el = box.current!;
    const sc = el.parentElement!;
    // What sits above the list (pins, a failed catalog read) moves it without a scroll when it changes size.
    const above = el.previousElementSibling!;
    const measure = () => {
      // The first line under the top of the view (the list starts below the pins), then the lines that fill the view.
      const y = sc.scrollTop - el.offsetTop;
      let a = 0;
      let b = tops.length;
      while (a < b) {
        const m = (a + b) >> 1;
        if (tops[m] + LINE_H <= y) a = m + 1;
        else b = m;
      }
      const start = Math.max(0, Math.floor(a / OVERSCAN) * OVERSCAN - OVERSCAN);
      const end = Math.min(lines.length, start + Math.ceil(sc.clientHeight / LINE_H) + 3 * OVERSCAN);
      setWin((w) => (w[0] === start && w[1] === end ? w : [start, end]));
    };
    measure();
    sc.addEventListener("scroll", measure, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(sc);
    ro.observe(above);
    return () => (sc.removeEventListener("scroll", measure), ro.disconnect());
  }, [lines, tops]);

  const toggle = (schema: string) => setClosed((c) => (c.includes(schema) ? c.filter((x) => x !== schema) : [...c, schema]));
  return (
    <div ref={box} className="side-list" style={{ height }}>
      {lines.slice(win[0], win[1]).map((l, k) => {
        const top = tops[win[0] + k];
        return "head" in l ? (
          <button key={`\u0000${l.head}`} className="side-head" style={{ top }} aria-expanded={!l.closed} onClick={() => toggle(l.head)}>
            <CaretRight size={9} weight="bold" style={{ transform: l.closed ? "none" : "rotate(90deg)", transition: "transform .15s" }} />
            <span className="label">{l.head}</span>
            <span className="dim mono">{l.n}</span>
          </button>
        ) : (
          <TableRow key={l.t.id} t={l.t} on={l.t.id === current} engine={engine} pk={pk} top={top} />
        );
      })}
    </div>
  );
});

/** While a connection's catalog is read, or after the read failed: said where the tables would be. Retry reads it again. */
export function CatalogState({ db, conn, quiet }: { db: Database; conn: string; quiet?: boolean }) {
  const [busy, setBusy] = useState(false);
  if (db.failed)
    return (
      <div className="cat-state bad" role="alert">
        <span>
          Could not read the tables of {db.name}: {db.failed.message}
        </span>
        <button className="btn outline" disabled={busy} onClick={() => (setBusy(true), void useLive.getState().refresh(conn).catch(() => undefined).finally(() => setBusy(false)))}>
          Try again
        </button>
      </div>
    );
  if (!db.loading) return null;
  return quiet ? (
    <div className="side-skel" aria-busy="true" aria-label={`Reading the tables of ${db.name}`}>
      {[62, 48, 70, 55, 40, 66, 52].map((w, i) => (
        <i key={i} style={{ width: `${w}%` }} />
      ))}
    </div>
  ) : (
    <div className="cat-state" role="status">
      Reading the tables of {db.name}…
    </div>
  );
}

export function Sidebar() {
  const loc = useLoc();
  const { db, conn } = useDb();
  const [q, setQ] = useState("");
  const input = useRef<HTMLInputElement>(null);

  // Recently inspected: the last records visited here, by name, once their rows are in the shared cache. Only those rows are subscribed to.
  const wanted = useStore(
    useShallow((s) => {
      const seen = new Set<string>();
      for (let i = s.history.length - 1; i >= 0; i--) {
        const h = s.history[i];
        if (h.pk != null && !h.pk.startsWith("#") && h.conn === loc.conn && h.db === loc.db) seen.add(`${h.table}\u0000${h.pk}`);
      }
      return [...seen];
    }),
  );
  const rows = useLive(useShallow((s) => wanted.map((k) => s.records[`${loc.conn}\u0000${k}`])));
  const recent = useMemo(() => {
    const out: { table: string; pk: string; title: string; tname: string }[] = [];
    for (const k of wanted) {
      if (out.length >= 6) break;
      const [table, pk] = k.split("\u0000");
      const rec = recordOf(loc.conn, db, table, pk);
      if (rec) out.push({ table, pk, title: titleOf(rec.table, rec.row), tname: rec.table.name });
    }
    return out;
  }, [wanted, rows, loc.conn, db]);

  // Dragging the right edge sets the width on the layout directly (no re-render per frame); it is saved once, on release.
  const [resizing, setResizing] = useState(false);
  const resize = (e: PointerEvent<HTMLElement>) => {
    const app = e.currentTarget.closest<HTMLElement>(".app");
    const x0 = e.clientX;
    const w0 = useSettings.getState().sidebarWidth;
    let w = w0;
    setResizing(true);
    startDrag(
      e,
      "x",
      (ev) => {
        w = Math.round(Math.max(SIDEBAR_WIDTH.min, Math.min(SIDEBAR_WIDTH.max, w0 + ev.clientX - x0)));
        app?.style.setProperty("--side-w", `${w}px`);
      },
      () => {
        setResizing(false);
        useSettings.getState().set({ sidebarWidth: w });
      },
    );
  };

  // Pinned tables of this connection and database, in their own order. A pin whose table is gone stays, dimmed, until
  // it is unpinned (or the table comes back). Dragging one reorders them: the list previews the move, saved on release.
  const pk = pinKey(conn.id, db.name);
  const pins = usePins((s) => s[pk]) ?? NO_PINS;
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const dragged = useRef(false);
  const shownPins = useMemo(() => {
    if (!drag) return pins;
    const out = [...pins];
    out.splice(drag.to, 0, ...out.splice(drag.from, 1));
    return out;
  }, [pins, drag]);
  const needle = q.toLowerCase();
  const pinned = shownPins.map((p) => ({ p, t: db.tables.find((t) => t.schema === p.schema && t.name === p.name) })).filter((x) => x.p.name.toLowerCase().includes(needle));
  const twin = (p: Pin) => db.tables.some((t) => t.name === p.name && t.schema !== p.schema);
  const reorder = (e: PointerEvent<HTMLElement>, from: number) => {
    const y0 = e.clientY;
    let to = from;
    dragged.current = false;
    startDrag(
      e,
      "y",
      (ev) => {
        to = Math.max(0, Math.min(pins.length - 1, from + Math.round((ev.clientY - y0) / PIN_H)));
        if (Math.abs(ev.clientY - y0) > 3) dragged.current = true;
        setDrag({ from, to });
      },
      () => {
        if (dragged.current) movePin(pk, from, to);
        setDrag(null);
      },
    );
  };

  const width = useSettings((s) => s.sidebarWidth);
  const refreshing = useRefreshing((s) => !!s[conn.id]);

  return (
    // Right-click anywhere a table or a field does not answer it: the sidebar's own menu, never the web view's (whose Reload reloads all of Loupe).
    <aside className="sidebar" onContextMenu={(e) => !e.defaultPrevented && !(e.target as Element).closest("input") && (e.preventDefault(), sidebarMenu(e, db.name, conn.id))}>
      <div className="side-db" data-tip={`${db.name}\nRight-click for a new query in it`}>
        <DbIcon size={13} className="ico" />
        <span className="nm">{db.name}</span>
        <button className={`btn icon reload${refreshing ? " busy" : ""}`} aria-label="Refresh tables" data-tip={refreshing ? "Reading the tables…" : "Refresh tables"} onClick={() => void refreshTables(conn.id)}>
          <ArrowClockwise size={13} />
        </button>
        <button className="btn icon" aria-label={`New query in ${db.name}`} data-tip="New query in this database" onClick={() => openSqlEditor(db.name)}>
          <Code size={13} />
        </button>
      </div>
      <div className="side-search">
        <label className="field">
          <MagnifyingGlass size={12} weight="bold" />
          <input ref={input} id="table-filter" aria-label="Filter tables" placeholder="Filter tables" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (setQ(""), input.current?.blur())} />
          <kbd>/</kbd>
        </label>
      </div>
      <div className="side-scroll">
        <div className="side-above">
          {pinned.length > 0 && (
            <section className={`side-group side-pins${drag ? " dragging" : ""}`} aria-label="Pinned tables">
              <div className="side-head static">
                <PushPin size={10} weight="bold" />
                <span className="label">Pinned</span>
              </div>
              {pinned.map(({ p, t }) => {
                const i = shownPins.indexOf(p);
                const key = `${p.schema}\u0000${p.name}`;
                const label = (
                  <span className="nm">
                    {twin(p) && <span className="dim">{p.schema}.</span>}
                    {p.name}
                  </span>
                );
                const movable = !q && pins.length > 1;
                return t ? (
                  <button
                    key={key}
                    className={`side-item pin ${t.id === loc.table ? "on" : ""}${drag && drag.to === i ? " moving" : ""}`}
                    onPointerDown={(e) => movable && reorder(e, pins.indexOf(p))}
                    onClick={() => (dragged.current ? (dragged.current = false) : openTable(t.id))}
                    onContextMenu={(e) => (e.preventDefault(), tableMenu(e, t, conn.engine, pk))}
                    onKeyDown={(e) => menuKey(e, (under) => tableMenu(under, t, conn.engine, pk))}
                    data-tip={movable ? `${t.schema}.${t.name}\nDrag to reorder` : `${t.schema}.${t.name}`}
                  >
                    {t.kind === "table" || t.kind === "partitioned table" ? <TableIcon size={13} className="ico" /> : <Eye size={13} className="ico" />}
                    {label}
                  </button>
                ) : db.loading ? (
                  // The catalog is still being read: the pin opens its table, which Browse shows once it is known.
                  <button key={key} className="side-item pin" onClick={() => openTable(`${p.schema}.${p.name}`)} data-tip={`${p.schema}.${p.name}`}>
                    <TableIcon size={13} className="ico" />
                    {label}
                  </button>
                ) : (
                  <button key={key} className="side-item pin gone" onContextMenu={(e) => (e.preventDefault(), stalePinMenu(e, pk, p))} onKeyDown={(e) => menuKey(e, (under) => stalePinMenu(under, pk, p))} data-tip={`${p.schema}.${p.name} is not in this database now. Right-click to unpin.`}>
                    <TableIcon size={13} className="ico" />
                    {label}
                  </button>
                );
              })}
            </section>
          )}
          {db.failed && <CatalogState db={db} conn={conn.id} />}
        </div>
        {db.loading && !db.tables.length ? <CatalogState db={db} conn={conn.id} quiet /> : <SchemaList db={db} q={q} current={loc.table} engine={conn.engine} pk={pk} />}
        {!db.tables.length && !db.loading && !db.failed && <div className="side-empty dim">No tables or views are visible to this user.</div>}
      </div>
      {recent.length > 0 && (
        <section className="side-recent">
          <div className="side-head static">
            <ClockCounterClockwise size={11} weight="bold" />
            <span className="label">Recently inspected</span>
          </div>
          {recent.map((r) => (
            <button key={`${r.table}:${r.pk}`} className="side-item rec" onClick={() => useStore.getState().openPage({ ws: "browse", table: r.table, pk: r.pk })}>
              <span className="nm">{r.title}</span>
              <span className="ct">{r.tname}</span>
            </button>
          ))}
        </section>
      )}
      <div
        className={`side-resize${resizing ? " on" : ""}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        aria-valuenow={width}
        aria-valuemin={SIDEBAR_WIDTH.min}
        aria-valuemax={SIDEBAR_WIDTH.max}
        tabIndex={0}
        onPointerDown={resize}
        onKeyDown={(e) => {
          // ← → move the edge by 16 px and Home resets it, as a drag and a double-click do.
          const step = e.key === "ArrowRight" ? 16 : e.key === "ArrowLeft" ? -16 : 0;
          if (step) (e.preventDefault(), useSettings.getState().set({ sidebarWidth: Math.max(SIDEBAR_WIDTH.min, Math.min(SIDEBAR_WIDTH.max, width + step)) }));
          else if (e.key === "Home") (e.preventDefault(), useSettings.getState().set({ sidebarWidth: SIDEBAR_WIDTH.default }));
        }}
        onDoubleClick={() => useSettings.getState().set({ sidebarWidth: SIDEBAR_WIDTH.default })}
        data-tip="Drag to resize · double-click to reset"
      />
    </aside>
  );
}
