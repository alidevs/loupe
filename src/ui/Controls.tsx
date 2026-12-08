import { useEffect, type ReactNode, type RefObject } from "react";

/** A settings row: what it is on the left, the control on the right. */
export function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="st-row">
      <div className="st-lab">
        <div className="st-name">{label}</div>
        {hint && <div className="st-hint">{hint}</div>}
      </div>
      <div className="st-ctl">{children}</div>
    </div>
  );
}

/** A segmented choice. `disabled` lists the values that cannot be picked now; `describedBy` is the id of the text that says why. */
export function Seg<T extends string | number>({ value, options, onChange, label, disabled = [], className, describedBy }: { value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void; label: string; disabled?: readonly T[]; className?: string; describedBy?: string }) {
  return (
    <div className={className ? `seg ${className}` : "seg"} role="radiogroup" aria-label={label} aria-describedby={describedBy}>
      {options.map(([v, text]) => (
        <button key={String(v)} role="radio" aria-checked={v === value} data-v={String(v)} disabled={disabled.includes(v)} className={v === value ? "on" : ""} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

export function Switch({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button role="switch" aria-checked={on} aria-label={label} disabled={disabled} className={`st-switch${on ? " on" : ""}`} onClick={() => onChange(!on)}>
      <i />
    </button>
  );
}

/** Escape closes the sheet in front, and only that one. Sheets stack in the order they open, so the last scrim is the top; a sheet below leaves the key to the one above. */
export function useSheetEscape(scrim: RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const all = document.querySelectorAll(".scrim");
      if (all[all.length - 1] !== scrim.current) return;
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
}
