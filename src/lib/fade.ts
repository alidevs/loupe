/**
 * Cross-fades a change of theme, appearance or connection colours (data/settings.ts, data/studio.ts) without capturing
 * the window. (A View Transition snapshots the whole window, and the WebKit of macOS 26 keeps that snapshot until the
 * transition's JavaScript object happens to be garbage-collected: memory followed the collector.)
 *
 * The theme's colours are tokens on <html>. For the length of the fade each colour token that changed is held, frame by
 * frame, at a mix of its old and new values (one rule on <body>, `html.fading > body`), and the whole window follows by
 * inheritance: one element's style moves per frame, never thousands of transitions. Elements' own
 * transitions are off meanwhile (.theme-switch), so nothing lags behind or keeps an old colour. The look's wash and
 * texture are images: a copy of the old ones is laid over the new and fades out (.fade-was), and is removed when the
 * fade ends. Nothing outlives the fade.
 * - One fade at a time: a change during a fade carries on from the colours on screen to the latest ones, keeps the
 *   copies (they show where it started), and runs its full length again.
 */
const MS = 180;
let held: CSSStyleDeclaration | null = null;
let names: string[] = [];
let moving = new Map<string, [from: string, to: string]>();
/** Tokens a rule on <body> sets itself: never held there. */
const own = new Set<string>();
let t0 = 0;
let frame = 0;
let copies: HTMLElement[] = [];

export function fade(update: () => void) {
  // Where WebKit has no View Transitions (macOS 13), Loupe has always switched at once: it still does, which also
  // spares that WebKit repainting the window every frame of a fade.
  if (!("startViewTransition" in document) || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    update();
    return;
  }
  const html = document.documentElement;
  if (!frame) {
    html.classList.add("theme-switch", "fading");
    copies = copyImages();
  }
  retarget(update);
}

/** A change that belongs to the fade under way, if one is (a look's colours, written once a burst of changes rests,
 *  data/look.ts): it fades too. */
export function during(update: () => void) {
  if (frame) retarget(update);
  else update();
}

/**
 * From the colours on screen to the ones `update` leaves. The colours are held on <body> (what the window draws is
 * under it), so <html> takes the new ones at once and tells what they are; held where they were while the change is
 * made, the window restyles for it once.
 */
function retarget(update: () => void) {
  const rule = holder();
  const html = document.documentElement;
  const cs = getComputedStyle(html);
  const from = new Map<string, string>();
  for (const n of tokens()) {
    if (own.has(n)) continue;
    const v = cs.getPropertyValue(n).trim();
    if (v && CSS.supports("color", v)) from.set(n, v);
  }
  // What is moving shows a mix: the colour it comes to now.
  for (const [n, v] of resolve([...moving].map(([n, [a, b]]) => [n, mix(a, b, progress())]))) from.set(n, v);
  rule.cssText = "";
  for (const [n, v] of from) rule.setProperty(n, v, "important");
  update();
  const after = getComputedStyle(html);
  moving = new Map();
  for (const [n, a] of from) {
    const b = after.getPropertyValue(n).trim();
    if (b === a) continue;
    if (CSS.supports("color", b)) moving.set(n, [a, b]);
    // Gone, or no longer a colour: it changes at once.
    else rule.removeProperty(n);
  }
  t0 = 0;
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(step);
}

function step(now: number) {
  // The fade starts from the first frame that shows the change: that frame still shows the colours held.
  if (!t0) {
    t0 = now;
    frame = requestAnimationFrame(step);
    return;
  }
  const p = progress();
  if (p >= 1) return finish();
  paint(p);
  frame = requestAnimationFrame(step);
}

function progress() {
  if (!t0) return 0;
  const t = Math.min(1, (performance.now() - t0) / MS);
  return 1 - (1 - t) ** 3;
}

function paint(p: number) {
  const rule = holder();
  for (const [n, [a, b]] of moving) rule.setProperty(n, mix(a, b, p), "important");
}

const mix = (a: string, b: string, p: number) => `color-mix(in srgb, ${b} ${(p * 100).toFixed(1)}%, ${a})`;

function finish() {
  frame = 0;
  moving.clear();
  if (held) held.cssText = "";
  for (const c of copies) c.remove();
  copies = [];
  const html = document.documentElement;
  html.classList.remove("fading");
  requestAnimationFrame(() => html.classList.remove("theme-switch"));
}

/** The rule that holds the colours mid-fade. */
function holder() {
  if (held) return held;
  const style = document.createElement("style");
  style.id = "loupe-fade";
  document.head.append(style);
  const sheet = style.sheet as CSSStyleSheet;
  sheet.insertRule("html.fading > body {}");
  held = (sheet.cssRules[0] as CSSStyleRule).style;
  return held;
}

/** Every custom property the page's style sheets set (read once). */
function tokens() {
  if (names.length) return names;
  const found = new Set<string>();
  const walk = (rules: CSSRuleList) => {
    for (const r of rules) {
      if (r instanceof CSSStyleRule)
        for (const n of r.style) {
          if (!n.startsWith("--")) continue;
          found.add(n);
          if (/\bbody\b/.test(r.selectorText)) own.add(n);
        }
      if ("cssRules" in r) walk((r as CSSGroupingRule).cssRules);
    }
  };
  for (const s of document.styleSheets) {
    try {
      walk(s.cssRules);
    } catch {
      /* a sheet from elsewhere */
    }
  }
  names = [...found];
  return names;
}

/** Mixes as the colours they come to (nested mixes would grow with every change that lands mid-fade). */
function resolve(pairs: [string, string][]) {
  if (!pairs.length) return pairs;
  const probe = document.createElement("div");
  probe.style.display = "none";
  for (const [, v] of pairs) {
    const d = document.createElement("i");
    d.style.color = v;
    probe.append(d);
  }
  document.body.append(probe);
  const out = pairs.map(([n], i) => [n, getComputedStyle(probe.children[i]).color] as [string, string]);
  probe.remove();
  return out;
}

/** The wash on <body> and each window's texture, as they are now, over what replaces them, fading out. */
function copyImages() {
  const out: HTMLElement[] = [];
  const wash = document.body.style.getPropertyValue("--st-bg");
  if (wash) {
    const c = document.createElement("div");
    c.className = "fade-was";
    c.style.background = wash;
    document.body.prepend(c);
    out.push(c);
  }
  for (const tex of document.querySelectorAll<HTMLElement>(".app > .st-tex")) {
    if (!tex.style.background || tex.style.opacity === "0") continue;
    const c = tex.cloneNode() as HTMLElement;
    c.className = "fade-was-tex";
    c.style.setProperty("--was", tex.style.opacity || "1");
    c.style.removeProperty("opacity");
    tex.after(c);
    out.push(c);
  }
  for (const c of out) c.animate([{ "--fade-was": 1 }, { "--fade-was": 0 }], { duration: MS, easing: "ease-out", fill: "forwards" });
  return out;
}
