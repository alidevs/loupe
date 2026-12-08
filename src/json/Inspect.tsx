import { useMemo, useState, type ReactNode } from "react";
import { CaretLeft, CaretRight, CaretDoubleRight, Copy, FunnelSimple, Flag, ArrowBendDownRight } from "@phosphor-icons/react";
import { getAt, isContainer, isObj, isRaw, kindOf, numText, parseJson, semOf, size, sqlPath, pathText, valueCondition, type Json, type Path, type Seg } from "../lib/json";
import { duration, grouped, relative, timeParts } from "../lib/format";
import { copy, useDb } from "../store";
import { loadedRows } from "../browse/usePages";
import { Null, Peek, Scalar, Time, Uuid } from "../ui/Value";
import { backrefs, catColor, collectionInfo, filterRows, Hl, itemLabel, pkey, useLab, type CollectionInfo } from "./lab";

// isContainer from lib/json: an exact number (JSON.rawJSON) is an object to JavaScript but a value here.

/* Actions on a single value: always the same three, always in the same place */
function RowActions({ path, v }: { path: Path; v: unknown }) {
  const lab = useLab();
  const scalar = !isContainer(v);
  // Rows of a SQL result have no table: nothing to query against, nothing to filter.
  const sql = lab.table ? sqlPath(lab.engine, lab.col, path, scalar) : null;
  const cond = lab.table && scalar && v !== undefined ? valueCondition(lab.engine, lab.col, lab.type, path, v) : null;
  return (
    <span className="row-acts" onClick={(e) => e.stopPropagation()}>
      <button data-tip="Copy value" aria-label="Copy value" onClick={() => copy(typeof v === "string" ? v : JSON.stringify(v, null, 2), "Copied value")}>
        <Copy size={12} />
      </button>
      {sql && (
        <button data-tip={`Copy SQL path\n${sql}`} aria-label="Copy SQL path" onClick={() => copy(sql, "Copied SQL path")}>
          <span className="mono" style={{ fontSize: 10 }}>{lab.engine === "postgres" ? "#>" : "->"}</span>
        </button>
      )}
      {lab.table && cond && (
        <button data-tip={`Filter ${lab.table.name} where\n${pathText(path, lab.col)} = ${numText(v)}`} aria-label="Filter rows where this path equals this value" onClick={() => filterRows(lab.table!, lab.pk, cond)}>
          <FunnelSimple size={12} />
        </button>
      )}
    </span>
  );
}

function KeyName({ k }: { k: Seg }) {
  return typeof k === "number" ? <span className="kidx">[{k}]</span> : <Hl text={k} className="kname" />;
}

function ValueText({ v }: { v: unknown }) {
  const { query } = useLab();
  if (query && typeof v === "string" && v.toLowerCase().includes(query.toLowerCase()) && !semOf(v))
    return (
      <span className="v-str wrap">
        <span className="q">"</span>
        <Hl text={v} />
        <span className="q">"</span>
      </span>
    );
  return <Scalar v={v} wrap />;
}

/** key → value, with the type made legible and actions on hover. */
function KV({ k, v, path, note }: { k: Seg; v: unknown; path: Path; note?: ReactNode }) {
  const { flash } = useLab();
  return (
    <div className={`kv ${flash === pkey(path) ? "flash" : ""}`} data-path={pkey(path)}>
      <span className="kv-k">
        <KeyName k={k} />
      </span>
      <span className="kv-v">
        <ValueText v={v} />
        {note}
      </span>
      <RowActions path={path} v={v} />
    </div>
  );
}

function flatPairs(item: Record<string, Json>, exclude: string[]): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const [k, v] of Object.entries(item)) {
    if (exclude.includes(k)) continue;
    if (isObj(v)) for (const [k2, v2] of Object.entries(v)) out.push([k2, isContainer(v2) ? (Array.isArray(v2) ? `[${v2.length}]` : `{${size(v2)}}`) : v2]);
    else if (Array.isArray(v)) out.push([k, `[${v.length}]`]);
    else out.push([k, v]);
  }
  return out;
}

/* Collections ------------------------------------------------------------- */
export function Ribbon({ info, path, current }: { info: CollectionInfo; path: Path; current?: number }) {
  const { nav } = useLab();
  const times = info.arr.map((x) => timeParts(String(x[info.time!]))?.ms ?? 0);
  const t0 = Math.min(...times);
  const t1 = Math.max(...times);
  const span = t1 - t0 || 1;
  return (
    <div className="ribbon">
      <div className="rb-track">
        {info.arr.map((x, i) => {
          const c = info.cat ? String(x[info.cat]) : "";
          return (
            <button
              key={i}
              className={`rb-tick ${i === current ? "cur" : ""}`}
              style={{ left: `${((times[i] - t0) / span) * 100}%`, background: c ? catColor(c) : "var(--fg-3)" }}
              data-tip={`[${i}] ${c}\n+${duration(times[i] - t0)}`}
              onClick={() => nav([...path, i], current !== undefined ? "replace" : "push")}
            />
          );
        })}
      </div>
      <div className="rb-scale mono">
        <span>{String(info.arr[times.indexOf(t0)][info.time!]).slice(11, 19)}</span>
        <span className="dim">{duration(span)} · {info.arr.length} items</span>
        <span>{String(info.arr[times.indexOf(t1)][info.time!]).slice(11, 19)}</span>
      </div>
    </div>
  );
}

function Timeline({ info, path, limit, parent, around }: { info: CollectionInfo; path: Path; limit?: number; parent: unknown; around?: number }) {
  const { nav, flash } = useLab();
  const [hidden, setHidden] = useState<string[]>([]);
  const refs = useMemo(() => backrefs(parent, path[path.length - 1]), [parent, path]);
  const times = info.arr.map((x) => timeParts(String(x[info.time!]))?.ms ?? 0);
  const t0 = Math.min(...times);
  const deltas = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
  const median = deltas[Math.floor(deltas.length / 2)] ?? 0;
  const cats = info.cat ? [...new Set(info.arr.map((x) => String(x[info.cat!])))] : [];
  const counts = new Map(cats.map((c) => [c, info.arr.filter((x) => String(x[info.cat!]) === c).length]));
  const visible = info.arr.map((x, i) => ({ x, i })).filter(({ x }) => !info.cat || !hidden.includes(String(x[info.cat])));
  const shown = around !== undefined ? visible.slice(Math.max(0, around - 3), around + 4) : limit ? visible.slice(0, limit) : visible;
  const exclude = [info.time!, info.cat ?? "", info.idKey ?? ""];
  return (
    <div className="timeline">
      {!limit && around === undefined && cats.length > 1 && (
        <div className="legend">
          {cats.map((c) => (
            <button
              key={c}
              className={`lg ${hidden.includes(c) ? "off" : ""}`}
              onClick={(e) => setHidden((h) => (e.altKey ? (h.length === cats.length - 1 && !h.includes(c) ? [] : cats.filter((x) => x !== c)) : h.includes(c) ? h.filter((x) => x !== c) : [...h, c]))}
              data-tip="Click to hide or show · ⌥ click to solo"
            >
              <i style={{ background: catColor(c) }} />
              {c}
              <span className="n">{counts.get(c)}</span>
            </button>
          ))}
        </div>
      )}
      {shown.map(({ x, i }, k) => {
        const prev = k > 0 ? times[shown[k - 1].i] : null;
        const gap = prev !== null && times[i] - prev > Math.max(median * 4, 90_000) ? times[i] - prev : 0;
        const tp = timeParts(String(x[info.time!]));
        const c = info.cat ? String(x[info.cat]) : null;
        const marks = info.idKey ? refs.get(x[info.idKey]) : undefined;
        return (
          <div key={i}>
            {gap > 0 && (
              <div className="tl-gap">
                <span>{duration(gap)} quiet</span>
              </div>
            )}
            <button className={`tl-row ${flash === pkey([...path, i]) ? "flash" : ""} ${i === around ? "cur" : ""}`} onClick={() => nav([...path, i], around !== undefined ? "replace" : "push")}>
              <span className="tl-time mono">
                {tp ? tp.time : ""}
                <span className="f">{tp?.frac.slice(0, 4)}</span>
              </span>
              <span className="tl-off mono">+{duration(times[i] - t0)}</span>
              <span className="tl-node" style={{ background: c ? catColor(c) : "var(--fg-3)" }} />
              <span className="tl-cat" style={{ color: c ? catColor(c) : undefined }}>
                {c ? <Hl text={c} /> : `[${i}]`}
              </span>
              <span className="tl-sum">
                {flatPairs(x, exclude)
                  .slice(0, 4)
                  .map(([k2, v2]) => (
                    <span key={k2} className="sp">
                      <Hl text={k2} className="sk" />
                      {typeof v2 === "string" && v2.startsWith("[") ? <span className="dim">{v2}</span> : typeof v2 === "string" && (v2.startsWith("{") || v2.length > 42) ? <span className="v-str">{v2.length > 42 ? v2.slice(0, 40).replace(/\n/g, " ") + "…" : v2}</span> : <Scalar v={v2} />}
                    </span>
                  ))}
              </span>
              {marks && (
                <span className="tl-flags">
                  {marks.map((m) => (
                    <span key={pkey(m.path)} className="tl-flag">
                      <Flag size={10} weight="fill" />
                      {m.label}
                    </span>
                  ))}
                </span>
              )}
              <span className="tl-idx mono">{i}</span>
            </button>
          </div>
        );
      })}
      {limit && visible.length > limit && (
        <button className="more-row" onClick={() => nav(path)}>
          <CaretDoubleRight size={11} weight="bold" /> {visible.length - limit} more · open the full timeline
        </button>
      )}
    </div>
  );
}

function RecordList({ info, path, limit }: { info: CollectionInfo; path: Path; limit?: number }) {
  const { nav, flash } = useLab();
  const cols = info.fields.slice(0, 6);
  const shown = limit ? info.arr.slice(0, limit) : info.arr;
  return (
    <div className="reclist" style={{ ["--rc" as string]: `36px ${cols.map((f) => (f.kinds.includes("object") || f.kinds.includes("array") ? "minmax(120px,1.4fr)" : "minmax(70px,1fr)")).join(" ")}` }}>
      <div className="rl-head">
        <span />
        {cols.map((f) => (
          <span key={f.key} className="rl-h" data-tip={`present in ${f.present} of ${info.arr.length}\n${f.kinds.join(" | ")}`}>
            <Hl text={f.key} />
            {f.present < info.arr.length && <i className="pres" style={{ width: `${(f.present / info.arr.length) * 100}%` }} />}
          </span>
        ))}
      </div>
      {shown.map((x, i) => (
        <button key={i} className={`rl-row ${flash === pkey([...path, i]) ? "flash" : ""}`} onClick={() => nav([...path, i])}>
          <span className="kidx">[{i}]</span>
          {cols.map((f) => (
            <span key={f.key} className="rl-c">
              {f.key in x ? isContainer(x[f.key]) ? <Peek v={x[f.key]} max={2} /> : <ValueText v={x[f.key]} /> : <span className="absent">absent</span>}
            </span>
          ))}
        </button>
      ))}
      {limit && info.arr.length > limit && (
        <button className="more-row" onClick={() => nav(path)}>
          <CaretDoubleRight size={11} weight="bold" /> {info.arr.length - limit} more
        </button>
      )}
    </div>
  );
}

function PrimList({ arr, path }: { arr: unknown[]; path: Path }) {
  const { flash } = useLab();
  if (!arr.length) return <span className="dim mono">[ ] empty</span>;
  return (
    <div className="prims">
      {arr.map((x, i) => (
        <span key={i} className={`prim ${flash === pkey([...path, i]) ? "flash" : ""}`}>
          <sub>{i}</sub>
          <ValueText v={x} />
        </span>
      ))}
    </div>
  );
}

export function Collection({ v, path, limit, parent }: { v: unknown[]; path: Path; limit?: number; parent: unknown }) {
  const info = collectionInfo(v);
  if (!info) return <PrimList arr={v} path={path} />;
  if (info.time) return <Timeline info={info} path={path} limit={limit} parent={parent} />;
  return <RecordList info={info} path={path} limit={limit} />;
}

/* Objects: scalars as a spec sheet, containers as navigable blocks ------- */
function Block({ k, v, path, parent }: { k: Seg; v: unknown; path: Path; parent: unknown }) {
  const { nav, flash } = useLab();
  const arr = Array.isArray(v) ? v : null;
  const info = arr ? collectionInfo(arr) : null;
  let hint = "";
  if (info?.time) {
    const ts = info.arr.map((x) => timeParts(String(x[info.time!]))?.ms ?? 0);
    hint = `${duration(Math.max(...ts) - Math.min(...ts))} span`;
  } else if (info?.cat) hint = `by ${info.cat}`;
  return (
    <section className={`blk ${flash === pkey(path) ? "flash" : ""}`} data-path={pkey(path)}>
      <button className="blk-head" onClick={() => nav(path)}>
        <KeyName k={k} />
        <span className="blk-kind mono">{arr ? `[${arr.length}]` : `{${size(v)}}`}</span>
        {info && <span className="blk-hint">{info.time ? "timeline" : "collection"} · {hint || `${info.fields.length} fields`}</span>}
        <span className="blk-go">
          focus <CaretRight size={10} weight="bold" />
        </span>
      </button>
      <div className="blk-body">
        {info?.time && <Ribbon info={info} path={path} />}
        {arr ? <Collection v={arr} path={path} limit={info?.time ? 6 : 4} parent={parent} /> : <MiniSheet v={v as Record<string, Json>} path={path} />}
      </div>
    </section>
  );
}

function MiniSheet({ v, path }: { v: Record<string, Json>; path: Path }) {
  const { nav } = useLab();
  const entries = Object.entries(v);
  return (
    <div className="mini">
      {entries.map(([k, x]) =>
        isContainer(x) ? (
          <button key={k} className="mini-nest" onClick={() => nav([...path, k])}>
            <KeyName k={k} />
            <Peek v={x} max={3} />
            <CaretRight size={10} weight="bold" className="dim" />
          </button>
        ) : (
          <KV key={k} k={k} v={x} path={[...path, k]} />
        ),
      )}
    </div>
  );
}

export function Sheet({ v, path, rare, refs }: { v: Record<string, Json>; path: Path; rare?: Map<string, string>; refs?: { path: Path; label: string }[] }) {
  const { nav } = useLab();
  const entries = Object.entries(v);
  const out: ReactNode[] = [];
  let buf: [string, Json][] = [];
  const flush = () => {
    if (!buf.length) return;
    out.push(
      <div key={`s${out.length}`} className="kvs">
        {buf.map(([k, x]) => (
          <KV key={k} k={k} v={x} path={[...path, k]} note={rare?.has(k) ? <span className="rare">{rare.get(k)}</span> : undefined} />
        ))}
      </div>,
    );
    buf = [];
  };
  for (const [k, x] of entries) {
    if (isContainer(x)) {
      flush();
      out.push(<Block key={k} k={k} v={x} path={[...path, k]} parent={v} />);
    } else buf.push([k, x]);
  }
  flush();
  return (
    <div className="sheet">
      {refs && refs.length > 0 && (
        <div className="refs">
          <span className="label">Referenced in this document</span>
          {refs.map((r) => (
            <button key={pkey(r.path)} className="ref" onClick={() => nav(r.path)}>
              <ArrowBendDownRight size={11} />
              <span className="mono">{pathText(r.path)}</span>
              <span className="tl-flag">
                <Flag size={10} weight="fill" />
                {r.label}
              </span>
            </button>
          ))}
        </div>
      )}
      {out}
      {!entries.length && <div className="empty-note">Empty object</div>}
    </div>
  );
}

/* A scalar given the whole stage */
function ScalarFocus({ v, path }: { v: unknown; path: Path }) {
  const lab = useLab();
  const k = kindOf(v);
  const sem = semOf(v);
  const facts: [string, ReactNode][] = [["type", sem ? `${k} · ${sem}` : k]];
  if (typeof v === "string") facts.push(["length", `${grouped(v.length)} chars${v.includes("\n") ? ` · ${v.split("\n").length} lines` : ""}`]);
  if (sem === "time") {
    const p = timeParts(v as string)!;
    facts.push(["relative", relative(p.ms)], ["UTC", new Date(p.ms).toISOString()], ["epoch ms", <span className="v-num">{p.ms}</span>]);
  }
  if (k === "number") facts.push(["form", /^-?\d+$/.test(numText(v)) ? "integer" : "decimal"], ...(isRaw(v) ? [["exact", "beyond a double, kept digit for digit"] as [string, ReactNode]] : []));
  if (lab.table) facts.push(["sql", <span className="mono selectable">{sqlPath(lab.engine, lab.col, path, true)}</span>]);
  return (
    <div className="scalar-focus">
      <div className="sf-value selectable">
        {k === "null" ? <Null label="null" /> : sem === "uuid" ? <Uuid v={v as string} full /> : sem === "time" ? <Time s={v as string} precise /> : <ValueText v={v} />}
      </div>
      <div className="sf-facts">
        {facts.map(([a, b]) => (
          <div key={a} className="kv">
            <span className="kv-k">
              <span className="kname dim">{a}</span>
            </span>
            <span className="kv-v">{b}</span>
          </div>
        ))}
      </div>
      <AcrossRows v={v} path={path} />
    </div>
  );
}

/** The same path in every loaded row of the table: is this value normal or an outlier? */
function AcrossRows({ v, path }: { v: unknown; path: Path }) {
  const lab = useLab();
  const { conn } = useDb();
  const t = lab.table;
  const stat = useMemo(() => {
    const rows = t ? loadedRows(conn.id, t.id) : [];
    if (rows.length < 2) return null;
    const vals = rows.map((r) => getAt(r[lab.col], path));
    const present = vals.filter((x) => x !== undefined);
    const counts = new Map<string, number>();
    for (const x of present) counts.set(JSON.stringify(x), (counts.get(JSON.stringify(x)) ?? 0) + 1);
    return { total: rows.length, present: present.length, counts: [...counts].sort((a, b) => b[1] - a[1]) };
  }, [t, lab.col, path]);
  if (!t || !stat || stat.counts.length < 2 || stat.counts.length > stat.present * 0.6) return null;
  const mine = JSON.stringify(v);
  const max = stat.counts[0][1];
  return (
    <div className="across">
      <div className="label">
        This path across {stat.total} loaded {t.name}
        {stat.present < stat.total && <span className="dim"> · absent in {stat.total - stat.present}</span>}
      </div>
      {stat.counts.slice(0, 8).map(([raw, n]) => {
        const cond = valueCondition(lab.engine, lab.col, lab.type, path, parseJson(raw));
        return (
          <button key={raw} className={`ac-row ${raw === mine ? "me" : ""}`} disabled={!cond} onClick={() => cond && filterRows(t, lab.pk, cond)} data-tip={cond ? "Show these rows" : undefined}>
            <span className="ac-v">
              <Scalar v={parseJson(raw)} />
            </span>
            <span className="ac-bar">
              <i style={{ width: `${(n / max) * 100}%` }} />
            </span>
            <span className="ac-n mono">{n}</span>
            <span className="ac-p mono">{Math.round((n / stat.present) * 100)}%</span>
          </button>
        );
      })}
      {stat.counts.length > 8 && <div className="dim" style={{ fontSize: 11, marginTop: 4 }}>{stat.counts.length - 8} more values</div>}
    </div>
  );
}

/* Stepping through siblings of an array item */
function ItemStepper({ arrPath, index, info }: { arrPath: Path; index: number; info: CollectionInfo | null }) {
  const { nav, doc } = useLab();
  const arr = getAt(doc, arrPath) as unknown[];
  const item = arr[index];
  const label = itemLabel(item);
  const t = info?.time && isObj(item) ? String(item[info.time]) : null;
  return (
    <div className="stepper">
      <div className="st-row">
        <button className="btn icon outline" disabled={index === 0} onClick={() => nav([...arrPath, index - 1], "replace")} data-tip="Previous  ←" aria-label="Previous item">
          <CaretLeft size={12} weight="bold" />
        </button>
        <button className="btn icon outline" disabled={index >= arr.length - 1} onClick={() => nav([...arrPath, index + 1], "replace")} data-tip="Next  →" aria-label="Next item">
          <CaretRight size={12} weight="bold" />
        </button>
        <span className="st-pos mono">
          <b>{index}</b>
          <span className="dim"> of {arr.length}</span>
        </span>
        {label && (
          <span className="st-label" style={{ color: info?.cat ? catColor(label) : undefined }}>
            {label}
          </span>
        )}
        {t && <Time s={t} precise />}
      </div>
      {info?.time && <Ribbon info={info} path={arrPath} current={index} />}
    </div>
  );
}

/** What the Inspect view shows for the focused node. */
export function InspectView() {
  const { doc, path } = useLab();
  const v = getAt(doc, path);
  const last = path[path.length - 1];
  const parentPath = path.slice(0, -1);
  const parent = getAt(doc, parentPath);
  const inArray = typeof last === "number" && Array.isArray(parent);
  const siblingInfo = inArray ? collectionInfo(parent) : null;

  // For an item of a collection: which fields are unusual, and what points at it.
  const rare = useMemo(() => {
    const m = new Map<string, string>();
    if (siblingInfo && isObj(v))
      for (const f of siblingInfo.fields) if (f.present / siblingInfo.arr.length <= 0.34 && f.key in v) m.set(f.key, `only ${f.present} of ${siblingInfo.arr.length}`);
    return m;
  }, [siblingInfo, v]);
  const refs = useMemo(() => {
    if (!siblingInfo?.idKey || !isObj(v)) return [];
    const grand = getAt(doc, path.slice(0, -2));
    return backrefs(grand, parentPath[parentPath.length - 1]).get(v[siblingInfo.idKey]) ?? [];
  }, [doc, path, siblingInfo, v, parentPath]);

  return (
    <div className="inspect">
      {inArray && <ItemStepper arrPath={parentPath} index={last as number} info={siblingInfo} />}
      {isObj(v) ? (
        <>
          <Sheet v={v} path={path} rare={rare} refs={refs} />
          {siblingInfo?.time && (
            <div className="sheet around">
              <div className="label">Around this item</div>
              <Timeline info={siblingInfo} path={parentPath} parent={getAt(doc, path.slice(0, -2))} around={last as number} />
            </div>
          )}
        </>
      ) : Array.isArray(v) ? (
        <div className="sheet">
          {collectionInfo(v)?.time && <Ribbon info={collectionInfo(v)!} path={path} />}
          <Collection v={v} path={path} parent={parent} />
        </div>
      ) : (
        <ScalarFocus v={v} path={path} />
      )}
    </div>
  );
}
