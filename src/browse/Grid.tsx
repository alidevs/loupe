import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowUpRight, BracketsCurly, CaretDown, ChartBar, Code, Copy, DownloadSimple, EyeSlash, Key, FunnelSimple, FunnelSimpleX, PencilSimple, SortAscending, SortDescending, Swap, X } from "@phosphor-icons/react";
import type { ExportFormat } from "../data/api";
import type { Column, Database, Row, Table } from "../data/model";
import { KEY, tableById } from "../data/model";
import { useRefTitle } from "../data/live";
import { useSettings } from "../data/settings";
import { useDb, useStore, writeClipboard } from "../store";
import { startDrag } from "../ui/drag";
import { Cell, KindIcon, Scalar, tone } from "../ui/Value";
import { openMenu } from "../ui/ContextMenu";
import { Key as KeyHint, StatusSlot } from "../shell/statusSlots";
import { profileOf, profileStep, salientPaths, SYNC_ROWS, type Profile } from "./profile";
import { inBackground, inView } from "./background";
import { isReturning, rememberScroll, savedScroll } from "./usePages";
import { getAt, isObj } from "../lib/json";
import { count, duration, grouped, plural } from "../lib/format";
import { formatGrid, FORMAT_LABEL, FORMATS, hasExporter, openExporter } from "../lib/export";
import { openJson } from "../json/doc";
import { cellEditBlocker, openCellEditor } from "./edit";
import { isSingle, rangeOf, rangeText, ROW_H, rowWindow, type CellRange, type Cursor } from "./cells";
import { cellFilterBlocker } from "../sql/condition";

const DEFAULT_W: Record<Column["kind"], number> = { uuid: 108, int: 96, num: 96, money: 116, text: 190, bool: 88, time: 150, date: 112, enum: 126, array: 170, json: 280, inet: 124 };
// A column is never narrower than its own name: headers should not need a tooltip to be read.
export const widthOf = (col: Column, t: Table) => Math.max(col.fk ? 172 : col.name === t.title && col.kind === "text" ? 220 : DEFAULT_W[col.kind], Math.min(240, Math.round(col.name.length * 7.7 + 58)));

/** Columns in table order without the hidden ones: what copy and export write, whatever order the grid shows. */
export const dataColumns = (t: Table, hidden: string[] | undefined) => t.columns.filter((c) => !(hidden ?? []).includes(c.name));

// The last sort of each row array: a grid shown again, or the export menu beside it, does not sort 50,000 rows again.
const sortedOf = new WeakMap<Row[], { t: Table; col: string; dir: 1 | -1; out: Row[] }>();

/** Rows in the order the grid shows them when the grid itself sorts (the SQL results; Browse sorts on the server). */
export function sortRows(rows: Row[], t: Table, s: { col: string; dir: 1 | -1 } | undefined): Row[] {
  if (!s) return rows;
  const hit = sortedOf.get(rows);
  if (hit && hit.t === t && hit.col === s.col && hit.dir === s.dir) return hit.out;
  const col = t.columns.find((c) => c.name === s.col);
  const num = col && (col.kind === "int" || col.kind === "num");
  // Each row's key is worked out once, not in every comparison (a JSON document is serialized once, not ~32 times).
  const keys = rows.map((r) => {
    const v = r[s.col];
    return (col?.kind === "json" ? JSON.stringify(v) : num && v != null ? Number(v) : v) as string | number | null;
  });
  const order = rows.map((_, i) => i);
  order.sort((a, b) => {
    const x = keys[a];
    const y = keys[b];
    if (x == null) return 1;
    if (y == null) return -1;
    return (x < y ? -1 : x > y ? 1 : 0) * s.dir;
  });
  const out = order.map((i) => rows[i]);
  sortedOf.set(rows, { t, col: s.col, dir: s.dir, out });
  return out;
}

// Derived per row array, kept as long as the array is: what JSON cells preview, and where each key is shown.
const salientOf = new WeakMap<Row[], { t: Table; v: Record<string, (string | number)[][]> }>();
const indexOf = new WeakMap<Row[], Map<string, number>>();
// Each grid's last measured height (by gridKey), so a grid shown again renders the right rows the first time.
const heights = new Map<string, number>();
/** A row's width when the grid is transposed (a column per row): fixed, so only the rows near the view are rendered. */
const FLIP_W = 200;

const TONE_FILL: Record<string, string> = { good: "var(--good)", warn: "var(--warn)", bad: "var(--bad)" };
// Unranked categories: one ink, stepping lighter, so proportion reads without inventing colours.
const neutralFill = (i: number) => `color-mix(in srgb, var(--fg-3) ${Math.max(18, 72 - i * 13)}%, transparent)`;

function ProfileStrip({ col, p, onPick }: { col: Column; p: Profile; onPick?: (v: string) => void }) {
  const nullPct = p.total ? p.nulls / p.total : 0;
  if (p.type === "parts") {
    let neutral = 0;
    return (
      <div className="prof parts">
        {p.parts.map((x) => {
          const tn = col.kind === "enum" || col.kind === "bool" ? tone(x.value) : "neutral";
          const fill = col.kind === "bool" ? (x.value === "true" ? "var(--fg-2)" : "var(--fg-4)") : tn === "neutral" ? neutralFill(neutral++) : TONE_FILL[tn];
          return <button key={x.value} style={{ flex: x.n, background: fill }} data-tip={`${x.value || "(empty string)"}\n${x.n} of ${plural(p.total, "loaded row")} · click to filter`} aria-label={`Filter ${col.name} to ${x.value || "empty string"}, ${plural(x.n, "row")}`} onClick={(e) => (e.stopPropagation(), onPick?.(x.value))} />;
        })}
        {p.nulls > 0 && <i className="nulls" style={{ flex: p.nulls }} data-tip={`NULL\n${p.nulls} of ${p.total}`} />}
      </div>
    );
  }
  if (p.type === "hist") {
    const max = Math.max(...p.bins);
    const span = p.time ? `${duration(p.hi - p.lo)} span` : `${p.lo} – ${p.hi}`;
    return (
      <div className="prof hist" data-tip={`${span}${p.nulls ? `\n${p.nulls} NULL` : ""}`}>
        {p.bins.map((b, i) => (
          <i key={i} style={{ height: `${b ? 12 + (b / max) * 88 : 0}%` }} />
        ))}
        {nullPct > 0 && <span className="nullbar" style={{ width: `${Math.max(8, nullPct * 100)}%` }} />}
      </div>
    );
  }
  return (
    <div className="prof dist">
      <span>{count(p.distinct)} distinct</span>
      {p.nulls > 0 && <span className="n">{Math.round(nullPct * 100)}% NULL</span>}
    </div>
  );
}

/**
 * A header's profile. Worked out in the render when it is quick; for a big result, read in the background (visible
 * columns first) while the strip waits empty. A growing Browse grid keeps its last profile up until the new one is in.
 */
function useProfile(col: Column, rows: Row[], grows: boolean, el: React.RefObject<HTMLElement | null>): Profile | null {
  const now = useMemo(() => profileOf(col, rows, grows), [col, rows, grows]);
  const [late, setLate] = useState<{ col: Column; rows: Row[]; p: Profile } | null>(null);
  useEffect(() => {
    if (now) return;
    return inBackground(
      (deadline) => {
        const p = profileStep(col, rows, grows, deadline);
        if (p) setLate({ col, rows, p });
        return !!p;
      },
      () => inView(el.current),
    );
  }, [now, col, rows, grows]);
  const p = now ?? (late && late.col === col && late.rows === rows ? late.p : null);
  const kept = useRef<Profile | null>(null);
  if (p) kept.current = p;
  return p ?? (grows ? kept.current : null);
}

/** Memoised: a selection, a focused row or another column's resize leaves every other header as it was. */
const HeaderCell = memo(function HeaderCell({ col, t, gridKey, rows, grows, width, sticky, onFilter, onValues, filtered, onExplore, exploring, pending }: { col: Column; t: Table; gridKey: string; rows: Row[]; grows: boolean; width: number; sticky: boolean; onFilter?: (col: string, value: string) => void; onValues?: (col: string, at: Element) => void; filtered?: boolean; onExplore?: (col: string) => void; exploring?: boolean; pending?: boolean }) {
  // Narrow subscriptions: a selection change elsewhere in the store must not re-render every header.
  const s = useStore((x) => x.sort[gridKey]);
  const set = useStore((x) => x.set);
  const box = useRef<HTMLDivElement>(null);
  const prof = useProfile(col, rows, grows, box);
  const menu = (where: { clientX: number; clientY: number } | Element) =>
    openMenu(where, [
      { label: "Sort Ascending", icon: <SortAscending size={14} />, action: () => setSort(1) },
      { label: "Sort Descending", icon: <SortDescending size={14} />, action: () => setSort(-1) },
      ...(onExplore ? [{ label: "Explore Column", icon: <ChartBar size={14} />, action: () => onExplore(col.name) }] : []),
      ...(values ? [{ label: "Filter by Values…", icon: <FunnelSimple size={14} />, action: () => values() }] : []),
      ...(onFilter ? [{ label: `Filter on ${col.name} in SQL…`, icon: <Code size={14} />, action: () => onFilter(col.name, "") }] : []),
      "-",
      { label: "Hide Column", icon: <EyeSlash size={14} />, disabled: !!col.pk, hint: col.pk ? "primary key" : undefined, action: () => set({ hidden: { ...useStore.getState().hidden, [gridKey]: [...(useStore.getState().hidden[gridKey] ?? []), col.name] } }) },
    ]);
  const setSort = (dir: 1 | -1 | 0) => set({ sort: { ...useStore.getState().sort, [gridKey]: dir ? { col: col.name, dir } : undefined } });
  // The column's value list, under its header. JSON, arrays and binary values have none.
  const values = onValues && !cellFilterBlocker(col) ? () => box.current && onValues(col.name, box.current) : undefined;
  const startResize = (e: React.PointerEvent<HTMLElement>) => {
    const x0 = e.clientX;
    const w0 = width;
    startDrag(e, "x", (ev) => set({ widths: { ...useStore.getState().widths, [`${gridKey}.${col.name}`]: Math.max(64, w0 + ev.clientX - x0) } }));
  };
  return (
    // Right-click opens the column's menu where the pointer is.
    <div ref={box} role="columnheader" aria-sort={s?.col === col.name ? (s.dir === 1 ? "ascending" : "descending") : undefined} className={`gh ${sticky ? "sticky" : ""} ${(col.kind === "num" || col.kind === "int" || col.kind === "money") && !col.fk ? "right" : ""}${exploring ? " exploring" : ""}${values && filtered ? " filtered" : ""}`} onContextMenu={(e) => (e.preventDefault(), menu(e))}>
      <button className="gh-top" onClick={() => setSort(s?.col === col.name ? (s.dir === 1 ? -1 : 0) : 1)} data-tip={col.comment}>
        <KindIcon kind={col.kind} size={11} />
        <span className="gh-name">{col.name}</span>
        {s?.col === col.name && (s.dir === 1 ? <ArrowUp size={11} weight="bold" color="var(--accent-mark)" aria-hidden="true" /> : <ArrowDown size={11} weight="bold" color="var(--accent-mark)" aria-hidden="true" />)}
        {col.pk && <Key size={10} weight="bold" color="var(--accent-mark)" />}
        {col.fk && <ArrowUpRight size={10} weight="bold" color="var(--fg-3)" />}
      </button>
      {values && (
        <button className={`gh-fil${filtered ? " on" : ""}`} onClick={values} aria-label={`Filter ${col.name} by values`} data-tip={filtered ? "Filtered · change the values kept" : "Filter by values"}>
          <FunnelSimple size={10} weight="bold" />
        </button>
      )}
      <button className="gh-menu" onClick={(e) => menu(e.currentTarget)} aria-label={`${col.name} options`}>
        <CaretDown size={9} weight="bold" />
      </button>
      <div className="gh-type">
        {col.type}
        {col.nullable ? <span className="q">?</span> : ""}
        {col.fk && <span className="fk"> → {col.fk.table.split(".")[1]}</span>}
      </div>
      {pending ? <div className="prof sk" aria-hidden="true" style={{ width: "62%" }} /> : prof ? <ProfileStrip col={col} p={prof} onPick={(v) => onFilter?.(col.name, v)} /> : <div className="prof" aria-busy="true" />}
      <span className="gh-resize" onPointerDown={startResize} onDoubleClick={() => set({ widths: { ...useStore.getState().widths, [`${gridKey}.${col.name}`]: widthOf(col, t) } })} />
    </div>
  );
});

interface GridProps {
  table: Table;
  rows: Row[];
  gridKey: string;
  /** The focused row: Browse shows it in the inspector. Selecting rows is the grid's own business (store.selection[gridKey]). */
  selected: string | null;
  onSelect: (key: string) => void;
  onOpen?: (key: string) => void;
  onFilter?: (col: string, value: string) => void;
  /** "Filter by this" / "Exclude this" in a cell's menu, with the column's values in the chosen cells or rows (Browse). */
  onCellFilter?: (col: string, values: unknown[], exclude: boolean) => void;
  /** The column's value list (Browse), from its header or a cell's menu, under the element given. */
  onValues?: (col: string, at: Element) => void;
  /** Columns the filter has a value predicate on: their headers show it. */
  filteredCols?: string[];
  /** "Explore column" in the column menu (Browse, SQL results). `exploring`: the column being explored, marked in its header. */
  onExplore?: (col: string) => void;
  exploring?: string | null;
  /** The server sorts (Browse); the grid only reports the chosen column. */
  serverSort?: boolean;
  /** Called when the user scrolls near the end of the loaded rows. */
  onEndReached?: () => void;
  footer?: ReactNode;
  empty?: string;
  /** The first rows are on their way: placeholders stand where they will be. */
  loading?: boolean;
  /** The rows shown are being asked for again: they stay, quieter, until the answer replaces them. */
  refreshing?: boolean;
  /** A change of this (another sort or filter) brings the grid back to the top. */
  scrollKey?: string;
  /** One of several results shown in turn (a batch): coming back to it keeps its scroll position and selected rows. */
  keepState?: boolean;
  /** Where the transposed switch is kept (store.transposed), when the grid shares it with others: a query page's results. Default: gridKey. */
  transposeKey?: string;
}

/** The toolbar switch between rows as rows and rows as columns. Nothing runs: the grid lays out the rows it has. */
export function TransposeButton({ k }: { k: string }) {
  const on = useStore((s) => !!s.transposed[k]);
  return (
    <button className={`btn icon${on ? " on" : ""}`} aria-pressed={on} aria-label="Transpose" data-tip="Transpose: rows as columns" onClick={() => useStore.getState().set({ transposed: { ...useStore.getState().transposed, [k]: !on } })}>
      <Swap size={13} />
    </button>
  );
}

/** Bar widths for placeholder cells: varied like real values, and the same on every render. */
const SKEL_W = [62, 44, 78, 53, 70, 38, 66, 49];

/**
 * Where rows are about to be: bars at the rows' own pitch, in the grid's own columns, so the rows take their place without
 * anything moving. They fade in after a beat (.sk), so an answer that comes quickly never flashes them. `cols`: per column,
 * whether it is pinned (the key) and right-aligned (numbers).
 */
export function SkeletonRows({ n, cols }: { n: number; cols: { sticky?: boolean; right?: boolean }[] }) {
  return (
    <div className="gr-skel" aria-hidden="true">
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="gr">
          <div className="gc gutter" />
          {cols.map((c, k) => (
            <div key={k} className={`gc${c.sticky ? " sticky" : ""}${c.right ? " right" : ""}`}>
              <i className="sk" style={{ width: `${SKEL_W[(i * 3 + k * 5) % SKEL_W.length]}%` }} />
            </div>
          ))}
          <div className="gc filler" />
        </div>
      ))}
    </div>
  );
}
/** Placeholder rows enough to fill a grid `h` pixels tall. */
export const skeletonCount = (h: number | undefined) => Math.min(48, Math.ceil((h ?? 640) / ROW_H));

/** Follow a single-column foreign key, in a page of its own: by key when it points at the primary key, otherwise as a filter. */
export function followFk(db: Database, col: Column, v: unknown) {
  const ref = tableById(db, col.fk!.table);
  const s = useStore.getState();
  if (ref && ref.pk.length === 1 && ref.pk[0] === col.fk!.column) return s.openPage({ ws: "browse", table: ref.id, pk: String(v) });
  s.openPage({ ws: "browse", table: col.fk!.table, pk: null }, { filters: [{ col: col.fk!.column, op: "=", value: String(v) }] });
}

/** A foreign key reads as the thing it points at, when the referenced table has a name column. */
function RefCell({ conn, db, col, v }: { conn: string; db: Database; col: Column; v: unknown }) {
  const title = useRefTitle(conn, db, col.fk, v);
  if (!title) return <Cell col={col} v={v} />;
  return (
    <span className="v-ref" data-tip={`${col.fk!.table} ${String(v)}`}>
      {title}
    </span>
  );
}

/** A JSON cell shows the paths that differ between rows, not the keys every row shares. */
function JsonCell({ col, v, paths }: { col: Column; v: unknown; paths?: (string | number)[][] }) {
  if (!paths?.length || !isObj(v)) return <Cell col={col} v={v} />;
  return (
    <span className="peek">
      {paths.map((p) => {
        const x = getAt(v, p);
        return (
          <span key={p.join(".")} className="pe">
            <span className="k">{p.length > 1 ? <><span className="dim">{p[p.length - 2]}.</span>{p[p.length - 1]}</> : p[0]}</span>
            {Array.isArray(x) ? <span className="n">[{x.length}]</span> : x === undefined ? <span className="dim">–</span> : <span className="pk-v"><Scalar v={x} /></span>}
          </span>
        );
      })}
    </span>
  );
}

interface RowProps {
  row: Row;
  i: number;
  cols: Column[];
  t: Table;
  /** The focused row. */
  on: boolean;
  /** Part of the selection. */
  sel: boolean;
  /** 0 or 1 when this row is one of the two compared; -1 otherwise. */
  mark: number;
  /** The column the cell cursor is in, on the focused row only. */
  cur: string | null;
  /** Why the cursor cell cannot be edited, when it cannot. */
  curTip: string | null;
  /** A range of cells crossing this row: its first and last column (both -1 when it misses the row), and 1 when this row is its top edge, 2 its bottom, 3 both. */
  c0: number;
  c1: number;
  edge: number;
  onDown: (e: React.MouseEvent, key: string) => void;
  onDbl: (e: React.MouseEvent, key: string) => void;
  onCtx: (e: React.MouseEvent, key: string) => void;
  salient: Record<string, (string | number)[][]>;
  /** The session's catalog and connection id, from the grid: a row reading them itself would re-render on every navigation. */
  db: Database;
  conn: string;
}

/** A cell's go button sits where a double click on the cell lands. It acts on a single click, a beat later, so a
 *  double click there edits the cell (onDbl cancels it) instead of leaving the page under the second click. */
let pendingGo = 0;
const goSoon = (e: React.MouseEvent, go: () => void) => {
  window.clearTimeout(pendingGo);
  if (e.detail === 1) pendingGo = window.setTimeout(go, 280);
};

/** What one cell shows: its value as its column's kind reads, and the button that follows a key or opens a JSON document. */
function CellBody({ c, row, t, salient, db, conn }: { c: Column; row: Row; t: Table; salient: Record<string, (string | number)[][]>; db: Database; conn: string }) {
  const v = row[c.name];
  return (
    <>
      {c.fk && v != null ? <RefCell conn={conn} db={db} col={c} v={v} /> : c.kind === "json" ? <JsonCell col={c} v={v} paths={salient[c.name]} /> : <Cell col={c} v={v} />}
      {c.fk && v != null && t.id !== "result" && (
        <button className="gc-go" aria-label={`Open ${c.fk.table} record ${String(v)}`} data-tip={`Open ${c.fk.table}`} onClick={(e) => goSoon(e, () => followFk(db, c, v))}>
          <ArrowUpRight size={11} weight="bold" />
        </button>
      )}
      {c.kind === "json" && v != null && (
        <button className="gc-go" aria-label={`Open ${c.name} in JSON view`} data-tip="Open JSON  ⌘J" onClick={(e) => goSoon(e, () => openJson(t, row, c.name))}>
          <BracketsCurly size={11} weight="bold" />
        </button>
      )}
    </>
  );
}

const GridRow = memo(function GridRow({ row, i, cols, t, on, sel, mark, cur, curTip, c0, c1, edge, onDown, onDbl, onCtx, salient, db, conn }: RowProps) {
  const id = String(row[KEY]);
  return (
    <div role="row" aria-rowindex={i + 2} aria-selected={sel} className={`gr${on ? " on" : ""}${sel ? " sel" : ""}${mark >= 0 ? " marked" : ""}`} data-pk={id} onMouseDown={(e) => onDown(e, id)} onDoubleClick={(e) => onDbl(e, id)} onContextMenu={(e) => onCtx(e, id)}>
      <div className="gc gutter">{mark >= 0 ? <span className="mark">{"AB"[mark]}</span> : i + 1}</div>
      {cols.map((c, k) => {
        // A foreign key shows a name, and names read from the left.
        const right = (c.kind === "num" || c.kind === "int" || c.kind === "money") && !c.fk;
        // A range of cells is tinted, and its edge cells outline it as one rectangle.
        const rng = k >= c0 && k <= c1 ? ` rng${edge & 1 ? " rng-t" : ""}${edge & 2 ? " rng-b" : ""}${k === c0 ? " rng-l" : ""}${k === c1 ? " rng-r" : ""}` : "";
        return (
          <div key={c.name} role="gridcell" data-col={c.name} data-tip={cur === c.name && curTip ? curTip : undefined} className={`gc ${k === 0 && c.pk ? "sticky" : ""} ${right ? "right" : ""} k-${c.kind}${cur === c.name ? " cur" : ""}${rng}`}>
            <CellBody c={c} row={row} t={t} salient={salient} db={db} conn={conn} />
          </div>
        );
      })}
      <div className="gc filler" />
    </div>
  );
});

/* Selection ------------------------------------------------------------------------ */

const NONE: { keys: string[]; anchor: string | null } = { keys: [], anchor: null };

/** Writes a grid's selection. Browse also mirrors it into `marks`: exactly two selected rows are the pair the JSON compare reads. */
function setSelection(gridKey: string, t: Table, keys: string[], anchor: string | null) {
  const s = useStore.getState();
  // No marks stay the same empty list, so what reads them does not re-render on every click.
  s.set({ selection: { ...s.selection, [gridKey]: { keys, anchor } }, ...(t.id === "result" ? {} : { marks: keys.length === 2 ? keys : s.marks.length ? [] : s.marks }) });
}

/** Keys from `from` to `to` inclusive in display order, listed from `from` outward. `at` maps a key to its display index. */
function between(sorted: Row[], at: Map<string, number>, from: string, to: string): string[] {
  const b = at.get(to) ?? -1;
  const a = at.get(from) ?? -1;
  if (b < 0) return [to];
  const start = a < 0 ? b : a;
  const step = start <= b ? 1 : -1;
  const out: string[] = [];
  for (let i = start; i !== b + step; i += step) out.push(String(sorted[i][KEY]));
  return out;
}

function toClipboard(text: string, done: string) {
  void writeClipboard(text).then((ok) => useStore.getState().notify(ok ? done : "Could not copy. The clipboard is not available."));
}

/** Text the person selected on the page, which ⌘C leaves to the browser. A selection left behind in an editor that has lost focus is not one. */
function pageText(): string {
  const s = window.getSelection();
  const n = s?.anchorNode;
  const host = (n instanceof Element ? n : n?.parentElement)?.closest("[contenteditable], input, textarea");
  return host && host !== document.activeElement ? "" : (s?.toString() ?? "");
}

const clamp = (n: number, len: number) => Math.max(0, Math.min(len - 1, n));

/** What a key does to the cursor: how many rows and columns to move, a step or ±Infinity for the far edge. ⌘ sends an arrow to the edge;
 *  Home and End go to the ends of the row once a cell is chosen, and to the first and last row before. Null for any other key. */
function stepOf(e: KeyboardEvent, inCell: boolean): [rows: number, cols: number] | null {
  const far = e.metaKey || e.ctrlKey;
  const n = far ? Infinity : 1;
  if (e.key === "ArrowUp") return [-n, 0];
  if (e.key === "ArrowDown") return [n, 0];
  if (e.key === "ArrowLeft") return [0, -n];
  if (e.key === "ArrowRight") return [0, n];
  if (far) return null;
  if (e.key === "PageUp") return [-20, 0];
  if (e.key === "PageDown") return [20, 0];
  if (e.key === "Home") return inCell ? [0, -Infinity] : [-Infinity, 0];
  if (e.key === "End") return inCell ? [0, Infinity] : [Infinity, 0];
  return null;
}

/** The keys that work on what the grid has selected, in the status bar: Return says what it does here, and a cell that
 *  cannot be edited says so (with why on hover) rather than offering an edit that will not happen. */
function GridKeys({ t, row, column, range, canOpen }: { t: Table; row?: Row; column?: Column; range: boolean; canOpen: boolean }) {
  const result = t.id === "result";
  const why = !result && row && column ? cellEditBlocker(t, row, column) : null;
  return (
    <StatusSlot slot="keys">
      <KeyHint k="↑↓ ←→">{column ? "move" : "rows · cells"}</KeyHint>
      <KeyHint k="⇧ arrows" minor>{column ? "range" : "more rows"}</KeyHint>
      <KeyHint k="⌘C">{range ? "copy cells" : column ? "copy cell" : "copy row"}</KeyHint>
      {column && !result ? (
        why ? (
          <KeyHint k="↵" off tip={why}>
            open record · cell not editable
          </KeyHint>
        ) : (
          <KeyHint k="↵">edit cell</KeyHint>
        )
      ) : (
        canOpen && <KeyHint k="↵">open record</KeyHint>
      )}
      <KeyHint k="Esc" minor>clear</KeyHint>
    </StatusSlot>
  );
}

export function Grid({ table: t, rows, gridKey, selected, onSelect, onOpen, onFilter, onCellFilter, onValues, filteredCols, onExplore, exploring, serverSort, onEndReached, footer, empty, loading, refreshing, scrollKey, keepState, transposeKey }: GridProps) {
  // Transposed: a row per column and a column per row, from the same rows, selection and cursor (nothing is asked again).
  const flip = useStore((s) => !!s.transposed[transposeKey ?? gridKey]);
  const hidden = useStore((s) => s.hidden[gridKey]);
  const widths = useStore((s) => s.widths);
  const sort = useStore((s) => s.sort[gridKey]);
  const sel = useStore((s) => s.selection[gridKey]) ?? NONE;
  const marks = useStore((s) => s.marks);
  const pageId = useStore((s) => s.page);
  const copyFormat = useSettings((x) => x.copyFormat);
  const { conn, db } = useDb();
  const scroller = useRef<HTMLDivElement>(null);
  const [scrolledX, setScrolledX] = useState(false);
  // The cell cursor: the cell ⌘C copies, ←/→ move along and Return/F2 edit, in the focused row. Absent until a cell is clicked or ←/→ pressed.
  const [cursor, setCursor] = useState<Cursor | null>(null);
  // Whether the grid has the keyboard (it, or nothing, is focused): only then does the status bar show its keys.
  const [owns, setOwns] = useState(() => {
    const a = document.activeElement;
    return !a || a === document.body || a === document.documentElement;
  });
  useEffect(() => {
    const check = () => {
      const a = document.activeElement;
      setOwns(!a || a === document.body || a === document.documentElement || a === scroller.current);
    };
    const later = () => setTimeout(check);
    check();
    document.addEventListener("focusin", check);
    document.addEventListener("focusout", later);
    return () => (document.removeEventListener("focusin", check), document.removeEventListener("focusout", later));
  }, []);
  // keep the primary key first so it can pin while scrolling sideways
  const cols = useMemo(() => dataColumns(t, hidden).sort((a, b) => Number(!!b.pk) - Number(!!a.pk)), [t, hidden]);
  // Transposed: the column names (with their types) pinned on the left, wide enough for the longest within reason.
  const label = useMemo(() => Math.min(320, Math.max(160, ...cols.map((c) => Math.round(c.name.length * 7.7 + c.type.length * 6.6 + 64)))), [cols]);
  const w = (c: Column) => widths[`${gridKey}.${c.name}`] ?? widthOf(c, t);
  // The row-number column, wide enough for the largest number (10,000 rows and up need more than four digits).
  const gutter = Math.max(44, String(rows.length).length * 7 + 16);
  const template = `${gutter}px ${cols.map((c) => `${w(c)}px`).join(" ")} minmax(24px, 1fr)`;
  // A row's full width, stated, so every row and the spacers standing in for unrendered rows span the same width.
  const rowWidth = gutter + cols.reduce((n, c) => n + w(c), 0) + 24;
  // What JSON cells preview, cached on the row array. A big result shows the paths of its first SYNC_ROWS rows at once and
  // the paths of all of them once the background has parsed every document (usually the same paths). The same object while
  // the paths are the same: another page loaded, or the full reading, keeps the rows already drawn as they are.
  const salientNow = useMemo(() => {
    const hit = salientOf.get(rows);
    if (hit && hit.t === t) return { v: hit.v, final: true };
    const big = rows.length > SYNC_ROWS;
    const head = big ? rows.slice(0, SYNC_ROWS) : rows;
    const v = Object.fromEntries(t.columns.filter((c) => c.kind === "json").map((c) => [c.name, salientPaths(head, c.name)]));
    if (!big || !Object.keys(v).length) salientOf.set(rows, { t, v });
    return { v, final: !big || !Object.keys(v).length };
  }, [t, rows]);
  const [lateSalient, setLateSalient] = useState<{ t: Table; rows: Row[]; v: Record<string, (string | number)[][]> } | null>(null);
  useEffect(() => {
    if (salientNow.final) return;
    const cols = t.columns.filter((c) => c.kind === "json");
    let c = 0;
    let i = 0;
    return inBackground(
      (deadline) => {
        // Every document parsed first, a slice at a time (a JSON cell parses on first read), then the paths in one go.
        while (c < cols.length) {
          void rows[i][cols[c].name];
          if (++i === rows.length) (c++, (i = 0));
          if ((i & 255) === 0 && performance.now() >= deadline) return false;
        }
        const v = Object.fromEntries(cols.map((x) => [x.name, salientPaths(rows, x.name)]));
        salientOf.set(rows, { t, v });
        setLateSalient({ t, rows, v });
        return true;
      },
      () => true,
    );
  }, [salientNow]);
  const fresh = lateSalient && lateSalient.t === t && lateSalient.rows === rows ? lateSalient.v : salientNow.v;
  const lastSalient = useRef<Record<string, (string | number)[][]> | null>(null);
  const salient = useMemo(() => {
    const last = lastSalient.current;
    return (lastSalient.current = last && fresh !== last && JSON.stringify(fresh) === JSON.stringify(last) ? last : fresh);
  }, [fresh]);
  const sorted = useMemo(() => (serverSort ? rows : sortRows(rows, t, sort)), [rows, sort, t, serverSort]);
  // Display index by key: selection, ranges and scrolling look rows up here instead of scanning them.
  const index = useMemo(() => {
    let m = indexOf.get(sorted);
    if (!m) indexOf.set(sorted, (m = new Map(sorted.map((r, i) => [String(r[KEY]), i]))));
    return m;
  }, [sorted]);
  const picked = useMemo(() => new Set(sel.keys), [sel.keys]);
  const nPicked = useMemo(() => (sel.keys.length < 2 ? sel.keys.length : sel.keys.reduce((n, k) => n + (index.has(k) ? 1 : 0), 0)), [sel.keys, index]);
  const range = useMemo(() => rangeOf(sorted, cols, selected, cursor), [sorted, cols, selected, cursor]);
  // The viewport, as the rows to render: only those near it are in the DOM (see rowWindow). A grid shown again starts
  // where it was left, at the height it had, so it renders its rows once; a new one waits for the layout effect below
  // (before paint) to measure it.
  const [view, setView] = useState<{ top: number; h: number } | null>(() => {
    const h = heights.get(gridKey);
    const at = isReturning(conn.id) || keepState ? savedScroll(`${conn.id}|${pageId}`, gridKey) : undefined;
    return h == null ? null : { top: at?.top ?? 0, h };
  });
  const [start, end] = view ? rowWindow(view.top, view.h, sorted.length) : [0, 0];
  // Transposed, rows are windowed across (a column each, FLIP_W wide) and columns down: a big result keeps a few dozen cells in the DOM.
  const [across, setAcross] = useState<{ left: number; w: number } | null>(null);
  const [x0, x1] = across ? rowWindow(across.left, across.w, sorted.length, FLIP_W) : [0, 0];
  const [y0, y1] = view ? rowWindow(view.top, view.h, cols.length) : [0, 0];
  const flipRef = useRef(flip);
  flipRef.current = flip;
  // The view last asked for: a scroll or resize that keeps the same rows schedules nothing (not even a render that bails out).
  const asked = useRef(view);
  const askedX = useRef(across);
  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    heights.delete(gridKey);
    heights.set(gridKey, el.clientHeight);
    if (heights.size > 500) heights.delete(heights.keys().next().value!);
    const a = askedX.current;
    if (flipRef.current && !(a && rowWindow(a.left, a.w, Infinity, FLIP_W)[0] === rowWindow(el.scrollLeft, el.clientWidth, Infinity, FLIP_W)[0] && a.w === el.clientWidth)) setAcross((askedX.current = { left: el.scrollLeft, w: el.clientWidth }));
    const v = asked.current;
    if (v && rowWindow(v.top, v.h, Infinity)[0] === rowWindow(el.scrollTop, el.clientHeight, Infinity)[0] && v.h === el.clientHeight) return;
    setView((asked.current = { top: el.scrollTop, h: el.clientHeight }));
  }, [gridKey]);
  useLayoutEffect(measure, [flip]);
  // Back on a tab: the grid opens where it was left (rows come from the parked pages), not at the top. Before the measuring
  // effect below, so it measures the restored place once.
  const restored = useRef(false);
  useLayoutEffect(() => {
    const at = isReturning(conn.id) || keepState ? savedScroll(`${conn.id}|${pageId}`, gridKey) : undefined;
    if (!at || !scroller.current) return;
    scroller.current.scrollTop = at.top;
    scroller.current.scrollLeft = at.left;
    restored.current = true;
  }, []);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);

  // Handlers are stable and read the latest state from here, so memoised rows and headers do not re-render on every selection change.
  const live = useRef({ sorted, index, sel, selected, cols, t, gridKey, cursor, conn, copyFormat, flip, onSelect, onOpen, onEndReached, onFilter, onCellFilter, onValues, onExplore });
  live.current = { sorted, index, sel, selected, cols, t, gridKey, cursor, conn, copyFormat, flip, onSelect, onOpen, onEndReached, onFilter, onCellFilter, onValues, onExplore };
  const filterCol = useCallback((col: string, value: string) => live.current.onFilter?.(col, value), []);
  const exploreCol = useCallback((col: string) => live.current.onExplore?.(col), []);
  const valuesCol = useCallback((col: string, at: Element) => live.current.onValues?.(col, at), []);

  /** The rows a copy acts on, in display order: the selection, else the focused row. */
  const rowsText = useCallback(
    (format: ExportFormat) => {
      const { sorted, sel, selected, t } = live.current;
      const set = new Set(sel.keys);
      let rs = sorted.filter((r) => set.has(String(r[KEY])));
      if (!rs.length) rs = sorted.filter((r) => selected != null && String(r[KEY]) === selected);
      if (!rs.length) return null;
      return { n: rs.length, text: formatGrid(dataColumns(t, useStore.getState().hidden[gridKey]), rs, format, useSettings.getState().copyHeaders) };
    },
    [gridKey],
  );
  const copyRows = useCallback(
    (format: ExportFormat) => {
      const r = rowsText(format);
      if (r) toClipboard(r.text, `Copied ${plural(r.n, "row")} as ${FORMAT_LABEL[format]}`);
      return !!r;
    },
    [rowsText],
  );
  /** What ⌘C copies from the cells given (default: the cell cursor's), or null while no cell is chosen (rows are copied then). `text` is null for a lone NULL: it has none. */
  const cellCopy = useCallback((at?: CellRange) => {
    const { sorted, cols, selected, cursor, flip } = live.current;
    const r = at ?? rangeOf(sorted, cols, selected, cursor);
    if (!r) return null;
    const text = rangeText(sorted, cols, r, flip);
    const [down, wide] = flip ? [r.c1 - r.c0 + 1, r.r1 - r.r0 + 1] : [r.r1 - r.r0 + 1, r.c1 - r.c0 + 1];
    return { text, done: text === null ? "NULL has no value to copy" : isSingle(r) ? `Copied ${cols[r.c0].name}` : `Copied ${grouped(down)}×${grouped(wide)} cells as TSV` };
  }, []);
  const copyCells = useCallback(
    (at?: CellRange) => {
      const c = cellCopy(at);
      if (!c) return false;
      if (c.text === null) useStore.getState().notify(c.done);
      else toClipboard(c.text, c.done);
      return true;
    },
    [cellCopy],
  );
  const editCell = useCallback((id: string, name: string | null) => {
    const { sorted, cols, t, conn } = live.current;
    const row = sorted.find((r) => String(r[KEY]) === id);
    const column = cols.find((c) => c.name === name);
    const [k, c] = [CSS.escape(id), CSS.escape(column?.name ?? "")];
    if (row && column) openCellEditor({ conn, table: t, row, column, anchor: scroller.current?.querySelector(`.gr[data-pk="${k}"] .gc[data-col="${c}"], .gc[data-pk="${k}"][data-col="${c}"]`) });
  }, []);

  // A double click edits the cell both clicks were on. Neither click may move the grid under the pointer (that would
  // put the second click on another cell), and a double click whose clicks landed on different cells does nothing.
  const firstDown = useRef<{ id: string; col: string | null } | null>(null);
  const pointerAt = useRef(0);

  const onDown = useCallback((e: React.MouseEvent, id: string) => {
    if (e.button !== 0) return;
    const { sorted, index, sel, selected, t, gridKey, onSelect } = live.current;
    const name = (e.target as HTMLElement).closest<HTMLElement>(".gc")?.dataset.col;
    if (e.detail <= 1) firstDown.current = { id, col: name ?? null };
    pointerAt.current = performance.now();
    // The grid takes the keyboard: cells cannot be selected, so a click on them leaves a text field focused in WebKit, and
    // that field would keep ⌘C and the arrows. Page text selected earlier (the inspector, the editor behind) goes too:
    // it must not out-vote ⌘C on the cell just chosen.
    scroller.current?.focus({ preventScroll: true });
    window.getSelection()?.removeAllRanges();
    // A click on a cell chooses that cell, and its row as before. The number column, ⇧ and ⌘ clicks choose rows: ⌘C copies rows then.
    setCursor(name && !e.shiftKey && !e.metaKey ? { col: name } : null);
    if (e.shiftKey) {
      const anchor = sel.anchor ?? selected ?? id;
      setSelection(gridKey, t, between(sorted, index, anchor, id), anchor);
    } else if (e.metaKey) {
      const has = sel.keys.includes(id);
      setSelection(gridKey, t, has ? sel.keys.filter((k) => k !== id) : [...sel.keys, id], id);
      if (has) return;
    } else setSelection(gridKey, t, [id], id);
    onSelect(id);
  }, []);

  const onDbl = useCallback(
    (e: React.MouseEvent, id: string) => {
      window.clearTimeout(pendingGo);
      // ⇧ and ⌘ double clicks extend the selection; they do not edit.
      if (e.shiftKey || e.metaKey) return;
      const { sorted, cols, t, onOpen } = live.current;
      const name = (e.target as HTMLElement).closest<HTMLElement>(".gc")?.dataset.col ?? null;
      const first = firstDown.current;
      if (!first || first.id !== id || first.col !== name) return;
      const row = sorted.find((r) => String(r[KEY]) === id);
      const column = cols.find((c) => c.name === name);
      if (name) setCursor({ col: name });
      // A cell that cannot be edited keeps the old meaning of a double click: open the record.
      if (row && column && !cellEditBlocker(t, row, column)) editCell(id, name);
      else onOpen?.(id);
    },
    [editCell],
  );

  const onCtx = useCallback(
    (e: React.MouseEvent, id: string) => {
      e.preventDefault();
      const { sel, sorted, index, cols, t, gridKey, selected, cursor, onSelect } = live.current;
      const name = (e.target as HTMLElement).closest<HTMLElement>(".gc")?.dataset.col ?? null;
      // Right-clicking what is chosen already keeps it (a cell in the range, a row in the selection); anything else is chosen first, as a click would.
      const rg = rangeOf(sorted, cols, selected, cursor);
      const [at, col] = [index.get(id) ?? -1, cols.findIndex((c) => c.name === name)];
      const inside = rg ? at >= rg.r0 && at <= rg.r1 && col >= rg.c0 && col <= rg.c1 : sel.keys.includes(id);
      if (!inside) {
        setSelection(gridKey, t, [id], id);
        setCursor(name ? { col: name } : null);
        onSelect(id);
      }
      const chosen = useStore.getState().selection[gridKey]?.keys ?? [];
      const n = Math.max(1, chosen.reduce((k, key) => k + (index.has(key) ? 1 : 0), 0));
      const row = sorted[at];
      const column = cols[col];
      const why = row && column ? cellEditBlocker(t, row, column, true) : "no cell chosen";
      // Filter on the column's values in what is chosen: the range of cells, else the selected rows, else this cell.
      const { onCellFilter } = live.current;
      const fwhy = !column ? "no cell chosen" : cellFilterBlocker(column);
      const scope = !onCellFilter || fwhy ? [] : rg && inside ? sorted.slice(rg.r0, rg.r1 + 1) : n > 1 ? chosen.flatMap((k) => (index.has(k) ? [sorted[index.get(k)!]] : [])) : row ? [row] : [];
      const values = [...new Map(scope.map((r) => [r[column.name] == null ? null : String(r[column.name]), r[column.name]])).values()];
      const one = values.length === 1 ? (values[0] == null ? "NULL" : String(values[0]).slice(0, 24)) : undefined;
      openMenu(e, [
        { label: n === 1 ? "Copy Row" : `Copy ${grouped(n)} Rows`, icon: <Copy size={14} />, hint: FORMAT_LABEL[live.current.copyFormat], action: () => copyRows(live.current.copyFormat) },
        { label: rg && inside && !isSingle(rg) ? `Copy ${grouped(rg.r1 - rg.r0 + 1)}×${rg.c1 - rg.c0 + 1} Cells` : "Copy Cell Value", disabled: !name, action: () => copyCells(rg && inside ? rg : { r0: at, r1: at, c0: col, c1: col }) },
        { heading: "Copy As" },
        ...FORMATS.map((f) => ({ label: FORMAT_LABEL[f], action: () => copyRows(f) })),
        ...(onCellFilter
          ? [
              "-" as const,
              { label: values.length > 1 ? `Filter by These ${grouped(values.length)} Values` : "Filter by This", icon: <FunnelSimple size={14} />, disabled: !!fwhy, hint: fwhy ?? one, action: () => onCellFilter(column.name, values, false) },
              { label: values.length > 1 ? `Exclude These ${grouped(values.length)} Values` : "Exclude This", icon: <FunnelSimpleX size={14} />, disabled: !!fwhy, hint: fwhy ?? one, action: () => onCellFilter(column.name, values, true) },
              ...(live.current.onValues ? [{ label: "Filter by Values…", disabled: !!fwhy, action: () => live.current.onValues?.(column.name, (e.target as HTMLElement).closest(".gc") ?? (e.target as HTMLElement)) }] : []),
            ]
          : []),
        "-",
        { label: n === 1 ? "Export Row…" : "Export Selection…", icon: <DownloadSimple size={14} />, disabled: !hasExporter(gridKey), action: () => openExporter(gridKey) },
        "-",
        { label: "Edit Cell…", icon: <PencilSimple size={14} />, disabled: !!why, hint: why ?? undefined, action: () => editCell(id, name) },
      ]);
    },
    [copyRows, copyCells, editCell],
  );

  // A new result, or rows that went away, take their selection with them. Result rows are keyed by position, so a new result (a new table)
  // always starts clean; rows hidden by Explore column steps keep theirs, for when the step is undone. A batch result shown again is the same result.
  const mounted = useRef(!keepState);
  useEffect(() => {
    if (!mounted.current) return void (mounted.current = true);
    const cur = useStore.getState().selection[gridKey];
    if (!cur?.keys.length || !rows.length) return;
    if (t.id === "result") return setSelection(gridKey, t, [], null);
    const have = new Set(rows.map((r) => String(r[KEY])));
    const keep = cur.keys.filter((k) => have.has(k));
    if (keep.length !== cur.keys.length) setSelection(gridKey, t, keep, cur.anchor && have.has(cur.anchor) ? cur.anchor : (keep[0] ?? null));
  }, [t.id === "result" ? t : rows]);

  // Keyboard: ←↑↓→ move the cell cursor (⇧ extends a range, ⌘ goes to the edge, Home and End to the ends of the row). With no cursor ↑/↓ walk
  // the rows (⇧ extends the selection) and ←/→ start the cursor. Return/F2 edit it, ⌘A selects every row, ⌘C copies the cells (else the rows),
  // Esc clears. Window-level so it works without clicking the grid first, but only while the grid, or nothing, has focus: a field, the code
  // editor, a menu and the inspector keep the keys they are given.
  useEffect(() => {
    const mine = () => {
      const a = document.activeElement;
      return (!a || a === document.body || a === document.documentElement || a === scroller.current) && !document.querySelector(".scrim, .pop, .jf");
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || !mine()) return;
      const { sorted, index, sel, selected, cols, t, gridKey, cursor, onSelect, onOpen, onEndReached } = live.current;
      const key = e.key;
      const mod = e.metaKey || e.ctrlKey;
      const k = key.toLowerCase();
      if (mod && !e.shiftKey && (k === "a" || k === "c")) {
        if (k === "a") {
          if (!sorted.length) return;
          e.preventDefault();
          const all = sorted.map((r) => String(r[KEY]));
          setCursor(null);
          setSelection(gridKey, t, all, sel.anchor ?? selected ?? all[0]);
        } else if (!pageText() && (copyCells() || copyRows(live.current.copyFormat))) e.preventDefault();
        return;
      }
      if (key === "Escape") {
        if (!sel.keys.length && !cursor) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        setCursor(null);
        if (sel.keys.length) setSelection(gridKey, t, [], null);
        return;
      }
      const plain = stepOf(e, !!cursor);
      // Transposed, rows run across: ←/→ move between rows and ↑/↓ between columns.
      const step = plain && live.current.flip ? ([plain[1], plain[0]] as const) : plain;
      if (step) {
        e.preventDefault();
        const [dr, dc] = step;
        const at = selected == null ? -1 : (index.get(selected) ?? -1);
        const ci = cursor ? cols.findIndex((c) => c.name === cursor.col) : -1;
        const here = cursor && ci >= 0 ? cursor : null;
        // ⇧ extends a range from where the cursor stood; any other move leaves the cursor alone in its cell.
        const from = e.shiftKey && selected != null && here ? (here.from ?? { row: selected, col: here.col }) : undefined;
        if (dc) {
          if (!cols.length) return;
          // The first ←/→ starts the cursor on the first column (⌘: the last); the rows selected so far give way to the focused one.
          if (!here && sel.keys.length > 1 && selected != null) setSelection(gridKey, t, [selected], selected);
          const to = here ? clamp(ci + dc, cols.length) : Math.abs(dc) === 1 ? 0 : clamp(dc, cols.length);
          setCursor({ col: cols[to].name, from });
          return;
        }
        const next = sorted[clamp(at < 0 && Math.abs(dr) !== Infinity ? 0 : at + dr, sorted.length)];
        if (next) {
          const id = String(next[KEY]);
          if (here) {
            setCursor({ col: here.col, from });
            setSelection(gridKey, t, [id], id);
          } else if (e.shiftKey) {
            const anchor = sel.anchor ?? selected ?? id;
            setSelection(gridKey, t, between(sorted, index, anchor, id), anchor);
          } else setSelection(gridKey, t, [id], id);
          onSelect(id);
        }
        if (at + dr >= sorted.length - 5) onEndReached?.();
        return;
      }
      if (mod) return;
      if (selected != null && (key === "Enter" || key === "F2")) {
        e.preventDefault();
        const row = sorted.find((r) => String(r[KEY]) === selected);
        const column = cursor && cols.find((c) => c.name === cursor.col);
        if (t.id !== "result" && row && column) {
          // Return on a cell that cannot be edited says why, and opens the record as a double click does.
          const why = cellEditBlocker(t, row, column);
          if (why) {
            useStore.getState().notify(`Cannot edit ${column.name}. ${why}`);
            if (key === "Enter") onOpen?.(selected);
          } else editCell(selected, column.name);
        } else if (key === "F2" && t.id !== "result") setCursor(cols[0] ? { col: cols[0].name } : null);
        else if (key === "Enter") onOpen?.(selected);
      }
    };
    // Edit ▸ Copy reaches the page as a copy event rather than a key press.
    const onCopy = (e: ClipboardEvent) => {
      if (!mine() || pageText()) return;
      const cells = cellCopy();
      if (cells) {
        // A lone NULL has nothing to put on the clipboard, which keeps what it had: a selection left on the page must not be copied in its place.
        if (cells.text === null) window.getSelection()?.removeAllRanges();
        else (e.clipboardData?.setData("text/plain", cells.text), e.preventDefault());
        useStore.getState().notify(cells.done);
        return;
      }
      const format = live.current.copyFormat;
      const r = rowsText(format);
      if (!r) return;
      e.clipboardData?.setData("text/plain", r.text);
      e.preventDefault();
      useStore.getState().notify(`Copied ${plural(r.n, "row")} as ${FORMAT_LABEL[format]}`);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("copy", onCopy);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("copy", onCopy);
    };
  }, [copyRows, copyCells, cellCopy, rowsText, editCell]);

  // The focused row stays in view, below the pinned header. Rows off screen are not rendered, so its place is worked out
  // from its index rather than read from the DOM.
  useEffect(() => {
    // A restored view keeps its place even when the focused row is off screen.
    if (restored.current) return void (restored.current = false);
    // A row chosen with the mouse is already under the pointer: scrolling now would put a second click on another row.
    const el = scroller.current;
    const at = selected == null ? undefined : index.get(selected);
    if (performance.now() - pointerAt.current < 600 || !el || at == null) return;
    if (flip) {
      if (at * FLIP_W < el.scrollLeft) el.scrollLeft = at * FLIP_W;
      else if (label + (at + 1) * FLIP_W > el.scrollLeft + el.clientWidth) el.scrollLeft = label + (at + 1) * FLIP_W - el.clientWidth;
      return;
    }
    const head = (el.querySelector(".ghr") as HTMLElement | null)?.offsetHeight ?? 0;
    if (at * ROW_H < el.scrollTop) el.scrollTop = at * ROW_H;
    else if (head + (at + 1) * ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = head + (at + 1) * ROW_H - el.clientHeight;
  }, [selected, flip]);

  // The cursor cell stays in view, clear of the pinned gutter and key column (the key column itself is pinned, so always in view).
  useEffect(() => {
    const box = scroller.current;
    const k = cursor ? cols.findIndex((c) => c.name === cursor.col) : -1;
    if (flip && box && k >= 0 && selected != null && performance.now() - pointerAt.current >= 600) {
      const head = (box.querySelector(".ghr") as HTMLElement | null)?.offsetHeight ?? 0;
      if (k * ROW_H < box.scrollTop) box.scrollTop = k * ROW_H;
      else if (head + (k + 1) * ROW_H > box.scrollTop + box.clientHeight) box.scrollTop = head + (k + 1) * ROW_H - box.clientHeight;
      return;
    }
    if (flip || !box || k < 0 || selected == null || (k === 0 && cols[0].pk) || performance.now() - pointerAt.current < 600) return;
    const left = gutter + cols.slice(0, k).reduce((n, c) => n + w(c), 0);
    const right = left + w(cols[k]);
    const pinned = gutter + (cols[0]?.pk ? w(cols[0]) : 0);
    if (left < box.scrollLeft + pinned) box.scrollLeft = left - pinned;
    else if (right > box.scrollLeft + box.clientWidth) box.scrollLeft = right - box.clientWidth;
  }, [cursor?.col, selected, flip]);

  // Another sort or filter starts at the top, as a new answer would; the rows asked for again stay until it comes.
  const lastScrollKey = useRef(scrollKey);
  useEffect(() => {
    if (lastScrollKey.current === scrollKey) return;
    lastScrollKey.current = scrollKey;
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [scrollKey]);

  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    measure();
    // Only a change is set: the same value set again can still cost a (bailed-out) render on every scroll event.
    if (el.scrollLeft > 4 !== scrolledX) setScrolledX(!scrolledX);
    rememberScroll(`${conn.id}|${pageId}`, gridKey, el.scrollTop, el.scrollLeft);
    if (onEndReached && (flip ? el.scrollLeft + el.clientWidth > el.scrollWidth - 800 : el.scrollTop + el.clientHeight > el.scrollHeight - 800)) onEndReached();
  };

  const selectionBar = (
    <div className="grid-sel" role="status">
      <span>
        <b>{grouped(nPicked)}</b> selected
      </span>
      <button className="btn" onClick={() => copyRows(copyFormat)} data-tip={`Copy as ${FORMAT_LABEL[copyFormat]}  ⌘C`}>
        <Copy size={12} /> Copy
      </button>
      {hasExporter(gridKey) && (
        <button className="btn" onClick={() => openExporter(gridKey)} data-tip="Save the selected rows to a file">
          <DownloadSimple size={12} /> Export…
        </button>
      )}
      <button className="btn icon" onClick={() => setSelection(gridKey, t, [], null)} data-tip="Clear selection  Esc" aria-label="Clear selection">
        <X size={11} weight="bold" />
      </button>
    </div>
  );

  if (flip) {
    const n = sorted.length;
    const shown = sorted.slice(x0, x1);
    const tracks = `${label}px ${x0 * FLIP_W}px ${shown.length ? `repeat(${shown.length}, ${FLIP_W}px) ` : ""}${(n - x1) * FLIP_W}px minmax(24px, 1fr)`;
    const rg = range && !isSingle(range) ? range : null;
    return (
      <div className={`grid ink flip ${scrolledX ? "scrolled-x" : ""}${refreshing ? " refreshing" : ""}`} ref={scroller} tabIndex={0} role="grid" aria-label={t.id === "result" ? "Query result, transposed" : `Rows of ${t.name}, transposed`} aria-rowcount={cols.length + 1} aria-colcount={n + 1} aria-multiselectable="true" aria-busy={loading || refreshing || undefined} style={{ ["--cols" as string]: tracks, ["--row-w" as string]: `${label + n * FLIP_W + 24}px` }} onScroll={onScroll}>
        <div className="ghr" role="row" aria-rowindex={1}>
          <div className="gh gutter" />
          <div />
          {shown.map((r, j) => {
            const i = x0 + j;
            const id = String(r[KEY]);
            const mark = t.id === "result" ? -1 : marks.indexOf(id);
            return (
              <div key={id} role="columnheader" aria-colindex={i + 2} aria-selected={picked.has(id)} className={`gh rec${id === selected ? " on" : ""}${picked.has(id) ? " sel" : ""}`} onMouseDown={(e) => onDown(e, id)} onDoubleClick={(e) => onDbl(e, id)} onContextMenu={(e) => onCtx(e, id)}>
                {mark >= 0 ? <span className="mark">{"AB"[mark]}</span> : i + 1}
              </div>
            );
          })}
          <div />
          <div className="gh filler" />
        </div>
        {y0 > 0 && <div className="gr-gap" style={{ height: y0 * ROW_H }} />}
        {cols.slice(y0, y1).map((c, j) => {
          const k = y0 + j;
          const right = (c.kind === "num" || c.kind === "int" || c.kind === "money") && !c.fk;
          return (
            <div key={c.name} role="row" aria-rowindex={k + 2} className="gr">
              <div role="rowheader" className="gc gutter flabel" data-tip={c.comment}>
                <KindIcon kind={c.kind} size={11} />
                <span className="f-name">{c.name}</span>
                {c.pk && <Key size={10} weight="bold" color="var(--accent-mark)" />}
                <span className="f-type">
                  {c.type}
                  {c.nullable ? "?" : ""}
                </span>
              </div>
              <div />
              {shown.map((r, jj) => {
                const i = x0 + jj;
                const id = String(r[KEY]);
                const on = id === selected;
                const cur = on && cursor?.col === c.name;
                const inRange = rg && i >= rg.r0 && i <= rg.r1 && k >= rg.c0 && k <= rg.c1;
                const rng = inRange ? ` rng${k === rg.c0 ? " rng-t" : ""}${k === rg.c1 ? " rng-b" : ""}${i === rg.r0 ? " rng-l" : ""}${i === rg.r1 ? " rng-r" : ""}` : "";
                return (
                  <div key={id} role="gridcell" data-col={c.name} data-pk={id} data-tip={cur && t.id !== "result" ? (cellEditBlocker(t, r, c) ?? undefined) : undefined} className={`gc ${right ? "right" : ""} k-${c.kind}${on ? " on" : ""}${picked.has(id) ? " sel" : ""}${cur ? " cur" : ""}${rng}`} onMouseDown={(e) => onDown(e, id)} onDoubleClick={(e) => onDbl(e, id)} onContextMenu={(e) => onCtx(e, id)}>
                    <CellBody c={c} row={r} t={t} salient={salient} db={db} conn={conn.id} />
                  </div>
                );
              })}
              <div />
              <div className="gc filler" />
            </div>
          );
        })}
        {y1 < cols.length && <div className="gr-gap" style={{ height: (cols.length - y1) * ROW_H }} />}
        {!n && !loading && <div className="grid-empty">{empty ?? "No rows."}</div>}
        {footer}
        {owns && (selected != null || cursor) && <GridKeys t={t} row={selected == null ? undefined : sorted[index.get(selected) ?? -1]} column={cursor ? cols.find((c) => c.name === cursor.col) : undefined} range={!!range && !isSingle(range)} canOpen={!!onOpen} />}
        {nPicked > 1 && selectionBar}
      </div>
    );
  }

  return (
    <div className={`grid ink ${scrolledX ? "scrolled-x" : ""}${refreshing ? " refreshing" : ""}`} ref={scroller} tabIndex={0} role="grid" aria-label={t.id === "result" ? "Query result" : `Rows of ${t.name}`} aria-rowcount={sorted.length + 1} aria-multiselectable="true" aria-busy={loading || refreshing || undefined} style={{ ["--cols" as string]: template, ["--row-w" as string]: `${rowWidth}px`, ["--gutter-w" as string]: `${gutter}px` }} onScroll={onScroll}>
      <div className="ghr" role="row" aria-rowindex={1}>
        <div className="gh gutter" />
        {cols.map((c, k) => (
          <HeaderCell key={c.name} col={c} t={t} gridKey={gridKey} rows={rows} grows={!!onEndReached} width={w(c)} sticky={k === 0 && !!c.pk} onFilter={onFilter && filterCol} onValues={onValues && valuesCol} filtered={!!filteredCols?.includes(c.name)} onExplore={onExplore && exploreCol} exploring={exploring === c.name} pending={loading && !rows.length} />
        ))}
        <div className="gh filler" />
      </div>
      {start > 0 && <div className="gr-gap" style={{ height: start * ROW_H }} />}
      {sorted.slice(start, end).map((r, j) => {
        const i = start + j;
        const id = String(r[KEY]);
        const on = id === selected;
        const column = on && cursor ? cols.find((c) => c.name === cursor.col) : undefined;
        // The rows a range of cells crosses; one cursor cell is drawn by its own outline.
        const rg = range && !isSingle(range) && i >= range.r0 && i <= range.r1 ? range : null;
        return (
          <GridRow
            key={id}
            row={r}
            i={i}
            cols={cols}
            t={t}
            on={on}
            sel={picked.has(id)}
            mark={t.id === "result" ? -1 : marks.indexOf(id)}
            cur={column ? column.name : null}
            curTip={column && t.id !== "result" ? cellEditBlocker(t, r, column) : null}
            c0={rg ? rg.c0 : -1}
            c1={rg ? rg.c1 : -1}
            edge={rg ? (i === rg.r0 ? 1 : 0) | (i === rg.r1 ? 2 : 0) : 0}
            onDown={onDown}
            onDbl={onDbl}
            onCtx={onCtx}
            salient={salient}
            db={db}
            conn={conn.id}
          />
        );
      })}
      {end < sorted.length && <div className="gr-gap" style={{ height: (sorted.length - end) * ROW_H }} />}
      {!sorted.length && (loading ? <SkeletonRows n={skeletonCount(view?.h)} cols={cols.map((c, k) => ({ sticky: k === 0 && !!c.pk, right: (c.kind === "num" || c.kind === "int" || c.kind === "money") && !c.fk }))} /> : <div className="grid-empty">{empty ?? "No rows."}</div>)}
      {footer}
      {owns && (selected != null || cursor) && (
        <GridKeys t={t} row={selected == null ? undefined : sorted[index.get(selected) ?? -1]} column={cursor ? cols.find((c) => c.name === cursor.col) : undefined} range={!!range && !isSingle(range)} canOpen={!!onOpen} />
      )}
      {/* One focused row is just the cursor; the bar appears for a real multi-row selection. */}
      {nPicked > 1 && selectionBar}
    </div>
  );
}
