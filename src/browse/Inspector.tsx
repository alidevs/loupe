import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowRight, ArrowUpRight, Copy, Key, Path, PencilSimple, SidebarSimple } from "@phosphor-icons/react";
import type { Column, Database, ForeignKey, Row, Table } from "../data/model";
import { KEY, referencing, tableById, titleOf } from "../data/model";
import { api, requestId, type DbError } from "../data/api";
import { useRecord, useRefTitle } from "../data/live";
import { copy, INSPECTOR_WIDTH, useDb, useStore } from "../store";
import { duration, grouped, plural, relative, timeParts } from "../lib/format";
import { diff, isObj } from "../lib/json";
import { startDrag } from "../ui/drag";
import { Cell, KindIcon, Null, Tag, Uuid } from "../ui/Value";
import { JsonField } from "../json/JsonField";
import { cellEditBlocker, openCellEditor } from "./edit";
import { openTimeline } from "../timeline/open";
import { comparableTimes, formFor, lifecycleMeaning, orderKnown, orderTimes, placer } from "../timeline/discover";
import { useSettings } from "../data/settings";

const STATUS_NAMES = ["status", "state", "verdict", "action", "plan", "role"];

/** The temporal columns of a table that record lifecycle events (see lifecycleMeaning); other dates stay in Fields. */
function lifecycleColumns(t: Table) {
  return t.columns.filter((c) => (c.kind === "time" || c.kind === "date") && lifecycleMeaning(c.name));
}

/** date: no time of day. zoned: an instant. local: a clock reading with no zone. Only like forms are compared. */
const formOf = (engine: Database["engine"], c: Column, s: string) => (c.kind === "date" || !/\d{2}:\d{2}/.test(s) ? "date" : formFor(engine, c.type, "time"));

function precisionOf(s: string) {
  const n = /\.(\d+)/.exec(s)?.[1].length ?? 0;
  return n === 0 ? "second" : n <= 3 ? "millisecond" : "microsecond";
}

/** "Aug 9, 2026 · 11:41:44", the zone in a quiet token; the stored text, fraction and zone reading in the tooltip.
 * `unsure`: its order against a neighbouring time cannot be established (≈). */
function LifeTime({ s, form, unsure }: { s: string; form: string; unsure: boolean }) {
  const tz = useSettings((x) => x.timeZone);
  const p = timeParts(s, tz);
  if (!p) return <span className="v-str">{s}</span>;
  const how =
    form === "date"
      ? "A date, with no time of day."
      : form === "local"
        ? "Stored without a time zone: shown as written."
        : !p.zone
          ? "An instant, printed by the server in its session time zone (MySQL TIMESTAMP)."
          : tz === "server"
            ? "Shown as the server printed it."
            : `Shown in ${tz === "utc" ? "UTC" : "this Mac's zone"}.`;
  return (
    <span className="life-time" data-tip={`${s}\n${how}${form === "date" ? "" : ` Stored to the ${precisionOf(s)}.`}${unsure ? "\nIts place in this order is approximate: without a time zone it could fall before or after a nearby time." : ""}\n${relative(p.ms)}`}>
      {unsure && <span className="life-approx">≈</span>}
      <span className="life-d">
        {p.date}, {p.year}
      </span>
      {form !== "date" && p.time && (
        <>
          <span className="life-dot">·</span>
          <span className="life-t">{p.time}</span>
        </>
      )}
      {form === "zoned" && <span className="life-z">{p.zone || "server zone"}</span>}
      {form === "local" && <span className="life-z nz">no zone</span>}
    </span>
  );
}

/** The row's populated lifecycle times: instants in true order, times without a zone where their clock reading
 * puts them and marked ≈ when that order is not established; a duration only between comparable times. Unset
 * ones behind a disclosure, which starts closed for every record (the component is keyed by record). */
function Lifecycle({ db, t, row }: { db: Database; t: Table; row: Row }) {
  const [open, setOpen] = useState(false);
  const tz = useSettings((x) => x.timeZone);
  const cols = lifecycleColumns(t);
  if (!cols.length) return null;
  const place = placer(tz, null, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const set = orderTimes(
    cols.filter((c) => row[c.name] != null).map((c) => ({ item: c, raw: String(row[c.name]), form: formOf(db.engine, c, String(row[c.name])) })),
    place,
  );
  const unset = cols.filter((c) => row[c.name] == null);
  const formOfCls = (x: (typeof set)[number]) => (x.cls === "instant" || x.cls === "server" ? "zoned" : x.cls === "none" ? "local" : x.cls);
  return (
    <section className="ins-sec">
      <SecHead label="Lifecycle" n={set.length} />
      {set.length ? (
        <ol className="life">
          {set.map((x, i) => {
            const prev = set[i - 1];
            return (
              <li key={x.item.name} className="life-item">
                {i > 0 &&
                  (comparableTimes(prev, x) ? (
                    <div className="life-gap">{duration(x.p!.ms - prev.p!.ms + (x.p!.us - prev.p!.us) / 1000)}</div>
                  ) : (
                    <div
                      className="life-gap na"
                      data-tip={
                        orderKnown(prev, x)
                          ? prev.cls === "date" || x.cls === "date"
                            ? "No duration: one of these is a date without a time of day"
                            : "No duration: one of these times has no time zone, so the two cannot be compared exactly"
                          : "Order not established: one of these has no time zone, so it could have come before or after the other"
                      }
                    />
                  ))}
                <div className="life-row">
                  <i className="node" />
                  <span className="life-name mono" data-tip={x.item.name}>
                    {x.item.name}
                  </span>
                  <LifeTime s={x.raw} form={formOfCls(x)} unsure={x.uncertain} />
                </div>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="life-empty">Every lifecycle column of this record is NULL.</p>
      )}
      {unset.length > 0 && (
        <>
          <button className="life-more" onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? "Hide" : "Show"} {plural(unset.length, "NULL column")}
          </button>
          {open && (
            <div className="nulls-line life-unset">
              {unset.map((c) => (
                <span key={c.name} className="mono" data-tip={c.name}>
                  {c.name}
                </span>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** A section's head: the label, and how many entries it holds. */
function SecHead({ label, n }: { label: string; n?: number }) {
  return (
    <div className="ins-h">
      <span className="label">{label}</span>
      {n != null && <span className="ins-n">{n}</span>}
    </div>
  );
}

/** A value as the text a filter and the server compare: what the row holds, nothing reformatted. */
const text = (v: unknown) => (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v));

/** Tables outside the default schema are named with it. */
const tableLabel = (db: Database, t: Table) => (db.engine === "postgres" && t.schema !== "public" ? t.id : t.name);

/** Open the record a key points at: by its primary key when the key is that, otherwise the table filtered by the key. */
function openKey(ref: Table, columns: string[], values: unknown[]) {
  const { openPage } = useStore.getState();
  if (ref.pk.length > 0 && ref.pk.length === columns.length && ref.pk.every((p) => columns.includes(p))) {
    const v = (p: string) => text(values[columns.indexOf(p)]);
    return openPage({ ws: "browse", table: ref.id, pk: ref.pk.length === 1 ? v(ref.pk[0]) : JSON.stringify(ref.pk.map(v)) });
  }
  openPage({ ws: "browse", table: ref.id, pk: null }, { filters: columns.map((c, i) => ({ col: c, op: "=" as const, value: text(values[i]) })) });
}

/** The parent records this one points to, one per foreign key, composite keys included. */
function References({ db, t, row }: { db: Database; t: Table; row: Row }) {
  const fks = t.foreignKeys.filter((f) => tableById(db, f.table));
  if (!fks.length) return null;
  return (
    <section className="ins-sec">
      <SecHead label="References" n={fks.length} />
      {fks.map((f) => (
        <Parent key={f.name} db={db} t={t} fk={f} row={row} />
      ))}
    </section>
  );
}

function Parent({ db, t, fk, row }: { db: Database; t: Table; fk: ForeignKey; row: Row }) {
  const { conn } = useDb();
  const ref = tableById(db, fk.table)!;
  const vals = fk.columns.map((c) => row[c]);
  const unset = vals.some((v) => v == null);
  const single = fk.columns.length === 1 ? t.columns.find((c) => c.name === fk.columns[0]) : undefined;
  const title = useRefTitle(conn.id, db, single ? { table: fk.table, column: fk.refColumns[0] } : undefined, vals[0]);
  return (
    <button className={`rel ${unset ? "empty" : ""}`} disabled={unset} onClick={() => openKey(ref, fk.refColumns, vals)} data-tip={unset ? undefined : `${ref.id}  ${fk.refColumns.map((c, i) => `${c} = ${text(vals[i])}`).join(", ")}`}>
      <span className="rel-col mono">
        <span className="rel-k">{fk.columns.join(", ")}</span>
        <span className="arrow">→</span>
        <span className="rel-t">{tableLabel(db, ref)}</span>
      </span>
      <span className="rel-body">
        {unset ? (
          <Null />
        ) : title ? (
          <>
            <span className="rel-title" dir="auto">{title}</span>
            <span className="rel-sub">
              <Cell col={single!} v={vals[0]} />
            </span>
          </>
        ) : (
          <span className="rel-title">{single ? <Cell col={single} v={vals[0]} /> : vals.map(text).join(" · ")}</span>
        )}
      </span>
      {!unset && <ArrowUpRight size={12} weight="bold" className="rel-go" />}
    </button>
  );
}

/** A field value in the inspector's room: ids in full, instants with their zone reading, empty text said plainly. */
function FieldValue({ engine, col, v }: { engine: Database["engine"]; col: Column; v: unknown }) {
  if (v == null) return <Null />;
  if (v === "") return <span className="v-empty">empty string</span>;
  if (col.kind === "uuid") return <Uuid v={String(v)} full />;
  // The same reading as Lifecycle: date and time, then the zone, or "no zone" for a clock reading stored without one.
  if (col.kind === "time" || col.kind === "date") {
    const s = String(v);
    return <LifeTime s={s} form={formOf(engine, col, s)} unsure={false} />;
  }
  if (col.kind === "text" && String(v).length > 48) return <span className="v-text long">{String(v)}</span>;
  return <Cell col={col} v={v} full />;
}

/** One field: label and value in a two-column row. A copy button appears on hover and focus; ⌘C on the focused row
 * (or Edit ▸ Copy) copies the exact stored value, unless some text inside it is selected. */
function Field({ engine, t, row, c }: { engine: Database["engine"]; t: Table; row: Row; c: Column }) {
  const { conn } = useDb();
  const v = row[c.name];
  const copyValue = () => copy(text(v), `Copied ${c.name}`);
  return (
    <div
      className="frow"
      tabIndex={0}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "c" && !window.getSelection()?.toString()) {
          // Stops the table's own ⌘C, which would copy the selected rows instead.
          e.preventDefault();
          e.stopPropagation();
          void copyValue();
        }
      }}
      onCopy={(e) => {
        if (window.getSelection()?.toString()) return;
        e.preventDefault();
        e.stopPropagation();
        void copyValue();
      }}
    >
      <span className="fname mono" data-tip={`${c.name}  ${c.type}`}>
        <KindIcon kind={c.kind} size={10} />
        <span>{c.name}</span>
      </span>
      <span className="fval" dir="auto">
        <FieldValue engine={engine} col={c} v={v} />
      </span>
      <span className="frow-acts">
        <button className="frow-btn" data-tip="Copy value" aria-label={`Copy ${c.name}`} onClick={copyValue}>
          <Copy size={12} weight="bold" />
        </button>
        {!cellEditBlocker(t, row, c) && (
          <button className="frow-btn" data-tip="Edit value" aria-label={`Edit ${c.name}`} onClick={(e) => openCellEditor({ conn, table: t, row, column: c, anchor: e.currentTarget })}>
            <PencilSimple size={12} weight="bold" />
          </button>
        )}
      </span>
    </div>
  );
}

/** Relationships counted per record: the backend's limit for one call. */
const MAX_COUNTED = 50;
/** The whole count's time limit. */
const COUNT_MS = 5000;

type Counted = { count: number; capped: boolean } | { error: DbError } | "skipped";

function CountText({ res, why }: { res: Counted | undefined; why?: string }) {
  if (res === undefined) return <span className="ref-n pending">…</span>;
  if (res === "skipped") return <span className="ref-n dim" data-tip={why}>not counted</span>;
  if ("error" in res)
    return (
      <span className="ref-n dim" data-tip={res.error.kind === "timeout" ? "The server did not finish counting in time." : res.error.message}>
        {res.error.kind === "timeout" ? "took too long" : "not counted"}
      </span>
    );
  return (
    <span className="ref-n" data-tip={res.capped ? `More than ${grouped(res.count)}; counting stops there` : undefined}>
      {res.capped ? `${grouped(res.count)}+` : grouped(res.count)} {res.count === 1 && !res.capped ? "record" : "records"}
    </span>
  );
}

/** The rows that point here, one line per foreign key (composite and self-referencing ones too): an exact count from one
 * backend call per record, started once the selection settles. Moving to another record cancels it, and an answer for a
 * record that is no longer shown is dropped. A count that fails or is skipped still opens the filtered rows. */
function ReferencedBy({ db, t, row }: { db: Database; t: Table; row: Row }) {
  const { conn } = useDb();
  const refs = useMemo(
    () =>
      referencing(db, t).map(({ table, fk }) => {
        const vals = fk.refColumns.map((c) => row[c]);
        const kinds = fk.columns.map((c) => table.columns.find((x) => x.name === c)?.kind);
        // A key with an empty part is matched by nothing; JSON and array values cannot be matched exactly.
        const state = vals.some((v) => v == null) ? ("none" as const) : kinds.some((k) => !k || k === "json" || k === "array") ? ("skip" as const) : ("count" as const);
        return { id: `${table.id}\u0000${fk.name}`, table, fk, vals, state };
      }),
    [db, t, row],
  );
  const asked = refs.filter((r) => r.state === "count").slice(0, MAX_COUNTED);
  const probes = asked.map((r) => ({ schema: r.table.schema, table: r.table.name, constraint: r.fk.name, values: r.vals.map(text) }));
  const sig = JSON.stringify(probes);
  const [found, setFound] = useState<{ sig: string; by: Record<string, Counted> } | null>(null);
  useEffect(() => {
    if (!probes.length) return;
    let live = true;
    const rid = requestId("refs");
    const timer = window.setTimeout(() => {
      api
        .countReferences(conn.id, probes, rid, COUNT_MS)
        .then((res) => live && setFound({ sig, by: Object.fromEntries(res.counts.map((c, i) => [asked[i].id, { count: c.count, capped: c.capped }])) }))
        .catch((e: DbError) => live && e.kind !== "cancelled" && setFound({ sig, by: Object.fromEntries(asked.map((r) => [r.id, { error: e }])) }));
    }, 160);
    return () => {
      live = false;
      window.clearTimeout(timer);
      api.cancel(rid).catch(() => undefined);
    };
  }, [conn.id, sig]);
  if (!refs.length) return null;
  const answers = found?.sig === sig ? found.by : {};
  const more = refs.filter((r) => r.state === "count").length - asked.length;
  return (
    <section className="ins-sec">
      <SecHead label="Referenced by" n={refs.length} />
      {refs.map((r) => {
        const res: Counted | undefined = r.state === "none" ? { count: 0, capped: false } : r.state === "skip" || !asked.includes(r) ? "skipped" : answers[r.id];
        const off = r.state === "skip" || (typeof res === "object" && "count" in res && res.count === 0);
        const cols = r.fk.columns.length === 1 ? r.fk.columns[0] : `(${r.fk.columns.join(", ")})`;
        return (
          <button
            key={r.id}
            className="ref-row"
            disabled={off}
            data-tip={`${r.fk.name}${r.table.id === t.id ? "  this table points at itself" : ""}`}
            onClick={() => useStore.getState().openPage({ ws: "browse", table: r.table.id, pk: null }, { filters: r.fk.columns.map((c, i) => ({ col: c, op: "=" as const, value: text(r.vals[i]) })) })}
          >
            <span className="ref-name mono">
              {tableLabel(db, r.table)}
              <span className="dim">.{cols}</span>
            </span>
            <CountText res={res} why={r.state === "skip" ? "Not counted: JSON and array keys cannot be matched exactly." : `Past the ${MAX_COUNTED} counted at once.`} />
            {!off && <ArrowUpRight size={12} weight="bold" className="ref-go" />}
          </button>
        );
      })}
      {more > 0 && <p className="ref-note">Counted the first {asked.length} of {asked.length + more} relationships. The rest can still be opened without a count.</p>}
    </section>
  );
}

/** Rows that carry their own before and after images get a one-click structural diff. */
function ChangeImage({ t, row, pk }: { t: Table; row: Row; pk: string }) {
  const go = useStore((s) => s.go);
  const d = useMemo(() => (isObj(row.before) && isObj(row.after) ? diff(row.before, row.after) : null), [row]);
  if (!d || !t.columns.some((c) => c.name === "before" && c.kind === "json")) return null;
  return (
    <section className="ins-sec">
      <SecHead label="Change" />
      <button className="change-cta" onClick={() => go({ doc: { table: t.id, pk, col: "before" }, compare: { table: t.id, pk, col: "after" }, path: [] })}>
        <span className="side-tag a">A</span>
        <span className="mono">before</span>
        <ArrowRight size={11} weight="bold" className="dim" />
        <span className="side-tag b">B</span>
        <span className="mono">after</span>
        <span className="cc-sum mono">
          <span className="c-add">+{d.count.added}</span>
          <span className="c-rem">−{d.count.removed}</span>
          <span className="c-chg">~{d.count.changed}</span>
        </span>
        <span className="cc-go">Compare</span>
      </button>
    </section>
  );
}

export function Inspector({ t, pk }: { t: Table; pk: string }) {
  const { db, conn } = useDb();
  const set = useStore((s) => s.set);
  const rec = useRecord(conn.id, t, pk);
  if (!rec.row)
    return (
      <div className="ins-body">
        <div className="ins-state">
          <span className="ins-table mono">{t.id}</span>
          <p>{rec.error ? rec.error.message : rec.loading ? "Loading the record…" : "This row is no longer loaded. Select it again in the table."}</p>
        </div>
      </div>
    );
  const row = rec.row;
  const pkCols = t.pk.map((n) => t.columns.find((c) => c.name === n)!).filter(Boolean);
  const status = t.columns.find((c) => c.kind === "enum" && STATUS_NAMES.includes(c.name) && row[c.name] != null);
  const subtitle = t.columns.find((c) => c.name === t.subtitle && c !== status);
  // Lifecycle times are shown (set or unset) in Lifecycle; every other date, a birth date say, stays a field.
  const life = new Set(lifecycleColumns(t));
  const fields = t.columns.filter((c) => !c.pk && !c.fk && c.kind !== "json" && c !== status && !life.has(c) && row[c.name] != null);
  const nulls = t.columns.filter((c) => row[c.name] == null && !c.fk && !life.has(c));
  const json = t.columns.filter((c) => c.kind === "json" && row[c.name] != null);

  return (
    <div className="ins-body">
      <header className="ins-head ink">
        <div className="ins-top">
          <span className="ins-table mono">{t.id}</span>
          <span style={{ flex: 1 }} />
          {pkCols.length > 0 && (
            <button className="btn outline ins-tl" onClick={() => openTimeline(t.id, pk)} data-tip="Reconstruct this record's journey from related rows (read-only)">
              <Path size={13} />
              Timeline
            </button>
          )}
          <button className="btn icon" onClick={() => copy(JSON.stringify(Object.fromEntries(Object.entries(row).filter(([k]) => k !== KEY)), null, 2), "Copied record as JSON")} data-tip="Copy record as JSON" aria-label="Copy record as JSON">
            <Copy size={13} />
          </button>
          <button className="btn icon" onClick={() => set({ inspector: false })} data-tip="Hide inspector  ⌘I" aria-label="Hide inspector">
            <SidebarSimple size={14} style={{ transform: "scaleX(-1)" }} />
          </button>
        </div>
        <h2 className="ins-title" dir="auto">{titleOf(t, row)}</h2>
        <div className="ins-sub">
          {status && <Tag v={String(row[status.name])} />}
          {subtitle && <FieldValue engine={db.engine} col={subtitle} v={row[subtitle.name]} />}
        </div>
        {pkCols.map((c) => (
          <button key={c.name} className="ins-pk" onClick={() => copy(String(row[c.name]), `Copied ${c.name}`)} data-tip={`Copy ${c.name}`}>
            <Key size={11} weight="bold" color="var(--accent-mark)" />
            <span className="dim mono">{c.name}</span>
            {c.kind === "uuid" ? <Uuid v={String(row[c.name])} full /> : <span className="v-num">{String(row[c.name])}</span>}
          </button>
        ))}
        {!pkCols.length && <div className="ins-nokey dim">No primary key: this row cannot be reopened by key.</div>}
      </header>
      <div className="ins-scroll">
        <ChangeImage t={t} row={row} pk={pk} />
        <Lifecycle key={`${t.id}\u0000${pk}`} db={db} t={t} row={row} />
        <References db={db} t={t} row={row} />
        {fields.length > 0 && (
          <section className="ins-sec">
            <SecHead label="Fields" n={fields.length} />
            <div className="fields">
              {fields.map((c) => (
                <Field key={c.name} engine={db.engine} t={t} row={row} c={c} />
              ))}
            </div>
          </section>
        )}
        {json.map((c) => (
          <JsonField key={`${t.id}.${c.name}`} t={t} row={row} col={c} onEdit={cellEditBlocker(t, row, c) ? undefined : (anchor) => openCellEditor({ conn, table: t, row, column: c, anchor })} />
        ))}
        <ReferencedBy db={db} t={t} row={row} />
        {nulls.length > 0 && (
          <section className="ins-sec">
            <SecHead label="NULL columns" n={nulls.length} />
            <div className="nulls-line">
              {nulls.map((c) => (
                <span key={c.name} className="mono">
                  {c.name}
                </span>
              ))}
            </div>
          </section>
        )}
        <div className="ins-foot dim">
          {conn.engine === "postgres" ? "PostgreSQL" : "MySQL"}
        </div>
      </div>
    </div>
  );
}

const MIN_W = 320;

/** The inspector's frame: stays mounted while the record inside it changes, so moving between rows never re-animates it. */
export function InspectorPane({ children }: { children: ReactNode }) {
  const w = useStore((s) => s.inspectorWidth);
  const set = useStore((s) => s.set);
  const ref = useRef<HTMLElement>(null);
  // Leave the table at least 420px; the inspector never crowds the data out.
  const max = () => Math.min(720, (ref.current?.parentElement?.clientWidth ?? 1200) - 420);
  const startResize = (e: React.PointerEvent<HTMLElement>) => {
    const x0 = e.clientX;
    const w0 = ref.current!.offsetWidth;
    startDrag(e, "x", (ev) => {
      const next = w0 + x0 - ev.clientX;
      // Dragging well past the minimum folds the inspector away, like a macOS sidebar.
      if (next < MIN_W - 90) return set({ inspector: false, inspectorWidth: w0 });
      set({ inspectorWidth: Math.max(MIN_W, Math.min(max(), next)) });
    });
  };
  return (
    // CSS keeps the clamp live while the window resizes: never under 320px, never leaving the table less than 420px.
    <aside className="inspector" ref={ref} style={{ width: w, minWidth: MIN_W, maxWidth: "calc(100% - 420px)" }}>
      <div
        className="ins-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize inspector"
        tabIndex={-1}
        onPointerDown={startResize}
        onDoubleClick={() => set({ inspectorWidth: INSPECTOR_WIDTH })}
        data-tip="Drag to resize · double-click to reset"
      />
      {children}
    </aside>
  );
}
