import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ClockCounterClockwise, Code, Database, PaintBrush, Robot, X } from "@phosphor-icons/react";
import { api, isDbError, type ExportFormat } from "../data/api";
import { MAX_ROW_LIMIT, useGlass, useSettings } from "../data/settings";
import { FAMILIES } from "../data/themes";
import { plural } from "../lib/format";
import { useStore } from "../store";
import { Row, Seg, Switch, useSheetEscape } from "../ui/Controls";
import { AiAccess } from "./AiAccess";
import { lookOf, useStudio } from "../data/studio";
import { ground, wash } from "../data/look";
import "../styles/settings.css";

type Section = "appearance" | "data" | "editor" | "history" | "ai";
const SECTIONS: { id: Section; label: string; icon: typeof Code }[] = [
  { id: "appearance", label: "Appearance", icon: PaintBrush },
  { id: "data", label: "Data", icon: Database },
  { id: "editor", label: "Editor", icon: Code },
  { id: "history", label: "History", icon: ClockCounterClockwise },
  { id: "ai", label: "AI Access", icon: Robot },
];

/** Mounted once by the shell; draws the sheet while the store's settingsOpen is set (⌘, or the palette). */
export function SettingsHost() {
  const open = useStore((s) => s.settingsOpen);
  return open ? <Sheet /> : null;
}

function Sheet() {
  const [section, setSection] = useState<Section>("appearance");
  const close = () => useStore.getState().set({ settingsOpen: false });
  const scrim = useRef<HTMLDivElement>(null);
  useSheetEscape(scrim, close);
  const Pane = { appearance: Appearance, data: Data, editor: Editor, history: HistoryPane, ai: AiAccess }[section];
  const current = SECTIONS.find((x) => x.id === section)!;
  return createPortal(
    <div className="scrim st-scrim" ref={scrim} onMouseDown={close}>
      <div className="st" role="dialog" aria-modal="true" aria-label="Settings" onMouseDown={(e) => e.stopPropagation()}>
        <nav className="st-nav" aria-label="Settings sections">
          <div className="label st-navhead">Settings</div>
          {SECTIONS.map((x) => (
            <button key={x.id} className={`st-nav-item${x.id === section ? " on" : ""}`} aria-current={x.id === section ? "page" : undefined} onClick={() => setSection(x.id)}>
              <x.icon size={15} weight={x.id === section ? "fill" : "regular"} />
              {x.label}
            </button>
          ))}
        </nav>
        <div className="st-main">
          <header className="st-head">
            <span className="st-title">{current.label}</span>
            <button className="btn icon" onClick={close} aria-label="Close settings" data-tip="Close  Esc">
              <X size={14} weight="bold" />
            </button>
          </header>
          <div className="st-pane" key={section}>
            <Pane />
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* Appearance ------------------------------------------------------------------ */
/** Themes, light and dark, Liquid Glass and colour all live in Theme Studio; this pane says what is on and opens it. */
function Appearance() {
  const { theme, themeVariant, appearance, glass, glassContrast, set } = useSettings();
  const glassState = useGlass((s) => s.state);
  const colour = useStudio((s) => s.themes.find((t) => t.id === s.global)?.name);
  const f = FAMILIES.find((x) => x.id === theme)!;
  const variant = f.variants.find((x) => x.id === themeVariant)?.name;
  const mode = { system: "follows the Mac", light: "light", dark: "dark" }[appearance];
  return (
    <>
      <Row label="Theme" hint={`${f.name}${variant ? ` ${variant}` : `, ${mode}`}${colour ? ` · ${colour}` : ""}${glass ? " · Liquid Glass" : ""}`}>
        <button
          className="btn outline"
          onClick={() => {
            useStore.getState().set({ settingsOpen: false });
            useStudio.setState({ open: true });
          }}
        >
          <StudioSwatch />
          Open Theme Studio
        </button>
      </Row>
      <Row label="Glass contrast" hint={!glass ? "Available with Liquid Glass." : glassState === "reduced" ? "Not available while macOS keeps Loupe opaque." : "Stronger tints, separators, quiet text and selection."}>
        <Switch label="Glass contrast" on={glass && glassContrast} disabled={!glass || glassState === "reduced"} onChange={(v) => set({ glassContrast: v })} />
      </Row>
    </>
  );
}
/** The look every connection shows, as it lands in the chrome (deepened a little so a whisper still shows). */
function StudioSwatch() {
  const look = useStudio((s) => lookOf(s.global, s));
  useSettings((s) => s.appearance);
  return <i className="lz-sw" style={{ background: look ? wash({ ...look, intensity: Math.max(0.5, look.intensity) }, ground(), false) : undefined }} />;
}
/* Data ------------------------------------------------------------------------ */
const FORMATS: [ExportFormat, string][] = [
  ["tsv", "TSV"],
  ["csv", "CSV"],
  ["json", "JSON"],
  ["jsonl", "JSON Lines"],
];
const LIMITS = [1000, 2000, 5000, 10000];

/** The presets, and Custom: a number field in the presets' place only while the limit is not one of them. */
function RowLimit() {
  const { rowLimit, set } = useSettings();
  const [custom, setCustom] = useState(!LIMITS.includes(rowLimit));
  const [text, setText] = useState(String(rowLimit));
  useEffect(() => setText(String(rowLimit)), [rowLimit]);
  const commit = () => {
    const n = Math.round(Number(text.replace(/[,\s]/g, "")));
    const next = Number.isFinite(n) && n >= 1 && n <= MAX_ROW_LIMIT ? n : rowLimit;
    set({ rowLimit: next });
    setText(String(next));
    // A preset typed in shows as that preset.
    setCustom(!LIMITS.includes(next));
  };
  return (
    <div className="st-limit">
      <Seg
        label="Row limit"
        value={custom ? 0 : rowLimit}
        options={[...LIMITS.map((n) => [n, n.toLocaleString("en-US")] as const), [0, "Custom"] as const]}
        onChange={(n) => (n ? (setCustom(false), set({ rowLimit: n })) : setCustom(true))}
      />
      {custom && (
        <label className="field st-num" data-tip="Any number up to 50,000">
          <input
            autoFocus
            inputMode="numeric"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            autoComplete="off"
            aria-label="Custom row limit"
          />
        </label>
      )}
    </div>
  );
}

function Data() {
  const s = useSettings();
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <>
      <Row label="Copy format" hint="What copying rows puts on the clipboard.">
        <Seg label="Copy format" value={s.copyFormat} options={FORMATS} onChange={(v) => s.set({ copyFormat: v })} />
      </Row>
      <Row label="Default export format" hint="The format Export starts with. Another can still be chosen when exporting.">
        <Seg label="Default export format" value={s.exportFormat} options={FORMATS} onChange={(v) => s.set({ exportFormat: v })} />
      </Row>
      <Row label="Header row" hint="Start CSV and TSV copies and exports with the column names.">
        <Switch label="Header row" on={s.copyHeaders} onChange={(v) => s.set({ copyHeaders: v })} />
      </Row>
      <Row label="SQL row limit" hint="Rows a query returns when it has no LIMIT of its own. A query with a LIMIT can return up to 50,000.">
        <RowLimit />
      </Row>
      <Row label="NULL display" hint="How NULL appears in grids and the inspector. Copies and exports are not affected.">
        <Seg
          label="NULL display"
          value={s.nullDisplay}
          options={[
            ["badge", "Badge"],
            ["text", "Text"],
            ["blank", "Blank"],
          ]}
          onChange={(v) => s.set({ nullDisplay: v })}
        />
      </Row>
      <Row label="Time zone" hint={`Timestamps that carry a zone. This Mac is on ${zone}. Values without a zone always show as stored.`}>
        <Seg
          label="Time zone"
          value={s.timeZone}
          options={[
            ["local", "This Mac"],
            ["utc", "UTC"],
            ["server", "As stored"],
          ]}
          onChange={(v) => s.set({ timeZone: v })}
        />
      </Row>
    </>
  );
}

/* Editor ---------------------------------------------------------------------- */
const SIZES = [11, 12, 12.5, 13, 14, 16];

function Editor() {
  const s = useSettings();
  return (
    <>
      <Row label="Font size">
        <Seg label="Font size" value={s.editorFontSize} options={SIZES.map((n) => [n, String(n)] as const)} onChange={(v) => s.set({ editorFontSize: v })} />
      </Row>
      <Row label="Tab width">
        <Seg
          label="Tab width"
          value={s.editorTabWidth}
          options={[
            [2, "2 spaces"],
            [4, "4 spaces"],
          ]}
          onChange={(v) => s.set({ editorTabWidth: v })}
        />
      </Row>
      <Row label="Complete while typing" hint="Off: suggestions open only when you press ⌃Space.">
        <Switch label="Complete while typing" on={s.completeWhileTyping} onChange={(v) => s.set({ completeWhileTyping: v })} />
      </Row>
      <Row label="Keyword case" hint="Case of SQL keywords that completion inserts.">
        <Seg
          label="Keyword case"
          value={s.keywordCase}
          options={[
            ["lower", "lowercase"],
            ["upper", "UPPERCASE"],
          ]}
          onChange={(v) => s.set({ keywordCase: v })}
        />
      </Row>
    </>
  );
}

/* History --------------------------------------------------------------------- */
const DAYS = [7, 30, 90, 365];
const MAX_ENTRIES = [10_000, 50_000, 100_000];

function HistoryPane() {
  const s = useSettings();
  const [days, setDays] = useState(30);
  const [ask, setAsk] = useState<"all" | "older" | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const clear = async (beforeMs: number | null) => {
    setAsk(null);
    try {
      const n = await api.historyClear(beforeMs);
      setResult(n === 0 ? "Nothing to clear." : `Cleared ${plural(n, "entry", "entries")}.`);
    } catch (e) {
      setResult(isDbError(e) ? e.message : "Could not clear the history.");
    }
  };
  return (
    <>
      <Row label="Keep entries for" hint="Older entries are removed automatically.">
        <Seg label="Retention" value={s.historyRetentionDays} options={DAYS.map((n) => [n, `${n} days`] as const)} onChange={(v) => s.set({ historyRetentionDays: v })} />
      </Row>
      <Row label="Keep at most" hint="The oldest entries go first when the history grows past this.">
        <Seg label="Maximum entries" value={s.historyMaxEntries} options={MAX_ENTRIES.map((n) => [n, n.toLocaleString("en-US")] as const)} onChange={(v) => s.set({ historyMaxEntries: v })} />
      </Row>
      <Row label="Show internal queries" hint="Queries Loupe runs to load schemas, names and records. Hidden in History unless this is on.">
        <Switch label="Show internal queries by default" on={s.historyShowInternal} onChange={(v) => s.set({ historyShowInternal: v })} />
      </Row>
      <Row label="Clear older entries" hint="Clear entries older than the chosen age. This cannot be undone.">
        <Seg label="Clear older than" value={days} options={DAYS.map((n) => [n, `${n} days`] as const)} onChange={setDays} />
        {ask === "older" ? (
          <div className="st-actions">
            <span className="cs-confirm">Clear entries older than {days} days?</span>
            <button className="btn" autoFocus onClick={() => setAsk(null)}>
              Cancel
            </button>
            <button className="btn outline cs-danger" onClick={() => clear(Date.now() - days * 86_400_000)}>
              Clear
            </button>
          </div>
        ) : (
          <button className="btn outline" onClick={() => (setResult(null), setAsk("older"))}>
            Clear older than {days} days
          </button>
        )}
      </Row>
      <Row label="Clear history" hint="Clear every entry. This cannot be undone.">
        {ask === "all" ? (
          <div className="st-actions">
            <span className="cs-confirm">Clear every entry?</span>
            <button className="btn" autoFocus onClick={() => setAsk(null)}>
              Cancel
            </button>
            <button className="btn outline cs-danger" onClick={() => clear(null)}>
              Clear history
            </button>
          </div>
        ) : (
          <button className="btn outline cs-danger" onClick={() => (setResult(null), setAsk("all"))}>
            Clear history
          </button>
        )}
        {result && <span className="st-result" role="status">{result}</span>}
      </Row>
    </>
  );
}
