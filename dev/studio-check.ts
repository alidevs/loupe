// Theme Studio: saved state always reads back (damaged parts dropped, never a crash), and the chrome stays readable in
// every theme variant at full intensity, for every preset and for six pure hues at once.
// Run: bun dev/studio-check.ts
import assert from "node:assert/strict";
import { FAMILIES, contrast, mix, tokens } from "../src/data/themes";
import { contentTint, coverOf, PRESETS, QUIET, readStudio, sampler, SOLID_MIN, TEXTURES, tinted, type Ground, type Look } from "../src/data/look";

/* Reading saved state ------------------------------------------------------------------------------------------ */
const good: Look = { points: [{ id: "a", x: 0.1, y: 0.2, s: 0.6, c: "#336699" }], intensity: 0.5, texture: "grain", strength: 0.4, accent: false };
const fresh = { themes: PRESETS, global: "", perConn: {} };
for (const text of [null, "", "not json", "null", "5", '"x"', "[]", "{}", '{"themes":"x","global":7,"perConn":[1]}']) assert.deepEqual(readStudio(text), fresh, `unreadable ${text}`);

const saved = readStudio(
  JSON.stringify({
    themes: [
      { id: "mine", name: "Mine", look: good },
      { id: "mine", name: "Again", look: good }, // the same id twice: the first stays
      { id: "rosewood", name: "Shadow", look: good }, // a preset id is never replaced
      { id: "", name: "No id", look: good },
      { id: "blank", name: "  ", look: good },
      { id: "far", name: "Far", look: { ...good, points: [{ ...good.points[0], x: 1.5 }] } },
      { id: "tiny", name: "Tiny", look: { ...good, points: [{ ...good.points[0], s: 0.01 }] } },
      { id: "hue", name: "Hue", look: { ...good, points: [{ ...good.points[0], c: "red" }] } },
      { id: "dup", name: "Dup", look: { ...good, points: [good.points[0], good.points[0]] } },
      { id: "many", name: "Many", look: { ...good, points: Array.from({ length: 7 }, (_, i) => ({ ...good.points[0], id: `p${i}` })) } },
      { id: "tex", name: "Tex", look: { ...good, texture: "plaid" } },
      { id: "hot", name: "Hot", look: { ...good, intensity: 2 } },
      { id: "acc", name: "Acc", look: { ...good, accent: "yes" } },
      { id: "nolook", name: "None" },
      null,
      "theme",
    ],
    global: "mine",
    perConn: { a: "rosewood", b: "", c: "gone", d: 4, e: "far" },
  }),
);
assert.deepEqual(saved.themes.map((t) => t.id), [...PRESETS.map((p) => p.id), "mine"]);
assert.equal(saved.themes.find((t) => t.id === "rosewood")!.name, "Rosewood");
assert.equal(saved.global, "mine");
assert.deepEqual(saved.perConn, { a: "rosewood", b: "" });
// A choice naming a theme that is not there is Original.
assert.equal(readStudio('{"global":"gone"}').global, "");
// Round trip of what the store writes.
assert.deepEqual(readStudio(JSON.stringify({ themes: [{ id: "mine", name: "Mine", look: good }], global: "", perConn: { a: "mine" } })).perConn, { a: "mine" });
// A material reads back; a damaged one is dropped alone, the theme keeps the default material.
const mat = { see: 0.9, blur: 0.1, sat: 1, bright: 0, sheen: 0.5, glow: 0.25 };
const withMat = (m: unknown) => readStudio(JSON.stringify({ themes: [{ id: "m", name: "M", look: { ...good, mat: m } }] })).themes.find((t) => t.id === "m")?.look;
assert.deepEqual(withMat(mat)?.mat, mat);
for (const bad of [null, 3, "frost", {}, { ...mat, blur: 2 }, { ...mat, glow: "x" }]) assert.deepEqual(withMat(bad), good, `damaged material ${JSON.stringify(bad)}`);

/* Readability of the chrome ------------------------------------------------------------------------------------ */
// The Default theme's tokens are literals in base.css.
const css = await Bun.file(new URL("../src/styles/base.css", import.meta.url)).text();
const block = (sel: string) => {
  const at = css.indexOf(`${sel} {`);
  const body = css.slice(at, css.indexOf("\n}", at));
  return (k: string) => body.match(new RegExp(`\\n\\s*--${k}:\\s*([^;]+);`))![1].trim();
};
type Ink = { id: string; mode: "light" | "dark"; bg: string; bg1: string; fg: string; fg3: string; fg4: string; mark: string; bad: string };
const inks: Ink[] = [
  ...(["light", "dark"] as const).map((mode) => {
    const v = block(`[data-theme="${mode}"]`);
    return { id: `default-${mode}`, mode, bg: v("bg"), bg1: v("bg-1"), fg: v("fg"), fg3: v("fg-3"), fg4: v("fg-4"), mark: v("accent-mark"), bad: v("bad") };
  }),
  ...FAMILIES.flatMap((f) => f.variants).map((v) => {
    const t = tokens(v.r);
    return { id: v.id, mode: v.mode, bg: t["--bg"], bg1: t["--bg-1"], fg: t["--fg"], fg3: t["--fg-3"], fg4: t["--fg-4"], mark: t["--accent-mark"], bad: t["--bad"] };
  }),
];
const hues: Look = {
  points: ["#ff0000", "#ffff00", "#00ff00", "#00ffff", "#0000ff", "#ff00ff"].map((c, i) => ({ id: `h${i}`, x: [0.02, 0.5, 0.95, 0.1, 0.1, 0.3][i], y: [0.02, 0.02, 0.02, 0.4, 0.8, 0.98][i], s: 0.35, c })),
  intensity: 1,
  texture: "clear",
  strength: 0,
  accent: false,
};
// Every preset and the six hues, from a whisper to full intensity, and at full intensity with every texture at full
// strength (text there is read over the texture's densest ink too).
const looks = [...PRESETS.map((p) => ({ name: p.name, look: p.look })), { name: "six hues", look: hues }].flatMap(({ name, look }) => [
  ...[0, 0.25, 0.5, 0.75, 1].map((k) => ({ name: `${name} @${k}`, look: { ...look, intensity: k, strength: 0 } })),
  ...TEXTURES.map((t) => ({ name: `${name} @1 ${t.id}`, look: { ...look, intensity: 1, texture: t.id, strength: 1 } })),
]);
// Where text sits in the chrome of a 1440×900 window: the title bar, the rail and sidebar, the page strip, the status bar.
const spots: [number, number][] = [];
for (let x = 0; x <= 1; x += 0.02) spots.push([x, 0.022], [x, 0.985]);
for (let y = 0; y <= 1; y += 0.02) spots.push([0.018, y], [0.1, y], [0.18, y]);
for (let x = 0.2; x <= 1; x += 0.04) spots.push([x, 0.06]);

const hex = (c: number[]) => "#" + c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("");
// Text: ink 7:1 (AAA), quiet labels and counts 4.5:1, hints 3:1; the accent's marks (icons, the current item) 3:1. A
// theme whose own ink is below that on its own chrome (Rosé Pine Dawn's quiet ink, 4.4:1) only has to keep its own.
// Over the texture's densest ink: ink 4.5:1, quiet ink 3:1.
const NEED = { fg: 7, quiet: 4.5, hint: 3, mark: 3, fgDense: 4.5, quietDense: 3 };
type K = keyof typeof NEED;
const worst = Object.fromEntries(Object.keys(NEED).map((k) => [k, Infinity])) as Record<K, number>;
const where = {} as Record<K, string>;
for (const ink of inks) {
  const g: Ground = { mode: ink.mode, chrome: ink.bg1, page: ink.bg, ink: ink.fg, fg3: ink.fg3, fg4: ink.fg4, bad: ink.bad };
  // Quiet ink and hints in the chrome under a look (styles/studio.css).
  const quiet = mix(ink.fg, ink.fg3, QUIET);
  const hint = mix(ink.fg, ink.fg4, QUIET);
  for (const { name, look } of looks) {
    const at = sampler(look, g);
    const cover = coverOf(look, ink.mode);
    const out = [0, 0, 0];
    for (const [x, y] of spots) {
      const bg = hex(at(x, y, out));
      const dense = mix(ink.mode === "light" ? "#000000" : "#ffffff", bg, cover);
      const cases: [K, string, string][] = [["fg", ink.fg, bg], ["quiet", quiet, bg], ["hint", hint, bg], ["mark", ink.mark, bg], ["fgDense", ink.fg, dense], ["quietDense", quiet, dense]];
      for (const [k, c, on] of cases) {
        // How far short of what is needed (or of the theme's own on its chrome, when that is less): ≥ 0 passes.
        const need = Math.min(NEED[k], contrast(c, ink.bg1) - 0.05);
        const r = contrast(c, on) - need;
        if (r < worst[k]) ((worst[k] = r), (where[k] = `${ink.id} · ${name} at ${x.toFixed(2)},${y.toFixed(2)}: ${contrast(c, on).toFixed(2)} on ${on}`));
      }
    }
  }
}
console.log("closest to the limit:", where);
for (const k of Object.keys(NEED) as K[]) assert.ok(worst[k] >= 0, `${k}: ${where[k]}`);

/* Readability of the content ----------------------------------------------------------------------------------- */
// The content's surfaces under a look keep their lightness, so every ink keeps its contrast: at most 5% less than the
// theme's own, or still above what is needed (ink 7:1, quiet 4.5:1, hints, marks and danger 3:1).
const CNEED = { fg: 7, fg3: 4.5, fg4: 3, mark: 3, bad: 3 };
let cworst = Infinity;
let cwhere = "";
for (const ink of inks) {
  const g: Ground = { mode: ink.mode, chrome: ink.bg1, page: ink.bg, ink: ink.fg, fg3: ink.fg3, fg4: ink.fg4, bad: ink.bad };
  for (const { name, look } of looks) {
    const t = contentTint(look, g);
    if (!t) continue;
    for (const surface of [ink.bg, ink.bg1]) {
      const on = tinted(surface, t);
      for (const k of Object.keys(CNEED) as (keyof typeof CNEED)[]) {
        const own = contrast(ink[k], surface);
        const r = contrast(ink[k], on);
        const margin = Math.max(r - own * 0.95, r - CNEED[k]);
        if (margin < cworst) ((cworst = margin), (cwhere = `${ink.id} · ${name} · ${k} on ${on} (was ${surface}): ${r.toFixed(2)} vs ${own.toFixed(2)}`));
      }
    }
  }
}
console.log("content, closest to the limit:", cwhere);
assert.ok(cworst >= 0, cwhere);

/* Readability of the content at its most transparent ----------------------------------------------------------- */
// The content pane is a veil of its surface over the window's wash, never thinner than SOLID_MIN (styles/studio.css);
// 10% of the texture shows through it. Its quiet ink and hints are drawn towards the ink as the chrome's are
// (styles/studio.css: QUIET; hints 15% further). Text there, at the most transparent setting over the most colourful
// wash and the densest texture: ink 6.5:1, quiet 4.5:1, hints, marks and danger 3:1 (or the theme's own, when less).
const VNEED = { fg: 6.5, quiet: 4.5, hint: 3, mark: 3, bad: 3 };
let vworst = Infinity;
let vwhere = "";
const cspots: [number, number][] = [];
for (let x = 0.22; x <= 1; x += 0.04) for (let y = 0.08; y <= 0.96; y += 0.04) cspots.push([x, y]);
for (const ink of inks) {
  const g: Ground = { mode: ink.mode, chrome: ink.bg1, page: ink.bg, ink: ink.fg, fg3: ink.fg3, fg4: ink.fg4, bad: ink.bad };
  const tones = { fg: ink.fg, quiet: mix(ink.fg, ink.fg3, QUIET), hint: mix(ink.fg, ink.fg4, QUIET + 0.15), mark: ink.mark, bad: ink.bad };
  for (const { name, look } of looks) {
    const t = contentTint(look, g);
    const base = ink.mode === "light" ? ink.bg : mix(ink.fg, ink.bg1, 0.03);
    const surface = t ? tinted(base, t) : base;
    const at = sampler(look, g);
    const cover = coverOf(look, ink.mode) * 0.1;
    const out = [0, 0, 0];
    for (const [x, y] of cspots) {
      const veil = mix(surface, hex(at(x, y, out)), SOLID_MIN);
      const on = mix(ink.mode === "light" ? "#000000" : "#ffffff", veil, cover);
      for (const k of Object.keys(VNEED) as (keyof typeof VNEED)[]) {
        // A theme whose own tone is below that on its chrome (Rosé Pine Dawn's quiet ink) only has to keep its own.
        const need = Math.min(VNEED[k], contrast(tones[k], base) - 0.05, contrast(k === "quiet" ? ink.fg3 : k === "hint" ? ink.fg4 : tones[k], ink.bg1) - 0.05);
        const r = contrast(tones[k], on) - need;
        if (r < vworst) ((vworst = r), (vwhere = `${ink.id} · ${name} · ${k} at ${x.toFixed(2)},${y.toFixed(2)}: ${contrast(tones[k], on).toFixed(2)} on ${on}`));
      }
    }
  }
}
console.log("see-through content, closest to the limit:", vwhere);
assert.ok(vworst >= 0, vwhere);

console.log("studio-check: ok");
