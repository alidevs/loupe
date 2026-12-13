import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MagnifyingGlass, Columns, ArrowsLeftRight, Check, SidebarSimple, ArrowClockwise, Plugs, WarningCircle } from "@phosphor-icons/react";
import type { ConnConfig, DbError, ExportSource } from "../data/api";
import type { Table } from "../data/model";
import { shortId, tableById } from "../data/model";
import { useDb, useLoc, useStore } from "../store";
import { bytes, count, grouped, plural, took } from "../lib/format";
import { Grid, SkeletonRows, TransposeButton, dataColumns, skeletonCount } from "./Grid";
import { ExportMenu } from "./ExportMenu";
import { CellEditorHost, useEditVersion } from "./edit";
import { Inspector, InspectorPane } from "./Inspector";
import { Structure } from "./Structure";
import { KindIcon } from "../ui/Value";
import { Popover, usePop } from "../ui/Popover";
import { StatusSlot } from "../shell/statusSlots";
import { typing } from "../App";
import { MAX_LOADED, useExactCount, usePages } from "./usePages";
import { FilterBar, combine, conditionOf, focusFilter, setWhere } from "./FilterBar";
import { columnFilter, refineWhere } from "../sql/condition";
import { ValueFilter } from "./ValueFilter";
import { Explorer } from "./Explorer";
import { useLive, useTableSize } from "../data/live";
import { connectTab } from "../data/tabs";
import { CatalogState } from "../shell/Sidebar";
import { explainError } from "../shell/Connections";
import "../styles/browse.css";
import "../styles/inspector.css";

function ColumnsMenu({ t, gridKey }: { t: Table; gridKey: string }) {
  const hidden = useStore((s) => s.hidden);
  const set = useStore((s) => s.set);
  const pop = usePop();
  const h = hidden[gridKey] ?? [];
  return (
    <>
      <button className={`btn ${h.length ? "on" : ""}`} onClick={pop.open} data-tip="Show or hide columns">
        <Columns size={13} />
        {h.length ? `${t.columns.length - h.length} of ${t.columns.length} columns` : "Columns"}
      </button>
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} align="end" width={240}>
          <div role="menu" aria-label="Columns">
          {t.columns.map((c) => {
            const on = !h.includes(c.name);
            return (
              <button key={c.name} role="menuitemcheckbox" aria-checked={on} className="item" disabled={c.pk} data-tip={c.pk ? "Primary key columns stay visible" : undefined} onClick={() => set({ hidden: { ...hidden, [gridKey]: on ? [...h, c.name] : h.filter((x) => x !== c.name) } })}>
                <span style={{ width: 14, display: "grid" }}>{on && <Check size={12} weight="bold" color="var(--accent-mark)" />}</span>
                <KindIcon kind={c.kind} />
                <span className="grow mono" style={{ color: on ? "var(--fg)" : "var(--fg-3)" }}>
                  {c.name}
                </span>
              </button>
            );
          })}
          <hr />
          <button role="menuitem" className="item" onClick={() => set({ hidden: { ...hidden, [gridKey]: [] } })}>
            <span className="grow">Show All</span>
          </button>
          </div>
        </Popover>
      )}
    </>
  );
}

export function BrowseView() {
  const loc = useLoc();
  const { db, conn } = useDb();
  const t = tableById(db, loc.table);
  if (!t) {
    // The tables are still being read: the page stands already, with the name it was opened for (if any) and placeholders
    // where its columns and rows will be.
    if (db.loading && !db.failed) return <PendingTable id={loc.table} />;
    return (
      <div className="browse-none">
        <div className="label">{db.name}</div>
        {db.failed ? <CatalogState db={db} conn={conn.id} /> : <p>{db.tables.length ? "Choose a table on the left." : `${db.name} has no tables or views this account can see.`}</p>}
      </div>
    );
  }
  return <TableBrowser key={`${conn.id}|${t.id}`} t={t} />;
}

/** Column widths of a table not read yet: a usual mix (key, name, a few values, a time), only until its columns arrive. */
const PENDING_COLS = [96, 190, 150, 126, 112, 170, 150];
const SKEL_HEAD = [40, 58, 64, 52, 70, 48, 60];

/** A table page before the catalog has its columns: laid out as TableBrowser lays it out, so its content takes the same places. */
function PendingTable({ id }: { id: string }) {
  const dot = id.indexOf(".");
  const box = useRef<HTMLDivElement>(null);
  const [h, setH] = useState<number>();
  useLayoutEffect(() => setH(box.current?.clientHeight), []);
  return (
    <div className="browse" aria-busy="true">
      <div className="browse-main">
        <div className="thead">
          <div className="thead-id">
            <div className="thead-title">
              {id ? (
                <>
                  <span className="schema">{id.slice(0, dot + 1)}</span>
                  <h1>{id.slice(dot + 1)}</h1>
                </>
              ) : (
                <h1 aria-label="Reading the tables">
                  <i className="sk" style={{ width: 180, height: 16, margin: "4px 0" }} />
                </h1>
              )}
            </div>
            <div className="thead-meta" style={{ alignItems: "center" }} aria-label="Reading the table's columns">
              {/* A line of the real text's height, so the bars hold the place the facts will take. */}
              <span style={{ width: 0, marginRight: -14, overflow: "hidden", visibility: "hidden" }}>
                <b>0</b> rows
              </span>
              {[76, 82, 70].map((w, i) => (
                <i key={i} className="sk" style={{ width: w, height: 9 }} />
              ))}
            </div>
          </div>
          <div className="seg">
            <button className="on" disabled>
              Rows
            </button>
            <button disabled>Structure</button>
          </div>
        </div>
        <div className="toolbar">
          <i className="sk" style={{ flex: 1, height: 26, borderRadius: "var(--r)" }} />
          <i className="sk" style={{ width: 210, height: 26, borderRadius: "var(--r)" }} />
        </div>
        <div className="grid ink" ref={box} style={{ ["--cols" as string]: `44px ${PENDING_COLS.map((w) => `${w}px`).join(" ")} minmax(24px, 1fr)`, ["--gutter-w" as string]: "44px" }}>
          <div className="ghr">
            <div className="gh gutter" />
            {PENDING_COLS.map((w, k) => (
              <div key={k} className={`gh${k === 0 ? " sticky" : ""}`}>
                <div className="gh-top">
                  <i className="sk" style={{ width: `${SKEL_HEAD[k]}%` }} />
                </div>
                <div className="gh-type">
                  <i className="sk" style={{ width: Math.min(64, w - 40), height: 8, margin: "4px 0 3px" }} />
                </div>
                <div className="prof" />
              </div>
            ))}
            <div className="gh filler" />
          </div>
          <SkeletonRows n={skeletonCount(h)} cols={PENDING_COLS.map((_, k) => ({ sticky: k === 0, right: k === 0 }))} />
        </div>
      </div>
    </div>
  );
}

/**
 * The first page could not load: said in the grid's place, sized to be read, with the one thing to do. A lost connection
 * offers Reconnect (it is never retried by itself); any other failure, Retry.
 */
function RowsUnavailable({ error, conn, lost, onRetry }: { error: DbError; conn: ConnConfig; lost: boolean; onRetry: () => void }) {
  const s = useLive((x) => x.sessions[conn.id]);
  const connecting = s?.status === "connecting";
  // A lost connection says why it is down now: the last Reconnect's failure, not the error that first noticed it.
  const { title, detail } = explainError(lost ? (s?.error ?? error) : error, conn);
  return (
    <div className={`browse-off${lost ? " lost" : ""}`} role="alert">
      <div className="browse-off-in">
        {lost ? <Plugs size={22} className="ico" /> : <WarningCircle size={22} className="ico" />}
        <h2>{lost ? "Connection lost" : error.kind === "timeout" ? "Rows did not load in time" : "Rows could not load"}</h2>
        <p>{title}</p>
        {detail && <p className="detail">{detail}</p>}
        <button className="btn primary" disabled={connecting} onClick={lost ? () => void connectTab(conn.id) : onRetry}>
          {lost ? (connecting ? "Reconnecting…" : "Reconnect") : "Try again"}
        </button>
      </div>
    </div>
  );
}

function TableBrowser({ t }: { t: Table }) {
  const loc = useLoc();
  const { db, conn } = useDb();
  const go = useStore((s) => s.go);
  const set = useStore((s) => s.set);
  const inspector = useStore((s) => s.inspector);
  const marks = useStore((s) => s.marks);
  const pending = useStore((s) => s.filters[t.id]);
  const applied = useStore((s) => s.where[t.id]);
  const [tab, setTab] = useState<"rows" | "structure">("rows");
  const [q, setQ] = useState("");
  // The column being explored, in the pane beside the grid.
  const [exploring, setExploring] = useState<string | null>(null);
  // Other views still leave structured filters in the store; they become conditions in the filter bar. The page asks the
  // server with them from its first query, so a filtered page never loads the whole table first.
  const pendingCond = pending?.length ? pending.map((f) => conditionOf(conn.engine, t, { col: f.col, path: f.path, op: f.op, value: f.value })).join(" AND ") : "";
  const w = pendingCond ? combine(conn.engine, applied ?? "", pendingCond) : (applied ?? "");
  const gridKey = t.id;
  const s = useStore((x) => x.sort[gridKey]);
  const page = usePages(conn.id, db, t, [], s, w);
  const size = useTableSize(conn.id, t, !page.loading);
  const exact = useExactCount(conn.id, t, [], w);

  useEffect(() => {
    if (!pendingCond) return;
    const st = useStore.getState();
    set({ filters: { ...st.filters, [t.id]: [] }, where: { ...st.where, [t.id]: w } });
  }, [pendingCond]);

  // Quick find narrows what is already loaded; filters go to the server.
  const edited = useEditVersion();
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    // A copy, so a row edited in place in the loaded page reaches the grid and its column profiles.
    if (!needle) return page.rows.slice();
    return page.rows.filter((row) => t.columns.some((c) => row[c.name] != null && (typeof row[c.name] === "object" ? JSON.stringify(row[c.name]) : String(row[c.name])).toLowerCase().includes(needle)));
  }, [page.rows, q, t, edited]);

  const onSelect = useCallback((id: string) => go({ pk: id }, "replace"), [go]);
  const onOpen = useCallback((id: string) => (go({ pk: id }, "replace"), set({ inspector: true })), [go, set]);
  const onCellFilter = useCallback((col: string, values: unknown[], exclude: boolean) => setWhere(t.id, refineWhere(conn.engine, t, useStore.getState().where[t.id] ?? "", col, values, exclude ? "exclude" : "keep")), [t, conn.engine]);
  // The value list of one column, under the header or cell it was opened from.
  const [valuesOf, setValuesOf] = useState<{ col: string; at: DOMRect } | null>(null);
  const onValues = useCallback((col: string, at: Element) => setValuesOf({ col, at: at.getBoundingClientRect() }), []);
  const filteredCols = useMemo(() => t.columns.filter((c) => columnFilter(conn.engine, t, w, c.name)?.active).map((c) => c.name), [t, w, conn.engine]);
  // A value picked in a header's profile is a "Filter by this": the column's predicate grows rather than repeats.
  const onFilter = useCallback((col: string, value: string) => {
    if (!t.columns.some((c) => c.name === col)) return;
    if (value) onCellFilter(col, [value], false);
    else focusFilter(t.id, col, conn.engine);
  }, [t, conn.engine, onCellFilter]);

  // What "Complete result" exports: the table as filtered and sorted now, without the hidden columns.
  const hidden = useStore((x) => x.hidden[gridKey]);
  const exportSource = useMemo<ExportSource>(
    () => ({ kind: "page", req: { schema: t.schema, table: t.name, columns: hidden?.length ? dataColumns(t, hidden).map((c) => c.name) : undefined, orderBy: s ? [{ column: s.col, desc: s.dir === -1 }] : [], filters: [], where: w || null, offset: 0, limit: 1000 } }),
    [t, hidden, s, w],
  );

  const jsonCols = t.columns.filter((c) => c.kind === "json");
  const [cmpCol, setCmpCol] = useState<string | null>(null);
  const compareCol = jsonCols.find((c) => c.name === cmpCol) ?? jsonCols[0];
  const compare = useCallback(() => {
    const m = useStore.getState().marks as string[];
    if (m.length !== 2 || !compareCol) return;
    go({ doc: { table: t.id, pk: m[0], col: compareCol.name }, compare: { table: t.id, pk: m[1], col: compareCol.name }, path: [] });
  }, [go, t.id, compareCol]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if ((typing(e) && e.key !== "Escape") || document.querySelector(".jf, .scrim")) return;
      if (mod && e.key.toLowerCase() === "d") {
        e.preventDefault();
        compare();
      } else if (mod && e.key.toLowerCase() === "j") {
        e.preventDefault();
        const s = useStore.getState().history[useStore.getState().cursor];
        if (s.pk != null && jsonCols[0]) go({ doc: { table: t.id, pk: s.pk, col: jsonCols[0].name }, path: [], compare: null });
      } else if (mod && e.key.toLowerCase() === "i") {
        e.preventDefault();
        set({ inspector: !useStore.getState().inspector });
      } else if (e.key === "Escape" && !document.querySelector(".scrim, .pop")) {
        // The grid clears its own selection first; the inspector closes on the next Escape.
        if (!useStore.getState().selection[gridKey]?.keys.length) set({ inspector: false });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [compare, go, jsonCols, set, t.id]);

  const filtered = w !== "";
  // A lost connection: rows already loaded stay, marked as from before (the banner and the status bar say so); with none,
  // the grid's place says it. Nothing is asked of the server until Reconnect.
  const lost = useLive((s) => s.sessions[conn.id]?.status === "lost");
  const offline = lost || page.error?.kind === "connection";
  const unavailable = !page.rows.length && !page.loading && page.error;
  const footer = offline ? null : page.error ? (
    <div className="grid-state err">
      <b>{page.error.kind === "timeout" ? "The server did not answer in time." : page.error.kind === "cancelled" ? "Loading was canceled." : page.error.message}</b>
      {page.error.code && <span className="mono dim"> {page.error.code}</span>}
      {page.error.detail && <div className="dim">{page.error.detail}</div>}
      <button className="btn outline" onClick={page.retry}>
        <ArrowClockwise size={12} /> Try again
      </button>
    </div>
  ) : page.loading && !page.refreshing && page.rows.length ? (
    <div className="grid-state">Loading more rows…</div>
  ) : page.capped ? (
    <div className="grid-state">{grouped(MAX_LOADED)} rows loaded, the most Loupe keeps for one table. Add a filter to reach the rest.</div>
  ) : null;

  return (
    <div className="browse">
      <div className="browse-main">
        <div className="thead">
          <div className="thead-id">
            <div className="thead-title">
              <span className="schema">{t.schema}.</span>
              <h1>{t.name}</h1>
              {t.kind !== "table" && <span className="kind">{t.kind}</span>}
            </div>
            <div className="thead-meta">
              {t.estimate != null && (
                <span data-tip="Planner estimate from the server's statistics, not a count">
                  <b>≈{count(t.estimate)}</b> {t.estimate === 1 ? "row" : "rows"}
                </span>
              )}
              {/* Last: a size read after the page opened joins the line without moving what is already on it. */}
              {size != null && size > 0 && (
                <span className={t.sizeBytes == null ? "late" : undefined}>
                  <b>{bytes(size)}</b>
                </span>
              )}
            </div>
            {t.comment && <div className="thead-comment">{t.comment}</div>}
          </div>
          <div className="seg">
            <button className={tab === "rows" ? "on" : ""} onClick={() => setTab("rows")}>
              Rows
            </button>
            <button className={tab === "structure" ? "on" : ""} onClick={() => setTab("structure")}>
              Structure
            </button>
          </div>
        </div>

        {tab === "rows" ? (
          <>
            <div className="toolbar">
              <FilterBar t={t} />
              {marks.length === 2 && compareCol && (
                <span className="comparebar">
                  <span className="mk">A</span>
                  <span className="mono">{shortId(marks[0])}</span>
                  <ArrowsLeftRight size={12} className="dim" />
                  <span className="mk">B</span>
                  <span className="mono">{shortId(marks[1])}</span>
                  {jsonCols.length > 1 && (
                    <span className="seg" style={{ marginLeft: 4 }}>
                      {jsonCols.map((c) => (
                        <button key={c.name} className={c === compareCol ? "on" : ""} onClick={() => setCmpCol(c.name)}>
                          {c.name}
                        </button>
                      ))}
                    </span>
                  )}
                  <button className="btn primary" onClick={compare}>
                    Compare {jsonCols.length === 1 ? compareCol.name : ""} <kbd style={{ color: "inherit", boxShadow: "inset 0 0 0 1px color-mix(in srgb, currentColor 35%, transparent)" }}>⌘D</kbd>
                  </button>
                </span>
              )}
              <label className="field find">
                <MagnifyingGlass size={12} weight="bold" />
                <input placeholder={`Find in ${plural(page.rows.length, "loaded row")}`} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (setQ(""), (e.target as HTMLInputElement).blur())} />
              </label>
              <button className={`btn icon reload${page.refreshing ? " busy" : ""}`} onClick={page.reload} disabled={offline} data-tip={page.refreshing ? "Reloading the rows…" : "Reload rows"} aria-label="Reload rows">
                <ArrowClockwise size={13} />
              </button>
              <TransposeButton k={gridKey} />
              <ColumnsMenu t={t} gridKey={gridKey} />
              <ExportMenu gridKey={gridKey} table={t} rows={rows} serverSort source={exportSource} name={t.name} estimate={t.estimate} />
            </div>
            {unavailable ? (
              <RowsUnavailable error={page.error!} conn={conn} lost={offline} onRetry={page.retry} />
            ) : (
              <Grid
                table={t}
                rows={rows}
                gridKey={gridKey}
                selected={loc.pk}
                onSelect={onSelect}
                onOpen={onOpen}
                onFilter={onFilter}
                onCellFilter={onCellFilter}
                onValues={onValues}
                filteredCols={filteredCols}
                onExplore={setExploring}
                exploring={exploring}
                serverSort
                onEndReached={q || offline || page.refreshing ? undefined : page.more}
                footer={footer}
                loading={page.loading && !page.rows.length}
                refreshing={page.refreshing}
                scrollKey={JSON.stringify([s, w])}
                empty={page.loading || page.error ? "" : q ? "No loaded rows contain that text." : filtered ? "No rows match this filter." : "This table is empty."}
              />
            )}
            <StatusSlot slot="context">
              <span className="st-item" data-tip="Rows loaded into this page so far; more load as you scroll. The distinct counts and bars under each column header describe these rows, not the whole table">
                {q ? (
                  <>
                    <b>{grouped(rows.length)}</b> of {grouped(page.rows.length)} loaded
                  </>
                ) : offline && page.rows.length ? (
                  <>
                    <b>{grouped(page.rows.length)}</b> loaded before the connection was lost
                  </>
                ) : unavailable ? (
                  "No rows loaded"
                ) : page.loading && !page.rows.length ? (
                  "Loading rows…"
                ) : page.refreshing ? (
                  <>
                    Reloading <b>{grouped(page.rows.length)}</b> loaded rows…
                  </>
                ) : (
                  <>
                    <b>{grouped(page.rows.length)}</b> loaded{page.hasMore ? ", more on scroll" : page.loading ? "" : ", all rows"}
                  </>
                )}
              </span>
              {/* With every row loaded the count is already on screen. */}
              {(exact.value != null || exact.busy || page.hasMore) && (
                <span className="st-item">
                  {exact.value != null ? (
                    <>
                      <b>{grouped(exact.value)}</b>{plural(exact.value, filtered ? "matching row" : "row in table", filtered ? "matching rows" : "rows in table").slice(grouped(exact.value).length)} (exact)
                    </>
                  ) : exact.busy ? (
                    <>
                      Counting… <button className="link" onClick={exact.cancel}>Cancel</button>
                    </>
                  ) : (
                    <>
                      <button className="link" onClick={exact.run} data-tip="Runs count(*) on the server">
                        Count {filtered ? "matches" : "rows"}
                      </button>
                      {exact.error && <span className="dim"> ({exact.error.kind === "timeout" ? "timed out" : exact.error.message})</span>}
                    </>
                  )}
                </span>
              )}
              {page.ms != null && (
                <span className="st-item" data-tip="How long the server took for the last page of rows">
                  {took(page.ms)}
                </span>
              )}
            </StatusSlot>
          </>
        ) : (
          <Structure t={t} />
        )}
      </div>
      {tab === "rows" && exploring && <Explorer t={t} column={exploring} onClose={() => setExploring(null)} />}
      {loc.pk != null &&
        (inspector ? (
          <InspectorPane>
            <Inspector key={`${t.id}:${String(loc.pk)}`} t={t} pk={loc.pk} />
          </InspectorPane>
        ) : (
          <button className="ins-reopen" onClick={() => set({ inspector: true })} data-tip="Show inspector  ⌘I" aria-label="Show inspector">
            <SidebarSimple size={14} style={{ transform: "scaleX(-1)" }} />
          </button>
        ))}
      {tab === "rows" && valuesOf && <ValueFilter key={valuesOf.col} t={t} column={valuesOf.col} at={valuesOf.at} onClose={() => setValuesOf(null)} />}
      <CellEditorHost />
    </div>
  );
}
