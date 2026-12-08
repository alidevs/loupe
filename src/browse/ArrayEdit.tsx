// The PostgreSQL array editor inside the cell editor: the elements as a list, one control each by the element type,
// or the server's array syntax as text for shapes a list cannot hold (several dimensions, bounds of its own).
// What it holds is the editor's draft: in list mode a JSON array of element texts and nulls, which the backend binds
// as one parameter and the server casts element by element; in text mode the array syntax itself.
import { useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Prohibit, X } from "@phosphor-icons/react";
import type { Column } from "../data/model";
import { listOf, literalOf, parseLiteral, type Elem } from "../lib/pgarray";
import { plural } from "../lib/format";
import { HlArea, lexPgArray } from "../ui/Syntax";
import { temporalOf, type Temporal } from "./temporal";

export interface ArrayDraft {
  text: string;
  isNull: boolean;
  /** The text is array syntax ({a,b}) rather than the list of elements. */
  literal?: boolean;
}

/** The element type as the catalog spells it: `character varying(8)[]` → `character varying(8)`. */
export const elemType = (col: Column) => col.type.replace(/(\[\])+$/, "");

/** A loaded value as a draft: a list when it can be one, else its array syntax. */
export function arrayDraft(v: unknown): ArrayDraft {
  if (v === null || v === undefined) return { text: "[]", isNull: true };
  const list = listOf(v);
  return list ? { text: JSON.stringify(list), isNull: false } : { text: literalOf(v), isNull: false, literal: true };
}

const items = (d: ArrayDraft): Elem[] => {
  try {
    const v = JSON.parse(d.text);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/** The value a draft stands for, comparable across modes: bounds and nested elements as text. */
function canon(d: ArrayDraft): string {
  if (d.isNull) return "null";
  if (!d.literal) return JSON.stringify(["", items(d)]);
  const p = parseLiteral(d.text);
  return "error" in p ? `text:${d.text}` : JSON.stringify([p.bounds.replace(/\s/g, ""), p.value]);
}
export const sameArray = (orig: unknown, d: ArrayDraft) => canon(arrayDraft(orig)) === canon(d);

const UUID = /^\{?[0-9a-f]{8}-?([0-9a-f]{4}-?){3}[0-9a-f]{12}\}?$/i;

/** Why one element cannot be saved, or null. The server checks again; this only catches the obvious early. */
function elemProblem(col: Column, tmp: Temporal | null, v: Elem): string | null {
  if (v === null) return null;
  switch (col.elem) {
    case "int":
      return /^\s*[+-]?\d+\s*$/.test(v) ? null : "use a whole number";
    case "num":
      return /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(v) || /^\s*[+-]?(nan|infinity)\s*$/i.test(v) ? null : "use a number such as 12.50";
    case "bool":
      return v === "true" || v === "false" ? null : "choose true or false";
    case "uuid":
      return UUID.test(v.trim()) ? null : "use a UUID";
    case "enum":
      return !col.values?.length || col.values.includes(v) ? null : "choose one of the listed values";
  }
  return tmp && !tmp.ok(v) ? `use ${tmp.hint}` : null;
}

/** Why the draft cannot be staged yet, or null. */
export function arrayProblem(col: Column, engine: string, d: ArrayDraft): string | null {
  if (d.isNull) return null;
  if (d.literal) {
    const p = parseLiteral(d.text);
    return "error" in p ? p.error : null;
  }
  const tmp = temporalOf(engine, elemType(col));
  const xs = items(d);
  for (let i = 0; i < xs.length; i++) {
    const why = elemProblem(col, tmp, xs[i]);
    if (why) return `Element ${i + 1}: ${why}`;
  }
  return null;
}

const PAGE = 200;
const plain = { spellCheck: false, autoCorrect: "off", autoCapitalize: "off", autoComplete: "off" } as const;

export function ArrayControl({ col, engine, d, set }: { col: Column; engine: string; d: ArrayDraft; set: (d: ArrayDraft) => void }) {
  const tmp = useMemo(() => temporalOf(engine, elemType(col)), [engine, col]);
  const xs = useMemo(() => (d.literal ? [] : items(d)), [d.text, d.literal]);
  // Stable row keys, so a moved element keeps its field (and its focus).
  const ids = useRef<number[]>([]);
  const nextId = useRef(0);
  while (ids.current.length < xs.length) ids.current.push(nextId.current++);
  ids.current.length = xs.length;
  const [shown, setShown] = useState(PAGE);
  const parsed = useMemo(() => (d.literal ? parseLiteral(d.text) : null), [d.text, d.literal]);
  // Text goes back to a list only when a list can hold it.
  const asList = parsed && !("error" in parsed) && !parsed.bounds && parsed.dims === 1 && !parsed.value.some(Array.isArray) ? (parsed.value as Elem[]) : null;
  const kindLabel = col.elem === "int" || col.elem === "num" ? "num" : col.elem === "bool" ? "bool" : "str";
  const values = col.elem === "enum" ? (col.values ?? []) : null;
  const root = useRef<HTMLDivElement>(null);
  const write = (next: Elem[]) => set({ text: JSON.stringify(next), isNull: false });
  const focusAt = (i: number) => requestAnimationFrame(() => (root.current?.querySelector<HTMLElement>(`[data-i="${i}"] .ae-in`) ?? root.current?.querySelector<HTMLElement>("[data-autofocus]"))?.focus());
  const edit = (i: number, v: Elem) => write(xs.map((x, k) => (k === i ? v : x)));
  const insert = (at: number) => {
    ids.current.splice(at, 0, nextId.current++);
    write([...xs.slice(0, at), values?.[0] ?? (col.elem === "bool" ? "true" : ""), ...xs.slice(at)]);
    if (at >= shown) setShown(at + 1);
    focusAt(at);
  };
  const remove = (i: number) => {
    ids.current.splice(i, 1);
    write(xs.filter((_, k) => k !== i));
    focusAt(Math.min(i, xs.length - 2));
  };
  const move = (i: number, by: -1 | 1) => {
    const j = i + by;
    if (j < 0 || j >= xs.length) return;
    const next = [...xs];
    [next[i], next[j]] = [next[j], next[i]];
    [ids.current[i], ids.current[j]] = [ids.current[j], ids.current[i]];
    write(next);
    focusAt(j);
  };
  const nullAt = (i: number) => edit(i, xs[i] === null ? (values?.[0] ?? (col.elem === "bool" ? "true" : "")) : null);

  const onKey = (i: number) => (e: React.KeyboardEvent<HTMLElement>) => {
    const mod = e.metaKey || e.ctrlKey;
    const own = (f: () => void) => (e.preventDefault(), e.stopPropagation(), f());
    if (e.key === "Enter" && e.shiftKey && !mod) return own(() => insert(i + 1));
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && e.altKey) return own(() => move(i, e.key === "ArrowUp" ? -1 : 1));
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !mod && !e.shiftKey && e.currentTarget.tagName !== "SELECT") return own(() => focusAt(Math.max(0, Math.min(xs.length - 1, i + (e.key === "ArrowUp" ? -1 : 1)))));
    if (e.key === "Backspace" && mod && e.shiftKey) return own(() => nullAt(i));
    if (e.key === "Backspace" && mod) return own(() => remove(i));
  };

  const toText = () => set({ text: literalOf(xs), isNull: d.isNull, literal: true });
  const toList = () => asList && set({ text: JSON.stringify(asList), isNull: d.isNull });
  const label = d.isNull
    ? "NULL"
    : !d.literal
      ? xs.length === 0
        ? "Empty array"
        : plural(xs.length, "element")
      : parsed && !("error" in parsed) && parsed.dims > 1
        ? `${parsed.dims} dimensions, as array syntax`
        : parsed && !("error" in parsed) && parsed.bounds
          ? "Own bounds, as array syntax"
          : "Array syntax";

  const field = (x: Elem, i: number) => {
    const common = { className: "ae-in", "data-autofocus": i === 0 ? "" : undefined, "aria-label": `${col.name}, element ${i + 1}`, onKeyDown: onKey(i) };
    if (col.elem === "bool")
      return (
        <button type="button" {...common} className={`ae-in ae-bool tk-bool${x === null ? " nulled" : ""}`} role="switch" aria-checked={x === "true"} onClick={() => edit(i, x === "true" ? "false" : "true")}>
          {x === null ? "" : x}
        </button>
      );
    if (values)
      return (
        <select {...common} className={`ae-in ae-sel tk-str${x === null ? " nulled" : ""}`} value={x ?? ""} onChange={(e) => edit(i, e.target.value)}>
          {x === null && <option value="" />}
          {x !== null && !values.includes(x) && <option value={x}>{x}</option>}
          {values.map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </select>
      );
    return (
      <input
        {...common}
        {...plain}
        type="text"
        className={`ae-in tk-${kindLabel}${x === null ? " nulled" : ""}`}
        value={x ?? ""}
        placeholder={x === null ? "" : tmp ? tmp.hint : col.elem === "uuid" ? "00000000-0000-0000-0000-000000000000" : "empty string"}
        onChange={(e) => edit(i, e.target.value)}
      />
    );
  };

  return (
    <div ref={root} className={`ae${d.isNull ? " nulled" : ""}`}>
      <div className="ae-bar">
        <span className="ae-count">{label}</span>
        <span className="ed-spacer" />
        {!d.literal && (
          <button type="button" className="ae-act" onClick={() => insert(xs.length)} data-tip="Add an element at the end">
            <Plus size={12} weight="bold" /> Add
          </button>
        )}
        <button type="button" className="ae-act" disabled={!d.isNull && !d.literal && xs.length === 0} onClick={() => (set({ text: "[]", isNull: false }), focusAt(0))} data-tip="Save an empty array, {}">
          Empty <span className="tk-p mono">{"{}"}</span>
        </button>
        <div className="ae-seg" role="radiogroup" aria-label="Edit as">
          <button type="button" role="radio" aria-checked={!d.literal} className={!d.literal ? "on" : ""} disabled={!!d.literal && !asList} onClick={toList} data-tip={d.literal && !asList ? "Several dimensions or bounds of its own: edited as text" : undefined}>
            List
          </button>
          <button type="button" role="radio" aria-checked={!!d.literal} className={d.literal ? "on" : ""} onClick={() => !d.literal && toText()}>
            Text
          </button>
        </div>
      </div>
      {d.literal ? (
        <div className="ed-field">
          <HlArea
            className={`ed-in ed-area mono ae-text${parsed && "error" in parsed ? " bad" : ""}`}
            data-autofocus=""
            rows={Math.min(12, Math.max(3, d.text.split("\n").length + 1))}
            value={d.isNull ? "" : d.text}
            lex={(s) => lexPgArray(s, col.elem)}
            aria-label={`${col.name}, array syntax`}
            {...plain}
            onChange={(e) => set({ text: e.target.value, isNull: false, literal: true })}
          />
          {d.isNull && <span className="v-null ed-nulltok">NULL</span>}
        </div>
      ) : xs.length === 0 ? (
        <div className="ae-empty">
          {d.isNull ? <span className="v-null">NULL</span> : <span className="tk-p mono">{"{}"}</span>}
          <span>{d.isNull ? "The whole value is NULL." : "No elements."}</span>
          <button type="button" className="ae-act" data-autofocus="" onClick={() => insert(0)}>
            <Plus size={12} weight="bold" /> Add element
          </button>
        </div>
      ) : (
        <ol className="ae-list" aria-label={`${col.name} elements`}>
          {xs.slice(0, shown).map((x, i) => {
            const why = elemProblem(col, tmp, x);
            return (
              <li key={ids.current[i]} data-i={i} className={`ae-row${why ? " bad" : ""}`}>
                <span className="ae-idx">{i + 1}</span>
                <span className="ae-cell">
                  {field(x, i)}
                  {/* The grid's NULL badge: SQL NULL, never to be read as the text "NULL" in the row above. */}
                  {x === null && <span className="v-null ae-nulltok">NULL</span>}
                </span>
                <span className="ae-acts">
                  <button type="button" tabIndex={-1} className={x === null ? "on" : ""} aria-label={x === null ? `Give element ${i + 1} a value` : `Make element ${i + 1} NULL`} data-tip={x === null ? "Give it a value  ⌘⇧⌫" : "Make this element NULL  ⌘⇧⌫"} onClick={() => nullAt(i)}>
                    <Prohibit size={12} />
                  </button>
                  <button type="button" tabIndex={-1} aria-label={`Move element ${i + 1} up`} data-tip="Move up  ⌥↑" disabled={i === 0} onClick={() => move(i, -1)}>
                    <ArrowUp size={12} />
                  </button>
                  <button type="button" tabIndex={-1} aria-label={`Move element ${i + 1} down`} data-tip="Move down  ⌥↓" disabled={i === xs.length - 1} onClick={() => move(i, 1)}>
                    <ArrowDown size={12} />
                  </button>
                  <button type="button" tabIndex={-1} aria-label={`Remove element ${i + 1}`} data-tip="Remove  ⌘⌫" onClick={() => remove(i)}>
                    <X size={12} />
                  </button>
                </span>
              </li>
            );
          })}
          {xs.length > shown && (
            <li className="ae-more">
              <button type="button" className="ae-act" onClick={() => setShown(xs.length)}>
                Show all {plural(xs.length, "element")}
              </button>
            </li>
          )}
        </ol>
      )}
    </div>
  );
}
