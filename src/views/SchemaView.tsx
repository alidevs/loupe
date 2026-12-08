import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { LinkBreak, Rows } from "@phosphor-icons/react";
import type { Column, Table } from "../data/model";
import { incoming, outgoing } from "../data/model";
import { useDb, useLoc, useStore } from "../store";
import { bytes, count, plural } from "../lib/format";
import { KindIcon } from "../ui/Value";
import "../styles/schema.css";
import { useTableSize } from "../data/live";
import { CatalogState } from "../shell/Sidebar";

/** Rows, size (read when shown: PostgreSQL catalogs leave it out) and columns. */
function TableStat({ table, conn }: { table: Table; conn: string }) {
  const size = useTableSize(conn, table);
  return <span className="sm-stat mono dim">{[table.estimate != null && `~${plural(table.estimate, "row")}`, size != null && bytes(size), plural(table.columns.length, "column")].filter(Boolean).join(" · ")}</span>;
}

/** One foreign key, seen from the focused table. `in`: a neighbor points at us. `out`: we point at a neighbor. */
interface Edge {
  id: string;
  dir: "in" | "out";
  nb: Table;
  nbCol: Column; // the row drawn in the neighbor box
  cCol: string; // the row in the centre list this connector lands on
  many: boolean; // the FK holder (curve start) is the "many" end; the referenced end is always "one"
  owner: Table; // table that declares the FK
  fkCol: string;
}
interface Group {
  nb: Table;
  edges: Edge[];
}
interface Geo {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  off: boolean;
}
type Hov = { col?: string; nb?: string; edge?: string } | null;

const unique = (t: Table, c: Column) =>
  (c.pk && t.columns.filter((x) => x.pk).length === 1) || t.indexes.some((i) => i.unique && i.columns.length === 1 && i.columns[0] === c.name);

/** The declared constraint behind a FK column, with its trailing referential actions. */
function fkInfo(owner: Table, col: string) {
  const k = owner.constraints.find((c) => {
    if (c.type !== "foreign key") return false;
    const cols = /FOREIGN KEY\s*\(([^)]*)\)/i.exec(c.def)?.[1] ?? "";
    return cols.split(",").some((s) => s.trim().replace(/[`"]/g, "") === col);
  });
  return k ? { name: k.name, rule: k.def.replace(/^.*?REFERENCES\s+[^(]+\([^)]*\)\s*/i, "") } : null;
}

function group(edges: Edge[]): Group[] {
  const m = new Map<string, Group>();
  for (const e of edges) (m.get(e.nb.id) ?? m.set(e.nb.id, { nb: e.nb, edges: [] }).get(e.nb.id)!).edges.push(e);
  return [...m.values()];
}

/** Crow's foot for "many", a single bar for "one". (x, y) sits on the box edge; d points toward the curve. */
function glyph(x: number, y: number, d: 1 | -1, many: boolean) {
  return many
    ? `M${x + d * 9} ${y}L${x} ${y - 4}M${x + d * 9} ${y}L${x} ${y}M${x + d * 9} ${y}L${x} ${y + 4}`
    : `M${x + d * 7} ${y - 4}V${y + 4}`;
}

export function SchemaView() {
  const loc = useLoc();
  const { db, conn } = useDb();
  const go = useStore((s) => s.go);
  const table = db.tables.find((t) => t.id === loc.table);

  const { edges, left, right } = useMemo(() => {
    if (!table) return { edges: [] as Edge[], left: [] as Group[], right: [] as Group[] };
    const ins: Edge[] = incoming(db, table).map(({ table: nb, column }) => ({
      id: `in:${nb.id}.${column.name}`,
      dir: "in",
      nb,
      nbCol: column,
      cCol: column.fk!.column,
      many: !unique(nb, column),
      owner: nb,
      fkCol: column.name,
    }));
    const outs: Edge[] = outgoing(db, table).map(({ column, table: nb }) => ({
      id: `out:${column.name}`,
      dir: "out",
      nb,
      nbCol: nb.columns.find((c) => c.name === column.fk!.column) ?? column,
      cCol: column.name,
      many: !unique(table, column),
      owner: table,
      fkCol: column.name,
    }));
    return { edges: [...ins, ...outs], left: group(ins), right: group(outs) };
  }, [db, table]);

  const map = useRef<HTMLDivElement>(null);
  const [geo, setGeo] = useState<Record<string, Geo>>({});
  const [hov, setHov] = useState<Hov>(null);

  useLayoutEffect(() => {
    const m = map.current;
    if (!m) return;
    const measure = () => {
      const mr = m.getBoundingClientRect();
      // Clamp to the scroll viewport so a connector to a scrolled-away row still points at it from the edge.
      const anchor = (el: Element, side: "l" | "r") => {
        const r = el.getBoundingClientRect();
        const clip = el.closest("[data-clip]")!.getBoundingClientRect();
        const y = r.top + r.height / 2;
        const cy = Math.min(Math.max(y, clip.top + 6), clip.bottom - 6);
        return { x: (side === "l" ? r.left : r.right) - mr.left, y: cy - mr.top, off: cy !== y };
      };
      const next: Record<string, Geo> = {};
      for (const e of edges) {
        const n = m.querySelector(`[data-e="${e.id}"]`);
        const c = m.querySelector(`[data-col="${e.cCol}"]`);
        if (!n || !c) continue;
        const a = anchor(n, e.dir === "in" ? "r" : "l");
        const b = anchor(c, e.dir === "in" ? "l" : "r");
        const [s, t] = e.dir === "in" ? [a, b] : [b, a];
        next[e.id] = { x1: s.x, y1: s.y, x2: t.x, y2: t.y, off: a.off || b.off };
      }
      setGeo(next);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(m);
    m.addEventListener("scroll", measure, true);
    void document.fonts?.ready.then(measure);
    return () => {
      ro.disconnect();
      m.removeEventListener("scroll", measure, true);
    };
  }, [edges]);

  if (!table)
    return (
      <div className="sm">
        <div className="sm-none">{db.loading || db.failed ? <CatalogState db={db} conn={conn.id} /> : "Choose a table in the sidebar to see its relationships."}</div>
      </div>
    );

  const hotEdges = new Set<string>();
  if (hov) for (const e of edges) if (hov.edge === e.id || hov.nb === `${e.dir}:${e.nb.id}` || hov.col === e.cCol) hotEdges.add(e.id);
  const anyHot = hotEdges.size > 0;
  const hotCols = new Set(edges.filter((e) => hotEdges.has(e.id)).map((e) => e.cCol));
  const hotNbs = new Set(edges.filter((e) => hotEdges.has(e.id)).map((e) => `${e.dir}:${e.nb.id}`));

  const side = (groups: Group[], dir: "in" | "out") =>
    groups.map(({ nb, edges: es }) => {
      const key = `${dir}:${nb.id}`;
      const self = nb.id === table.id;
      return (
        <div
          key={key}
          className={`sm-nb${hotNbs.has(key) ? " hot" : ""}${self ? " self" : ""}`}
          onClick={() => !self && go({ table: nb.id, ws: "schema" })}
          onMouseLeave={() => setHov(null)}
        >
          <button className="sm-nb-h" onMouseEnter={() => setHov({ nb: key })} data-tip={self ? "This table" : `Show relationships of ${nb.id}`}>
            <span className="sm-nb-n">
              <span className="dim">{nb.schema}.</span>
              {nb.name}
            </span>
            {self && <span className="sm-self">Self</span>}
            {nb.estimate != null && <span className="sm-nb-c mono dim">~{count(nb.estimate)}</span>}
          </button>
          {es.map((e) => (
            <div key={e.id} className={`sm-nr${hotEdges.has(e.id) ? " hot" : ""}`} data-e={e.id} onMouseEnter={() => setHov({ edge: e.id })}>
              <KindIcon kind={e.nbCol.kind} size={11} />
              <span className="sm-nr-n mono">{e.nbCol.name}</span>
              <span className="sm-nr-v mono dim">{dir === "in" ? `→ ${e.cCol}` : `← ${e.fkCol}`}</span>
            </div>
          ))}
        </div>
      );
    });

  return (
    <div className="sm">
      <header className="sm-head">
        <div className="sm-title">
          <h1 className="mono">
            <span className="dim">{table.schema}.</span>
            {table.name}
          </h1>
          {table.kind !== "table" && <span className="sm-kind">{table.kind}</span>}
          {table.comment && <span className="sm-comment">{table.comment}</span>}
        </div>
        <TableStat table={table} conn={conn.id} />
        <button className="btn outline" onClick={() => useStore.getState().openPage({ ws: "browse", table: table.id, pk: null })}>
          <Rows size={13} weight="bold" />
          Browse rows
        </button>
      </header>

      <div className="sm-map" ref={map}>
        <div className="sm-stage" key={table.id}>
          <div className="sm-grid">
            <div className="sm-col sm-l" data-clip>
              <div className="label sm-sec">Referenced by</div>
              {left.length ? (
                side(left, "in")
              ) : (
                <div className="sm-empty">
                  <LinkBreak size={16} />
                  <b>Nothing references {table.name}</b>
                  <span>No foreign key in this database points here.</span>
                </div>
              )}
            </div>

            <div className="sm-col sm-c" data-clip>
              <div className="sm-box">
                <div className="sm-box-h">
                  <span className="mono">{table.name}</span>
                  <span className="dim mono">{table.columns.length}</span>
                </div>
                {table.columns.map((c) => (
                  <div
                    key={c.name}
                    className={`sm-cr${hotCols.has(c.name) || hov?.col === c.name ? " hot" : ""}`}
                    data-col={c.name}
                    onMouseEnter={() => setHov({ col: c.name })}
                    onMouseLeave={() => setHov(null)}
                  >
                    <KindIcon kind={c.kind} size={12} />
                    <span className="sm-cr-n mono">
                      {c.name}
                      {c.nullable && (
                        <i className="sm-null" data-tip="Nullable" role="img" aria-label="Nullable">
                          ?
                        </i>
                      )}
                    </span>
                    <span className="sm-cr-t mono dim" data-tip={c.type}>
                      {c.type}
                    </span>
                    <span className="sm-cr-m mono">
                      {c.pk && <b className="pk">PK</b>}
                      {c.fk && <b className="fk">FK</b>}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="sm-col sm-r" data-clip>
              <div className="label sm-sec">References</div>
              {right.length ? (
                side(right, "out")
              ) : (
                <div className="sm-empty">
                  <LinkBreak size={16} />
                  <b>{table.name} references nothing</b>
                  <span>It has no foreign key columns.</span>
                </div>
              )}
            </div>
          </div>

          <svg className="sm-svg" aria-hidden>
            {edges.map((e) => {
              const g = geo[e.id];
              if (!g) return null;
              const hot = hotEdges.has(e.id);
              const dx = Math.max(40, (g.x2 - g.x1) / 2);
              const d = `M${g.x1} ${g.y1}C${g.x1 + dx} ${g.y1} ${g.x2 - dx} ${g.y2} ${g.x2} ${g.y2}`;
              return (
                <g key={e.id} className={`sm-edge${hot ? " hot" : ""}${anyHot && !hot ? " dim" : ""}${g.off ? " off" : ""}`}>
                  <path d={d} className="sm-line" />
                  <path d={glyph(g.x1, g.y1, 1, e.many)} className="sm-glyph" />
                  <path d={glyph(g.x2, g.y2, -1, false)} className="sm-glyph" />
                  <path d={d} className="sm-hit" onMouseEnter={() => setHov({ edge: e.id })} onMouseLeave={() => setHov(null)} />
                </g>
              );
            })}
          </svg>

          {edges.map((e) => {
            const g = geo[e.id];
            if (!g || !hotEdges.has(e.id)) return null;
            const info = fkInfo(e.owner, e.fkCol);
            return (
              <div key={e.id} className="sm-lab mono" style={{ left: (g.x1 + g.x2) / 2, top: (g.y1 + g.y2) / 2 }}>
                <span className="dim">{info ? info.name : `${e.fkCol} (no declared constraint)`}</span>
                {info?.rule && <b>{info.rule}</b>}
              </div>
            );
          })}
        </div>
      </div>

      <section className="sm-det">
        <div className="sm-det-col">
          <div className="label sm-sec">Indexes</div>
          {table.indexes.length ? (
            table.indexes.map((i) => (
              <div key={i.name} className="sm-dr mono" data-tip={`${i.name} (${i.columns.join(", ")})${i.where ? ` WHERE ${i.where}` : ""}`}>
                <span className="sm-dr-n">{i.name}</span>
                <span className="sm-dr-d dim2">({i.columns.join(", ")})</span>
                {i.where && <span className="sm-dr-w dim">WHERE {i.where}</span>}
                <span className="sm-dr-f">
                  {i.unique && <b>unique</b>}
                  <span className="dim">{i.method}</span>
                </span>
              </div>
            ))
          ) : (
            <div className="sm-dr dim">No indexes</div>
          )}
        </div>
        <div className="sm-det-col">
          <div className="label sm-sec">Constraints</div>
          {table.constraints.length ? (
            table.constraints.map((k) => (
              <div key={k.name} className="sm-dr mono" data-tip={`${k.name}: ${k.def}`}>
                <span className="sm-ct">{k.type}</span>
                <span className="sm-dr-n">{k.name}</span>
                <span className="sm-dr-d dim2">{k.def}</span>
              </div>
            ))
          ) : (
            <div className="sm-dr dim">No constraints</div>
          )}
        </div>
      </section>
    </div>
  );
}
