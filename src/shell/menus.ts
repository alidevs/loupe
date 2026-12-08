// Right-click menus of the sidebar and of the database list, drawn by the app's context menu (ui/ContextMenu.tsx).
import { ArrowSquareOut, Code, PushPin, PushPinSlash, TextAa } from "@phosphor-icons/react";
import { createElement } from "react";
import type { Engine, Table } from "../data/model";
import { openSqlEditor, openWorkspace, pageLoc, useStore } from "../store";
import { openMenu } from "../ui/ContextMenu";
import { isPinned, togglePin, type Pin } from "./pins";

type At = Parameters<typeof openMenu>[0];
const icon = (C: typeof Code) => createElement(C, { size: 14 });

/** Right-click on a pinned table whose table is gone: only Unpin. */
export function stalePinMenu(e: At, pins: string, p: Pin) {
  openMenu(e, [{ label: "Unpin from Sidebar", icon: icon(PushPinSlash), action: () => togglePin(pins, p) }]);
}

/** Fired to put a table's name into the query in front; the query workspace inserts it at the caret. */
export const INSERT_EVENT = "loupe:insert-sql";

/** A table's name as SQL spells it: qualified outside PostgreSQL's public schema, quoted unless it is a plain lowercase identifier. */
export function sqlName(engine: Engine, t: Pick<Table, "schema" | "name">) {
  const q = (s: string) => (/^[a-z_][a-z0-9_]*$/.test(s) ? s : engine === "mysql" ? `\`${s.replace(/`/g, "``")}\`` : `"${s.replace(/"/g, '""')}"`);
  return engine === "mysql" || t.schema === "public" ? q(t.name) : `${q(t.schema)}.${q(t.name)}`;
}

/** Puts a name into the query in front. With another kind of page showing, the most recent query page comes forward first. */
function insertName(name: string) {
  const s = useStore.getState();
  const inQuery = s.history[s.cursor].ws === "sql";
  if (!inQuery) openWorkspace("sql");
  // The query workspace listens once it is on screen.
  setTimeout(() => window.dispatchEvent(new CustomEvent(INSERT_EVENT, { detail: name })), inQuery ? 0 : 150);
}

/** Right-click on a table: open it in Browse, put its name into a query, or pin it. Clicking it never touches a query. */
export function tableMenu(e: At, t: Table, engine: Engine, pins?: string) {
  const s = useStore.getState();
  const hasQuery = s.pages.some((p) => pageLoc(s, p)?.ws === "sql");
  const pinned = !!pins && isPinned(pins, t);
  openMenu(e, [
    { label: "Browse Rows", icon: icon(ArrowSquareOut), action: () => useStore.getState().openPage({ ws: "browse", table: t.id, pk: null }) },
    { label: "Insert Name into Query", icon: icon(TextAa), disabled: !hasQuery, hint: hasQuery ? undefined : "No query page open", action: () => insertName(sqlName(engine, t)) },
    ...(pins ? (["-", { label: pinned ? "Unpin from Sidebar" : "Pin to Sidebar", icon: icon(pinned ? PushPinSlash : PushPin), action: () => togglePin(pins, t) }] as const) : []),
  ]);
}

/** Right-click on a database name: a query page of its own in that database. `done` runs when the item is chosen (a list that opened the menu closes). */
export function databaseMenu(e: At, database: string, done?: () => void) {
  openMenu(e, [{ label: `New Query in ${database}`, icon: icon(Code), action: () => (done?.(), openSqlEditor(database)) }]);
}
