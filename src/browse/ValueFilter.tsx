// A column's values to filter by: the ones the rest of the filter leaves (so values the column's own predicate hides can
// be added back), each marked kept or excluded. Click keeps or removes a value, ⌥-click excludes it. Every choice rewrites
// the column's predicate through refineWhere; the rest of the filter and the sort stay as they are.
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Prohibit } from "@phosphor-icons/react";
import { api, requestId, type DbError, type Freq } from "../data/api";
import type { Table } from "../data/model";
import { useDb, useStore } from "../store";
import { grouped } from "../lib/format";
import { columnFilter, conditionOf, combine, refineWhere, type PickMode } from "../sql/condition";
import { Popover } from "../ui/Popover";
import { SearchBox } from "../ui/Options";
import { setWhere } from "./FilterBar";
import { SAMPLE } from "./Explorer";

/** A search waits for a pause in typing. */
const PAUSE = 250;

export function ValueFilter({ t, column, at, onClose }: { t: Table; column: string; at: DOMRect; onClose: () => void }) {
  const { conn } = useDb();
  const engine = conn.engine;
  const where = useStore((s) => s.where[t.id] ?? "");
  const f = columnFilter(engine, t, where, column);
  const [q, setQ] = useState("");
  const [typed, setTyped] = useState("");
  useEffect(() => {
    const id = window.setTimeout(() => setTyped(q.trim()), PAUSE);
    return () => window.clearTimeout(id);
  }, [q]);
  // The rows to list values from: the filter without this column's predicate, narrowed by the search on the server.
  const cond = f ? combine(engine, f.rest, typed ? conditionOf(engine, t, { col: column, op: "contains", value: typed }) : "") : "";
  const [read, setRead] = useState<{ cond: string; top: Freq[]; nulls: number; sampled: boolean; error: DbError | null } | null>(null);
  useEffect(() => {
    if (!f) return;
    const rid = requestId("values");
    let gone = false;
    api
      .exploreColumn(conn.id, { schema: t.schema, table: t.name, column, cond: cond || null, sample: SAMPLE }, rid, 30_000)
      .then((d) => !gone && setRead({ cond, top: d.top, nulls: d.nulls, sampled: d.sampled, error: null }))
      .catch((error: DbError) => !gone && error.kind !== "cancelled" && setRead({ cond, top: [], nulls: 0, sampled: false, error }));
    return () => {
      gone = true;
      void api.cancel(rid).catch(() => undefined);
    };
  }, [conn.id, t.id, column, cond]);

  // What the list offers: the values read, NULL when there are some, and every value the predicate names (so it can be
  // taken back even when it is not among the most frequent). A search that names nothing listed offers itself.
  const rows = useMemo(() => {
    const out: { v: string | null; n: number | null }[] = (read?.top ?? []).map((x) => ({ v: x.value, n: x.n }));
    if (read?.nulls && !typed) out.push({ v: null, n: read.nulls });
    const needle = typed.toLowerCase();
    for (const v of f?.named ?? []) if (!out.some((r) => r.v === v) && (!needle || (v ?? "").toLowerCase().includes(needle))) out.push({ v, n: null });
    const numeric = ["int", "num", "money"].includes(t.columns.find((c) => c.name === column)?.kind ?? "");
    if (typed && !out.some((r) => r.v === typed) && (!numeric || /^-?\d+(\.\d+)?$/.test(typed))) out.push({ v: typed, n: null });
    return out;
  }, [read, f?.named.join("\u0000"), typed]);

  const [hot, setHot] = useState(0);
  useEffect(() => setHot(0), [typed]);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => list.current?.children[hot]?.scrollIntoView({ block: "nearest" }), [hot]);
  const pick = (v: string | null, exclude: boolean) => {
    const now = useStore.getState().where[t.id] ?? "";
    const state = columnFilter(engine, t, now, column)?.state(v);
    const mode: PickMode = exclude ? (state === "excluded" ? "remove" : "exclude") : state ? "remove" : "keep";
    setWhere(t.id, refineWhere(engine, t, now, column, [v], mode));
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!rows.length) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") (e.preventDefault(), setHot((h) => Math.max(0, Math.min(rows.length - 1, h + (e.key === "ArrowDown" ? 1 : -1)))));
      else if (e.key === "Enter" && rows[hot]) (e.preventDefault(), pick(rows[hot].v, e.altKey));
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  if (!f) return null;
  const loading = !read || read.cond !== cond;
  return (
    <Popover at={at} onClose={onClose} width={260} className="vf">
      <SearchBox value={q} onChange={setQ} busy={loading && !!read} placeholder={`Search ${column}`} />
      <div className="df-list" role="listbox" aria-label={`Values of ${column}`} ref={list}>
        {rows.map((r, i) => {
          const state = f.state(r.v);
          return (
            <button
              key={r.v ?? "\u0000null"}
              type="button"
              role="option"
              aria-selected={state === "kept"}
              className={`item${i === hot ? " hot" : ""}${state ? ` ${state}` : ""}`}
              onMouseMove={() => i !== hot && setHot(i)}
              onClick={(e) => pick(r.v, e.altKey)}
            >
              <span className="vf-mark" role={state ? "img" : undefined} aria-label={state === "kept" ? "Kept" : state === "excluded" ? "Excluded" : undefined}>{state === "kept" ? <Check size={12} weight="bold" /> : state === "excluded" ? <Prohibit size={12} weight="bold" /> : null}</span>
              <span className="grow" dir="auto">
                {r.v === null ? <span className="dim">NULL</span> : r.v === "" ? <span className="dim">(empty string)</span> : r.v}
              </span>
              <span className="vf-n mono">{r.n == null ? "" : grouped(r.n)}</span>
            </button>
          );
        })}
      </div>
      {loading && !read ? <div className="df-msg">Reading values…</div> : read?.error ? <div className="df-msg bad">{read.error.message}</div> : !rows.length && <div className="df-msg">No values.</div>}
      <div className="vf-foot">
        <span>Click to keep · ⌥-click to exclude{read?.sampled ? ` · first ${grouped(SAMPLE)} rows` : ""}</span>
        {f.active && (
          <button className="link" onClick={() => setWhere(t.id, f.rest)}>
            Clear
          </button>
        )}
      </div>
    </Popover>
  );
}
