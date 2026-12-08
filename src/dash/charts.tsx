// How dashboard results look. Charts are ECharts (canvas: thousands of points stay smooth) dressed entirely in the
// app's own tokens, read from the stylesheet at draw time, so every theme gets its own ink, lines and series colours
// with nothing hard-coded. Numbers in tooltips, KPIs and tables are the database's exact text; only geometry uses doubles.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import * as echarts from "echarts/core";
import { BarChart, BoxplotChart, FunnelChart, GaugeChart, HeatmapChart, LineChart, PieChart, ScatterChart, TreemapChart } from "echarts/charts";
import { AxisPointerComponent, CalendarComponent, GraphicComponent, GridComponent, LegendComponent, TooltipComponent, VisualMapComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { DashResult } from "../data/api";
import { Null } from "../ui/Value";
import { approx, axisNum, axisTime, dec, decAdd, fmtNum, fmtTime, utcLabels, type NumOpts } from "./format";
import { aggWord, type Widget } from "./model";
import { bins, boxes, cells, days, kpiChange, roleIn, shape, tiles, type Bins, type Boxes, type Days, type Point, type Shaped, type Tiles } from "./shape";

echarts.use([LineChart, BarChart, PieChart, ScatterChart, HeatmapChart, BoxplotChart, FunnelChart, GaugeChart, TreemapChart, GridComponent, TooltipComponent, LegendComponent, VisualMapComponent, AxisPointerComponent, CalendarComponent, GraphicComponent, CanvasRenderer]);

/* Theme ----------------------------------------------------------------------------------------------------------- */

export interface Ink {
  fg: string;
  fg2: string;
  fg3: string;
  fg4: string;
  line: string;
  line2: string;
  bg: string;
  bg1: string;
  bg2: string;
  accent: string;
  good: string;
  bad: string;
  series: string[];
  sans: string;
  mono: string;
}

/** A computed colour as rgb()/rgba(): WebKit gives color-mix() results as color(srgb …), which ECharts cannot read. */
function rgbText(c: string) {
  const m = /^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.e-]+))?\)$/.exec(c);
  if (!m) return c;
  const [r, g, b] = [m[1], m[2], m[3]].map((x) => Math.round(Number(x) * 255));
  return m[4] === undefined ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${Number(m[4])})`;
}

/** [r, g, b, a] of an rgb()/rgba() text. */
const rgba = (c: string) => {
  const v = /rgba?\(([^)]+)\)/.exec(c)?.[1].split(/[\s,/]+/).map(Number) ?? [0, 0, 0, 0];
  return [v[0], v[1], v[2], v[3] ?? 1];
};

/** `top` laid over the solid `base`. */
function over(top: string, base: string) {
  const [r, g, b, a] = rgba(top);
  const [R, G, B] = rgba(base);
  return `rgb(${[r * a + R * (1 - a), g * a + G * (1 - a), b * a + B * (1 - a)].map(Math.round).join(", ")})`;
}

/** The solid colour behind `el`: its own and its ancestors' backgrounds laid over each other. */
function behind(el: Element) {
  const layers: string[] = [];
  for (let e: Element | null = el; e; e = e.parentElement) {
    const c = rgbText(getComputedStyle(e).backgroundColor);
    if (rgba(c)[3] > 0) layers.push(c);
    if (rgba(c)[3] >= 1) break;
  }
  return layers.reduceRight((base, top) => over(top, base), "rgb(0, 0, 0)");
}

function readInk(el: Element): Ink {
  const s = getComputedStyle(el);
  const v = (n: string) => s.getPropertyValue(n).trim();
  // Colours through a probe, so mixes arrive as plain rgb().
  const probe = document.createElement("i");
  el.append(probe);
  const c = (n: string) => {
    probe.style.color = `var(${n})`;
    return rgbText(getComputedStyle(probe).color);
  };
  // Under Liquid Glass the surfaces are translucent layers over the solid content: the chart's background is what is
  // actually painted behind it, and its two lighter steps are the theme's fills laid over that.
  const glass = document.documentElement.hasAttribute("data-glass");
  const bg = glass ? behind(el) : c("--bg");
  // The accent leads; the categorical hues follow in an order that keeps neighbours apart (teal, ochre, green, slate…).
  const ink = {
    fg: c("--fg"),
    fg2: c("--fg-2"),
    fg3: c("--fg-3"),
    fg4: c("--fg-4"),
    line: c("--line"),
    line2: c("--line-2"),
    bg,
    bg1: glass ? over(c("--bg-1"), bg) : c("--bg-1"),
    bg2: glass ? over(c("--bg-2"), bg) : c("--bg-2"),
    accent: c("--accent"),
    good: c("--good"),
    bad: c("--bad"),
    series: [c("--accent"), c("--cat-4"), c("--cat-3"), c("--cat-2"), c("--cat-5"), c("--cat-6"), c("--cat-1")],
    sans: v("--sans"),
    mono: v("--mono"),
  };
  probe.remove();
  return ink;
}

/** Changes whenever the theme or appearance does (data-theme / data-palette on <html>), so charts redraw in the new ink. */
export function useThemeKey() {
  const [key, setKey] = useState(() => themeKey());
  useEffect(() => {
    const o = new MutationObserver(() => setKey(themeKey()));
    o.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-palette"] });
    return () => o.disconnect();
  }, []);
  return key;
}
const themeKey = () => `${document.documentElement.dataset.theme ?? ""}|${document.documentElement.dataset.palette ?? ""}`;

/* Type scale ------------------------------------------------------------------------------------------------------- */

// One scale for every chart: axis numbers in mono, labels and legends in sans, a step above the old 10.5/11.
const T = { axis: 11, label: 11.5, legend: 12, center: 18 };

/* Tooltip -------------------------------------------------------------------------------------------------------- */

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function tipRows(title: string, rows: { color: string; name: string; value: string }[], foot?: string) {
  return `<div class="dt-h">${esc(title)}</div>${rows
    .map((r) => `<div class="dt-r"><i style="background:${r.color}"></i><span class="dt-n">${esc(r.name)}</span><span class="dt-v">${esc(r.value)}</span></div>`)
    .join("")}${foot ? `<div class="dt-f">${esc(foot)}</div>` : ""}`;
}

/* Options ---------------------------------------------------------------------------------------------------------- */

const numOpts = (w: Widget): NumOpts => ({ format: w.numFormat, decimals: w.decimals, currency: w.currency });
/** A computed double (a quartile, a bin edge) as text: twelve significant digits at most, marked as computed. */
const approxText = (w: Widget, n: number) => fmtNum(String(+n.toPrecision(12)), numOpts(w));

function base(ink: Ink) {
  return {
    animationDuration: 280,
    animationDurationUpdate: 180,
    animationEasing: "cubicOut" as const,
    textStyle: { fontFamily: ink.sans, color: ink.fg3, fontSize: T.label },
    tooltip: {
      confine: true,
      appendTo: () => document.body,
      className: "dh-tip",
      borderWidth: 0,
      padding: 0,
      backgroundColor: "transparent",
      extraCssText: "box-shadow:none;",
      transitionDuration: 0.12,
    },
  };
}

function axisStyle(ink: Ink) {
  return {
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: ink.fg3, fontFamily: ink.mono, fontSize: T.axis, hideOverlap: true, margin: 10 },
    splitLine: { show: false },
  };
}

function valueAxis(ink: Ink, w: Widget, opts: NumOpts = numOpts(w)) {
  const a = axisStyle(ink);
  return {
    type: "value",
    ...a,
    splitNumber: 4,
    axisLabel: { ...a.axisLabel, formatter: (n: number) => axisNum(n, opts) },
    splitLine: { show: true, lineStyle: { color: ink.line, width: 1 } },
  };
}

const catLabel = (ink: Ink, width: number) => ({ ...axisStyle(ink).axisLabel, fontFamily: ink.sans, fontSize: T.label, color: ink.fg3, width, overflow: "truncate" });

function grid(legend: boolean, horizontal = false, right = horizontal ? 18 : 12) {
  return { left: 4, right, top: legend ? 36 : 12, bottom: 4, outerBoundsMode: "same", outerBoundsContain: "axisLabel" };
}

function legendOpt(ink: Ink, on: boolean) {
  return on ? { show: true, type: "scroll", top: 2, left: 2, icon: "roundRect", itemWidth: 12, itemHeight: 4, itemGap: 16, textStyle: { color: ink.fg2, fontSize: T.legend, fontFamily: ink.sans }, inactiveColor: ink.fg4, pageTextStyle: { color: ink.fg3 }, pageIconColor: ink.fg3, pageIconInactiveColor: ink.fg4 } : { show: false };
}

/** The exact value a point stands for, formatted; "≈" marks a value only known approximately (an average). */
const pointText = (w: Widget, p: { n: number | null; exact: string | null } | undefined) => (!p || p.n == null ? "—" : p.exact != null ? fmtNum(p.exact, numOpts(w)) : `≈ ${fmtNum(String(p.n), numOpts(w))}`);

function xText(w: Widget, s: Shaped, i: number) {
  const raw = s.rawX[i];
  if (s.axis === "time") return fmtTime(raw, w.dateFormat === "auto" ? "datetime" : w.dateFormat);
  if (raw != null && typeof raw === "string" && s.axis === "category" && /^\d{4}-\d{2}-\d{2}/.test(raw)) return fmtTime(raw, w.dateFormat);
  return raw == null ? "NULL" : String(raw);
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** One even tick step for a time span: ECharts otherwise mixes month-start ticks with its own, unevenly spaced. */
const STEPS = [60_000, 5 * 60_000, 15 * 60_000, HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY, 91 * DAY, 365 * DAY];
const timeStep = (span: number, ticks: number) => STEPS.find((s) => span / s <= ticks) ?? STEPS[STEPS.length - 1];

/** The x axis of a time series. Up to a month per tick it is a plain number axis with ticks every `step` from a
 *  midnight (local, or UTC when the labels are UTC), so the spacing is even; beyond that ECharts' calendar ticks
 *  (months, years) are even already. */
function timeAxis(ink: Ink, first: number, span: number, utc: boolean) {
  const a = axisStyle(ink);
  const label = { ...a.axisLabel, formatter: (ms: number) => axisTime(ms, utc, span) };
  const step = timeStep(span, 6);
  if (!span || step >= 30 * DAY) return { type: "time", ...a, axisLabel: label, splitNumber: 5 };
  const d = new Date(first);
  const midnight = utc ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) : new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const min = step >= DAY ? midnight : midnight + Math.floor((first - midnight) / step) * step;
  return { type: "value", ...a, axisLabel: label, min, max: "dataMax", interval: step, scale: true };
}

const pointer = (ink: Ink, kind: "line" | "shadow") => (kind === "shadow" ? { type: "shadow", shadowStyle: { color: ink.line } } : { type: "line", lineStyle: { color: ink.fg4, width: 1, type: [3, 3] }, label: { show: false } });

function cartesian(ink: Ink, w: Widget, s: Shaped): echarts.EChartsCoreOption {
  const many = s.series.length > 1;
  const legend = w.legend && many;
  const pts = s.xs.length;
  const dense = pts > 400;
  const horiz = w.viz === "bar" && w.horizontal;
  const span = s.axis === "time" && pts > 1 ? (s.xs[pts - 1] as number) - (s.xs[0] as number) : 0;
  const utc = utcLabels(s.zoned);
  const xAxis =
    s.axis === "time"
      ? timeAxis(ink, s.xs[0] as number, span, utc)
      : s.axis === "value"
        ? { ...valueAxis(ink, w), splitLine: { show: false }, scale: true }
        : { type: "category", ...axisStyle(ink), data: s.xs.map((_, i) => xText(w, s, i)), axisLabel: { ...catLabel(ink, horiz ? 140 : 110), interval: horiz ? 0 : "auto" } };
  const color = (i: number) => ink.series[i % ink.series.length];
  const lines = new Set(w.viz === "combo" ? w.y2 : []);
  const dual = w.viz === "combo" && w.dualAxis && lines.size > 0;
  const series = s.series.map((ser, i) => {
    // On a time axis each point carries its slot (k), so a series split by a column skips the times it has no row
    // for — its line joins its own points — while a NULL it does have stays a gap.
    const data = s.axis === "category" ? ser.points.map((p) => p.n) : ser.points.flatMap((p, k) => (p.rows > 0 || !w.group || w.stacked ? [[s.xs[k], p.n, k]] : []));
    const c = color(i);
    const bar = w.viz === "bar" || (w.viz === "combo" && !lines.has(ser.name));
    if (bar)
      return {
        type: "bar",
        name: ser.name,
        data,
        stack: w.stacked ? "s" : undefined,
        barMaxWidth: 32,
        barCategoryGap: many && !w.stacked ? "28%" : "36%",
        itemStyle: { color: c, borderRadius: w.stacked ? 0 : horiz ? [0, 2, 2, 0] : [2, 2, 0, 0] },
        emphasis: { focus: "none", itemStyle: { color: c } },
        large: pts > 1500,
      };
    if (w.viz === "scatter") return { type: "scatter", name: ser.name, data, symbolSize: pts > 2000 ? 3 : pts > 300 ? 5 : 7, itemStyle: { color: c, opacity: pts > 300 ? 0.55 : 0.8 }, large: pts > 2000, emphasis: { scale: 1.6 } };
    return {
      type: "line",
      name: ser.name,
      data,
      yAxisIndex: dual && lines.has(ser.name) ? 1 : 0,
      stack: w.viz === "area" && w.stacked ? "s" : undefined,
      step: (w.viz === "line" || w.viz === "area") && w.step ? "end" : false,
      showSymbol: pts <= 40,
      symbol: "circle",
      symbolSize: 5,
      // NULLs and missing points stay gaps: a line never invents values between them.
      connectNulls: false,
      sampling: pts > 2000 ? "lttb" : undefined,
      lineStyle: { width: dense ? 1.25 : 2, color: c },
      itemStyle: { color: c, borderColor: ink.bg, borderWidth: 1.5 },
      areaStyle: w.viz === "area" ? { color: c, opacity: w.stacked ? 0.55 : 0.14 } : undefined,
      emphasis: { focus: many ? "series" : "none", lineStyle: { width: dense ? 1.5 : 2.25 } },
      blur: { lineStyle: { opacity: 0.25 }, areaStyle: { opacity: 0.05 } },
      z: 3,
    };
  });
  const tooltip = {
    ...base(ink).tooltip,
    trigger: w.viz === "scatter" ? "item" : "axis",
    axisPointer: w.viz === "scatter" ? undefined : pointer(ink, w.viz === "bar" || w.viz === "combo" ? "shadow" : "line"),
    formatter: (ps: unknown) => {
      const list = (Array.isArray(ps) ? ps : [ps]) as { seriesIndex: number; dataIndex: number; color: string; value: unknown }[];
      const slot = (p: { dataIndex: number; value: unknown }) => (Array.isArray(p.value) && p.value.length > 2 ? (p.value[2] as number) : p.dataIndex);
      if (!list.length) return "";
      if (w.viz === "scatter") {
        const p = list[0];
        const ser = s.series[p.seriesIndex];
        return tipRows(ser.name, [
          { color: p.color, name: w.x ?? "x", value: fmtNum(s.rawX[p.dataIndex], numOpts(w)) },
          { color: "transparent", name: w.y[0] ?? "y", value: pointText(w, ser.points[p.dataIndex]) },
        ]);
      }
      const i = slot(list[0]);
      const rows = list.map((p) => ({ color: p.color, name: s.series[p.seriesIndex].name, value: pointText(w, s.series[p.seriesIndex].points[slot(p)]) }));
      const combined = list.reduce((n, p) => Math.max(n, s.series[p.seriesIndex].points[slot(p)]?.rows ?? 0), 0);
      return tipRows(xText(w, s, i), rows, combined > 1 && w.agg !== "first" ? `${combined} rows combined (${aggWord(w.agg)})` : undefined);
    },
  };
  const y = valueAxis(ink, w);
  const yAxis = dual ? [y, { ...y, splitLine: { show: false } }] : y;
  return {
    ...base(ink),
    color: ink.series,
    grid: grid(legend, horiz),
    legend: legendOpt(ink, legend),
    tooltip,
    xAxis: horiz ? y : xAxis,
    yAxis: horiz ? { ...xAxis, inverse: true } : yAxis,
    series,
  };
}

function donut(ink: Ink, w: Widget, s: Shaped): echarts.EChartsCoreOption {
  const ser = s.series[0];
  const total = ser?.points.reduce((t, p) => t + (p.n && p.n > 0 ? p.n : 0), 0) ?? 0;
  const data = (ser?.points ?? []).map((p, i) => ({ name: xText(w, s, i), value: p.n ?? 0, p }));
  const negative = data.some((d) => d.value < 0);
  const legend = w.legend;
  return {
    ...base(ink),
    color: ink.series,
    legend: legend ? { ...legendOpt(ink, true), orient: "vertical", top: "middle", left: undefined, right: 4, itemWidth: 9, itemHeight: 9, icon: "circle" } : { show: false },
    tooltip: {
      ...base(ink).tooltip,
      trigger: "item",
      formatter: (q: { dataIndex: number; color: string }) => {
        const d = data[q.dataIndex];
        return tipRows(d.name, [{ color: q.color, name: w.y[0] ?? "", value: pointText(w, d.p) }], total ? `${((Math.max(0, d.value) / total) * 100).toFixed(1)}% of the total` : undefined);
      },
    },
    graphic: [
      { type: "text", left: legend ? "33%" : "center", top: "middle", style: { text: total ? axisNum(total, numOpts(w)) : "", fill: ink.fg, font: `650 ${T.center}px ${ink.sans}`, textAlign: "center", textVerticalAlign: "middle" } },
    ],
    series: [
      {
        type: "pie",
        radius: ["56%", "80%"],
        center: [legend ? "34%" : "50%", "50%"],
        avoidLabelOverlap: true,
        label: { show: false },
        labelLine: { show: false },
        itemStyle: { borderColor: ink.bg, borderWidth: 2, borderRadius: 2 },
        emphasis: { scale: true, scaleSize: 3 },
        data: negative ? data.map((d) => ({ ...d, value: Math.max(0, d.value) })) : data,
      },
    ],
  };
}

function funnel(ink: Ink, w: Widget, s: Shaped): echarts.EChartsCoreOption {
  const ser = s.series[0];
  const data = (ser?.points ?? []).map((p, i) => ({ name: xText(w, s, i), value: Math.max(0, p.n ?? 0), p }));
  const first = data[0]?.value || 0;
  return {
    ...base(ink),
    tooltip: {
      ...base(ink).tooltip,
      trigger: "item",
      formatter: (q: { dataIndex: number; color: string }) => {
        const i = q.dataIndex;
        const d = data[i];
        const prev = data[i - 1]?.value;
        const foot = [first ? `${((d.value / first) * 100).toFixed(1)}% of ${data[0].name}` : "", prev ? `${((d.value / prev) * 100).toFixed(1)}% of the stage before` : ""].filter(Boolean).join(" · ");
        return tipRows(d.name, [{ color: q.color, name: w.y[0] ?? "", value: pointText(w, d.p) }], foot || undefined);
      },
    },
    series: [
      {
        type: "funnel",
        // Stages as returned (the SQL's order is the funnel's order), unless a sort was asked for.
        sort: w.sort === "value-desc" ? "descending" : w.sort === "value-asc" ? "ascending" : "none",
        left: 8,
        right: 8,
        top: 8,
        bottom: 8,
        minSize: "8%",
        gap: 2,
        // Each stage a step lighter: the colour is mixed toward the background (not faded), so its label keeps full contrast.
        data: data.map((d, i) => {
          const fill = mix(ink.accent, ink.bg, (0.55 * i) / Math.max(1, data.length - 1));
          return { ...d, itemStyle: { color: fill }, label: { color: inkOn(fill, ink) } };
        }),
        label: { show: true, position: "inside", fontFamily: ink.sans, fontSize: T.label, fontWeight: 600, formatter: (q: { dataIndex: number }) => `${data[q.dataIndex].name}  ${axisNum(data[q.dataIndex].value, numOpts(w))}`, overflow: "truncate" },
        itemStyle: { borderWidth: 0 },
        emphasis: { label: { fontSize: T.label } },
      },
    ],
  };
}

function waterfall(ink: Ink, w: Widget, s: Shaped): echarts.EChartsCoreOption {
  const pts = s.series[0]?.points ?? [];
  const labels = s.xs.map((_, i) => xText(w, s, i));
  // Running totals: doubles for geometry, exact decimals for reading.
  let run = 0;
  let exact = dec("0")!;
  const steps = pts.map((p) => {
    const v = p.n ?? 0;
    const startAt = run;
    run += v;
    if (p.exact != null) exact = decAdd(exact, dec(p.exact)!);
    return { p, base: Math.min(startAt, run), size: Math.abs(v), up: v >= 0, total: exactText(exact), approx: p.exact == null };
  });
  if (w.total && steps.length) {
    labels.push("Total");
    steps.push({ p: { n: run, exact: steps[steps.length - 1].approx ? null : steps[steps.length - 1].total, rows: 0 }, base: Math.min(0, run), size: Math.abs(run), up: run >= 0, total: steps[steps.length - 1].total, approx: false });
  }
  const isTotal = (i: number) => w.total && i === steps.length - 1;
  return {
    ...base(ink),
    grid: grid(false),
    tooltip: {
      ...base(ink).tooltip,
      trigger: "axis",
      axisPointer: pointer(ink, "shadow"),
      formatter: (ps: { dataIndex: number }[]) => {
        const i = ps[0].dataIndex;
        const st = steps[i];
        if (isTotal(i)) return tipRows("Total", [{ color: ink.accent, name: w.y[0] ?? "", value: pointText(w, st.p) }]);
        return tipRows(labels[i], [
          { color: st.up ? ink.good : ink.bad, name: "Change", value: pointText(w, st.p) },
          { color: "transparent", name: "Running total", value: fmtNum(st.total, numOpts(w)) },
        ]);
      },
    },
    xAxis: { type: "category", ...axisStyle(ink), data: labels, axisLabel: { ...catLabel(ink, 110), interval: "auto" } },
    yAxis: valueAxis(ink, w),
    series: [
      { type: "bar", stack: "w", data: steps.map((x) => x.base), itemStyle: { color: "transparent" }, emphasis: { disabled: true }, silent: true, barCategoryGap: "30%" },
      {
        type: "bar",
        stack: "w",
        data: steps.map((x, i) => ({ value: x.size, itemStyle: { color: isTotal(i) ? ink.accent : x.up ? ink.good : ink.bad, borderRadius: 2 } })),
        barMaxWidth: 36,
      },
    ],
  };
}

const exactText = (d: { int: bigint; scale: number }) => {
  const neg = d.int < 0n;
  const s = (neg ? -d.int : d.int).toString().padStart(d.scale + 1, "0");
  const t = d.scale ? `${s.slice(0, s.length - d.scale)}.${s.slice(s.length - d.scale)}` : s;
  return neg ? `-${t}` : t;
};

function heatmap(ink: Ink, w: Widget, r: DashResult): echarts.EChartsCoreOption {
  const c = cells(w, r);
  const ns = c.data.map((d) => d.p.n).filter((n): n is number => n != null);
  const lab = catLabel(ink, 90);
  return {
    ...base(ink),
    grid: { left: 4, right: 8, top: 8, bottom: 4, outerBoundsMode: "same", outerBoundsContain: "axisLabel" },
    tooltip: {
      ...base(ink).tooltip,
      trigger: "item",
      formatter: (q: { dataIndex: number; color: string }) => {
        const d = c.data[q.dataIndex];
        return tipRows(`${c.xs[d.x]} · ${c.ys[d.y]}`, [{ color: q.color, name: w.y[0] ?? "", value: pointText(w, d.p) }]);
      },
    },
    xAxis: { type: "category", data: c.xs, ...axisStyle(ink), axisLabel: lab, splitArea: { show: false } },
    yAxis: { type: "category", data: c.ys, ...axisStyle(ink), axisLabel: lab, inverse: true },
    visualMap: { show: false, min: ns.length ? Math.min(...ns) : 0, max: ns.length ? Math.max(...ns) : 1, inRange: { color: [ink.bg2, ink.accent] }, calculable: false },
    series: [{ type: "heatmap", data: c.data.map((d) => [d.x, d.y, d.p.n]), itemStyle: { borderColor: ink.bg, borderWidth: 2, borderRadius: 2 }, emphasis: { itemStyle: { borderColor: ink.fg2, borderWidth: 1 } }, progressive: 2000 }],
  };
}

/** One calendar: square day cells sized to fit the widget, centred across its width. */
function calendar(ink: Ink, w: Widget, d: Days, size: Size): echarts.EChartsCoreOption {
  const weeks = Math.ceil((Date.parse(`${d.to}T00:00:00Z`) - Date.parse(`${d.from}T00:00:00Z`)) / (7 * DAY)) + 2;
  const top = 24;
  const bottom = 6;
  const cell = Math.max(6, Math.floor(Math.min((size.h - top - bottom) / 7, (size.w - 42) / weeks)));
  const left = Math.max(34, Math.round((size.w - weeks * cell) / 2));
  const ns = d.days.map((x) => x.p.n).filter((n): n is number => n != null);
  const by = new Map(d.days.map((x) => [x.day, x.p]));
  return {
    ...base(ink),
    tooltip: {
      ...base(ink).tooltip,
      trigger: "item",
      formatter: (q: { value: [string, number]; color: string }) => tipRows(fmtTime(q.value[0], "date"), [{ color: q.color, name: w.y[0] ?? "", value: pointText(w, by.get(q.value[0])) }]),
    },
    visualMap: { show: false, min: ns.length ? Math.min(...ns) : 0, max: ns.length ? Math.max(...ns) : 1, inRange: { color: [ink.bg2, ink.accent] }, calculable: false },
    calendar: {
      range: [d.from, d.to],
      left,
      top,
      cellSize: [cell, cell],
      orient: "horizontal",
      splitLine: { show: false },
      itemStyle: { color: ink.bg1, borderColor: ink.bg, borderWidth: 2 },
      dayLabel: { firstDay: 1, nameMap: ["S", "M", "T", "W", "T", "F", "S"], color: ink.fg4, fontFamily: ink.sans, fontSize: T.axis },
      monthLabel: { color: ink.fg3, fontFamily: ink.sans, fontSize: T.label, margin: 6 },
      yearLabel: { show: false },
    },
    series: [{ type: "heatmap", coordinateSystem: "calendar", data: d.days.map((x) => [x.day, x.p.n]), itemStyle: { borderRadius: 2 }, emphasis: { itemStyle: { borderColor: ink.fg2, borderWidth: 1 } } }],
  };
}

function histogram(ink: Ink, w: Widget, b: Bins): echarts.EChartsCoreOption {
  const o = numOpts(w);
  const label = (i: number) => axisNum(b.edges[i], o);
  const total = b.counts.reduce((s, n) => s + n, 0);
  return {
    ...base(ink),
    grid: grid(false),
    tooltip: {
      ...base(ink).tooltip,
      trigger: "axis",
      axisPointer: pointer(ink, "shadow"),
      formatter: (ps: { dataIndex: number; color: string }[]) => {
        const i = ps[0].dataIndex;
        const last = i === b.counts.length - 1;
        const title = last && b.tail != null ? `${approxText(w, b.edges[i])} and above` : b.unit ? approxText(w, b.edges[i]) : `${approxText(w, b.edges[i])} to ${last ? "" : "under "}${approxText(w, b.edges[i + 1])}`;
        return tipRows(title, [{ color: ps[0].color, name: "Rows", value: b.counts[i].toLocaleString("en-US") }], total ? `${((b.counts[i] / total) * 100).toFixed(1)}% of ${total.toLocaleString("en-US")} values` : undefined);
      },
    },
    xAxis: { type: "category", ...axisStyle(ink), data: b.counts.map((_, i) => label(i)), axisLabel: { ...axisStyle(ink).axisLabel, interval: "auto" } },
    yAxis: valueAxis(ink, w, { format: "number", decimals: 0, currency: w.currency }),
    series: [{ type: "bar", data: b.counts, barCategoryGap: "6%", itemStyle: { color: ink.accent, borderRadius: [2, 2, 0, 0] }, emphasis: { itemStyle: { color: ink.accent } } }],
  };
}

function boxplot(ink: Ink, w: Widget, b: Boxes): echarts.EChartsCoreOption {
  const names = b.boxes.map((x) => x.name);
  return {
    ...base(ink),
    grid: grid(false),
    tooltip: {
      ...base(ink).tooltip,
      trigger: "item",
      formatter: (q: { seriesIndex: number; dataIndex: number; value: number[]; color: string }) => {
        if (q.seriesIndex === 1) return tipRows(names[q.value[0]], [{ color: ink.fg3, name: "Outlier", value: approxText(w, q.value[1]) }]);
        const x = b.boxes[q.dataIndex];
        const row = (name: string, n: number) => ({ color: "transparent", name, value: approxText(w, n) });
        return tipRows(x.name, [row("Upper whisker", x.hi), row("Third quartile", x.q3), { ...row("Median", x.med), color: ink.accent }, row("First quartile", x.q1), row("Lower whisker", x.lo)], `${x.n.toLocaleString("en-US")} values · quartiles interpolated`);
      },
    },
    xAxis: { type: "category", ...axisStyle(ink), data: names, axisLabel: { ...catLabel(ink, 110), interval: "auto" } },
    yAxis: { ...valueAxis(ink, w), scale: true },
    series: [
      { type: "boxplot", data: b.boxes.map((x) => [x.lo, x.q1, x.med, x.q3, x.hi]), boxWidth: ["20%", "56%"], itemStyle: { color: ink.bg2, borderColor: ink.accent, borderWidth: 1.5 }, emphasis: { itemStyle: { borderColor: ink.fg, borderWidth: 1.5 } } },
      { type: "scatter", data: b.boxes.flatMap((x, i) => x.outliers.map((v) => [i, v])), symbolSize: 5, itemStyle: { color: ink.fg3, opacity: 0.6 }, large: true },
    ],
  };
}

function treemap(ink: Ink, w: Widget, t: Tiles): echarts.EChartsCoreOption {
  const grouped = !!w.group;
  const color = (i: number) => ink.series[i % ink.series.length];
  // Tile text in whichever ink reads on its colour: the categorical hues run from dark to pale in every theme.
  const text = (i: number) => inkOn(color(i), ink);
  const data = t.tiles.map((x, i) => ({ ...x, itemStyle: { color: color(i) }, label: { color: text(i) }, children: x.children?.map((c) => ({ ...c, itemStyle: { color: color(i) }, label: { color: text(i), rich: { v: { color: text(i) } } } })) }));
  const total = t.tiles.reduce((s, x) => s + x.value, 0);
  return {
    ...base(ink),
    tooltip: {
      ...base(ink).tooltip,
      trigger: "item",
      formatter: (q: { data: { name: string; value: number; p: Point }; treePathInfo: { name: string }[]; color: string }) => {
        const path = q.treePathInfo.map((x) => x.name).filter(Boolean).join(" › ");
        return tipRows(path || q.data.name, [{ color: q.color, name: w.y[0] ?? "", value: pointText(w, q.data.p) }], total ? `${((q.data.value / total) * 100).toFixed(1)}% of the total` : undefined);
      },
    },
    series: [
      {
        type: "treemap",
        data,
        left: 2,
        right: 2,
        top: 2,
        bottom: 2,
        roam: false,
        nodeClick: false,
        breadcrumb: { show: false },
        squareRatio: 1.2,
        label: { show: true, fontFamily: ink.sans, fontSize: T.label, fontWeight: 600, overflow: "truncate", formatter: (q: { name: string; value: number }) => `${q.name}\n{v|${axisNum(q.value, numOpts(w))}}`, rich: { v: { fontFamily: ink.mono, fontSize: T.axis, fontWeight: 500, padding: [3, 0, 0, 0] } } },
        upperLabel: grouped ? { show: true, height: 20, color: ink.fg2, fontFamily: ink.sans, fontSize: T.label, fontWeight: 600, backgroundColor: "transparent" } : undefined,
        levels: grouped
          ? [
              // The root is not a tile: no header band above the groups.
              { itemStyle: { borderColor: ink.bg, borderWidth: 0, gapWidth: 3 }, upperLabel: { show: false } },
              { itemStyle: { borderColor: ink.bg1, borderWidth: 3, gapWidth: 1 }, upperLabel: { show: true } },
              { itemStyle: { borderColor: ink.bg, borderWidth: 1, gapWidth: 1 }, colorSaturation: [0.35, 0.6] },
            ]
          : [{ itemStyle: { borderColor: ink.bg, borderWidth: 2, gapWidth: 2 } }],
        emphasis: { itemStyle: { borderColor: ink.fg2 } },
      },
    ],
  };
}

function gaugeArc(ink: Ink, w: Widget, value: number, target: number): echarts.EChartsCoreOption {
  const min = Math.min(0, value);
  const max = Math.max(target, value, min + 1e-9);
  // Higher is better: the arc is progress, never alarming. Lower is better: passing the target turns it red.
  const bad = w.lowerIsBetter && value > target;
  return {
    ...base(ink),
    series: [
      {
        type: "gauge",
        min,
        max,
        startAngle: 215,
        endAngle: -35,
        radius: "92%",
        center: ["50%", "58%"],
        pointer: { show: false },
        progress: { show: true, width: 12, roundCap: true, itemStyle: { color: bad ? ink.bad : ink.accent } },
        axisLine: { roundCap: true, lineStyle: { width: 12, color: [[1, ink.line2]] } },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: { show: false },
        anchor: { show: false },
        title: { show: false },
        detail: { show: false },
        data: [{ value }],
      },
    ],
  };
}

/* Components ----------------------------------------------------------------------------------------------------- */

/** A canvas's box in CSS pixels. */
interface Size {
  w: number;
  h: number;
}
type Build = (ink: Ink, size: Size) => echarts.EChartsCoreOption;

/** One ECharts canvas, sized by its box, redrawn in the current theme's ink. A build that reads the size (a calendar's
 *  square cells) is drawn again when the box changes; the others only resize. */
function Canvas({ build }: { build: Build }) {
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const theme = useThemeKey();
  const sized = build.length > 1;
  const [size, setSize] = useState<Size>({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = host.current!;
    chart.current = echarts.init(el, null, { renderer: "canvas", devicePixelRatio: window.devicePixelRatio });
    const ro = new ResizeObserver(() => {
      chart.current?.resize({ animation: { duration: 0 } });
      setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      chart.current?.dispose();
      chart.current = null;
    };
  }, []);
  useEffect(() => {
    if (sized && !size.w) return;
    chart.current?.setOption(build(readInk(host.current!), size), { notMerge: true, lazyUpdate: true });
  }, [build, theme, sized ? size : null]);
  return <div ref={host} className="dc-canvas" />;
}

/** A hex or rgb() token as [r, g, b], or null when it cannot be read. */
function rgbOf(c: string) {
  const h = /^#([0-9a-f]{6})$/i.exec(c.trim());
  if (h) return [0, 2, 4].map((i) => parseInt(h[1].slice(i, i + 2), 16));
  const m = /^rgba?\(([^)]+)\)$/i.exec(c.trim());
  const v = m ? m[1].split(/[\s,/]+/).slice(0, 3).map(Number) : null;
  return v && v.every(Number.isFinite) ? v : null;
}

/** `a` moved toward `b` by `t` (0–1); `a` unchanged when either cannot be read. */
function mix(a: string, b: string, t: number) {
  const x = rgbOf(a);
  const y = rgbOf(b);
  if (!x || !y) return a;
  return `rgb(${x.map((v, i) => Math.round(v + (y[i] - v) * t)).join(",")})`;
}

/** Text for a label on `fill`: the theme's foreground or background ink, whichever contrasts more (WCAG luminance). */
function inkOn(fill: string, ink: Ink) {
  const lum = (c: string) => {
    const v = rgbOf(c);
    if (!v) return null;
    const [r, g, b] = v.map((x) => (x / 255 <= 0.03928 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const f = lum(fill);
  const a = lum(ink.fg);
  const b = lum(ink.bg);
  if (f == null || a == null || b == null) return ink.fg;
  const ratio = (x: number, y: number) => (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  return ratio(f, a) >= ratio(f, b) ? ink.fg : ink.bg;
}

/** A calm message in place of a chart. */
export function Calm({ children, tone }: { children: ReactNode; tone?: "bad" | "warn" }) {
  return <div className={`dc-calm${tone ? ` ${tone}` : ""}`}>{children}</div>;
}

interface Drawn {
  build: Build | null;
  notes: string[];
  empty: string | null;
}

function draw(w: Widget, r: DashResult): Drawn {
  switch (w.viz) {
    case "heatmap":
      return { build: (ink) => heatmap(ink, w, r), notes: [], empty: null };
    case "calendar": {
      const d = days(w, r);
      return { build: (ink, size) => calendar(ink, w, d, size), notes: d.notes, empty: d.days.length ? null : "No dates to draw." };
    }
    case "histogram": {
      const b = bins(w, r);
      return { build: (ink) => histogram(ink, w, b), notes: b.notes, empty: b.counts.length ? null : "No numbers to count." };
    }
    case "boxplot": {
      const b = boxes(w, r);
      return { build: (ink) => boxplot(ink, w, b), notes: b.notes, empty: b.boxes.length ? null : "No numbers to summarize." };
    }
    case "treemap": {
      const t = tiles(w, r);
      return { build: (ink) => treemap(ink, w, t), notes: t.notes, empty: t.tiles.length ? null : "No positive values to draw." };
    }
    default: {
      const s = shape(w, r);
      const b = w.viz === "donut" ? donut : w.viz === "funnel" ? funnel : w.viz === "waterfall" ? waterfall : cartesian;
      return { build: (ink) => b(ink, w, s), notes: s.notes, empty: s.series.length && s.xs.length ? null : "No values to draw." };
    }
  }
}

export function ChartView({ w, r }: { w: Widget; r: DashResult }) {
  const d = useMemo(() => draw(w, r), [w, r]);
  if (d.empty || !d.build) return <Calm>{d.empty}</Calm>;
  return (
    <div className="dc">
      <Canvas build={d.build} />
      {d.notes.length > 0 && (
        <div className="dc-note" data-tip={d.notes.join("\n")}>
          {d.notes.length === 1 ? d.notes[0] : `${d.notes[0]} (+${d.notes.length - 1})`}
        </div>
      )}
    </div>
  );
}

/* KPI and gauge ------------------------------------------------------------------------------------------------- */

/** The headline number's box: its size follows the widget (container units), and long values shrink before they wrap. */
function Headline({ text, raw, children }: { text: string; raw: unknown; children?: ReactNode }) {
  return (
    <div className="dk-v" style={{ "--chars": Math.max(3, text.length) } as CSSProperties} data-tip={typeof raw === "string" && raw !== text ? raw : undefined}>
      {raw == null ? <Null /> : text.split(/(?<=,)/).map((part, i) => (i ? [<wbr key={i} />, part] : part))}
      {children}
    </div>
  );
}

export function Kpi({ w, r, compare = true }: { w: Widget; r: DashResult; compare?: boolean }) {
  const vi = r.columns.findIndex((c) => c.name === w.y[0]);
  const ci = w.compare ? r.columns.findIndex((c) => c.name === w.compare) : -1;
  const ti = w.x ? r.columns.findIndex((c) => c.name === w.x) : -1;
  // Several rows: a trend. The number is the last row's, compared with the row before (or the compare column).
  const rows = r.rows;
  const last = rows[rows.length - 1];
  const value = last?.[vi];
  const before = ci >= 0 ? last?.[ci] : rows.length > 1 ? rows[rows.length - 2][vi] : undefined;
  const o = numOpts(w);
  const ch = kpiChange(value, before, compare && (ci >= 0 || rows.length > 1), w.lowerIsBetter);
  const spark = rows.length > 2 && ti >= 0 ? rows.map((row) => approx(row[vi])?.n ?? null) : null;
  const shown = value == null ? "" : fmtNum(value, o);
  const vs = ci >= 0 ? `vs ${w.compare}` : "vs previous";
  if (!rows.length) return <Calm>No rows.</Calm>;
  return (
    <div className={`dk${spark ? " dk-with-spark" : ""}${ch.kind !== "none" ? " dk-with-delta" : ""}`}>
      <Headline text={shown} raw={value} />
      {ch.kind === "unavailable" && (
        <div className="dk-d flat">
          <span className="dk-vs">{vs}: no value</span>
        </div>
      )}
      {ch.kind === "change" && (
        <div className={`dk-d ${ch.tone}`} data-tip={ch.pct == null && ch.sign ? "No percentage: the comparison value is 0" : undefined}>
          <span className="dk-arrow">{ch.tone === "flat" ? "—" : ch.sign > 0 ? "▲" : "▼"}</span>
          {/* The difference in the KPI's own format (percentage points for a percent), then the change relative to the baseline. */}
          {`${ch.sign > 0 ? "+" : ""}${fmtNum(ch.delta, { ...o, format: o.format === "auto" ? "compact" : o.format })}${o.format === "percent" ? " pts" : ""}`}
          {ch.pct != null && ` (${ch.pct > 0 ? "+" : ch.pct < 0 ? "−" : ""}${Math.abs(ch.pct) < 10 ? Math.abs(ch.pct).toFixed(1) : Math.round(Math.abs(ch.pct)).toLocaleString("en-US")}%)`}
          <span className="dk-vs">
            {vs} {fmtNum(before, { ...o, format: o.format === "auto" ? "compact" : o.format })}
          </span>
        </div>
      )}
      {spark && <Spark values={spark} />}
    </div>
  );
}

function Spark({ values }: { values: (number | null)[] }) {
  const ns = values.filter((v): v is number => v != null);
  if (ns.length < 2) return null;
  const min = Math.min(...ns);
  const max = Math.max(...ns);
  const W = 100;
  const H = 24;
  const step = W / (values.length - 1);
  let d = "";
  values.forEach((v, i) => {
    if (v == null) return;
    const y = max === min ? H / 2 : H - 2 - ((v - min) / (max - min)) * (H - 4);
    d += `${d && values[i - 1] != null ? "L" : "M"}${(i * step).toFixed(2)},${y.toFixed(2)}`;
  });
  return (
    <svg className="dk-spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
      <path d={d} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function Gauge({ w, r }: { w: Widget; r: DashResult }) {
  const vi = r.columns.findIndex((c) => c.name === w.y[0]);
  const ti = w.compare ? r.columns.findIndex((c) => c.name === w.compare) : -1;
  const last = r.rows[r.rows.length - 1];
  const value = last?.[vi];
  const targetRaw = ti >= 0 ? last?.[ti] : w.goal != null ? String(w.goal) : null;
  const v = approx(value)?.n;
  const t = approx(targetRaw)?.n;
  const build = useMemo(() => (v != null && t != null ? (ink: Ink) => gaugeArc(ink, w, v, t) : null), [w, v, t]);
  if (!r.rows.length) return <Calm>No rows.</Calm>;
  if (v == null) return <Calm>{w.y[0]} is NULL in the last row.</Calm>;
  if (t == null || !build) return <Calm>The target is NULL in the last row.</Calm>;
  const pct = t ? (v / t) * 100 : null;
  const o = numOpts(w);
  const shown = fmtNum(value, o);
  return (
    <div className="dgg">
      <Canvas build={build} />
      <div className="dgg-read">
        <Headline text={shown} raw={value} />
        <div className="dgg-of">
          {pct != null && Number.isFinite(pct) ? <b>{pct < 10 ? pct.toFixed(1) : Math.round(pct)}%</b> : null} of {fmtNum(targetRaw, o)}
        </div>
      </div>
    </div>
  );
}

/* Table ---------------------------------------------------------------------------------------------------------- */

const ROW = 26;

function cellText(w: Widget, r: DashResult, name: string, v: unknown): ReactNode {
  if (v === null || v === undefined) return <Null />;
  const role = roleIn(w, r, name);
  if (role === "num") return fmtNum(v, { ...numOpts(w), format: w.columns[name]?.format ?? w.numFormat });
  if (role === "time") return fmtTime(v, w.dateFormat);
  if (typeof v === "boolean") return v ? "true" : "false";
  return typeof v === "string" ? v : JSON.stringify(v);
}

/** Every row, exactly; only the rows in view are in the DOM. Hidden columns are left out, the rest keep their order. */
export function TableView({ w, r }: { w: Widget; r: DashResult }) {
  const box = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(400);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const show = r.columns.map((c, i) => [c, i] as const).filter(([c]) => !w.columns[c.name]?.hidden);
  if (!r.columns.length) return <Calm>The statement returned no columns.</Calm>;
  if (!show.length) return <Calm>Every column is hidden.</Calm>;
  if (!r.rows.length) return <Calm>No rows.</Calm>;
  const from = Math.max(0, Math.floor(top / ROW) - 6);
  const to = Math.min(r.rows.length, from + Math.ceil(height / ROW) + 12);
  const nums = show.map(([c]) => roleIn(w, r, c.name) === "num");
  return (
    <div className="dtb" ref={box} onScroll={(e) => setTop(e.currentTarget.scrollTop)}>
      <table>
        <thead>
          <tr>
            {show.map(([c], k) => (
              <th key={c.name} className={nums[k] ? "n" : ""} data-tip={c.type}>
                {c.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {from > 0 && <tr style={{ height: from * ROW }} aria-hidden="true" />}
          {r.rows.slice(from, to).map((row, j) => (
            <tr key={from + j}>
              {show.map(([c, i], k) => (
                <td key={c.name} className={nums[k] ? "n" : ""}>
                  {cellText(w, r, c.name, row[i])}
                </td>
              ))}
            </tr>
          ))}
          {to < r.rows.length && <tr style={{ height: (r.rows.length - to) * ROW }} aria-hidden="true" />}
        </tbody>
      </table>
    </div>
  );
}

/* Markdown --------------------------------------------------------------------------------------------------------- */

/** Enough Markdown for section notes: headings, paragraphs, lists, **bold**, *italic*, `code`. Built as elements, never as HTML. */
export function Markdown({ text }: { text: string }) {
  const inline = (s: string, key: number): ReactNode[] =>
    s.split(/(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g).map((p, i) =>
      p.startsWith("**") && p.endsWith("**") && p.length > 4 ? <b key={`${key}-${i}`}>{p.slice(2, -2)}</b> : p.startsWith("`") && p.endsWith("`") && p.length > 2 ? <code key={`${key}-${i}`}>{p.slice(1, -1)}</code> : p.startsWith("*") && p.endsWith("*") && p.length > 2 ? <i key={`${key}-${i}`}>{p.slice(1, -1)}</i> : p,
    );
  const out: ReactNode[] = [];
  let list: ReactNode[] = [];
  const flush = () => {
    if (list.length) out.push(<ul key={`ul${out.length}`}>{list}</ul>);
    list = [];
  };
  text.split("\n").forEach((line, i) => {
    const t = line.trimEnd();
    const h = /^(#{1,3})\s+(.*)$/.exec(t);
    if (/^\s*[-*]\s+/.test(t)) return list.push(<li key={i}>{inline(t.replace(/^\s*[-*]\s+/, ""), i)}</li>);
    flush();
    if (h) out.push(h[1].length === 1 ? <h2 key={i}>{inline(h[2], i)}</h2> : h[1].length === 2 ? <h3 key={i}>{inline(h[2], i)}</h3> : <h4 key={i}>{inline(h[2], i)}</h4>);
    else if (t) out.push(<p key={i}>{inline(t, i)}</p>);
  });
  flush();
  return <div className="dmd">{out}</div>;
}

/** Whatever the widget shows for this result: the chart, the number, the gauge or the table. `compare` false: a
 *  KPI shows its number alone (no comparison was chosen, or the result is from other variable values). */
export function Visual({ w, r, compare = true }: { w: Widget; r: DashResult; compare?: boolean }) {
  if (w.viz === "kpi") return <Kpi w={w} r={r} compare={compare} />;
  if (w.viz === "gauge") return <Gauge w={w} r={r} />;
  if (w.viz === "table") return <TableView w={w} r={r} />;
  if (!r.rows.length) return <Calm>No rows.</Calm>;
  return <ChartView w={w} r={r} />;
}
