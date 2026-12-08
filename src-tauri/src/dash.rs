// Dashboards: read-only widget and dropdown queries with typed variables bound by the driver, and the saved
// dashboard definitions (dashboards.json, beside connections.json).
//
// A query names variables as `:name`. Each occurrence becomes a bound parameter: PostgreSQL `CAST($k AS <type>)`
// (the type the server infers for that spot, or the variable's own when it cannot), MySQL `?` of a server-side
// prepared statement fed from user variables that the driver sets. A value is never written into the SQL. Every
// run is one statement in a read-only transaction with a time limit, cancellable, and bounded on the server (a
// PostgreSQL cursor, MySQL's sql_select_limit). A SELECT can still call a function that does more than read; the
// read-only transaction is the server's guard against writes, not a promise that nothing else happens.
use crate::db::{self, Assist, Cut, Param, Pool, Registry, ResultColumn, Session};
use crate::error::{DbError, Res};
use crate::{history, lex};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The most rows one widget reads, whatever its own LIMIT says.
pub const WIDGET_CAP: usize = 10_000;
/// A dropdown query with no LIMIT of its own returns at most this many options unless the variable sets fewer.
pub const OPTIONS_DEFAULT: usize = 100;
/// The most options any dropdown query returns, even with a LIMIT of its own.
pub const OPTIONS_HARD: usize = 1000;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParamIn {
    pub name: String,
    /// text | number | bool | date | timestamp
    pub kind: String,
    /// None: SQL NULL (an optional variable left unset).
    pub value: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DashRequest {
    pub sql: String,
    pub params: Vec<ParamIn>,
    /// widget | options
    pub purpose: String,
    /// Widget: fewer rows than WIDGET_CAP. Options: the dropdown's maximum (default OPTIONS_DEFAULT).
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DashResult {
    pub columns: Vec<ResultColumn>,
    pub rows: Vec<Vec<Value>>,
    pub ms: u64,
    /// More rows existed than `cap`.
    pub truncated: bool,
    pub cap: usize,
}

/// The statement as it will run, with what to bind and how to map the server's error positions back.
#[derive(Debug, PartialEq)]
pub(crate) struct Planned {
    pub(crate) sql: String,
    pub(crate) binds: Vec<Param>,
    /// (start, end) in the final text and in the user's text, in characters, for each replaced placeholder.
    pub(crate) spans: Vec<(usize, usize, usize, usize)>,
}

const READS: [&str; 4] = ["SELECT", "WITH", "VALUES", "TABLE"];

/// What the statement may be: one read-only statement. Checked here, whatever the UI already checked.
pub(crate) fn check(engine: &str, sql: &str, purpose: &str) -> Res<lex::Scan> {
    if sql.trim().is_empty() {
        return Err(DbError::input("There is no SQL to run."));
    }
    if lex::several(engine, sql) {
        return Err(DbError::input("A dashboard query is one statement. Remove the other statements."));
    }
    if engine == "mysql" && lex::executable(sql) {
        return Err(DbError::input("Executable comments (/*! … */) are refused: MySQL runs what is inside them."));
    }
    let scan = lex::scan(engine, sql);
    if !READS.contains(&scan.first.as_str()) {
        return Err(DbError::input("Dashboards only read: a query starts with SELECT, WITH, VALUES or TABLE."));
    }
    if scan.dml || scan.into {
        return Err(DbError::input("This statement may write data or take locks (INSERT, UPDATE, DELETE, MERGE, SELECT INTO, FOR UPDATE). Dashboards only read."));
    }
    // MySQL bounds a statement without LIMIT through sql_select_limit, which only SELECT obeys.
    if purpose == "options" && engine == "mysql" && !scan.limit && !matches!(scan.first.as_str(), "SELECT" | "WITH") {
        return Err(DbError::input("This dropdown query cannot be bounded on the server. Add a LIMIT."));
    }
    Ok(scan)
}

/// A value as the parameter of its kind, checked before anything runs.
fn param(p: &ParamIn) -> Res<Param> {
    let Some(v) = &p.value else { return Ok(Param::Null) };
    let bad = |what: &str| DbError::input(format!("The value of :{} is not {what}.", p.name));
    Ok(match p.kind.as_str() {
        "number" => {
            let t = v.trim();
            if let Ok(n) = t.parse::<i64>() {
                Param::Int(n)
            } else if regex_decimal(t) {
                Param::Dec(t.to_string())
            } else {
                return Err(bad("a number"));
            }
        }
        "bool" => match v.as_str() {
            "true" => Param::Bool(true),
            "false" => Param::Bool(false),
            _ => return Err(bad("true or false")),
        },
        "date" if !is_date(v) => return Err(bad("a date (YYYY-MM-DD)")),
        "timestamp" if !(v.len() >= 16 && is_date(&v[..10])) => return Err(bad("a date and time")),
        "text" | "date" | "timestamp" => Param::Text(v.clone()),
        k => return Err(DbError::input(format!("Unknown variable kind {k}."))),
    })
}

fn regex_decimal(s: &str) -> bool {
    let s = s.strip_prefix('-').unwrap_or(s);
    let (a, b) = s.split_once('.').unwrap_or((s, ""));
    !a.is_empty() && a.bytes().all(|c| c.is_ascii_digit()) && b.bytes().all(|c| c.is_ascii_digit()) && a.len() + b.len() <= 60
}

fn is_date(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10 && b[4] == b'-' && b[7] == b'-' && b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

/// The type a variable kind stands for in PostgreSQL, when the server cannot tell from where it is used.
fn pg_declared(kind: &str) -> &'static str {
    match kind {
        "number" => "numeric",
        "bool" => "boolean",
        "date" => "date",
        "timestamp" => "timestamp",
        _ => "text",
    }
}

/// Rewrite every `:name` with `replace(occurrence index, param)`. Unknown names are an error.
fn rewrite(engine: &str, sql: &str, params: &[ParamIn], replace: impl Fn(usize, &ParamIn) -> String) -> Res<Planned> {
    let (mut out, mut binds, mut spans, mut last) = (String::new(), vec![], vec![], 0usize);
    let chars = |s: &str| s.chars().count();
    for (k, ph) in lex::placeholders(engine, sql).iter().enumerate() {
        let p = params.iter().find(|p| p.name == ph.name).ok_or_else(|| DbError::input(format!("The query uses :{}, which has no value.", ph.name)))?;
        out.push_str(&sql[last..ph.start]);
        let at = chars(&out);
        let piece = replace(k + 1, p);
        out.push_str(&piece);
        spans.push((at, at + chars(&piece), chars(&sql[..ph.start]), chars(&sql[..ph.end])));
        binds.push(param(p)?);
        last = ph.end;
    }
    out.push_str(&sql[last..]);
    Ok(Planned { sql: out, binds, spans })
}

/// A 1-based character position in the final text, as one in the user's text (a placeholder maps to its start).
pub(crate) fn remap(pos: usize, spans: &[(usize, usize, usize, usize)]) -> usize {
    let p = pos - 1;
    let mut shift: isize = 0;
    for &(fs, fe, os, oe) in spans {
        if p < fs {
            break;
        }
        if p < fe {
            return os + 1;
        }
        shift = oe as isize - fe as isize;
    }
    (p as isize + shift).max(0) as usize + 1
}

/// PostgreSQL: the type each occurrence takes where it stands, asked of the server without running anything.
/// None when the server cannot decide one (`:x IS NULL`, a bare `SELECT :x`): then the variables' own types apply.
async fn pg_types(sess: &Session, bare: &str, timeout_ms: u64) -> Res<Option<Vec<String>>> {
    let Pool::Pg(pool) = &sess.pool else { unreachable!() };
    let work = async {
        let (mut conn, oids) = crate::db::first_trip!(pool, c => async {
            match sqlx::Executor::prepare(&mut *c, bare).await {
                Ok(stmt) => match sqlx::Statement::parameters(&stmt) {
                    Some(sqlx::Either::Left(ts)) => Ok(Some(ts.iter().map(|t| t.oid().map(|o| o.0 as i64).unwrap_or(25)).collect::<Vec<i64>>())),
                    _ => Ok(None),
                },
                Err(sqlx::Error::Database(d)) if matches!(d.code().as_deref(), Some("42P18" | "42725" | "42883")) => Ok(None),
                Err(e) => Err(e),
            }
        })?;
        let Some(oids) = oids else { return Ok(None) };
        let names: Vec<(i64, String)> = sqlx::query_as("select oid::int8, format_type(oid, null) from pg_type where oid::int8 = any($1)").bind(&oids).fetch_all(&mut *conn).await?;
        // `unknown` (an untyped spot) is no type to cast to.
        Ok(Some(oids.iter().map(|o| names.iter().find(|(i, _)| i == o).map(|(_, n)| n.clone()).filter(|n| n != "unknown").unwrap_or_else(|| "text".into())).collect()))
    };
    tokio::time::timeout(Duration::from_millis(timeout_ms), work).await.unwrap_or_else(|_| Err(DbError::new("timeout", "The server did not describe the query in time.")))
}

/// The statement with each `:name` bound: `?` for MySQL, `CAST($k AS type)` for PostgreSQL. `sql` ends where the
/// statement ends (no trailing `;`).
pub(crate) async fn plan(sess: &Session, sql: &str, params: &[ParamIn], timeout_ms: u64) -> Res<Planned> {
    plan_with(sess, sql, params, timeout_ms, |k, ty| format!("CAST(${k} AS {ty})")).await
}

/// `plan`, with PostgreSQL's occurrence `k` of type `ty` written by `piece`.
pub(crate) async fn plan_with(sess: &Session, sql: &str, params: &[ParamIn], timeout_ms: u64, piece: impl Fn(usize, &str) -> String) -> Res<Planned> {
    if sess.engine() == "mysql" {
        return rewrite("mysql", sql, params, |_, _| "?".into());
    }
    let bare = rewrite("postgres", sql, params, |k, _| format!("${k}"))?;
    if bare.binds.is_empty() {
        return Ok(bare);
    }
    let inferred = pg_types(sess, &bare.sql, timeout_ms).await.map_err(|mut e| {
        e.position = e.position.map(|pos| remap(pos, &bare.spans));
        e
    })?;
    let ty = |k: usize, p: &ParamIn| inferred.as_ref().and_then(|t| t.get(k - 1).cloned()).unwrap_or_else(|| pg_declared(&p.kind).to_string());
    rewrite("postgres", sql, params, |k, p| piece(k, &ty(k, p)))
}

/// Run one widget or dropdown query. Logged to the history as "dashboard" with its SQL as written, never its values.
pub async fn query(sess: &Session, reg: &Registry, req: &DashRequest, rid: &str, timeout_ms: u64) -> Res<DashResult> {
    let engine = sess.engine();
    let scan = check(engine, &req.sql, &req.purpose)?;
    let cap = match req.purpose.as_str() {
        "widget" => req.limit.unwrap_or(WIDGET_CAP).clamp(1, WIDGET_CAP),
        "options" if scan.limit => OPTIONS_HARD,
        "options" => req.limit.unwrap_or(OPTIONS_DEFAULT).clamp(1, OPTIONS_HARD),
        p => return Err(DbError::input(format!("Unknown purpose {p}."))),
    };
    let (at, started) = (history::now_ms(), Instant::now());
    let out = async {
        let p = plan(sess, &req.sql[..scan.end], &req.params, timeout_ms).await?;
        let assist = match &sess.pool {
            Pool::Pg(_) => Assist::Cursor(format!("{}{}", db::DECLARE, p.sql)),
            Pool::My(_) if !scan.limit => Assist::SelectLimit,
            Pool::My(_) => Assist::None,
        };
        db::run(sess, reg, &p.sql, rid, timeout_ms, Cut { max_rows: cap, assist, binds: p.binds, sink: None }).await.map_err(|mut e| {
            e.position = e.position.map(|pos| remap(pos, &p.spans));
            e
        })
    }
    .await;
    let ms = out.as_ref().map(|e| e.ms).unwrap_or_else(|_| started.elapsed().as_millis() as u64);
    history::log(sess, "dashboard", &req.sql, None, at, ms, out.as_ref().map(|e| (Some(e.rows.len() as u64), None)));
    let e = out?;
    Ok(DashResult { columns: e.columns, rows: e.rows, ms: e.ms, truncated: e.truncated, cap })
}

/// Production runs get a shorter time limit than the UI may ask for.
pub fn timeout_for(environment: Option<&str>, asked: u64) -> u64 {
    asked.clamp(1_000, if environment == Some("production") { 30_000 } else { 120_000 })
}

/// The columns a widget query would return, without running it: the same checks and bound parameters as a run, then
/// the server's PREPARE. Error positions point into the query as written.
pub async fn describe(sess: &Session, sql: &str, params: &[ParamIn], timeout_ms: u64) -> Res<Vec<ResultColumn>> {
    let scan = check(sess.engine(), sql, "widget")?;
    let p = plan(sess, &sql[..scan.end], params, timeout_ms).await?;
    db::describe(sess, &p.sql, timeout_ms).await.map_err(|mut e| {
        e.position = e.position.map(|pos| remap(pos, &p.spans));
        e
    })
}

/* Saved definitions -------------------------------------------------------------------------------------------- */

static WRITE: Mutex<()> = Mutex::new(());

fn file(dir: &Path) -> PathBuf {
    dir.join("dashboards.json")
}

/// Every saved dashboard, as the UI wrote it. Definitions only: no results, no credentials.
pub fn load(dir: &Path) -> Res<Vec<Value>> {
    match std::fs::read_to_string(file(dir)) {
        Ok(s) => serde_json::from_str::<Vec<Value>>(&s).map_err(|e| DbError::input(format!("Dashboards could not be read. dashboards.json is not valid JSON: {e}. The file was not changed."))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(DbError::input(format!("Dashboards could not be read. Could not open dashboards.json: {e}. The file was not changed."))),
    }
}

fn id_of(v: &Value) -> Option<&str> {
    v.get("id").and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// The revision a stored dashboard is at: how many times it was saved (0 for one saved before revisions existed).
pub fn revision_of(v: &Value) -> u64 {
    v.get("revision").and_then(Value::as_u64).unwrap_or(0)
}

/// Replace (or add) one dashboard by id; write a new file and rename it into place. The dashboard's `revision` is the
/// one its edit started from: if the stored copy has moved on since (another window or an agent saved it), nothing
/// is written and the error says so (kind "conflict"). Answers with what was stored, at its new revision.
pub fn save(dir: &Path, mut dash: Value) -> Res<Value> {
    let id = id_of(&dash).ok_or_else(|| DbError::input("A dashboard needs an id."))?.to_string();
    if dash.get("connection").and_then(Value::as_str).is_none_or(str::is_empty) {
        return Err(DbError::input("A dashboard belongs to a connection."));
    }
    let _held = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load(dir)?;
    let base = revision_of(&dash);
    let slot = all.iter_mut().find(|d| id_of(d) == Some(&id));
    let now = slot.as_ref().map_or(0, |d| revision_of(d));
    if slot.is_some() && base != now {
        return Err(DbError::new("conflict", format!("This dashboard changed since revision {base} (it is now at revision {now}), so the save was refused to keep those changes. Read it again and repeat the edit on top of them.")));
    }
    dash["revision"] = Value::from(now + 1);
    match slot {
        Some(d) => *d = dash.clone(),
        None => all.push(dash.clone()),
    }
    write(dir, &all)?;
    Ok(dash)
}

/// Delete one dashboard, if it is still at `revision` (None: whatever it is at). False when there was none.
pub fn delete(dir: &Path, id: &str, revision: Option<u64>) -> Res<bool> {
    let _held = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load(dir)?;
    let Some(d) = all.iter().find(|d| id_of(d) == Some(id)) else { return Ok(false) };
    if let Some(base) = revision.filter(|b| *b != revision_of(d)) {
        return Err(DbError::new("conflict", format!("This dashboard changed since revision {base} (it is now at revision {}), so it was not deleted.", revision_of(d))));
    }
    all.retain(|d| id_of(d) != Some(id));
    write(dir, &all)?;
    Ok(true)
}

fn write(dir: &Path, all: &[Value]) -> Res<()> {
    std::fs::create_dir_all(dir).map_err(|e| DbError::input(format!("Could not create {}: {e}.", dir.display())))?;
    let tmp = dir.join(format!("dashboards.{}.tmp", uuid::Uuid::new_v4().simple()));
    let json = serde_json::to_string_pretty(all).expect("dashboards serialize");
    std::fs::write(&tmp, json).and_then(|_| std::fs::rename(&tmp, file(dir))).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        DbError::input(format!("Could not save dashboards.json: {e}."))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(name: &str, kind: &str, v: Option<&str>) -> ParamIn {
        ParamIn { name: name.into(), kind: kind.into(), value: v.map(str::to_string) }
    }

    #[test]
    fn placeholders_skip_strings_comments_and_casts() {
        let sql = "select ':no', \"q:no\", x::int, a[1:n] -- :no\n/* :no */ from t where id = :user_id and d >= :from";
        let names: Vec<String> = lex::placeholders("postgres", sql).into_iter().map(|p| p.name).collect();
        assert_eq!(names, ["user_id", "from"]);
        assert!(lex::placeholders("mysql", "select @a := 1, ':x' # :y\n from t where c = :z").iter().map(|p| p.name.as_str()).eq(["z"]));
    }

    #[test]
    fn rewrites_every_occurrence_as_its_own_bound_parameter() {
        let ps = [p("u", "number", Some("42")), p("s", "text", None)];
        let out = rewrite("mysql", "select * from t where a = :u or b = :u and c = :s", &ps, |_, _| "?".into()).unwrap();
        assert_eq!(out.sql, "select * from t where a = ? or b = ? and c = ?");
        assert_eq!(out.binds, [Param::Int(42), Param::Int(42), Param::Null]);
        // A big number keeps every digit, as a decimal.
        assert_eq!(param(&p("n", "number", Some("12345678901234567890.25"))).unwrap(), Param::Dec("12345678901234567890.25".into()));
        assert!(param(&p("n", "number", Some("1; drop table t"))).is_err());
        assert!(rewrite("mysql", "select :nope", &ps, |k, _| db::my_var(k)).is_err());
    }

    #[test]
    fn positions_map_back_to_the_text_as_written() {
        let ps = [p("u", "number", Some("1"))];
        let out = rewrite("postgres", "select :u, nope", &ps, |k, _| format!("CAST(${k} AS integer)")).unwrap();
        let at = out.sql.find("nope").unwrap() + 1;
        assert_eq!(remap(at, &out.spans), "select :u, nope".find("nope").unwrap() + 1);
        assert_eq!(remap(9, &out.spans), 8); // inside the replacement: the placeholder's start
    }

    #[test]
    fn only_one_read_only_statement() {
        for bad in ["", "delete from t", "select 1; select 2", "with x as (delete from t returning *) select * from x", "select * into t2 from t", "select * from t for update", "create table x(a int)", "begin"] {
            assert!(check("postgres", bad, "widget").is_err(), "{bad}");
        }
        assert!(check("mysql", "select /*!50000 sleep(1) */ 1", "widget").is_err());
        assert!(check("mysql", "table users", "options").is_err());
        for ok in ["select 1;", "with a as (select 1) select * from a", "values (1)", "select ';'"] {
            assert!(check("postgres", ok, "widget").is_ok(), "{ok}");
        }
    }

    #[test]
    fn a_save_from_an_older_revision_is_refused() {
        let dir = std::env::temp_dir().join(format!("loupe-dash-{}", uuid::Uuid::new_v4().simple()));
        let d = |rev: u64, name: &str| serde_json::json!({ "id": "d1", "connection": "c1", "name": name, "revision": rev, "widgets": [] });
        // Files written before revisions existed are at 0.
        assert_eq!(save(&dir, serde_json::json!({ "id": "d1", "connection": "c1", "widgets": [] })).unwrap()["revision"], 1);
        assert_eq!(save(&dir, d(1, "agent")).unwrap()["revision"], 2);
        // The window still holds revision 1: refused, and the agent's change stays.
        assert_eq!(save(&dir, d(1, "window")).unwrap_err().kind, "conflict");
        assert_eq!(load(&dir).unwrap()[0]["name"], "agent");
        assert_eq!(delete(&dir, "d1", Some(1)).unwrap_err().kind, "conflict");
        assert!(delete(&dir, "d1", Some(2)).unwrap());
        assert!(load(&dir).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}
