// The filter bar: one compact control per variable. Dropdowns from SQL load their options on the server, bounded,
// with the typed search bound like any other value; a search waits for a pause in typing and replaces the one before.
import { useEffect, useMemo, useRef, useState } from "react";
import { CaretDown, Check, CircleNotch, X } from "@phosphor-icons/react";
import type { DashParam, DbError, Engine, Value } from "../data/api";
import { Popover, usePop } from "../ui/Popover";
import type { DashVar } from "./model";
import { CANCELLED, type Runner } from "./run";
import { andList, bind, idleText, PRESETS, rangeDays, rangeLabel, refs, unknownText, type Idle, type Values } from "./vars";
import { OptionList, SearchBox, type Option } from "../ui/Options";

/** Labels already seen for dropdown values, so a chosen value reads as its label everywhere. */
export type Labels = Record<string, Record<string, string>>;

interface Ctx {
  vars: DashVar[];
  values: Values;
  engine: Engine;
  runner: Runner | null;
  /** Why nothing runs while `runner` is null: no connection, Production waiting for Run queries, or another database. */
  idle: Idle | null;
  /** Dropdowns from SQL load only once opened (Production: nothing runs that the user did not ask for). */
  live: boolean;
  labels: Labels;
  learn: (name: string, opts: Option[]) => void;
}

const optText = (v: Value | undefined) => (v == null ? "" : typeof v === "string" ? v : JSON.stringify(v));

/** value / label columns by name; a single column is both. */
function toOptions(columns: { name: string }[], rows: Value[][]): Option[] {
  const vi = Math.max(0, columns.findIndex((c) => c.name.toLowerCase() === "value"));
  const li = columns.findIndex((c) => c.name.toLowerCase() === "label");
  return rows.map((r) => ({ value: optText(r[vi]), label: optText(r[li >= 0 ? li : vi]) || "(empty)" }));
}

export function FilterBar({ ctx, set, edit, onEditVars }: { ctx: Ctx; set: (name: string, v: string | null) => void; edit: boolean; onEditVars: () => void }) {
  if (!ctx.vars.length && !edit) return null;
  return (
    <div className="df" role="group" aria-label="Variables">
      {ctx.vars.map((v) => (
        <label key={v.id} className={`df-v${ctx.values[v.name] == null && v.required ? " need" : ""}`}>
          <span className="df-l">{v.label || v.name}</span>
          <Control v={v} ctx={ctx} value={ctx.values[v.name] ?? null} set={(x) => set(v.name, x)} />
        </label>
      ))}
      {edit && (
        <button className="btn df-add" onClick={onEditVars}>
          {ctx.vars.length ? "Variables…" : "Add variable…"}
        </button>
      )}
    </div>
  );
}

function Control({ v, ctx, value, set }: { v: DashVar; ctx: Ctx; value: string | null; set: (v: string | null) => void }) {
  switch (v.type) {
    case "boolean":
      return (
        <div className="seg dseg" role="radiogroup" aria-label={v.label}>
          {([...(v.required ? [] : [[null, "Any"]]), ["true", "Yes"], ["false", "No"]] as [string | null, string][]).map(([x, l]) => (
            <button key={l} type="button" className={value === x ? "on" : ""} onClick={() => set(x)} role="radio" aria-checked={value === x}>
              {l}
            </button>
          ))}
        </div>
      );
    case "date":
      return <input className="df-in date" type="date" value={value ?? ""} onChange={(e) => set(e.target.value || null)} aria-label={v.label} />;
    case "daterange":
      return <RangePick v={v} value={value} set={set} />;
    case "select":
      return <Pick v={v} value={value} set={set} options={v.options ?? []} />;
    case "query":
      return <QueryPick v={v} ctx={ctx} value={value} set={set} />;
    default:
      return <TextIn v={v} value={value} set={set} />;
  }
}

/** Text and numbers apply on ↵ or when the field is left, never on every keystroke. */
function TextIn({ v, value, set }: { v: DashVar; value: string | null; set: (v: string | null) => void }) {
  const [text, setText] = useState(value ?? "");
  useEffect(() => setText(value ?? ""), [value]);
  const num = v.type === "number";
  const bad = num && text.trim() !== "" && !/^-?\d+(\.\d+)?$/.test(text.trim());
  const apply = () => !bad && set(text.trim() === "" ? null : num ? text.trim() : text);
  return (
    <span className={`df-in${bad ? " bad" : ""}${num ? " num" : ""}`}>
      <input
        value={text}
        inputMode={num ? "decimal" : undefined}
        placeholder={v.required ? "Required" : "Any"}
        onChange={(e) => setText(e.target.value)}
        onBlur={apply}
        onKeyDown={(e) => {
          if (e.key === "Enter") apply();
          if (e.key === "Escape") setText(value ?? "");
        }}
        aria-label={v.label}
        aria-invalid={bad}
      />
      {value != null && !v.required && (
        <button type="button" className="df-x" onClick={() => set(null)} aria-label={`Clear ${v.label}`}>
          <X size={10} weight="bold" />
        </button>
      )}
    </span>
  );
}

function Trigger({ text, empty, open, onClick, label }: { text: string; empty: boolean; open: boolean; onClick: (e: React.MouseEvent<HTMLElement>) => void; label: string }) {
  return (
    <button type="button" className={`df-pick${empty ? " empty" : ""}${open ? " open" : ""}`} onClick={onClick} aria-haspopup="listbox" aria-label={`${label}: ${text}`}>
      <span className="df-t trunc" dir="auto">
        {text}
      </span>
      <CaretDown size={10} weight="bold" />
    </button>
  );
}

function RangePick({ v, value, set }: { v: DashVar; value: string | null; set: (v: string | null) => void }) {
  const pop = usePop();
  const cur = value ? rangeDays(value) : null;
  const [from, setFrom] = useState(cur?.[0] ?? "");
  const [to, setTo] = useState(cur?.[1] ?? "");
  return (
    <>
      <Trigger text={value ? rangeLabel(value) : v.required ? "Choose a period" : "Any time"} empty={!value} open={!!pop.at} onClick={pop.open} label={v.label} />
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} width={248}>
          {!v.required && (
            <button className={`item${!value ? " hot" : ""}`} onClick={() => (set(null), pop.close())}>
              <span className="grow">Any time</span>
            </button>
          )}
          {PRESETS.map((p) => (
            <button key={p.id} className="item" onClick={() => (set(p.id), pop.close())}>
              <span className="grow">{p.label}</span>
              {value === p.id && <Check size={12} weight="bold" color="var(--accent-mark)" />}
            </button>
          ))}
          <hr />
          <div className="df-custom">
            <span className="label">Custom</span>
            <input className="df-in date" type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="First day" />
            <input className="df-in date" type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="Last day" />
            <button className="btn primary" disabled={!from || !to} onClick={() => (set(`${from}..${to}`), pop.close())}>
              Apply
            </button>
          </div>
        </Popover>
      )}
    </>
  );
}

function Pick({ v, value, set, options }: { v: DashVar; value: string | null; set: (v: string | null) => void; options: Option[] }) {
  const pop = usePop();
  const [q, setQ] = useState("");
  const label = options.find((o) => o.value === value)?.label ?? value;
  return (
    <>
      <Trigger text={label ?? (v.required ? "Choose…" : "Any")} empty={value == null} open={!!pop.at} onClick={(e) => (setQ(""), pop.open(e))} label={v.label} />
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} className="df-pop">
          {options.length > 8 && <SearchBox value={q} onChange={setQ} />}
          <OptionList opts={options} value={value} filter={q} any={!v.required} choose={(x) => (set(x), pop.close())} />
        </Popover>
      )}
    </>
  );
}

/** Debounce: the search runs once typing pauses, not on every key. */
const PAUSE = 260;

function QueryPick({ v, ctx, value, set }: { v: DashVar; ctx: Ctx; value: string | null; set: (v: string | null) => void }) {
  const pop = usePop();
  const sql = v.sql ?? "";
  const searchable = useMemo(() => refs(sql, ctx.engine).includes("search"), [sql, ctx.engine]);
  const [q, setQ] = useState("");
  const [typed, setTyped] = useState("");
  const [state, setState] = useState<{ opts: Option[]; truncated: boolean; error: DbError | null; busy: boolean; ran: boolean }>({ opts: [], truncated: false, error: null, busy: false, ran: false });
  const extra: DashParam[] = searchable ? [{ name: "search", kind: "text", value: typed }] : [];
  const bound = bind(ctx.vars, ctx.values, sql, ctx.engine, extra);
  // Options depend on the variables the query uses: their values are part of what is asked.
  const deps = JSON.stringify(bound.params);
  const owner = `opt:${v.id}`;

  useEffect(() => {
    const t = window.setTimeout(() => setTyped(q), PAUSE);
    return () => window.clearTimeout(t);
  }, [q]);

  // A chosen value whose label is not known yet (a default, or one kept from earlier) loads the choices once, so the
  // control shows the label rather than the value; a searchable list loads its first page, as when it opens.
  const wanted = !!pop.at || (ctx.live && value != null && !ctx.labels[v.name]?.[value]);
  useEffect(() => {
    if (!wanted || !ctx.runner || !sql.trim() || bound.missing.length || bound.unknown.length) return;
    let gone = false;
    setState((s) => ({ ...s, busy: true, error: null }));
    ctx.runner
      .run(owner, { sql, params: bound.params, purpose: "options", limit: v.maxOptions ?? null })
      .then(({ result }) => {
        if (gone) return;
        const opts = toOptions(result.columns, result.rows);
        ctx.learn(v.name, opts);
        setState({ opts, truncated: result.truncated, error: null, busy: false, ran: true });
      })
      // A cancelled load is not an answer: it leaves nothing pending, and the next opening asks again.
      .catch((e: DbError) => !gone && setState((s) => (e === CANCELLED ? { ...s, busy: false } : { ...s, busy: false, ran: true, error: e })));
    return () => {
      gone = true;
    };
  }, [wanted, !!pop.at, deps, sql, ctx.runner]);

  // Closing the list stops a search still running (only a close: a label loading before the list was ever opened goes on).
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !pop.at) ctx.runner?.cancel(owner);
    wasOpen.current = !!pop.at;
  }, [pop.at]);

  const label = value == null ? null : (ctx.labels[v.name]?.[value] ?? value);
  const blockedBy = bound.missing.map((m) => m.label || m.name);
  const ready = !!ctx.runner && !blockedBy.length && !bound.unknown.length && !state.error && !(state.busy && !state.ran);
  return (
    <>
      <Trigger text={label ?? (v.required ? "Choose…" : "Any")} empty={value == null} open={!!pop.at} onClick={(e) => (setQ(""), setTyped(""), pop.open(e))} label={v.label} />
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} className="df-pop">
          {(searchable || state.opts.length > 8) && <SearchBox value={q} onChange={setQ} busy={state.busy && state.ran} />}
          <OptionList opts={ready ? state.opts : []} value={value} filter={searchable ? "" : q} any={!v.required} choose={(x) => (set(x), pop.close())}>
            {!ctx.runner ? (
              <div className="df-msg">{idleText(ctx.idle, "load the choices")}</div>
            ) : blockedBy.length ? (
              <div className="df-msg">Set {andList(blockedBy)} first.</div>
            ) : bound.unknown.length ? (
              <div className="df-msg bad">{unknownText(bound.unknown[0])}</div>
            ) : state.error ? (
              <div className="df-msg bad">{state.error.message}</div>
            ) : state.busy && !state.ran ? (
              <div className="df-msg">
                <CircleNotch size={12} className="spin" /> Loading…
              </div>
            ) : state.truncated ? (
              <div className="df-msg small">{searchable ? "More choices match: type to narrow the list." : `The first ${state.opts.length.toLocaleString("en-US")} choices.`}</div>
            ) : undefined}
          </OptionList>
        </Popover>
      )}
    </>
  );
}
