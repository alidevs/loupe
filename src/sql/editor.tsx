// The CodeMirror 6 SQL editor behind the query workspace (mode "sql") and the filter bar (mode "filter", one line).
// Every colour is a CSS token, so the dark theme needs nothing here.
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type CSSProperties, type Ref } from "react";
import { Annotation, Compartment, EditorState, Facet, Prec, RangeSet, RangeValue, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, GutterMarker, ViewPlugin, drawSelection, gutter, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, placeholder as cmPlaceholder, tooltips, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { defaultKeymap, history, historyField, historyKeymap, indentWithTab, selectLine } from "@codemirror/commands";
import { LanguageSupport, bracketMatching, indentUnit, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { MySQL, PostgreSQL } from "@codemirror/lang-sql";
import { acceptCompletion, autocompletion, closeCompletion, startCompletion } from "@codemirror/autocomplete";
import { highlightSelectionMatches, search, searchKeymap, selectNextOccurrence, selectSelectionMatches } from "@codemirror/search";
import { setDiagnostics } from "@codemirror/lint";
import { tagHighlighter, tags as t } from "@lezer/highlight";
import type { Column, Database, Table } from "../data/model";
import { settings, useSettings } from "../data/settings";
import type { Range } from "@codemirror/state";
import { sqlCompletion, type CompleteEnv } from "./complete";
import { formatSql, loadFormatter } from "./format";
import { pieceAt, scriptAfter, scriptOf, type Piece, type Script } from "./scope";

export interface SqlEditorApi {
  focus: () => void;
  blur: () => void;
  /** Insert at the caret and keep the caret after it. */
  insert: (text: string) => void;
  /** The selected text, or null for a bare caret. */
  selection: () => { from: number; to: number; text: string } | null;
  caret: () => number;
  /** Replace the whole text. `silent`: onChange does not hear of it. */
  replace: (text: string, silent?: boolean) => void;
  /** Put the caret at the end of the text. */
  end: () => void;
  /** Underline [from, to) with a message until the next edit. */
  mark: (from: number, to: number, message: string) => void;
  /** Open the completion list now. */
  complete: () => void;
  /** Format the selection, else the whole text, as one undoable change. Resolves to why it was left alone, or null. */
  format: () => Promise<string | null>;
  /** The statements of the text, for running (exact text and offsets; `problem` when they may not run). */
  pieces: () => Piece[];
  /** Statements ticked in the gutter, in document order. */
  checked: () => Piece[];
  clearChecks: () => void;
  /** Tint statements in the editor: `preview` (what a Run would send) or `running`. Offsets follow later edits. */
  runMarks: (marks: { from: number; to: number; cls: "preview" | "running" }[]) => void;
  /** Select a range and bring it into view. */
  reveal: (from: number, to: number) => void;
  /** The main selection (anchor and head), to bring a page back as it was left. */
  range: () => { anchor: number; head: number };
  /** Set the selection, clamped to the text; focus and scroll stay where they are. */
  select: (anchor: number, head: number) => void;
  /** How far the editor is scrolled, and scroll it there. */
  scrollTop: () => number;
  scrollTo: (top: number) => void;
}

export interface SqlEditorProps {
  value: string;
  onChange?: (text: string) => void;
  /** A new key swaps in that document's own state (undo history, caret); the old one is kept. */
  docKey?: string;
  db: Database;
  mode?: "sql" | "filter";
  /** Filter bar: the table the condition belongs to. */
  table?: Table;
  samples?: (col: Column) => string[];
  /** Dashboard variables offered after `:`. */
  vars?: string[];
  placeholder?: string;
  ariaLabel?: string;
  id?: string;
  onRun?: () => void; // ⌘↵
  onExplain?: () => void; // ⌘E
  onRunAll?: () => void; // ⌘⇧↵
  onSubmit?: () => void; // ↵ in a filter
  /** Esc with no completion open; return true when handled. */
  onEscape?: () => boolean;
  /** ↑ / ↓ in a filter; return true when handled. */
  onHistory?: (dir: -1 | 1) => boolean;
  onFocus?: () => void;
  onBlur?: () => void;
  /** The statements changed, or the caret, the selection or the ticks moved. Query editor only. */
  onStatements?: (s: StmtStatus) => void;
  apiRef?: Ref<SqlEditorApi>;
  className?: string;
  /** The editor scrolled. */
  onScroll?: () => void;
}

export interface StmtStatus {
  count: number;
  /** What ⌘↵ runs without a selection: the statement at the caret. */
  current: Piece | null;
  checked: number;
  selection: boolean;
}

/* Statements: a gutter that numbers them, ticks that survive edits, tints for what runs ------------------------- */

/**
 * A tick covers the statement it was set on. Edits inside move it along; when the statement's whole text is deleted or
 * replaced, the tick is gone, so it never lands on a statement the user did not choose. A tick marks one statement: the
 * first it overlaps (a statement split in two keeps the tick on its first part).
 */
class Tick extends RangeValue {}
const tick = new Tick();
const toggleTick = StateEffect.define<{ from: number; to: number }>();
const clearTicks = StateEffect.define<null>();
const setRunMarks = StateEffect.define<{ from: number; to: number; cls: string }[]>();

/** The query editor's engine, for cutting statements the way that server will. */
const engineF = Facet.define<"postgres" | "mysql", "postgres" | "mysql">({ combine: (v) => v[0] ?? "postgres" });

/** The text of a document, read once however many places ask for it in one update (the statements, onChange). */
const texts = new WeakMap<Text, string>();
export function textOf(doc: Text): string {
  let s = texts.get(doc);
  if (s === undefined) texts.set(doc, (s = doc.toString()));
  return s;
}
const lineAt = (doc: Text) => (pos: number) => doc.lineAt(pos).number;

// The statements, kept so that an edit re-reads only the statements around it (scriptAfter), not the whole script.
const scriptF = StateField.define<Script>({
  create: (s) => scriptOf(textOf(s.doc), s.facet(engineF), lineAt(s.doc)),
  update(v, tr) {
    if (!tr.docChanged) return v;
    let fromA = Infinity;
    let toA = -1;
    let toB = -1;
    tr.changes.iterChangedRanges((fa, ta, _fb, tb) => {
      fromA = Math.min(fromA, fa);
      toA = Math.max(toA, ta);
      toB = Math.max(toB, tb);
    });
    return scriptAfter(v, textOf(tr.newDoc), tr.state.facet(engineF), fromA, toA, toB, lineAt(tr.newDoc));
  },
});
const piecesOfState = (s: EditorState): Piece[] => s.field(scriptF, false)?.pieces ?? [];
/** The slot (between top-level semicolons) that holds `pos`, for completion; the whole text when the state keeps no statements. */
function slotAt(s: EditorState, pos: number): [number, number] {
  const slots = s.field(scriptF, false)?.slots;
  if (!slots) return [0, s.doc.length];
  let a = 0;
  let b = slots.length - 1;
  while (a < b) {
    const m = (a + b + 1) >> 1;
    if (slots[m].lo <= pos) a = m;
    else b = m - 1;
  }
  return [slots[a].lo, slots[a].hi];
}
const ticksF = StateField.define<RangeSet<Tick>>({
  create: () => RangeSet.empty,
  update(set, tr) {
    set = set.map(tr.changes);
    if (tr.docChanged) set = set.update({ filter: (from, to) => to > from });
    for (const e of tr.effects) {
      if (e.is(clearTicks)) set = RangeSet.empty;
      else if (e.is(toggleTick)) {
        const { from, to } = e.value;
        let had = false;
        set.between(from, to, (a, b) => void (b > from && a < to && (had = true)));
        set = had ? set.update({ filter: (a, b) => !(b > from && a < to) }) : set.update({ add: [tick.range(from, to)] });
      }
    }
    return set;
  },
});
const marksF = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects)
      if (e.is(setRunMarks)) {
        const doc = tr.state.doc;
        const out: ReturnType<Decoration["range"]>[] = [];
        for (const m of e.value) {
          const a = doc.lineAt(Math.min(m.from, doc.length)).number;
          const b = doc.lineAt(Math.min(m.to, doc.length)).number;
          for (let l = a; l <= b; l++) out.push(Decoration.line({ class: `cm-run-${m.cls}` }).range(doc.line(l).from));
        }
        set = Decoration.set(out, true);
      }
    return set;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const statementExtensions = (engine: "postgres" | "mysql"): Extension => [engineF.of(engine), scriptF, ticksF, marksF, statementGutter(), exposeStatements];

function status(s: EditorState): StmtStatus {
  const all = piecesOfState(s);
  return { count: all.length, current: pieceAt(all, s.selection.main.head), checked: tickedNs(s).size, selection: !s.selection.main.empty && !!s.sliceDoc(s.selection.main.from, s.selection.main.to).trim() };
}

/** Numbers of the ticked statements. */
function tickedNs(s: EditorState): Set<number> {
  const all = piecesOfState(s);
  const out = new Set<number>();
  const set = s.field(ticksF, false);
  if (!set) return out;
  for (let it = set.iter(); it.value; it.next()) {
    const p = all.find((x) => x.to > it.from && x.from < it.to);
    if (p) out.add(p.n);
  }
  return out;
}

class StmtMarker extends GutterMarker {
  constructor(
    readonly n: number | null,
    readonly cls: string,
    readonly tip: string,
    /** Ticked (the class says so too, which `eq` compares), and why the statement cannot run, if it cannot. */
    readonly on: boolean,
    readonly problem: string | null,
  ) {
    super();
  }
  eq(o: StmtMarker) {
    return o.n === this.n && o.cls === this.cls && o.tip === this.tip;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = `cm-stmt ${this.cls}`;
    if (this.n != null) {
      el.textContent = String(this.n);
      el.dataset.tip = this.tip;
      el.dataset.n = String(this.n);
      // A control, not decoration: named and announced as a checkbox (Space or Enter ticks it: see tickAt). One Tab stop for the
      // whole gutter, on the caret's statement; ↑ and ↓ move between markers, so Tab never walks every statement before the text.
      el.setAttribute("role", "checkbox");
      el.setAttribute("aria-checked", String(this.on));
      el.setAttribute("aria-label", this.problem ? `Statement ${this.n} cannot run. ${this.problem}` : `Statement ${this.n} for Checked Statements`);
      if (this.problem) el.setAttribute("aria-disabled", "true");
      el.tabIndex = this.cls.includes(" cur") ? 0 : -1;
    }
    return el;
  }
}

/** Ticks or unticks the statement a gutter event came from. Null when the line holds none, or it cannot run (nothing is ticked then). */
function tickAt(view: EditorView, line: { from: number; to: number }) {
  const all = piecesOfState(view.state);
  const p = all.length > 1 ? all.find((s) => s.from <= line.to && s.to >= line.from) : undefined;
  if (!p || p.problem) return null;
  view.dispatch({ effects: toggleTick.of({ from: p.from, to: p.to }) });
  return p;
}

/** CodeMirror hides its gutters from assistive technology. The statement markers are controls, so that gutter is exposed again and the line numbers stay hidden. Built after the gutters (statementExtensions lists it after them). */
const exposeStatements = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      const gutters = view.dom.querySelector(".cm-gutters");
      gutters?.removeAttribute("aria-hidden");
      gutters?.querySelector(".cm-lineNumbers")?.setAttribute("aria-hidden", "true");
    }
  },
);

function statementGutter(): Extension {
  return gutter({
    class: "cm-stmt-gutter",
    lineMarker(view, line) {
      const all = piecesOfState(view.state);
      // One statement needs no numbers: a plain query looks exactly as before.
      if (all.length < 2) return null;
      const p = all.find((s) => s.from <= line.to && s.to >= line.from);
      if (!p) return null;
      const cur = pieceAt(all, view.state.selection.main.head) === p;
      const on = tickedNs(view.state).has(p.n);
      const first = view.state.doc.lineAt(p.from).from === line.from;
      const cls = `${first ? "head" : "cont"}${cur ? " cur" : ""}${on ? " on" : ""}${p.problem ? " bad" : ""}`;
      const tip = p.problem ? `Statement ${p.n} cannot run. ${p.problem}` : `Statement ${p.n}${on ? " · checked" : ""}\nClick to ${on ? "uncheck" : "check"} it for Checked Statements`;
      return new StmtMarker(first ? p.n : null, cls, tip, on, p.problem ?? null);
    },
    lineMarkerChange: (u) => u.docChanged || u.selectionSet || u.transactions.some((tr) => tr.effects.some((e) => e.is(toggleTick) || e.is(clearTicks))),
    domEventHandlers: {
      mousedown: (view, line) => !!tickAt(view, line),
      // Space or Enter on a focused marker ticks it. The marker is drawn again (its state changed), so the focus goes to the new one: the next press ticks it back.
      // ↑ and ↓ move the focus to the previous or next statement's marker.
      keydown(view, line, event) {
        const key = (event as KeyboardEvent).key;
        if (key === "ArrowUp" || key === "ArrowDown") {
          const marks = [...view.dom.querySelectorAll<HTMLElement>(".cm-stmt[data-n]")];
          const i = marks.indexOf(event.target as HTMLElement);
          const next = i < 0 ? undefined : marks[i + (key === "ArrowUp" ? -1 : 1)];
          if (!next) return i >= 0;
          next.focus();
          return true;
        }
        if (key !== " " && key !== "Enter") return false;
        const p = tickAt(view, line);
        if (p) view.dom.querySelector<HTMLElement>(`.cm-stmt[data-n="${p.n}"]`)?.focus();
        return !!p;
      },
    },
  });
}

/* Highlighting: the existing token classes in sql.css ------------------------------ */

const highlighter = tagHighlighter([
  { tag: [t.keyword, t.typeName, t.null, t.bool, t.standard(t.name)], class: "t-kw" },
  { tag: [t.string, t.special(t.string)], class: "t-st" },
  { tag: [t.number, t.special(t.name)], class: "t-nu" },
  { tag: t.comment, class: "t-cm" },
  { tag: t.operator, class: "t-op" },
  { tag: [t.punctuation, t.paren, t.brace, t.squareBracket, t.separator], class: "t-pu" },
]);

const retable = StateEffect.define<null>();
const external = Annotation.define<boolean>();

/** Known table names read as tables, the way they always did in this editor. */
function tableMarks(names: () => Set<string>): Extension {
  const mark = Decoration.mark({ class: "t-tb" });
  const build = (view: EditorView) => {
    const set = names();
    const ranges: Range<Decoration>[] = [];
    for (const { from, to } of view.visibleRanges)
      syntaxTree(view.state).iterate({
        from,
        to,
        enter(n) {
          if (n.name !== "Identifier" && n.name !== "QuotedIdentifier") return;
          const s = view.state.sliceDoc(n.from, n.to).replace(/^["`]|["`]$/g, "").toLowerCase();
          if (set.has(s)) ranges.push(mark.range(n.from, n.to));
        },
      });
    return Decoration.set(ranges);
  };
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state) || u.transactions.some((tr) => tr.effects.some((e) => e.is(retable)))) this.decorations = build(u.view);
      }
    },
    { decorations: (v) => v.decorations },
  );
}

/* Theme ----------------------------------------------------------------------------- */

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "var(--ed-size, 12.5px)", color: "var(--fg)", background: "transparent" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "20px", fontVariantLigatures: "none", overflow: "auto" },
  ".cm-content": { caretColor: "var(--accent-mark)", padding: "8px 0 24px" },
  ".cm-line": { padding: "0 32px 0 4px" },
  ".cm-cursor, .cm-dropCursor": { borderLeft: "1.5px solid var(--accent-mark)" },
  ".cm-gutters": { background: "var(--bg-1)", color: "var(--fg-4)", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 12px 0 14px", minWidth: "48px", boxSizing: "border-box" },
  // The selection layer sits behind the text, so an opaque line background would hide it: the active line is a translucent wash.
  ".cm-activeLine": { background: "var(--row-line)" },
  "&:not(.cm-focused) .cm-activeLine": { background: "transparent" },
  ".cm-activeLineGutter": { background: "transparent", color: "var(--fg-2)" },
  ".cm-selectionBackground": { background: "var(--sel-ed) !important", opacity: "0.55" },
  "&.cm-focused .cm-selectionBackground": { background: "var(--sel-ed) !important", opacity: "1" },
  ".cm-selectionMatch": { background: "var(--mark-bg)" },
  ".cm-matchingBracket": { background: "var(--accent-bg)", outline: "1px solid var(--accent-line)", color: "inherit" },
  ".cm-nonmatchingBracket": { color: "var(--bad)" },
  ".cm-placeholder": { color: "var(--fg-4)" },
  // find
  ".cm-panels": { background: "var(--bg-1)", color: "var(--fg-2)", borderBottom: "1px solid var(--line)" },
  ".cm-panel.cm-search": { padding: "6px 28px 6px 10px", fontFamily: "var(--sans)", fontSize: "var(--fs-4)", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 6px" },
  ".cm-panel.cm-search br": { display: "none" },
  "&.cm-editor .cm-panel.cm-search input.cm-textfield": { background: "var(--bg)", border: "none", boxShadow: "inset 0 0 0 1px var(--line)", borderRadius: "var(--r)", color: "var(--fg)", height: "24px", padding: "0 8px", margin: "0", fontSize: "var(--fs-4)" },
  "&.cm-editor .cm-panel.cm-search button": { background: "none", backgroundImage: "none", border: "none", color: "var(--fg-2)", borderRadius: "var(--r)", padding: "0 8px", height: "24px", margin: "0", fontSize: "var(--fs-4)", textTransform: "none" },
  "&.cm-editor .cm-panel.cm-search button:hover": { background: "var(--bg-4)", color: "var(--fg)" },
  "&.cm-editor .cm-panel.cm-search label": { color: "var(--fg-3)", fontSize: "var(--fs-4)" },
  "&.cm-editor .cm-panel.cm-search [name=close]": { position: "absolute", right: "6px", top: "6px", color: "var(--fg-3)" },
  ".cm-searchMatch": { background: "var(--mark-bg)", outline: "none" },
  ".cm-searchMatch.cm-searchMatch-selected": { background: "var(--mark-bg)", outline: "1px solid var(--accent-line)" },
  // popups: the same surface as every Loupe popover. `& .cm-tooltip.cm-tooltip`, not `&.cm-editor …`: the filter bar mounts
  // its tooltips on the page, inside a wrapper that carries the theme class but is not the editor.
  "& .cm-tooltip.cm-tooltip": { border: "none", background: "var(--elev)", boxShadow: "var(--shadow-pop)", borderRadius: "var(--r-2)", color: "var(--fg-2)", backdropFilter: "blur(20px) saturate(140%)" },
  "& .cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--mono)", fontSize: "var(--fs-4)", padding: "4px", maxHeight: "272px", minWidth: "300px", maxWidth: "560px" },
  "& .cm-tooltip.cm-tooltip-autocomplete > ul > li": { display: "flex", alignItems: "center", gap: "8px", minHeight: "24px", padding: "2px 6px", borderRadius: "var(--r)", lineHeight: "1.3", color: "var(--fg-2)" },
  "& .cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": { background: "var(--accent-bg)", color: "var(--fg)" },
  ".cm-completionLabel": { flex: "1 1 auto", minWidth: "0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  ".cm-completionDetail": { flex: "0 1 auto", maxWidth: "55%", marginLeft: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--fg-4)", fontStyle: "normal", fontSize: "var(--fs-2)" },
  ".cm-completionMatchedText": { textDecoration: "none", color: "var(--accent-text)", fontWeight: "600" },
  "&.cm-editor .cm-completionInfo": { background: "var(--elev)", border: "none", boxShadow: "var(--shadow-pop)", borderRadius: "var(--r-2)", padding: "6px 10px", fontFamily: "var(--sans)", fontSize: "var(--fs-4)", color: "var(--fg-2)", whiteSpace: "pre-wrap", maxWidth: "320px" },
  // errors
  "&.cm-editor .cm-lintRange-error": { backgroundImage: "none", textDecoration: "underline wavy var(--bad)", textUnderlineOffset: "3px" },
  ".cm-diagnostic": { padding: "4px 10px", fontFamily: "var(--sans)", fontSize: "var(--fs-4)", color: "var(--fg-2)" },
  ".cm-diagnostic-error": { borderLeft: "3px solid var(--bad)" },
});

/** What each completion kind is called in the list. */
const KIND: Record<string, string> = { table: "tbl", view: "view", cte: "cte", schema: "sch", column: "col", alias: "as", function: "fn", keyword: "kw", type: "type", value: "val", operator: "op", join: "join" };

const tabs = (n: number): Extension => [indentUnit.of(" ".repeat(n)), EditorState.tabSize.of(n)];
// The filter bar always completes while typing (one line, a short column list); the setting governs the SQL editor only.
const completion = (on: boolean, env: CompleteEnv): Extension =>
  autocompletion({
    override: [sqlCompletion(env)],
    activateOnTyping: on || !!env.only,
    icons: false,
    maxRenderedOptions: 80,
    addToOptions: [
      {
        position: 20,
        render(c) {
          const el = document.createElement("span");
          el.className = `sql-kind k-${c.type ?? ""}`;
          el.textContent = KIND[c.type ?? ""] ?? "";
          return el;
        },
      },
    ],
  });

const tabC = new Compartment();
const completeC = new Compartment();

/**
 * Each query document's own state while no editor shows it (another workspace in front): undo history, selection and scroll come
 * back as they were left. Only data is kept (text, selection, history), not the extensions: those close over the editor that
 * built them, so a document revived later gets the new editor's.
 */
const away = new Map<string, { state: unknown; top: number }>();

/** A closed query takes its editor state with it. */
export const dropDocument = (key: string) => void away.delete(key);

/** Scroll a view to where it was. A fresh layout may not know the document's height yet, so it is set again once it does. */
function scrollBack(v: EditorView, top: number) {
  v.scrollDOM.scrollTop = top;
  requestAnimationFrame(() => void (v.scrollDOM.scrollTop = top));
}

export function SqlEditor(props: SqlEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const cb = useRef(props);
  cb.current = props;
  const states = useRef(new Map<string, EditorState>());
  const tops = useRef(new Map<string, number>());
  const prevKey = useRef(props.docKey ?? "");
  const marked = useRef(false);
  const filter = props.mode === "filter";
  const { editorFontSize, editorTabWidth, completeWhileTyping } = useSettings();
  const names = useRef(new Set<string>());
  names.current = new Set(props.db.tables.map((x) => x.name.toLowerCase()));

  const env = useRef<CompleteEnv>({
    db: () => cb.current.db,
    upper: () => settings().keywordCase === "upper",
    only: filter ? () => cb.current.table! : undefined,
    samples: (c) => cb.current.samples?.(c) ?? [],
    vars: () => cb.current.vars ?? [],
    slot: slotAt,
  }).current;

  const extensions = (): Extension[] => {
    const s = settings();
    const ext: Extension[] = [
      history(),
      drawSelection(),
      bracketMatching(),
      highlightSelectionMatches(),
      syntaxHighlighting(highlighter),
      new LanguageSupport((cb.current.db.engine === "mysql" ? MySQL : PostgreSQL).language),
      tabC.of(tabs(s.editorTabWidth)),
      completeC.of(completion(s.completeWhileTyping, env)),
      tableMarks(() => names.current),
      theme,
      EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off", autocapitalize: "off", autocomplete: "off", "aria-label": cb.current.ariaLabel ?? "SQL", ...(cb.current.id ? { id: cb.current.id } : {}) }),
      EditorView.domEventHandlers({
        focus: () => void cb.current.onFocus?.(),
        blur: () => void cb.current.onBlur?.(),
        // Esc in the filter belongs to the filter (close the list, revert); it must not also reach Browse's own Esc handling.
        keydown: (e) => (filter && e.key === "Escape" ? (e.stopPropagation(), false) : false),
      }),
      EditorView.updateListener.of((u) => {
        if (!filter && (u.docChanged || u.selectionSet || u.transactions.some((tr) => tr.effects.some((e) => e.is(toggleTick) || e.is(clearTicks))))) cb.current.onStatements?.(status(u.state));
        if (!u.docChanged || u.transactions.some((tr) => tr.annotation(external))) return;
        cb.current.onChange?.(textOf(u.state.doc));
        if (marked.current) {
          marked.current = false;
          queueMicrotask(() => view.current && view.current.dispatch(setDiagnostics(view.current.state, [])));
        }
      }),
      Prec.high(
        keymap.of([
          // The query editor runs; the filter bar applies (as ↵ does), with the list closed and the text as typed.
          { key: "Mod-Enter", run: (v) => (cb.current.onRun ? (cb.current.onRun(), true) : cb.current.onSubmit ? (closeCompletion(v), cb.current.onSubmit(), true) : false) },
          { key: "Mod-Shift-Enter", run: () => (cb.current.onRunAll ? (cb.current.onRunAll(), true) : false) },
          { key: "Mod-e", run: () => (cb.current.onExplain ? (cb.current.onExplain(), true) : false) },
          { key: "Escape", run: () => !!cb.current.onEscape?.() },
          { key: "Tab", run: acceptCompletion },
          ...(filter
            ? [
                { key: "Enter", run: () => (cb.current.onSubmit?.(), true) },
                { key: "ArrowUp", run: () => !!cb.current.onHistory?.(-1) },
                { key: "ArrowDown", run: () => !!cb.current.onHistory?.(1) },
              ]
            : []),
        ]),
      ),
      // The query editor keeps the VS Code (macOS) chords defaultKeymap and searchKeymap already carry (⌘⇧K delete line, ⌘/ comment, ⌥↑↓ move line,
      // ⇧⌥↑↓ copy line, ⌘D next occurrence, ⌘⇧L all occurrences, ⌘F find, ⌘[ ⌘] indent) and adds ⌘L, VS Code's select line. The filter bar is
      // one line with no comments to toggle or lines to indent, so ⌘/ ⌘[ ⌘] stay free there (⌘[ ⌘] go back and forward).
      // ⌘⇧L as in VS Code: with nothing selected it takes the word at the caret first (CodeMirror's command needs a selection).
      keymap.of([...(filter ? defaultKeymap.filter((b) => !["Mod-/", "Mod-[", "Mod-]"].includes(b.key ?? "")) : defaultKeymap), ...historyKeymap, ...(filter ? [] : [{ key: "Mod-l", run: selectLine, preventDefault: true }, { key: "Mod-Shift-l", run: (v: EditorView) => (v.state.selection.main.empty && selectNextOccurrence(v), selectSelectionMatches(v)), preventDefault: true }, ...searchKeymap, indentWithTab])]),
    ];
    if (filter) {
      ext.push(
        cmPlaceholder(cb.current.placeholder ?? ""),
        // The bar is one line high and clips what overflows it: the completion list lives on the page instead.
        tooltips({ position: "fixed", parent: document.body }),
        // One line: a pasted newline becomes a space.
        EditorState.transactionFilter.of((tr) => (tr.docChanged && tr.newDoc.lines > 1 ? [tr, { changes: { from: 0, to: tr.newDoc.length, insert: tr.newDoc.sliceString(0, undefined, " ") }, sequential: true }] : tr)),
      );
    } else ext.push(lineNumbers(), statementExtensions(cb.current.db.engine), highlightActiveLine(), highlightActiveLineGutter(), search({ top: true }), EditorState.allowMultipleSelections.of(true));
    return ext;
  };

  const make = (doc: string): EditorState => EditorState.create({ doc, extensions: extensions() });

  /** A document an earlier editor held, as long as the page still holds the text it had. */
  const revive = (key: string): EditorState | null => {
    const kept = away.get(key);
    if (!kept || filter) return null;
    try {
      const s = EditorState.fromJSON(kept.state, { extensions: extensions() }, { history: historyField });
      return textOf(s.doc) === cb.current.value ? s : null;
    } catch {
      return null;
    }
  };

  const reconfigure = (v: EditorView) => {
    const s = settings();
    v.dispatch({ effects: [tabC.reconfigure(tabs(s.editorTabWidth)), completeC.reconfigure(completion(s.completeWhileTyping, env)), retable.of(null)] });
  };

  useLayoutEffect(() => {
    // A document shown before comes back as it was left (see `away`).
    const back = revive(prevKey.current);
    const v = new EditorView({ parent: host.current!, state: back ?? make(cb.current.value) });
    view.current = v;
    if (back) scrollBack(v, away.get(prevKey.current)?.top ?? 0);
    v.scrollDOM.addEventListener("scroll", () => cb.current.onScroll?.(), { passive: true });
    if (!filter) cb.current.onStatements?.(status(v.state));
    return () => {
      if (!filter) {
        // Leaving the workspace: every document this editor held keeps its state for the next editor.
        for (const [k, s] of states.current) away.set(k, { state: s.toJSON({ history: historyField }), top: tops.current.get(k) ?? 0 });
        if (prevKey.current) away.set(prevKey.current, { state: v.state.toJSON({ history: historyField }), top: v.scrollDOM.scrollTop });
      }
      v.destroy();
      view.current = null;
    };
  }, []);

  // Another document: keep this one's state (undo history, caret, scroll), restore or create the other. One an earlier editor
  // held comes back from `away`.
  useEffect(() => {
    const v = view.current;
    const key = props.docKey ?? "";
    if (!v || key === prevKey.current) return;
    states.current.set(prevKey.current, v.state);
    tops.current.set(prevKey.current, v.scrollDOM.scrollTop);
    const own = states.current.get(key);
    const back = own ? null : revive(key);
    v.setState(own ?? back ?? make(cb.current.value));
    scrollBack(v, own ? (tops.current.get(key) ?? 0) : back ? (away.get(key)?.top ?? 0) : 0);
    prevKey.current = key;
    marked.current = false;
    reconfigure(v);
    if (textOf(v.state.doc) !== cb.current.value) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: cb.current.value }, annotations: external.of(true) });
    if (!filter) cb.current.onStatements?.(status(v.state));
  }, [props.docKey]);

  // The text changed from outside (a filter applied elsewhere, a revert).
  useEffect(() => {
    const v = view.current;
    // The editor's own text comes back as the same string (textOf): no character compare after typing.
    if (v && textOf(v.state.doc) !== props.value) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: props.value }, annotations: external.of(true) });
  }, [props.value]);

  useEffect(() => {
    if (view.current) reconfigure(view.current);
  }, [editorTabWidth, completeWhileTyping, props.db]);

  useImperativeHandle(
    props.apiRef,
    (): SqlEditorApi => ({
      focus: () => view.current?.focus(),
      blur: () => view.current?.contentDOM.blur(),
      insert(text) {
        const v = view.current;
        if (!v) return;
        v.dispatch(v.state.replaceSelection(text), { scrollIntoView: true, userEvent: "input" });
        v.focus();
      },
      selection() {
        const v = view.current;
        const r = v?.state.selection.main;
        return v && r && !r.empty ? { from: r.from, to: r.to, text: v.state.sliceDoc(r.from, r.to) } : null;
      },
      caret: () => view.current?.state.selection.main.head ?? 0,
      replace(text, silent) {
        const v = view.current;
        if (v) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, annotations: silent ? external.of(true) : undefined });
      },
      end() {
        const v = view.current;
        if (v) v.dispatch({ selection: { anchor: v.state.doc.length }, scrollIntoView: true });
      },
      mark(from, to, message) {
        const v = view.current;
        if (!v) return;
        const n = v.state.doc.length;
        const a = Math.min(Math.max(from, 0), Math.max(n - 1, 0));
        marked.current = true;
        v.dispatch(setDiagnostics(v.state, [{ from: a, to: Math.min(Math.max(to, a + 1), n), severity: "error", message }]));
      },
      pieces: () => (view.current ? piecesOfState(view.current.state) : []),
      checked() {
        const s = view.current?.state;
        if (!s) return [];
        const on = tickedNs(s);
        return piecesOfState(s).filter((p) => on.has(p.n));
      },
      clearChecks: () => view.current?.dispatch({ effects: clearTicks.of(null) }),
      runMarks: (marks) => view.current?.dispatch({ effects: setRunMarks.of(marks) }),
      reveal(from, to) {
        const v = view.current;
        if (!v) return;
        const n = v.state.doc.length;
        v.dispatch({ selection: { anchor: Math.min(from, n), head: Math.min(to, n) }, scrollIntoView: true });
        v.focus();
      },
      range() {
        const r = view.current?.state.selection.main;
        return { anchor: r?.anchor ?? 0, head: r?.head ?? 0 };
      },
      select(anchor, head) {
        const v = view.current;
        if (!v) return;
        const n = v.state.doc.length;
        const at = (i: number) => Math.min(Math.max(i, 0), n);
        v.dispatch({ selection: { anchor: at(anchor), head: at(head) } });
      },
      scrollTop: () => view.current?.scrollDOM.scrollTop ?? 0,
      scrollTo(top) {
        if (view.current) scrollBack(view.current, top);
      },
      complete() {
        if (view.current) startCompletion(view.current);
      },
      async format() {
        await loadFormatter();
        const v = view.current;
        if (!v) return null;
        const r = v.state.selection.main;
        const [from, to] = r.empty ? [0, v.state.doc.length] : [r.from, r.to];
        const before = v.state.sliceDoc(from, to);
        const out = formatSql(before, cb.current.db.engine);
        if (!out.ok) return out.reason;
        if (out.text !== before) {
          // One transaction: one Undo restores the text and the caret. A formatted selection stays selected.
          v.dispatch({
            changes: { from, to, insert: out.text },
            selection: r.empty ? { anchor: out.caret(r.head) } : { anchor: from, head: from + out.text.length },
            scrollIntoView: true,
            userEvent: "input.format",
          });
        }
        v.focus();
        return null;
      },
    }),
    [],
  );

  return <div ref={host} className={`sql-cm ${filter ? "filter" : "query"} ${props.className ?? ""}`} style={{ "--ed-size": `${editorFontSize}px` } as CSSProperties} />;
}
