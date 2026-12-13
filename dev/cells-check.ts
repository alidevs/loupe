// The grid's cell cursor, apart from the screen: the cells a cursor and a ⇧-range cover, and the text ⌘C writes for them.
// Run: bun dev/cells-check.ts
import assert from "node:assert/strict";
import { isSingle, rangeOf, rangeText, ROW_H, rowWindow } from "../src/browse/cells";
import { KEY, type Column, type Row } from "../src/data/model";

const cols: Column[] = ["id", "name", "note", "meta"].map((name) => ({ name, type: "text", kind: name === "meta" ? "json" : "text" }));
const rows: Row[] = [
  { [KEY]: "1", id: "1", name: "Ada", note: null, meta: { a: [1, 2] } },
  { [KEY]: "2", id: "2", name: "Say \"hi\"", note: "tab\there", meta: null },
  { [KEY]: "3", id: 3, name: "", note: "two\nlines", meta: { n: 1.5 } },
  { [KEY]: "4", id: "4", name: true, note: " padded ", meta: [] },
];

// The cursor alone is one cell; a start makes a rectangle whichever way it was drawn; a start that went away leaves the cursor's own cell.
assert.equal(rangeOf(rows, cols, null, { col: "id" }), null);
assert.equal(rangeOf(rows, cols, "1", null), null);
assert.equal(rangeOf(rows, cols, "9", { col: "id" }), null);
assert.equal(rangeOf(rows, cols, "1", { col: "gone" }), null);
assert.deepEqual(rangeOf(rows, cols, "2", { col: "note" }), { r0: 1, r1: 1, c0: 2, c1: 2 });
assert.deepEqual(rangeOf(rows, cols, "4", { col: "name", from: { row: "2", col: "meta" } }), { r0: 1, r1: 3, c0: 1, c1: 3 });
assert.deepEqual(rangeOf(rows, cols, "1", { col: "id", from: { row: "3", col: "note" } }), { r0: 0, r1: 2, c0: 0, c1: 2 });
assert.deepEqual(rangeOf(rows, cols, "3", { col: "note", from: { row: "7", col: "name" } }), { r0: 2, r1: 2, c0: 1, c1: 2 });
assert.deepEqual(rangeOf(rows, cols, "3", { col: "note", from: { row: "1", col: "gone" } }), { r0: 0, r1: 2, c0: 2, c1: 2 });
assert.ok(isSingle({ r0: 1, r1: 1, c0: 2, c1: 2 }));
assert.ok(!isSingle({ r0: 1, r1: 2, c0: 2, c1: 2 }));

// One cell: its value exactly as loaded and nothing else, never quoted. NULL has no text.
const one = (r: number, c: number) => rangeText(rows, cols, { r0: r, r1: r, c0: c, c1: c });
assert.equal(one(0, 1), "Ada");
assert.equal(one(1, 1), 'Say "hi"');
assert.equal(one(1, 2), "tab\there");
assert.equal(one(2, 2), "two\nlines");
assert.equal(one(3, 2), " padded ");
assert.equal(one(2, 0), "3");
assert.equal(one(3, 1), "true");
assert.equal(one(0, 3), '{"a":[1,2]}');
assert.equal(one(2, 3), '{"n":1.5}');
assert.equal(one(2, 1), "");
assert.equal(one(0, 2), null);
assert.equal(one(1, 3), null);

// Several cells: the app's TSV without a header, rows joined by newlines and none at the end. NULL is an empty field, an empty string is "".
assert.equal(rangeText(rows, cols, { r0: 0, r1: 0, c0: 0, c1: 2 }), "1\tAda\t");
assert.equal(rangeText(rows, cols, { r0: 0, r1: 1, c0: 0, c1: 1 }), '1\tAda\n2\t"Say ""hi"""');
assert.equal(rangeText(rows, cols, { r0: 1, r1: 2, c0: 2, c1: 2 }), '"tab\there"\n"two\nlines"');
assert.equal(rangeText(rows, cols, { r0: 2, r1: 3, c0: 1, c1: 3 }), '""\t"two\nlines"\t"{""n"":1.5}"\ntrue\t" padded "\t[]');
assert.equal(rangeText(rows, cols, { r0: 0, r1: 1, c0: 2, c1: 2 }), '\n"tab\there"');
assert.equal(rangeText(rows, cols, { r0: 0, r1: 1, c0: 3, c1: 3 }), '"{""a"":[1,2]}"\n');

// Transposed: a line per column and a field per row, as the grid shows them, with the same quoting; one cell is unchanged.
assert.equal(rangeText(rows, cols, { r0: 0, r1: 1, c0: 0, c1: 2 }, true), '1\t2\nAda\t"Say ""hi"""\n\t"tab\there"');
assert.equal(rangeText(rows, cols, { r0: 2, r1: 3, c0: 3, c1: 3 }, true), '"{""n"":1.5}"\t[]');
assert.equal(rangeText(rows, cols, { r0: 0, r1: 0, c0: 2, c1: 3 }, true), '\n"{""a"":[1,2]}"');
assert.equal(rangeText(rows, cols, { r0: 0, r1: 0, c0: 2, c1: 2 }, true), null);

// Transposed rows are windowed across at their own pitch.
for (const left of [0, 777, 200 * 25_000, 200 * 49_990]) {
  const [s, e] = rowWindow(left, 1000, 50_000, 200);
  assert.ok(s <= Math.floor(left / 200) && e >= Math.min(50_000, Math.ceil((left + 1000) / 200)) && e - s <= 5 + 24, `left=${left}: [${s}, ${e})`);
}

// Rendering only rows near the viewport: every scroll position renders every row that can be on screen (the header,
// which pushes rows down, included), never more than a screen and a few rows more, and never past the end.
for (const n of [0, 1, 7, 100, 50_000]) {
  for (const h of [96, 640, 1400]) {
    for (let top = 0; top <= Math.max(0, n * ROW_H + 120 - h); top += 37) {
      const [s, e] = rowWindow(top, h, n);
      const lo = Math.max(0, Math.floor((top - 120) / ROW_H));
      const hi = Math.min(n, Math.ceil((top + h) / ROW_H));
      assert.ok(s <= lo && e >= hi && s <= e && e <= n, `n=${n} h=${h} top=${top}: [${s}, ${e}) misses [${lo}, ${hi})`);
      assert.ok(e - s <= Math.ceil(h / ROW_H) + 24, `n=${n} h=${h} top=${top}: ${e - s} rows rendered`);
    }
  }
}
// A small scroll keeps the same rows: nothing new to render until it has moved several rows.
assert.deepEqual(rowWindow(32 * 96, 640, 50_000), rowWindow(32 * 96 + 200, 640, 50_000));

console.log("cells-check: ok");
