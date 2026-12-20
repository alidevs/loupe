// Theme Studio: the looks (Loupe's presets and the person's own), the one being edited, and which connection shows
// which. Kept in localStorage; the look on screen is applied by startStudioEffects() (once, from main.tsx).
// Nothing is chosen by default: until a look is picked, the theme shows exactly as before ("Original").
import { create } from "zustand";
import { apply, matOf, MAX_POINTS, PALETTES, readStudio, SWATCHES, TEXTURES, type Look, type Mat, type Point, type Theme } from "./look";
import { useStore } from "../store";

let n = 0;
const pid = () => `p${Date.now().toString(36)}${(n++).toString(36)}`;

interface State {
  /** Presets, then the person's own themes. */
  themes: Theme[];
  /** Every connection's theme ("" = Original). */
  global: string;
  /** Connections with a theme of their own. */
  perConn: Record<string, string>;
  /** Unsaved edits by theme id; what is on screen is the draft when there is one. */
  drafts: Record<string, Look>;
  /** The theme being edited: the active connection's own, else every connection's ("" = Original). */
  editing: string;
  /** The point selected on the canvas. */
  sel: string | null;
  /** The connection tab in front ("" when none). */
  conn: string;
  /** The Studio panel is out. */
  open: boolean;
}

/* Storage ----------------------------------------------------------------------------------------------------- */
const KEY = "loupe.studio.v1";
const saved = readStudio(localStorage.getItem(KEY));
export const useStudio = create<State>(() => ({ ...saved, drafts: {}, editing: saved.global, sel: null, conn: "", open: false }));
const serialize = (s: Pick<State, "themes" | "global" | "perConn">) => JSON.stringify({ themes: s.themes.filter((t) => !t.preset), global: s.global, perConn: s.perConn });
// What was read counts as written: saved text with damaged parts is left as it is until a theme is actually changed.
let stored = serialize(saved);
useStudio.subscribe((s) => {
  const v = serialize(s);
  if (v === stored) return;
  stored = v;
  // A full store keeps the edits on screen; they are written again with the next change.
  try {
    localStorage.setItem(KEY, v);
  } catch {
    stored = "";
  }
});

/* Looks ------------------------------------------------------------------------------------------------------- */
export const lookOf = (id: string, s = useStudio.getState()) => (id ? (s.drafts[id] ?? s.themes.find((t) => t.id === id)?.look ?? null) : null);
/** The look being edited. */
export const current = (s = useStudio.getState()): Look | null => lookOf(s.editing, s);
/** The theme a connection shows. */
export const themeFor = (conn: string, s = useStudio.getState()) => s.perConn[conn] ?? s.global;

/** Change the look being edited; nothing is saved until Save. */
export function edit(fn: (l: Look) => Look) {
  const s = useStudio.getState();
  const l = current(s);
  if (l) useStudio.setState({ drafts: { ...s.drafts, [s.editing]: fn(l) } });
}
export const patch = (p: Partial<Look>) => edit((l) => ({ ...l, ...p }));
export const movePoint = (id: string, p: Partial<Point>) => edit((l) => ({ ...l, points: l.points.map((x) => (x.id === id ? { ...x, ...p } : x)) }));
export function addPoint(x: number, y: number) {
  const l = current();
  if (!l || l.points.length >= MAX_POINTS) return;
  const id = pid();
  const used = new Set(l.points.map((p) => p.c));
  const c = PALETTES.flatMap((p) => p.colors).find((x) => !used.has(x)) ?? SWATCHES[0];
  edit((l) => ({ ...l, points: [...l.points, { id, x, y, s: 0.6, c }] }));
  useStudio.setState({ sel: id });
}
export function removePoint(id: string) {
  edit((l) => ({ ...l, points: l.points.filter((p) => p.id !== id) }));
  if (useStudio.getState().sel === id) useStudio.setState({ sel: null });
}
/** Change the window's material (one value, or a whole treatment). */
export const patchMat = (p: Partial<Mat>) => edit((l) => ({ ...l, mat: { ...matOf(l), ...p } }));
export const recolor = (colors: string[]) => edit((l) => ({ ...l, points: l.points.map((p, i) => ({ ...p, c: colors[i % colors.length] })) }));
/** The next or previous texture, wrapping round. */
export function stepTexture(d: number) {
  const l = current();
  if (!l) return;
  const i = TEXTURES.findIndex((t) => t.id === l.texture);
  patch({ texture: TEXTURES[(((i + d) % TEXTURES.length) + TEXTURES.length) % TEXTURES.length].id });
}

/* Themes ------------------------------------------------------------------------------------------------------ */
export const dirty = (s = useStudio.getState()) => !!s.drafts[s.editing];

/** The scope being styled shows `id`: the connection in front when it has its own theme, else every connection. */
export function choose(id: string) {
  const s = useStudio.getState();
  if (s.conn in s.perConn) useStudio.setState({ perConn: { ...s.perConn, [s.conn]: id }, editing: id, sel: null });
  else useStudio.setState({ global: id, editing: id, sel: null });
}
const uniqueName = (base: string) => {
  const names = new Set(useStudio.getState().themes.map((t) => t.name));
  for (let i = 1; ; i++) if (!names.has(i === 1 ? base : `${base} ${i}`)) return i === 1 ? base : `${base} ${i}`;
};
/** Save the edits. A preset is never overwritten: its edits become a theme of the person's own. */
export function save() {
  const s = useStudio.getState();
  const t = s.themes.find((x) => x.id === s.editing);
  const d = s.drafts[s.editing];
  if (!t || !d) return;
  const { [t.id]: _, ...drafts } = s.drafts;
  if (!t.preset) return useStudio.setState({ themes: s.themes.map((x) => (x.id === t.id ? { ...x, look: d } : x)), drafts });
  const id = pid();
  useStudio.setState({ themes: [...s.themes, { id, name: uniqueName(`${t.name} variation`), look: d }], drafts });
  choose(id);
}
export function duplicate() {
  const s = useStudio.getState();
  const t = s.themes.find((x) => x.id === s.editing);
  const l = current(s);
  if (!t || !l) return;
  const id = pid();
  useStudio.setState({ themes: [...s.themes, { id, name: uniqueName(`${t.name} copy`), look: structuredClone(l) }] });
  choose(id);
}
/** Back to the saved form (a preset: as Loupe ships it). */
export function reset() {
  const { [useStudio.getState().editing]: _, ...drafts } = useStudio.getState().drafts;
  useStudio.setState({ drafts });
}
export function rename(id: string, name: string) {
  const v = name.trim();
  if (v) useStudio.setState((s) => ({ themes: s.themes.map((t) => (t.id === id && !t.preset ? { ...t, name: v } : t)) }));
}
/** Delete one of the person's themes; whatever showed it shows Original. */
export function remove(id: string) {
  const s = useStudio.getState();
  if (!s.themes.some((t) => t.id === id && !t.preset)) return;
  const { [id]: _, ...drafts } = s.drafts;
  useStudio.setState({
    themes: s.themes.filter((x) => x.id !== id),
    drafts,
    global: s.global === id ? "" : s.global,
    perConn: Object.fromEntries(Object.entries(s.perConn).map(([k, v]) => [k, v === id ? "" : v])),
    editing: s.editing === id ? "" : s.editing,
  });
}

/* Per connection ---------------------------------------------------------------------------------------------- */
/** Give the connection in front its own theme (starting from what it shows now), or return it to every connection's. */
export function ownTheme(on: boolean) {
  const s = useStudio.getState();
  if (!s.conn) return;
  if (on) useStudio.setState({ perConn: { ...s.perConn, [s.conn]: themeFor(s.conn, s) } });
  else {
    const { [s.conn]: _, ...rest } = s.perConn;
    useStudio.setState({ perConn: rest, editing: s.global, sel: null });
  }
}

/* Effects ----------------------------------------------------------------------------------------------------- */
/**
 * Keeps the look of the connection in front on <html>: after edits, when the tab in front changes (cross-faded, unless
 * motion is reduced), and when the theme, appearance or Liquid Glass changes underneath (the look adapts to them).
 * Applied once per frame however many changes arrive in it.
 */
export function startStudioEffects() {
  const html = document.documentElement;
  let frame = 0;
  let shown: string | undefined;
  let waiting: MutationObserver | null = null;
  const paint = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const s = useStudio.getState();
      const id = themeFor(s.conn, s);
      const go = () => {
        // At launch the window's .app is not there yet: paint again once it is.
        const look = lookOf(id, s);
        if (apply(look) || !look || waiting) return;
        waiting = new MutationObserver(() => {
          if (!document.querySelector(".app")) return;
          waiting?.disconnect();
          waiting = null;
          paint();
        });
        waiting.observe(document.body, { childList: true, subtree: true });
      };
      const fade = shown !== undefined && shown !== id && "startViewTransition" in document && !matchMedia("(prefers-reduced-motion: reduce)").matches;
      shown = id;
      if (fade) (document as Document & { startViewTransition: (f: () => void) => void }).startViewTransition(go);
      else go();
    });
  };
  const follow = (conn: string) => {
    const s = useStudio.getState();
    if (conn !== s.conn) useStudio.setState({ conn, editing: themeFor(conn, { ...s, conn }), sel: null });
  };
  follow(useStore.getState().active);
  useStore.subscribe((s, p) => s.active !== p.active && follow(s.active));
  useStudio.subscribe((s, p) => (s.themes !== p.themes || s.drafts !== p.drafts || s.global !== p.global || s.perConn !== p.perConn || s.conn !== p.conn) && paint());
  new MutationObserver(paint).observe(html, { attributes: true, attributeFilter: ["data-theme", "data-palette", "data-glass"] });
  // On a screen of another scale the texture's bitmap is drawn again at that scale (data/look.ts raster).
  const scale = () => matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener("change", () => (paint(), scale()), { once: true });
  scale();
  paint();
  // Where the content pane is, for the texture's mask (styles/studio.css): only on resize, never per frame.
  const rect = new ResizeObserver(() => {
    const col = document.querySelector(".main-col");
    const app = document.querySelector(".app");
    if (!col || !app) return;
    const c = col.getBoundingClientRect();
    const a = app.getBoundingClientRect();
    for (const tex of document.querySelectorAll<HTMLElement>(".app > .st-tex")) {
      tex.style.setProperty("--cx", `${c.left - a.left}px`);
      tex.style.setProperty("--cy", `${c.top - a.top}px`);
      tex.style.setProperty("--cw", `${c.width}px`);
      tex.style.setProperty("--ch", `${c.height}px`);
    }
  });
  // The layout's elements come and go (welcome, a new window state): watch whichever are there.
  let seen: (Element | null)[] = [];
  const watch = () => {
    const now = [".app", ".main-col", ".app > .st-tex"].map((s) => document.querySelector(s));
    if (now.every((el, i) => el === seen[i])) return;
    seen = now;
    rect.disconnect();
    for (const el of now) if (el) rect.observe(el);
  };
  watch();
  new MutationObserver(watch).observe(document.body, { childList: true, subtree: true });
}
