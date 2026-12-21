// Theme Studio looks: colour points, intensity and a texture, painted on the window's chrome (styles/studio.css) and
// adapted to the theme and appearance underneath, so every theme, Light, Dark and Liquid Glass keep their own ink.
// Pure apart from ground() and apply(), which read and write <html>.
import { contrast, legible, mix } from "./themes";
import { during } from "../lib/fade";

export type TextureId = "clear" | "grain" | "frost" | "silk" | "waves" | "topo" | "mesh" | "dots" | "linen";
export interface Point {
  id: string;
  /** Position in the window, 0..1. */
  x: number;
  y: number;
  /** How far the colour reaches, 0.25..1 of the window. */
  s: number;
  c: string;
}
export interface Look {
  points: Point[];
  /** 0: a breath of colour; 1: rich. */
  intensity: number;
  texture: TextureId;
  /** 0..1 */
  strength: number;
  /** The accent (selection, focus, where you are) takes its hue from the canvas. */
  accent: boolean;
  /** The window's material (the Studio's Advanced section); absent: DEFAULT_MAT. */
  mat?: Mat;
}
/**
 * The window as a material, every value 0..1. `see`: how much of the window's colour (and, with Liquid Glass, the
 * desktop) shows through the content pane. `blur`, `sat`, `bright`: what the glass does to the desktop behind it (Liquid
 * Glass only; 0.5 is neutral for `sat`, and for `bright` the theme's own: darker under a dark theme, lighter under a
 * light one). `sheen`: light along the window's edge, the tab in front and the pane edges. `glow`: the window's colour
 * reaching into the content pane along the edges it shares with the chrome.
 */
export interface Mat {
  see: number;
  blur: number;
  sat: number;
  bright: number;
  sheen: number;
  glow: number;
}
/** Three treatments to start from; the first is every look's default. */
export const MATS: { id: string; name: string; mat: Mat }[] = [
  { id: "satin", name: "Satin", mat: { see: 0.3, blur: 0.85, sat: 0.5, bright: 0.5, sheen: 0.3, glow: 0.35 } },
  { id: "frost", name: "Frost", mat: { see: 0.6, blur: 0.7, sat: 0.62, bright: 0.48, sheen: 0.5, glow: 0.6 } },
  { id: "prism", name: "Prism", mat: { see: 0.9, blur: 0.18, sat: 0.92, bright: 0.55, sheen: 0.85, glow: 0.9 } },
];
export const DEFAULT_MAT: Mat = MATS[0].mat;
export const matOf = (look: Look) => look.mat ?? DEFAULT_MAT;
/** How solid the content pane is at a `see`: never less than 35% (dev/studio-check.ts keeps text readable there). */
export const SOLID_MIN = 0.35;
export const solidity = (m: Mat) => 1 - m.see * (1 - SOLID_MIN);
/** The backdrop filter Liquid Glass gets under a material: blur up to 40px; saturation 0.3..2.6; brightness around the
 *  theme's own (a dark theme dims the desktop, a light one lifts it). */
export function backdrop(m: Mat, mode: Mode) {
  const sat = m.sat < 0.5 ? 0.3 + 1.4 * m.sat : 1 + (m.sat - 0.5) * 3.2;
  const bright = (mode === "dark" ? 0.56 : 1.12) * 2 ** ((m.bright - 0.5) * 1.6);
  return `blur(${(m.blur * 40).toFixed(1)}px) saturate(${sat.toFixed(2)}) brightness(${bright.toFixed(2)})`;
}

/* OKLab / OKLCH ------------------------------------------------------------------------------------------------- */
type Lab = [number, number, number];
const toLin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toGam = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
export function hexToLab(h: string): Lab {
  const [r, g, b] = [1, 3, 5].map((i) => toLin(parseInt(h.slice(i, i + 2), 16) / 255));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function labToRgb([L, a, b]: Lab): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
}
export const lch = (h: string) => {
  const [L, a, b] = hexToLab(h);
  return { L, C: Math.hypot(a, b), H: (Math.atan2(b, a) * 180) / Math.PI };
};
/** OKLCH to hex, chroma reduced until the colour fits sRGB. */
export function oklch(L: number, C: number, H: number) {
  const rad = (H * Math.PI) / 180;
  let lo = 0;
  let hi = C;
  let rgb = labToRgb([L, C * Math.cos(rad), C * Math.sin(rad)]);
  if (rgb.some((v) => v < -1e-4 || v > 1 + 1e-4)) {
    for (let i = 0; i < 18; i++) {
      const mid = (lo + hi) / 2;
      const t = labToRgb([L, mid * Math.cos(rad), mid * Math.sin(rad)]);
      if (t.some((v) => v < -1e-4 || v > 1 + 1e-4)) hi = mid;
      else ((lo = mid), (rgb = t));
    }
    if (lo === 0) rgb = labToRgb([L, 0, 0]);
  }
  return "#" + rgb.map((v) => Math.round(toGam(Math.min(1, Math.max(0, v))) * 255).toString(16).padStart(2, "0")).join("");
}
const rgbOf = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)).join(" ");

/* Adaptation ---------------------------------------------------------------------------------------------------- */
export type Mode = "light" | "dark";
/** What the look sits on: the theme's chrome step, page and ink, read from the stylesheet. */
export interface Ground {
  mode: Mode;
  chrome: string;
  page: string;
  ink: string;
  /** The theme's quiet ink (labels, counts) and hints (placeholders, kinds). */
  fg3: string;
  fg4: string;
  bad: string;
}
/** How far the chrome's quiet ink and hints move towards the ink under any look (styles/studio.css, 34%). Fixed: a
 *  token the whole window inherits never changes while the intensity is dragged. */
export const QUIET = 0.34;

/**
 * A point's colour as it is painted for this ground: its hue kept, its lightness pulled into a band around the theme's
 * chrome, its chroma scaled by intensity. Light grounds tint downwards from the chrome, dark grounds lift from it; a
 * colour's own lightness moves it a little within the band, so pale and deep points stay distinct. Then it is moved
 * away from the ink, a step at a time, until the ink keeps 7.5:1, quiet ink 4.6:1 and hints 3.1:1 on it, and still
 * 4.5:1 and 3:1 where the texture is densest (`cover`, coverOf): no colour or texture can make the chrome's text hard
 * to read, in any theme (dev/studio-check.ts).
 */
const adapted = new Map<string, string>();
export function adapt(c: string, g: Ground, k: number, cover = 0) {
  // The same colour on the same ground comes back while a point is dragged or the texture turned: computed once.
  const key = `${c}|${k}|${cover}|${g.mode}|${g.chrome}|${g.ink}|${g.fg3}|${g.fg4}`;
  let out = adapted.get(key);
  if (!out) {
    if (adapted.size > 1000) adapted.clear();
    adapted.set(key, (out = adaptOnce(c, g, k, cover)));
  }
  return out;
}
function adaptOnce(c: string, g: Ground, k: number, cover: number) {
  const p = lch(c);
  const base = lch(g.chrome).L;
  const spread = (p.L - 0.65) * 0.08;
  const light = g.mode === "light";
  let L = light ? base - 0.015 - 0.13 * k + spread * k : base + 0.02 + 0.13 * k + spread * k;
  const C = Math.min(p.C, 0.2) * (0.05 + 0.95 * k ** 1.15) * (light ? 0.85 : 0.75);
  let out = oklch(Math.min(0.985, Math.max(0.12, L)), C, p.H);
  const quiet = mix(g.ink, g.fg3, QUIET);
  const hint = mix(g.ink, g.fg4, QUIET);
  const speck = light ? "#000000" : "#ffffff";
  const ok = (bg: string) => {
    const dense = mix(speck, bg, cover);
    return contrast(g.ink, bg) >= 7.5 && contrast(quiet, bg) >= 4.6 && contrast(hint, bg) >= 3.1 && contrast(g.ink, dense) >= 4.5 && contrast(quiet, dense) >= 3;
  };
  for (let i = 0; i < 60 && !ok(out); i++) {
    L += light ? 0.01 : -0.01;
    out = oklch(Math.min(0.99, Math.max(0.05, L)), C, p.H);
  }
  return out;
}

/** The wash's flat colour under its layers: the points' adapted colours averaged in OKLab. */
export function washMean(look: Look, g: Ground) {
  const labs = look.points.map((p) => hexToLab(adapt(p.c, g, look.intensity, coverOf(look, g.mode))));
  const mean = labs.reduce((a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]] as Lab, [0, 0, 0]).map((v) => v / labs.length) as Lab;
  const rgb = labToRgb(mean);
  return "#" + rgb.map((v) => Math.round(toGam(Math.min(1, Math.max(0, v))) * 255).toString(16).padStart(2, "0")).join("");
}

/** The window's wash: one soft radial layer per point over their mean, mixed in OKLab so hues meet without grey. */
export function wash(look: Look, g: Ground, glass: boolean) {
  if (!look.points.length) return "none";
  const cols = look.points.map((p) => adapt(p.c, g, look.intensity, coverOf(look, g.mode)));
  const meanHex = washMean(look, g);
  // Over Liquid Glass the wash is a tint of the glass, never a lid on it: richer looks let less of the desktop through.
  const a = glass ? 0.34 + 0.4 * look.intensity : 1;
  const layers = look.points.map((p, i) => {
    const rgb = rgbOf(cols[i]);
    const r = 30 + p.s * 70;
    return `radial-gradient(in oklab ellipse ${r}% ${r * 1.15}% at ${(p.x * 100).toFixed(2)}% ${(p.y * 100).toFixed(2)}%, rgb(${rgb} / ${a}) 0%, rgb(${rgb} / ${a * 0.72}) 28%, rgb(${rgb} / ${a * 0.32}) 55%, rgb(${rgb} / ${a * 0.08}) 80%, rgb(${rgb} / 0) 100%)`;
  });
  return `${layers.join(", ")}, linear-gradient(rgb(${rgbOf(meanHex)} / ${a}), rgb(${rgbOf(meanHex)} / ${a}))`;
}

/**
 * The wash as a function, for canvases that bend it (the Lens): the same layers, falloff and compositing as wash(),
 * one colour per call, in sRGB 0..255.
 */
export function sampler(look: Look, g: Ground) {
  const cols = look.points.map((p) => adapt(p.c, g, look.intensity, coverOf(look, g.mode)));
  const rgb = cols.map((c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)));
  const labs = cols.map(hexToLab);
  const mean = labs.length ? labs.reduce((a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]] as Lab, [0, 0, 0]).map((v) => v / labs.length) : hexToLab(g.chrome);
  const base = labToRgb(mean as Lab).map((v) => toGam(Math.min(1, Math.max(0, v))) * 255);
  const stops = [1, 0.72, 0.32, 0.08, 0];
  const at = [0, 0.28, 0.55, 0.8, 1];
  const fall = (d: number) => {
    if (d >= 1) return 0;
    let i = 1;
    while (at[i] < d) i++;
    const t = (d - at[i - 1]) / (at[i] - at[i - 1]);
    return stops[i - 1] + (stops[i] - stops[i - 1]) * t;
  };
  const pts = look.points.map((p) => ({ x: p.x, y: p.y, rx: (30 + p.s * 70) / 100, ry: ((30 + p.s * 70) * 1.15) / 100 }));
  return (x: number, y: number, out: number[]) => {
    out[0] = base[0];
    out[1] = base[1];
    out[2] = base[2];
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      const a = fall(Math.hypot((x - p.x) / p.rx, (y - p.y) / p.ry));
      if (a <= 0) continue;
      out[0] += (rgb[i][0] - out[0]) * a;
      out[1] += (rgb[i][1] - out[1]) * a;
      out[2] += (rgb[i][2] - out[2]) * a;
    }
    return out;
  };
}

/* Textures ------------------------------------------------------------------------------------------------------ */
export interface Texture {
  id: TextureId;
  name: string;
}
export const TEXTURES: Texture[] = [
  { id: "clear", name: "Clear" },
  { id: "grain", name: "Grain" },
  { id: "frost", name: "Frost" },
  { id: "silk", name: "Silk" },
  { id: "waves", name: "Waves" },
  { id: "topo", name: "Contour" },
  { id: "mesh", name: "Mesh" },
  { id: "dots", name: "Halftone" },
  { id: "linen", name: "Linen" },
];

const svg = (w: number, h: number, body: string) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}'>${body}</svg>`)}") 0 0 / ${w}px ${h}px`;
/** Noise as ink of the given alpha: the turbulence's red channel drives coverage (gain, offset). */
const noise = (id: string, freq: string, oct: number, gain: number, offset: number, ink: string, a: number, w: number, h = w) =>
  svg(
    w,
    h,
    `<filter id='${id}' x='0' y='0' width='100%' height='100%'><feTurbulence type='fractalNoise' baseFrequency='${freq}' numOctaves='${oct}' seed='7' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 ${ink} 0 0 0 0 ${ink} 0 0 0 0 ${ink} ${gain} 0 0 0 ${offset}'/></filter><rect width='100%' height='100%' filter='url(#${id})' opacity='${a.toFixed(3)}'/>`,
  );

/**
 * How much of the chrome a texture's ink covers where it is densest (the 95th percentile of its ink's opacity over a
 * tile, the dot itself for Halftone), at full strength on a light ground: measured from the rendered tiles. Text has to
 * read there too, so adapt() keeps the wash far enough from the ink.
 */
const COVER: Record<TextureId, number> = { clear: 0, grain: 0.173, frost: 0.161, silk: 0.11, waves: 0.161, topo: 0.169, mesh: 0.051, dots: 0.18, linen: 0.145 };
export const coverOf = (look: Pick<Look, "texture" | "strength">, mode: Mode) => COVER[look.texture] * look.strength * (mode === "light" ? 1 : 0.7);

/** One texture as a background layer, in the ground's ink (dark specks on light, light on dark), at strength `k`. */
export function texture(id: TextureId, mode: Mode, k: number): string | null {
  if (id === "clear" || k <= 0) return null;
  const ink = mode === "light" ? "0" : "1";
  const st = mode === "light" ? "#000" : "#fff";
  // Dark grounds show light ink more: the same strength reads the same.
  const s = k * (mode === "light" ? 1 : 0.7);
  switch (id) {
    case "grain":
      return noise("g", "0.85", 3, 2.4, -0.95, ink, 0.24 * s, 180);
    case "frost":
      // Soft clouds, as frosted glass mottles, with a fine sparkle on top.
      return noise("f2", "1.3", 1, 2.6, -1.3, ink, 0.26 * s, 140) + ", " + noise("f", "0.008", 2, 1.6, -0.62, ink, 0.18 * s, 600);
    case "silk":
      return noise("s", "0.0016 0.028", 2, 2.2, -0.95, ink, 0.2 * s, 700, 360);
    case "waves": {
      const path = (y: number, amp: number) => `<path d='M0 ${y} C 40 ${y - amp}, 80 ${y - amp}, 120 ${y} S 200 ${y + amp}, 240 ${y}' fill='none' stroke='${st}' stroke-width='0.7'/>`;
      const lines = Array.from({ length: 6 }, (_, i) => path(5 + i * 10, 3 + (i % 3) * 1.4)).join("");
      return svg(240, 60, `<g opacity='${(0.32 * s).toFixed(3)}'>${lines}</g>`);
    }
    case "topo":
      return svg(
        560,
        560,
        `<filter id='t' x='0' y='0' width='100%' height='100%'><feTurbulence type='fractalNoise' baseFrequency='0.0042' numOctaves='2' seed='3' stitchTiles='stitch'/><feComponentTransfer><feFuncR type='table' tableValues='0 1 0 1 0 1 0 1 0 1 0 1 0 1 0 1 0'/></feComponentTransfer><feColorMatrix values='0 0 0 0 ${ink} 0 0 0 0 ${ink} 0 0 0 0 ${ink} 9 0 0 0 -8.1'/></filter><rect width='100%' height='100%' filter='url(#t)' opacity='${(0.3 * s).toFixed(3)}'/>`,
      );
    case "mesh":
      return svg(14, 14, `<path d='M14 0V14M0 14H14' stroke='${st}' stroke-width='0.6' opacity='${(0.2 * s).toFixed(3)}'/>`);
    case "dots":
      return svg(9, 9, `<circle cx='4.5' cy='4.5' r='0.95' fill='${st}' opacity='${(0.18 * s).toFixed(3)}'/>`);
    case "linen":
      return noise("lh", "0.9 0.012", 2, 2.6, -1.25, ink, 0.2 * s, 220) + ", " + noise("lv", "0.012 0.9", 2, 2.6, -1.25, ink, 0.16 * s, 220);
  }
}

/* Content ------------------------------------------------------------------------------------------------------- */
/**
 * The tint the content takes (pages, grids, the editor, panels, menus): the wash's mean hue at a fraction of its
 * chroma, mixed into each of the theme's surfaces by an amount the intensity sets. Each surface keeps its own
 * lightness (styles/studio.css: oklch(from <surface> l …)), so the steps between surfaces and every text and syntax
 * colour's contrast stay as the theme made them. Rounded, so dragging re-tints the window in steps, not every frame.
 */
export interface Tint {
  /** Chroma and hue of the colour mixed in, at each surface's own lightness. */
  c: number;
  h: number;
  /** How much of it, 0..1. */
  w: number;
  /** How far near-white surfaces dip to hold it (light grounds: a white page has no room for colour). */
  d: number;
}
export function contentTint(look: Look, g: Ground): Tint | null {
  if (!look.points.length) return null;
  // The hue is the points' mean. The chroma is theirs, not their mean's (hues apart would cancel to grey), scaled by
  // how much they agree: one colour family tints fully, a rainbow leaves the content near neutral.
  let a = 0;
  let b = 0;
  let c = 0;
  let n = 0;
  for (const p of look.points) {
    const [, pa, pb] = hexToLab(p.c);
    a += pa * p.s;
    b += pb * p.s;
    c += Math.min(Math.hypot(pa, pb), 0.2) * p.s;
    n += p.s;
  }
  const C = (c / n) * Math.sqrt(Math.hypot(a, b) / (c || 1)) * (g.mode === "light" ? 0.36 : 0.28);
  if (C < 0.004) return null;
  const step = (v: number, s: number) => Math.round(v / s) * s;
  return { c: step(C, 0.004), h: step(((Math.atan2(b, a) * 180) / Math.PI + 360) % 360, 2), w: step(0.06 + 0.9 * look.intensity ** 1.1, 0.02), d: g.mode === "light" ? 0.015 : 0 };
}
/** A surface under the tint: what styles/studio.css draws, for checks (dev/studio-check.ts). */
export function tinted(surface: string, t: Tint) {
  const [L, a, b] = hexToLab(surface);
  const r = (t.h * Math.PI) / 180;
  const tL = L - t.d * Math.min(1, Math.max(0, (L - 0.9) * 10));
  const ta = t.c * Math.cos(r);
  const tb = t.c * Math.sin(r);
  const A = a + (ta - a) * t.w;
  const B = b + (tb - b) * t.w;
  return oklch(L + (tL - L) * t.w, Math.hypot(A, B), (Math.atan2(B, A) * 180) / Math.PI);
}

/* Accent -------------------------------------------------------------------------------------------------------- */
/** The canvas's most colourful point as the accent, kept clear of Production's danger hue so a selection never reads as a warning. */
export function accentTokens(look: Look, g: Ground): Record<string, string> | null {
  if (!look.accent || !look.points.length) return null;
  const top = look.points.map((p) => lch(p.c)).sort((a, b) => b.C - a.C)[0];
  if (top.C < 0.03) return null;
  let H = top.H;
  const bad = lch(g.bad).H;
  const d = ((H - bad + 540) % 360) - 180;
  if (Math.abs(d) < 24) H = bad + (d < 0 ? -24 : 24);
  const L = g.mode === "light";
  const C = Math.min(top.C, L ? 0.16 : 0.13);
  const accent = oklch(L ? 0.47 : 0.75, C, H);
  const fg = L ? "#ffffff" : g.page;
  const accentFg = contrast(accent, fg) >= 4.5 ? fg : L ? "#000000" : "#ffffff";
  const text = legible(accent, g.ink, [g.page, g.chrome]);
  const rgb = rgbOf(accent).replaceAll(" ", ", ");
  return {
    "--accent": accent,
    "--accent-2": oklch(L ? 0.41 : 0.81, C, H),
    "--accent-fg": accentFg,
    "--accent-text": text,
    "--accent-mark": text,
    "--accent-bg": `rgba(${rgb}, ${L ? 0.06 : 0.12})`,
    "--accent-line": `rgba(${rgb}, ${L ? 0.38 : 0.5})`,
    "--sel-bg": mix(accent, g.page, L ? 0.09 : 0.16),
    "--sel-hover": mix(accent, g.page, L ? 0.13 : 0.22),
    "--sel-ed": mix(accent, g.page, L ? 0.26 : 0.36),
    "--hist": `rgba(${rgb}, 0.26)`,
  };
}

/* Apply --------------------------------------------------------------------------------------------------------- */
/** The theme's own chrome, page, ink and danger colours on <html> (base.css or the theme's rule). */
export function ground(): Ground {
  const html = document.documentElement;
  const cs = getComputedStyle(html);
  const mode: Mode = html.dataset.theme === "dark" ? "dark" : "light";
  const hex = (n: string, d: string) => {
    const v = cs.getPropertyValue(n).trim();
    return /^#[0-9a-f]{6}$/i.test(v) ? v : d;
  };
  const ink = hex("--fg", mode === "light" ? "#1e1517" : "#efe7e9");
  return {
    mode,
    chrome: hex("--bg-1", mode === "light" ? "#f6f3f1" : "#1c1719"),
    page: hex("--bg", mode === "light" ? "#fdfcfb" : "#141012"),
    ink,
    fg3: hex("--fg-3", ink),
    fg4: hex("--fg-4", ink),
    bad: hex("--bad", "#c1391c"),
  };
}

let onHtml: Record<string, string> = {};
let changed = 0;
let pending = 0;
const written = new WeakMap<HTMLElement, Map<string, string>>();
/*
 * Textures on screen are bitmaps at the screen's scale. Over Liquid Glass the window's content is one layer over the
 * backdrop filter, and WebKit redraws the part of it that changes (a scrolling grid, every frame); an SVG background is
 * rendered again each time (its turbulence filter included), a bitmap only copied. The SVG shows until its bitmap is
 * ready. The last few are kept, so turning the dial back and forth does not redraw them.
 */
const rasters = new Map<string, string>();
const rastering = new Set<string>();
const RASTERS_KEPT = 4;
function raster(tex: string, ready: () => void): string {
  const key = `${devicePixelRatio}|${tex}`;
  const hit = rasters.get(key);
  if (hit) return hit;
  if (!rastering.has(key)) {
    rastering.add(key);
    void rasterize(tex, devicePixelRatio)
      .then((r) => {
        if (!r) return;
        rasters.set(key, r);
        ready();
        // Older bitmaps go, never one on screen.
        const shown = new Set([...document.querySelectorAll<HTMLElement>(".app > .st-tex")].map((l) => written.get(l)?.get("background")));
        for (const [k, v] of rasters) {
          if (rasters.size <= RASTERS_KEPT) break;
          if (shown.has(v)) continue;
          for (const m of v.matchAll(/url\("(blob:[^"]+)"\)/g)) URL.revokeObjectURL(m[1]);
          rasters.delete(k);
        }
      })
      // A texture that cannot be drawn to a canvas keeps its SVG, which shows the same.
      .catch(() => {})
      .finally(() => rastering.delete(key));
  }
  return tex;
}
async function rasterize(tex: string, scale: number) {
  const out: string[] = [];
  for (const [, src, w, h] of tex.matchAll(/url\("([^"]+)"\) 0 0 \/ (\d+)px (\d+)px/g)) {
    const img = new Image();
    img.src = src;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = Math.round(+w * scale);
    c.height = Math.round(+h * scale);
    c.getContext("2d")?.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r));
    if (!blob) return null;
    out.push(`url("${URL.createObjectURL(blob)}") 0 0 / ${w}px ${h}px`);
  }
  return out.length ? out.join(", ") : null;
}

/** Sets an element's style property ("" removes it) only when it changed since this module last set it. */
function put(el: HTMLElement, prop: string, value: string) {
  let seen = written.get(el);
  if (!seen) written.set(el, (seen = new Map()));
  if (seen.get(prop) === value) return;
  seen.set(prop, value);
  if (value) el.style.setProperty(prop, value);
  else el.style.removeProperty(prop);
}
/**
 * The look on screen, or none. Only what changed is written. The wash goes on <body> alone, in a property its
 * descendants do not inherit (styles/studio.css @property); the texture is a layer of its own (App's .st-tex) at full
 * strength, its opacity the strength. Dragging a point or turning the strength restyles one element, never the whole
 * window, and every texture is one bitmap whatever the strength (raster). Inherited tokens (the content's tint, the
 * accent) are on <html>: changing them restyles the whole window, so while a dial or point is moving they follow once
 * it rests (the first change of a gesture shows at once). Returns whether everything it paints was there (at launch,
 * and when a look first appears, the layers are not mounted yet).
 *
 * Over Liquid Glass the material's backdrop filter is on .app itself, over the wash on <body>: it filters the desktop
 * and the wash, and everything the window holds paints above it in .app's one layer. A filter on a layer of its own
 * under the window's content made WebKit split everything over it into further window-sized layers (several times the
 * window's pixels in memory).
 */
export function apply(look: Look | null) {
  const html = document.documentElement;
  const next: Record<string, string> = {};
  let bg = "";
  let tex: string | null = null;
  const apps = document.querySelectorAll<HTMLElement>(".app");
  const layers = document.querySelectorAll<HTMLElement>(".app > .st-tex");
  let filter = "";
  if (look && apps.length) {
    const g = ground();
    const m = matOf(look);
    const glass = "glass" in html.dataset;
    tex = look.strength > 0 ? texture(look.texture, g.mode, 1) : null;
    bg = wash(look, g, glass);
    filter = glass ? backdrop(m, g.mode) : "";
    Object.assign(next, accentTokens(look, g));
    const t = contentTint(look, g);
    if (t) Object.assign(next, { "--st-c": t.c.toFixed(3), "--st-h": `${t.h}`, "--st-w": `${Math.round(t.w * 100)}%`, "--st-d": `${t.d}` });
    // The material: how solid the content is (and the colour its covers stand in for), its sheen and its glow, in
    // steps (inherited by the whole window).
    const q = (v: number) => (Math.round(v * 20) / 20).toString();
    const solid = solidity(m);
    // Along the chrome the veil thins to let the colour in, but never below SOLID_MIN overall.
    const edge = Math.max(1 - 0.85 * m.glow, SOLID_MIN / solid);
    Object.assign(next, {
      "--st-see": `${Math.round(solid * 100)}%`,
      "--st-edge": edge.toFixed(2),
      "--st-mean": look.points.length ? washMean(look, g) : g.chrome,
      "--st-sheen": q(m.sheen),
      "--st-glow": q(m.glow),
    });
  }
  const keys = new Set([...Object.keys(onHtml), ...Object.keys(next)]);
  if ([...keys].some((n) => onHtml[n] !== next[n])) {
    clearTimeout(pending);
    const write = () => {
      for (const n of Object.keys(onHtml)) if (!(n in next)) html.style.removeProperty(n);
      for (const [n, v] of Object.entries(next)) if (onHtml[n] !== v) html.style.setProperty(n, v);
      onHtml = next;
    };
    // The first change after a rest shows at once; changes that follow it closely wait for the next rest.
    const now = performance.now();
    if (now - changed > 250) write();
    else pending = window.setTimeout(() => during(write), 200);
    changed = now;
  }
  put(document.body, "--st-bg", bg);
  for (const layer of layers) {
    const svg = tex;
    // The SVG until its bitmap is ready, then the bitmap if the SVG is still what this layer shows.
    put(layer, "background", svg ? raster(svg, () => written.get(layer)?.get("background") === svg && put(layer, "background", raster(svg, () => {}))) : "");
    put(layer, "opacity", tex && look ? String(look.strength) : "0");
  }
  // What Liquid Glass does to the desktop (and the wash) behind the window's content.
  for (const app of apps) put(app, "-webkit-backdrop-filter", filter), put(app, "backdrop-filter", filter);
  if (look && !("studio" in html.dataset)) html.dataset.studio = "";
  else if (!look && "studio" in html.dataset) delete html.dataset.studio;
  // data-see: the content lets the window's colour through (styles/studio.css, glass.css), and the window asks for
  // the Clear glass, whose blur the material sets (data/settings.ts).
  if (look && !("see" in html.dataset)) html.dataset.see = "";
  else if (!look && "see" in html.dataset) delete html.dataset.see;
  return apps.length > 0 && (!tex || layers.length > 0);
}

/* Presets and saved themes ------------------------------------------------------------------------------------ */
export interface Theme {
  id: string;
  name: string;
  look: Look;
  preset?: boolean;
}

const pts = (...xs: [number, number, number, string][]): Point[] => xs.map(([x, y, s, c], i) => ({ id: `k${i}`, x, y, s, c }));
const look = (points: Point[], intensity: number, texture: TextureId, strength: number, accent = false): Look => ({ points, intensity, texture, strength, accent });

/** Curated looks. Points sit where the chrome is: the title bar along the top, the rail and sidebar down the left. */
export const PRESETS: Theme[] = [
  { id: "rosewood", name: "Rosewood", preset: true, look: look(pts([0.05, 0.05, 0.7, "#8a2a3b"], [0.22, 0.85, 0.65, "#c98a6b"], [0.75, 0.02, 0.55, "#b4637a"]), 0.32, "grain", 0.35) },
  { id: "fjord", name: "Fjord", preset: true, look: look(pts([0.04, 0.1, 0.75, "#2f6f8f"], [0.18, 0.9, 0.6, "#7fb7a4"], [0.8, 0.0, 0.6, "#5a78c8"]), 0.45, "frost", 0.45, true) },
  { id: "citrus", name: "Citrus Grove", preset: true, look: look(pts([0.06, 0.06, 0.6, "#e0a12a"], [0.2, 0.75, 0.7, "#8cbf4a"], [0.6, 0.0, 0.55, "#f07c3a"]), 0.4, "linen", 0.4) },
  { id: "dusk", name: "Dusk", preset: true, look: look(pts([0.02, 0.02, 0.7, "#6a4c9c"], [0.3, 0.1, 0.5, "#d46a8a"], [0.12, 0.95, 0.7, "#2c3f7a"]), 0.62, "silk", 0.5, true) },
  { id: "moss", name: "Moss", preset: true, look: look(pts([0.05, 0.2, 0.8, "#4f6b3a"], [0.5, 0.0, 0.6, "#9a8f5a"]), 0.36, "topo", 0.45) },
  { id: "aurora", name: "Aurora", preset: true, look: look(pts([0.04, 0.04, 0.6, "#21b39a"], [0.4, 0.0, 0.5, "#6c5ce7"], [0.85, 0.02, 0.5, "#e84393"], [0.15, 0.8, 0.6, "#0984e3"]), 0.78, "grain", 0.55, true) },
  { id: "porcelain", name: "Porcelain", preset: true, look: look(pts([0.1, 0.1, 0.9, "#9fb3c8"]), 0.14, "dots", 0.3) },
];

/** Colour sets for recolouring every point at once. */
export const PALETTES: { name: string; colors: string[] }[] = [
  { name: "Rosewood", colors: ["#8a2a3b", "#c98a6b", "#b4637a", "#e8c4b0"] },
  { name: "Fjord", colors: ["#2f6f8f", "#7fb7a4", "#5a78c8", "#c6dbe6"] },
  { name: "Ember", colors: ["#c8442c", "#f0a23b", "#7a2e1f", "#f6d28b"] },
  { name: "Lagoon", colors: ["#0f8b8d", "#4fc3b6", "#1d4e89", "#a8e0d1"] },
  { name: "Sakura", colors: ["#e8a0bf", "#ba90c6", "#fbd3d3", "#c0dbea"] },
  { name: "Moss", colors: ["#4f6b3a", "#9a8f5a", "#c2c58a", "#2f3d2a"] },
  { name: "Dusk", colors: ["#6a4c9c", "#d46a8a", "#2c3f7a", "#f2a37a"] },
  { name: "Graphite", colors: ["#5d6470", "#8c94a3", "#3d434d", "#b9c0cc"] },
];

/** Single colours offered in the picker before any custom one. */
export const SWATCHES = ["#8a2a3b", "#c8442c", "#f07c3a", "#e0a12a", "#c2b23a", "#8cbf4a", "#3f9b5c", "#0f8b8d", "#2f6f8f", "#0984e3", "#5a78c8", "#6c5ce7", "#6a4c9c", "#ba5fa7", "#e84393", "#e8a0bf", "#9fb3c8", "#5d6470"];

/** At most this many colour points. */
export const MAX_POINTS = 6;

const num = (v: unknown, lo = 0, hi = 1) => typeof v === "number" && v >= lo && v <= hi;
const isHex = (v: unknown) => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
function validLook(l: unknown): l is Look {
  const x = l as Look | null;
  if (!x || typeof x !== "object" || !Array.isArray(x.points) || x.points.length > MAX_POINTS) return false;
  const ids = new Set(x.points.map((p) => p?.id));
  return (
    ids.size === x.points.length &&
    x.points.every((p) => typeof p?.id === "string" && num(p.x) && num(p.y) && num(p.s, 0.2, 1) && isHex(p.c)) &&
    num(x.intensity) &&
    num(x.strength) &&
    TEXTURES.some((t) => t.id === x.texture) &&
    typeof x.accent === "boolean"
  );
}

const validMat = (m: unknown): m is Mat => !!m && typeof m === "object" && (["see", "blur", "sat", "bright", "sheen", "glow"] as const).every((k) => num((m as Mat)[k]));

/**
 * Saved Studio state (localStorage text) as themes, the theme every connection shows and the connections with their
 * own. Whatever cannot be read is dropped on its own: a damaged theme is left out, a choice naming a theme that is not
 * there falls back to Original, and unreadable text is Original with the presets. Never throws.
 */
export function readStudio(text: string | null): { themes: Theme[]; global: string; perConn: Record<string, string> } {
  let raw: unknown;
  try {
    raw = JSON.parse(text ?? "{}");
  } catch {
    raw = {};
  }
  const o = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as { themes?: unknown; global?: unknown; perConn?: unknown };
  const seen = new Set(PRESETS.map((p) => p.id));
  const own: Theme[] = [];
  for (const t of Array.isArray(o.themes) ? (o.themes as Partial<Theme>[]) : []) {
    if (!t || typeof t.id !== "string" || !t.id || seen.has(t.id) || typeof t.name !== "string" || !t.name.trim() || !validLook(t.look)) continue;
    seen.add(t.id);
    // A damaged material is dropped alone: the look keeps the default one.
    const { mat, ...rest } = t.look;
    own.push({ id: t.id, name: t.name, look: validMat(mat) ? { ...rest, mat } : rest });
  }
  const known = (id: unknown): id is string => typeof id === "string" && (id === "" || seen.has(id));
  const per = o.perConn && typeof o.perConn === "object" && !Array.isArray(o.perConn) ? (o.perConn as Record<string, unknown>) : {};
  return {
    themes: [...PRESETS, ...own],
    global: known(o.global) ? o.global : "",
    perConn: Object.fromEntries(Object.entries(per).filter((e): e is [string, string] => known(e[1]))),
  };
}

/** A swatch of a texture for the dial: the texture alone, at a strength that shows it, as a CSS background. */
const swatches = new Map<string, string>();
export function textureSwatch(id: TextureId, mode: Mode) {
  const key = `${id}|${mode}`;
  let s = swatches.get(key);
  if (s === undefined) swatches.set(key, (s = texture(id, mode, 2.2) ?? "none"));
  return s;
}
