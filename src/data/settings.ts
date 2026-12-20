// User preferences, kept in localStorage. Read with useSettings(selector); change with useSettings.getState().set(patch).
// startSettingsEffects() (once, from main.tsx) also applies the appearance and sends the history limits to the backend.
import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, type ExportFormat } from "./api";
import { resolveTheme, themeCss, THEME_IDS, type ThemeId } from "./themes";

export interface Settings {
  appearance: "system" | "light" | "dark";
  /** Colour theme. Default ("loupe") is the app's own Rosewood / Burgundy. */
  theme: ThemeId;
  /** A variant of the theme by id, or "auto": the theme's light or dark variant, following appearance. */
  themeVariant: string;
  /** Format for ⌘C on rows. */
  copyFormat: ExportFormat;
  /** The format Export starts with; another can still be chosen there. */
  exportFormat: ExportFormat;
  /** CSV/TSV copies and exports start with a header row. */
  copyHeaders: boolean;
  /** Rows a SQL statement without its own LIMIT returns. */
  rowLimit: number;
  /** How NULL shows in grids and the inspector. */
  nullDisplay: "badge" | "text" | "blank";
  /** Timestamps with a time zone: in the Mac's zone, in UTC, or exactly as the server printed them. */
  timeZone: "local" | "utc" | "server";
  editorFontSize: number; // px
  editorTabWidth: 2 | 4;
  /** Completion popup opens while typing; off: only on ⌃Space. */
  completeWhileTyping: boolean;
  /** Case for completed SQL keywords. */
  keywordCase: "upper" | "lower";
  historyRetentionDays: number;
  historyMaxEntries: number;
  /** The history screen shows Loupe's own metadata queries by default. */
  historyShowInternal: boolean;
  /** The table sidebar's width, the same in every connection tab and workspace. */
  sidebarWidth: number;
  /** Liquid Glass: the window's native glass behind the navigation (title bar, rail, sidebar, page strip, status bar), tinted with the theme; content stays solid. */
  glass: boolean;
  /** With Liquid Glass: stronger tints, separators, quiet text and selection. Independent of the Mac's own settings. */
  glassContrast: boolean;
}

export const SIDEBAR_WIDTH = { min: 180, max: 450, default: 224 };

export const DEFAULTS: Settings = {
  appearance: "system",
  theme: "loupe",
  themeVariant: "auto",
  copyFormat: "tsv",
  exportFormat: "csv",
  copyHeaders: true,
  rowLimit: 2000,
  nullDisplay: "badge",
  timeZone: "local",
  editorFontSize: 12.5,
  editorTabWidth: 2,
  completeWhileTyping: true,
  keywordCase: "lower",
  historyRetentionDays: 90,
  historyMaxEntries: 50_000,
  historyShowInternal: false,
  sidebarWidth: SIDEBAR_WIDTH.default,
  glass: false,
  glassContrast: false,
};

/** The most rows any statement returns (the backend's safety cap). */
export const MAX_ROW_LIMIT = 50_000;

const oneOf = (...xs: unknown[]) => (v: unknown) => xs.includes(v);
const bool = (v: unknown) => typeof v === "boolean";
const whole = (lo: number, hi: number) => (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
const VALID: { [K in keyof Settings]: (v: unknown) => boolean } = {
  appearance: oneOf("system", "light", "dark"),
  theme: oneOf(...THEME_IDS),
  themeVariant: (v) => typeof v === "string",
  copyFormat: oneOf("csv", "tsv", "json", "jsonl"),
  exportFormat: oneOf("csv", "tsv", "json", "jsonl"),
  copyHeaders: bool,
  rowLimit: whole(1, MAX_ROW_LIMIT),
  nullDisplay: oneOf("badge", "text", "blank"),
  timeZone: oneOf("local", "utc", "server"),
  editorFontSize: (v) => typeof v === "number" && v >= 10 && v <= 20,
  editorTabWidth: oneOf(2, 4),
  completeWhileTyping: bool,
  keywordCase: oneOf("upper", "lower"),
  historyRetentionDays: whole(1, 3650),
  historyMaxEntries: whole(1000, 1_000_000),
  historyShowInternal: bool,
  sidebarWidth: whole(SIDEBAR_WIDTH.min, SIDEBAR_WIDTH.max),
  glass: bool,
  glassContrast: bool,
};

const KEY = "loupe.settings.v1";

function read(): Settings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    // A missing, mistyped or out-of-range value falls back to the default rather than breaking the app.
    const out: Record<string, unknown> = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS) as (keyof Settings)[]) if (VALID[k](raw[k])) out[k] = raw[k];
    // Before 0.14.1 exports started with the copy format: kept until another export format is chosen.
    if (!VALID.exportFormat(raw.exportFormat) && VALID.copyFormat(raw.copyFormat)) out.exportFormat = raw.copyFormat;
    return out as unknown as Settings;
  } catch {
    return { ...DEFAULTS };
  }
}

export const useSettings = create<Settings & { set: (patch: Partial<Settings>) => void; reset: () => void }>((set, get) => ({
  ...read(),
  set(patch) {
    set(patch);
    const { set: _s, reset: _r, ...values } = get();
    localStorage.setItem(KEY, JSON.stringify(values));
  },
  reset() {
    set({ ...DEFAULTS });
    localStorage.removeItem(KEY);
  },
}));

/** Non-reactive read for event handlers. */
export const settings = (): Settings => useSettings.getState();

/* Effects ------------------------------------------------------------------ */
const dark = window.matchMedia("(prefers-color-scheme: dark)");
const native = "__TAURI_INTERNALS__" in window;
let nativeKey = "";

/** data-theme (light or dark) and data-palette (a theme's variant, absent for the Default theme) on <html>, from the
 *  settings and the system. The window follows, so its titlebar and chrome match. */
function applyAppearance() {
  const { appearance: a, theme, themeVariant } = useSettings.getState();
  const want = a === "system" ? (dark.matches ? "dark" : "light") : a;
  const r = resolveTheme(theme, themeVariant, want);
  const html = document.documentElement;
  // WebKit keeps the old colour on an element whose colour transitions when a theme variable changes under it (the
  // active connection tab stayed dark in Light). Transitions are off while the theme switches, for one frame.
  html.classList.add("theme-switch");
  html.dataset.theme = r.mode;
  if (r.palette) html.dataset.palette = r.palette;
  else delete html.dataset.palette;
  void html.offsetWidth;
  requestAnimationFrame(() => html.classList.remove("theme-switch"));
  // An opaque window takes the theme's background again.
  void applyGlass();
  // Following the Mac: the window stays on the system appearance, so prefers-color-scheme keeps telling the truth.
  const native_ = a === "system" && r.follows ? null : r.mode;
  const key = `${native_}|${r.mode}|${r.palette}`;
  if (!native || key === nativeKey) return;
  nativeKey = key;
  try {
    getCurrentWindow().setTheme(native_).catch(() => undefined);
  } catch {
    /* the window is not available (browser preview) */
  }
}

/** Off: never asked for. Reduced: asked for, but Reduce Transparency or Increase Contrast is on. Glass / vibrancy: what
 *  the window shows (vibrancy: the material of macOS before 26). */
export type GlassState = "off" | "reduced" | "glass" | "vibrancy";
export const useGlass = create<{ state: GlassState }>(() => ({ state: "off" }));

/** Asks the window for its glass (src-tauri/src/glass.rs) and lets the page's surfaces through only when it has it:
 *  data-glass on <html> (styles/glass.css). Without glass it gives the window the theme's opaque background. This is the
 *  only place that sets the window's background: the answer comes first, so an opaque colour never lands on a window
 *  that already shows its glass (at launch it did, and the glass stayed hidden until toggled). Nothing is sent while the
 *  look stays the same, unless `force` (the window came back: Reduce Transparency may have changed). */
let glassKey = "";
async function applyGlass(force = false) {
  const { glass: on, glassContrast } = useSettings.getState();
  const html = document.documentElement;
  html.toggleAttribute("data-glass-contrast", on && glassContrast);
  if (!native) return;
  const bg = getComputedStyle(html).getPropertyValue("--bg").trim();
  // A Theme Studio material on screen (data-see, data/look.ts) sets the glass's blur itself, over the Clear style.
  const clear = "see" in html.dataset;
  const key = `${on}|${bg}|${clear}`;
  if (!force && key === glassKey) return;
  glassKey = key;
  const state = await invoke<GlassState>("set_glass", { on, clear }).catch((): GlassState => "off");
  // A later change already asked again; its answer decides.
  if (key !== glassKey) return;
  useGlass.setState({ state });
  if (state === "glass" || state === "vibrancy") html.dataset.glass = state;
  else {
    delete html.dataset.glass;
    getCurrentWindow().setBackgroundColor(bg).catch(() => undefined);
  }
}

/** A change of theme or appearance cross-fades instead of repainting in place, unless motion is reduced. */
let shown = "";
function applyWithFade() {
  const { appearance, theme, themeVariant } = useSettings.getState();
  const next = `${appearance}|${theme}|${themeVariant}`;
  const changed = shown !== "" && shown !== next;
  shown = next;
  const fade = changed && "startViewTransition" in document && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (fade) (document as Document & { startViewTransition: (f: () => void) => void }).startViewTransition(applyAppearance);
  else applyAppearance();
}

/** Applies the appearance now, follows the system live, and keeps the backend's history limits in step with the settings. */
export function startSettingsEffects() {
  // Every theme's tokens, once, at the end of <head> so they win over base.css.
  const style = document.createElement("style");
  style.id = "loupe-themes";
  style.textContent = themeCss();
  document.head.append(style);
  let limits = "";
  const sync = () => {
    applyWithFade();
    void applyGlass();
    const { historyRetentionDays: days, historyMaxEntries: max } = useSettings.getState();
    if (limits === `${days}/${max}`) return;
    limits = `${days}/${max}`;
    api.historyConfigure(days, max).catch(() => undefined);
  };
  sync();
  dark.addEventListener("change", applyAppearance);
  useSettings.subscribe(sync);
  // A Theme Studio look coming or going changes the glass's style (data-see).
  new MutationObserver(() => void applyGlass()).observe(document.documentElement, { attributes: true, attributeFilter: ["data-see"] });
  // Reduce Transparency changes in System Settings, outside the window: it is read again when the window comes back.
  if (native) void getCurrentWindow().onFocusChanged(({ payload }) => void (payload && useSettings.getState().glass && applyGlass(true)));
}
