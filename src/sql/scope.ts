// Pure SQL scope analysis behind completion: which relations are visible at the caret, and in which clause.
// No DOM, no CodeMirror, no catalog: the caller supplies column names for real tables. Names compare case-insensitively.
import type { Engine } from "../data/api";

export type TokKind = "ws" | "cm" | "str" | "qid" | "num" | "word" | "op" | "p" | "param";
export interface Tok {
  k: TokKind;
  s: string;
  from: number;
  to: number;
  /** Unterminated: a string, quoted name or block comment still being typed. */
  open?: boolean;
}

export type Clause = "start" | "select" | "from" | "join" | "on" | "using" | "where" | "group" | "having" | "order" | "limit" | "window" | "for" | "set" | "values" | "returning" | "into" | "insert-cols" | "update" | "delete" | "insert" | "other";

/** A relation a query can qualify columns with. */
export interface Source {
  alias: string; // what it answers to: the alias, else the table name
  name: string; // table or CTE name; for subqueries and functions the alias
  schema?: string; // as written
  kind: "table" | "cte" | "subquery" | "function";
  columns?: string[]; // known output names; undefined when they cannot be told from the text
}

export type ColumnsOf = (schema: string | undefined, table: string) => string[] | undefined;

export interface Analysis {
  clause: Clause;
  /** The identifier being typed: from its first character (the quote, when quoted) to the caret. */
  word: { from: number; text: string; quoted: boolean };
  /** `a.b.` before the word: ["a", "b"]. */
  qualifier: string[];
  /** Significant tokens before the word, nearest last (at most 8; the qualifier is included). */
  before: Tok[];
  /** Relations visible at the caret, innermost query first. */
  sources: Source[];
  /** CTE names visible at the caret. */
  ctes: Source[];
  /** INSERT / UPDATE / DELETE target. */
  target: Source | null;
  /** A table name belongs here (after FROM, JOIN, INTO, UPDATE…). */
  expectRelation: boolean;
  /** Inside a string or comment: nothing to complete. */
  inLiteral: boolean;
}

const lc = (s: string) => s.toLowerCase();
const kw = (t: Tok | undefined, w: string) => t?.k === "word" && lc(t.s) === w;
const name = (t: Tok | undefined) => t?.k === "word" || t?.k === "qid";

/** The text of a name token without its quotes. */
export function unquote(t: Tok): string {
  return t.k === "qid" ? t.s.slice(1, t.open ? undefined : -1).replaceAll(t.s[0] + t.s[0], t.s[0]) : t.s;
}

/* Tokens --------------------------------------------------------------------- */

const WS = /\s+/y;
const NUM = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;
const DOLLAR = /\$([A-Za-z_]\w*)?\$/y;
const PARAM = /\$\d+/y;
const OP = /(?:::|->>|->|#>>|#>|<=>|<>|<=|>=|!=|!~\*|!~|~\*|@>|<@|\|\||&&|:=|\?\||\?&|[-+*/%<>=!~^&|#@?:])/y;

const READS = new Set(["select", "show", "values", "table", "explain", "describe", "desc"]);
// Words that may mean a change anywhere in a statement (FOR UPDATE, SELECT … INTO, a CTE that writes, a call).
const CHANGES = new Set(["insert", "update", "delete", "merge", "replace", "into", "call", "do", "lock", "set", "analyze", "copy", "begin", "start", "commit", "rollback"]);

/**
 * Plainly a read: it may go straight to the read-only path without asking the backend's write check. Only a statement
 * that starts as a read and has no word that could make it more passes; everything else is judged by the backend
 * (tx::admit and tx::script), which decides what runs in a transaction and refuses what cannot. A wrong "read" costs
 * nothing: the read-only path runs in a read-only transaction the server enforces, and refuses a change.
 */
export function plainRead(sql: string, engine: Engine): boolean {
  const words = tokenize(sql, engine)
    .filter((t) => t.k === "word")
    .map((t) => t.s.toLowerCase());
  return words.length > 0 && READS.has(words[0]) && !words.some((w) => CHANGES.has(w));
}

/** The first word of `sql` past whitespace, comments and opening parentheses, lower case; null when anything else
 *  comes first. Reads only up to that word, in one pass. */
export function leadingWord(sql: string, engine: Engine): string | null {
  let word: string | null = null;
  eachToken(sql, engine, 0, (t) => {
    if (t.k === "ws" || t.k === "cm" || (t.k === "p" && t.s === "(")) return false;
    if (t.k === "word") word = t.s.toLowerCase();
    return true;
  });
  return word;
}

/** UPDATE or DELETE with no WHERE, join or LIMIT at its top level: every row of the table. A join (`UPDATE a JOIN b ON …`,
 *  `UPDATE a, b`, `DELETE … USING`) changes only the rows it matches. */
export function unbounded(sql: string, engine: Engine): boolean {
  const toks = tokenize(sql, engine).filter((t) => t.k !== "ws" && t.k !== "cm");
  const verb = toks.find((t) => t.k === "word")?.s.toLowerCase();
  if (verb !== "update" && verb !== "delete") return false;
  let depth = 0;
  let set = false;
  for (const t of toks) {
    if (t.k === "p" && t.s === "(") depth++;
    else if (t.k === "p" && t.s === ")") depth--;
    else if (depth === 0 && t.k === "word" && ["where", "join", "using", "limit"].includes(t.s.toLowerCase())) return false;
    else if (depth === 0 && t.k === "word" && t.s.toLowerCase() === "set") set = true;
    else if (depth === 0 && verb === "update" && !set && t.k === "p" && t.s === ",") return false;
  }
  return true;
}

export function tokenize(text: string, engine: Engine): Tok[] {
  const out: Tok[] = [];
  eachToken(text, engine, 0, (t) => void out.push(t));
  return out;
}

/** The tokens of `text` from `start` (a token boundary) on, until `fn` returns true. */
function eachToken(text: string, engine: Engine, start: number, fn: (t: Tok) => boolean | void) {
  const n = text.length;
  let i = start;
  let stop = false;
  const push = (k: TokKind, to: number, open = false) => {
    stop = !!fn(open ? { k, s: text.slice(i, to), from: i, to, open } : { k, s: text.slice(i, to), from: i, to });
    i = to;
  };
  const test = (re: RegExp) => {
    re.lastIndex = i;
    return re.exec(text);
  };
  // End of the quoted run that starts at i. `esc`: a backslash escapes the next character.
  const quoted = (q: string, esc: boolean): [number, boolean] => {
    let j = i + 1;
    while (j < n) {
      const c = text[j];
      if (esc && c === "\\") j += 2;
      else if (c === q) {
        if (text[j + 1] === q) j += 2;
        else return [j + 1, false];
      } else j++;
    }
    return [n, true];
  };
  while (i < n && !stop) {
    const c = text[i];
    let m: RegExpExecArray | null;
    if ((m = test(WS))) {
      push("ws", i + m[0].length);
    } else if ((c === "-" && text[i + 1] === "-" && (engine === "postgres" || !/[^\s\x00-\x1f]/.test(text[i + 2] ?? " "))) || (c === "#" && engine === "mysql")) {
      // MySQL reads `--` as a comment only when whitespace or a control character follows (`5--1` is 6).
      const j = text.indexOf("\n", i);
      push("cm", j < 0 ? n : j);
    } else if (c === "/" && text[i + 1] === "*") {
      // PostgreSQL block comments nest; MySQL's do not.
      let j = i + 2;
      let depth = 1;
      while (j < n && depth) {
        if (text[j] === "*" && text[j + 1] === "/") (depth--, (j += 2));
        else if (engine === "postgres" && text[j] === "/" && text[j + 1] === "*") (depth++, (j += 2));
        else j++;
      }
      push("cm", depth ? n : j, depth > 0);
    } else if (c === "'") {
      const e = text[i - 1];
      const [to, open] = quoted("'", engine === "mysql" || ((e === "e" || e === "E") && !/[\w$]/.test(text[i - 2] ?? " ")));
      push("str", to, open);
    } else if (c === '"') {
      const [to, open] = quoted('"', engine === "mysql");
      push(engine === "mysql" ? "str" : "qid", to, open);
    } else if (c === "`") {
      const [to, open] = quoted("`", false);
      push("qid", to, open);
    } else if (c === "$" && engine === "postgres" && (m = test(DOLLAR))) {
      const j = text.indexOf(m[0], i + m[0].length);
      push("str", j < 0 ? n : j + m[0].length, j < 0);
    } else if (c === "$" && engine === "postgres" && (m = test(PARAM))) {
      push("param", i + m[0].length);
    } else if ((m = test(NUM))) {
      push("num", i + m[0].length);
    } else if ((m = test(WORD))) {
      push("word", i + m[0].length);
    } else if (c === "?" && engine === "mysql") {
      push("param", i + 1);
    } else if ("(),;.[]{}".includes(c)) {
      push("p", i + 1);
    } else if ((m = test(OP))) {
      push("op", i + m[0].length);
    } else push("op", i + 1);
  }
}

const significant = (t: Tok) => t.k !== "ws" && t.k !== "cm";
const isSemi = (t: Tok) => t.k === "p" && t.s === ";";

/* Statements ------------------------------------------------------------------ */

export interface Stmt {
  from: number; // first and last real character (leading comments included)
  to: number;
  lo: number; // the whole slot between semicolons, whitespace included
  hi: number;
}

/** Statements split on top-level semicolons (strings, comments and dollar quotes never split). Blank and comment-only slots are skipped. */
export function statements(text: string, engine: Engine, toks = tokenize(text, engine)): Stmt[] {
  const out: Stmt[] = [];
  let lo = 0;
  let a = -1;
  let b = -1;
  let real = false;
  const end = (hi: number, next: number) => {
    if (real) out.push({ from: a, to: b, lo, hi });
    lo = next;
    a = b = -1;
    real = false;
  };
  for (const t of toks) {
    if (isSemi(t)) end(t.from, t.to);
    else if (t.k !== "ws") {
      if (a < 0) a = t.from;
      b = t.to;
      // A MySQL executable comment (/*! … */) is SQL the server runs, not a comment.
      if (t.k !== "cm" || (engine === "mysql" && t.s.startsWith("/*!"))) real = true;
    }
  }
  end(text.length, text.length);
  return out;
}

/** The statement a run sends for a caret: the one around it, else the nearest before, else the first after. */
export function statementAt(text: string, pos: number, engine: Engine): Stmt | null {
  const all = statements(text, engine);
  // A caret inside (or touching) a statement runs that one; in the whitespace between statements, the one above.
  return all.find((s) => s.from <= pos && pos <= s.to) ?? all.findLast((s) => s.to < pos) ?? all[0] ?? null;
}

/* Scripts: statements for running, each with the exact text and why it may not run ---------------------- */

export interface Piece {
  /** 1-based, in document order. */
  n: number;
  from: number;
  to: number;
  /** Exactly the characters between `from` and `to`: what is sent, unchanged. */
  sql: string;
  /** Set when Loupe cannot be sure where this statement starts or ends; such a statement never runs. */
  problem?: string;
  /** A mysql client `DELIMITER` command: the delimiter it sets. A command of the client, never sent to the server. */
  directive?: string;
}

/** The statement a caret runs: the one around it, else the nearest before, else the first. */
export const pieceAt = (all: Piece[], pos: number) => all.find((s) => s.from <= pos && pos <= s.to) ?? all.findLast((s) => s.to < pos) ?? all[0] ?? null;

const lineOf = (text: string, at: number) => text.slice(0, at).split("\n").length;
const OPEN: Record<string, string> = { str: "A string or dollar-quoted body", qid: "A quoted name", cm: "A comment" };

/** The text between two statement boundaries (or an end of the text). It holds a statement unless it is only space and comments. */
interface Slot {
  /** Just after the boundary before it (0 for the first). */
  lo: number;
  /** Its own boundary (a semicolon, or the delimiter a DELIMITER set), or the end of the text for the last slot. */
  hi: number;
  /** The statement's first and last character (leading comments included); -1 when the slot holds none. */
  from: number;
  to: number;
  sql: string;
  /** A MySQL `DELIMITER x` command: the delimiter it sets. */
  directive?: string;
  /** The statement delimiter in effect after this slot (";" unless a MySQL DELIMITER changed it). */
  delim: string;
  /** A routine whose BEGIN … END body is still open at the end of the text. */
  unended?: boolean;
}

/** A script's statements as the editor keeps them: an edit re-reads only the statements it touched (scriptAfter). */
export interface Script {
  slots: Slot[];
  /** The text's last token when it is never closed (an open string, quoted name, comment or dollar quote). */
  open: Tok | null;
  pieces: Piece[];
}

/** MySQL: before these, IF / LOOP / WHILE / REPEAT start a compound statement of a routine body (else: a function or a clause). */
const STATEMENT_START = new Set([";", ":", "begin", "then", "else", "do", "loop", "repeat", "row"]);
const ROUTINE: Record<Engine, Set<string>> = { mysql: new Set(["procedure", "function", "trigger", "event"]), postgres: new Set(["procedure", "function"]) };

/**
 * The slots of `text` from `start` (just after a boundary, or 0, where `delim` is in effect) on: to the end, or up to the
 * semicolon `stop` accepts. Boundaries are top-level semicolons, as the mysql and psql clients cut a script, except:
 * - MySQL `DELIMITER x` (a client command, a slot of its own up to the end of `x`) makes `x` the boundary from there on;
 * - inside a routine's BEGIN … END body (MySQL CREATE PROCEDURE / FUNCTION / TRIGGER / EVENT written without
 *   DELIMITER, PostgreSQL BEGIN ATOMIC), semicolons belong to the body: compound statements are counted until it ends.
 * `stop` is only asked at semicolons with ";" in effect and no body open, so a re-read can rejoin the old slots there.
 */
function scanSlots(text: string, engine: Engine, start: number, delim = ";", stop?: (semi: number) => boolean): { slots: Slot[]; open: Tok | null; stopped: number } {
  const slots: Slot[] = [];
  const my = engine === "mysql";
  let lo = start;
  let a = -1;
  let b = -1;
  let real = false;
  let words = 0;
  let first = "";
  let routine = false;
  let depth = 0;
  let prev = "";
  let skip = -1;
  let last: Tok | null = null;
  let stopped = -1;
  const close = (hi: number, extra: Partial<Slot> = {}) => {
    slots.push(real ? { lo, hi, from: a, to: b, sql: text.slice(a, b), delim, ...extra } : { lo, hi, from: -1, to: -1, sql: "", delim });
    a = b = -1;
    real = routine = false;
    words = depth = 0;
    first = prev = "";
  };
  eachToken(text, engine, start, (t) => {
    last = t;
    if (t.from < skip) return;
    // DELIMITER: the client reads the next word of the line as the new delimiter.
    if (my && a < 0 && t.k === "word" && lc(t.s) === "delimiter") {
      const m = /^[ \t]+(\S+)/.exec(text.slice(t.to, t.to + 200));
      if (m) {
        const end = t.to + m[0].length;
        a = t.from;
        b = end;
        real = true;
        delim = m[1];
        close(end, { directive: m[1] });
        lo = skip = end;
        return;
      }
    }
    const boundary = delim === ";" ? isSemi(t) && depth === 0 : t.k !== "ws" && t.k !== "cm" && t.k !== "str" && t.k !== "qid" && text.startsWith(delim, t.from);
    if (boundary) {
      close(t.from);
      lo = delim === ";" ? t.to : t.from + delim.length;
      skip = lo;
      if (delim === ";" && stop?.(t.from)) {
        stopped = t.from;
        return true;
      }
      return;
    }
    if (t.k === "ws") return;
    if (a < 0) a = t.from;
    b = t.to;
    // A MySQL executable comment (/*! … */) is SQL the server runs, not a comment.
    if (t.k !== "cm" || (my && t.s.startsWith("/*!"))) real = true;
    if (t.k === "cm") return;
    const w = t.k === "word" ? lc(t.s) : t.s;
    if (t.k === "word") {
      if (words++ === 0) first = w;
      if (first === "create" && ROUTINE[engine].has(w)) routine = true;
      if (routine && delim === ";") {
        if (my) {
          if (w === "begin" || (w === "case" && prev !== "end") || (["if", "loop", "while", "repeat"].includes(w) && STATEMENT_START.has(prev))) depth++;
          else if (w === "end" && depth > 0) depth--;
        } else if (w === "atomic" && prev === "begin") depth++;
        else if (depth > 0 && w === "case") depth++;
        else if (depth > 0 && w === "end") depth--;
      }
    }
    prev = w;
  });
  if (stopped < 0) close(text.length, depth > 0 ? { unended: true } : {});
  const end = last as Tok | null;
  return { slots, open: stopped < 0 && end?.open ? end : null, stopped };
}

/** The pieces of a script's slots, with why each may not run. `lineAt`: the 1-based line of a position, for the messages. */
function piecesOf(slots: Slot[], open: Tok | null, lineAt: (pos: number) => number): Piece[] {
  const pieces: Piece[] = [];
  for (const s of slots) {
    if (s.from < 0) continue;
    const p: Piece = { n: pieces.length + 1, from: s.from, to: s.to, sql: s.sql };
    if (s.directive) p.directive = s.directive;
    if (s.unended) p.problem = `This routine's BEGIN … END body, from line ${lineAt(s.from)}, never ends, so where the statement ends cannot be told.`;
    pieces.push(p);
  }
  const tail = pieces[pieces.length - 1];
  if (open && tail && open.from >= tail.from && open.from < tail.to && !tail.problem)
    tail.problem = `${OPEN[open.k] ?? "A quoted part"} that starts on line ${lineAt(open.from)} is never closed, so where this statement ends cannot be told.`;
  return pieces;
}

/**
 * The statements of an editor's text, for Run Current / Selection / Checked / All and Run Script. Boundaries come from
 * the dialect tokenizer (strings, quoted names, comments, dollar quotes, MySQL executable comments), MySQL DELIMITER
 * commands and routine bodies (see scanSlots). Where the text ends inside an unterminated token or routine body, the
 * affected statement carries a `problem` instead of a guess. `delim`: the delimiter in effect where the text starts
 * (a selection after a DELIMITER).
 */
export function script(text: string, engine: Engine, delim = ";"): Piece[] {
  const { slots, open } = scanSlots(text, engine, 0, delim);
  return piecesOf(slots, open, (at) => lineOf(text, at));
}

export function scriptOf(text: string, engine: Engine, lineAt: (pos: number) => number): Script {
  const { slots, open } = scanSlots(text, engine, 0);
  return { slots, open, pieces: piecesOf(slots, open, lineAt) };
}

/** First index whose value is greater than `x` in an ascending list read through `at`. */
function upper(n: number, at: (i: number) => number, x: number): number {
  let a = 0;
  let b = n;
  while (a < b) {
    const m = (a + b) >> 1;
    if (at(m) <= x) a = m + 1;
    else b = m;
  }
  return a;
}

/**
 * The script after an edit, the same as scriptOf(text) would read it, re-reading only from the statement before the
 * edit up to the first top-level semicolon after it that was a boundary before too, with ";" in effect after it then
 * and now. From there the text, the scanner's state and so every token are the old ones moved by the edit's length.
 * `fromA`–`toA`: the edited span in the old text; `toB`: its end in the new. Tokens look two characters back (E'…',
 * MySQL `--`), so the re-reading starts at the slot holding fromA − 2, in the delimiter in effect there.
 */
export function scriptAfter(prev: Script, text: string, engine: Engine, fromA: number, toA: number, toB: number, lineAt: (pos: number) => number): Script {
  const old = prev.slots;
  const delta = toB - toA;
  const i0 = Math.max(0, upper(old.length, (i) => old[i].lo, Math.max(0, fromA - 2)) - 1);
  // The old slots that end at a boundary (all but the last), by that boundary's position.
  const semis = old.length - 1;
  let k = -1;
  const scan = scanSlots(text, engine, old[i0].lo, i0 > 0 ? old[i0 - 1].delim : ";", (p) => {
    if (p < toB) return false;
    const j = upper(semis, (i) => old[i].hi, p - delta) - 1;
    if (j < 0 || old[j].hi !== p - delta || old[j].delim !== ";" || old[j].directive) return false;
    k = j;
    return true;
  });
  const move = (s: Slot): Slot => ({ ...s, lo: s.lo + delta, hi: s.hi + delta, from: s.from < 0 ? -1 : s.from + delta, to: s.to < 0 ? -1 : s.to + delta });
  const slots = scan.stopped < 0 ? [...old.slice(0, i0), ...scan.slots] : [...old.slice(0, i0), ...scan.slots, ...old.slice(k + 1).map(move)];
  const open = scan.stopped < 0 ? scan.open : prev.open && { ...prev.open, from: prev.open.from + delta, to: prev.open.to + delta };
  return { slots, open, pieces: piecesOf(slots, open, lineAt) };
}

/** A short name for a statement: the first table it reads or changes, else its command. */
export function pieceLabel(sql: string, engine: Engine): string {
  const all = tokenize(sql, engine);
  const toks = all.filter(significant);
  if (!toks.length && all.some((t) => t.k === "cm" && t.s.startsWith("/*!"))) return "/*! … */";
  const verb = toks.find((t) => t.k === "word");
  for (let i = 0; i < toks.length; i++) {
    if (!(toks[i].k === "word" && ["from", "update", "into", "join", "table"].includes(lc(toks[i].s)))) continue;
    const parts: string[] = [];
    let j = i + 1;
    while (["if", "not", "exists"].includes(lc(toks[j]?.k === "word" ? toks[j].s : ""))) j++;
    while (name(toks[j])) {
      parts.push(unquote(toks[j]));
      if (toks[j + 1]?.s !== ".") break;
      j += 2;
    }
    if (parts.length) return parts[parts.length - 1];
  }
  return verb ? verb.s.toUpperCase() : "statement";
}

/* Scope ----------------------------------------------------------------------- */

interface Block {
  start: number; // caret range, in characters
  end: number;
  parent: Block | null;
  derived: boolean; // a FROM subquery or CTE body: it cannot see the FROM of the query around it
  kind: "select" | "insert" | "update" | "delete" | "values" | "";
  ctes: Source[]; // shared by every arm of one set operation
  sources: Source[];
  target: Source | null;
  clauses: { kind: Clause; at: number }[]; // depth-0 clause keywords, by token index
}

// Words that end a relation without being its alias.
const NOT_ALIAS = new Set("on using join inner left right full cross natural straight_join outer lateral where group order having limit offset fetch union intersect except window for set values select returning into from as and or not is in like between case when then else end partition use ignore force tablesample with".split(" "));
// Before a trailing name these mean it is an operand, not an alias.
const OPERAND_AFTER = new Set("not and or is in like ilike between distinct case when then else interval from escape collate similar to".split(" "));
// A trailing word that is a value, never an alias.
const VALUE_WORDS = new Set("null true false current_date current_time current_timestamp".split(" "));
const JOIN_WORDS = new Set(["join", "inner", "left", "right", "full", "cross", "natural", "straight_join", "outer"]);
const SETOPS = new Set(["union", "intersect", "except"]);
const JOINISH = new Set<Clause>(["join", "on", "using"]);
const REL_AFTER = new Set(["from", "join", "into", "update", "only", "lateral", "table", "straight_join"]);

export function analyze(text: string, pos: number, engine: Engine, columnsOf: ColumnsOf = () => undefined): Analysis {
  const toks = tokenize(text, engine);

  // The semicolon-delimited slot that holds the caret.
  let lo = 0;
  let hi = text.length;
  for (const t of toks)
    if (isSemi(t)) {
      if (t.to <= pos) lo = t.to;
      else {
        hi = t.from;
        break;
      }
    }
  const slot = toks.filter((t) => t.from >= lo && t.to <= hi && significant(t));

  // What the caret touches.
  const at = toks.find((t) => t.from < pos && pos <= t.to);
  let word = { from: pos, text: "", quoted: false };
  let inLiteral = false;
  if (at?.k === "word") word = { from: at.from, text: at.s.slice(0, pos - at.from), quoted: false };
  else if (at?.k === "qid" && (at.open || pos < at.to)) word = { from: at.from, text: at.s.slice(1, pos - at.from), quoted: true };
  else if (at && (at.k === "str" || at.k === "cm")) inLiteral = !!at.open || pos < at.to || (at.k === "cm" && !at.s.startsWith("/*"));

  const bef = slot.filter((t) => t.to <= word.from);
  const qualifier: string[] = [];
  let q = bef.length;
  while (q >= 2 && bef[q - 1].k === "p" && bef[q - 1].s === "." && name(bef[q - 2])) {
    qualifier.unshift(unquote(bef[q - 2]));
    q -= 2;
  }
  const prev = bef[q - 1];
  // The name being typed (the partial word and its qualifier) is not a table or an alias yet: read the query without it.
  const typed = new Set<Tok>([...bef.slice(q), ...(at && at.from === word.from ? [at] : [])]);
  const sig = slot.filter((t) => !typed.has(t));

  // Parenthesis pairs; an unclosed one runs to the end (the query is still being typed).
  const match = new Array<number>(sig.length).fill(-1);
  const stack: number[] = [];
  sig.forEach((t, i) => {
    if (t.k !== "p") return;
    if (t.s === "(") stack.push(i);
    else if (t.s === ")" && stack.length) match[stack.pop()!] = i;
  });
  for (const i of stack) match[i] = sig.length;

  const all: Block[] = [];
  const cache = new Map<number, Block[]>();
  const isSub = (j: number) => sig[j].k === "p" && sig[j].s === "(" && ["select", "with", "values", "table"].includes(lc(sig[j + 1]?.s ?? ""));
  const listNames = (open: number) => {
    const out: string[] = [];
    for (let k = open + 1; k < Math.min(match[open], sig.length); k++) if (name(sig[k])) out.push(unquote(sig[k]));
    return out;
  };
  const findCte = (from: Block | null, n: string) => {
    for (let b = from; b; b = b.parent) for (const c of b.ctes) if (lc(c.name) === lc(n)) return c;
    return undefined;
  };

  /** A parenthesised query: its arms, created once however often it is asked for. */
  const subBlocks = (j: number, parent: Block): Block[] => {
    let r = cache.get(j);
    if (!r) cache.set(j, (r = parseRange(j + 1, Math.min(match[j], sig.length), parent, false)));
    return r;
  };
  const scan = (a: number, b: number, B: Block) => {
    for (let k = a; k < b; k++)
      if (sig[k].k === "p" && sig[k].s === "(") {
        group(k, B);
        k = Math.min(match[k], b);
      }
  };
  const group = (j: number, B: Block) => (isSub(j) ? void subBlocks(j, B) : scan(j + 1, Math.min(match[j], sig.length), B));

  /** Output column names of a query, as far as the text tells. */
  const colsOf = (B: Block): string[] | undefined => {
    const s = B.clauses.find((c) => c.kind === "select");
    if (!s) return undefined;
    const nx = B.clauses.find((c) => c.at > s.at);
    const stop = nx ? nx.at : Math.min(sig.length, endOf(B));
    const names: string[] = [];
    let k = s.at + 1;
    if (kw(sig[k], "distinct")) {
      k++;
      if (kw(sig[k], "on") && sig[k + 1]?.s === "(") k = match[k + 1] + 1;
    } else if (kw(sig[k], "all")) k++;
    const item = (a: number, b: number) => {
      if (a >= b) return;
      const last = sig[b - 1];
      if (b - a === 1 && last.s === "*") return void B.sources.forEach((x) => names.push(...(x.columns ?? [])));
      if (b - a === 3 && last.s === "*" && sig[a + 1].s === ".") return void names.push(...(B.sources.find((x) => lc(x.alias) === lc(unquote(sig[a])))?.columns ?? []));
      if (engine === "postgres" && name(sig[a]) && sig[a + 1]?.s === "(" && match[a + 1] === b - 1) return void names.push(lc(sig[a].s)); // count(*) is named count
      if (!name(last)) return;
      const dotted = sig.slice(a, b).every((t, i) => (i % 2 === 0 ? name(t) : t.s === "."));
      const before = sig[b - 2];
      if (b - a >= 3 && kw(before, "as")) return void names.push(unquote(last));
      if (dotted) return void names.push(unquote(last));
      if (b - a >= 2 && !(last.k === "word" && (NOT_ALIAS.has(lc(last.s)) || VALUE_WORDS.has(lc(last.s)))) && (name(before) || before.k === "num" || before.k === "str" || before.s === ")") && !OPERAND_AFTER.has(lc(before.s))) names.push(unquote(last));
    };
    let st = k;
    for (let j = k; j <= stop; j++) {
      if (j === stop || (sig[j].k === "p" && sig[j].s === ",")) {
        item(st, j);
        st = j + 1;
      } else if (sig[j].k === "p" && sig[j].s === "(") {
        j = Math.min(match[j], stop);
      }
    }
    return names;
  };
  // Token index where a block ends.
  const endOf = (B: Block) => (B.end === Infinity ? sig.length : sig.findIndex((t) => t.from >= B.end));

  /** Optional `[AS] alias [(columns)]` at token k. */
  const alias = (k: number): { name?: string; cols?: string[]; next: number } => {
    let t = sig[k];
    const as = kw(t, "as");
    if (as) t = sig[++k];
    if (!t || !(t.k === "qid" || (t.k === "word" && (as || !NOT_ALIAS.has(lc(t.s)))))) return { next: k };
    const n = unquote(t);
    k++;
    if (sig[k]?.s === "(" && sig[k].k === "p") {
      const cols = listNames(k);
      return { name: n, cols, next: Math.min(match[k], sig.length) + 1 };
    }
    return { name: n, next: k };
  };

  const mkSource = (parts: string[], al: string | undefined, cols: string[] | undefined, B: Block): Source => {
    const n = parts[parts.length - 1];
    const schema = parts.length > 1 ? parts[parts.length - 2] : undefined;
    const cte = schema ? undefined : findCte(B, n);
    if (cte) return { ...cte, alias: al ?? cte.name, columns: cols ?? cte.columns };
    return { alias: al ?? n, name: n, schema, kind: "table", columns: cols ?? columnsOf(schema, n) };
  };

  // JOIN, LEFT, …; but left( and right( in an expression are function calls.
  const joinWord = (j: number) => {
    const t = sig[j];
    const w = t.k === "word" ? lc(t.s) : "";
    return JOIN_WORDS.has(w) && !((w === "left" || w === "right") && sig[j + 1]?.s === "(");
  };

  const skipOn = (j: number, b: number) => {
    while (j < b) {
      const t = sig[j];
      if (t.k === "p" && t.s === "(") j = match[j] + 1;
      else if (t.s === "," || joinWord(j)) break;
      else j++;
    }
    return j;
  };

  /** The relations listed in a FROM / JOIN / UPDATE / INTO region of tokens [a, b). */
  const items = (a: number, b: number, B: Block) => {
    let j = a;
    while (j < b) {
      const t = sig[j];
      const w = t.k === "word" ? lc(t.s) : "";
      if (t.s === "," && t.k === "p") j++;
      else if (w === "on") j = skipOn(j + 1, b);
      else if (w === "using" && sig[j + 1]?.s === "(") j = Math.min(match[j + 1], sig.length) + 1;
      else if (joinWord(j)) j++;
      else if (w === "lateral" || w === "only") j++;
      else if (t.k === "p" && t.s === "(") {
        const m = Math.min(match[j], sig.length);
        const arms = isSub(j) ? subBlocks(j, B) : null;
        arms?.forEach((x) => (x.derived = true));
        const al = alias(m + 1);
        if (arms && al.name) B.sources.push({ alias: al.name, name: al.name, kind: "subquery", columns: al.cols ?? colsOf(arms[0]) });
        else if (!arms) items(j + 1, Math.min(m, b), B); // a parenthesised join
        j = al.next;
      } else if (name(t)) {
        const parts = [unquote(t)];
        let k = j + 1;
        while (sig[k]?.s === "." && name(sig[k + 1])) {
          parts.push(unquote(sig[k + 1]));
          k += 2;
        }
        if (k < b && sig[k]?.s === "(" && sig[k].k === "p") {
          // a table function: generate_series(…) AS g(n)
          const al = alias(Math.min(match[k], sig.length) + 1);
          if (al.name) B.sources.push({ alias: al.name, name: al.name, kind: "function", columns: al.cols });
          k = al.next;
        } else {
          const al = alias(k);
          B.sources.push(mkSource(parts, al.name, al.cols, B));
          k = al.next;
        }
        j = k;
      } else j++;
    }
  };

  const mark = (B: Block, kind: Clause, k: number) => B.clauses.push({ kind, at: k });

  /** One SELECT / INSERT / UPDATE / DELETE: clause keywords at its own depth, nested queries, then the relations it names. */
  const parseArm = (a: number, end: number, parent: Block | null, ctes: Source[], derived: boolean): Block[] => {
    if (a < end && sig[a].k === "p" && sig[a].s === "(" && match[a] === end - 1) return parseRange(a + 1, end - 1, parent, derived, ctes);
    const first = lc(sig[a]?.s ?? "");
    const B: Block = {
      start: a > 0 ? sig[a - 1].to : lo,
      end: end < sig.length ? sig[end].from : Infinity,
      parent,
      derived,
      kind: first === "replace" ? "insert" : (["select", "insert", "update", "delete", "values"].includes(first) ? (first as Block["kind"]) : ""),
      ctes,
      sources: [],
      target: null,
      clauses: [],
    };
    all.push(B);
    for (let j = a; j < end; j++) {
      const t = sig[j];
      if (t.k === "p" && t.s === "(") {
        const m = match[j];
        const insertCols = B.kind === "insert" && (B.clauses.at(-1)?.kind === "into" || (kw(sig[j - 1], "conflict") && kw(sig[j - 2], "on")));
        if (insertCols) {
          mark(B, "insert-cols", j);
          if (m < end) mark(B, "other", m);
        }
        group(j, B);
        j = Math.min(m, end);
        continue;
      }
      if (t.k !== "word") continue;
      const w = lc(t.s);
      const pw = lc(sig[j - 1]?.s ?? "");
      // INSERT … SELECT: the query after the column list is its own scope.
      if (B.kind === "insert" && j > a && (w === "select" || w === "with" || w === "table")) {
        parseRange(j, end, B, true); // derived: the SELECT cannot see the INSERT target
        break;
      }
      switch (w) {
        case "select":
        case "where":
        case "having":
        case "limit":
        case "window":
        case "returning":
        case "into":
        case "set":
        case "values":
        case "for":
          mark(B, w, j);
          break;
        case "from":
          if (!(pw === "distinct" && ["is", "not"].includes(lc(sig[j - 2]?.s ?? "")))) mark(B, "from", j);
          break;
        case "offset":
        case "fetch":
          mark(B, "limit", j);
          break;
        case "group":
        case "order":
          if (kw(sig[j + 1], "by")) mark(B, w, j);
          break;
        case "using":
          mark(B, B.kind === "delete" ? "from" : "using", j);
          break;
        case "join":
        case "straight_join":
          mark(B, "join", j);
          break;
        case "on":
          if (!["conflict", "duplicate"].includes(lc(sig[j + 1]?.s ?? ""))) mark(B, "on", j);
          break;
        case "update":
          if (j === a) mark(B, "update", j);
          else if (pw === "key" && lc(sig[j - 2]?.s ?? "") === "duplicate") mark(B, "set", j);
          break;
        case "delete":
        case "insert":
        case "replace":
          if (j === a) mark(B, w === "delete" ? "delete" : "insert", j);
          break;
      }
    }
    B.clauses.forEach((c, n) => {
      if (c.kind !== "from" && c.kind !== "update" && c.kind !== "into") return;
      const next = B.clauses.slice(n + 1).find((d) => c.kind !== "from" || !JOINISH.has(d.kind));
      items(c.at + 1, next ? next.at : end, B);
    });
    if (B.kind === "insert" || B.kind === "update" || B.kind === "delete") B.target = B.sources[0] ?? null;
    return [B];
  };

  /** A query expression: optional WITH, then arms joined by UNION / INTERSECT / EXCEPT. */
  function parseRange(a: number, b: number, parent: Block | null, derived: boolean, shared?: Source[]): Block[] {
    const ctes = shared ?? [];
    let i = a;
    if (kw(sig[i], "with")) {
      i++;
      if (kw(sig[i], "recursive")) i++;
      // CTE bodies see the CTEs before them, through a holder that carries the list being built.
      const holder: Block = { start: 0, end: 0, parent, derived: false, kind: "", ctes, sources: [], target: null, clauses: [] };
      while (i < b && name(sig[i])) {
        const n = unquote(sig[i++]);
        let cols: string[] | undefined;
        if (sig[i]?.s === "(" && sig[i].k === "p") {
          cols = listNames(i);
          i = Math.min(match[i], sig.length) + 1;
        }
        if (!kw(sig[i], "as")) break;
        i++;
        if (kw(sig[i], "not")) i++;
        if (kw(sig[i], "materialized")) i++;
        if (!(sig[i]?.s === "(" && sig[i].k === "p")) {
          ctes.push({ alias: n, name: n, kind: "cte", columns: cols });
          break;
        }
        const arms = parseRange(i + 1, Math.min(match[i], sig.length), holder, true);
        ctes.push({ alias: n, name: n, kind: "cte", columns: cols ?? colsOf(arms[0]) });
        i = Math.min(match[i], sig.length) + 1;
        if (sig[i]?.s === "," && sig[i].k === "p") i++;
        else break;
      }
    }
    const arms: Block[] = [];
    let from = i;
    let j = i;
    while (j < b) {
      const t = sig[j];
      if (t.k === "p" && t.s === "(") j = match[j] + 1;
      else if (t.k === "word" && SETOPS.has(lc(t.s))) {
        arms.push(...parseArm(from, j, parent, ctes, derived));
        from = j + 1 + (kw(sig[j + 1], "all") || kw(sig[j + 1], "distinct") ? 1 : 0);
        j = from;
      } else j++;
    }
    arms.push(...parseArm(from, b, parent, ctes, derived));
    return arms;
  }

  parseRange(0, sig.length, null, false);

  // The innermost query around the caret.
  let inner: Block | null = null;
  for (const B of all) if (B.start <= pos && pos <= B.end && (!inner || B.start > inner.start || (B.start === inner.start && B.end < inner.end))) inner = B;

  let clause: Clause = "start";
  if (inner) for (const c of inner.clauses) if (sig[c.at].to <= word.from) clause = c.kind;
    else break;

  const sources: Source[] = [];
  for (let b: Block | null = inner; b; b = b.derived ? null : b.parent) sources.push(...b.sources);
  const ctes: Source[] = [];
  for (let b: Block | null = inner; b; b = b.parent) for (const c of b.ctes) if (!ctes.some((x) => lc(x.name) === lc(c.name))) ctes.push(c);

  const relClause = clause === "from" || clause === "join" || clause === "into" || clause === "update" || clause === "delete" || clause === "using";
  const expectRelation = !!inner && relClause && !!prev && ((prev.k === "word" && REL_AFTER.has(lc(prev.s))) || (prev.s === "," && (clause === "from" || clause === "using")));

  return { clause, word, qualifier, before: bef.slice(-8), sources, ctes, target: inner?.target ?? null, expectRelation, inLiteral };
}
