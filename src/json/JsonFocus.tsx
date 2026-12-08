import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowsDownUp, ArrowsLeftRight, CaretDown, CaretRight, Check, Code, Copy, FunnelSimple, MagnifyingGlass, X } from "@phosphor-icons/react";
import { tableById, titleOf, type Row, type Table } from "../data/model";
import type { DbError } from "../data/api";
import { useRecord } from "../data/live";
import { ident, tableRef, whereKey } from "../lib/sql";
import { bytes } from "../lib/format";
import { copy, useDb, useLoc, useStore, type DocRef, type JsonView } from "../store";
import { diff, getAt, isContainer, isObj, jsonPath, kindOf, pathText, search, size, sqlPath, stats, valueCondition, type Path } from "../lib/json";
import { JKindBadge, Scalar } from "../ui/Value";
import { Popover, usePop } from "../ui/Popover";
import { closeJson, heldDoc, RESULT } from "./doc";
import { filterRows, itemLabel, LabCtx, pkey, type Lab } from "./lab";
import { InspectView } from "./Inspect";
import { RawView, TableView, TreeView } from "./Views";
import { Outline } from "./Outline";
import { ChangeIndex, ComparePicker, DiffView } from "./Diff";
import "../styles/json.css";

const VIEWS: { id: JsonView; label: string }[] = [
  { id: "inspect", label: "Inspect" },
  { id: "tree", label: "Tree" },
  { id: "table", label: "Table" },
  { id: "raw", label: "Raw" },
];

/** Keys the grid underneath would act on. The overlay keeps them from it and leaves the browser to scroll. */
const SWALLOWED: Record<string, true> = { ArrowUp: true, ArrowDown: true, PageUp: true, PageDown: true, Home: true, End: true, Enter: true, Backspace: true, " ": true };

interface Doc {
  value: unknown; // undefined until it is known
  table: Table | null; // null: a cell of a SQL result
  row: Row | null;
  title: string;
  type: string;
  loading: boolean;
  error?: DbError;
}

/** The document a DocRef points at: a cell of a real table (fetched by key if need be) or a value held from a SQL result. */
function useDoc(ref: DocRef | null): Doc | null {
  const { db, conn } = useDb();
  const t = ref && ref.table !== RESULT ? tableById(db, ref.table) : undefined;
  const rec = useRecord(conn.id, t, ref && t ? ref.pk : null);
  if (!ref) return null;
  if (ref.table === RESULT) {
    const held = heldDoc(ref);
    return { value: held?.value, table: null, row: null, title: held?.label ?? "row", type: "json", loading: false };
  }
  return {
    value: rec.row?.[ref.col],
    table: t ?? null,
    row: rec.row ?? null,
    title: t && rec.row ? titleOf(t, rec.row) : ref.pk,
    type: t?.columns.find((c) => c.name === ref.col)?.type ?? "json",
    loading: rec.loading,
    error: rec.error,
  };
}

function Crumb({ doc, path, i, nav }: { doc: unknown; path: Path; i: number; nav: Lab["nav"] }) {
  const pop = usePop();
  const parentPath = path.slice(0, i);
  const parent = getAt(doc, parentPath);
  const seg = path[i];
  const v = getAt(doc, path.slice(0, i + 1));
  const siblings = isContainer(parent) ? Object.keys(parent).map((k) => (Array.isArray(parent) ? Number(k) : k)) : [];
  const label = typeof seg === "number" ? itemLabel(v) : null;
  return (
    <>
      <CaretRight size={9} weight="bold" className="crumb-sep" />
      <span className={`crumb ${i === path.length - 1 ? "last" : ""}`}>
        <button className="crumb-k" onClick={() => nav(path.slice(0, i + 1))}>
          {typeof seg === "number" ? <span className="kidx">[{seg}]</span> : seg}
          {label && <span className="crumb-l">{label}</span>}
        </button>
        {siblings.length > 1 && (
          <button className="crumb-sib" onClick={pop.open} aria-label="Siblings">
            <CaretDown size={8} weight="bold" />
          </button>
        )}
      </span>
      {pop.at && (
        <Popover at={pop.at} onClose={pop.close} width={260}>
          {siblings.map((s) => {
            const sv = getAt(parent, [s]);
            return (
              <button key={String(s)} className={`item ${s === seg ? "hot" : ""}`} onClick={() => (nav([...parentPath, s], "replace"), pop.close())}>
                <span className="grow mono">
                  {typeof s === "number" ? `[${s}]` : s}
                  {typeof s === "number" && itemLabel(sv) && <span className="dim"> {itemLabel(sv)}</span>}
                </span>
                <JKindBadge kind={kindOf(sv)} />
              </button>
            );
          })}
        </Popover>
      )}
    </>
  );
}

/** The focused JSON view: an overlay over the workspace, which stays exactly as it was underneath. Mounted while `loc.doc` is set. */
export function JsonFocus() {
  const loc = useLoc();
  const { conn } = useDb();
  const go = useStore((s) => s.go);
  const jsonView = useStore((s) => s.jsonView);
  const set = useStore((s) => s.set);
  const ref = loc.doc;
  const A = useDoc(ref);
  const B = useDoc(loc.compare);
  const doc = A?.value;
  const cmpDoc = B?.value;
  const comparing = B !== null && cmpDoc !== undefined;

  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [hit, setHit] = useState(0);
  const [flash, setFlash] = useState<string | null>(null);
  const [showSame, setShowSame] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const cmpBtn = useRef<HTMLButtonElement>(null);
  const openedOn = useRef(loc.ws);
  const docPop = usePop();
  const cmpPop = usePop();
  const copyPop = usePop();

  const path = loc.path;
  const nav: Lab["nav"] = (p, mode = "push") => go({ path: p }, mode);
  const st = useMemo(() => stats(doc), [doc]);
  const hits = useMemo(() => (searchOpen ? search(doc, query) : []), [doc, query, searchOpen]);
  const d = useMemo(() => (comparing ? diff(doc, cmpDoc) : null), [comparing, doc, cmpDoc]);
  const focus = getAt(doc, path);
  const scalarFocus = !isContainer(focus);
  const live = doc != null;

  const pulse = (p: string) => {
    setFlash(p);
    window.setTimeout(() => setFlash((f) => (f === p ? null : f)), 1400);
  };

  const jumpTo = (i: number) => {
    const h = hits[i];
    if (!h) return;
    setHit(i);
    // Land on the container that shows the match in context.
    const parent = h.path.slice(0, -1);
    const target = typeof h.path[h.path.length - 1] === "number" && isObj(getAt(doc, h.path)) ? h.path : parent;
    nav(target, "replace");
    pulse(pkey(h.path.length > target.length ? h.path : target));
  };

  useEffect(() => {
    if (flash) canvasRef.current?.querySelector(`[data-path='${CSS.escape(flash)}'], .flash`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [flash, path]);
  useEffect(() => {
    if (useStore.getState().jsonView === "inspect") canvasRef.current?.scrollTo({ top: 0 });
  }, [path.length, pkey(path.slice(0, -1))]);

  // Whatever held focus underneath lets go of it: the keys belong to this view now.
  useEffect(() => {
    const a = document.activeElement;
    if (a instanceof HTMLElement && !root.current?.contains(a)) a.blur();
    root.current?.focus({ preventScroll: true });
  }, []);

  // The overlay belongs to the workspace and the table it was opened over; leaving either closes it.
  useEffect(() => {
    if (loc.ws !== openedOn.current || (ref && ref.table !== RESULT && ref.table !== loc.table)) go({ doc: null, path: [], compare: null }, "replace");
  }, [loc.ws, loc.table, ref, go]);

  // Capture phase: the grid and the browse view underneath never see the keys this view uses.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector(".scrim, .pop")) return;
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      const eat = () => (e.preventDefault(), e.stopPropagation());
      const typing = e.target instanceof HTMLElement && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.isContentEditable);
      if (live && mod && k === "f") {
        eat();
        setSearchOpen(true);
        setTimeout(() => searchRef.current?.select(), 0);
      } else if (live && mod && e.shiftKey && k === "c") {
        eat();
        copy(A?.table && ref ? sqlPath(conn.engine, ref.col, path, scalarFocus) : jsonPath(path), A?.table && ref ? "Copied SQL path" : "Copied path");
      } else if (live && mod && k === "d") {
        eat();
        if (comparing) go({ compare: null });
        else cmpBtn.current?.click();
      } else if (live && e.altKey && /^Digit[1-4]$/.test(e.code)) {
        eat();
        set({ jsonView: VIEWS[Number(e.code.slice(5)) - 1].id });
      } else if (mod && (k === "j" || k === "i")) e.stopPropagation(); // Browse's own shortcuts: not while this is open
      else if (typing) return;
      else if (e.key === "Escape") {
        eat();
        if (searchOpen) (setSearchOpen(false), setQuery(""));
        else closeJson();
      } else if (live && (e.key === "Backspace" || (mod && e.key === "ArrowUp")) && path.length) {
        eat();
        nav(path.slice(0, -1));
      } else if (live && (e.key === "ArrowLeft" || e.key === "ArrowRight") && !mod && typeof path[path.length - 1] === "number") {
        eat();
        const arr = getAt(doc, path.slice(0, -1)) as unknown[];
        const i = (path[path.length - 1] as number) + (e.key === "ArrowLeft" ? -1 : 1);
        if (i >= 0 && i < arr.length) nav([...path.slice(0, -1), i], "replace");
      } else if (SWALLOWED[e.key]) e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  if (!A || doc == null || !ref)
    return (
      <div className="jf lab" ref={root} tabIndex={-1}>
        <div className="lab-empty">
          <div className="tp-title">{A?.loading ? "Loading the document…" : A?.error ? "Could not load the document" : "No document"}</div>
          <div className="dim">
            {A?.error
              ? A.error.message
              : A?.loading
                ? `${ref?.table} · ${ref?.col}`
                : doc === null
                  ? `${ref?.col} is NULL in this row.`
                  : ref?.table === RESULT
                    ? "This result value is no longer held. Open it again from the results."
                    : "This record is no longer loaded. Select it again in the table."}
          </div>
          <button className="btn outline" onClick={closeJson}>
            Close
          </button>
        </div>
      </div>
    );

  const t = A.table;
  const row = A.row;
  const docRef = ref;
  const lab: Lab = { doc, col: docRef.col, table: t, type: A.type, pk: docRef.pk, engine: conn.engine, path, nav, query: searchOpen ? query : "", flash };
  const jsonCols = t && row ? t.columns.filter((c) => c.kind === "json" && row[c.name] != null) : [];
  const cond = t && scalarFocus && focus !== undefined ? valueCondition(conn.engine, docRef.col, A.type, path, focus) : null;
  const side = comparing ? "changes" : searchOpen && query.trim() ? "search" : "shape";

  const toSql = () => {
    if (!t) return;
    const e = conn.engine;
    const expr = sqlPath(e, docRef.col, path, scalarFocus);
    const alias = ident(e, String(path[path.length - 1] ?? docRef.col).replace(/\W/g, "_").replace(/^(\d)/, "item_$1"));
    const where = whereKey(e, t, docRef.pk);
    const keys = t.pk.map((p) => ident(e, p)).join(", ");
    const select = path.length ? `${keys ? keys + ",\n       " : ""}${expr} AS ${alias}` : `${keys ? keys + ", " : ""}${ident(e, docRef.col)}`;
    const text = `${path.length ? `-- ${pathText(path, docRef.col)} from the JSON view\n` : ""}SELECT ${select}\nFROM ${tableRef(e, t)}\n${where ? `WHERE ${where}` : "LIMIT 100"};`;
    set({ sqlText: text });
    // The JSON view closes; the query opens in a page of its own, next to this one.
    go({ doc: null, path: [], compare: null });
    useStore.getState().openPage({ ws: "sql" }, { reuse: false });
  };

  const copyItems: [label: string, value: string, done: string][] = [
    ["Path", pathText(path, docRef.col), "Copied path"],
    ["JSONPath", jsonPath(path), "Copied JSONPath"],
    ...(t
      ? ([
          [`SQL Path (${conn.engine === "postgres" ? "PostgreSQL" : "MySQL"})`, sqlPath(conn.engine, docRef.col, path, false), "Copied SQL path"],
          ["SQL Path as Text", sqlPath(conn.engine, docRef.col, path, true), "Copied SQL path as text"],
        ] as [string, string, string][])
      : []),
    ["Value", JSON.stringify(focus), "Copied value"],
  ];

  return (
    <LabCtx.Provider value={lab}>
      <div className={`jf lab ${comparing ? "comparing" : ""}`} ref={root} tabIndex={-1}>
        {/* Source line: where this document lives */}
        <header className="lab-head">
          <button className="btn icon" onClick={closeJson} data-tip="Close  Esc" aria-label="Close JSON view">
            <ArrowLeft size={14} />
          </button>
          <div className="src">
            <span className="src-table mono">{t ? t.id : "Query result"}</span>
            <span className="src-sep">/</span>
            {t ? (
              <button className="src-rec" onClick={closeJson} data-tip="Back to the record">
                {A.title}
              </button>
            ) : (
              <span className="src-rec static">{A.title}</span>
            )}
            <span className="src-sep">/</span>
            <button className="src-col" onClick={docPop.open} disabled={jsonCols.length < 2}>
              <span className="mono">{docRef.col}</span>
              {jsonCols.length > 1 && <CaretDown size={9} weight="bold" />}
            </button>
            {docPop.at && (
              <Popover at={docPop.at} onClose={docPop.close} width={220}>
                {jsonCols.map((c) => (
                  <button key={c.name} className={`item ${c.name === docRef.col ? "hot" : ""}`} onClick={() => (go({ doc: { ...docRef, col: c.name }, path: [], compare: null }), docPop.close())}>
                    <span className="grow mono">{c.name}</span>
                    <span className="dim mono">{c.type}</span>
                  </button>
                ))}
              </Popover>
            )}
            <span className="src-stats mono">
              {A.type} · {bytes(st.bytes)} · {st.nodes} nodes · depth {st.depth}
            </span>
          </div>
          {!comparing && (
            <div className="seg">
              {VIEWS.map((v, i) => (
                <button key={v.id} className={jsonView === v.id ? "on" : ""} onClick={() => set({ jsonView: v.id })} data-tip={`${v.label}  ⌥${i + 1}`}>
                  {v.label}
                </button>
              ))}
            </div>
          )}
          {!comparing && (
            <label className={`field lab-search ${searchOpen ? "open" : ""}`} onClick={() => setSearchOpen(true)}>
              <MagnifyingGlass size={12} weight="bold" />
              <input
                ref={searchRef}
                placeholder="Search keys and values"
                value={query}
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                autoComplete="off"
                onFocus={() => setSearchOpen(true)}
                onChange={(e) => (setQuery(e.target.value), setHit(0))}
                onKeyDown={(e) => {
                  if (e.key === "Enter") jumpTo(e.shiftKey ? (hit - 1 + hits.length) % hits.length : hits.length ? (flash ? (hit + 1) % hits.length : hit) : 0);
                  if (e.key === "ArrowDown") (e.preventDefault(), jumpTo((hit + 1) % Math.max(1, hits.length)));
                  if (e.key === "ArrowUp") (e.preventDefault(), jumpTo((hit - 1 + hits.length) % Math.max(1, hits.length)));
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setQuery("");
                    setSearchOpen(false);
                    e.currentTarget.blur();
                  }
                }}
              />
              {query ? <span className="mono hitcount">{hits.length ? `${hit + 1}/${hits.length}` : "0"}</span> : <kbd>⌘F</kbd>}
            </label>
          )}
          {comparing ? (
            <button className="btn outline" onClick={() => go({ compare: null })}>
              <X size={12} /> End compare
            </button>
          ) : (
            t &&
            row && (
              <button ref={cmpBtn} className="btn outline" onClick={cmpPop.open} data-tip="Compare with another document  ⌘D">
                <ArrowsLeftRight size={13} /> Compare
              </button>
            )
          )}
          {cmpPop.at && t && row && <ComparePicker at={cmpPop.at} doc={docRef} t={t} row={row} onClose={cmpPop.close} onPick={(c) => (cmpPop.close(), go({ compare: c, path: [] }))} />}
        </header>

        {/* Path: where you are inside it */}
        {comparing && d && B ? (
          <div className="pathbar cmpbar">
            <span className="side-tag a">A</span>
            <span className="mono">{A.title}</span>
            <span className="dim mono">.{docRef.col}</span>
            <button className="btn icon" data-tip="Swap A and B" aria-label="Swap A and B" onClick={() => go({ doc: loc.compare!, compare: docRef }, "replace")}>
              <ArrowsDownUp size={13} style={{ transform: "rotate(90deg)" }} />
            </button>
            <span className="side-tag b">B</span>
            <span className="mono">{B.title}</span>
            <span className="dim mono">.{loc.compare!.col}</span>
            <span className="cmp-sum">
              <span className={d.count.added ? "c-add" : "dim"}>+{d.count.added} added</span>
              <span className={d.count.removed ? "c-rem" : "dim"}>−{d.count.removed} removed</span>
              <span className={d.count.changed ? "c-chg" : "dim"}>~{d.count.changed} changed</span>
            </span>
            <label className="toggle">
              <input type="checkbox" checked={showSame} onChange={(e) => setShowSame(e.target.checked)} />
              <span className="tg">{showSame && <Check size={9} weight="bold" />}</span>
              Show unchanged
            </label>
          </div>
        ) : (
          <div className="pathbar">
            <button className="crumb-root mono" onClick={() => nav([])}>
              {docRef.col}
            </button>
            {path.map((_, i) => (
              <Crumb key={i} doc={doc} path={path} i={i} nav={nav} />
            ))}
            <JKindBadge kind={kindOf(focus)} />
            {!scalarFocus && <span className="dim mono pb-size">{Array.isArray(focus) ? `${focus.length} items` : `${size(focus)} keys`}</span>}
            <span style={{ flex: 1 }} />
            <button className="btn" onClick={copyPop.open}>
              <Copy size={12} /> Copy…
            </button>
            {copyPop.at && (
              <Popover at={copyPop.at} onClose={copyPop.close} align="end" width={420}>
                {copyItems.map(([k, v, done]) => (
                  <button key={k} className="item" onClick={() => (copy(v, done), copyPop.close())}>
                    <span style={{ width: 120 }} className="dim">
                      {k}
                    </span>
                    <span className="grow mono">{v}</span>
                  </button>
                ))}
              </Popover>
            )}
            {t && (
              <button className="btn" onClick={toSql} data-tip="Open this path as a query">
                <Code size={12} /> Query
              </button>
            )}
            {t && cond && (
              <button className="btn" onClick={() => filterRows(t, docRef.pk, cond)} data-tip={`Filter ${t.name} to rows where this path equals this value`}>
                <FunnelSimple size={12} /> Rows with this value
              </button>
            )}
          </div>
        )}

        <div className="lab-body">
          <aside className="lab-side">
            {side === "shape" && (
              <>
                <div className="side-title">
                  <span className="label">Shape</span>
                  <span className="dim" style={{ fontSize: 11 }}>
                    every key once
                  </span>
                </div>
                <Outline />
              </>
            )}
            {side === "search" && (
              <>
                <div className="side-title">
                  <span className="label">Matches</span>
                  <span className="dim mono" style={{ fontSize: 11 }}>
                    {hits.filter((h) => h.on === "key").length} keys · {hits.filter((h) => h.on === "value").length} values
                  </span>
                </div>
                <div className="hits">
                  {hits.map((h, i) => (
                    <button key={pkey(h.path) + h.on} className={`hit ${i === hit ? "on" : ""}`} onClick={() => jumpTo(i)}>
                      <span className="hit-path mono">{pathText(h.path)}</span>
                      <span className="hit-val">{h.on === "key" ? <span className="dim">key</span> : <Scalar v={getAt(doc, h.path)} />}</span>
                    </button>
                  ))}
                  {!hits.length && <div className="empty-note">Nothing matches “{query}”.</div>}
                </div>
              </>
            )}
            {side === "changes" && d && (
              <>
                <div className="side-title">
                  <span className="label">Changes</span>
                  <span className="dim mono" style={{ fontSize: 11 }}>
                    in document order
                  </span>
                </div>
                <ChangeIndex d={d} onPick={(p) => pulse(p)} />
              </>
            )}
          </aside>
          <div className="lab-canvas" ref={canvasRef}>
            <div className="canvas-inner" key={comparing ? "diff" : jsonView + (jsonView === "inspect" ? pkey(path) : "")}>
              {comparing && d ? <DiffView d={d} showSame={showSame} flash={flash} /> : jsonView === "inspect" ? <InspectView /> : jsonView === "tree" ? <TreeView /> : jsonView === "table" ? <TableView /> : <RawView />}
            </div>
          </div>
        </div>
      </div>
    </LabCtx.Provider>
  );
}
