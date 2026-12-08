// Query history: every statement Loupe sends to a server, kept in SQLite (`history.db` in the app config dir).
// Callers only push into a channel; one background task owns the file, so the query path never waits for the disk.
use crate::db::Session;
use crate::error::{DbError, Res};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqliteRow, SqliteSynchronous};
use sqlx::{ConnectOptions, Connection, Executor, QueryBuilder, Row, Sqlite, SqliteConnection};
use std::future::Future;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, oneshot};

/// Loupe's own metadata reads, and dashboards (whose polling would bury what the user ran by hand); the history
/// screen hides them unless asked (see QueryOrigin in src/data/api.ts).
const INTERNAL: [&str; 7] = ["record", "titles", "references", "introspection", "connect", "validate", "dashboard"];

/// Every origin a command may pass in.
pub const ORIGINS: [&str; 16] = ["query", "write", "browse", "filter", "count", "edit", "export", "timeline", "explore", "record", "titles", "references", "introspection", "connect", "validate", "dashboard"];

/// One statement as it is recorded. `internal` is not set by callers: it follows from `origin`.
#[derive(Debug)]
pub struct Entry {
    pub at: i64, // ms since epoch, when the statement started
    pub conn_id: String,
    pub conn_name: String,
    pub environment: Option<String>,
    pub engine: &'static str,
    pub database: String,
    pub sql: String,
    pub params: Option<Vec<Value>>,
    pub origin: String,
    pub ms: u64,
    pub error: Option<(String, Option<String>)>, // message, code
    pub rows: Option<u64>,
    pub affected: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HistoryQuery {
    pub search: Option<String>,
    pub conn_id: Option<String>,
    pub origins: Option<Vec<String>>,
    pub status: Option<String>,
    pub include_internal: bool,
    pub before_id: Option<i64>,
    pub limit: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub at: i64,
    pub conn_id: String,
    pub conn_name: String,
    pub environment: Option<String>,
    pub engine: String,
    pub database: String,
    pub sql: String,
    pub params: Option<Value>,
    pub origin: String,
    pub internal: bool,
    pub ms: i64,
    pub ok: bool,
    pub error: Option<String>,
    pub error_code: Option<String>,
    pub rows: Option<i64>,
    pub affected: Option<i64>,
}

/// 0 switches that limit off.
#[derive(Clone, Copy)]
struct Retention {
    days: u32,
    max: u32,
}

// Until the UI sends its settings (src/data/settings.ts defaults).
const DEFAULT_RETENTION: Retention = Retention { days: 90, max: 50_000 };

enum Msg {
    Entry(Entry),
    List(HistoryQuery, oneshot::Sender<Res<Vec<HistoryEntry>>>),
    Clear(Option<i64>, oneshot::Sender<Res<u64>>),
    Configure(Retention, oneshot::Sender<Res<()>>),
    /// Answered once everything sent before it is written.
    Flush(oneshot::Sender<Res<()>>),
}

static TX: OnceLock<mpsc::UnboundedSender<Msg>> = OnceLock::new();

/// Start the history in `dir`. Safe to call once per process; later calls are ignored.
pub fn init(dir: PathBuf) {
    let (tx, rx) = mpsc::unbounded_channel();
    if TX.set(tx).is_ok() {
        tauri::async_runtime::spawn(actor(dir.join("history.db"), rx));
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Record one statement. Never blocks; entries are dropped when the history is not running.
pub fn record(e: Entry) {
    if let Some(tx) = TX.get() {
        let _ = tx.send(Msg::Entry(e));
    }
}

/// What an edit's history keeps in place of the value it wrote: the key identifies the row, the value may be
/// anything (a token, a personal detail) and is not needed to understand what ran.
pub const NOT_KEPT: &str = "(value not kept)";

/// Record a finished statement that ran on `sess`. `at` is `now_ms()` taken before it started; `outcome` is
/// (rows returned, rows changed) or the error. Credentials typed into the SQL are masked before it is stored.
/// Agents' sessions are not recorded here: AI Activity keeps their work, with its own retention.
pub fn log(sess: &Session, origin: &str, sql: &str, params: Option<Vec<Value>>, at: i64, ms: u64, outcome: Result<(Option<u64>, Option<u64>), &DbError>) {
    // A result or an error the server sent is the database answering: the health check counts it (Session::heard).
    if !matches!(outcome, Err(e) if matches!(e.kind, "connection" | "timeout" | "cancelled" | "unknown")) {
        sess.heard();
    }
    if TX.get().is_none() || sess.meta.agent {
        return;
    }
    let (rows, affected, error) = match outcome {
        Ok((rows, affected)) => (rows, affected, None),
        Err(e) => (None, None, Some((redact(&e.message, sess.meta.engine).into_owned(), e.code.clone()))),
    };
    let params = params.map(|mut p| {
        if origin == "edit" && !p.is_empty() {
            p[0] = Value::String(NOT_KEPT.into());
        }
        p
    });
    record(Entry {
        at,
        conn_id: sess.meta.id.clone(),
        conn_name: sess.meta.name.clone(),
        environment: sess.meta.environment.clone(),
        engine: sess.meta.engine,
        database: sess.database.clone(),
        sql: redact(sql, sess.meta.engine).into_owned(),
        params,
        origin: origin.to_string(),
        ms,
        error,
        rows,
        affected,
    });
}

/// SQL with credentials masked as '***': the string after PASSWORD or IDENTIFIED ... BY (CREATE/ALTER ROLE,
/// CREATE USER, SET PASSWORD, foreign-server options), a password= inside a connection string, and the
/// password part of a user:password@host URL. Everything else is kept as typed.
pub fn redact<'a>(sql: &'a str, engine: &str) -> std::borrow::Cow<'a, str> {
    let lower = sql.to_ascii_lowercase();
    if !(lower.contains("password") || lower.contains("identified") || lower.contains("://")) {
        return std::borrow::Cow::Borrowed(sql);
    }
    let b = sql.as_bytes();
    let (mut out, mut words, mut i) = (String::with_capacity(sql.len()), Vec::<String>::new(), 0);
    while i < b.len() {
        let c = b[i];
        if c == b'\'' {
            // A string literal: '' doubles a quote; MySQL also escapes with a backslash.
            let mut j = i + 1;
            while j < b.len() {
                if engine == "mysql" && b[j] == b'\\' {
                    j += 2;
                    continue;
                }
                if b[j] == b'\'' {
                    if b.get(j + 1) == Some(&b'\'') {
                        j += 2;
                        continue;
                    }
                    break;
                }
                j += 1;
            }
            let end = (j + 1).min(b.len());
            let recent = |w: &str| words.iter().rev().take(4).any(|x| x == w);
            if recent("password") || (recent("by") && recent("identified")) {
                out.push_str("'***'");
            } else {
                out.push_str(&mask_inside(&sql[i..end]));
            }
            words.clear();
            i = end;
        } else if c.is_ascii_alphabetic() || c == b'_' {
            let s = i;
            while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
                i += 1;
            }
            words.push(lower[s..i].to_string());
            out.push_str(&sql[s..i]);
        } else {
            let s = i;
            i += sql[i..].chars().next().map_or(1, char::len_utf8);
            out.push_str(&sql[s..i]);
        }
    }
    std::borrow::Cow::Owned(mask_inside(&out).into_owned())
}

/// Inside a literal or message: password=value (libpq/ODBC style) and scheme://user:password@host.
fn mask_inside(s: &str) -> std::borrow::Cow<'_, str> {
    let lower = s.to_ascii_lowercase();
    let mut cuts: Vec<(usize, usize)> = vec![];
    let mut from = 0;
    while let Some(at) = lower[from..].find("password") {
        let mut j = from + at + "password".len();
        let skip_ws = |j: &mut usize| {
            while lower.as_bytes().get(*j).is_some_and(|b| *b == b' ') {
                *j += 1;
            }
        };
        skip_ws(&mut j);
        if lower.as_bytes().get(j) == Some(&b'=') {
            j += 1;
            skip_ws(&mut j);
            let v = j;
            while lower.as_bytes().get(j).is_some_and(|b| !matches!(b, b' ' | b'\'' | b'"' | b';' | b'&' | b')' | b'\n' | b'\t')) {
                j += 1;
            }
            if j > v {
                cuts.push((v, j));
            }
        }
        from = j.max(from + at + 1);
    }
    let mut from = 0;
    while let Some(at) = lower[from..].find("://") {
        let start = from + at + 3;
        let end = lower[start..].find(|c: char| c == '/' || c.is_whitespace() || c == '\'').map_or(lower.len(), |e| start + e);
        if let Some(atsign) = lower[start..end].rfind('@') {
            if let Some(colon) = lower[start..start + atsign].find(':') {
                cuts.push((start + colon + 1, start + atsign));
            }
        }
        from = end.max(start);
    }
    if cuts.is_empty() {
        return std::borrow::Cow::Borrowed(s);
    }
    cuts.sort();
    let (mut out, mut at) = (String::with_capacity(s.len()), 0);
    for (a, z) in cuts {
        if a >= at {
            out.push_str(&s[at..a]);
            out.push_str("***");
            at = z;
        }
    }
    out.push_str(&s[at..]);
    std::borrow::Cow::Owned(out)
}

/// Run one of Loupe's own statements and log it. `count` says how many rows it returned.
pub async fn logged<T>(sess: &Session, origin: &str, sql: &str, params: Option<Vec<Value>>, count: impl FnOnce(&T) -> u64, run: impl Future<Output = Result<T, sqlx::Error>>) -> Res<T> {
    let (at, t) = (now_ms(), Instant::now());
    let out = run.await.map_err(DbError::from);
    log(sess, origin, sql, params, at, t.elapsed().as_millis() as u64, out.as_ref().map(|v| (Some(count(v)), None)));
    out
}

/* Commands ------------------------------------------------------------------ */

fn unavailable() -> DbError {
    DbError::new("db", "The query history is not running.")
}

async fn ask<T>(make: impl FnOnce(oneshot::Sender<Res<T>>) -> Msg) -> Res<T> {
    let tx = TX.get().ok_or_else(unavailable)?;
    let (reply, rx) = oneshot::channel();
    tx.send(make(reply)).map_err(|_| unavailable())?;
    rx.await.map_err(|_| unavailable())?
}

pub async fn list(q: HistoryQuery) -> Res<Vec<HistoryEntry>> {
    ask(|r| Msg::List(q, r)).await
}

/// Delete entries that started before `before_ms` (all when None); returns how many went.
pub async fn clear(before_ms: Option<i64>) -> Res<u64> {
    ask(|r| Msg::Clear(before_ms, r)).await
}

pub async fn configure(retention_days: u32, max_entries: u32) -> Res<()> {
    ask(|r| Msg::Configure(Retention { days: retention_days, max: max_entries }, r)).await
}

/// Waits until every entry recorded so far is written (on quit).
pub async fn flush() -> Res<()> {
    ask(Msg::Flush).await
}

/* The task that owns the file ----------------------------------------------- */

async fn open(path: &PathBuf) -> Result<SqliteConnection, String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    }
    let mut c = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .connect()
        .await
        .map_err(|e| format!("Could not open {}: {e}", path.display()))?;
    c.execute(
        "CREATE TABLE IF NOT EXISTS history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            at INTEGER NOT NULL, conn_id TEXT NOT NULL, conn_name TEXT NOT NULL, environment TEXT, engine TEXT NOT NULL, db_name TEXT NOT NULL,
            sql TEXT NOT NULL, params TEXT, origin TEXT NOT NULL, internal INTEGER NOT NULL,
            ms INTEGER NOT NULL, ok INTEGER NOT NULL, error TEXT, error_code TEXT, row_count INTEGER, affected INTEGER
        );
        CREATE INDEX IF NOT EXISTS history_at ON history (at);
        CREATE INDEX IF NOT EXISTS history_conn ON history (conn_id);
        UPDATE history SET params = json_replace(params, '$[0]', '(value not kept)')
            WHERE origin = 'edit' AND params IS NOT NULL AND json_array_length(params) > 0 AND json_extract(params, '$[0]') IS NOT '(value not kept)';",
    )
    .await
    .map_err(|e| format!("Could not prepare {}: {e}", path.display()))?;
    Ok(c)
}

async fn actor(path: PathBuf, mut rx: mpsc::UnboundedReceiver<Msg>) {
    let mut db = open(&path).await;
    if let Err(e) = &db {
        eprintln!("history: {e}");
    }
    let mut keep = DEFAULT_RETENTION;
    if let Ok(c) = db.as_mut() {
        let _ = prune(c, keep).await;
    }
    let mut since_prune = 0;
    let mut held: Option<Msg> = None;
    loop {
        let msg = match held.take() {
            Some(m) => m,
            None => match rx.recv().await {
                Some(m) => m,
                None => return,
            },
        };
        match msg {
            Msg::Entry(first) => {
                // A burst becomes one transaction; the first message that is not an entry ends it, so order holds.
                let mut batch = vec![first];
                while let Ok(next) = rx.try_recv() {
                    match next {
                        Msg::Entry(e) => batch.push(e),
                        other => {
                            held = Some(other);
                            break;
                        }
                    }
                }
                if let Ok(c) = db.as_mut() {
                    if let Err(e) = insert(c, &batch).await {
                        eprintln!("history: cannot write: {e}");
                    }
                    since_prune += batch.len();
                    if since_prune >= 200 {
                        since_prune = 0;
                        let _ = prune(c, keep).await;
                    }
                }
            }
            Msg::List(q, reply) => {
                let _ = reply.send(match db.as_mut() {
                    Ok(c) => list_rows(c, &q).await.map_err(DbError::from),
                    Err(e) => Err(DbError::new("db", e.clone())),
                });
            }
            Msg::Clear(before, reply) => {
                let _ = reply.send(match db.as_mut() {
                    Ok(c) => clear_rows(c, before).await.map_err(DbError::from),
                    Err(e) => Err(DbError::new("db", e.clone())),
                });
            }
            Msg::Configure(r, reply) => {
                keep = r;
                let _ = reply.send(match db.as_mut() {
                    Ok(c) => prune(c, keep).await.map(|_| ()).map_err(DbError::from),
                    Err(e) => Err(DbError::new("db", e.clone())),
                });
            }
            Msg::Flush(reply) => {
                let _ = reply.send(Ok(()));
            }
        }
    }
}

async fn insert(c: &mut SqliteConnection, batch: &[Entry]) -> sqlx::Result<()> {
    let mut tx = c.begin().await?;
    for e in batch {
        let params = e.params.as_ref().and_then(|p| serde_json::to_string(p).ok());
        sqlx::query("INSERT INTO history (at, conn_id, conn_name, environment, engine, db_name, sql, params, origin, internal, ms, ok, error, error_code, row_count, affected) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .bind(e.at)
            .bind(&e.conn_id)
            .bind(&e.conn_name)
            .bind(&e.environment)
            .bind(e.engine)
            .bind(&e.database)
            .bind(&e.sql)
            .bind(params)
            .bind(&e.origin)
            .bind(INTERNAL.contains(&e.origin.as_str()))
            .bind(e.ms as i64)
            .bind(e.error.is_none())
            .bind(e.error.as_ref().map(|x| &x.0))
            .bind(e.error.as_ref().and_then(|x| x.1.as_ref()))
            .bind(e.rows.map(|n| n as i64))
            .bind(e.affected.map(|n| n as i64))
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await
}

/// Drop entries older than the retention and everything beyond the newest `max`.
async fn prune(c: &mut SqliteConnection, keep: Retention) -> sqlx::Result<u64> {
    let mut gone = 0;
    if keep.days > 0 {
        gone += sqlx::query("DELETE FROM history WHERE at < ?").bind(now_ms() - keep.days as i64 * 86_400_000).execute(&mut *c).await?.rows_affected();
    }
    if keep.max > 0 {
        gone += sqlx::query("DELETE FROM history WHERE id <= (SELECT id FROM history ORDER BY id DESC LIMIT 1 OFFSET ?)").bind(keep.max as i64).execute(&mut *c).await?.rows_affected();
    }
    Ok(gone)
}

async fn clear_rows(c: &mut SqliteConnection, before: Option<i64>) -> sqlx::Result<u64> {
    let q = match before {
        Some(ms) => sqlx::query("DELETE FROM history WHERE at < ?").bind(ms),
        None => sqlx::query("DELETE FROM history"),
    };
    Ok(q.execute(&mut *c).await?.rows_affected())
}

fn entry_of(r: &SqliteRow) -> HistoryEntry {
    HistoryEntry {
        id: r.get("id"),
        at: r.get("at"),
        conn_id: r.get("conn_id"),
        conn_name: r.get("conn_name"),
        environment: r.get("environment"),
        engine: r.get("engine"),
        database: r.get("db_name"),
        sql: r.get("sql"),
        params: r.get::<Option<String>, _>("params").and_then(|p| serde_json::from_str(&p).ok()),
        origin: r.get("origin"),
        internal: r.get("internal"),
        ms: r.get("ms"),
        ok: r.get("ok"),
        error: r.get("error"),
        error_code: r.get("error_code"),
        rows: r.get("row_count"),
        affected: r.get("affected"),
    }
}

/// Newest first. The search is a case-insensitive substring of the SQL (ASCII case folding).
async fn list_rows(c: &mut SqliteConnection, q: &HistoryQuery) -> sqlx::Result<Vec<HistoryEntry>> {
    let mut b: QueryBuilder<Sqlite> = QueryBuilder::new("SELECT * FROM history WHERE 1 = 1");
    if !q.include_internal {
        b.push(" AND internal = 0");
    }
    if let Some(s) = q.search.as_deref().filter(|s| !s.is_empty()) {
        b.push(" AND instr(lower(sql), lower(").push_bind(s).push(")) > 0");
    }
    if let Some(id) = q.conn_id.as_deref() {
        b.push(" AND conn_id = ").push_bind(id);
    }
    if let Some(origins) = q.origins.as_ref().filter(|o| !o.is_empty()) {
        b.push(" AND origin IN (");
        let mut sep = b.separated(", ");
        for o in origins {
            sep.push_bind(o.as_str());
        }
        b.push(")");
    }
    match q.status.as_deref() {
        Some("ok") => b.push(" AND ok = 1"),
        Some("error") => b.push(" AND ok = 0"),
        _ => &mut b,
    };
    if let Some(id) = q.before_id {
        b.push(" AND id < ").push_bind(id);
    }
    b.push(" ORDER BY id DESC LIMIT ").push_bind(q.limit.unwrap_or(200).clamp(1, 1000));
    Ok(b.build().fetch_all(&mut *c).await?.iter().map(entry_of).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entry(conn: &str, origin: &str, sql: &str, at: i64, error: Option<&str>) -> Entry {
        Entry {
            at,
            conn_id: conn.into(),
            conn_name: "n".into(),
            environment: Some("local".into()),
            engine: "postgres",
            database: "d".into(),
            sql: sql.into(),
            params: Some(vec![json!(1)]),
            origin: origin.into(),
            ms: 3,
            error: error.map(|m| (m.into(), Some("42P01".into()))),
            rows: Some(2),
            affected: None,
        }
    }

    async fn ids(c: &mut SqliteConnection, q: HistoryQuery) -> Vec<i64> {
        list_rows(c, &q).await.unwrap().iter().map(|e| e.id).collect()
    }

    #[tokio::test]
    async fn store_filters_pages_and_prunes() {
        let dir = std::env::temp_dir().join(format!("loupe-history-unit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut c = open(&dir.join("history.db")).await.unwrap();
        let now = now_ms();
        let batch = [
            entry("a", "query", "SELECT * FROM Orders", now - 5, None),
            entry("a", "introspection", "select oid from pg_type", now - 4, None),
            entry("b", "browse", "select 1", now - 3, Some("boom")),
            entry("a", "edit", "UPDATE t SET x = $1", now - 2, None),
            entry("a", "query", "select 2", 1000, None),
        ];
        insert(&mut c, &batch).await.unwrap();
        let q = |f: fn(&mut HistoryQuery)| {
            let mut q = HistoryQuery::default();
            f(&mut q);
            q
        };
        // Newest first, Loupe's own reads hidden unless asked for.
        assert_eq!(ids(&mut c, q(|_| {})).await, [5, 4, 3, 1]);
        assert_eq!(ids(&mut c, q(|q| q.include_internal = true)).await, [5, 4, 3, 2, 1]);
        assert_eq!(ids(&mut c, q(|q| q.search = Some("orders".into()))).await, [1]);
        assert_eq!(ids(&mut c, q(|q| q.origins = Some(vec!["browse".into(), "edit".into()]))).await, [4, 3]);
        assert_eq!(ids(&mut c, q(|q| q.status = Some("error".into()))).await, [3]);
        assert_eq!(ids(&mut c, q(|q| q.status = Some("ok".into()))).await, [5, 4, 1]);
        assert_eq!(ids(&mut c, q(|q| q.conn_id = Some("b".into()))).await, [3]);
        assert_eq!(ids(&mut c, q(|q| (q.include_internal, q.before_id) = (true, Some(4)))).await, [3, 2, 1]);
        assert_eq!(ids(&mut c, q(|q| q.limit = Some(2))).await, [5, 4]);
        let all = list_rows(&mut c, &q(|q| q.include_internal = true)).await.unwrap();
        let edit = all.iter().find(|e| e.id == 4).unwrap();
        assert_eq!((edit.params.clone(), edit.rows, edit.ok, edit.internal, edit.environment.as_deref()), (Some(json!([1])), Some(2), true, false, Some("local")));
        let failed = all.iter().find(|e| e.id == 3).unwrap();
        assert_eq!((failed.ok, failed.error.as_deref(), failed.error_code.as_deref()), (false, Some("boom"), Some("42P01")));
        assert!(all.iter().find(|e| e.id == 2).unwrap().internal);
        // Retention: by age, then by count (newest kept); 0 switches a limit off.
        assert_eq!(prune(&mut c, Retention { days: 1, max: 0 }).await.unwrap(), 1);
        assert_eq!(prune(&mut c, Retention { days: 0, max: 2 }).await.unwrap(), 2);
        assert_eq!(ids(&mut c, q(|q| q.include_internal = true)).await, [4, 3]);
        assert_eq!(clear_rows(&mut c, Some(now - 2)).await.unwrap(), 1);
        assert_eq!(clear_rows(&mut c, None).await.unwrap(), 1);
        assert!(ids(&mut c, q(|q| q.include_internal = true)).await.is_empty());
    }

    #[test]
    fn credentials_never_reach_the_history() {
        let cases = [
            ("postgres", "ALTER ROLE app WITH PASSWORD 's3cr''et' VALID UNTIL 'infinity'", "ALTER ROLE app WITH PASSWORD '***' VALID UNTIL 'infinity'"),
            ("postgres", "create user x password 'p'", "create user x password '***'"),
            ("mysql", r"CREATE USER 'u'@'%' IDENTIFIED BY 'p\'w'", r"CREATE USER 'u'@'%' IDENTIFIED BY '***'"),
            ("mysql", "ALTER USER u IDENTIFIED WITH caching_sha2_password BY 'pw'", "ALTER USER u IDENTIFIED WITH caching_sha2_password BY '***'"),
            ("mysql", "SET PASSWORD FOR u = 'pw'", "SET PASSWORD FOR u = '***'"),
            ("postgres", "select dblink('host=db user=a password=hunter2 dbname=x', 'select 1')", "select dblink('host=db user=a password=*** dbname=x', 'select 1')"),
            ("postgres", "select * from f('postgres://bob:hunter2@db:5432/x')", "select * from f('postgres://bob:***@db:5432/x')"),
            ("postgres", "select 'my password is fine' as note, id from t where name = 'x'", "select 'my password is fine' as note, id from t where name = 'x'"),
        ];
        for (engine, sql, want) in cases {
            assert_eq!(redact(sql, engine), want, "{sql}");
        }
        assert!(matches!(redact("select 1", "postgres"), std::borrow::Cow::Borrowed(_)));
    }
}
