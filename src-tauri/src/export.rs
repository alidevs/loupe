// Export: the Copy/export text format (one formatter; src/lib/export.ts writes the same bytes) and streaming a whole
// result to a file, read-only, row by row, without holding it in memory.
use crate::db::{self, PageRequest, Pool, PgType, Registry, Session};
use crate::error::{DbError, Res};
use crate::grants::Folder;
use crate::{history, jsontext, lex};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{Column, Decode, Executor, MySql, Postgres, Row, Statement, TypeInfo, ValueRef};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs::File;
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, State};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Csv,
    Tsv,
    Json,
    Jsonl,
}

impl Format {
    pub(crate) fn ext(self) -> &'static str {
        match self {
            Format::Csv => "csv",
            Format::Tsv => "tsv",
            Format::Json => "json",
            Format::Jsonl => "jsonl",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Format::Csv => "CSV",
            Format::Tsv => "TSV",
            Format::Json => "JSON",
            Format::Jsonl => "JSON Lines",
        }
    }
}

/* The format ------------------------------------------------------------------ */

/// Rows as CSV, TSV, JSON or JSON Lines, a row at a time: `head`, then `row` for each row, then `tail`. The bytes
/// are those of `formatRows` in src/lib/export.ts; both follow the contract in the shared phase notes.
pub struct Formatter {
    format: Format,
    headers: bool,
    names: Vec<String>,
    /// JSON object keys, quoted: a repeated column name gets _2, _3, ...
    keys: Vec<String>,
    /// int and num columns: a numeric string is written as a raw JSON number, keeping its exact digits.
    exact: Vec<bool>,
    /// json columns: the value is the document's text, never a parsed (and possibly rounded) value.
    json: Vec<bool>,
    rows: u64,
    scratch: String,
    /// CSV and TSV: text a spreadsheet would run as a formula gets a leading `'` (agents' exports; see `formula`).
    pub(crate) guard: bool,
    /// Cells `guard` changed.
    pub(crate) guarded: u64,
}

impl Formatter {
    pub fn new(format: Format, headers: bool, columns: &[(String, &str)]) -> Self {
        let mut seen: HashMap<&str, u32> = HashMap::new();
        let keys = columns
            .iter()
            .map(|(name, _)| {
                let n = seen.entry(name.as_str()).or_insert(0);
                *n += 1;
                let mut key = String::new();
                json_str(&mut key, &if *n == 1 { name.clone() } else { format!("{name}_{n}") });
                key
            })
            .collect();
        Formatter {
            format,
            headers,
            names: columns.iter().map(|c| c.0.clone()).collect(),
            keys,
            exact: columns.iter().map(|c| matches!(c.1, "int" | "num")).collect(),
            json: columns.iter().map(|c| c.1 == "json").collect(),
            rows: 0,
            scratch: String::new(),
            guard: false,
            guarded: 0,
        }
    }

    fn sep(&self) -> char {
        if self.format == Format::Tsv {
            '\t'
        } else {
            ','
        }
    }

    /// What precedes the first row: the header line of CSV and TSV.
    pub fn head(&self, out: &mut String) {
        if self.headers && matches!(self.format, Format::Csv | Format::Tsv) {
            for (i, n) in self.names.iter().enumerate() {
                if i > 0 {
                    out.push(self.sep());
                }
                field(out, n);
            }
            out.push('\n');
        }
    }

    pub fn row(&mut self, row: &[Value], out: &mut String) {
        match self.format {
            Format::Csv | Format::Tsv => {
                for i in 0..self.names.len() {
                    if i > 0 {
                        out.push(self.sep());
                    }
                    match row.get(i) {
                        None | Some(Value::Null) => {}
                        // A JSON document, written as the UI writes the parsed value: a string as its content,
                        // null as an empty cell, anything else as compact JSON with every number's digits.
                        Some(Value::String(s)) if self.json[i] => match jsontext::parse(s) {
                            Some(jsontext::Node::Null) => {}
                            Some(jsontext::Node::Str(text)) => self.text(out, &text),
                            Some(doc) => {
                                self.scratch.clear();
                                jsontext::write(&mut self.scratch, &doc, None);
                                field(out, &self.scratch);
                            }
                            None => field(out, s),
                        },
                        Some(Value::String(s)) => self.text(out, s),
                        Some(v) => {
                            self.scratch.clear();
                            json(&mut self.scratch, v, None);
                            field(out, &self.scratch);
                        }
                    }
                }
                out.push('\n');
            }
            Format::Jsonl => {
                out.push('{');
                for (i, k) in self.keys.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str(k);
                    out.push(':');
                    self.value(out, i, row.get(i), None);
                }
                out.push_str("}\n");
            }
            Format::Json => {
                out.push_str(if self.rows == 0 { "[\n" } else { ",\n" });
                if self.keys.is_empty() {
                    out.push_str("  {}");
                } else {
                    out.push_str("  {\n");
                    for (i, k) in self.keys.iter().enumerate() {
                        if i > 0 {
                            out.push_str(",\n");
                        }
                        out.push_str("    ");
                        out.push_str(k);
                        out.push_str(": ");
                        self.value(out, i, row.get(i), Some(2));
                    }
                    out.push_str("\n  }");
                }
            }
        }
        self.rows += 1;
    }

    /// What follows the last row: the closing bracket of a JSON document (`[]` when there were no rows).
    pub fn tail(&self, out: &mut String) {
        if self.format == Format::Json {
            out.push_str(if self.rows == 0 { "[]\n" } else { "\n]\n" });
        }
    }

    /// A text cell of CSV or TSV, guarded when asked.
    fn text(&mut self, out: &mut String, s: &str) {
        if self.guard && formula(s) {
            self.guarded += 1;
            field(out, &format!("'{s}"));
        } else {
            field(out, s);
        }
    }

    fn value(&self, out: &mut String, i: usize, v: Option<&Value>, depth: Option<usize>) {
        match v {
            None | Some(Value::Null) => out.push_str("null"),
            Some(Value::String(s)) if self.exact[i] && is_json_number(s) => out.push_str(s),
            // A JSON column is the server's text: re-shaped, every number written with its own digits.
            Some(Value::String(s)) if self.json[i] => match jsontext::parse(s) {
                Some(doc) => jsontext::write(out, &doc, depth),
                None => json_str(out, s),
            },
            Some(v) => json(out, v, depth),
        }
    }
}

/// A CSV or TSV field (same rule for both). NULL is written as nothing at all; an empty string as "".
/// Quotes when it holds a comma, quote, newline, carriage return or tab, or starts or ends with whitespace.
fn field(out: &mut String, s: &str) {
    let quote = s.is_empty() || s.bytes().any(|b| matches!(b, b'"' | b',' | b'\n' | b'\r' | b'\t')) || s.chars().next().is_some_and(char::is_whitespace) || s.chars().next_back().is_some_and(char::is_whitespace);
    if !quote {
        out.push_str(s);
        return;
    }
    out.push('"');
    let mut rest = s;
    while let Some(i) = rest.find('"') {
        out.push_str(&rest[..=i]);
        out.push('"');
        rest = &rest[i + 1..];
    }
    out.push_str(rest);
    out.push('"');
}

/// Text a spreadsheet would read as a formula: it starts with = + - @, a tab or a carriage return (OWASP's CSV injection
/// list), and is not simply a number (a negative decimal kept as text stays a number).
fn formula(s: &str) -> bool {
    s.starts_with(['=', '+', '-', '@', '\t', '\r']) && !is_json_number(s)
}

/// `^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$`: text that is already a JSON number.
fn is_json_number(s: &str) -> bool {
    let b = s.as_bytes();
    let digits = |mut i: usize| {
        while matches!(b.get(i), Some(b'0'..=b'9')) {
            i += 1;
        }
        i
    };
    let mut i = usize::from(b.first() == Some(&b'-'));
    match b.get(i) {
        Some(b'0') => i += 1,
        Some(b'1'..=b'9') => i = digits(i),
        _ => return false,
    }
    if b.get(i) == Some(&b'.') {
        let end = digits(i + 1);
        if end == i + 1 {
            return false;
        }
        i = end;
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        let from = i + 1 + usize::from(matches!(b.get(i + 1), Some(b'+' | b'-')));
        let end = digits(from);
        if end == from {
            return false;
        }
        i = end;
    }
    i == b.len()
}

/// JSON.stringify of a value: compact, or with 2-space indentation when `depth` is the nesting level the value starts at.
fn json(out: &mut String, v: &Value, depth: Option<usize>) {
    let line = |out: &mut String, depth: Option<usize>| {
        if let Some(d) = depth {
            out.push('\n');
            out.extend(std::iter::repeat_n(' ', 2 * d));
        }
    };
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => match (n.as_i64(), n.as_u64()) {
            (Some(i), _) => {
                let _ = write!(out, "{i}");
            }
            (_, Some(u)) => {
                let _ = write!(out, "{u}");
            }
            _ => js_float(out, n.as_f64().unwrap_or(0.0)),
        },
        Value::String(s) => json_str(out, s),
        Value::Array(a) if a.is_empty() => out.push_str("[]"),
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                line(out, depth.map(|d| d + 1));
                json(out, x, depth.map(|d| d + 1));
            }
            line(out, depth);
            out.push(']');
        }
        Value::Object(m) if m.is_empty() => out.push_str("{}"),
        Value::Object(m) => {
            // A JavaScript object lists integer-like keys first, ascending; the frontend prints what it parsed.
            let mut entries: Vec<(&String, &Value)> = m.iter().collect();
            entries.sort_by_key(|(k, _)| index_key(k).map_or((1, 0), |n| (0, n)));
            out.push('{');
            for (i, (k, x)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                line(out, depth.map(|d| d + 1));
                json_str(out, k);
                out.push(':');
                if depth.is_some() {
                    out.push(' ');
                }
                json(out, x, depth.map(|d| d + 1));
            }
            line(out, depth);
            out.push('}');
        }
    }
}

/// A canonical array index ("0", "17", never "017" or "+1"): JavaScript orders these keys before all others.
pub(crate) fn index_key(k: &str) -> Option<u64> {
    let canonical = !k.is_empty() && k.bytes().all(|b| b.is_ascii_digit()) && (k == "0" || !k.starts_with('0'));
    canonical.then(|| k.parse::<u64>().ok()).flatten().filter(|&n| n < u32::MAX as u64)
}

/// A JSON string literal, escaped as JSON.stringify does: `"` `\` and control characters, nothing else.
pub(crate) fn json_str(out: &mut String, s: &str) {
    out.push('"');
    let mut from = 0;
    for (i, b) in s.bytes().enumerate() {
        let esc = match b {
            b'"' => "\\\"",
            b'\\' => "\\\\",
            b'\n' => "\\n",
            b'\r' => "\\r",
            b'\t' => "\\t",
            0x08 => "\\b",
            0x0c => "\\f",
            0..=0x1f => "",
            _ => continue,
        };
        out.push_str(&s[from..i]);
        if esc.is_empty() {
            let _ = write!(out, "\\u{b:04x}");
        } else {
            out.push_str(esc);
        }
        from = i + 1;
    }
    out.push_str(&s[from..]);
    out.push('"');
}

/// A finite double the way JavaScript prints it (Number.prototype.toString): the shortest digits that round-trip,
/// positional for exponents up to 21 and down to -6, scientific beyond, no ".0", and "0" for negative zero.
fn js_float(out: &mut String, f: f64) {
    if f == 0.0 || !f.is_finite() {
        out.push_str(if f == 0.0 { "0" } else { "null" });
        return;
    }
    let sci = format!("{:e}", f.abs());
    let (mantissa, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    // The value is 0.<digits> x 10^n.
    let (k, n) = (digits.len() as i32, exp.parse::<i32>().unwrap_or(0) + 1);
    if f < 0.0 {
        out.push('-');
    }
    if k <= n && n <= 21 {
        out.push_str(&digits);
        out.extend(std::iter::repeat_n('0', (n - k) as usize));
    } else if 0 < n && n <= 21 {
        out.push_str(&digits[..n as usize]);
        out.push('.');
        out.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        out.extend(std::iter::repeat_n('0', (-n) as usize));
        out.push_str(&digits);
    } else {
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        let e = n - 1;
        let _ = write!(out, "e{}{}", if e < 0 { '-' } else { '+' }, e.abs());
    }
}

/* Streaming ------------------------------------------------------------------- */

/// Rows fetched from a PostgreSQL cursor at a time.
const BATCH: usize = 2000;
/// Progress events are at least this far apart.
const TICK: Duration = Duration::from_millis(250);

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Source {
    Sql { sql: String },
    /// The page's statement without its offset and limit.
    Page { req: PageRequest },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub path: String,
    pub rows: u64,
    pub bytes: u64,
    pub ms: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    request_id: String,
    rows: u64,
    bytes: u64,
}

fn io_err(e: io::Error) -> DbError {
    DbError::input(format!("Could not write the file: {e}"))
}

fn no_rows() -> DbError {
    DbError::input("That statement does not return rows, so there is nothing to export.")
}

struct Count<W> {
    inner: W,
    n: u64,
}

impl<W: Write> Write for Count<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let k = self.inner.write(buf)?;
        self.n += k as u64;
        Ok(k)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// The file being written and what feeds it. Only the row in hand is in memory.
pub(crate) struct Out<P> {
    w: Count<BufWriter<File>>,
    format: Format,
    headers: bool,
    guard: bool,
    /// No row is written past this many bytes (see `push`).
    max_bytes: u64,
    fmt: Option<Formatter>,
    line: String,
    rows: u64,
    last: Instant,
    progress: P,
}

impl<P: FnMut(u64, u64)> Out<P> {
    pub(crate) fn new(file: File, format: Format, headers: bool, guard: bool, max_bytes: u64, progress: P) -> Self {
        Out { w: Count { inner: BufWriter::with_capacity(256 * 1024, file), n: 0 }, format, headers, guard, max_bytes, fmt: None, line: String::new(), rows: 0, last: Instant::now(), progress }
    }

    /// The columns are known: write what precedes the rows.
    pub(crate) fn begin(&mut self, columns: &[(String, &str)]) -> Res<()> {
        let mut f = Formatter::new(self.format, self.headers, columns);
        f.guard = self.guard;
        self.line.clear();
        f.head(&mut self.line);
        self.fmt = Some(f);
        self.w.write_all(self.line.as_bytes()).map_err(io_err)
    }

    pub(crate) fn begun(&self) -> bool {
        self.fmt.is_some()
    }

    /// Write one row. Ok(false): the row would take the file past `max_bytes`, so nothing was written.
    pub(crate) fn push(&mut self, row: &[Value]) -> Res<bool> {
        self.line.clear();
        if let Some(f) = self.fmt.as_mut() {
            f.row(row, &mut self.line);
        }
        if self.w.n + self.line.len() as u64 > self.max_bytes {
            return Ok(false);
        }
        self.w.write_all(self.line.as_bytes()).map_err(io_err)?;
        self.rows += 1;
        if self.rows.is_multiple_of(64) && self.last.elapsed() >= TICK {
            self.last = Instant::now();
            (self.progress)(self.rows, self.w.n);
        }
        Ok(true)
    }

    /// Cells the formula guard changed.
    pub(crate) fn guarded(&self) -> u64 {
        self.fmt.as_ref().map_or(0, |f| f.guarded)
    }

    /// Write the end of the document, and flush and sync the file, so a full disk shows here and not later. Returns (rows, bytes).
    pub(crate) fn finish(mut self) -> Res<(u64, u64)> {
        self.line.clear();
        if let Some(f) = self.fmt.as_ref() {
            f.tail(&mut self.line);
        }
        self.w.write_all(self.line.as_bytes()).and_then(|_| self.w.flush()).and_then(|_| self.w.inner.get_ref().sync_all()).map_err(io_err)?;
        Ok((self.rows, self.w.n))
    }
}

fn stopped(reason: &Mutex<Option<&'static str>>) -> bool {
    reason.lock().unwrap().is_some()
}

fn pg_row(row: &sqlx::postgres::PgRow, cols: &[(String, u32)], types: &HashMap<u32, PgType>, vals: &mut Vec<Value>) -> Res<()> {
    vals.clear();
    for (i, c) in cols.iter().enumerate() {
        let raw = row.try_get_raw(i)?;
        vals.push(if raw.is_null() { Value::Null } else { db::pg_value(<&str as Decode<Postgres>>::decode(raw).map_err(|e| DbError::new("db", e.to_string()))?, types.get(&c.1), types) });
    }
    Ok(())
}

/// PostgreSQL: a cursor inside a read-only transaction, fetched BATCH rows at a time, so the client holds one batch
/// and a failure on this side never leaves rows in flight. Statements a cursor cannot take stream instead.
async fn pg<P: FnMut(u64, u64) + Send>(sess: &Session, pool: &sqlx::PgPool, reg: &Registry, sql: &str, rid: &str, timeout_ms: u64, out: &mut Out<P>) -> Res<()> {
    let started = Instant::now();
    let (mut conn, pid) = crate::db::first_trip!(pool, c => sqlx::query_scalar::<_, i32>("select pg_backend_pid()").fetch_one(&mut *c))?;
    let reason = reg.add(rid, sess.control.clone(), pid as i64, timeout_ms + 250);
    // True while rows of a plain statement are still coming: the connection cannot be reused after stopping.
    let reading = AtomicBool::new(false);
    let work = async {
        (&mut *conn).execute("BEGIN READ ONLY").await?;
        // So that the server ends the export by itself if Loupe crashes, freezes or loses the network (db::pg_export_bounds).
        (&mut *conn).execute(db::pg_export_bounds(&sess.server_version, timeout_ms).as_str()).await?;
        let stmt = (&mut *conn).prepare(sql).await?;
        let cols: Vec<(String, u32)> = stmt.columns().iter().map(|c| (c.name().to_string(), c.type_info().oid().map(|o| o.0).unwrap_or(25))).collect();
        drop(stmt);
        if cols.is_empty() {
            return Err(no_rows());
        }
        let types = db::pg_types(sess, &mut conn, cols.iter().map(|c| c.1).collect()).await?;
        out.begin(&cols.iter().map(|(name, oid)| (name.clone(), db::pg_category(*oid, &types))).collect::<Vec<_>>())?;
        let mut vals = Vec::with_capacity(cols.len());
        let scan = lex::scan("postgres", sql);
        if scan.cursor_ok() {
            (&mut *conn).execute(format!("DECLARE loupe_export NO SCROLL CURSOR FOR {}", &sql[..scan.end]).as_str()).await?;
            let fetch = format!("FETCH {BATCH} FROM loupe_export");
            loop {
                let mut got = 0;
                let mut stream = (&mut *conn).fetch(fetch.as_str());
                while let Some(row) = stream.try_next().await? {
                    pg_row(&row, &cols, &types, &mut vals)?;
                    out.push(&vals)?;
                    got += 1;
                }
                // A cancel that lands between two fetches finds the server idle and does nothing: look for it here.
                if got < BATCH || stopped(&reason) {
                    break;
                }
            }
        } else {
            reading.store(true, Ordering::Relaxed);
            let mut stream = (&mut *conn).fetch(sql);
            let mut n = 0u32;
            while let Some(row) = stream.try_next().await? {
                pg_row(&row, &cols, &types, &mut vals)?;
                out.push(&vals)?;
                n += 1;
                if n.is_multiple_of(256) {
                    if stopped(&reason) {
                        return Ok(());
                    }
                    tokio::task::yield_now().await;
                }
            }
            reading.store(false, Ordering::Relaxed);
        }
        Ok::<_, DbError>(())
    };
    let done = tokio::time::timeout(Duration::from_millis(timeout_ms + 10_000), work).await;
    reg.remove(rid).await;
    let why = *reason.lock().unwrap();
    let (mid_stream, expired) = (reading.load(Ordering::Relaxed), done.is_err());
    let outcome = settle(done, why, timeout_ms, started);
    if mid_stream || expired {
        // Stopped with rows in flight, or the server stopped answering: the connection is discarded and the server rolls back.
        db::kill(&sess.control, pid as i64).await;
        drop(conn.detach());
    } else {
        db::end_read_pg(conn).await;
    }
    outcome
}

/// What a finished run means: its error, classified; or a stop (cancel, time limit) even when the run ended well.
fn settle(done: Result<Res<()>, tokio::time::error::Elapsed>, why: Option<&'static str>, timeout_ms: u64, started: Instant) -> Res<()> {
    match done {
        Ok(Ok(())) if why.is_none() => Ok(()),
        Ok(Ok(())) => Err(db::classify(DbError::new("timeout", ""), why, timeout_ms, started)),
        Ok(Err(e)) => Err(db::classify(e, why, timeout_ms, started)),
        Err(_) => Err(db::classify(DbError::new("timeout", ""), Some(why.unwrap_or("timeout")), timeout_ms, started)),
    }
}

/// MySQL has no cursor over the text protocol: the rows stream, one at a time, from a read-only transaction.
async fn my<P: FnMut(u64, u64) + Send>(sess: &Session, pool: &sqlx::MySqlPool, reg: &Registry, sql: &str, rid: &str, timeout_ms: u64, out: &mut Out<P>) -> Res<()> {
    let started = Instant::now();
    let (mut conn, (pid, state)) = crate::db::first_trip!(pool, c => sqlx::query_as::<_, (u64, String)>(&format!("select connection_id(), {}", db::my_state(sess))).fetch_one(&mut *c))?;
    let reason = reg.add(rid, sess.control.clone(), pid as i64, timeout_ms);
    let reading = AtomicBool::new(false);
    let work = async {
        (&mut *conn).execute("SET SESSION TRANSACTION READ ONLY").await?;
        (&mut *conn).execute("START TRANSACTION READ ONLY").await?;
        let stmt = (&mut *conn).prepare(sql).await?;
        let cols: Vec<(String, String)> = stmt.columns().iter().map(|c| (c.name().to_string(), c.type_info().name().to_string())).collect();
        drop(stmt);
        if cols.is_empty() {
            return Err(no_rows());
        }
        out.begin(&cols.iter().map(|(name, ty)| (name.clone(), db::category_my_result(ty))).collect::<Vec<_>>())?;
        reading.store(true, Ordering::Relaxed);
        let mut vals: Vec<Value> = Vec::with_capacity(cols.len());
        let mut stream = (&mut *conn).fetch(sql);
        let mut n = 0u32;
        while let Some(row) = stream.try_next().await? {
            vals.clear();
            for (i, c) in cols.iter().enumerate() {
                let raw = row.try_get_raw(i)?;
                vals.push(if raw.is_null() { Value::Null } else { db::my_value(<&[u8] as Decode<MySql>>::decode(raw).map_err(|e| DbError::new("db", e.to_string()))?, &c.1) });
            }
            out.push(&vals)?;
            n += 1;
            if n.is_multiple_of(256) {
                if stopped(&reason) {
                    return Ok(());
                }
                // Rows that are always ready never yield on their own; let cancel and progress run.
                tokio::task::yield_now().await;
            }
        }
        reading.store(false, Ordering::Relaxed);
        Ok::<_, DbError>(())
    };
    let done = tokio::time::timeout(Duration::from_millis(timeout_ms + 10_000), work).await;
    reg.remove(rid).await;
    let why = *reason.lock().unwrap();
    let (mid_stream, expired) = (reading.load(Ordering::Relaxed), done.is_err());
    let outcome = settle(done, why, timeout_ms, started);
    if mid_stream || expired {
        db::kill(&sess.control, pid as i64).await;
        drop(conn.detach());
    } else {
        db::end_read_my(conn, &db::my_leftover(sess, &state)).await;
    }
    outcome
}

pub(crate) fn partial_of(path: &Path) -> PathBuf {
    let mut p = path.as_os_str().to_owned();
    p.push(".partial");
    PathBuf::from(p)
}

/// Stream the whole result of `source` into `path`: the text goes to `path.partial`, which becomes `path` only when
/// every row is written; on any failure, cancel or timeout it is deleted and a file already at `path` is untouched.
/// `progress(rows, bytes)` is called at most every 250 ms.
#[allow(clippy::too_many_arguments)]
pub async fn export(sess: &Session, reg: &Registry, source: &Source, format: Format, headers: bool, path: &Path, rid: &str, timeout_ms: u64, progress: impl FnMut(u64, u64) + Send) -> Res<Summary> {
    let sql = match source {
        Source::Sql { sql } => sql.clone(),
        Source::Page { req } => db::page_sql_unbounded(sess, req).await?,
    };
    if sql.trim().is_empty() {
        return Err(DbError::input("There is no SQL to export."));
    }
    db::shared_ok(sess.engine(), &sql)?;
    if path.file_name().is_none() || path.is_dir() {
        return Err(DbError::input("Choose a file name for the export."));
    }
    let partial = partial_of(path);
    let (file, folder) = new_partial(&partial).map_err(|e| DbError::input(format!("Could not create {}: {e}", path.display())))?;
    let mut out = Out::new(file, format, headers, false, u64::MAX, progress);
    let timeout_ms = timeout_ms.clamp(500, 86_400_000);
    let (at, t0) = (history::now_ms(), Instant::now());
    let ran = match &sess.pool {
        Pool::Pg(pool) => pg(sess, pool, reg, &sql, rid, timeout_ms, &mut out).await,
        Pool::My(pool) => my(sess, pool, reg, &sql, rid, timeout_ms, &mut out).await,
    };
    let written = match ran {
        Ok(()) => out.finish().and_then(|done| put_in_place(&partial, path, &folder).map(|_| done).map_err(io_err)),
        Err(e) => {
            drop(out);
            Err(e)
        }
    };
    if written.is_err() {
        let _ = std::fs::remove_file(&partial);
    }
    let ms = t0.elapsed().as_millis() as u64;
    let result = written.map(|(rows, bytes)| Summary { path: path.to_string_lossy().into_owned(), rows, bytes, ms });
    history::log(sess, "export", &sql, None, at, ms, result.as_ref().map(|s| (Some(s.rows), None)));
    result
}

/* Commands -------------------------------------------------------------------- */

/// A new, empty `.partial` beside the file being written, and the folder it is in. A leftover one is removed first,
/// whatever it is: a symlink left at that name is deleted, never followed, and the file is created only if nothing took
/// the name meanwhile.
fn new_partial(partial: &Path) -> io::Result<(File, Folder)> {
    match std::fs::remove_file(partial) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let file = std::fs::OpenOptions::new().write(true).create_new(true).open(partial)?;
    Ok((file, Folder::of(partial)?))
}

/// Renames the finished `.partial` over `path`, which replaces whatever is there (a symlink is replaced, never written
/// through), if `path` is still in the folder the `.partial` was created in.
fn put_in_place(partial: &Path, path: &Path, folder: &Folder) -> io::Result<()> {
    if !folder.still_holds(path) {
        return Err(io::Error::other("the folder changed while the file was being written; choose where to save it again"));
    }
    std::fs::rename(partial, path)
}

/// `name` in `dir`, or `stem-2.ext`, `stem-3.ext`… when a file of that name is already there.
fn free_name(dir: &Path, name: &str) -> String {
    let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
    (1..1000).map(|n| if n == 1 { name.to_string() } else if ext.is_empty() { format!("{stem}-{n}") } else { format!("{stem}-{n}.{ext}") }).find(|n| !dir.join(n).exists()).unwrap_or_else(|| name.to_string())
}

/// The native save dialog, opening in Downloads with the format's extension and a name no file there has yet; None when cancelled.
#[tauri::command]
pub async fn pick_save_path(app: tauri::AppHandle, state: State<'_, crate::App>, suggested_name: String, format: Format) -> Res<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let ext = format.ext();
    let base: String = suggested_name.trim().chars().map(|c| if matches!(c, '/' | '\\' | ':') || c.is_control() { '-' } else { c }).collect();
    let base = if base.is_empty() { "export".to_string() } else { base };
    let name = if base.to_lowercase().ends_with(&format!(".{ext}")) { base } else { format!("{base}.{ext}") };
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut picker = app.dialog().file().set_title(format!("Export as {}", format.label())).add_filter(format.label(), &[ext]);
    picker = match app.path().download_dir() {
        Ok(downloads) => {
            let free = free_name(&downloads, &name);
            picker.set_directory(downloads).set_file_name(free)
        }
        Err(_) => picker.set_file_name(name),
    };
    picker.save_file(move |f| {
        let _ = tx.send(f);
    });
    let picked = rx.await.map_err(|_| DbError::input("The file picker closed unexpectedly."))?;
    let Some(path) = picked.and_then(|f| f.into_path().ok()) else { return Ok(None) };
    state.grants.picked_save(&path).map(Some).ok_or_else(|| DbError::input("Loupe cannot write to that folder. Choose another one."))
}

/// Streams a whole result to `path`; reports `export-progress` and stops on cancel(requestId) or at the time limit.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // mirrors the command's argument list in src/data/api.ts
pub async fn export_result(app: State<'_, crate::App>, h: tauri::AppHandle, id: String, source: Source, format: Format, headers: bool, path: String, request_id: String, timeout_ms: u64, database: Option<String>) -> Res<Summary> {
    app.grants.take_save(&path)?;
    let (s, _) = app.session_in(&id, database.as_deref()).await?;
    let (events, rid) = (h.clone(), request_id.clone());
    let done = export(&s, &app.running, &source, format, headers, Path::new(&path), &request_id, timeout_ms, move |rows, bytes| {
        let _ = events.emit("export-progress", Progress { request_id: rid.clone(), rows, bytes });
    })
    .await;
    if done.is_ok() {
        app.grants.wrote(Path::new(&path));
    }
    crate::lost(&h, &id, done)
}

/// Writes `text` to `path` in one piece: a new temporary file beside it, then a rename (put_in_place).
#[tauri::command]
pub async fn save_text(app: State<'_, crate::App>, path: String, text: String) -> Res<()> {
    app.grants.take_save(&path)?;
    let target = PathBuf::from(&path);
    let write = move || {
        let partial = partial_of(&target);
        new_partial(&partial).and_then(|(mut f, folder)| f.write_all(text.as_bytes()).and_then(|_| put_in_place(&partial, &target, &folder))).inspect_err(|_| {
            let _ = std::fs::remove_file(&partial);
        })
    };
    tokio::task::spawn_blocking(write).await.map_err(|e| DbError::new("db", e.to_string()))?.map_err(io_err)?;
    app.grants.wrote(Path::new(&path));
    Ok(())
}

/// Shows a file Loupe saved in Finder.
#[tauri::command]
pub async fn reveal_path(app: State<'_, crate::App>, path: String) -> Res<()> {
    app.grants.may_reveal(&path)?;
    let status = tokio::task::spawn_blocking(move || std::process::Command::new("open").arg("-R").arg(path).status()).await.map_err(|e| DbError::new("db", e.to_string()))?;
    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(_) => Err(DbError::input("Finder could not show that file. It may have been moved or deleted.")),
        Err(e) => Err(DbError::input(format!("Could not open Finder: {e}"))),
    }
}

/// The largest SQL file the editor opens: well beyond any script worth editing by hand.
pub const MAX_SQL_FILE: u64 = 5 * 1024 * 1024;

/// A SQL file dropped on the query editor: its name and its text exactly as written (a UTF-8 byte-order mark aside).
#[derive(Serialize, Debug, PartialEq)]
pub struct SqlFile {
    pub name: String,
    pub text: String,
}

/// Reads an open `.sql` file for the editor. Nothing else: no other extension, nothing over MAX_SQL_FILE, nothing that
/// is not UTF-8 text. Each refusal says why. Nothing is run.
pub fn read_sql(path: &Path, file: File) -> Res<SqlFile> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("sql")) {
        return Err(DbError::input(format!("{name} is not a .sql file. Only SQL files open in the query editor.")));
    }
    let meta = file.metadata().map_err(|e| DbError::input(format!("{name} could not be read: {e}")))?;
    if !meta.is_file() {
        return Err(DbError::input(format!("{name} is not a file.")));
    }
    let too_big = || DbError::input(format!("{name} is larger than 5 MB, the most the query editor opens."));
    if meta.len() > MAX_SQL_FILE {
        return Err(too_big());
    }
    // Read from the file that was checked, and no further than the limit even if it grew meanwhile.
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_SQL_FILE + 1).read_to_end(&mut bytes).map_err(|e| DbError::input(format!("{name} could not be read: {e}")))?;
    if bytes.len() as u64 > MAX_SQL_FILE {
        return Err(too_big());
    }
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    let text = std::str::from_utf8(bytes).map_err(|_| DbError::input(format!("{name} is not UTF-8 text, so it cannot be opened as SQL.")))?;
    if text.contains('\0') {
        return Err(DbError::input(format!("{name} holds binary data, not SQL text.")));
    }
    Ok(SqlFile { name, text: text.to_string() })
}

/// A file dropped on the window, once (grants.rs): any other path is refused before the disk is looked at.
#[tauri::command]
pub async fn read_sql_file(app: State<'_, crate::App>, path: String) -> Res<SqlFile> {
    let file = app.grants.open_dropped(&path)?;
    tokio::task::spawn_blocking(move || read_sql(Path::new(&path), file)).await.map_err(|e| DbError::new("db", e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_leftover_partial_symlink_is_replaced_not_followed() {
        let dir = std::env::temp_dir().join(format!("loupe-partial-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let (victim, partial) = (dir.join("victim"), dir.join("out.csv.partial"));
        std::fs::write(&victim, "keep").unwrap();
        std::os::unix::fs::symlink(&victim, &partial).unwrap();
        new_partial(&partial).unwrap().0.write_all(b"export").unwrap();
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "keep");
        assert_eq!(std::fs::read_to_string(&partial).unwrap(), "export");
        assert!(!std::fs::symlink_metadata(&partial).unwrap().file_type().is_symlink());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_is_not_put_in_a_folder_swapped_during_the_write() {
        let root = std::env::temp_dir().join(format!("loupe-swap-{}", uuid::Uuid::new_v4().simple()));
        let (out, elsewhere) = (root.join("out"), root.join("elsewhere"));
        std::fs::create_dir_all(&out).unwrap();
        std::fs::create_dir_all(&elsewhere).unwrap();
        let target = out.join("a.csv");
        let partial = partial_of(&target);
        let (mut f, folder) = new_partial(&partial).unwrap();
        f.write_all(b"rows").unwrap();
        // The folder is moved away mid-write and a symlink to another folder takes its name.
        std::fs::rename(&out, root.join("moved")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &out).unwrap();
        assert!(put_in_place(&partial, &target, &folder).unwrap_err().to_string().contains("folder changed"));
        assert!(std::fs::read_dir(&elsewhere).unwrap().next().is_none(), "nothing lands in the other folder");
        // Unchanged, it goes in place.
        let t2 = elsewhere.join("b.csv");
        let (mut f, folder) = new_partial(&partial_of(&t2)).unwrap();
        f.write_all(b"ok").unwrap();
        put_in_place(&partial_of(&t2), &t2, &folder).unwrap();
        assert_eq!(std::fs::read_to_string(&t2).unwrap(), "ok");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn sql_files() {
        let dir = std::env::temp_dir().join(format!("loupe-sqlfile-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let write = |name: &str, bytes: &[u8]| {
            let p = dir.join(name);
            std::fs::write(&p, bytes).unwrap();
            p
        };
        // Text comes back as written: comments, blank lines, several statements, CRLF; a BOM is dropped.
        let script = "-- seed\r\nSELECT 1;\n\n/* two */\nselect 'ü' as x;\n";
        let read = |p: &Path| read_sql(p, File::open(p).unwrap());
        assert_eq!(read(&write("a.sql", script.as_bytes())).unwrap(), SqlFile { name: "a.sql".into(), text: script.into() });
        assert_eq!(read(&write("B.SQL", b"\xEF\xBB\xBFselect 2;")).unwrap().text, "select 2;");
        // Refusals say why.
        let err = |p: &Path| read(p).unwrap_err().message;
        assert!(err(&write("notes.txt", b"select 1;")).contains("not a .sql file"));
        assert!(err(&write("latin1.sql", b"select '\xE9';")).contains("not UTF-8"));
        assert!(err(&write("bin.sql", b"select\0")).contains("binary"));
        std::fs::create_dir_all(dir.join("folder.sql")).unwrap();
        assert!(err(&dir.join("folder.sql")).contains("not a file"));
        let big = write("big.sql", &vec![b'-'; (MAX_SQL_FILE + 1) as usize]);
        assert!(err(&big).contains("larger than 5 MB, the most the query editor opens"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn free_names() {
        let dir = std::env::temp_dir().join(format!("loupe-freename-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(free_name(&dir, "awards_2026-11-26_114300.csv"), "awards_2026-11-26_114300.csv");
        std::fs::write(dir.join("awards_2026-11-26_114300.csv"), "").unwrap();
        assert_eq!(free_name(&dir, "awards_2026-11-26_114300.csv"), "awards_2026-11-26_114300-2.csv");
        std::fs::write(dir.join("awards_2026-11-26_114300-2.csv"), "").unwrap();
        assert_eq!(free_name(&dir, "awards_2026-11-26_114300.csv"), "awards_2026-11-26_114300-3.csv");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The Rust exporter and the UI's copy formatter (src/lib/export.ts) must agree byte for byte.
    #[test]
    fn matches_shared_fixtures() {
        let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../dev/format-fixtures.json")).unwrap();
        let doc: Value = serde_json::from_str(&text).unwrap();
        for case in doc["cases"].as_array().unwrap() {
            let cols: Vec<(String, String)> = case["columns"].as_array().unwrap().iter().map(|c| (c["name"].as_str().unwrap().to_string(), c["category"].as_str().unwrap().to_string())).collect();
            let cols: Vec<(String, &str)> = cols.iter().map(|(n, c)| (n.clone(), c.as_str())).collect();
            for (name, format) in [("csv", Format::Csv), ("tsv", Format::Tsv), ("json", Format::Json), ("jsonl", Format::Jsonl)] {
                let mut f = Formatter::new(format, case["headers"].as_bool().unwrap(), &cols);
                let mut out = String::new();
                f.head(&mut out);
                for row in case["rows"].as_array().unwrap() {
                    f.row(row.as_array().unwrap(), &mut out);
                }
                f.tail(&mut out);
                assert_eq!(out, case["expected"][name].as_str().unwrap(), "{} / {name}", case["name"]);
            }
        }
    }

    /// Agents' CSV: text a spreadsheet would run as a formula gets a leading ', numbers (also exact decimals kept as
    /// text) and everything else are written as they are. Without the guard (the UI's exports) nothing changes.
    #[test]
    fn csv_formula_guard() {
        use serde_json::json;
        let cols = [("t".to_string(), "text"), ("n".to_string(), "num"), ("j".to_string(), "json")];
        let csv = |guard: bool, row: Value| {
            let mut f = Formatter::new(Format::Csv, false, &cols);
            f.guard = guard;
            let mut out = String::new();
            f.row(row.as_array().unwrap(), &mut out);
            (out, f.guarded)
        };
        for (cell, want, guarded) in [
            ("=1+2", "'=1+2", 1),
            ("+1 555", "'+1 555", 1),
            ("-x", "'-x", 1),
            ("@SUM(A1)", "'@SUM(A1)", 1),
            ("\tx", "\"'\tx\"", 1),
            ("\r=cmd", "\"'\r=cmd\"", 1),
            ("=HYPERLINK(\"a,b\")", "\"'=HYPERLINK(\"\"a,b\"\")\"", 1),
            ("-12.50", "-12.50", 0),
            ("a=b", "a=b", 0),
            ("", "\"\"", 0),
        ] {
            assert_eq!(csv(true, json!([cell, null, null])), (format!("{want},,\n"), guarded), "{cell:?}");
            assert_eq!(csv(false, json!([cell, null, null])).1, 0);
        }
        // A JSON string document is text too; a number stays a number.
        assert_eq!(csv(true, json!([null, "-3.5", "\"=cmd\""])).0, ",-3.5,'=cmd\n");
    }

    async fn session(engine: &str) -> std::sync::Arc<Session> {
        let (port, db) = if engine == "postgres" { (55442, "assessments") } else { (53316, "storefront") };
        let cfg = crate::settings::ConnConfig { id: "x".into(), name: "x".into(), engine: engine.into(), host: "127.0.0.1".into(), port, database: db.into(), user: "loupe".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        std::sync::Arc::new(db::open(&cfg, db, "loupe-dev", 4).await.unwrap())
    }

    /// Whole 320k-row tables stream to disk; a cancelled export leaves no file behind.
    /// LOUPE_EXPORT_SMALL=1 exports 10 rows instead, to compare peak memory against.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn streams_and_cancels() {
        let small = std::env::var("LOUPE_EXPORT_SMALL").is_ok();
        for (engine, sql, format, file) in [("postgres", "select * from audit.request_log", Format::Csv, "/tmp/loupe-export-pg.csv"), ("mysql", "select * from page_views", Format::Jsonl, "/tmp/loupe-export-my.jsonl")] {
            let s = session(engine).await;
            let sql = if small { format!("{sql} limit 10") } else { sql.into() };
            let done = export(&s, &Registry::default(), &Source::Sql { sql }, format, true, Path::new(file), "e", 600_000, |_, _| {}).await.unwrap();
            let lines = io::BufRead::lines(io::BufReader::new(File::open(file).unwrap())).count() as u64;
            println!("{engine}: {} rows, {} bytes, {} ms, {} lines", done.rows, done.bytes, done.ms, lines);
            assert_eq!(done.rows, if small { 10 } else { 320_000 });
            assert_eq!(lines, done.rows + if format == Format::Csv { 1 } else { 0 });
            std::fs::remove_file(file).unwrap();

            // A result far larger than the export can finish in 0.8 s.
            let huge = if engine == "postgres" { "select a.* from audit.request_log a, generate_series(1, 20)" } else { "select a.* from page_views a, page_views b" };
            let (reg, path) = (Registry::default(), format!("{file}.cancel"));
            let (r2, s2, p2) = (reg.clone(), s.clone(), path.clone());
            let h = tokio::spawn(async move { export(&s2, &r2, &Source::Sql { sql: huge.into() }, format, true, Path::new(&p2), "c", 600_000, |_, _| {}).await });
            tokio::time::sleep(std::time::Duration::from_millis(800)).await;
            if !reg.cancel("c", "cancelled").await {
                panic!("{engine}: nothing to cancel; export ended with {:?}", h.await.unwrap().map(|s| s.rows));
            }
            assert_eq!(h.await.unwrap().unwrap_err().kind, "cancelled");
            assert!(!Path::new(&path).exists() && !partial_of(Path::new(&path)).exists());
        }
    }
}
