// Theme Studio: a panel beside the workspace where the window's chrome colour is made, live. The lens shows the window
// through a loupe (a fisheye of the chrome's colour, the content outlined) with colour points set on its glass; a scale
// round it sets the intensity; one dial sets the texture (outer ring) and its strength (inner knob).
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { create } from "zustand";
import { ArrowCounterClockwise, CaretDown, CaretLeft, Check, CopySimple, DotsThree, Drop, Globe, Monitor, Moon, PencilSimple, SlidersHorizontal, Sun, Trash, X } from "@phosphor-icons/react";
import { useGlass, useSettings, type Settings } from "../data/settings";
import { useLive } from "../data/live";
import { FAMILIES, resolveTheme } from "../data/themes";
import { DEFAULT_MAT, ground, matOf, MATS, PALETTES, sampler, SWATCHES, TEXTURES, textureSwatch, wash, type Ground, type Look, type Mat } from "../data/look";
import {
  addPoint,
  choose,
  current,
  dirty,
  duplicate,
  lookOf,
  movePoint,
  ownTheme,
  patch,
  patchMat,
  recolor,
  remove,
  removePoint,
  rename,
  reset,
  save,
  stepTexture,
  useStudio,
} from "../data/studio";
import { EnvBadge, ENV_LABEL } from "../ui/Env";
import { Popover } from "../ui/Popover";
import { Switch } from "../ui/Controls";
import { menuKey, openMenu, type MenuItem } from "../ui/ContextMenu";
import "../styles/settings.css";
import "../styles/studio-panel.css";

/* Hooks and helpers ------------------------------------------------------------------------------------------- */
const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const useLook = () => useStudio(current);

/** The theme's ground (light or dark, its chrome, page and ink), read again when the theme or appearance changes. */
function useGround(): Ground {
  const [g, setG] = useState(ground);
  useEffect(() => {
    const o = new MutationObserver(() => setG(ground()));
    o.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-palette"] });
    return () => o.disconnect();
  }, []);
  return g;
}

/** Where the content sits in the window, 0..1, followed as the window, sidebar or workspace change size. */
function useLayout() {
  const read = () => {
    const app = document.querySelector(".app")?.getBoundingClientRect();
    const main = (document.querySelector(".main") ?? document.querySelector(".main-col"))?.getBoundingClientRect();
    if (!app?.width || !main) return { x: 0.23, y: 0.11, h: 0.86 };
    return { x: (main.left - app.left) / app.width, y: (main.top - app.top) / app.height, h: main.height / app.height };
  };
  const [lay, setLay] = useState(read);
  useEffect(() => {
    const ro = new ResizeObserver(() => setLay(read()));
    for (const s of [".app", ".main-col"]) {
      const el = document.querySelector(s);
      if (el) ro.observe(el);
    }
    return () => ro.disconnect();
  }, []);
  return lay;
}

/** Pointer drag with capture, once per frame; `up` gets the last event. */
function drag(e: React.PointerEvent, move: (ev: PointerEvent) => void, up?: () => void) {
  if (e.button !== 0) return;
  e.preventDefault();
  const el = e.currentTarget as HTMLElement;
  const id = e.pointerId;
  el.setPointerCapture(id);
  let frame = 0;
  let last: PointerEvent | null = null;
  const onMove = (ev: PointerEvent) => {
    if (ev.pointerId !== id) return;
    last = ev;
    if (!frame) frame = requestAnimationFrame(() => ((frame = 0), last && move(last)));
  };
  const done = () => {
    cancelAnimationFrame(frame);
    if (last) move(last);
    el.removeEventListener("pointermove", onMove);
    el.removeEventListener("pointerup", done);
    el.removeEventListener("pointercancel", done);
    up?.();
  };
  el.addEventListener("pointermove", onMove);
  el.addEventListener("pointerup", done);
  el.addEventListener("pointercancel", done);
}

/** Turning a dial: the pointer's angle round its centre, in whole steps of `step` degrees; wheel and arrows step too. */
function useRotary(on: (d: number) => void, step: number) {
  const wheel = useRef(0);
  return {
    onPointerDown(e: React.PointerEvent) {
      e.stopPropagation();
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const c = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      let last = Math.atan2(e.clientY - c.y, e.clientX - c.x);
      let acc = 0;
      drag(e, (ev) => {
        const a = Math.atan2(ev.clientY - c.y, ev.clientX - c.x);
        acc += ((((a - last) * 180) / Math.PI + 540) % 360) - 180;
        last = a;
        for (; Math.abs(acc) >= step; acc -= Math.sign(acc) * step) on(Math.sign(acc));
      });
    },
    onWheel(e: React.WheelEvent) {
      wheel.current += e.deltaY + e.deltaX;
      if (Math.abs(wheel.current) > 40) (on(Math.sign(wheel.current)), (wheel.current = 0));
    },
    onKeyDown(e: React.KeyboardEvent) {
      const d = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
      if (!d) return;
      e.preventDefault();
      on(d);
    },
  };
}

/* Lens -------------------------------------------------------------------------------------------------------- */
/* Square ⇄ disc (elliptical grid mapping), in -1..1: the whole window fits the round glass. */
const toDisc = (x: number, y: number) => [x * Math.sqrt(1 - (y * y) / 2), y * Math.sqrt(1 - (x * x) / 2)];
function toSquare(u: number, v: number) {
  const s = Math.SQRT2 * 2;
  const q = (a: number) => Math.sqrt(Math.max(0, a));
  return [clamp(0.5 * q(2 + u * u - v * v + s * u) - 0.5 * q(2 + u * u - v * v - s * u), -1, 1), clamp(0.5 * q(2 - u * u + v * v + s * v) - 0.5 * q(2 - u * u + v * v - s * v), -1, 1)];
}

/** Where each pixel of the N×N glass looks in the window (0..1, x then y), or -1 outside the disc: computed once. */
const N = 96;
let lensMap: Float32Array | null = null;
function lensPixels() {
  if (lensMap) return lensMap;
  lensMap = new Float32Array(N * N * 2).fill(-1);
  for (let j = 0; j < N; j++)
    for (let i = 0; i < N; i++) {
      const u = (i + 0.5) / (N / 2) - 1;
      const v = (j + 0.5) / (N / 2) - 1;
      if (u * u + v * v > 1.02) continue;
      const [x, y] = toSquare(u, v);
      lensMap[(j * N + i) * 2] = (x + 1) / 2;
      lensMap[(j * N + i) * 2 + 1] = (y + 1) / 2;
    }
  return lensMap;
}

/** The fisheye of the chrome's colour, drawn small (it is all soft colour) and scaled up; the content outlined. */
function Glass({ look, g, d }: { look: Look; g: Ground; d: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const R = d / 2;
  const lay = useLayout();
  useEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (!ctx) return;
    const img = ctx.createImageData(N, N);
    const at = sampler(look, g);
    const page = [1, 3, 5].map((i) => parseInt(g.page.slice(i, i + 2), 16));
    const out = [0, 0, 0];
    const map = lensPixels();
    for (let p = 0; p < N * N; p++) {
      const wx = map[p * 2];
      const wy = map[p * 2 + 1];
      if (wx < 0) continue;
      const k = p * 4;
      at(wx, wy, out);
      // The content keeps its own page colour; the lens shows it veiled, so where colour lands reads at a glance.
      const m = wx > lay.x && wy > lay.y && wy < lay.y + lay.h ? 0.42 : 0;
      for (let c = 0; c < 3; c++) img.data[k + c] = out[c] + (page[c] - out[c]) * m;
      img.data[k + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }, [look, g, lay]);
  const outline = useMemo(() => {
    const pts: string[] = [];
    const push = (x: number, y: number) => {
      const [u, v] = toDisc(x * 2 - 1, y * 2 - 1);
      pts.push(`${((u + 1) * R).toFixed(1)},${((v + 1) * R).toFixed(1)}`);
    };
    const { x, y, h } = lay;
    for (let t = 0; t <= 1.001; t += 0.05) push(x, y + h * t);
    for (let t = 0; t <= 1.001; t += 0.05) push(x + (1 - x) * t, y + h);
    for (let t = 0; t <= 1.001; t += 0.05) push(1, y + h - h * t);
    for (let t = 0; t <= 1.001; t += 0.05) push(1 - (1 - x) * t, y);
    return pts.join(" ");
  }, [lay, R]);
  return (
    <>
      <canvas ref={ref} width={N} height={N} className="lz-glass" />
      <svg className="lz-outline" viewBox={`0 0 ${d} ${d}`} aria-hidden="true">
        <polygon points={outline} />
      </svg>
    </>
  );
}

/** A point's colour beside the panel: swatches, then any colour (field, hue, hex). */
function ColorPicker({ id, at, onClose }: { id: string; at: DOMRect; onClose: () => void }) {
  const p = useLook()?.points.find((x) => x.id === id);
  const [hsv, setHsv] = useState(() => hexToHsv(p?.c ?? "#8a2a3b"));
  const [text, setText] = useState(p?.c ?? "");
  if (!p) return null;
  const pick = (c: string, keep?: { h: number; s: number; v: number }) => {
    setHsv(keep ?? hexToHsv(c));
    setText(c);
    movePoint(id, { c });
  };
  const area = (e: React.PointerEvent, f: (r: DOMRect, ev: { clientX: number; clientY: number }) => { h: number; s: number; v: number }) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const at = (ev: { clientX: number; clientY: number }) => {
      const n = f(r, ev);
      pick(hsvToHex(n.h, n.s, n.v), n);
    };
    at(e);
    drag(e, at);
  };
  return (
    <Popover at={at} onClose={onClose} width={236} className="lz-cp">
      <div className="lz-cp-sw">
        {SWATCHES.map((c) => (
          <button key={c} className={`lz-chip${c === p.c ? " on" : ""}`} style={{ "--c": c } as CSSProperties} aria-label={c} onClick={() => pick(c)} />
        ))}
      </div>
      <div className="lz-cp-field" style={{ "--h": hsv.h } as CSSProperties} onPointerDown={(e) => area(e, (r, ev) => ({ h: hsv.h, s: clamp((ev.clientX - r.left) / r.width), v: clamp(1 - (ev.clientY - r.top) / r.height) }))}>
        <i className="lz-cp-knob" style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, background: p.c }} />
      </div>
      <div className="lz-cp-hue" onPointerDown={(e) => area(e, (r, ev) => ({ ...hsv, h: clamp((ev.clientX - r.left) / r.width) * 359.9 }))}>
        <i className="lz-cp-knob" style={{ left: `${(hsv.h / 360) * 100}%`, background: `hsl(${hsv.h} 100% 50%)` }} />
      </div>
      <div className="lz-cp-foot">
        <i style={{ background: p.c }} />
        <label className="field">
          <input
            className="mono"
            value={text}
            aria-label="Hex colour"
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            autoComplete="off"
            onChange={(e) => {
              setText(e.target.value);
              const v = e.target.value.trim().replace(/^#?/, "#").toLowerCase();
              if (/^#[0-9a-f]{6}$/.test(v)) (setHsv(hexToHsv(v)), movePoint(id, { c: v }));
            }}
          />
        </label>
        <button className="btn icon" aria-label="Remove colour" data-tip="Remove colour" onClick={() => (removePoint(id), onClose())}>
          <Trash size={13} />
        </button>
      </div>
    </Popover>
  );
}
function hsvToHex(h: number, s: number, v: number) {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${f(5)}${f(3)}${f(1)}`;
}
function hexToHsv(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  const h = d === 0 ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s: max ? d / max : 0, v: max };
}

/**
 * Points on the glass, where they land in the window. Press to select, drag to move (off the lens and let go to
 * remove), click to recolour, scroll to widen its reach, double-click the glass to add one. Keys: arrows move it (⇧
 * further), [ ] its reach, Delete removes it, Enter its colour.
 */
function Points({ look, panel, d }: { look: Look; panel: React.RefObject<HTMLElement | null>; d: number }) {
  const R = d / 2;
  const sel = useStudio((s) => s.sel);
  const box = useRef<HTMLDivElement>(null);
  const [picker, setPicker] = useState<{ id: string; at: DOMRect } | null>(null);
  const [held, setHeld] = useState<string | null>(null);
  const [leaving, setLeaving] = useState<string | null>(null);
  const toNorm = (cx: number, cy: number) => {
    const r = box.current!.getBoundingClientRect();
    const u = (cx - r.left) / R - 1;
    const v = (cy - r.top) / R - 1;
    const d = Math.hypot(u, v);
    const [x, y] = toSquare(d > 1 ? u / d : u, d > 1 ? v / d : v);
    return { x: (x + 1) / 2, y: (y + 1) / 2, out: d > 1.3 };
  };
  // The picker opens beside the panel, level with the point, so the lens stays in view; a panel with no room on its
  // left (along the bottom of the window) has it beside the point instead.
  const open = (id: string, el: HTMLElement) => {
    const p = el.getBoundingClientRect();
    const side = panel.current!.getBoundingClientRect();
    const x = side.left >= 260 ? side.left - 248 : p.right + 20;
    setPicker({ id, at: new DOMRect(x, Math.max(48, p.top - 110), 236, 0) });
  };
  const down = (e: React.PointerEvent, id: string) => {
    e.stopPropagation();
    useStudio.setState({ sel: id });
    const el = e.currentTarget as HTMLElement;
    const start = { x: e.clientX, y: e.clientY };
    let moved = false;
    let out = false;
    setHeld(id);
    drag(
      e,
      (ev) => {
        if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 3) return;
        moved = true;
        const n = toNorm(ev.clientX, ev.clientY);
        out = n.out;
        setLeaving(out ? id : null);
        movePoint(id, { x: clamp(n.x), y: clamp(n.y) });
      },
      () => {
        setHeld(null);
        setLeaving(null);
        if (out) removePoint(id);
        else if (!moved) open(id, el);
      },
    );
  };
  const keys = (e: React.KeyboardEvent, id: string) => {
    const p = current()?.points.find((x) => x.id === id);
    if (!p) return;
    const step = e.shiftKey ? 0.05 : 0.01;
    const k = e.key;
    if (k === "ArrowLeft") movePoint(id, { x: clamp(p.x - step) });
    else if (k === "ArrowRight") movePoint(id, { x: clamp(p.x + step) });
    else if (k === "ArrowUp") movePoint(id, { y: clamp(p.y - step) });
    else if (k === "ArrowDown") movePoint(id, { y: clamp(p.y + step) });
    else if (k === "[" || k === "]") movePoint(id, { s: clamp(p.s + (k === "]" ? 0.05 : -0.05), 0.2, 1) });
    else if (k === "Delete" || k === "Backspace") removePoint(id);
    else if (k === "Enter" || k === " ") open(id, e.currentTarget as HTMLElement);
    else return;
    e.preventDefault();
  };
  return (
    <div
      ref={box}
      className="lz-pts"
      onDoubleClick={(e) => {
        const n = toNorm(e.clientX, e.clientY);
        if (!n.out) addPoint(clamp(n.x), clamp(n.y));
      }}
    >
      {look.points.map((pt) => {
        const [u, v] = toDisc(pt.x * 2 - 1, pt.y * 2 - 1);
        return (
          <button
            key={pt.id}
            className={`lz-pt${sel === pt.id ? " sel" : ""}${held === pt.id ? " held" : ""}${leaving === pt.id ? " leaving" : ""}`}
            style={{ left: (u + 1) * R, top: (v + 1) * R, "--c": pt.c, "--s": pt.s } as CSSProperties}
            onPointerDown={(e) => down(e, pt.id)}
            onWheel={(e) => movePoint(pt.id, { s: clamp(pt.s - e.deltaY / 600, 0.2, 1) })}
            onKeyDown={(e) => keys(e, pt.id)}
            aria-label={`Colour ${pt.c}`}
            data-tip="Drag to move · click to recolour · scroll to spread · drag off the lens to remove"
          >
            <i />
          </button>
        );
      })}
      {picker && <ColorPicker key={picker.id} id={picker.id} at={picker.at} onClose={() => setPicker(null)} />}
    </div>
  );
}

/** Intensity, as a scale round the top of the lens: from a whisper of colour (left) to vivid (right). */
function Intensity({ value, d }: { value: number; d: number }) {
  const R = d / 2;
  const a0 = -125;
  const a1 = 125;
  const r = R + 20;
  const box = (r + 14) * 2;
  const c = box / 2;
  const pos = (t: number, rr = r) => {
    const a = ((a0 + (a1 - a0) * t - 90) * Math.PI) / 180;
    return [c + rr * Math.cos(a), c + rr * Math.sin(a)];
  };
  const arc = (t: number) => {
    const [x0, y0] = pos(0);
    const [x1, y1] = pos(t);
    return `M${x0} ${y0} A${r} ${r} 0 ${(a1 - a0) * t > 180 ? 1 : 0} 1 ${x1} ${y1}`;
  };
  const set = (ev: { clientX: number; clientY: number }, svg: Element) => {
    const b = svg.getBoundingClientRect();
    const a = (Math.atan2(ev.clientY - (b.top + c), ev.clientX - (b.left + c)) * 180) / Math.PI + 90;
    const deg = a > 180 ? a - 360 : a;
    // Below the lens, the nearer end.
    const t = Math.abs(deg) > a1 ? (deg < 0 ? 0 : 1) : (deg - a0) / (a1 - a0);
    patch({ intensity: clamp(t) });
  };
  const [xv, yv] = pos(value);
  const [lx, ly] = pos(0, r + 1);
  const [hx, hy] = pos(1, r + 1);
  return (
    <svg
      className="lz-arc"
      width={box}
      height={box}
      viewBox={`0 0 ${box} ${box}`}
      role="slider"
      tabIndex={0}
      aria-label="Intensity"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value * 100)}
      onKeyDown={(e) => {
        const d = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
        if (!d) return;
        e.preventDefault();
        patch({ intensity: clamp(value + d * (e.shiftKey ? 0.1 : 0.02)) });
      }}
    >
      <path className="lz-arc-hit" d={arc(1)} onPointerDown={(e) => (set(e, e.currentTarget.ownerSVGElement!), drag(e, (ev) => set(ev, (e.target as SVGElement).ownerSVGElement!)))} onWheel={(e) => patch({ intensity: clamp(value - e.deltaY / 700) })} />
      <path className="lz-arc-track" d={arc(1)} />
      <path className="lz-arc-fill" d={arc(Math.max(0.001, value))} />
      {Array.from({ length: 11 }, (_, k) => {
        const [x1, y1] = pos(k / 10, r - 5);
        const [x2, y2] = pos(k / 10, r - (k % 5 ? 8 : 11));
        return <line key={k} className="lz-arc-tick" x1={x1} y1={y1} x2={x2} y2={y2} />;
      })}
      <circle className="lz-arc-pip" cx={xv} cy={yv} r={6} />
      <text x={lx - 4} y={ly + 16} textAnchor="middle">
        whisper
      </text>
      <text x={hx + 4} y={hy + 16} textAnchor="middle">
        vivid
      </text>
    </svg>
  );
}

/** Texture and its strength on one dial: the outer ring turns through the textures, the inner knob sets how visible. */
function TextureDial({ look, g, size }: { look: Look; g: Ground; size: number }) {
  const jewel = Math.round(size * 0.155);
  const i = TEXTURES.findIndex((t) => t.id === look.texture);
  const step = 360 / TEXTURES.length;
  // The ring turns the short way to the texture on, wherever it was set from.
  const [turn, setTurn] = useState(-i * step);
  useEffect(() => setTurn((t) => -i * step + Math.round((t + i * step) / 360) * 360), [i, step]);
  const ring = useRotary((d) => stepTexture(-d), step * 0.8);
  const knob = useRotary((d) => patch({ strength: clamp((current()?.strength ?? 0) + d * 0.04) }), 9);
  return (
    <div className="lz-dial" style={{ "--dial": `${size}px`, "--jewel": `${jewel}px` } as CSSProperties}>
      <div className="lz-ring" tabIndex={0} role="slider" aria-label="Texture" aria-valuetext={TEXTURES[i].name} {...ring}>
        <div className="lz-ring-in" style={{ transform: `rotate(${turn}deg)` }}>
          {TEXTURES.map((t, k) => (
            <i key={t.id} className={k === i ? "on" : ""} style={{ transform: `rotate(${k * step}deg) translateY(${-(size - jewel) / 2}px)`, background: textureSwatch(t.id, g.mode) }} />
          ))}
        </div>
      </div>
      <div
        className="lz-knob"
        tabIndex={0}
        role="slider"
        aria-label="Texture strength"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(look.strength * 100)}
        style={{ "--k": look.strength } as CSSProperties}
        {...knob}
        onWheel={(e) => (e.stopPropagation(), patch({ strength: clamp(look.strength - e.deltaY / 700) }))}
      >
        <i style={{ transform: `rotate(${-135 + look.strength * 270}deg)` }} />
      </div>
      <div className="lz-dial-txt">
        <b>{TEXTURES[i].name}</b>
        <span className="mono">{look.texture === "clear" ? "—" : `${Math.round(look.strength * 100)}%`}</span>
      </div>
    </div>
  );
}

/* Themes, scope, appearance ----------------------------------------------------------------------------------- */
/** A look's wash for a chip, kept until the look or the theme underneath changes (chips re-render on every edit). */
const previews = new WeakMap<Look, { g: Ground; css: string }>();
function preview(look: Look | null, g: Ground) {
  if (!look) return undefined;
  const hit = previews.get(look);
  if (hit?.g === g) return hit.css;
  const css = wash(look, g, false);
  previews.set(look, { g, css });
  return css;
}

/** The theme whose name is being typed (from the title, a swatch's menu or the actions menu). */
const useNaming = create<{ id: string | null }>(() => ({ id: null }));

/** A theme's actions: on the ••• button beside its name, and a right-click (or the Menu key) on its swatch. */
function themeMenu(id: string): MenuItem[] {
  const s = useStudio.getState();
  const t = s.themes.find((x) => x.id === id);
  if (!t) return [];
  const focus = () => void (useStudio.getState().editing !== id && choose(id));
  return [
    { label: "Rename", icon: <PencilSimple size={14} />, disabled: t.preset, action: () => (focus(), useNaming.setState({ id })) },
    { label: "Duplicate", icon: <CopySimple size={14} />, action: () => (focus(), duplicate()) },
    { label: t.preset ? "Restore as shipped" : "Revert to saved", icon: <ArrowCounterClockwise size={14} />, disabled: !s.drafts[id], action: () => (focus(), reset()) },
    "-",
    { label: "Delete", icon: <Trash size={14} />, disabled: t.preset, action: () => remove(id) },
  ];
}

/** The colour's name, large (or, with none, the theme's); double-click (or Rename) to type a new one. Unsaved edits
 *  show beside it. */
function Title() {
  const t = useStudio((s) => s.themes.find((x) => x.id === s.editing));
  const base = useSettings((s) => {
    const f = FAMILIES.find((x) => x.id === s.theme)!;
    const v = f.variants.find((x) => x.id === s.themeVariant);
    return v ? `${f.name} ${v.name}` : f.name;
  });
  const edited = useStudio(dirty);
  const naming = useNaming((n) => n.id);
  const done = () => useNaming.setState({ id: null });
  if (t && naming === t.id)
    return (
      <input
        className="lz-name editing"
        autoFocus
        defaultValue={t.name}
        aria-label="Theme name"
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        autoComplete="off"
        onFocus={(e) => e.currentTarget.select()}
        onBlur={(e) => (rename(t.id, e.target.value), done())}
        onKeyDown={(e) => (e.key === "Enter" ? e.currentTarget.blur() : e.key === "Escape" && (e.preventDefault(), e.stopPropagation(), done()))}
      />
    );
  return (
    <h2 className="lz-name" onDoubleClick={() => t && !t.preset && useNaming.setState({ id: t.id })} data-tip={t && !t.preset ? "Double-click to rename" : undefined}>
      <span>{t?.name ?? base}</span>
      {edited && <em className="lz-edited">Edited</em>}
    </h2>
  );
}

/** Where the theme shows: every connection, or only the one in front (which then keeps it whatever the others show). */
function Scope() {
  const conn = useStudio((s) => s.conn);
  const own = useStudio((s) => s.conn in s.perConn);
  const c = useLive((s) => s.configs.find((x) => x.id === conn));
  if (!c)
    return (
      <span className="lz-scope">
        <Globe size={12} />
        All connections
      </span>
    );
  const mark = (on: boolean) => (on ? <Check size={14} weight="bold" /> : <span className="ctx-ico" />);
  const open = (at: Element) =>
    openMenu(at, [
      { heading: "Show this theme on" },
      { label: "All connections", icon: mark(!own), action: () => ownTheme(false) },
      { label: `${c.name} only`, hint: c.environment ? ENV_LABEL[c.environment] : undefined, icon: mark(own), action: () => ownTheme(true) },
    ]);
  return (
    <button className="lz-scope" aria-haspopup="menu" onClick={(e) => open(e.currentTarget)} onKeyDown={(e) => menuKey(e, open)}>
      {own ? (
        <>
          <span className="lz-scope-name">{c.name}</span>
          <EnvBadge env={c.environment} short />
          only
        </>
      ) : (
        <>
          <Globe size={12} />
          All connections
        </>
      )}
      <CaretDown size={9} weight="bold" />
    </button>
  );
}

/** A theme as a small window in its own colour and texture, its name under it. */
function Swatch({ id, name, look, g, on, edited }: { id: string; name: string; look: Look | null; g: Ground; on: boolean; edited: boolean }) {
  const menu = (at: Element | { clientX: number; clientY: number }) => openMenu(at, themeMenu(id));
  return (
    <button
      role="radio"
      aria-checked={on}
      className={`lz-theme${on ? " on" : ""}`}
      onClick={() => choose(id)}
      onContextMenu={id ? (e) => (e.preventDefault(), menu(e)) : undefined}
      onKeyDown={id ? (e) => menuKey(e, menu) : undefined}
    >
      <span className="lz-win" style={look ? { backgroundImage: preview(look, g) } : undefined}>
        {look && look.texture !== "clear" && <i className="lz-win-tex" style={{ background: textureSwatch(look.texture, g.mode), opacity: look.strength * 0.5 }} />}
        <b />
      </span>
      <span className="lz-theme-name">
        <span>{name}</span>
        {edited && <i className="lz-dot" aria-label="Edited" />}
      </span>
    </button>
  );
}
const systemDark = () => matchMedia("(prefers-color-scheme: dark)").matches;
const useWant = () => {
  const appearance = useSettings((s) => s.appearance);
  const [dark, setDark] = useState(systemDark);
  useEffect(() => {
    const m = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setDark(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return appearance === "system" ? (dark ? "dark" : "light") : appearance;
};

/**
 * The theme under everything (Loupe's themes and their light and dark variants, for every connection): a row per theme,
 * drawn in its own colours, and the chosen one's variants under it. Auto follows Light / Dark / Auto below.
 */
function Bases() {
  const { theme, themeVariant, set } = useSettings();
  const want = useWant();
  return (
    <div role="radiogroup" aria-label="Theme" className="lz-themes">
      {FAMILIES.map((f) => {
        const chosen = theme === f.id;
        const r = resolveTheme(f.id, chosen ? themeVariant : "auto", want);
        const both = !!f.auto.light && f.variants.length > 1;
        const auto = chosen && !f.variants.some((x) => x.id === themeVariant);
        return (
          <div key={f.id} className={`lz-base${chosen ? " on" : ""}`}>
            <button role="radio" aria-checked={chosen} className={`lz-theme${chosen ? " on" : ""}`} onClick={() => set({ theme: f.id, themeVariant: chosen ? themeVariant : "auto" })}>
              <span className="lz-win lz-bwin" data-theme={r.mode} data-palette={r.palette ?? undefined}>
                <b />
              </span>
              <span className="lz-theme-name">
                <span>{f.name}</span>
              </span>
            </button>
            {chosen && f.variants.length > 1 && (
              <div className="lz-vars" role="radiogroup" aria-label={`${f.name} variant`}>
                {both && (
                  <button role="radio" aria-checked={auto} className={auto ? "on" : ""} onClick={() => set({ themeVariant: "auto" })} data-tip={`${f.variants.find((x) => x.id === f.auto.light)?.name} in light, ${f.variants.find((x) => x.id === f.auto.dark)?.name} in dark`}>
                    Auto
                  </button>
                )}
                {f.variants.map((x) => (
                  <button key={x.id} role="radio" aria-checked={themeVariant === x.id} className={themeVariant === x.id ? "on" : ""} onClick={() => set({ themeVariant: x.id })}>
                    <i className="lz-vdot" data-theme={x.mode} data-palette={x.id} />
                    {x.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** The theme first, then colour on it: your own looks, then the ones Loupe ships. Original keeps the theme alone. */
function Themes({ g }: { g: Ground }) {
  const s = useStudio();
  const mine = s.themes.filter((t) => !t.preset);
  const item = (t: (typeof s.themes)[number]) => <Swatch key={t.id} id={t.id} name={t.name} look={lookOf(t.id, s)} g={g} on={t.id === s.editing} edited={!!s.drafts[t.id]} />;
  return (
    <>
      <h3 className="lz-group">Theme</h3>
      <Bases />
      <div className="lz-themes" role="radiogroup" aria-label="Colour">
        <h3 className="lz-group">Your colours</h3>
        {mine.length ? mine.map(item) : <p className="lz-none">Edit any colour and save it to keep it here.</p>}
        <h3 className="lz-group">Loupe colours</h3>
        <Swatch id="" name="Original" look={null} g={g} on={!s.editing} edited={false} />
        {s.themes.filter((t) => t.preset).map(item)}
      </div>
    </>
  );
}

/** Equal hard-edged bands, one per colour, as one background (no child boxes for a button to size). */
const bands = (cs: string[]) => `linear-gradient(90deg, ${cs.map((c, i) => `${c} ${(i * 100) / cs.length}% ${((i + 1) * 100) / cs.length}%`).join(", ")})`;

/** One click recolours every point from a palette, in order. */
function Palettes() {
  return (
    <div className="lz-pals" role="group" aria-label="Palettes">
      {PALETTES.map((p) => (
        <button key={p.name} className="lz-pal" data-tip={p.name} aria-label={`${p.name} palette`} onClick={() => recolor(p.colors)} style={{ background: bands(p.colors) }} />
      ))}
    </div>
  );
}

/** Why the window is not on glass though it is asked for. */
const GLASS_NOTE: Partial<Record<string, string>> = {
  vibrancy: "This version of macOS has no Liquid Glass: Loupe uses its translucent sidebar material instead.",
  reduced: "Reduce Transparency or Increase Contrast is on in System Settings › Accessibility › Display, so Loupe stays opaque.",
};

const MODES: [Settings["appearance"], typeof Sun, string][] = [
  ["light", Sun, "Light"],
  ["dark", Moon, "Dark"],
  ["system", Monitor, "Auto"],
];

/** The ground the theme is made on (appearance, Liquid Glass) under the instruments; saving under the themes. */
function Footer() {
  const { appearance, glass, theme, themeVariant, set } = useSettings();
  const glassState = useGlass((s) => s.state);
  const want = useWant();
  const t = useStudio((s) => s.themes.find((x) => x.id === s.editing));
  const edited = useStudio(dirty);
  // A variant of one appearance (Vesper, Mocha) stays that appearance: say so where it is chosen.
  const r = resolveTheme(theme, themeVariant, want);
  const f = FAMILIES.find((x) => x.id === theme)!;
  const fixed = !r.follows && r.palette ? f.variants.find((x) => x.id === r.palette) : null;
  const why = !fixed ? null : f.auto.light ? `${f.name} ${fixed.name} is ${fixed.mode}, so it stays ${fixed.mode}: choose its Auto to follow this` : `${f.name} has no light version, so it stays dark`;
  const tip = (v: Settings["appearance"]) => why ?? (v === "system" ? "Match the system" : undefined);
  return (
    <footer className="lz-foot">
      <div className="lz-ground">
        <div className={`seg lz-modes${fixed ? " fixed" : ""}`} role="radiogroup" aria-label="Appearance">
          {MODES.map(([v, Icon, label]) => (
            <button key={v} role="radio" aria-checked={v === appearance} className={v === appearance ? "on" : ""} data-tip={tip(v)} onClick={() => set({ appearance: v })}>
              <Icon size={14} weight={v === appearance ? "fill" : "regular"} />
              {label}
            </button>
          ))}
        </div>
        <label className="lz-glasst" data-tip={glass ? GLASS_NOTE[glassState] : undefined}>
          Liquid Glass
          <Switch label="Liquid Glass" on={glass} onChange={(v) => set({ glass: v })} />
        </label>
      </div>
      <div className="lz-save">
        {t && edited && (
          <button className="btn" onClick={reset}>
            Revert
          </button>
        )}
        <button className={`btn${edited ? " primary" : ""}`} disabled={!t || !edited} onClick={save}>
          {edited && t?.preset ? "Save as new" : "Save"}
        </button>
      </div>
    </footer>
  );
}

/* Material (Advanced) ----------------------------------------------------------------------------------------- */
const SLIDERS: { k: keyof Mat; name: string; lo: string; hi: string; glass?: boolean }[] = [
  { k: "see", name: "Transparency", lo: "Solid", hi: "Clear" },
  { k: "blur", name: "Blur", lo: "Sharp", hi: "Frosted", glass: true },
  { k: "sat", name: "Saturation", lo: "Muted", hi: "Vivid", glass: true },
  { k: "bright", name: "Brightness", lo: "Dim", hi: "Bright", glass: true },
  { k: "sheen", name: "Sheen", lo: "Matte", hi: "Gloss" },
  { k: "glow", name: "Reflections", lo: "None", hi: "Deep" },
];
const same = (a: Mat, b: Mat) => (Object.keys(a) as (keyof Mat)[]).every((k) => Math.abs(a[k] - b[k]) < 0.005);

/** The window as a material: three treatments to start from, then each property on its own. */
function Material({ look }: { look: Look | null }) {
  const m = look ? matOf(look) : DEFAULT_MAT;
  const glassOn = useGlass((s) => s.state === "glass" || s.state === "vibrancy");
  return (
    <div className={`lz-mat${look ? "" : " idle"}`} inert={!look}>
      <div className="lz-treat" role="radiogroup" aria-label="Treatment">
        {MATS.map((t) => (
          <button key={t.id} role="radio" aria-checked={same(m, t.mat)} className={`lz-tr lz-tr-${t.id}${same(m, t.mat) ? " on" : ""}`} onClick={() => patchMat(t.mat)}>
            <i />
            {t.name}
          </button>
        ))}
      </div>
      <div className="lz-sliders">
        {SLIDERS.map((s) => {
          const off = s.glass && !glassOn;
          return (
            <label key={s.k} className={`lz-sl${off ? " off" : ""}`} data-tip={off ? "With Liquid Glass" : undefined}>
              <span className="lz-sl-name">{s.name}</span>
              <span className="lz-sl-val mono">{Math.round(m[s.k] * 100)}</span>
              <input type="range" min={0} max={100} value={Math.round(m[s.k] * 100)} disabled={off} aria-label={s.name} aria-valuetext={`${Math.round(m[s.k] * 100)}: ${m[s.k] < 0.5 ? s.lo : s.hi}`} style={{ "--v": `${m[s.k] * 100}%` } as CSSProperties} onChange={(e) => patchMat({ [s.k]: Number(e.target.value) / 100 })} />
            </label>
          );
        })}
      </div>
      {!glassOn && <p className="lz-note">Blur, saturation and brightness shape the desktop behind the window: turn on Liquid Glass to use them.</p>}
    </div>
  );
}

const LENS = 300;
const DIAL = 152;

/** The lens gives way in short windows so the instruments always stand above the footer: the rest of the bay is 328px
 *  tall, the footer 60 and the panel's margins 90. */
const lensFit = () => Math.max(180, Math.min(LENS, window.innerHeight - 478));
const onResize = (cb: () => void) => (window.addEventListener("resize", cb), () => window.removeEventListener("resize", cb));

/** With no theme chosen (Original) the instruments stay in place, resting, so nothing moves when one is. */
const IDLE: Look = { points: [], intensity: 0.5, texture: "clear", strength: 0, accent: false };

/** The lens and its intensity scale round it. */
function Lens({ look, g, d, panel }: { look: Look | null; g: Ground; d: number; panel: React.RefObject<HTMLElement | null> }) {
  return (
    <div className={`lz-stage${look ? "" : " off"}`} style={{ "--d": `${d}px`, height: d + 68 } as CSSProperties}>
      <Intensity value={(look ?? IDLE).intensity} d={d} />
      <div className="lz-lens">
        {look ? (
          <>
            <Glass look={look} g={g} d={d} />
            <i className="lz-shine" />
            <Points look={look} panel={panel} d={d} />
          </>
        ) : (
          <span className="lz-off">Choose a colour to start</span>
        )}
      </div>
    </div>
  );
}

/** The panel; the shell mounts it (on demand: lazy.tsx) while the Studio is open, from Settings → Appearance or ⌘P. */
export function Studio() {
  const look = useLook();
  const g = useGround();
  const panel = useRef<HTMLElement>(null);
  const [advanced, setAdvanced] = useState(false);
  const close = () => useStudio.setState({ open: false, sel: null });
  const editing = useStudio((s) => s.editing);
  const d = useSyncExternalStore(onResize, lensFit);
  // While the Studio is out, the texture is a layer of its own, so turning its strength only recomposites it.
  useEffect(() => {
    document.documentElement.classList.add("studio-editing");
    return () => document.documentElement.classList.remove("studio-editing");
  }, []);
  // Escape closes the Studio wherever focus is (WebKit leaves a clicked button unfocused), unless a field or popover
  // inside or outside it takes the key first.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key !== "Escape" || t.closest("input:not([type=range]), textarea, [contenteditable]") || document.querySelector(".pop, .scrim")) return;
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  return (
    <aside ref={panel} className="lz" aria-label="Theme Studio">
      <section className="lz-bay">
        <Lens look={look} g={g} d={d} panel={panel} />
        <div className={`lz-deck${look ? "" : " idle"}`} inert={!look} style={{ "--dial": `${DIAL}px` } as CSSProperties}>
          <TextureDial look={look ?? IDLE} g={g} size={DIAL} />
          <Palettes />
        </div>
      </section>
      <section className="lz-lib">
        <header className="lz-head">
          <div className="lz-id">
            <Title />
            <Scope />
          </div>
          <div className="lz-actions">
      <button className={`btn icon lz-accent${look?.accent ? " on" : ""}`} disabled={!look} aria-pressed={!!look?.accent} onClick={() => look && patch({ accent: !look.accent })} data-tip={look?.accent ? "Accent from the canvas: on" : "Accent from the canvas: off"} aria-label="Accent from the canvas">
        <Drop size={15} weight={look?.accent ? "fill" : "regular"} />
      </button>
      <button className="btn icon" disabled={!editing} aria-label="Theme actions" aria-haspopup="menu" data-tip="Rename, duplicate, delete…" onClick={(e) => openMenu(e.currentTarget, themeMenu(editing))}>
        <DotsThree size={16} weight="bold" />
      </button>
      <button className="btn icon" onClick={close} aria-label="Close Theme Studio" data-tip="Close  esc">
        <X size={14} />
      </button>
          </div>
        </header>
        <button className={`lz-adv${advanced ? " on" : ""}`} aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
          {advanced ? <CaretLeft size={12} weight="bold" /> : <SlidersHorizontal size={14} />}
          <span>{advanced ? "Themes" : "Advanced"}</span>
          {!advanced && <em>Material, transparency, sheen</em>}
        </button>
        <div className="lz-scroll" key={advanced ? "material" : "themes"}>
          {advanced ? <Material look={look} /> : <Themes g={g} />}
        </div>
      </section>
      <Footer />
    </aside>
  );
}
