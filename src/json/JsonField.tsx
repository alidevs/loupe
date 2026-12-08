import { createContext, useContext, useDeferredValue, useMemo, useRef, useState } from "react";
import { ArrowRight, ArrowsOutSimple, BracketsCurly, CaretRight, DotsThree, MagnifyingGlass, X } from "@phosphor-icons/react";
import { KEY, type Column, type Row, type Table } from "../data/model";
import { copy, useDb, useStore, type DocRef } from "../store";
import { bytes, grouped } from "../lib/format";
import { getAt, isContainer, jsonPath, search, semOf, size, sqlPath, stats, tabular, valueCondition, type Path } from "../lib/json";
import { Peek, Scalar } from "../ui/Value";
import { Popover } from "../ui/Popover";
import { openJson } from "./doc";
import { ComparePicker } from "./Diff";
import { filterRows, highlight, itemLabel, pkey } from "./lab";
import "../styles/json.css";

/* A JSON column in the record inspector: nested objects as sections that open and close, arrays of records as a small
   table, lists of plain values as chips. Rendering is capped everywhere so a huge document never becomes a huge page. */

const CHILDREN = 60; // keys or items shown before "Show more"
const ROWS = 50; // mini-table rows per step
const CHIPS = 40;
const LONG = 160; // longer strings are clamped to a few lines until clicked
const TEXT = 2000; // never put more than this of one string into the page
const HITS = 400;

interface Mem {
  path: Path;
  open: Record<string, boolean>; // sections the person opened or closed; the rest follow the defaults
}
/** Where each column was left (drill path, opened sections), so moving between rows keeps the view. */
const memory = new Map<string, Mem>();

interface FieldState {
  q: string; // lowercase search needle, "" when not searching
  show: Set<string> | null; // while searching: every path that leads to a match
  hit: Set<string> | null; // while searching: the matches themselves
  isOpen: (p: Path, dflt: boolean) => boolean;
  toggle: (p: Path, dflt: boolean) => void;
  drill: (p: Path) => void;
  menu: (p: Path, e: { currentTarget: Element }) => void;
}
const FieldCtx = createContext<FieldState>(null!);
const useField = () => useContext(FieldCtx);

const isScalar = (v: unknown) => !isContainer(v);

/** The deepest part of a remembered path that this document still has and that is still a container. */
function reachable(v: unknown, p: Path): Path {
  let cur = v;
  let n = 0;
  for (const s of p) {
    cur = isScalar(cur) ? undefined : (cur as Record<string | number, unknown>)[s];
    if (isScalar(cur)) break;
    n++;
  }
  return p.slice(0, n);
}

function Key({ k }: { k: string | number }) {
  const { q } = useField();
  return typeof k === "number" ? <span className="kidx">[{k}]</span> : <span className="kname">{highlight(k, q)}</span>;
}

/** A value in its own form; long text is clamped until it is clicked. */
function Val({ v }: { v: unknown }) {
  const { q } = useField();
  const [full, setFull] = useState(false);
  if (typeof v !== "string") return <Scalar v={v} />;
  const sem = semOf(v);
  const matched = q !== "" && !sem && v.toLowerCase().includes(q);
  const long = v.length > LONG || sem === "multiline" || sem === "code";
  if (!long && !matched) return <Scalar v={v} wrap />;
  const text = v.length > TEXT ? v.slice(0, TEXT) : v;
  return (
    <>
      <span className={`jx-long${full ? " full" : ""}`} onClick={() => setFull(!full)}>
        {matched ? (
          <span className="v-str wrap">
            <span className="q">"</span>
            {highlight(text, q)}
            <span className="q">"</span>
          </span>
        ) : (
          <Scalar v={text} wrap />
        )}
      </span>
      {full && v.length > TEXT && <span className="jx-trunc">{grouped(v.length - TEXT)} more characters are not shown</span>}
    </>
  );
}

function Acts({ path, container }: { path: Path; container: boolean }) {
  const f = useField();
  return (
    <span className="jx-ra">
      {container && (
        <button data-tip="Focus here" aria-label={`Focus on ${path.length ? path[path.length - 1] : "root"}`} onClick={(e) => (e.stopPropagation(), f.drill(path))}>
          <ArrowRight size={11} weight="bold" />
        </button>
      )}
      <button data-tip="More" aria-label={`More actions for ${path.length ? path[path.length - 1] : "root"}`} onClick={(e) => (e.stopPropagation(), f.menu(path, e))}>
        <DotsThree size={14} weight="bold" />
      </button>
    </span>
  );
}

function Node({ k, v, path, depth }: { k: string | number; v: unknown; path: Path; depth: number }) {
  const f = useField();
  const hit = f.hit?.has(pkey(path));
  if (isScalar(v))
    return (
      <div className={`jx-row${hit ? " hit" : ""}`}>
        <span className="jx-k">
          <Key k={k} />
        </span>
        <span className="jx-v">
          <Val v={v} />
        </span>
        <Acts path={path} container={false} />
      </div>
    );
  const dflt = depth === 0 && size(v) <= 12;
  const open = f.isOpen(path, dflt);
  const label = typeof k === "number" ? itemLabel(v) : null;
  return (
    <div className="jx-node">
      <div className={`jx-row jx-cont${open ? " open" : ""}${hit ? " hit" : ""}`}>
        <button className="jx-toggle" aria-expanded={open} onClick={() => f.toggle(path, dflt)}>
          <CaretRight className="jx-car" size={9} weight="bold" />
          <Key k={k} />
          {label && <span className="jx-il">{label}</span>}
          <span className="jx-n mono">{Array.isArray(v) ? `[${v.length}]` : `{${size(v)}}`}</span>
          {!open && (
            <span className="jx-peek">
              <Peek v={v} max={3} />
            </span>
          )}
        </button>
        <Acts path={path} container />
      </div>
      {open && (
        <div className="jx-kids">
          <Body v={v as object} path={path} depth={depth + 1} />
        </div>
      )}
    </div>
  );
}

/** Keys of an object or items of an array, a page at a time; while searching, only those on the way to a match. */
function Children({ v, path, depth }: { v: object; path: Path; depth: number }) {
  const f = useField();
  const [shown, setShown] = useState(CHILDREN);
  let total: number;
  let list: [string | number, unknown][];
  if (f.show) {
    const all = (Array.isArray(v) ? v.map((x, i): [number, unknown] => [i, x]) : Object.entries(v)).filter(([k]) => f.show!.has(pkey([...path, k])));
    total = all.length;
    list = all.slice(0, shown);
  } else if (Array.isArray(v)) {
    total = v.length;
    list = v.slice(0, shown).map((x, i): [number, unknown] => [i, x]);
  } else {
    const all = Object.entries(v);
    total = all.length;
    list = all.slice(0, shown);
  }
  return (
    <>
      {list.map(([k, x]) => (
        <Node key={k} k={k} v={x} path={[...path, k]} depth={depth} />
      ))}
      {total > shown && (
        <button className="jx-more" onClick={() => setShown(shown + CHILDREN)}>
          Show more <span className="dim">{total - shown} left</span>
        </button>
      )}
    </>
  );
}

/** A list of plain values reads best as chips. */
function Chips({ v, path }: { v: unknown[]; path: Path }) {
  const f = useField();
  const [shown, setShown] = useState(CHIPS);
  const all = f.show ? v.map((x, i): [unknown, number] => [x, i]).filter(([, i]) => f.show!.has(pkey([...path, i]))) : null;
  const total = all ? all.length : v.length;
  const list = all ? all.slice(0, shown) : v.slice(0, shown).map((x, i): [unknown, number] => [x, i]);
  return (
    <div className="jx-chips">
      {list.map(([x, i]) => (
        <span key={i} className={`jx-chip${f.hit?.has(pkey([...path, i])) ? " hit" : ""}`}>
          <Scalar v={x} />
        </span>
      ))}
      {total > shown && (
        <button className="jx-chip more" onClick={() => setShown(shown + 4 * CHIPS)}>
          +{total - shown} more
        </button>
      )}
    </div>
  );
}

/** Records with the same keys line up as a table; a row opens that record. */
function Mini({ v, path, cols }: { v: unknown[]; path: Path; cols: { keys: string[]; more: number } }) {
  const f = useField();
  const [shown, setShown] = useState(ROWS);
  return (
    <div>
      <div className="jx-tbl">
        <table>
          <thead>
            <tr>
              <th className="ix" />
              {cols.keys.map((k) => (
                <th key={k}>{k}</th>
              ))}
              {cols.more > 0 && <th className="more">+{cols.more}</th>}
            </tr>
          </thead>
          <tbody>
            {v.slice(0, shown).map((x, i) => {
              const rec = isContainer(x) ? (x as Record<string, unknown>) : {};
              return (
                <tr key={i} tabIndex={0} onClick={() => f.drill([...path, i])} onKeyDown={(e) => e.key === "Enter" && f.drill([...path, i])}>
                  <td className="ix">{i}</td>
                  {cols.keys.map((k) => (
                    <td key={k}>{k in rec ? isScalar(rec[k]) ? <Scalar v={rec[k]} /> : <Peek v={rec[k]} max={2} /> : <span className="absent">·</span>}</td>
                  ))}
                  {cols.more > 0 && <td />}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {v.length > shown && (
        <button className="jx-more" onClick={() => setShown(shown + ROWS)}>
          Show more <span className="dim">{v.length - shown} left</span>
        </button>
      )}
    </div>
  );
}

function Body({ v, path, depth }: { v: object; path: Path; depth: number }) {
  const f = useField();
  if (Array.isArray(v)) {
    if (!v.length) return <div className="jx-empty">Empty array</div>;
    if (v.every(isScalar)) return <Chips v={v} path={path} />;
    // While searching, matches show in context rather than as a table.
    const cols = f.q ? null : tabular(v);
    if (cols) return <Mini v={v} path={path} cols={cols} />;
  } else if (!size(v)) return <div className="jx-empty">Empty object</div>;
  return <Children v={v} path={path} depth={depth} />;
}

function Menu({ at, onClose, path, field, v, t, col, pk, onDrill, onExpand, onCompare, onEdit }: {
  at: DOMRect;
  onClose: () => void;
  path: Path;
  field: boolean; // the field's own menu: adds what only makes sense for the whole document
  v: unknown;
  t: Table;
  col: Column;
  pk: string;
  onDrill: (p: Path) => void;
  onExpand: (p: Path) => void;
  onCompare: (at: DOMRect) => void;
  onEdit?: (anchor: DOMRect) => void;
}) {
  const { conn } = useDb();
  const x = getAt(v, path);
  const scalar = isScalar(x);
  const sql = sqlPath(conn.engine, col.name, path, scalar);
  const cond = scalar && x !== undefined ? valueCondition(conn.engine, col.name, col.type, path, x) : null;
  const act = (fn: () => void) => () => (onClose(), fn());
  return (
    <Popover at={at} onClose={onClose} width={300} align="end">
      <button className="item" onClick={act(() => copy(typeof x === "string" ? x : JSON.stringify(x, null, 2), "Copied value"))}>
        <span className="grow">Copy Value</span>
      </button>
      <button className="item" onClick={act(() => copy(jsonPath(path), "Copied path"))}>
        <span className="grow">Copy Path</span>
        <span className="dim mono jx-sub">{jsonPath(path)}</span>
      </button>
      <button className="item" onClick={act(() => copy(sql, "Copied SQL path"))}>
        <span className="grow">Copy SQL Path</span>
        <span className="dim mono jx-sub">{sql}</span>
      </button>
      {cond && (
        <button className="item" onClick={act(() => filterRows(t, pk, cond))}>
          <span className="grow">Filter by This Value</span>
        </button>
      )}
      <hr />
      {!scalar && !field && (
        <button className="item" onClick={act(() => onDrill(path))}>
          <span className="grow">Focus Here</span>
        </button>
      )}
      <button className="item" onClick={act(() => onExpand(path))}>
        <span className="grow">Open in JSON View</span>
      </button>
      {field && (
        <button className="item" onClick={act(() => onCompare(at))}>
          <span className="grow">Compare…</span>
        </button>
      )}
      {field && onEdit && (
        <button className="item" onClick={act(() => onEdit(at))}>
          <span className="grow">Edit value…</span>
        </button>
      )}
    </Popover>
  );
}

export function JsonField({ t, row, col, onEdit }: { t: Table; row: Row; col: Column; onEdit?: (anchor: DOMRect) => void }) {
  const { conn } = useDb();
  const go = useStore((s) => s.go);
  const pk = String(row[KEY]);
  const doc: DocRef = { table: t.id, pk, col: col.name };
  const v = row[col.name];

  const key = `${conn.id}|${t.id}|${col.name}`;
  const [mem, setMem] = useState<Mem>(() => memory.get(key) ?? { path: [], open: {} });
  const patch = (p: Partial<Mem>) => {
    const next = { ...mem, ...p };
    memory.set(key, next);
    setMem(next);
  };
  /** The focused view at `p`: openJson is the one way in; the drilled path is then set on the entry it just made. */
  const expand = (p: Path) => {
    openJson(t, row, col.name);
    if (p.length) go({ path: p }, "replace");
  };
  const path = useMemo(() => reachable(v, mem.path), [v, mem.path]);
  const focus = getAt(v, path);
  const st = useMemo(() => stats(v), [v]);

  const [searching, setSearching] = useState(false);
  const [q, setQ] = useState("");
  const needle = useDeferredValue(searching ? q.trim().toLowerCase() : "");
  const hits = useMemo(() => (needle ? search(focus, needle, HITS) : []), [focus, needle]);
  const { show, hit, via } = useMemo(() => {
    if (!needle) return { show: null, hit: null, via: null };
    const show = new Set<string>(); // every path that leads to a match, the matches included
    const hit = new Set<string>();
    const via = new Set<string>(); // the containers that hold a match deeper down: the ones to open
    for (const h of hits) {
      const abs = [...path, ...h.path];
      hit.add(pkey(abs));
      for (let i = path.length; i <= abs.length; i++) show.add(pkey(abs.slice(0, i)));
      for (let i = path.length; i < abs.length; i++) via.add(pkey(abs.slice(0, i)));
    }
    return { show, hit, via };
  }, [hits, path]);

  const [menu, setMenu] = useState<{ at: DOMRect; path: Path; field: boolean } | null>(null);
  const [cmp, setCmp] = useState<DOMRect | null>(null);
  const section = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const closeSearch = () => {
    setSearching(false);
    setQ("");
    section.current?.focus();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      e.stopPropagation();
      setSearching(true);
      setTimeout(() => input.current?.select(), 0);
    } else if (e.key === "Escape" && searching) {
      e.stopPropagation(); // otherwise Browse closes the whole inspector
      closeSearch();
    }
  };

  const f: FieldState = {
    q: needle,
    show,
    hit,
    isOpen: (p, dflt) => (via ? via.has(pkey(p)) : (mem.open[pkey(p)] ?? dflt)),
    toggle: (p, dflt) => patch({ open: { ...mem.open, [pkey(p)]: !(mem.open[pkey(p)] ?? dflt) } }),
    drill: (p) => patch({ path: p }),
    menu: (p, e) => setMenu({ at: e.currentTarget.getBoundingClientRect(), path: p, field: false }),
  };

  return (
    <FieldCtx.Provider value={f}>
      <section className="ins-sec jx" tabIndex={-1} ref={section} onKeyDown={onKeyDown}>
        <div className="jx-head">
          <BracketsCurly size={13} weight="bold" color="var(--fg-3)" />
          <span className="mono jx-name">{col.name}</span>
          <span className="dim mono jx-type">{col.type}</span>
          <span className="dim jx-stats">{isScalar(v) ? bytes(st.bytes) : `${size(v)} ${Array.isArray(v) ? "items" : "keys"} · ${bytes(st.bytes)} · depth ${st.depth}`}</span>
          <span className="jx-acts">
            <button
              className={`jx-btn${searching ? " on" : ""}`}
              data-tip="Search  ⌘F"
              aria-label="Search"
              onClick={() => {
                setSearching(true);
                setTimeout(() => input.current?.select(), 0);
              }}
            >
              <MagnifyingGlass size={13} weight="bold" />
            </button>
            <button className="jx-btn" data-tip="Open in JSON view" aria-label="Open in JSON view" onClick={() => expand(path)}>
              <ArrowsOutSimple size={13} weight="bold" />
            </button>
            <button className="jx-btn" data-tip="More" aria-label={`More actions for ${col.name}`} onClick={(e) => setMenu({ at: e.currentTarget.getBoundingClientRect(), path, field: true })}>
              <DotsThree size={15} weight="bold" />
            </button>
          </span>
        </div>

        {searching && (
          <label className="field jx-search">
            <MagnifyingGlass size={12} weight="bold" />
            <input
              ref={input}
              autoFocus
              placeholder="Search keys and values"
              value={q}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              autoComplete="off"
              onChange={(e) => setQ(e.target.value)}
            />
            {q.trim() && <span className="mono hitcount">{hits.length >= HITS ? `${HITS}+` : hits.length}</span>}
            <button type="button" className="jx-x" aria-label="Close search" onClick={closeSearch}>
              <X size={11} weight="bold" />
            </button>
          </label>
        )}

        {path.length > 0 && (
          <nav className="jx-crumbs" aria-label="Where you are in the document">
            <button onClick={() => patch({ path: [] })}>{col.name}</button>
            {path.map((s, i) => {
              const last = i === path.length - 1;
              const label = typeof s === "number" ? itemLabel(getAt(v, path.slice(0, i + 1))) : null;
              return (
                <span key={i} className="jx-crumb">
                  <CaretRight size={8} weight="bold" />
                  <button disabled={last} onClick={() => patch({ path: path.slice(0, i + 1) })}>
                    {typeof s === "number" ? `[${s}]` : s}
                    {label && <span className="jx-cl">{label}</span>}
                  </button>
                </span>
              );
            })}
          </nav>
        )}

        <div className="jx-body">
          {needle && !hits.length ? (
            <div className="jx-empty">Nothing matches “{q.trim()}”.</div>
          ) : isScalar(focus) ? (
            <div className="jx-scalar">
              <Val v={focus} />
            </div>
          ) : (
            <Body v={focus as object} path={path} depth={0} />
          )}
        </div>

        {menu && (
          <Menu
            at={menu.at}
            onClose={() => setMenu(null)}
            path={menu.path}
            field={menu.field}
            v={v}
            t={t}
            col={col}
            pk={pk}
            onDrill={(p) => patch({ path: p })}
            onExpand={expand}
            onCompare={setCmp}
            onEdit={onEdit}
          />
        )}
        {cmp && <ComparePicker at={cmp} doc={doc} t={t} row={row} onClose={() => setCmp(null)} onPick={(c) => (setCmp(null), go({ doc, path: [], compare: c }))} />}
      </section>
    </FieldCtx.Provider>
  );
}
