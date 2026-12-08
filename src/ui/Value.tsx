import {
  BracketsCurly,
  BracketsSquare,
  CalendarBlank,
  Clock,
  Fingerprint,
  Globe,
  Hash,
  ListDashes,
  TextAa,
  ToggleLeft,
  CurrencyCircleDollar,
} from "@phosphor-icons/react";
import type { Column, Kind } from "../data/model";
import { isObj, isRaw, kindOf, semOf, size, type JKind } from "../lib/json";
import { grouped, relative, timeParts } from "../lib/format";
import { useSettings } from "../data/settings";
import { ArrayChips, lexPgArray, Toks } from "./Syntax";

/* Kind glyphs: one icon family, one quiet ink ------------------------------- */
const KIND_ICON: Record<Kind, typeof Hash> = {
  uuid: Fingerprint,
  int: Hash,
  num: Hash,
  money: CurrencyCircleDollar,
  text: TextAa,
  bool: ToggleLeft,
  time: Clock,
  date: CalendarBlank,
  json: BracketsCurly,
  enum: ListDashes,
  array: BracketsSquare,
  inet: Globe,
};
/** Column-kind glyphs are wayfinding, not data: one quiet ink for all of them. */
export function KindIcon({ kind, size: s = 12 }: { kind: Kind; size?: number }) {
  const I = KIND_ICON[kind];
  return <I size={s} weight="bold" color="var(--fg-4)" style={{ flex: "none" }} />;
}

const JKIND_LABEL: Record<JKind, string> = { object: "{}", array: "[]", string: "str", number: "num", boolean: "bool", null: "null" };
export function JKindBadge({ kind }: { kind: JKind }) {
  return <span className="jk">{JKIND_LABEL[kind]}</span>;
}

/* Enum tones: only for values whose word is a widely shared state, never a domain guess ---- */
const GOOD = ["active", "enabled", "succeeded", "success", "completed", "complete", "done", "paid", "delivered", "approved", "accepted", "published", "passed", "ok", "healthy", "verified", "captured"];
const WARN = ["pending", "in_progress", "processing", "queued", "waiting", "on_hold", "review", "in_review", "warning", "partial", "retrying", "open"];
const BAD = ["failed", "failure", "error", "errored", "cancelled", "canceled", "rejected", "declined", "expired", "revoked", "blocked", "void", "voided", "refunded", "returned", "suspended", "deleted"];
export function tone(v: string) {
  const w = v.toLowerCase();
  return GOOD.includes(w) ? "good" : WARN.includes(w) ? "warn" : BAD.includes(w) ? "bad" : "neutral";
}
export function Tag({ v, dim }: { v: string; dim?: boolean }) {
  return <span className={`tag ${tone(v)}${dim ? " dimmed" : ""}`}>{v.replace(/_/g, " ")}</span>;
}

/* Scalars -------------------------------------------------------------------- */
/** SQL NULL, in the form the NULL setting asks for. A label means a JSON null, which is a value of its own and always shows. */
export function Null({ label }: { label?: string }) {
  const mode = useSettings((s) => s.nullDisplay);
  if (label) return <span className="v-null">{label}</span>;
  if (mode === "blank") return <span className="v-null blank" data-tip="NULL" role="img" aria-label="NULL" />;
  return <span className={mode === "text" ? "v-null text" : "v-null"}>NULL</span>;
}

export function Bool({ v }: { v: boolean }) {
  return (
    <span className={`v-bool ${v ? "t" : "f"}`}>
      <i />
      {String(v)}
    </span>
  );
}

export function Time({ s, precise }: { s: string; precise?: boolean }) {
  const tz = useSettings((x) => x.timeZone); // re-renders when the setting changes
  const p = timeParts(s, tz);
  if (!p) return <span className="v-str">{s}</span>;
  return (
    <span className="v-time" data-tip={`${s}\n${relative(p.ms)}`}>
      <span className="d">{p.year !== String(new Date().getFullYear()) ? `${p.date}, ${p.year}` : p.date}</span>
      {p.time && ` ${p.time}`}
      {precise && p.frac && <span className="f">{p.frac}</span>}
      {precise && p.zone && <span className="z"> {p.zone}</span>}
    </span>
  );
}

export function Uuid({ v, full }: { v: string; full?: boolean }) {
  return (
    <span className="v-uuid" data-tip={full ? undefined : v}>
      {full ? (
        <>
          {v.slice(0, 8)}
          <span className="rest">{v.slice(8)}</span>
        </>
      ) : (
        v.slice(0, 8)
      )}
    </span>
  );
}

/** A JSON scalar in its semantic form. Strings keep quiet quotes so "12" never reads as 12. */
export function Scalar({ v, wrap }: { v: unknown; wrap?: boolean }) {
  const k = kindOf(v);
  if (k === "null") return <Null label="null" />;
  if (k === "boolean") return <Bool v={v as boolean} />;
  if (k === "number") return <span className="v-num">{isRaw(v) ? v.rawJSON : Number.isInteger(v) && Math.abs(v as number) < 1e15 && Math.abs(v as number) >= 1e4 ? grouped(v as number) : String(v)}</span>;
  if (k !== "string") return <Peek v={v} />;
  const s = v as string;
  const sem = semOf(s);
  if (sem === "time") return <Time s={s} precise />;
  if (sem === "uuid") return <Uuid v={s} full />;
  if (sem === "url") return <span className="v-url">{s}</span>;
  if (sem === "code" || sem === "multiline") {
    const lines = s.split("\n");
    return wrap ? (
      <span className="v-str multi">{s}</span>
    ) : (
      <span className="v-str">
        <span className="q">"</span>
        {lines[0]}
        <span className="more">↵ {lines.length - 1} more</span>
      </span>
    );
  }
  return (
    <span className={`v-str${wrap ? " wrap" : ""}`}>
      <span className="q">"</span>
      {s}
      <span className="q">"</span>
    </span>
  );
}

/** One-line structural preview of a container: what is inside, not its text. */
export function Peek({ v, max = 4 }: { v: unknown; max?: number }) {
  if (Array.isArray(v)) {
    if (!v.length) return <span className="peek">[ ]</span>;
    const allObj = v.every(isObj);
    if (allObj) {
      const keys = Object.keys(v[0] as object).slice(0, 3);
      return (
        <span className="peek">
          <b>{v.length}</b> × {"{"}
          <span className="k">{keys.join(", ")}</span>
          {Object.keys(v[0] as object).length > 3 && " …"}
          {"}"}
        </span>
      );
    }
    return (
      <span className="peek">
        [{" "}
        {v.slice(0, max).map((x, i) => (
          <span key={i} className="pi">
            <Scalar v={x} />
          </span>
        ))}
        {v.length > max && <span className="dim">+{v.length - max}</span>} ]
      </span>
    );
  }
  if (isObj(v)) {
    const entries = Object.entries(v);
    return (
      <span className="peek">
        {"{ "}
        {entries.slice(0, max).map(([k, x]) => (
          <span key={k} className="pe">
            <span className="k">{k}</span>
            {Array.isArray(x) ? <span className="n">[{x.length}]</span> : isObj(x) ? <span className="n">{"{" + size(x) + "}"}</span> : <span className="pk-v"><Scalar v={x} /></span>}
          </span>
        ))}
        {entries.length > max && <span className="dim">+{entries.length - max}</span>}
        {" }"}
      </span>
    );
  }
  return <Scalar v={v} />;
}

/* Grid cell: column kind first, then the value's own shape ---------------- */
/** `full`: the inspector's room, where a long array shows more of its elements. */
export function Cell({ col, v, full }: { col: Column; v: unknown; full?: boolean }) {
  if (v === null || v === undefined) return <Null />;
  switch (col.kind) {
    case "uuid":
      return <Uuid v={String(v)} />;
    case "int":
      // A year (MySQL YEAR) is a label, not a quantity: 2026, never 2,026.
      return <span className="v-num">{typeof v === "string" || col.pk || col.fk || /^year/i.test(col.type) ? String(v) : grouped(Number(v))}</span>;
    case "num":
    case "money":
      return <span className="v-num">{String(v)}</span>;
    case "bool":
      // MySQL's TINYINT(1) reads as a boolean but may hold any small number: one other than 0 or 1 shows as itself.
      if (typeof v === "number" && v !== 0 && v !== 1) return <span className="v-num">{v}</span>;
      return <Bool v={v === true || v === 1 || v === "1"} />;
    case "time":
    case "date":
      return <Time s={String(v)} />;
    case "enum":
      return <Tag v={String(v)} />;
    case "array":
      // An array with bounds of its own arrives as the server's text.
      if (!Array.isArray(v)) return <Toks className="v-arr" toks={lexPgArray(String(v), col.elem)} />;
      return <ArrayChips v={v} elem={col.elem} max={full ? 200 : 24} />;
    case "json":
      return <Peek v={v} max={3} />;
    case "inet":
      return <span className="mono dim2">{String(v)}</span>;
    default:
      return <span className="v-text">{String(v)}</span>;
  }
}
