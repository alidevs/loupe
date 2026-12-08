// The app's context menus: one at a time, drawn as Loupe's popover (styles/base.css .pop), at the pointer or under the
// control that opened it, kept inside the window. ↑↓ (and Home/End) move between enabled items, Return or Space choose,
// Escape or a press outside closes. While it is open it has the keyboard: keys never reach the grid or editor behind it.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { create } from "zustand";
import { useStore } from "../store";
import { Popover } from "./Popover";

export type MenuItem =
  | { label: string; icon?: ReactNode; hint?: string; disabled?: boolean; action: () => void }
  | { heading: string }
  | "-";

const useMenu = create<{ at: DOMRect; items: MenuItem[] } | null>(() => null);

/** Opens a menu at the pointer of a mouse event (right-click), or under an element. Replaces any menu already open. */
export function openMenu(where: { clientX: number; clientY: number } | Element, items: MenuItem[]) {
  const at = where instanceof Element ? where.getBoundingClientRect() : new DOMRect(where.clientX, where.clientY - 4, 0, 0);
  useMenu.setState({ at, items }, true);
}

export const closeMenu = () => useMenu.setState(null, true);

/** The keyboard's way to a right-click menu: the Menu key or ⇧F10 on a focused element opens it under that element. */
export function menuKey(e: React.KeyboardEvent, open: (under: Element) => void) {
  if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
  e.preventDefault();
  open(e.currentTarget);
}

const actionable = (i: MenuItem): i is Extract<MenuItem, { action: () => void }> => typeof i === "object" && "action" in i && !i.disabled;

/** Mounted once (App). */
export function ContextMenuHost() {
  const m = useMenu();
  // A menu belongs to the page it was opened over: switching page or connection tab (a menu bar item, a shortcut) closes it.
  useEffect(() => useStore.subscribe((s, p) => void ((s.page !== p.page || s.active !== p.active) && closeMenu())), []);
  return m ? <Menu key={`${m.at.x},${m.at.y},${m.items.length}`} at={m.at} items={m.items} /> : null;
}

function Menu({ at, items }: { at: DOMRect; items: MenuItem[] }) {
  const [hot, setHot] = useState(-1);
  const hotRef = useRef(hot);
  hotRef.current = hot;
  const choose = (i: number) => {
    const it = items[i];
    if (!actionable(it)) return;
    closeMenu();
    it.action();
  };
  useEffect(() => {
    const ok = items.map((it, i) => (actionable(it) ? i : -1)).filter((i) => i >= 0);
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") return; // Popover closes it
      const cur = ok.indexOf(hotRef.current);
      let next: number | null = null;
      if (e.key === "ArrowDown") next = ok[cur < 0 ? 0 : (cur + 1) % ok.length];
      else if (e.key === "ArrowUp") next = ok[cur < 0 ? ok.length - 1 : (cur - 1 + ok.length) % ok.length];
      else if (e.key === "Home") next = ok[0];
      else if (e.key === "End") next = ok[ok.length - 1];
      else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        if (hotRef.current >= 0) choose(hotRef.current);
        return;
      }
      // Every other key stays with the menu too, so nothing behind it moves or runs.
      e.preventDefault();
      e.stopPropagation();
      if (next != null) setHot((hotRef.current = next));
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [items]);
  return (
    <Popover at={at} onClose={closeMenu} className="ctx">
      <div role="menu" onContextMenu={(e) => e.preventDefault()}>
        {items.map((it, i) =>
          it === "-" ? (
            <hr key={i} />
          ) : "heading" in it ? (
            <div key={i} className="head label">
              {it.heading}
            </div>
          ) : (
            <button key={i} role="menuitem" className={`item${i === hot ? " hot" : ""}`} disabled={it.disabled} onMouseEnter={() => setHot(i)} onMouseLeave={() => setHot(-1)} onClick={() => choose(i)}>
              {it.icon ?? <span className="ctx-ico" />}
              <span className="grow">{it.label}</span>
              {it.hint && <span className="ctx-hint">{it.hint}</span>}
            </button>
          ),
        )}
      </div>
    </Popover>
  );
}
