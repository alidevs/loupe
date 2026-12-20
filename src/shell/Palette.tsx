import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowCounterClockwise, ArrowRight, ArrowsLeftRight, BracketsCurly, ChartBar, Code, Database, Eye, GearSix, GitDiff, Graph, PaintBrush, Plus, Pulse, Robot, Rows, Table as TableIcon, ClockCounterClockwise, SidebarSimple, X } from "@phosphor-icons/react";
import { createPortal } from "react-dom";
import { KEY, tableById, titleOf } from "../data/model";
import { useLive } from "../data/live";
import { loadedRows } from "../browse/usePages";
import { openWorkspace, recordOf, resolve, useLoc, useStore } from "../store";
import { editConnection } from "./Connections";
import { openDashboard, useDashboards } from "../dash/model";
import { NEW_TAB_EVENT } from "../data/tabs";
import { plural } from "../lib/format";
import { newQueryPage, reopenClosedQuery } from "../views/SqlView";
import { useStudio } from "../data/studio";

interface Cmd {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: ReactNode;
  run: () => void;
}

/** Subsequence match, scored so prefix and word-start hits rank first. */
function score(q: string, s: string) {
  if (!q) return 1;
  const t = s.toLowerCase();
  const i = t.indexOf(q);
  if (i === 0) return 100;
  if (i > 0) return 60 - i / 10;
  let j = 0;
  for (const ch of t) if (ch === q[j]) j++;
  return j === q.length ? 10 : 0;
}

export function Palette() {
  const loc = useLoc();
  // The palette opens anywhere; a session on screen adds its tables, records and workspaces.
  useLive((s) => s.sessions[loc.conn]);
  useLive((s) => s.configs);
  const open = resolve(loc);
  const history = useStore((s) => s.history);
  const marks = useStore((s) => s.marks);
  const { go, set, openPage } = useStore.getState();
  const dashboards = useDashboards((s) => s.all);
  const [q, setQ] = useState("");
  const [hot, setHot] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const close = () => set({ palette: false });

  const cmds = useMemo<Cmd[]>(() => {
    const out: Cmd[] = [];
    if (open) {
      const { db, conn } = open;
      const rec = recordOf(conn.id, db, loc.table, loc.pk);
      const cur = tableById(db, loc.table);
      // Going anywhere from here also leaves a JSON view that was open over the old place.
      const away = { doc: null, compare: null, path: [] };
      if (rec)
        for (const c of rec.table.columns.filter((c) => c.kind === "json" && rec.row[c.name] != null))
          out.push({ id: `json:${c.name}`, group: "This record", label: `Expand ${c.name}`, hint: titleOf(rec.table, rec.row), icon: <BracketsCurly size={14} />, run: () => go({ doc: { table: rec.table.id, pk: loc.pk!, col: c.name }, path: [], compare: null }) });
      if (cur && marks.length === 2)
        for (const c of cur.columns.filter((c) => c.kind === "json"))
          out.push({ id: `cmp:${c.name}`, group: "This record", label: `Compare ${c.name} of the marked rows`, icon: <ArrowsLeftRight size={14} />, run: () => go({ doc: { table: cur.id, pk: marks[0], col: c.name }, compare: { table: cur.id, pk: marks[1], col: c.name }, path: [] }) });
      const seen = new Set<string>();
      for (let i = history.length - 1; i >= 0; i--) {
        const h = history[i];
        if (h.pk == null || h.conn !== loc.conn || h.db !== loc.db) continue;
        const key = `${h.table}:${h.pk}`;
        if (seen.has(key) || seen.size >= 5) continue;
        seen.add(key);
        const r = recordOf(h.conn, db, h.table, h.pk);
        if (r) out.push({ id: `rec:${key}`, group: "Recent records", label: titleOf(r.table, r.row), hint: r.table.name, icon: <ClockCounterClockwise size={14} />, run: () => openPage({ ws: "browse", table: h.table, pk: h.pk }) });
      }
      for (const t of db.tables) out.push({ id: `t:${t.id}`, group: "Tables", label: t.id, hint: t.kind === "table" ? plural(t.columns.length, "column") : t.kind, icon: t.kind === "table" ? <TableIcon size={14} /> : <Eye size={14} />, run: () => openPage({ ws: "browse", table: t.id, pk: null }) });
      // Rows already loaded in the current table are findable by name; nothing else is queried from here.
      if (cur?.title)
        for (const r of loadedRows(conn.id, cur.id).slice(0, 500)) {
          const key = String(r[KEY]);
          out.push({ id: `r:${cur.id}:${key}`, group: "Records", label: titleOf(cur, r), hint: `loaded in ${cur.name}`, icon: <ArrowRight size={14} />, run: () => go({ ws: "browse", table: cur.id, pk: key, ...away }) });
        }
      out.push(
        { id: "ws:browse", group: "Workspaces", label: "Browse", hint: "⌘1", icon: <Rows size={14} />, run: () => (go(away), openWorkspace("browse")) },
        { id: "ws:sql", group: "Workspaces", label: "Query", hint: "⌘2", icon: <Code size={14} />, run: () => openWorkspace("sql") },
        { id: "ws:schema", group: "Workspaces", label: "Relationships", hint: "⌘3", icon: <Graph size={14} />, run: () => openWorkspace("schema") },
        { id: "ws:activity", group: "Workspaces", label: "Sessions", hint: "⌘7", icon: <Pulse size={14} />, run: () => openWorkspace("activity") },
      );
    }
    // Dashboards are local: they are reachable for the tab's connection with or without a session.
    if (useLive.getState().configs.some((c) => c.id === loc.conn)) {
      out.push({ id: "ws:dashboard", group: "Workspaces", label: "Dashboards", hint: "⌘6", icon: <ChartBar size={14} />, run: () => openWorkspace("dashboard") });
      for (const d of dashboards.filter((d) => d.connection === loc.conn)) out.push({ id: `dash:${d.id}`, group: "Dashboards", label: d.name, hint: plural(d.widgets.length, "widget"), icon: <ChartBar size={14} />, run: () => openDashboard(d.id) });
    }
    out.push(
      { id: "ws:history", group: "Workspaces", label: "History", hint: "⌘Y", icon: <ClockCounterClockwise size={14} />, run: () => openWorkspace("history") },
      { id: "ws:drift", group: "Workspaces", label: "Schema drift", hint: "⌘5", icon: <GitDiff size={14} />, run: () => openWorkspace("drift") },
      { id: "c:switch", group: "Connections", label: "Switch connection", hint: "⌘K", icon: <Database size={14} />, run: () => queueMicrotask(() => window.dispatchEvent(new Event(NEW_TAB_EVENT))) },
      { id: "c:manager", group: "Connections", label: "Connections: manage, edit, test", hint: "⌘0", icon: <Database size={14} />, run: () => set({ manager: true }) },
      { id: "c:new", group: "Connections", label: "New connection", icon: <Plus size={14} />, run: () => editConnection(null) },
    );
    if (useStore.getState().active) {
      out.push(
        { id: "q:new", group: "Pages", label: "New query", hint: "⌘T", icon: <Code size={14} />, run: newQueryPage },
        { id: "q:reopen", group: "Pages", label: "Reopen closed query", hint: "⌘⇧T", icon: <ArrowCounterClockwise size={14} />, run: () => void (reopenClosedQuery() || useStore.getState().notify("No closed query to reopen.")) },
      );
      if (useStore.getState().page) out.push({ id: "q:close", group: "Pages", label: "Close this page", hint: "⌘W", icon: <X size={14} />, run: () => queueMicrotask(() => useStore.getState().closePage(useStore.getState().page)) });
    }
    if (open) out.push({ id: "a:insp", group: "Actions", label: "Toggle record inspector", hint: "⌘I", icon: <SidebarSimple size={14} />, run: () => set({ inspector: !useStore.getState().inspector }) });
    out.push({ id: "a:settings", group: "Actions", label: "Settings", hint: "⌘,", icon: <GearSix size={14} />, run: () => set({ settingsOpen: true }) });
    out.push({ id: "a:studio", group: "Actions", label: "Theme Studio", icon: <PaintBrush size={14} />, run: () => useStudio.setState({ open: true }) });
    out.push({ id: "a:ai-activity", group: "Actions", label: "AI Activity", icon: <Robot size={14} />, run: () => set({ aiActivityOpen: true }) });
    return out;
  }, [open?.db, open?.conn.id, loc, history, marks, go, set, dashboards]);

  const needle = q.trim().toLowerCase();
  const results = useMemo(() => {
    const scored = cmds.map((c) => ({ c, s: Math.max(score(needle, c.label), score(needle, c.hint ?? "") * 0.5) })).filter((x) => x.s > 0);
    if (needle) scored.sort((a, b) => b.s - a.s);
    const list = scored.map((x) => x.c).filter((c) => needle || c.group !== "Records");
    return list.slice(0, needle ? 40 : 30);
  }, [cmds, needle]);

  useEffect(() => setHot(0), [needle]);
  useEffect(() => {
    listRef.current?.querySelector(".hot")?.scrollIntoView({ block: "nearest" });
  }, [hot]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") (e.preventDefault(), setHot((h) => Math.min(results.length - 1, h + 1)));
    else if (e.key === "ArrowUp") (e.preventDefault(), setHot((h) => Math.max(0, h - 1)));
    else if (e.key === "Enter" && results[hot]) {
      results[hot].run();
      close();
    }
  };

  let lastGroup = "";
  return createPortal(
    <div className="scrim" onMouseDown={close}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Go to anything" onMouseDown={(e) => e.stopPropagation()}>
        <input autoFocus aria-label="Go to anything" placeholder="Tables, records, JSON documents, actions" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} />
        <div className="pal-list" ref={listRef}>
          {results.map((c, i) => {
            const head = !needle && c.group !== lastGroup ? c.group : null;
            lastGroup = c.group;
            return (
              <div key={c.id}>
                {head && <div className="pal-group label">{head}</div>}
                <button className={`pal-item ${i === hot ? "hot" : ""}`} onMouseMove={() => setHot(i)} onClick={() => (c.run(), close())}>
                  <span className="pi-ico">{c.icon}</span>
                  <span className="pi-label">{c.label}</span>
                  {c.hint && <span className="pi-hint">{c.hint}</span>}
                </button>
              </div>
            );
          })}
          {!results.length && <div className="pal-empty">Nothing matches “{q}”.</div>}
        </div>
      </div>
    </div>,
    document.body,
  );
}

const SHORTCUTS: [string, [string, string][]][] = [
  ["Everywhere", [["⌘P", "Go to anything"], ["⌘K", "Switch connection"], ["⌘0", "Connections"], ["⌘1 – ⌘3", "Browse, Query, Relationships"], ["⌘5", "Schema drift"], ["⌘6", "Dashboards"], ["⌘7", "Sessions, waits and blocking"], ["⌘Y", "History"], ["⌘T", "New query, in the database in front"], ["⌘⇧T", "Reopen the last closed query"], ["⌘⇧]  ⌘⇧[", "Next and previous connection"], ["⌘⌥→  ⌘⌥←", "Next and previous page"], ["⌘⌥⇧→  ⌘⌥⇧←", "Move the page"], ["⌘W", "Close the page"], ["⌘[  ⌘]", "Back and forward along the trail"], ["⌘,", "Settings"], ["/", "Filter tables"], ["?", "This sheet"]]],
  ["Browse", [["↑ ↓  ← →", "Move between rows and cells"], ["↵  F2", "Edit the selected cell; with only a row selected, open the record"], ["Esc", "Clear the selection, close the inspector"], ["⌘ click", "Mark rows to compare (two)"], ["⌘D", "Compare marked rows"], ["⌘J", "Expand the record's JSON"], ["⌘I", "Toggle the inspector"]]],
  ["JSON view", [["Esc", "Close, or end a search"], ["⌥1 – ⌥4", "Inspect, Tree, Table, Raw"], ["← →", "Previous and next sibling"], ["⌫  or  ⌘↑", "Up one level"], ["⌘F", "Search keys and values"], ["↵  ⇧↵", "Next and previous match"], ["⌘D", "Compare with another document"], ["⌘⇧C", "Copy path as SQL"]]],
  ["Query", [["⌘↵", "Run the selection, else the statement at the caret"], ["⌘⇧↵", "Run every statement, in order"], ["click a gutter number", "Check a statement for Checked Statements"], ["⌥←  ⌥→", "Previous and next result of a batch"], ["⌘E", "Explain its plan (nothing runs)"], ["⌥⇧F", "Format the selection, else everything"], ["⌘.", "Cancel (the rest of a batch too)"]]],
  ["Query editor", [["⌘⇧K", "Delete line"], ["⌘D  ⌘⇧L", "Select next, or every, occurrence"], ["⌘/", "Toggle line comment"], ["⌘[  ⌘]", "Outdent and indent (not Back and Forward in the editor)"], ["⌥↑  ⌥↓", "Move the line"], ["⌥⇧↑  ⌥⇧↓", "Copy the line"], ["⌘L", "Select the line"], ["⌘F", "Find"]]],
];

export function Help() {
  const set = useStore((s) => s.set);
  return createPortal(
    <div className="scrim" onMouseDown={() => set({ help: false })}>
      <div className="help" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onMouseDown={(e) => e.stopPropagation()}>
        <div className="help-title">Keyboard shortcuts</div>
        <div className="help-cols">
          {SHORTCUTS.map(([group, items]) => (
            <section key={group}>
              <div className="label">{group}</div>
              {items.map(([k, v]) => (
                <div key={v} className="help-row">
                  <span>{v}</span>
                  <kbd>{k}</kbd>
                </div>
              ))}
            </section>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}
