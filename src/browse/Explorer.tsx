// Explore column: what one column holds. Browse reads it on the server (explore.rs) over the rows the Browse filter
// matches — a bounded sample by default, every row on request, and always said which. Clicking a value, a bucket, the
// outliers, a JSON type or key adds that condition to the Browse filter (the same filter bar, the same checks); each
// such step can be undone, and Reset returns the filter to what it was when exploring began.
// SQL results (ResultExplorer) are explored in memory, over the rows the query returned (profile.ts exploreRows):
// nothing is read again, and clicks filter the shown rows locally (the caller owns those steps).
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowCounterClockwise, CircleNotch, X } from "@phosphor-icons/react";
import { api, requestId, type DbError, type Explored, type Freq } from "../data/api";
import type { Column, Row, Table } from "../data/model";
import { count, grouped, plural, took } from "../lib/format";
import { literal, quoteIdent, valueLiteral } from "../sql/dialect";
import { useDb, useStore } from "../store";
import { KindIcon, Null, tone } from "../ui/Value";
import { appendCondition, conditionOf, setWhere } from "./FilterBar";
import { cellFilterBlocker, refineWhere } from "../sql/condition";
import { choiceLabel, exploreRows, type Choice } from "./profile";
import "../styles/explore.css";

/** Rows read when the user has not asked for all of them. */
export const SAMPLE = 20_000;

interface Step {
  label: string;
  cond: string;
  /** The filter before this step: Undo puts it back. */
  before: string;
}

const pct = (n: number, of: number) => (of ? (n / of) * 100 : 0);
const pctText = (n: number, of: number) => {
  const p = pct(n, of);
  return p === 0 ? "0%" : p < 0.1 ? "<0.1%" : p < 10 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`;
};
const NUMBER = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i;

export function Explorer({ t, column, onClose }: { t: Table; column: string; onClose: () => void }) {
  const { conn } = useDb();
  const engine = conn.engine;
  const where = useStore((s) => s.where[t.id] ?? "");
  // The view as it was when exploring began: Reset returns to it.
  const [origin] = useState(where);
  const [steps, setSteps] = useState<Step[]>([]);
  // Read all holds only for the column and filter it was asked for: any change goes back to the sample, so a full read
  // (confirmed once, on Production) never repeats on its own over other rows.
  const scope = `${column}\u0000${where}`;
  const [allFor, setAllFor] = useState<string | null>(null);
  const all = allFor === scope;
  const setAll = (on: boolean) => setAllFor(on ? scope : null);
  // Forgotten as soon as the column or filter changes, so coming back to them reads the sample again.
  useEffect(() => setAllFor((a) => (a === scope ? a : null)), [scope]);
  const prod = conn.environment === "production";
  const [confirming, setConfirming] = useState<string | null>(null);
  const [state, setState] = useState<{ data: Explored | null; error: DbError | null; busy: boolean }>({ data: null, error: null, busy: true });
  const [again, setAgain] = useState(0);
  const col = t.columns.find((c) => c.name === column);

  useEffect(() => {
    if (!col) return;
    const rid = requestId("explore");
    let gone = false;
    setState((s) => ({ ...s, busy: true, error: null }));
    api
      .exploreColumn(conn.id, { schema: t.schema, table: t.name, column, cond: where || null, sample: all ? null : SAMPLE }, rid, 60_000)
      .then((data) => !gone && setState({ data, error: null, busy: false }))
      .catch((error: DbError) => !gone && error.kind !== "cancelled" && setState((s) => ({ ...s, error, busy: false })));
    return () => {
      gone = true;
      void api.cancel(rid).catch(() => undefined);
    };
  }, [conn.id, t.id, column, where, all, again]);

  if (!col) return null;
  const d = state.data;
  const id = quoteIdent(engine, col.name);
  const condOf = (c: Choice): string | null => {
    switch (c.kind) {
      case "value":
        return conditionOf(engine, t, c.value == null ? { col: col.name, op: c.exclude ? "is not null" : "is null" } : { col: col.name, op: c.exclude ? "≠" : "=", value: c.value });
      case "range":
        return c.lo === c.hi ? conditionOf(engine, t, { col: col.name, op: "=", value: c.lo }) : `${id} >= ${valueLiteral(engine, col.kind, c.lo)} AND ${id} <= ${valueLiteral(engine, col.kind, c.hi)}`;
      case "outliers":
        return NUMBER.test(c.low) && NUMBER.test(c.high) ? `(${id} < ${c.low} OR ${id} > ${c.high})` : null;
      case "jsonType":
        return engine === "postgres" ? `jsonb_typeof(${id}::jsonb) = ${literal(engine, c.type)}` : `JSON_TYPE(${id}) = ${literal(engine, c.type)}`;
      case "jsonKey":
        return engine === "postgres" ? `(${id}::jsonb -> ${literal(engine, c.key)}) IS NOT NULL` : `JSON_CONTAINS_PATH(${id}, 'one', ${literal(engine, `$."${c.key.replace(/["\\]/g, "\\$&")}"`)})`;
    }
  };
  const pick = (c: Choice) => {
    const cond = condOf(c);
    if (cond == null) return;
    // Read now: the state updater runs later, after the filter has already changed.
    const before = useStore.getState().where[t.id] ?? "";
    setSteps((s) => [...s, { label: choiceLabel(col.name, c), cond, before }]);
    // A value kept or dropped merges into the column's predicate (`= 2` → `IN (2, 3)`) instead of adding another.
    if (c.kind === "value" && !cellFilterBlocker(col)) setWhere(t.id, refineWhere(engine, t, before, col.name, [c.value], c.exclude ? "exclude" : "keep"));
    else appendCondition(t.id, cond);
  };
  const undo = () => {
    const last = steps[steps.length - 1];
    if (!last) return;
    setWhere(t.id, last.before);
    setSteps((s) => s.slice(0, -1));
  };
  const reset = () => (setWhere(t.id, origin), setSteps([]));

  return (
    <aside className="xp" aria-label={`Explore ${col.name}`}>
      <header className="xp-head">
        <Title col={col} busy={state.busy} onClose={onClose} />
        <Scope d={d} all={all} busy={state.busy} filtered={!!where} estimate={t.estimate} onReadAll={() => (prod ? setConfirming(scope) : setAll(true))} onSample={() => setAll(false)} />
        {prod && confirming === scope && !all && <ConfirmAll filtered={!!where} estimate={t.estimate} onYes={() => (setConfirming(null), setAll(true))} onNo={() => setConfirming(null)} />}
      </header>
      <div className={`xp-body${state.busy && d ? " busy" : ""}`}>
        {state.error ? (
          <div className="xp-msg bad">
            <b>{state.error.kind === "timeout" ? "The server did not answer in time." : state.error.message}</b>
            {state.error.kind === "timeout" && <span>{all ? " Read the first rows instead, or narrow the filter." : " Narrow the filter."}</span>}
            <button className="btn outline" onClick={() => (all ? setAll(false) : setAgain((n) => n + 1))}>
              {all ? "Read first rows" : "Try again"}
            </button>
          </div>
        ) : !d ? (
          <div className="xp-skel" aria-label="Loading">
            <i />
            <i />
            <i />
          </div>
        ) : (
          <Findings d={d} col={col} empty={where ? "No rows match the current filter." : "This table has no rows."} onPick={pick} />
        )}
      </div>
      {(steps.length > 0 || where !== origin) && (
        <Steps steps={steps.map((s) => ({ label: s.label, tip: s.cond }))} idle="The filter changed since exploring began." resetTip={origin ? `Back to: ${origin}` : "Back to the unfiltered table"} onUndo={undo} onReset={reset} />
      )}
    </aside>
  );
}

/**
 * Explore one column of a SQL result, over the rows already loaded and nothing else: no statement runs. `rows` are the
 * rows the result shows now (after the exploration filters), `total` how many the query returned, `capped` whether it
 * returned its limit and had more. The steps (exploration filters on the loaded rows) belong to the caller.
 */
export function ResultExplorer({ table, column, rows, total, capped, steps, onPick, onUndo, onReset, onClose }: { table: Table; column: string; rows: Row[]; total: number; capped: number | null; steps: string[]; onPick: (c: Choice) => void; onUndo: () => void; onReset: () => void; onClose: () => void }) {
  const col = table.columns.find((c) => c.name === column);
  const d = useMemo(() => (col ? exploreRows(col, rows) : null), [col, rows]);
  if (!col || !d) return null;
  const filtered = steps.length > 0;
  return (
    <aside className="xp" aria-label={`Explore ${col.name}`}>
      <header className="xp-head">
        <Title col={col} busy={false} onClose={onClose} />
        <div className="xp-scope">
          <span className="xp-badge loaded" data-tip="Worked out from the rows this query returned, in memory. No statement was run.">
            Loaded results
          </span>
          <span className="xp-scope-t" data-tip={`Worked out in ${took(d.ms)}`}>
            <b>{grouped(d.rows)}</b> {filtered ? <>of {grouped(total)} </> : ""}
            {d.rows === 1 && !filtered ? "row" : "rows"} analyzed
          </span>
        </div>
        <p className="xp-note">
          {capped != null ? `Only the first ${grouped(capped)} rows the query returned (it had more)` : "Only the rows this query returned"}
          {filtered ? ", narrowed by the steps below" : ""}. These figures describe this result, not the tables behind it.
        </p>
      </header>
      <div className="xp-body">
        <Findings d={d} col={col} empty={filtered ? "No loaded rows match these steps." : "The query returned no rows."} onPick={onPick} />
      </div>
      {filtered && <Steps steps={steps.map((label) => ({ label }))} resetTip="Back to every loaded row" onUndo={onUndo} onReset={onReset} />}
    </aside>
  );
}

function Title({ col, busy, onClose }: { col: Column; busy: boolean; onClose: () => void }) {
  return (
    <div className="xp-title">
      <KindIcon kind={col.kind} size={12} />
      <span className="xp-name mono">{col.name}</span>
      <span className="xp-type">{col.type}</span>
      {busy && <CircleNotch size={12} className="spin xp-spin" />}
      <button className="btn icon xp-x" onClick={onClose} aria-label="Close explorer" data-tip="Close">
        <X size={13} />
      </button>
    </div>
  );
}

/** The figures and charts for one exploration, whoever worked them out. Clicks become choices for the caller to apply. */
function Findings({ d, col, empty, onPick }: { d: Explored; col: Column; empty: string; onPick: (c: Choice) => void }) {
  if (d.rows === 0) return <div className="xp-msg">{empty}</div>;
  return (
    <>
      <Facts d={d} col={col} />
      {d.nulls === d.rows ? (
        <div className="xp-msg">Every row read is NULL here.</div>
      ) : (
        <>
          {(d.shape === "number" || d.shape === "time") && <Histogram d={d} onPick={(lo, hi) => onPick({ kind: "range", lo, hi })} />}
          {d.spread && <Spread d={d} onOutliers={() => d.spread?.lowFence != null && d.spread.highFence != null && onPick({ kind: "outliers", low: d.spread.lowFence, high: d.spread.highFence })} />}
          {/* A list where every value occurs once says nothing; for text it is worth saying so. */}
          {d.top.length > 0 && (d.top[0].n > 1 ? <TopValues d={d} col={col} onPick={(value, exclude) => onPick({ kind: "value", value, exclude })} /> : d.shape === "category" && <div className="xp-msg">Every value read occurs once: nothing repeats.</div>)}
          {d.shape === "json" && (
            <>
              <FreqList title="JSON types" items={d.jsonTypes} of={d.rows - d.nulls} tip="Click to keep rows of this type" onPick={(v) => v && onPick({ kind: "jsonType", type: v })} />
              {d.jsonKeys.length > 0 && <FreqList title="Top-level keys" items={d.jsonKeys} of={d.jsonTypes.find((x) => (x.value ?? "").toLowerCase() === "object")?.n ?? d.rows - d.nulls} mono tip="Click to keep rows that have this key" onPick={(k) => k && onPick({ kind: "jsonKey", key: k })} />}
            </>
          )}
          {d.shape === "opaque" && <div className="xp-msg">Values of this type are counted, not listed.</div>}
        </>
      )}
    </>
  );
}

function Steps({ steps, idle, resetTip, onUndo, onReset }: { steps: { label: string; tip?: string }[]; idle?: string; resetTip: string; onUndo: () => void; onReset: () => void }) {
  return (
    <footer className="xp-steps">
      <div className="xp-steps-list">
        {steps.length ? (
          steps.map((s, i) => (
            <span key={i} className="xp-step" data-tip={s.tip}>
              {s.label}
            </span>
          ))
        ) : (
          <span className="dim">{idle}</span>
        )}
      </div>
      <div className="xp-steps-acts">
        <button className="btn" disabled={!steps.length} onClick={onUndo} data-tip="Undo the last exploration step">
          <ArrowCounterClockwise size={12} /> Undo
        </button>
        <button className="btn" onClick={onReset} data-tip={resetTip}>
          Reset
        </button>
      </div>
    </footer>
  );
}

/** What the numbers below describe: the first matching rows in primary-key order, or every matching row. */
function Scope({ d, all, busy, filtered, estimate, onReadAll, onSample }: { d: Explored | null; all: boolean; busy: boolean; filtered: boolean; estimate: number | null; onReadAll: () => void; onSample: () => void }) {
  if (!d) return <div className="xp-scope">Reading…</div>;
  const order = d.sampleOrder.length ? d.sampleOrder.join(", ") : null;
  // A full read on its way: the button that asked for it is gone, so it cannot be asked for twice; Cancel stops it.
  if (all && busy)
    return (
      <div className="xp-scope">
        <span className="xp-badge exact">Exact</span>
        <span className="xp-scope-t">Reading every {filtered ? "matching " : ""}row…</span>
        <span className="grow" />
        <button className="link" onClick={onSample} data-tip="Stop the full read and go back to the first rows">
          Cancel
        </button>
      </div>
    );
  return (
    <>
      <div className="xp-scope">
        {d.sampled ? <span className="xp-badge sample">First {grouped(d.rows)}</span> : <span className="xp-badge exact" data-tip={`Every ${filtered ? "matching " : ""}row was read`}>Exact</span>}
        <span className="xp-scope-t" data-tip={`Read in ${took(d.ms)}`}>
          {d.sampled ? "" : "all "}
          <b>{grouped(d.rows)}</b>{filtered ? " matching" : ""}{plural(d.rows, "row").slice(grouped(d.rows).length)}
          {d.sampled && !filtered && estimate != null && estimate > d.rows && <span className="dim"> of ≈{count(estimate)}</span>}
        </span>
        <span className="grow" />
        {d.sampled ? (
          <button className="link" disabled={busy} onClick={onReadAll} data-tip="Read every matching row instead of the first ones">
            Read all
          </button>
        ) : all ? (
          <button className="link" onClick={onSample}>
            Read first rows
          </button>
        ) : null}
      </div>
      {d.sampled && (
        <p className="xp-note">
          The first {grouped(d.rows)} {filtered ? "matching " : ""}rows {order ? <>in primary-key order ({order})</> : "the server returned"}, not a representative sample: counts and shares describe these rows only.
        </p>
      )}
    </>
  );
}

/** Production: a full read is asked for twice. What is known about its size is said; nothing is counted to say it. */
function ConfirmAll({ filtered, estimate, onYes, onNo }: { filtered: boolean; estimate: number | null; onYes: () => void; onNo: () => void }) {
  return (
    <div className="xp-confirm" role="alertdialog" aria-label={`Read every ${filtered ? "matching " : ""}row on Production?`} onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), onNo())}>
      <b>Read every {filtered ? "matching " : ""}row on Production?</b>
      <p>
        This may scan the entire {filtered ? "matching dataset" : "table"} instead of its first rows, and can slow the database for everyone using it. It stops after Production's 30-second limit, and you can cancel it.
      </p>
      <p className="dim">
        {!filtered && estimate != null
          ? `About ${plural(estimate, "row")}, by the server's planner estimate.`
          : filtered
            ? "How many rows match is not known: nothing was counted."
            : "The table's size is not known: nothing was counted."}
      </p>
      <div className="xp-confirm-acts">
        <button className="btn" onClick={onNo} autoFocus>
          Keep the first rows
        </button>
        <button className="btn primary xp-go" onClick={onYes}>
          Read all rows
        </button>
      </div>
    </div>
  );
}

function Fact({ label, children, tip }: { label: string; children: ReactNode; tip?: string }) {
  return (
    <div className="xp-fact" data-tip={tip}>
      <span className="xp-fl">{label}</span>
      <span className="xp-fv">{children}</span>
    </div>
  );
}

const shortVal = (v: string | null) => (v == null ? <Null /> : <span className="trunc">{v}</span>);

function Facts({ d, col }: { d: Explored; col: Column }) {
  const present = d.rows - d.nulls;
  return (
    // Two facts side by side, four as a square, five as three over two.
    <section className="xp-facts" style={{ gridTemplateColumns: `repeat(${{ number: 3, time: 2 }[d.shape as string] ?? 2}, minmax(0, 1fr))` }}>
      <Fact label="NULL" tip={`${grouped(d.nulls)} of ${plural(d.rows, "row")} read`}>
        {grouped(d.nulls)} <span className="dim">{pctText(d.nulls, d.rows)}</span>
      </Fact>
      <Fact label="Distinct" tip={`Distinct values among the ${plural(present, "non-NULL value")} read`}>
        {grouped(d.distinct)} {present > 0 && d.distinct === present && <span className="dim">all unique</span>}
      </Fact>
      {d.shape === "number" && (
        <>
          <Fact label="Min">{shortVal(d.min)}</Fact>
          <Fact label="Max">{shortVal(d.max)}</Fact>
          <Fact label="Mean" tip={d.avg ?? undefined}>
            {d.avg == null ? <Null /> : <span className="trunc">{meanText(d.avg, col)}</span>}
          </Fact>
        </>
      )}
      {d.shape === "time" && (
        <>
          <Fact label="Earliest">{shortVal(d.min)}</Fact>
          <Fact label="Latest">{shortVal(d.max)}</Fact>
        </>
      )}
    </section>
  );
}

/** A mean to a sensible number of places: whole numbers' means to 2, others to 4 at most. */
function meanText(avg: string, col: Column) {
  const n = Number(avg);
  if (!Number.isFinite(n)) return avg;
  return n.toLocaleString("en-US", { maximumFractionDigits: col.kind === "int" ? 2 : 4 });
}

function Histogram({ d, onPick }: { d: Explored; onPick: (lo: string, hi: string) => void }) {
  const max = Math.max(...d.bins.map((b) => b.n), 1);
  const of = d.rows - d.nulls;
  return (
    <section className="xp-sec">
      <div className="xp-h">
        Distribution <span className="xp-hn">{d.bins.length === 1 ? "one value" : `${d.bins.length} buckets`}</span>
      </div>
      <div className="xp-hist" role="list">
        {d.bins.map((b, i) => (
          <button key={i} role="listitem" style={{ height: `${8 + (b.n / max) * 92}%` }} data-tip={`${b.lo === b.hi ? b.lo : `${b.lo} – ${b.hi}`}\n${plural(b.n, "row")} · ${pctText(b.n, of)}\nClick to filter to this range`} onClick={() => onPick(b.lo, b.hi)} aria-label={`${b.lo === b.hi ? b.lo : `${b.lo} to ${b.hi}`}: ${plural(b.n, "row")}`} />
        ))}
      </div>
      <div className="xp-axis mono">
        <span className="trunc">{d.bins[0]?.lo}</span>
        <span className="trunc">{d.bins[d.bins.length - 1]?.hi}</span>
      </div>
    </section>
  );
}

function Spread({ d, onOutliers }: { d: Explored; onOutliers: () => void }) {
  const s = d.spread!;
  // A quartile NTILE left empty (fewer than four values) is NULL, not 0: no box is drawn then.
  const [lo, hi, q1, med, q3] = [d.min, d.max, s.q1, s.median, s.q3].map((v) => (v == null ? NaN : Number(v)));
  if (![lo, hi, q1, med, q3].every(Number.isFinite)) return null;
  const at = (v: number) => (hi === lo ? 50 : ((v - lo) / (hi - lo)) * 100);
  return (
    <section className="xp-sec">
      <div className="xp-h">
        Spread <span className="xp-hn">quartiles by rank</span>
      </div>
      <div className="xp-box" aria-hidden="true">
        <i className="xp-whisker" />
        <i className="xp-iqr" style={{ left: `${at(q1)}%`, width: `${Math.max(0.5, at(q3) - at(q1))}%` }} />
        <i className="xp-med" style={{ left: `${at(med)}%` }} />
      </div>
      <div className="xp-quart mono">
        <span>
          <em>Q1</em> {s.q1}
        </span>
        <span>
          <em>median</em> {s.median}
        </span>
        <span>
          <em>Q3</em> {s.q3}
        </span>
      </div>
      {s.outliers > 0 ? (
        <button className="xp-out" onClick={onOutliers} data-tip={`Below ${s.lowFence} or above ${s.highFence} (1.5 × IQR)\nClick to filter to them`}>
          <b>{grouped(s.outliers)}</b>{plural(s.outliers, "outlier").slice(grouped(s.outliers).length)} · {pctText(s.outliers, d.rows - d.nulls)}
        </button>
      ) : (
        <div className="xp-out none">No outliers beyond 1.5 × IQR</div>
      )}
    </section>
  );
}

function TopValues({ d, col, onPick }: { d: Explored; col: Column; onPick: (v: string | null, exclude: boolean) => void }) {
  const shown = d.top.reduce((s, f) => s + f.n, 0);
  const other = d.rows - d.nulls - shown;
  const max = Math.max(...d.top.map((f) => f.n), d.nulls, 1);
  // Statuses keep the colours the grid gives them; other values share one ink.
  const fill = (v: string | undefined) => (v && col.kind === "enum" ? ({ good: "var(--good)", warn: "var(--warn)", bad: "var(--bad)" } as Record<string, string>)[tone(v)] : undefined);
  const row = (key: string, label: ReactNode, n: number, pick?: (exclude: boolean) => void, tip?: string, value?: string) => (
    <button key={key} className={`xp-row${pick ? "" : " static"}`} disabled={!pick} onClick={(e) => pick?.(e.altKey)} data-tip={pick ? `${tip ?? ""}${tip ? "\n" : ""}Click to keep · ⌥-click to exclude` : tip}>
      <span className="xp-rl">{label}</span>
      <span className="xp-bar">
        <i style={{ width: `${Math.max(1.5, (n / max) * 100)}%`, background: fill(value) }} />
      </span>
      <span className="xp-rn mono">{grouped(n)}</span>
      <span className="xp-rp mono">{pctText(n, d.rows)}</span>
    </button>
  );
  return (
    <section className="xp-sec">
      <div className="xp-h">
        {col.kind === "bool" ? "Values" : "Top values"} <span className="xp-hn">{d.distinct > d.top.length ? `${d.top.length} of ${grouped(d.distinct)}` : `${d.top.length}`}</span>
      </div>
      <div className="xp-rows">
        {d.top.map((f, i) =>
          row(
            `v${i}`,
            <span className="trunc" dir="auto">
              {f.value === "" ? <span className="dim">(empty string)</span> : f.value}
            </span>,
            f.n,
            (x) => onPick(f.value, x),
            f.value ?? undefined,
            f.value ?? undefined,
          ),
        )}
        {d.nulls > 0 && row("null", <Null />, d.nulls, (x) => onPick(null, x))}
        {other > 0 && row("other", <span className="dim">Other values</span>, other, undefined, plural(d.distinct - d.top.length, "other distinct value"))}
      </div>
    </section>
  );
}

function FreqList({ title, items, of, mono, tip, onPick }: { title: string; items: Freq[]; of: number; mono?: boolean; tip: string; onPick: (v: string | null) => void }) {
  const max = Math.max(...items.map((f) => f.n), 1);
  return (
    <section className="xp-sec">
      <div className="xp-h">
        {title} <span className="xp-hn">{items.length}</span>
      </div>
      <div className="xp-rows">
        {items.map((f, i) => (
          <button key={i} className="xp-row" onClick={() => onPick(f.value)} data-tip={`${f.value}\n${tip}`}>
            <span className={`xp-rl${mono ? " mono" : ""}`}>
              <span className="trunc">{f.value}</span>
            </span>
            <span className="xp-bar">
              <i style={{ width: `${Math.max(1.5, (f.n / max) * 100)}%` }} />
            </span>
            <span className="xp-rn mono">{grouped(f.n)}</span>
            <span className="xp-rp mono">{pctText(f.n, of)}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
