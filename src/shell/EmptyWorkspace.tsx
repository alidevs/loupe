// A connection tab with every page closed. The tab and its session stay; nothing reopens until the user picks something.
import { useMemo, useRef, useState } from "react";
import { CaretRight, Code, Eye, Rows, Table as TableIcon } from "@phosphor-icons/react";
import { count } from "../lib/format";
import { openWorkspace, useDb, useStore } from "../store";
import "../styles/empty.css";

export function EmptyWorkspace() {
  const { db, conn } = useDb();
  const [choosing, setChoosing] = useState(false);
  const [q, setQ] = useState("");
  const [hot, setHot] = useState(0);
  const list = useRef<HTMLDivElement>(null);

  const tables = useMemo(() => {
    const n = q.trim().toLowerCase();
    return db.tables.filter((t) => !n || `${t.schema}.${t.name}`.toLowerCase().includes(n));
  }, [db, q]);
  const qualify = conn.engine === "postgres" && db.schemas.length > 1;
  const browse = (id: string) => useStore.getState().openPage({ ws: "browse", table: id, pk: null });

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = Math.max(0, Math.min(tables.length - 1, hot + (e.key === "ArrowDown" ? 1 : -1)));
      setHot(next);
      list.current?.children[next]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && tables[hot]) browse(tables[hot].id);
    else if (e.key === "Escape") (e.stopPropagation(), setChoosing(false), setQ(""));
  };

  return (
    <div className="ew">
      <div className="ew-in">
        <h2 className="ew-title">No pages open</h2>
        <p className="ew-note">
          Every page in <b>{conn.name}</b> is closed. The connection to <span className="mono">{db.name}</span> stays open.
        </p>
        <div className="ew-acts">
          <button className="ew-act" onClick={() => openWorkspace("sql")}>
            <Code size={16} />
            <span className="ew-act-t">
              <b>New query</b>
              <span>Write and run SQL, or explain its plan.</span>
            </span>
            <kbd>⌘2</kbd>
          </button>
          <button className={`ew-act${choosing ? " on" : ""}`} aria-expanded={choosing} onClick={() => setChoosing((c) => !c)} disabled={!db.tables.length}>
            <Rows size={16} />
            <span className="ew-act-t">
              <b>Browse a table</b>
              <span>{db.tables.length ? `Choose one of ${count(db.tables.length)} tables and views.` : "No tables or views are visible to this user."}</span>
            </span>
            <CaretRight size={11} weight="bold" className="ew-car" />
          </button>
        </div>
        {choosing && (
          <div className="ew-pick">
            <label className="field">
              <input autoFocus aria-label="Filter tables" placeholder="Filter tables" value={q} onChange={(e) => (setQ(e.target.value), setHot(0))} onKeyDown={onKey} aria-controls="ew-list" />
            </label>
            <div className="ew-list" id="ew-list" role="listbox" ref={list}>
              {tables.map((t, i) => (
                <button key={t.id} role="option" aria-selected={i === hot} className={`ew-row${i === hot ? " hot" : ""}`} onMouseEnter={() => setHot(i)} onClick={() => browse(t.id)}>
                  {t.kind.includes("view") ? <Eye size={13} className="ico" /> : <TableIcon size={13} className="ico" />}
                  <span className="nm">
                    {qualify && <span className="dim">{t.schema}.</span>}
                    {t.name}
                  </span>
                  <span className="ct mono dim">{t.estimate == null ? "" : count(t.estimate)}</span>
                </button>
              ))}
              {!tables.length && <div className="ew-none dim">Nothing matches “{q.trim()}”.</div>}
            </div>
          </div>
        )}
        <p className="ew-keys">
          Or pick a table in the sidebar <kbd>/</kbd>
          <span className="ew-dot">·</span>
          Go to anything <kbd>⌘P</kbd>
        </p>
      </div>
    </div>
  );
}
