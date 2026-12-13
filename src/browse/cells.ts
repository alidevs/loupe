// The grid's cell cursor, apart from the screen: which cells a cursor and a ⇧-range cover, and the text ⌘C writes for them.
import type { Value } from "../data/api";
import { KEY, type Column, type Row } from "../data/model";
import { cellText, formatGrid, formatRows } from "../lib/export";

/** The cell cursor: its column on the focused row, and where a ⇧-range began (absent for a single cell). */
export interface Cursor {
  col: string;
  from?: { row: string; col: string };
}

/** A rectangle of cells as indexes into the displayed rows and columns, both ends included. */
export interface CellRange {
  r0: number;
  r1: number;
  c0: number;
  c1: number;
}

export const isSingle = (r: CellRange) => r.r0 === r.r1 && r.c0 === r.c1;

/** The cells a cursor covers, or null while there is none (no cursor, no focused row, or a column that is hidden now).
 *  A start that has gone away (its row was filtered out, its column hidden) leaves only the cursor's own cell on that axis. */
export function rangeOf(sorted: Row[], cols: Column[], focused: string | null, cursor: Cursor | null): CellRange | null {
  if (!cursor || focused == null) return null;
  const hr = sorted.findIndex((r) => String(r[KEY]) === focused);
  const hc = cols.findIndex((c) => c.name === cursor.col);
  if (hr < 0 || hc < 0) return null;
  const ar = cursor.from ? sorted.findIndex((r) => String(r[KEY]) === cursor.from!.row) : hr;
  const ac = cursor.from ? cols.findIndex((c) => c.name === cursor.from!.col) : hc;
  return { r0: Math.min(ar < 0 ? hr : ar, hr), r1: Math.max(ar < 0 ? hr : ar, hr), c0: Math.min(ac < 0 ? hc : ac, hc), c1: Math.max(ac < 0 ? hc : ac, hc) };
}

/**
 * What ⌘C writes for a range. One cell: its value exactly as loaded and nothing else (no quotes, whatever it holds);
 * NULL has no text, so null: the caller says so and leaves the clipboard alone. Several cells: the app's TSV
 * (lib/export.ts, the same quoting as Copy as TSV) without a header row, rows joined by newlines with none at the end.
 * NULL is an empty field there, and an empty string is "". `flip`: the grid is transposed, so the text is too (a line per column).
 */
export function rangeText(sorted: Row[], cols: Column[], r: CellRange, flip = false): string | null {
  if (isSingle(r)) {
    const v = sorted[r.r0][cols[r.c0].name] as Value | undefined;
    return v == null ? null : cellText(v);
  }
  const rows = sorted.slice(r.r0, r.r1 + 1);
  const fields = cols.slice(r.c0, r.c1 + 1);
  if (!flip) return formatGrid(fields, rows, "tsv", false).slice(0, -1);
  return formatRows(rows.map((_, i) => ({ name: String(i), category: "text" })), fields.map((c) => rows.map((x) => x[c.name] as Value)), "tsv", { headers: false }).slice(0, -1);
}

/** A row's height (.gr in browse.css, border included): rows are laid out at fixed offsets, so only the ones near the
 *  viewport are rendered. */
export const ROW_H = 32;
const OVERSCAN = 8;

/**
 * The rows to render for a viewport `top`…`top + height` (scroll offsets, header included) over `n` rows: the visible
 * ones and at least OVERSCAN either side. The start moves in OVERSCAN steps, so small scrolls render nothing new. At the
 * top the window is not stretched below to make up for the rows above that do not exist.
 */
export function rowWindow(top: number, height: number, n: number, pitch = ROW_H): [start: number, end: number] {
  const first = Math.max(0, Math.floor(top / pitch));
  const start = Math.floor(first / OVERSCAN) * OVERSCAN - OVERSCAN;
  return [Math.min(Math.max(0, start), n), Math.min(n, start + Math.ceil(height / pitch) + 3 * OVERSCAN)];
}
