import { settings, type Settings } from "../data/settings";

const pad2 = (n: string) => n.padStart(2, "0");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export interface TimeParts {
  ms: number;
  date: string; // Oct 28
  year: string;
  time: string; // 14:42:03
  frac: string; // .482117 (whatever precision the source carried)
  zone: string; // +03, UTC, or "" when the value carries no zone (timestamp without time zone, DATETIME)
}

/** Parses without losing the source's fractional precision. A value that carries a zone shows in the zone the time-zone setting names (the Mac's by default); one that carries none shows as stored. */
export function timeParts(s: string, tz: Settings["timeZone"] = settings().timeZone): TimeParts | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(\.\d+)?)?\s?(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(s);
  if (!m) return null;
  const [, y, mo, d, h, mi, sec = "00", frac = "", zone = ""] = m;
  const z = zone === "Z" ? "Z" : zone ? `${zone.slice(0, 3)}:${pad2(zone.slice(3).replace(":", "") || "00")}` : "";
  // Zoneless values are interpreted in this Mac's time zone for relative math only; display keeps them as stored.
  const ms = Date.parse(`${y}-${mo}-${d}T${h ?? "00"}:${mi ?? "00"}:${sec}${frac.slice(0, 4)}${z}`);
  if (zone && tz !== "server" && Number.isFinite(ms)) {
    const t = new Date(ms);
    const utc = tz === "utc";
    const at = utc
      ? { y: t.getUTCFullYear(), mo: t.getUTCMonth(), d: t.getUTCDate(), h: t.getUTCHours(), mi: t.getUTCMinutes(), s: t.getUTCSeconds() }
      : { y: t.getFullYear(), mo: t.getMonth(), d: t.getDate(), h: t.getHours(), mi: t.getMinutes(), s: t.getSeconds() };
    const off = utc ? 0 : -t.getTimezoneOffset();
    const mins = Math.abs(off) % 60;
    return {
      ms,
      year: String(at.y),
      date: `${MONTHS[at.mo]} ${at.d}`,
      time: `${pad2(String(at.h))}:${pad2(String(at.mi))}:${pad2(String(at.s))}`,
      frac,
      zone: utc ? "UTC" : `${off < 0 ? "-" : "+"}${pad2(String(Math.floor(Math.abs(off) / 60)))}${mins ? ":" + pad2(String(mins)) : ""}`,
    };
  }
  return {
    ms,
    year: y,
    date: `${MONTHS[Number(mo) - 1]} ${Number(d)}`,
    time: h ? `${h}:${mi}:${sec}` : "",
    frac,
    zone: zone === "Z" ? "UTC" : zone ? zone.replace(/:00$/, "") : "",
  };
}

export function relative(ms: number) {
  const d = (ms - Date.now()) / 1000;
  const a = Math.abs(d);
  const v = a < 60 ? `${Math.round(a)}s` : a < 3600 ? `${Math.round(a / 60)}m` : a < 86400 ? `${Math.round(a / 3600)}h` : a < 86400 * 60 ? `${Math.round(a / 86400)}d` : a < 86400 * 730 ? `${Math.round(a / (86400 * 30))}mo` : `${Math.round(a / (86400 * 365))}y`;
  return d < 0 ? `${v} ago` : `in ${v}`;
}

/** A span of time in the interface: "38 s", "3 min 5 s", "2 h 14 min", "3 d 4 h". A zero second part is dropped. */
export function duration(ms: number) {
  const s = Math.round(Math.abs(ms) / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
  if (s < 86400) return s % 3600 >= 60 ? `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min` : `${Math.floor(s / 3600)} h`;
  return s % 86400 >= 3600 ? `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h` : `${Math.floor(s / 86400)} d`;
}

/** How long a statement or call took: milliseconds below a second, two decimals below ten seconds, then `duration`. */
export function took(ms: number) {
  return ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s` : duration(ms);
}

/** "1 row", "2,048 rows": the count grouped, the noun agreeing with it. */
export function plural(n: number, one: string, many = `${one}s`) {
  return `${grouped(n)} ${n === 1 ? one : many}`;
}

export function count(n: number) {
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k`;
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)}M`;
  return `${(n / 1e9).toFixed(1)}B`;
}

export function bytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

export function grouped(n: number, digits?: number) {
  return n.toLocaleString("en-US", digits === undefined ? undefined : { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

// Dates and times in the interface follow the Mac's region format (System Settings › General › Language & Region),
// read once at launch: its locale and, when the person forced one, the 12- or 24-hour clock. Database values are not
// interface text: they keep the stored form (timeParts).
let LOCALE: string | undefined;
let HOUR12: boolean | undefined;

/** macOS "en_US", "ar_SA", "en_GB@rg=sazzzz" (a region override) → BCP 47, or undefined when unusable. */
export function localeFromMac(apple: string | null | undefined): string | undefined {
  if (!apple) return undefined;
  const [base, mods = ""] = apple.split("@");
  let [lang, ...rest] = base.split("_");
  const rg = /(?:^|;)rg=([a-z]{2})zzzz/i.exec(mods)?.[1];
  const tag = [lang, ...(rg ? [...rest.filter((p) => !/^[A-Z]{2}$|^\d{3}$/.test(p)), rg.toUpperCase()] : rest)].join("-");
  try {
    return Intl.getCanonicalLocales(tag)[0];
  } catch {
    lang = lang.toLowerCase();
    return /^[a-z]{2,3}$/.test(lang) ? lang : undefined;
  }
}

export function setRegion(r: { locale: string | null; force24: boolean; force12: boolean } | null) {
  LOCALE = localeFromMac(r?.locale);
  HOUR12 = r?.force24 ? false : r?.force12 ? true : undefined;
}

/** A time of day: "14:05:09" or "2:05:09 PM", as the Mac shows it. */
export const clock = (ms: number) => new Date(ms).toLocaleTimeString(LOCALE, { hour: "numeric", minute: "2-digit", second: "2-digit", hour12: HOUR12 });
/** Hours and minutes only: "14:05". */
export const clockShort = (ms: number) => new Date(ms).toLocaleTimeString(LOCALE, { hour: "numeric", minute: "2-digit", hour12: HOUR12 });
/** A full moment: "Dec 8, 2026 at 2:05:09 PM" in the Mac's format. */
export const dateTime = (ms: number) => new Date(ms).toLocaleString(LOCALE, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: HOUR12 });
/** A short moment for dense lists: "Dec 8, 14:05" (the year only when it is not this year). */
export const dateTimeShort = (ms: number) => {
  const d = new Date(ms);
  return d.toLocaleString(LOCALE, { month: "short", day: "numeric", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric", hour: "numeric", minute: "2-digit", hour12: HOUR12 });
};
/** A calendar day: "Tue, Dec 8" (the year only when it is not this year), or with `opts` any other day format. */
export const dayDate = (ms: number, opts?: Intl.DateTimeFormatOptions) => {
  const d = new Date(ms);
  return d.toLocaleDateString(LOCALE, opts ?? { weekday: "short", month: "short", day: "numeric", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
};

/** Stable hue per string. Same id, same tint, everywhere it appears. */
export function hue(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) % 360;
}
