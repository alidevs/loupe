// The page strip: the pages of the active connection tab. Light on purpose, so it never competes with the
// connection tabs in the titlebar. Mechanics (park, swap, close) live in store.ts.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { plural } from "../lib/format";
import { useShallow } from "zustand/react/shallow";
import { CaretDown, ChartBar, ClockCounterClockwise, Code, Funnel, GitDiff, Graph, Plus, Pulse, Rows, X, Path } from "@phosphor-icons/react";
import { openMenu } from "../ui/ContextMenu";
import { closeWarning, pageLoc, resolve, useStore, type Page, type State, type Workspace } from "../store";
import { shortId, tableById } from "../data/model";
import { useLive } from "../data/live";
import { newQueryPage, queryName, queryTarget, useQueryNames } from "../views/SqlView";
import { heldBy, useTx } from "../sql/tx";
import { dashboardById, useDashboards } from "../dash/model";
import { Popover } from "../ui/Popover";

const ICON: Record<Workspace, typeof Rows> = { browse: Rows, sql: Code, schema: Graph, drift: GitDiff, history: ClockCounterClockwise, timeline: Path, dashboard: ChartBar, activity: Pulse };

/** What a page's tab says: its table (schema-qualified outside public), its query, the map or history. */
function describe(s: Pick<State, "pages" | "page" | "history" | "cursor" | "where" | "filters">, p: Page) {
  const l = pageLoc(s, p)!;
  const w = p.id === s.page ? s : p.work!;
  if (l.ws === "sql") {
    const name = queryName(l.conn, l.db, l.query);
    // A query page kept from before the connection tab switched database still runs in the database it was in.
    const main = resolve(l)?.session.database;
    const to = queryTarget(l.conn, l.db, l.query) ?? (l.db && main && l.db !== main ? l.db : undefined);
    return { ws: l.ws, prefix: to ? `${to} · ` : "", name, tip: to ? `${name}\nRuns in ${to}` : name, filtered: false };
  }
  if (l.ws === "history") return { ws: l.ws, prefix: "", name: "History", tip: "Query history", filtered: false };
  if (l.ws === "drift") return { ws: l.ws, prefix: "", name: "Schema drift", tip: "Compare the schemas of two connections", filtered: false };
  if (l.ws === "activity") return { ws: l.ws, prefix: "", name: "Sessions", tip: "What the server is doing now", filtered: false };
  if (l.ws === "dashboard") {
    const name = l.query ? (dashboardById(l.query)?.name ?? "Dashboard") : "Dashboards";
    return { ws: l.ws, prefix: "", name, tip: name, filtered: false };
  }
  const open = resolve(l);
  const t = open ? tableById(open.db, l.table) : undefined;
  const name = t?.name ?? (l.table.split(".").pop() || "Browse");
  const prefix = t && open?.conn.engine === "postgres" && t.schema !== "public" ? `${t.schema}.` : "";
  if (l.ws === "schema") return { ws: l.ws, prefix, name, tip: `Relationships of ${l.table}`, filtered: false };
  if (l.ws === "timeline") return { ws: l.ws, prefix, name: `${name} ${shortId(l.pk ?? "")}`, tip: `Timeline of ${l.table} ${l.pk}`, filtered: false };
  const cond = w.where[l.table] ?? "";
  return { ws: l.ws, prefix, name, tip: cond ? `${l.table}\nwhere ${cond}` : l.table, filtered: !!cond || !!w.filters[l.table]?.length };
}

export function PageStrip({ canAdd }: { canAdd: boolean }) {
  // What the tabs read: the pages, and the active page's place, conditions and filters (a parked page carries its own).
  const s = useStore(useShallow((x) => ({ pages: x.pages, page: x.page, history: x.history, cursor: x.cursor, where: x.where, filters: x.filters, closing: x.closing })));
  const { activatePage, closePage, movePage, set } = useStore.getState();
  // Query pages holding uncommitted changes carry a dot, so they are not lost among the others.
  const open = useTx((x) => x.open);
  const { pages, page, closing } = s;
  // Names read outside React: dashboards (a rename shows at once), saved query names, and the catalogs of open sessions.
  useDashboards((d) => d.all);
  const names = useQueryNames((n) => n.v);
  useLive((x) => x.sessions);
  const strip = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: string; x: number; moved: boolean } | null>(null);
  // More pages than fit: the strip scrolls, fades at the side that has more, and offers every page in a menu (with how many are out of view).
  const [over, setOver] = useState({ l: false, r: false, hidden: 0 });
  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    const measure = () => {
      const { scrollLeft: x, clientWidth: w, scrollWidth: sw } = el;
      let hidden = 0;
      if (sw > w + 1)
        for (const p of el.querySelectorAll<HTMLElement>(".pg")) {
          if (p.offsetLeft < x - 1 || p.offsetLeft + p.offsetWidth > x + w + 1) hidden++;
        }
      const next = { l: x > 1, r: x + w < sw - 1, hidden };
      setOver((o) => (o.l === next.l && o.r === next.r && o.hidden === next.hidden ? o : next));
    };
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => (el.removeEventListener("scroll", measure), ro.disconnect());
  }, [pages]);

  // Brings a page fully into view, clear of the fades at the strip's edges (scrollIntoView leaves this strip where it is in WebKit).
  const reveal = (el: Element | null | undefined) => {
    const box = strip.current;
    if (!el || !box) return;
    const r = el.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const edge = box.scrollWidth > box.clientWidth ? 28 : 0;
    if (r.left < b.left + edge) box.scrollLeft -= b.left + edge - r.left;
    else if (r.right > b.right - edge) box.scrollLeft += r.right - (b.right - edge);
  };
  // Also when the "all pages" button appears and the strip gets narrower.
  useLayoutEffect(() => reveal(strip.current?.querySelector(".pg.on")), [page, pages.length, over.hidden > 0, names]);
  // A page that is gone (closed elsewhere, or in another connection tab) is not asked about any more.
  useEffect(() => {
    if (closing && !pages.some((p) => p.id === closing)) set({ closing: null });
  }, [closing, pages]);

  const focusSibling = (el: HTMLElement, step: number) => {
    const all = [...strip.current!.querySelectorAll<HTMLElement>(".pg")];
    const to = all[(all.indexOf(el) + step + all.length) % all.length];
    to?.focus({ preventScroll: true });
    reveal(to);
  };

  const allPages = (at: Element) =>
    openMenu(
      at,
      pages.map((p) => {
        const d = describe(s, p);
        const Icon = ICON[d.ws];
        return { label: `${d.prefix}${d.name}`, icon: <Icon size={14} weight={p.id === page ? "fill" : "regular"} />, hint: p.id === page ? "current" : undefined, action: () => activatePage(p.id) };
      }),
    );

  return (
    <div className="pages">
      <div
        className={`pages-list${over.l ? " fade-l" : ""}${over.r ? " fade-r" : ""}`}
        role="tablist"
        aria-label="Pages"
        ref={strip}
        // A mouse wheel scrolls the strip sideways; a trackpad already does.
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
        }}
      >
        {pages.map((p) => {
          const d = describe(s, p);
          const Icon = ICON[d.ws];
          const on = p.id === page;
          const l = pageLoc(s, p);
          const tx = l?.ws === "sql" ? heldBy(open, l.conn, l.db, l.query) : undefined;
          return (
            <div
              key={p.id}
              role="tab"
              aria-selected={on}
              tabIndex={on ? 0 : -1}
              className={`pg ${on ? "on" : ""} ${tx ? "tx" : ""}`}
              data-page={p.id}
              data-tip={tx ? `${d.tip}\nUncommitted changes: ${plural(tx.statements, "statement")}` : d.tip}
              aria-label={[`${d.prefix}${d.name}`, d.filtered && "filtered", tx && "uncommitted changes"].filter(Boolean).join(", ")}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                activatePage(p.id);
                drag.current = { id: p.id, x: e.clientX, moved: false };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                const g = drag.current;
                if (!g || !(e.buttons & 1) || (!g.moved && Math.abs(e.clientX - g.x) < 5)) return;
                g.moved = true;
                const at = [...strip.current!.querySelectorAll(".pg")].findIndex((el) => {
                  const r = el.getBoundingClientRect();
                  return e.clientX >= r.left && e.clientX < r.right;
                });
                if (at >= 0) movePage(g.id, at);
              }}
              onPointerUp={() => (drag.current = null)}
              onAuxClick={(e) => e.button === 1 && closePage(p.id)}
              onKeyDown={(e) => {
                // Keys pressed in the page's own close button are the button's.
                if (e.target !== e.currentTarget) return;
                if (e.key === "ArrowRight" || e.key === "ArrowLeft") (e.preventDefault(), focusSibling(e.currentTarget, e.key === "ArrowRight" ? 1 : -1));
                else if (e.key === "Enter" || e.key === " ") (e.preventDefault(), activatePage(p.id));
                else if (e.key === "Delete" || e.key === "Backspace") (e.preventDefault(), closePage(p.id));
              }}
            >
              <Icon size={12} className="pg-ic" weight={on ? "fill" : "regular"} />
              <span className="pg-name">
                {d.prefix && <span className="pg-pre">{d.prefix}</span>}
                {d.name}
              </span>
              {d.filtered && <Funnel size={10} weight="fill" className="pg-flt" role="img" aria-label="Filtered" />}
              {tx && <i className="pg-tx" role="img" aria-label="Uncommitted changes" />}
              <button className="pg-x" aria-label={`Close ${d.name}`} data-tip="Close  ⌘W" onPointerDown={(e) => e.stopPropagation()} onClick={() => closePage(p.id)}>
                <X size={9} weight="bold" />
              </button>
            </div>
          );
        })}
      </div>
      {over.hidden > 0 && (
        <button className="pages-more" aria-label={`All ${pages.length} pages, ${over.hidden} out of view`} data-tip={`All ${pages.length} pages · ${over.hidden} out of view`} onClick={(e) => allPages(e.currentTarget)}>
          <CaretDown size={10} weight="bold" />
          <span className="mono">{over.hidden}</span>
        </button>
      )}
      <button className="pages-add" aria-label="New query" data-tip="New query  ⌘T" disabled={!canAdd} onClick={newQueryPage}>
        <Plus size={12} weight="bold" />
      </button>
      {closing &&
        (() => {
          const at = strip.current?.querySelector<HTMLElement>(`[data-page="${closing}"]`);
          const p = pages.find((x) => x.id === closing);
          if (!at || !p) return null;
          const d = describe(s, p);
          const why = closeWarning(pageLoc(s, p)!);
          const act = { transaction: "Roll Back and Close Page", script: "Cancel Script and Close Page", unsaved: "Discard and Close Page" }[why?.kind ?? "unsaved"];
          return (
            <Popover at={at.getBoundingClientRect()} onClose={() => set({ closing: null })} width={300}>
              <div className="head">Close “{d.name}”?</div>
              <div className="dim" style={{ padding: "0 10px 8px", fontSize: 12, lineHeight: 1.45 }}>
                {why?.text}
              </div>
              <hr />
              <button className="item" onClick={() => closePage(closing, true)}>
                <span className="grow">{act}</span>
              </button>
              <button className="item hot" autoFocus onClick={() => set({ closing: null })}>
                <span className="grow">Cancel</span>
              </button>
            </Popover>
          );
        })()}
    </div>
  );
}
