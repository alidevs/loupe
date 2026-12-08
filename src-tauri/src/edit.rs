// Editing one cell, found by primary key and confirmed by the user: the only code that writes to a user's database.
//
// An edit never goes through db::query. A write runs in its own read-write transaction on a connection opened for it
// and closed after (never one of the session's shared connections), so the session's protections hold for everything else. Values
// travel as bind parameters (text, cast to the column's type), never inside the SQL text.
use crate::db::{self, classify, ident, Pool, Registry, Session};
use crate::error::{DbError, Res};
use crate::{history, jsontext};
use crate::introspect::ColumnMeta;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::mysql::{MySqlArguments, MySqlPool};
use sqlx::postgres::{PgArguments, PgPool};
use sqlx::query::Query;
use sqlx::{Column, Decode, Executor, MySql, Postgres, Row, Statement, TypeInfo, ValueRef};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The longest a preview or a write may take. PostgreSQL stops itself here; MySQL is asked to through the registry.
const LIMIT_MS: u64 = 10_000;

#[derive(Debug, Deserialize)]
pub struct KeyPart {
    column: String,
    value: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditRequest {
    schema: String,
    table: String,
    key: Vec<KeyPart>,
    column: String,
    original: Value,
    proposed: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditPreview {
    sql: String,
    params: Vec<Value>,
    matches: u32,
    current: Value,
    conflict: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditResult {
    affected: u64,
    value: Value,
    ms: u64,
}

/* Planning: the request checked against the catalog and turned into SQL ----------------------- */

#[derive(Clone)]
enum Bind {
    Text(Option<String>),
    Int(i64),
    UInt(u64),
    Bytes(Vec<u8>),
}

/// A value's place in a statement: the placeholder, wrapped in a cast where the engine needs one to compare or assign exactly.
#[derive(Clone)]
struct Slot {
    pre: String,
    post: String,
    bind: Bind,
}

impl Slot {
    fn plain(bind: Bind) -> Self {
        Slot { pre: String::new(), post: String::new(), bind }
    }
    fn cast(ty: &str, bind: Bind) -> Self {
        Slot { pre: "CAST(".into(), post: format!(" AS {ty})"), bind }
    }
    fn sql(&self, pg: bool, n: usize) -> String {
        let placeholder = if pg { format!("${n}") } else { "?".to_string() };
        format!("{}{placeholder}{}", self.pre, self.post)
    }
}

#[derive(Clone)]
struct Key {
    col: String, // quoted
    slot: Slot,
    shown: Value, // as the caller sent it, for the parameter list
}

struct Plan {
    pg: bool,
    from: String,
    col: String, // the edited column, quoted
    set: Slot,
    proposed: Option<String>,
    keys: Vec<Key>,
    /// The edited column holds JSON: values are documents as text, compared by content with exact numbers.
    json: bool,
    /// The edited column is a PostgreSQL array, read back as the server's own text of it.
    array: bool,
    /// The key of the same row once the edit is done. It differs only when the edited column is part of the key.
    after: Vec<Key>,
}

/// The column's type without its length, precision or scale. Cast explicitly to `varchar(n)` or `numeric(p,s)`, a
/// value is cut or rounded without a word; assigned to the column it is range-checked, which is what an edit needs.
/// An array type keeps its brackets: `character varying(8)[]` is `character varying[]`.
fn pg_set_type(ty: &str) -> String {
    let base = ty.trim_end_matches("[]");
    let dims = &ty[base.len()..];
    let (mut out, mut quoted, mut depth) = (String::new(), false, 0);
    for c in base.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                out.push(c);
            }
            '(' if !quoted => depth += 1,
            ')' if !quoted && depth > 0 => depth -= 1,
            _ if depth > 0 => {}
            _ => out.push(c),
        }
    }
    // Without a length, `character` and `bit` mean one character and one bit.
    let out = match out.as_str() {
        "character" => "text".into(),
        "bit" => "bit varying".into(),
        _ => out,
    };
    out + dims
}

/// Whether the UI sent a one-dimensional PostgreSQL array as its elements: a JSON array of text and nulls.
/// Anything else (a `{...}` literal, a multidimensional array) is the server's own array syntax and goes in as text.
fn as_elements(proposed: &str) -> Res<bool> {
    if !proposed.trim_start().starts_with('[') {
        return Ok(false);
    }
    match serde_json::from_str::<Value>(proposed) {
        Ok(Value::Array(items)) if items.iter().all(|v| v.is_null() || v.is_string()) => Ok(true),
        Ok(Value::Array(_)) => Err(DbError::input("Each array element must be text or NULL.")),
        _ => Ok(false),
    }
}

fn bool01(s: &str) -> Res<String> {
    match s.trim().to_ascii_lowercase().as_str() {
        "true" | "t" | "1" => Ok("1".into()),
        "false" | "f" | "0" => Ok("0".into()),
        _ => Err(DbError::input("Enter true or false.")),
    }
}

fn unhex(s: &str) -> Res<Vec<u8>> {
    let bad = || DbError::input("A binary key value must be hex text starting with \\x.");
    let h = s.strip_prefix("\\x").ok_or_else(bad)?;
    (0..h.len()).step_by(2).map(|i| h.get(i..i + 2).and_then(|b| u8::from_str_radix(b, 16).ok())).collect::<Option<Vec<u8>>>().ok_or_else(bad)
}

/// An integer key as a real integer parameter. The server compares integers exactly, but it reads a string as a
/// double, and `CAST(? AS UNSIGNED)` on a parameter saturates at 2^63 - 1.
fn int_bind(s: &str) -> Res<Bind> {
    let n: i128 = s.trim().parse().map_err(|_| DbError::input(format!("{s} is not a whole number.")))?;
    i64::try_from(n).map(Bind::Int).or_else(|_| u64::try_from(n).map(Bind::UInt)).map_err(|_| DbError::input(format!("{s} is outside the range of a 64-bit integer.")))
}

/// A key value as the text the server parses back into the column's type.
fn key_text(v: &Value, category: &str) -> Res<String> {
    match v {
        Value::Null => Err(DbError::input("A key value is empty, so the row cannot be found.")),
        Value::String(s) if category != "json" => Ok(s.clone()),
        Value::Bool(b) => Ok(b.to_string()),
        other => Ok(other.to_string()),
    }
}

/// A key column in `WHERE`. PostgreSQL casts to the column's full type. MySQL compares a string with a number or a
/// decimal as doubles, so those are cast first; binary keys are bound as bytes.
fn key_slot(pg: bool, c: &ColumnMeta, text: Option<String>) -> Res<Slot> {
    if c.category == "array" {
        return Err(DbError::input(format!("The key column {} is an array, which cannot be matched exactly.", c.name)));
    }
    if pg {
        return Ok(Slot::cast(&c.ty, Bind::Text(text)));
    }
    let base = c.ty.split(|ch: char| ch == '(' || ch.is_whitespace()).next().unwrap_or("");
    let text = match (c.category, text) {
        ("bool", Some(t)) => Some(bool01(&t)?),
        (_, t) => t,
    };
    Ok(match (c.category, base) {
        ("binary", _) => Slot::plain(match text {
            Some(t) => Bind::Bytes(unhex(&t)?),
            None => Bind::Text(None),
        }),
        ("int" | "bool", _) => Slot::plain(match text {
            Some(t) => int_bind(&t)?,
            None => Bind::Text(None),
        }),
        ("num", "decimal") => Slot::cast(c.ty.split_whitespace().next().unwrap_or("decimal"), Bind::Text(text)),
        ("num", "float") => Slot::cast("FLOAT", Bind::Text(text)),
        ("num", _) => Slot::cast("DOUBLE", Bind::Text(text)),
        _ => Slot::plain(Bind::Text(text)),
    })
}

/// The new value in `SET`. A PostgreSQL array given as elements is built by the server from a bound JSON array, each
/// element cast to the element type in order: no array literal is ever assembled from the values.
fn set_slot(pg: bool, c: &ColumnMeta, proposed: Option<String>) -> Res<Slot> {
    Ok(if pg {
        let ty = pg_set_type(&c.ty);
        match proposed.as_deref().filter(|_| c.category == "array").map(as_elements).transpose()? {
            Some(true) => {
                let elem = ty.trim_end_matches("[]");
                Slot {
                    pre: format!("ARRAY(SELECT CAST(el.e AS {elem}) FROM jsonb_array_elements_text(CAST("),
                    post: " AS jsonb)) WITH ORDINALITY AS el(e, n) ORDER BY el.n)".into(),
                    bind: Bind::Text(proposed),
                }
            }
            _ => Slot::cast(&ty, Bind::Text(proposed)),
        }
    } else {
        match c.category {
            "json" => Slot::cast("JSON", Bind::Text(proposed)),
            "bool" => Slot::plain(Bind::Text(proposed.as_deref().map(bool01).transpose()?)),
            _ => Slot::plain(Bind::Text(proposed)),
        }
    })
}

impl Plan {
    async fn new(sess: &Session, e: &EditRequest) -> Res<Plan> {
        let cat = sess.catalog().await?;
        let engine = sess.engine();
        let pg = engine == "postgres";
        let name = format!("{}.{}", e.schema, e.table);
        let t = cat.table(&e.schema, &e.table).ok_or_else(|| DbError::input(format!("{name} is not in the catalog. Refresh the connection.")))?;
        if !matches!(t.kind, "table" | "partitioned table") {
            return Err(DbError::input(format!("{name} is a {}, and only tables can be edited.", t.kind)));
        }
        if t.primary_key.is_empty() {
            return Err(DbError::input(format!("{name} has no primary key, so a row cannot be picked out safely.")));
        }
        if e.key.len() != t.primary_key.len() {
            return Err(DbError::input(format!("The key must give exactly the primary key columns of {name}: {}.", t.primary_key.join(", "))));
        }
        let column = |n: &str| t.columns.iter().find(|c| c.name == n).ok_or_else(|| DbError::input(format!("{name} has no column {n}.")));
        let col = column(&e.column)?;
        if col.category == "binary" || (col.category == "array" && !pg) {
            return Err(DbError::input(format!("{} is a {} column. Editing supports text, numbers, dates, booleans, enums, arrays and JSON.", col.name, col.category)));
        }
        let mut keys = vec![];
        for k in &t.primary_key {
            let part = e.key.iter().find(|p| &p.column == k).ok_or_else(|| DbError::input(format!("The key is missing the value of {k}.")))?;
            let kc = column(k)?;
            keys.push(Key { col: ident(engine, k), slot: key_slot(pg, kc, Some(key_text(&part.value, kc.category)?))?, shown: part.value.clone() });
        }
        let mut after = keys.clone();
        if let Some(i) = t.primary_key.iter().position(|k| *k == col.name) {
            after[i].slot = key_slot(pg, col, e.proposed.clone())?;
        }
        Ok(Plan { pg, from: format!("{}.{}", ident(engine, &t.schema), ident(engine, &t.name)), col: ident(engine, &col.name), set: set_slot(pg, col, e.proposed.clone())?, proposed: e.proposed.clone(), keys, json: col.category == "json", array: col.category == "array", after })
    }

    fn where_sql(&self, keys: &[Key], first: usize) -> String {
        keys.iter().enumerate().map(|(i, k)| format!("{} = {}", k.col, k.slot.sql(self.pg, first + i))).collect::<Vec<_>>().join(" AND ")
    }

    /// The UPDATE that runs, with placeholders: the new value first, then the key.
    fn update_sql(&self) -> String {
        format!("UPDATE {} SET {} = {} WHERE {}", self.from, self.col, self.set.sql(self.pg, 1), self.where_sql(&self.keys, 2))
    }

    fn update_binds(&self) -> Vec<&Bind> {
        std::iter::once(&self.set.bind).chain(self.keys.iter().map(|k| &k.slot.bind)).collect()
    }

    fn params(&self) -> Vec<Value> {
        std::iter::once(self.proposed.clone().map_or(Value::Null, Value::String)).chain(self.keys.iter().map(|k| k.shown.clone())).collect()
    }

    /// The edited column of the row the key picks (at most two rows are read, to tell one from many).
    /// PostgreSQL returns the value's own text: `array_to_string` uses the type's output function, exactly what a
    /// page read shows (`CAST(x AS text)` differs for boolean, char(n) and inet). MySQL's CAST AS CHAR matches it.
    fn select_sql(&self, keys: &[Key], lock: bool) -> String {
        let (c, w, lock) = (&self.col, self.where_sql(keys, 1), if lock { " FOR UPDATE" } else { "" });
        if self.pg {
            // `ARRAY[c]` of an array is two-dimensional, and array_to_string would run its elements together.
            let text = if self.array { format!("{c}::text") } else { format!("array_to_string(ARRAY[{c}], '')") };
            format!("SELECT {c} IS NULL, {text}, pg_typeof({c})::oid::int8 FROM {} WHERE {w} LIMIT 2{lock}", self.from)
        } else {
            format!("SELECT CAST({c} AS CHAR) FROM {} WHERE {w} LIMIT 2{lock}", self.from)
        }
    }

    /// MySQL: prepared only, to learn how the server types the column, which tells my_value how to read the text.
    fn type_sql(&self) -> String {
        format!("SELECT {} FROM {}", self.col, self.from)
    }
}

fn binds(keys: &[Key]) -> Vec<&Bind> {
    keys.iter().map(|k| &k.slot.bind).collect()
}

fn pg_q<'q>(sql: &'q str, binds: &[&Bind]) -> Query<'q, Postgres, PgArguments> {
    binds.iter().fold(sqlx::query(sql), |q, b| {
        q.bind(match b {
            Bind::Text(t) => t.clone(),
            Bind::Int(i) => Some(i.to_string()),
            Bind::UInt(u) => Some(u.to_string()),
            Bind::Bytes(v) => Some(db::hex(v)),
        })
    })
}

fn my_q<'q>(sql: &'q str, binds: &[&Bind]) -> Query<'q, MySql, MySqlArguments> {
    binds.iter().fold(sqlx::query(sql), |q, b| match b {
        Bind::Text(t) => q.bind(t.clone()),
        Bind::Int(i) => q.bind(*i),
        Bind::UInt(u) => q.bind(*u),
        Bind::Bytes(v) => q.bind(v.clone()),
    })
}

/* Outcomes --------------------------------------------------------------------------------- */

/// Values as the UI holds them: numbers compare as the doubles a browser makes of them, so a cell loaded in the
/// UI equals the same cell in the database. JSON documents are text on both sides (the UI never holds them as
/// doubles) and compare by content, every number by its digits.
fn same(json: bool, a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::String(x), Value::String(y)) if json => jsontext::same(x, y),
        // The UI shows a JSON null document and SQL NULL alike, so it cannot have meant one rather than the other.
        (Value::String(x), Value::Null) | (Value::Null, Value::String(x)) if json => x.trim() == "null",
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same(json, p, q)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, p)| y.get(k).is_some_and(|q| same(json, p, q))),
        _ => a == b,
    }
}

/// `detail` carries the value now in the database as JSON text (a JSON document exactly as the server has it);
/// a vanished row has none.
fn conflict(json: bool, now: Option<&Value>) -> DbError {
    let message = if now.is_some() { "This value has changed since you loaded it." } else { "This row no longer exists." };
    let detail = now.map(|v| match v {
        Value::String(doc) if json => doc.clone(),
        v => v.to_string(),
    });
    DbError { detail, ..DbError::new("conflict", message) }
}

fn check(json: bool, matches: u32, current: &Value, original: &Value) -> Res<()> {
    match matches {
        0 => Err(conflict(json, None)),
        1 if same(json, current, original) => Ok(()),
        1 => Err(conflict(json, Some(current))),
        _ => Err(DbError::new("db", "The key matches more than one row, so nothing was changed.")),
    }
}

/// Loupe stops a statement by asking the server; between two statements there is nothing to stop, so the flag is read.
fn stopped(reason: &Mutex<Option<&'static str>>) -> Res<()> {
    match *reason.lock().unwrap() {
        Some(_) => Err(DbError::new("cancelled", "")),
        None => Ok(()),
    }
}

/// What a run found. `after` and `affected` are set when it wrote.
struct Run {
    matches: u32,
    current: Value,
    after: Value,
    affected: u64,
}

/* PostgreSQL ------------------------------------------------------------------------------- */

async fn pg_read(sess: &Session, conn: &mut sqlx::PgConnection, sql: &str, binds: &[&Bind]) -> Res<(u32, Value)> {
    let rows = pg_q(sql, binds).fetch_all(&mut *conn).await?;
    let Some(r) = rows.first() else { return Ok((0, Value::Null)) };
    let value = if r.try_get::<bool, _>(0)? {
        Value::Null
    } else {
        let oid = r.try_get::<i64, _>(2)? as u32;
        let types = db::pg_types(sess, conn, vec![oid]).await?;
        db::pg_value(&r.try_get::<String, _>(1)?, types.get(&oid), &types)
    };
    Ok((rows.len() as u32, value))
}

/// A preview reads on a shared connection of the pool; a write gets a connection opened for it alone and closed after,
/// as every write of Loupe's does: shared connections only ever run reads, so nothing a read left on one (a stored
/// function's user variable, which no probe can see) can reach a write or the triggers it fires.
enum Held<DB: sqlx::Database> {
    Shared(sqlx::pool::PoolConnection<DB>),
    Own(DB::Connection),
}
impl<DB: sqlx::Database> std::ops::Deref for Held<DB> {
    type Target = DB::Connection;
    fn deref(&self) -> &DB::Connection {
        match self {
            Held::Shared(c) => c,
            Held::Own(c) => c,
        }
    }
}
impl<DB: sqlx::Database> std::ops::DerefMut for Held<DB> {
    fn deref_mut(&mut self) -> &mut DB::Connection {
        match self {
            Held::Shared(c) => c,
            Held::Own(c) => c,
        }
    }
}

/// A write's own connection, signed in as the pool's are.
async fn own<DB: sqlx::Database>(pool: &sqlx::Pool<DB>) -> Res<DB::Connection> {
    match tokio::time::timeout(Duration::from_secs(60), <DB::Connection as sqlx::Connection>::connect_with(&pool.connect_options())).await {
        Ok(c) => Ok(c?),
        Err(_) => Err(DbError::new("timeout", "A connection for the change did not finish signing in within 60 s. Nothing was sent.")),
    }
}

/// Closes a write's own connection (which rolls back whatever it did not commit), never waiting on a silent link.
async fn close<C: sqlx::Connection>(c: C) {
    let _ = tokio::time::timeout(Duration::from_secs(5), c.close()).await;
}

/// Preview (`original` None): read-only, no lock. Write: read-write transaction, the row locked and compared with
/// `original`, the UPDATE, the new value read back, COMMIT.
async fn pg_run(sess: &Session, pool: &PgPool, reg: &Registry, rid: &str, p: &Plan, original: Option<&Value>) -> Res<Run> {
    let started = Instant::now();
    let write = original.is_some();
    let (mut conn, pid) = if write {
        let mut c = own(pool).await?;
        let pid = sqlx::query_scalar::<_, i32>("select pg_backend_pid()").fetch_one(&mut c).await?;
        (Held::<Postgres>::Own(c), pid)
    } else {
        let (c, pid) = crate::db::first_trip!(pool, c => sqlx::query_scalar::<_, i32>("select pg_backend_pid()").fetch_one(&mut *c))?;
        (Held::Shared(c), pid)
    };
    let reason = reg.add(rid, sess.control.clone(), pid as i64, LIMIT_MS + 250);
    let work = async {
        (&mut *conn).execute(if write { "BEGIN READ WRITE" } else { "BEGIN READ ONLY" }).await?;
        (&mut *conn).execute(format!("SET LOCAL statement_timeout = {LIMIT_MS}").as_str()).await?;
        let (matches, current) = pg_read(sess, &mut conn, &p.select_sql(&p.keys, write), &binds(&p.keys)).await?;
        let Some(original) = original else { return Ok(Run { matches, current, after: Value::Null, affected: 0 }) };
        check(p.json, matches, &current, original)?;
        stopped(&reason)?;
        let affected = pg_q(&p.update_sql(), &p.update_binds()).execute(&mut *conn).await?.rows_affected();
        if affected != 1 {
            return Err(DbError::new("db", format!("The update changed {affected} rows instead of one, so it was undone. A trigger may have canceled it.")));
        }
        let (_, after) = pg_read(sess, &mut conn, &p.select_sql(&p.after, false), &binds(&p.after)).await?;
        stopped(&reason)?;
        Ok::<_, DbError>(Run { matches, current, after, affected })
    };
    let out = tokio::time::timeout(Duration::from_millis(LIMIT_MS + 10_000), work).await;
    reg.remove(rid).await;
    let why = *reason.lock().unwrap();
    let out = match out {
        // A write commits on its own (db::commit: an answer that never comes is said as such); a preview rolls back.
        Ok(Ok(run)) if write => db::commit((&mut *conn).execute("COMMIT")).await.into_res().map(|_| run),
        Ok(Ok(run)) => Ok(run),
        Ok(Err(e)) => Err(classify(e, why, LIMIT_MS, started)),
        Err(_) => {
            match conn {
                Held::Shared(c) => db::stop(&sess.control, pid as i64, c.detach()),
                Held::Own(c) => db::stop(&sess.control, pid as i64, c),
            }
            return Err(classify(DbError::new("timeout", ""), Some(why.unwrap_or("timeout")), LIMIT_MS, started));
        }
    };
    match conn {
        Held::Shared(c) => db::finish_pg(c).await,
        // Committed, rolled back by the server, or unknown: closed either way (an unknown COMMIT's connection is
        // dropped by the close's own time limit if the link is silent).
        Held::Own(c) => close(c).await,
    }
    out
}

/* MySQL ------------------------------------------------------------------------------------ */

async fn my_read(conn: &mut sqlx::MySqlConnection, ty: &str, sql: &str, binds: &[&Bind]) -> Res<(u32, Value)> {
    let rows = my_q(sql, binds).fetch_all(&mut *conn).await?;
    let Some(r) = rows.first() else { return Ok((0, Value::Null)) };
    let raw = r.try_get_raw(0)?;
    let value = if raw.is_null() { Value::Null } else { db::my_value(<&[u8] as Decode<MySql>>::decode(raw).map_err(|e| DbError::new("db", e.to_string()))?, ty) };
    Ok((rows.len() as u32, value))
}

/// Back to the pool read-only. MySQL's session settings are not transactional, so the default is asserted again.
async fn my_done(mut conn: sqlx::pool::PoolConnection<MySql>, rollback: bool) {
    let ok = (!rollback || (&mut *conn).execute("ROLLBACK").await.is_ok()) && (&mut *conn).execute("SET SESSION TRANSACTION READ ONLY").await.is_ok();
    if !ok {
        drop(conn.detach());
    }
}

/// Same steps as pg_run.
async fn my_run(sess: &Session, pool: &MySqlPool, reg: &Registry, rid: &str, p: &Plan, original: Option<&Value>) -> Res<Run> {
    let started = Instant::now();
    let write = original.is_some();
    let (mut conn, pid) = if write {
        let mut c = own(pool).await?;
        let pid = sqlx::query_scalar::<_, u64>("select connection_id()").fetch_one(&mut c).await?;
        (Held::<MySql>::Own(c), pid)
    } else {
        let (c, pid) = crate::db::first_trip!(pool, c => sqlx::query_scalar::<_, u64>("select connection_id()").fetch_one(&mut *c))?;
        (Held::Shared(c), pid)
    };
    let reason = reg.add(rid, sess.control.clone(), pid as i64, LIMIT_MS);
    let work = async {
        (&mut *conn).execute(if write { "START TRANSACTION READ WRITE" } else { "START TRANSACTION READ ONLY" }).await?;
        let type_sql = p.type_sql();
        let stmt = (&mut *conn).prepare(type_sql.as_str()).await?;
        let ty = stmt.columns().first().map(|c| c.type_info().name().to_string()).unwrap_or_default();
        drop(stmt);
        let (matches, current) = my_read(&mut conn, &ty, &p.select_sql(&p.keys, write), &binds(&p.keys)).await?;
        let Some(original) = original else { return Ok(Run { matches, current, after: Value::Null, affected: 0 }) };
        check(p.json, matches, &current, original)?;
        stopped(&reason)?;
        let affected = my_q(&p.update_sql(), &p.update_binds()).execute(&mut *conn).await?.rows_affected();
        if affected != 1 {
            return Err(DbError::new("db", format!("The update changed {affected} rows instead of one, so it was undone.")));
        }
        let (_, after) = my_read(&mut conn, &ty, &p.select_sql(&p.after, false), &binds(&p.after)).await?;
        stopped(&reason)?;
        Ok::<_, DbError>(Run { matches, current, after, affected })
    };
    let out = tokio::time::timeout(Duration::from_millis(LIMIT_MS + 10_000), work).await;
    reg.remove(rid).await;
    let why = *reason.lock().unwrap();
    let out = match out {
        Ok(Ok(run)) if write => db::commit((&mut *conn).execute("COMMIT")).await.into_res().map(|_| run),
        Ok(Ok(run)) => Ok(run),
        Ok(Err(e)) => Err(classify(e, why, LIMIT_MS, started)),
        Err(_) => {
            match conn {
                Held::Shared(c) => db::stop(&sess.control, pid as i64, c.detach()),
                Held::Own(c) => db::stop(&sess.control, pid as i64, c),
            }
            return Err(classify(DbError::new("timeout", ""), Some(why.unwrap_or("timeout")), LIMIT_MS, started));
        }
    };
    match conn {
        Held::Shared(c) => my_done(c, true).await,
        Held::Own(c) => close(c).await,
    }
    out
}

/* Commands --------------------------------------------------------------------------------- */

async fn run(sess: &Session, reg: &Registry, rid: &str, p: &Plan, original: Option<&Value>) -> Res<Run> {
    match &sess.pool {
        Pool::Pg(pool) => pg_run(sess, pool, reg, rid, p, original).await,
        Pool::My(pool) => my_run(sess, pool, reg, rid, p, original).await,
    }
}

/// What the key selects now and the UPDATE that would run. Read-only: nothing is written or locked. The read
/// is logged as one of Loupe's own (`record`); only the write is logged as an `edit`.
pub async fn preview(sess: &Session, reg: &Registry, e: &EditRequest) -> Res<EditPreview> {
    let p = Plan::new(sess, e).await?;
    let rid = format!("edit-preview-{}", uuid::Uuid::new_v4());
    let (at, t) = (history::now_ms(), Instant::now());
    let out = run(sess, reg, &rid, &p, None).await;
    let keys = p.keys.iter().map(|k| k.shown.clone()).collect();
    history::log(sess, "record", &p.select_sql(&p.keys, false), Some(keys), at, t.elapsed().as_millis() as u64, out.as_ref().map(|r| (Some(r.matches as u64), None)));
    let r = out?;
    Ok(EditPreview { sql: p.update_sql(), params: p.params(), matches: r.matches, conflict: r.matches != 1 || !same(p.json, &r.current, &e.original), current: r.current })
}

/// Change the cell if it is still what the user loaded. A changed or vanished row is a `conflict` error and nothing
/// is written. Logged to the history as an `edit`, with the placeholders and their values.
pub async fn apply(sess: &Session, reg: &Registry, e: &EditRequest, rid: &str) -> Res<EditResult> {
    let p = Plan::new(sess, e).await?;
    let (at, t) = (history::now_ms(), Instant::now());
    let out = run(sess, reg, rid, &p, Some(&e.original)).await;
    let ms = t.elapsed().as_millis() as u64;
    history::log(sess, "edit", &p.update_sql(), Some(p.params()), at, ms, out.as_ref().map(|r| (None, Some(r.affected))));
    let r = out?;
    Ok(EditResult { affected: r.affected, value: r.after, ms })
}

/// Checks against the dev databases (`docker compose -f dev/docker-compose.yml up -d`), on the fixtures in
/// `playground` (PostgreSQL) and `storefront` (MySQL). Each test inserts its own rows (id 9001, tenant zz-test),
/// edits those, proves every other row is untouched, and deletes them. Run with `cargo test edit:: -- --ignored`.
#[cfg(test)]
mod live {
    use super::*;
    use crate::settings::ConnConfig;
    use serde_json::json;
    use sqlx::mysql::MySqlPoolOptions;
    use sqlx::postgres::PgPoolOptions;
    use std::sync::Arc;

    async fn open(id: &str, engine: &str, user: &str, pw: &str) -> Arc<Session> {
        let (port, db) = if engine == "postgres" { (55442, "assessments") } else { (53316, "storefront") };
        let cfg = ConnConfig { id: id.into(), name: id.into(), engine: engine.into(), host: "127.0.0.1".into(), port, database: db.into(), user: user.into(), ssl: "require".into(), ..Default::default() };
        Arc::new(db::open(&cfg, db, pw, 4).await.unwrap())
    }

    /// An administrator's connections, for the things only an administrator may do: set up, change a row behind the
    /// edit's back, hold a lock, and look at the table without the session's filters.
    enum Admin {
        Pg(PgPool),
        My(MySqlPool),
    }

    impl Admin {
        async fn pg() -> Admin {
            Admin::Pg(PgPoolOptions::new().max_connections(3).connect("postgres://postgres:postgres-dev@127.0.0.1:55442/assessments?sslmode=require").await.unwrap())
        }
        async fn my() -> Admin {
            Admin::My(MySqlPoolOptions::new().max_connections(3).connect("mysql://root:root-dev@127.0.0.1:53316/storefront").await.unwrap())
        }
        async fn run(&self, sql: &str) {
            match self {
                Admin::Pg(p) => drop(p.execute(sql).await.unwrap()),
                Admin::My(p) => drop(p.execute(sql).await.unwrap()),
            }
        }
        async fn text(&self, sql: &str) -> String {
            match self {
                Admin::Pg(p) => sqlx::query_scalar::<_, String>(sql).fetch_one(p).await.unwrap(),
                Admin::My(p) => sqlx::query_scalar::<_, String>(sql).fetch_one(p).await.unwrap(),
            }
        }
    }

    /// The test row, read and edited the way the UI does it: load the cell, then confirm a change to it.
    struct Lab<'a> {
        s: &'a Session,
        reg: Registry,
        schema: &'a str,
        table: &'a str,
        key: Value,
        pred: &'a str,
    }

    impl Lab<'_> {
        async fn cell(&self, col: &str) -> Value {
            let sql = format!("select {} from {}.{} where {}", ident(self.s.engine(), col), ident(self.s.engine(), self.schema), ident(self.s.engine(), self.table), self.pred);
            db::execute(self.s, &self.reg, &sql, "t", 10_000, 10, "query").await.unwrap().rows[0][0].clone()
        }
        fn req(&self, col: &str, original: Value, proposed: Option<&str>) -> EditRequest {
            serde_json::from_value(json!({"schema": self.schema, "table": self.table, "key": self.key, "column": col, "original": original, "proposed": proposed})).unwrap()
        }
        async fn change(&self, col: &str, proposed: Option<&str>) -> Res<EditResult> {
            let original = self.cell(col).await;
            apply(self.s, &self.reg, &self.req(col, original, proposed), "t").await
        }
        /// A change that must land exactly once, and whose read-back is what a fresh read shows.
        async fn lands(&self, col: &str, proposed: Option<&str>) -> Value {
            let r = self.change(col, proposed).await.unwrap_or_else(|e| panic!("{col}: {e:?}"));
            assert_eq!(r.affected, 1, "{col}");
            assert_eq!(r.value, self.cell(col).await, "{col}: read-back differs from a fresh read");
            r.value
        }
        /// A change the server must refuse, leaving the cell as it was.
        async fn refused(&self, col: &str, proposed: Option<&str>) -> DbError {
            let before = self.cell(col).await;
            let e = self.change(col, proposed).await.unwrap_err();
            assert_eq!(self.cell(col).await, before, "{col}: refused, yet changed");
            e
        }
    }

    /// A statement through the session itself: it must stay read-only whatever edits ran before.
    async fn session_write(s: &Session, sql: &str) -> String {
        db::execute(s, &Registry::default(), sql, "t", 10_000, 10, "query").await.err().and_then(|e| e.code).unwrap_or_default()
    }

    /// After edits, committed, refused or stopped, every connection the session can hand out is read-only by default.
    async fn pool_read_only(s: &Session) {
        match &s.pool {
            Pool::Pg(p) => {
                let mut held = vec![];
                for _ in 0..4 {
                    held.push(p.acquire().await.unwrap());
                }
                for c in held.iter_mut() {
                    assert_eq!(sqlx::query_scalar::<_, String>("show default_transaction_read_only").fetch_one(&mut **c).await.unwrap(), "on");
                }
            }
            Pool::My(p) => {
                let mut held = vec![];
                for _ in 0..4 {
                    held.push(p.acquire().await.unwrap());
                }
                for c in held.iter_mut() {
                    assert_eq!(sqlx::query_scalar::<_, String>("select cast(@@session.transaction_read_only as char)").fetch_one(&mut **c).await.unwrap(), "1");
                }
            }
        }
    }

    /// The key of a row as the UI sends it: every key column's value exactly as a read returns it.
    async fn key_of(s: &Session, table: &str, cols: &[&str], pred: &str) -> Value {
        let sql = format!("select {} from {table} where {pred}", cols.join(", "));
        let row = db::execute(s, &Registry::default(), &sql, "t", 10_000, 10, "query").await.unwrap().rows.remove(0);
        Value::Array(cols.iter().zip(row).map(|(c, v)| json!({"column": c, "value": v})).collect())
    }

    /// Whether a column of the test row (id 9001) is SQL NULL, asked as an administrator.
    async fn is_null(admin: &Admin, table: &str, col: &str) -> bool {
        let sql = match admin {
            Admin::Pg(_) => format!("select ({col} is null)::text from playground.{table} where id = 9001"),
            Admin::My(_) => format!("select if({col} is null, 'true', 'false') from {table} where id = 9001"),
        };
        admin.text(&sql).await == "true"
    }

    /// A column of the test row as the server itself writes it (`col::text`, `CAST(col AS CHAR)`), which is what an
    /// edit must read back, byte for byte. Not for NULL.
    async fn server_text(admin: &Admin, table: &str, col: &str) -> String {
        let sql = match admin {
            Admin::Pg(_) => format!("select {col}::text from playground.{table} where id = 9001"),
            Admin::My(_) => format!("select cast({col} as char) from {table} where id = 9001"),
        };
        admin.text(&sql).await
    }

    /// A value as the text it shows: a string as it is, a MySQL year as its digits.
    fn flat(v: &Value) -> String {
        v.as_str().map_or_else(|| v.to_string(), str::to_string)
    }

    /// The date and time fixtures (dev/seed/temporal.*.sql), made here when a fresh database does not have them yet.
    async fn ensure_temporal(admin: &Admin, s: &Session) {
        let (missing, file) = match admin {
            Admin::Pg(_) => (admin.text("select (to_regclass('playground.temporal_lab') is null)::text").await == "true", include_str!("../../dev/seed/temporal.pg.sql")),
            Admin::My(_) => (admin.text("select if(count(*) = 0, 'true', 'false') from information_schema.tables where table_schema = 'storefront' and table_name = 'temporal_lab'").await == "true", include_str!("../../dev/seed/temporal.my.sql")),
        };
        if missing {
            admin.run(file).await;
        }
        s.introspect().await.unwrap();
    }

    /// (column, typed text, the text the server then holds). Rounding to the column's precision, offsets moved to the
    /// session's zone (sqlx opens every PostgreSQL session in UTC, so +00), and the server's own spelling are the point.
    const PG_DATES: &[(&str, &str, &str)] = &[
        ("d", "2026-10-28", "2026-10-28"),
        ("d", "infinity", "infinity"),
        ("d", "-infinity", "-infinity"),
        ("d", "0044-03-15 BC", "0044-03-15 BC"),
        ("d", "5874897-12-31", "5874897-12-31"),
        ("d_req", "0001-01-01", "0001-01-01"),
        ("t", "12:34:56.123456", "12:34:56.123456"),
        ("t", "24:00:00", "24:00:00"),
        ("t", "23:59:59.999999", "23:59:59.999999"),
        ("t3", "12:34:56.123456", "12:34:56.123"),
        ("t_req", "00:00:00", "00:00:00"),
        ("ttz", "12:34:56.123456+03", "12:34:56.123456+03"),
        ("ttz", "12:34:56.789012-08:30", "12:34:56.789012-08:30"),
        ("ttz", "24:00:00+14", "24:00:00+14"),
        ("ttz", "12:34:56+05:53:28", "12:34:56+05:53:28"),
        ("ttz_req", "00:00:00Z", "00:00:00+00"),
        ("ts", "2026-10-28 14:42:03.482117", "2026-10-28 14:42:03.482117"),
        ("ts", "2026-10-28T14:42:03", "2026-10-28 14:42:03"),
        ("ts", "infinity", "infinity"),
        ("ts", "0044-03-15 12:00:00 BC", "0044-03-15 12:00:00 BC"),
        ("ts", "294276-12-31 23:59:59.999999", "294276-12-31 23:59:59.999999"),
        ("ts3", "2026-10-28 14:42:03.482117", "2026-10-28 14:42:03.482"),
        ("ts_req", "-infinity", "-infinity"),
        ("tstz", "2026-10-28 14:42:03.482117+03", "2026-10-28 11:42:03.482117+00"),
        ("tstz", "2026-10-28 14:42:03.482117+05:30", "2026-10-28 09:12:03.482117+00"),
        ("tstz", "0044-03-15 12:00:00+00 BC", "0044-03-15 12:00:00+00 BC"),
        ("tstz", "infinity", "infinity"),
        ("tstz3", "2026-10-28 14:42:03.482117+03", "2026-10-28 11:42:03.482+00"),
        ("tstz_req", "2026-10-28 14:42:03Z", "2026-10-28 14:42:03+00"),
        ("iv", "1 year 2 mons 3 days 04:05:06.789", "1 year 2 mons 3 days 04:05:06.789"),
        ("iv", "P1Y2M3DT4H5M6.789S", "1 year 2 mons 3 days 04:05:06.789"),
        ("iv", "-1 days +02:00:00", "-1 days +02:00:00"),
        ("iv", "-178000000 years", "-178000000 years"),
        ("iv_req", "00:00:00", "00:00:00"),
    ];

    const MY_DATES: &[(&str, &str, &str)] = &[
        ("d", "2026-10-28", "2026-10-28"),
        ("d", "0001-01-01", "0001-01-01"),
        ("d_req", "9999-12-31", "9999-12-31"),
        ("t", "12:34:56.123456", "12:34:56.123456"),
        ("t", "838:59:59", "838:59:59.000000"),
        ("t", "-838:59:59", "-838:59:59.000000"),
        ("t", "-00:00:01.5", "-00:00:01.500000"),
        ("t3", "12:34:56.123456", "12:34:56.123"),
        ("t_req", "12:34:56.6", "12:34:57"),
        ("dt", "2026-10-28 14:42:03.482117", "2026-10-28 14:42:03.482117"),
        ("dt", "2026-10-28T14:42:03", "2026-10-28 14:42:03.000000"),
        ("dt", "9999-12-31 23:59:59.999999", "9999-12-31 23:59:59.999999"),
        ("dt", "0001-01-01 00:00:00", "0001-01-01 00:00:00.000000"),
        ("dt3", "2026-10-28 14:42:03.482117", "2026-10-28 14:42:03.482"),
        ("dt0", "2026-10-28 14:42:03.5", "2026-10-28 14:42:04"),
        ("dt_req", "1000-01-01", "1000-01-01 00:00:00.000000"),
        ("ts", "2026-10-28 14:42:03.482117", "2026-10-28 14:42:03.482117"),
        ("ts", "1970-01-01 00:00:01", "1970-01-01 00:00:01.000000"),
        ("ts", "2038-01-19 03:14:07.999999", "2038-01-19 03:14:07.999999"),
        ("ts3", "2026-10-28 14:42:03.482117", "2026-10-28 14:42:03.482"),
        ("ts_req", "2026-10-28 14:42:03", "2026-10-28 14:42:03"),
        ("y", "2026", "2026"),
        ("y", "1901", "1901"),
        ("y", "2155", "2155"),
        ("y", "0000", "0000"),
        ("y_req", "2000", "2000"),
    ];

    fn history_on() {
        history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
    }

    async fn logged(id: &str, origin: &str) -> Vec<history::HistoryEntry> {
        history::list(history::HistoryQuery { conn_id: Some(id.into()), origins: Some(vec![origin.into()]), include_internal: true, limit: Some(1000), ..Default::default() }).await.unwrap()
    }

    /// The history keeps an edit as one `edit` entry (the UPDATE with its placeholders and values, and the outcome) and
    /// a preview's read as an internal `record` entry.
    async fn history_holds(id: &str, update: &str) {
        let edits = logged(id, "edit").await;
        let done = edits.iter().find(|e| e.params == Some(json!([history::NOT_KEPT, 9001]))).expect("the applied edit is logged, its value not kept");
        assert_eq!((done.sql.as_str(), done.ok, done.affected, done.internal), (update, true, Some(1), false), "{done:?}");
        assert!(edits.iter().any(|e| !e.ok && e.error.as_deref() == Some("This value has changed since you loaded it.")), "a conflict is logged");
        assert!(edits.iter().any(|e| !e.ok && e.error_code.is_some()), "a refusal is logged with the server's code");
        assert!(edits.iter().all(|e| e.sql.starts_with("UPDATE ")), "only writes are logged as edits");
        let reads = logged(id, "record").await;
        assert!(reads.iter().any(|e| e.internal && e.ok && e.rows == Some(1) && e.params == Some(json!([9001]))), "a preview's read is logged as internal");
    }

    const LONG: &str = "0123456789012345678901234567890123456789X"; // 41 characters for a varchar(40)

    /// The one dataset both engines run through: (column, new text, expected value after).
    fn steps() -> Vec<(&'static str, Option<&'static str>, Value)> {
        vec![
            ("title", Some("Zażółć gęślą jaźń 日本語 \"q\" 'x' \\ tab\t end"), json!("Zażółć gęślą jaźń 日本語 \"q\" 'x' \\ tab\t end")),
            ("code", Some("  EDIT 9001  "), json!("  EDIT 9001  ")),
            ("qty", Some("-2147483648"), json!(-2147483648)),
            ("price", Some("12345678901234.123456"), json!("12345678901234.123456")),
            ("active", Some("false"), json!(false)),
            ("active", Some("true"), json!(true)),
            ("due_date", Some("2026-12-31"), json!("2026-12-31")),
            ("state", Some("paused"), json!("paused")),
            // A document comes back as the server's text (its key order and spacing); content and every digit must match.
            ("profile", Some(r#"{"z": 1, "a": [1, 2.5, {"k": null}], "s": "é", "big": 9007199254740993, "dec": 12345678901234567890.123456789, "small": 0.000000000000000000001, "n": [-0, 1.50, 1e2]}"#), json!(r#"{"z": 1, "a": [1, 2.5, {"k": null}], "s": "é", "big": 9007199254740993, "dec": 12345678901234567890.123456789, "small": 0.000000000000000000001, "n": [-0, 1.50, 1e2]}"#)),
            ("ref", Some("11111111-2222-3333-4444-555555555555"), json!("11111111-2222-3333-4444-555555555555")),
            ("note", None, Value::Null),
            ("note", Some("back from null"), json!("back from null")),
            ("note", Some(""), json!("")),
        ]
    }

    #[tokio::test]
    #[ignore]
    async fn postgres() {
        history_on();
        let s = open("t-edit-pg", "postgres", "loupe", "loupe-dev").await;
        let admin = Admin::pg().await;
        let reg = Registry::default();
        let reset = || async {
            admin.run("delete from playground.edit_lab where id = 9001; delete from playground.edit_composite where tenant = 'zz-test'").await;
            admin.run("insert into playground.edit_lab (id, title, code, qty, views, price, active, due_date, scheduled_at, local_at, state, profile, legacy, ref, note) values (9001, 'edit test', 'EDIT-9001', 1, 9007199254740993, 1.5, true, '2026-10-01', '2026-10-28 09:30:00.123456+03', '2026-10-28 09:30:00.5', 'draft', '{\"a\": 1}', '{\"b\" : 2}', '00000000-0000-0000-0000-000000009001', 'orig'); insert into playground.edit_composite values ('zz-test', 1, 'zz label', 2.5, '{\"k\": 1}')").await;
        };
        let checksum = || admin.text("select md5((select coalesce(string_agg(t::text, '|' order by id), '') from playground.edit_lab t where id <> 9001) || (select coalesce(string_agg(t::text, '|' order by tenant, seq), '') from playground.edit_composite t where tenant <> 'zz-test'))");
        reset().await;
        let others = checksum().await;
        let lab = Lab { s: &s, reg: reg.clone(), schema: "playground", table: "edit_lab", key: json!([{"column": "id", "value": 9001}]), pred: "id = 9001" };

        // Preview: one match, the value now, the UPDATE that would run, a stale original shows as a conflict.
        let p = preview(&s, &reg, &lab.req("qty", json!(1), Some("42"))).await.unwrap();
        assert_eq!((p.matches, p.conflict, &p.current), (1, false, &json!(1)));
        assert_eq!(p.sql, r#"UPDATE "playground"."edit_lab" SET "qty" = CAST($1 AS integer) WHERE "id" = CAST($2 AS integer)"#);
        assert_eq!(p.params, vec![json!("42"), json!(9001)]);
        assert!(preview(&s, &reg, &lab.req("qty", json!(2), Some("42"))).await.unwrap().conflict);
        assert_eq!(lab.cell("qty").await, json!(1), "a preview writes nothing");

        // Apply changes that row and nothing else.
        assert_eq!(lab.lands("qty", Some("42")).await, json!(42));
        assert_eq!(lab.lands("qty", Some("42")).await, json!(42), "setting the value it already has still counts as one row");
        assert_eq!(checksum().await, others);

        // Exact round trips, both directions through NULL.
        for (col, text, want) in steps() {
            let got = lab.lands(col, text).await;
            if col == "profile" {
                // What Loupe holds is exactly the server's own text of the document: not a digit lost on the way.
                assert_eq!(got, json!(admin.text("select profile::text from playground.edit_lab where id = 9001").await));
                assert!(got.as_str().unwrap().contains("9007199254740993") && got.as_str().unwrap().contains("12345678901234567890.123456789"), "{got}");
            } else {
                assert_eq!(got, want, "{col}");
            }
        }
        // Changing one property leaves every other number with its digits.
        let doc = lab.cell("profile").await;
        let edited = doc.as_str().unwrap().replace(r#""s": "é""#, r#""s": "edited""#);
        assert_ne!(edited, doc.as_str().unwrap());
        let back = lab.lands("profile", Some(&edited)).await;
        assert_eq!(back.as_str(), Some(edited.as_str()), "only the edited property changed");
        assert!(admin.text("select profile::text from playground.edit_lab where id = 9001").await.contains("12345678901234567890.123456789"));
        let v = lab.lands("views", Some("9007199254740993")).await;
        assert_eq!(v, json!("9007199254740993"));
        assert_eq!(lab.lands("views", None).await, Value::Null);
        assert_eq!(lab.lands("views", Some("-9007199254740993")).await, json!("-9007199254740993"));
        let at = lab.lands("scheduled_at", Some("2026-10-28 14:30:00.123456+03")).await;
        assert!(at.as_str().unwrap().contains(".123456"), "{at}");
        assert_eq!(lab.lands("local_at", Some("2026-10-28 14:30:00.5")).await, json!("2026-10-28 14:30:00.5"));
        assert_eq!(lab.lands("legacy", Some(r#"{ "a" :  1 }"#)).await, json!(r#"{ "a" :  1 }"#));
        assert_eq!(admin.text("select legacy::text from playground.edit_lab where id = 9001").await, r#"{ "a" :  1 }"#, "json keeps its text");
        assert_eq!(lab.lands("scheduled_at", None).await, Value::Null);
        assert_eq!(lab.lands("due_date", None).await, Value::Null);
        assert_eq!(lab.lands("profile", Some("null")).await, json!("null"), "a JSON null is a document, not SQL NULL");
        assert_eq!(checksum().await, others);

        // The server's own checks apply: nothing is cut or rounded in silence.
        assert_eq!(lab.refused("code", Some(LONG)).await.code.as_deref(), Some("22001"));
        assert_eq!(lab.refused("state", Some("nonsense")).await.code.as_deref(), Some("22P02"));
        assert_eq!(lab.refused("qty", Some("12abc")).await.code.as_deref(), Some("22P02"));
        assert_eq!(lab.refused("title", None).await.code.as_deref(), Some("23502"));
        assert_eq!(lab.refused("profile", Some("{not json")).await.code.as_deref(), Some("22P02"));

        // Someone else changed the value after it was loaded: conflict, with the value now, and no write.
        let loaded = lab.cell("qty").await;
        admin.run("update playground.edit_lab set qty = 7 where id = 9001").await;
        let e = apply(&s, &reg, &lab.req("qty", loaded.clone(), Some("99")), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", Some("7")));
        assert_eq!(lab.cell("qty").await, json!(7));
        assert!(preview(&s, &reg, &lab.req("qty", loaded, Some("99"))).await.unwrap().conflict);
        // ... also when the value went to NULL, and for a JSON document.
        admin.run("update playground.edit_lab set note = null where id = 9001").await;
        let e = apply(&s, &reg, &lab.req("note", json!("back"), Some("x")), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", Some("null")));
        // ... and for a JSON document, whose conflict carries the document now in the database.
        lab.lands("profile", Some(r#"{"a": 1}"#)).await;
        let loaded = lab.cell("profile").await;
        admin.run("update playground.edit_lab set profile = '{\"a\": 2}' where id = 9001").await;
        let e = apply(&s, &reg, &lab.req("profile", loaded, Some("{}")), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", Some(r#"{"a": 2}"#)));

        // The row was deleted: conflict without a value; the preview says no match.
        admin.run("delete from playground.edit_lab where id = 9001").await;
        let e = apply(&s, &reg, &lab.req("qty", json!(7), Some("8")), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", None));
        let p = preview(&s, &reg, &lab.req("qty", json!(7), Some("8"))).await.unwrap();
        assert_eq!((p.matches, p.conflict), (0, true));
        reset().await;

        // No primary key: refused before anything is sent. Not a table, a wrong key, a binary column: refused too.
        let nopk = |key: Value| serde_json::from_value::<EditRequest>(json!({"schema": "playground", "table": "edit_nopk", "key": key, "column": "qty", "original": 1, "proposed": "5"})).unwrap();
        for key in [json!([]), json!([{"column": "label", "value": "alpha"}])] {
            let e = apply(&s, &reg, &nopk(key.clone()), "n").await.unwrap_err();
            assert_eq!(e.kind, "input");
            assert!(e.message.contains("no primary key"), "{}", e.message);
            assert_eq!(preview(&s, &reg, &nopk(key)).await.unwrap_err().kind, "input");
        }
        assert_eq!(admin.text("select count(*)::text from playground.edit_nopk where qty = 5").await, "0");
        let wrong = |key: Value, col: &str| serde_json::from_value::<EditRequest>(json!({"schema": "playground", "table": "edit_lab", "key": key, "column": col, "original": 1, "proposed": "5"})).unwrap();
        assert_eq!(apply(&s, &reg, &wrong(json!([{"column": "title", "value": "edit test"}]), "qty"), "w").await.unwrap_err().kind, "input");
        assert_eq!(apply(&s, &reg, &wrong(json!([]), "qty"), "w").await.unwrap_err().kind, "input");
        assert_eq!(apply(&s, &reg, &wrong(json!([{"column": "id", "value": 9001}]), "nope"), "w").await.unwrap_err().kind, "input");
        assert_eq!(apply(&s, &reg, &wrong(json!([{"column": "id", "value": 9001}, {"column": "id", "value": 9001}]), "qty"), "w").await.unwrap_err().kind, "input");

        // Composite key: both parts are needed; the edit finds exactly that row. Editing a key column reads back by the new key.
        let comp = Lab { s: &s, reg: reg.clone(), schema: "playground", table: "edit_composite", key: json!([{"column": "tenant", "value": "zz-test"}, {"column": "seq", "value": 1}]), pred: "tenant = 'zz-test' and seq = 1" };
        let p = preview(&s, &reg, &comp.req("weight", json!("2.500"), Some("7.125"))).await.unwrap();
        assert_eq!(p.sql, r#"UPDATE "playground"."edit_composite" SET "weight" = CAST($1 AS numeric) WHERE "tenant" = CAST($2 AS text) AND "seq" = CAST($3 AS integer)"#);
        assert_eq!((p.matches, p.conflict), (1, false));
        assert_eq!(comp.lands("weight", Some("7.125")).await, json!("7.125"));
        assert_eq!(comp.lands("flags", Some(r#"{"pinned": true}"#)).await, json!(r#"{"pinned": true}"#));
        let half = Lab { s: &s, reg: reg.clone(), schema: "playground", table: "edit_composite", key: json!([{"column": "tenant", "value": "zz-test"}]), pred: "tenant = 'zz-test'" };
        assert_eq!(apply(&s, &reg, &half.req("weight", json!("7.125"), Some("1")), "h").await.unwrap_err().kind, "input");
        let r = comp.change("seq", Some("77")).await.unwrap();
        assert_eq!((r.affected, r.value), (1, json!(77)));
        assert_eq!(admin.text("select count(*)::text from playground.edit_composite where tenant = 'zz-test' and seq = 77").await, "1");
        assert_eq!(admin.text("select count(*)::text from playground.edit_composite where tenant = 'zz-test' and seq = 1").await, "0");
        assert_eq!(checksum().await, others);
        reset().await;

        // The loupe user may update only the edit tables: anywhere else the server's refusal comes through.
        let denied: EditRequest = serde_json::from_value(json!({"schema": "playground", "table": "copy_lab", "key": [{"column": "id", "value": 1}], "column": "label", "original": "quotes", "proposed": "x"})).unwrap();
        let e = apply(&s, &reg, &denied, "d").await.unwrap_err();
        assert_eq!((e.kind, e.code.as_deref()), ("db", Some("42501")), "{}", e.message);
        assert_eq!(admin.text("select label from playground.copy_lab where id = 1").await, "quotes");

        // Afterwards the session is as read-only as before: the same user may update this table, yet run_query may not.
        for _ in 0..8 {
            assert_eq!(session_write(&s, "with d as (update playground.edit_lab set qty = 0 where id = 9001 returning id) select id from d").await, "25006");
        }
        assert_eq!(lab.cell("qty").await, json!(1));

        // Cancel and time limit while another transaction holds the row.
        let held = match &admin {
            Admin::Pg(p) => p,
            _ => unreachable!(),
        };
        let mut hold = held.acquire().await.unwrap();
        hold.execute("BEGIN; SELECT 1 FROM playground.edit_lab WHERE id = 9001 FOR UPDATE").await.unwrap();
        let (s2, r2, req) = (s.clone(), reg.clone(), lab.req("qty", json!(1), Some("5")));
        let h = tokio::spawn(async move { apply(&s2, &r2, &req, "slow").await });
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(reg.cancel("slow", "cancelled").await);
        assert_eq!(h.await.unwrap().unwrap_err().kind, "cancelled");
        let t = Instant::now();
        let e = apply(&s, &reg, &lab.req("qty", json!(1), Some("5")), "late").await.unwrap_err();
        assert_eq!(e.kind, "timeout", "{}", e.message);
        assert!((9..14).contains(&t.elapsed().as_secs()), "{:?}", t.elapsed());
        hold.execute("ROLLBACK").await.unwrap();
        drop(hold);
        assert_eq!(lab.cell("qty").await, json!(1), "neither stopped edit wrote");
        // The connection of a stopped edit is clean: the next edit works.
        assert_eq!(lab.lands("qty", Some("6")).await, json!(6));
        pool_read_only(&s).await;

        // Keys of every kind, taken from a read as the UI would: a bigint past 2^53, a numeric no double can tell from its
        // neighbour, a timestamptz with microseconds, a boolean, a quote in a string, bytea. Each neighbour row differs
        // from the target in exactly one of them, so an inexact match would find two rows.
        admin.run(r#"drop table if exists playground.edit_keys; create table playground.edit_keys (id bigint, d numeric(30,10), ts timestamptz, flag boolean, t text, b bytea, v text, c char(6), ip inet, bt bit(5), iv interval, m money, primary key (id, d, ts, flag, t, b)); grant select, update on playground.edit_keys to loupe;
            insert into playground.edit_keys (id, d, ts, flag, t, b, v) values
              (9007199254740993, 12345678901234567890.1234567891, '2026-10-28 14:30:00.123456+03', true, 'k''ey "q"', '\x0a0b0c0d', 'one'),
              (9007199254740992, 12345678901234567890.1234567891, '2026-10-28 14:30:00.123456+03', true, 'k''ey "q"', '\x0a0b0c0d', 'two'),
              (9007199254740993, 12345678901234567890.1234567892, '2026-10-28 14:30:00.123456+03', true, 'k''ey "q"', '\x0a0b0c0d', 'three'),
              (9007199254740993, 12345678901234567890.1234567891, '2026-10-28 14:30:00.123457+03', true, 'k''ey "q"', '\x0a0b0c0d', 'four'),
              (9007199254740993, 12345678901234567890.1234567891, '2026-10-28 14:30:00.123456+03', false, 'k''ey "q"', '\x0a0b0c0d', 'five')"#).await;
        s.introspect().await.unwrap();
        let one = r#"id = 9007199254740993 and d = 12345678901234567890.1234567891 and ts = '2026-10-28 14:30:00.123456+03' and flag and t = 'k''ey "q"'"#;
        let keys = Lab { s: &s, reg: reg.clone(), schema: "playground", table: "edit_keys", key: key_of(&s, "playground.edit_keys", &["id", "d", "ts", "flag", "t", "b"], "v = 'one'").await, pred: one };
        let p = preview(&s, &reg, &keys.req("v", json!("one"), Some("ONE"))).await.unwrap();
        assert_eq!(p.sql, r#"UPDATE "playground"."edit_keys" SET "v" = CAST($1 AS text) WHERE "id" = CAST($2 AS bigint) AND "d" = CAST($3 AS numeric(30,10)) AND "ts" = CAST($4 AS timestamp with time zone) AND "flag" = CAST($5 AS boolean) AND "t" = CAST($6 AS text) AND "b" = CAST($7 AS bytea)"#);
        assert_eq!((p.matches, p.conflict), (1, false));
        assert_eq!(keys.lands("v", Some("ONE")).await, json!("ONE"));
        assert_eq!(admin.text(r#"select string_agg(v, ',' order by v collate "C") from playground.edit_keys"#).await, "ONE,five,four,three,two");
        assert_eq!(keys.lands("v", Some("one")).await, json!("one"));
        // Types whose own text differs from a cast to text (char(n) pads, inet has no mask, ...): the read-back is what a read shows.
        assert_eq!(keys.lands("c", Some("ab")).await, json!("ab    "));
        assert_eq!(keys.lands("ip", Some("192.168.0.1")).await, json!("192.168.0.1"));
        assert_eq!(keys.lands("bt", Some("10101")).await, json!("10101"));
        assert_eq!(keys.lands("iv", Some("1 day 2 hours")).await, json!("1 day 02:00:00"));
        assert_eq!(keys.lands("m", Some("12.5")).await, json!("$12.50"));
        assert_eq!(keys.refused("c", Some("abcdefg")).await.code.as_deref(), Some("22001"));
        assert_eq!(keys.refused("bt", Some("101")).await.code.as_deref(), Some("22026"));
        assert_eq!(keys.change("b", Some("x")).await.unwrap_err().kind, "input", "binary columns are not edited");
        let r = keys.change("t", Some("new 'key'")).await.unwrap();
        assert_eq!((r.affected, r.value), (1, json!("new 'key'")));
        assert_eq!(admin.text("select count(*)::text from playground.edit_keys where t = 'new ''key'''").await, "1");
        admin.run("drop table playground.edit_keys").await;

        admin.run("delete from playground.edit_lab where id = 9001; delete from playground.edit_composite where tenant = 'zz-test'").await;
        assert_eq!(checksum().await, others);
        history_holds("t-edit-pg", r#"UPDATE "playground"."edit_lab" SET "qty" = CAST($1 AS integer) WHERE "id" = CAST($2 AS integer)"#).await;
    }

    #[tokio::test]
    #[ignore]
    async fn mysql() {
        history_on();
        let s = open("t-edit-my", "mysql", "loupe", "loupe-dev").await;
        let admin = Admin::my().await;
        let reg = Registry::default();
        let reset = || async {
            admin.run("delete from edit_lab where id = 9001; delete from edit_composite where tenant = 'zz-test'").await;
            admin.run("insert into edit_lab (id, title, code, qty, views, price, active, due_date, scheduled_at, state, profile, ref, note) values (9001, 'edit test', 'EDIT-9001', 1, 18446744073709551615, 1.5, 1, '2026-10-01', '2026-10-28 09:30:00.123456', 'draft', '{\"a\": 1}', '00000000-0000-0000-0000-000000009001', 'orig'); insert into edit_composite values ('zz-test', 1, 'zz label', 2.5, '{\"k\": 1}')").await;
        };
        let checksum = || admin.text("select concat((select count(*) from edit_lab where id <> 9001), ':', (select coalesce(sum(crc32(concat_ws('|', id, title, code, qty, views, price, active, due_date, scheduled_at, state, profile, ref, note))), 0) from edit_lab where id <> 9001), ':', (select coalesce(sum(crc32(concat_ws('|', tenant, seq, label, weight, flags))), 0) from edit_composite where tenant <> 'zz-test'))");
        reset().await;
        let others = checksum().await;
        let lab = Lab { s: &s, reg: reg.clone(), schema: "storefront", table: "edit_lab", key: json!([{"column": "id", "value": 9001}]), pred: "id = 9001" };

        let p = preview(&s, &reg, &lab.req("qty", json!(1), Some("42"))).await.unwrap();
        assert_eq!((p.matches, p.conflict, &p.current), (1, false, &json!(1)));
        assert_eq!(p.sql, "UPDATE `storefront`.`edit_lab` SET `qty` = ? WHERE `id` = ?");
        assert_eq!(p.params, vec![json!("42"), json!(9001)]);
        assert!(preview(&s, &reg, &lab.req("qty", json!(2), Some("42"))).await.unwrap().conflict);
        assert_eq!(lab.cell("qty").await, json!(1), "a preview writes nothing");

        assert_eq!(lab.lands("qty", Some("42")).await, json!(42));
        assert_eq!(lab.lands("qty", Some("42")).await, json!(42), "setting the value it already has still counts as one row");
        assert_eq!(checksum().await, others);

        for (col, text, want) in steps() {
            let got = lab.lands(col, text).await;
            if col == "profile" {
                // MySQL's JSON type keeps integers exactly but stores other numbers as doubles; Loupe shows what it stores.
                assert_eq!(got, json!(admin.text("select cast(profile as char) from edit_lab where id = 9001").await));
                assert!(got.as_str().unwrap().contains("9007199254740993"), "{got}");
            } else {
                assert_eq!(got, want, "{col}");
            }
        }
        let doc = lab.cell("profile").await;
        let edited = doc.as_str().unwrap().replace(r#""s": "é""#, r#""s": "edited""#);
        assert_ne!(edited, doc.as_str().unwrap());
        let back = lab.lands("profile", Some(&edited)).await;
        assert!(same(true, &back, &json!(edited)), "only the edited property changed: {back}");
        assert!(admin.text("select cast(profile as char) from edit_lab where id = 9001").await.contains("9007199254740993"));
        assert_eq!(lab.lands("views", Some("18446744073709551614")).await, json!("18446744073709551614"));
        assert_eq!(lab.lands("views", None).await, Value::Null);
        assert_eq!(lab.lands("views", Some("9007199254740993")).await, json!("9007199254740993"));
        assert_eq!(lab.lands("views", Some("5")).await, json!(5));
        let at = lab.lands("scheduled_at", Some("2026-10-28 14:30:00.123456")).await;
        assert_eq!(at, json!("2026-10-28 14:30:00.123456"));
        assert_eq!(lab.lands("scheduled_at", None).await, Value::Null);
        assert_eq!(lab.lands("due_date", None).await, Value::Null);
        assert_eq!(lab.lands("state", None).await, Value::Null);
        assert_eq!(lab.lands("profile", Some("null")).await, json!("null"), "a JSON null is a document, not SQL NULL");
        assert_eq!(checksum().await, others);

        assert_eq!(lab.refused("code", Some(LONG)).await.code.as_deref(), Some("1406"));
        assert_eq!(lab.refused("state", Some("nonsense")).await.code.as_deref(), Some("1265"));
        assert_eq!(lab.refused("title", None).await.code.as_deref(), Some("1048"));
        assert_eq!(lab.refused("profile", Some("{not json")).await.code.as_deref(), Some("3141"));
        assert_eq!(lab.refused("active", Some("maybe")).await.kind, "input");

        let loaded = lab.cell("qty").await;
        admin.run("update edit_lab set qty = 7 where id = 9001").await;
        let e = apply(&s, &reg, &lab.req("qty", loaded.clone(), Some("99")), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", Some("7")));
        assert_eq!(lab.cell("qty").await, json!(7));
        assert!(preview(&s, &reg, &lab.req("qty", loaded, Some("99"))).await.unwrap().conflict);
        admin.run("update edit_lab set note = null where id = 9001").await;
        let e = apply(&s, &reg, &lab.req("note", json!("back"), Some("x")), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", Some("null")));
        admin.run("update edit_lab set profile = '{\"a\": 2}' where id = 9001").await;
        assert_eq!(apply(&s, &reg, &lab.req("profile", json!({"a": 1}), Some("{}")), "c").await.unwrap_err().kind, "conflict");

        admin.run("delete from edit_lab where id = 9001").await;
        let e = apply(&s, &reg, &lab.req("qty", json!(7), Some("8")), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", None));
        let p = preview(&s, &reg, &lab.req("qty", json!(7), Some("8"))).await.unwrap();
        assert_eq!((p.matches, p.conflict), (0, true));
        reset().await;

        let nopk = |key: Value| serde_json::from_value::<EditRequest>(json!({"schema": "storefront", "table": "edit_nopk", "key": key, "column": "qty", "original": 1, "proposed": "5"})).unwrap();
        for key in [json!([]), json!([{"column": "label", "value": "alpha"}])] {
            let e = apply(&s, &reg, &nopk(key.clone()), "n").await.unwrap_err();
            assert_eq!(e.kind, "input");
            assert!(e.message.contains("no primary key"), "{}", e.message);
            assert_eq!(preview(&s, &reg, &nopk(key)).await.unwrap_err().kind, "input");
        }
        assert_eq!(admin.text("select cast(count(*) as char) from edit_nopk where qty = 5").await, "0");

        let comp = Lab { s: &s, reg: reg.clone(), schema: "storefront", table: "edit_composite", key: json!([{"column": "tenant", "value": "zz-test"}, {"column": "seq", "value": 1}]), pred: "tenant = 'zz-test' and seq = 1" };
        let p = preview(&s, &reg, &comp.req("weight", json!("2.500"), Some("7.125"))).await.unwrap();
        assert_eq!(p.sql, "UPDATE `storefront`.`edit_composite` SET `weight` = ? WHERE `tenant` = ? AND `seq` = ?");
        assert_eq!((p.matches, p.conflict), (1, false));
        assert_eq!(comp.lands("weight", Some("7.125")).await, json!("7.125"));
        assert_eq!(comp.lands("flags", Some(r#"{"pinned": true}"#)).await, json!(r#"{"pinned": true}"#));
        let r = comp.change("seq", Some("77")).await.unwrap();
        assert_eq!((r.affected, r.value), (1, json!(77)));
        assert_eq!(admin.text("select cast(count(*) as char) from edit_composite where tenant = 'zz-test' and seq = 77").await, "1");
        assert_eq!(admin.text("select cast(count(*) as char) from edit_composite where tenant = 'zz-test' and seq = 1").await, "0");
        assert_eq!(checksum().await, others);
        reset().await;

        let denied: EditRequest = serde_json::from_value(json!({"schema": "storefront", "table": "copy_lab", "key": [{"column": "id", "value": 1}], "column": "label", "original": "quotes", "proposed": "x"})).unwrap();
        let e = apply(&s, &reg, &denied, "d").await.unwrap_err();
        assert_eq!((e.kind, e.code.as_deref()), ("db", Some("1142")), "{}", e.message);
        assert_eq!(admin.text("select label from copy_lab where id = 1").await, "quotes");

        for _ in 0..8 {
            assert_eq!(session_write(&s, "with x as (select 1) update edit_lab set qty = 0 where id = 9001").await, "1792");
        }
        assert_eq!(lab.cell("qty").await, json!(1));

        let held = match &admin {
            Admin::My(p) => p,
            _ => unreachable!(),
        };
        let mut hold = held.acquire().await.unwrap();
        hold.execute("START TRANSACTION").await.unwrap();
        hold.execute("SELECT 1 FROM edit_lab WHERE id = 9001 FOR UPDATE").await.unwrap();
        let (s2, r2, req) = (s.clone(), reg.clone(), lab.req("qty", json!(1), Some("5")));
        let h = tokio::spawn(async move { apply(&s2, &r2, &req, "slow").await });
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(reg.cancel("slow", "cancelled").await);
        assert_eq!(h.await.unwrap().unwrap_err().kind, "cancelled");
        let t = Instant::now();
        let e = apply(&s, &reg, &lab.req("qty", json!(1), Some("5")), "late").await.unwrap_err();
        assert_eq!(e.kind, "timeout", "{}", e.message);
        assert!((9..14).contains(&t.elapsed().as_secs()), "{:?}", t.elapsed());
        hold.execute("ROLLBACK").await.unwrap();
        drop(hold);
        assert_eq!(lab.cell("qty").await, json!(1), "neither stopped edit wrote");
        assert_eq!(lab.lands("qty", Some("6")).await, json!(6));
        pool_read_only(&s).await;

        // Keys of every kind, taken from a read as the UI would: an unsigned bigint no double can tell from its neighbour,
        // a decimal likewise, a datetime with microseconds, a boolean, a quote in a string, binary. Each neighbour row
        // differs from the target in exactly one of them, so an inexact match would find two rows.
        admin.run(r#"drop table if exists edit_keys; create table edit_keys (id bigint unsigned not null, d decimal(30,10) not null, ts datetime(6) not null, flag tinyint(1) not null, t varchar(20) not null, b binary(4) not null, v varchar(20), primary key (id, d, ts, flag, t, b)) engine=InnoDB; grant select, update on storefront.edit_keys to 'loupe'@'%';
            insert into edit_keys values
              (18446744073709551615, 12345678901234567890.1234567891, '2026-10-28 14:30:00.123456', 1, 'k''ey', x'0a0b0c0d', 'one'),
              (18446744073709551614, 12345678901234567890.1234567891, '2026-10-28 14:30:00.123456', 1, 'k''ey', x'0a0b0c0d', 'two'),
              (18446744073709551615, 12345678901234567890.1234567892, '2026-10-28 14:30:00.123456', 1, 'k''ey', x'0a0b0c0d', 'three'),
              (18446744073709551615, 12345678901234567890.1234567891, '2026-10-28 14:30:00.123457', 1, 'k''ey', x'0a0b0c0d', 'four'),
              (18446744073709551615, 12345678901234567890.1234567891, '2026-10-28 14:30:00.123456', 0, 'k''ey', x'0a0b0c0d', 'five')"#).await;
        s.introspect().await.unwrap();
        let keys = Lab { s: &s, reg: reg.clone(), schema: "storefront", table: "edit_keys", key: key_of(&s, "edit_keys", &["id", "d", "ts", "flag", "t", "b"], "v = 'one'").await, pred: "v = 'one'" };
        let p = preview(&s, &reg, &keys.req("v", json!("one"), Some("ONE"))).await.unwrap();
        assert_eq!(p.sql, "UPDATE `storefront`.`edit_keys` SET `v` = ? WHERE `id` = ? AND `d` = CAST(? AS decimal(30,10)) AND `ts` = ? AND `flag` = ? AND `t` = ? AND `b` = ?");
        assert_eq!((p.matches, p.conflict), (1, false));
        assert_eq!(keys.lands("v", Some("ONE")).await, json!("ONE"));
        assert_eq!(admin.text("select group_concat(v order by v collate utf8mb4_bin) from edit_keys").await, "ONE,five,four,three,two");
        assert_eq!(keys.lands("v", Some("one")).await, json!("one"));
        assert_eq!(keys.change("b", Some("x")).await.unwrap_err().kind, "input", "binary columns are not edited");
        let r = keys.change("t", Some("new 'key'")).await.unwrap();
        assert_eq!((r.affected, r.value), (1, json!("new 'key'")));
        assert_eq!(admin.text("select cast(count(*) as char) from edit_keys where binary t = 'new ''key'''").await, "1");
        admin.run("revoke select, update on storefront.edit_keys from 'loupe'@'%'; drop table edit_keys").await;

        admin.run("delete from edit_lab where id = 9001; delete from edit_composite where tenant = 'zz-test'").await;
        assert_eq!(checksum().await, others);
        history_holds("t-edit-my", "UPDATE `storefront`.`edit_lab` SET `qty` = ? WHERE `id` = ?").await;
    }

    /// SET NULL and dates and times, on the PostgreSQL fixtures: `edit_lab` for NULL on every nullable type, and
    /// `temporal_lab` for every date and time type. Like the other tests, it edits its own row (id 9001).
    #[tokio::test]
    #[ignore]
    async fn postgres_null_and_temporal() {
        let s = open("t-null-pg", "postgres", "loupe", "loupe-dev").await;
        let admin = Admin::pg().await;
        ensure_temporal(&admin, &s).await;
        let reg = Registry::default();
        let reset = || async {
            admin.run("delete from playground.edit_lab where id = 9001; delete from playground.temporal_lab where id = 9001").await;
            admin.run("insert into playground.edit_lab (id, title, code, qty, views, price, active, due_date, scheduled_at, local_at, state, profile, legacy, ref, note) values (9001, 'edit test', 'EDIT-9001', 1, 9007199254740993, 1.5, true, '2026-10-01', '2026-10-28 09:30:00.123456+03', '2026-10-28 09:30:00.5', 'draft', '{\"a\": 1}', '{\"b\" : 2}', '00000000-0000-0000-0000-000000009001', 'orig'); insert into playground.temporal_lab (id, label, d_req, t_req, ttz_req, ts_req, tstz_req, iv_req) values (9001, 'edit test', '2026-10-28', '12:00:00', '12:00:00+03', '2026-10-28 12:00:00', '2026-10-28 12:00:00+03', '1 day')").await;
        };
        let checksum = || admin.text("select md5((select coalesce(string_agg(t::text, '|' order by id), '') from playground.edit_lab t where id <> 9001) || (select coalesce(string_agg(t::text, '|' order by id), '') from playground.temporal_lab t where id <> 9001))");
        reset().await;
        let others = checksum().await;
        let lab = Lab { s: &s, reg: reg.clone(), schema: "playground", table: "edit_lab", key: json!([{"column": "id", "value": 9001}]), pred: "id = 9001" };
        let tl = Lab { s: &s, reg: reg.clone(), schema: "playground", table: "temporal_lab", key: json!([{"column": "id", "value": 9001}]), pred: "id = 9001" };

        // SET NULL takes every nullable column of the lab, whatever its type, and changes that one row only.
        for col in ["note", "views", "price", "due_date", "scheduled_at", "local_at", "state", "profile", "legacy", "ref"] {
            assert!(!is_null(&admin, "edit_lab", col).await, "{col} starts with a value");
            assert_eq!(lab.lands(col, None).await, Value::Null, "{col}");
            assert!(is_null(&admin, "edit_lab", col).await, "{col} is SQL NULL in the database");
        }
        assert_eq!(checksum().await, others);

        // NULL is a value of its own: not the empty string, zero, false or a JSON null, and each of those is kept as itself.
        assert_eq!(lab.lands("note", Some("")).await, json!(""));
        assert!(!is_null(&admin, "edit_lab", "note").await);
        assert_eq!(lab.lands("views", Some("0")).await, json!(0));
        assert!(!is_null(&admin, "edit_lab", "views").await);
        assert_eq!(lab.lands("active", Some("false")).await, json!(false));
        assert_eq!(lab.lands("profile", Some("null")).await, json!("null"));
        assert!(!is_null(&admin, "edit_lab", "profile").await);
        assert_eq!(admin.text("select jsonb_typeof(profile) from playground.edit_lab where id = 9001").await, "null");
        assert_eq!(lab.lands("legacy", Some("null")).await, json!("null"));
        assert_eq!(admin.text("select json_typeof(legacy) from playground.edit_lab where id = 9001").await, "null");
        assert_eq!(lab.lands("profile", None).await, Value::Null);
        assert!(is_null(&admin, "edit_lab", "profile").await, "the document went back to SQL NULL");
        // The UPDATE carries a bound NULL, cast to the column's type; the value it replaces is still compared.
        let p = preview(&s, &reg, &lab.req("note", json!(""), None)).await.unwrap();
        assert_eq!(p.sql, r#"UPDATE "playground"."edit_lab" SET "note" = CAST($1 AS text) WHERE "id" = CAST($2 AS integer)"#);
        assert_eq!((p.params, p.matches, p.conflict), (vec![Value::Null, json!(9001)], 1, false));
        assert!(preview(&s, &reg, &lab.req("note", json!("not what it holds"), None)).await.unwrap().conflict);
        // NOT NULL columns are refused by the server, and nothing changes.
        for col in ["title", "code", "qty", "active"] {
            assert_eq!(lab.refused(col, None).await.code.as_deref(), Some("23502"), "{col}");
        }
        assert_eq!(checksum().await, others);

        // Dates and times: what is written reads back exactly as the server itself writes it.
        let p = preview(&s, &reg, &tl.req("tstz3", Value::Null, Some("2026-10-28 14:42:03.482117+03"))).await.unwrap();
        assert_eq!(p.sql, r#"UPDATE "playground"."temporal_lab" SET "tstz3" = CAST($1 AS timestamp with time zone) WHERE "id" = CAST($2 AS integer)"#);
        assert_eq!((p.matches, p.conflict), (1, false));
        for &(col, typed, want) in PG_DATES {
            let got = tl.lands(col, Some(typed)).await;
            assert_eq!(flat(&got), server_text(&admin, "temporal_lab", col).await, "{col}: {typed} reads back as the server's own text");
            assert_eq!(flat(&got), want, "{col}: {typed}");
        }
        // ... and without an offset the server's own zone applies.
        let got = tl.lands("tstz", Some("2026-10-28 14:42:03.5")).await;
        assert_eq!(flat(&got), server_text(&admin, "temporal_lab", "tstz").await);
        // Every nullable date and time column takes NULL and keeps the rest of the row.
        for col in ["d", "t", "t3", "ttz", "ts", "ts3", "tstz", "tstz3", "iv"] {
            assert!(!is_null(&admin, "temporal_lab", col).await, "{col} holds a value");
            assert_eq!(tl.lands(col, None).await, Value::Null, "{col}");
            assert!(is_null(&admin, "temporal_lab", col).await, "{col}");
        }
        // The NOT NULL ones are refused by the server.
        for col in ["d_req", "t_req", "ttz_req", "ts_req", "tstz_req", "iv_req"] {
            assert_eq!(tl.refused(col, None).await.code.as_deref(), Some("23502"), "{col}");
        }
        // Text that is not that type is the server's to refuse, and nothing changes.
        tl.lands("d", Some("2026-10-28")).await;
        assert_eq!(tl.refused("d", Some("2026-02-30")).await.code.as_deref(), Some("22008"));
        assert_eq!(tl.refused("ts", Some("not a time")).await.code.as_deref(), Some("22007"));
        assert_eq!(tl.refused("t", Some("25:00:00")).await.code.as_deref(), Some("22008"));
        assert_eq!(tl.refused("iv", Some("a while")).await.code.as_deref(), Some("22007"));

        // Someone else changed the value after it was loaded: a date or time edit and a NULL edit are refused alike,
        // with the value now, and nothing is written.
        tl.lands("tstz", Some("2026-10-28 14:42:03.482117+03")).await;
        let loaded = tl.cell("tstz").await;
        admin.run("update playground.temporal_lab set tstz = '2030-01-01 00:00:00+00' where id = 9001").await;
        let now = Some(r#""2030-01-01 00:00:00+00""#);
        let e = apply(&s, &reg, &tl.req("tstz", loaded.clone(), Some("2031-01-01 00:00:00+03")), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", now));
        let e = apply(&s, &reg, &tl.req("tstz", loaded.clone(), None), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", now), "setting NULL is guarded the same way");
        assert_eq!(tl.cell("tstz").await, json!("2030-01-01 00:00:00+00"), "neither wrote");
        assert!(preview(&s, &reg, &tl.req("tstz", loaded.clone(), None)).await.unwrap().conflict);
        // A NULL that was loaded and then filled in, and a value that was loaded and then cleared.
        tl.lands("ts", None).await;
        let loaded = tl.cell("ts").await;
        assert_eq!(loaded, Value::Null);
        admin.run("update playground.temporal_lab set ts = '2030-01-01 00:00:00' where id = 9001").await;
        let e = apply(&s, &reg, &tl.req("ts", loaded, Some("2031-01-01 00:00:00")), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", Some(r#""2030-01-01 00:00:00""#)));
        admin.run("update playground.temporal_lab set ts = null where id = 9001").await;
        let e = apply(&s, &reg, &tl.req("ts", json!("2030-01-01 00:00:00"), None), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", Some("null")));
        assert!(is_null(&admin, "temporal_lab", "ts").await);
        // Nothing was in the way this time: a NULL over NULL is one row, and the value goes in.
        assert_eq!(tl.lands("ts", Some("2031-01-01 00:00:00")).await, json!("2031-01-01 00:00:00"));

        admin.run("delete from playground.edit_lab where id = 9001; delete from playground.temporal_lab where id = 9001").await;
        assert_eq!(checksum().await, others);
        pool_read_only(&s).await;
    }

    /// PostgreSQL arrays (`playground.array_lab`, dev/seed/arrays.pg.sql): elements go in as a bound JSON array and are
    /// cast by the server in order; a multidimensional array or one with its own bounds goes in as the server's own syntax.
    #[tokio::test]
    #[ignore]
    async fn postgres_arrays() {
        let s = open("t-array-pg", "postgres", "loupe", "loupe-dev").await;
        let admin = Admin::pg().await;
        if admin.text("select (to_regclass('playground.array_lab') is null)::text").await == "true" {
            admin.run(include_str!("../../dev/seed/arrays.pg.sql")).await;
        }
        s.introspect().await.unwrap();
        let reg = Registry::default();
        admin.run("delete from playground.array_lab where id = 9001; insert into playground.array_lab (id, label, roles, tags, counts) values (9001, 'edit test', '{\"lms_v2:admin:*\",lms_v2:viewer}', '{a}', '{1}')").await;
        let checksum = || admin.text("select md5(coalesce(string_agg(t::text, '|' order by id), '')) from playground.array_lab t where id <> 9001");
        let others = checksum().await;
        let lab = Lab { s: &s, reg: reg.clone(), schema: "playground", table: "array_lab", key: json!([{"column": "id", "value": 9001}]), pred: "id = 9001" };
        let text = |col: &'static str| server_text(&admin, "array_lab", col);

        assert_eq!(lab.cell("roles").await, json!(["lms_v2:admin:*", "lms_v2:viewer"]));
        // The statement binds the elements as one JSON parameter; the server builds the array.
        let p = preview(&s, &reg, &lab.req("roles", json!(["lms_v2:admin:*", "lms_v2:viewer"]), Some(r#"["x"]"#))).await.unwrap();
        assert_eq!(p.sql, r#"UPDATE "playground"."array_lab" SET "roles" = ARRAY(SELECT CAST(el.e AS text) FROM jsonb_array_elements_text(CAST($1 AS jsonb)) WITH ORDINALITY AS el(e, n) ORDER BY el.n) WHERE "id" = CAST($2 AS integer)"#);
        assert_eq!((p.matches, p.conflict), (1, false));
        assert_eq!(text("roles").await, r#"{lms_v2:admin:*,lms_v2:viewer}"#, "a preview writes nothing");

        // Text that array syntax would mangle goes in as itself, in order, and NULL elements stay NULL.
        let awkward = json!(["lms_v2:admin:*", "quote \"q\"", "comma, here", "back\\slash", "{brace}", "NULL", "", " padded ", "عربي ✓", null]);
        assert_eq!(lab.lands("tags", Some(&awkward.to_string())).await, awkward);
        assert_eq!(text("tags").await, r#"{lms_v2:admin:*,"quote \"q\"","comma, here","back\\slash","{brace}","NULL",""," padded ","عربي ✓",NULL}"#);
        assert_eq!(admin.text("select (tags[6] = 'NULL' and tags[10] is null and tags[7] = '')::text from playground.array_lab where id = 9001").await, "true");
        // Empty array, SQL NULL and a single NULL element are three different values.
        assert_eq!(lab.lands("tags", Some("[]")).await, json!([]));
        assert_eq!(text("tags").await, "{}");
        assert_eq!(lab.lands("tags", None).await, Value::Null);
        assert!(is_null(&admin, "array_lab", "tags").await);
        assert_eq!(lab.lands("tags", Some("[null]")).await, json!([null]));
        assert_eq!(lab.refused("roles", None).await.code.as_deref(), Some("23502"), "roles is NOT NULL");

        // Element types: exact numbers, uuids, booleans, enums, dates and times, each cast by the server.
        assert_eq!(lab.lands("bigs", Some(r#"["9007199254740993", "-9223372036854775808", null]"#)).await, json!(["9007199254740993", "-9223372036854775808", null]));
        assert_eq!(lab.lands("amounts", Some(r#"["12345678901234567890.1234567890", "-0.0000000001"]"#)).await, json!(["12345678901234567890.1234567890", "-0.0000000001"]));
        assert_eq!(lab.lands("counts", Some(r#"["3", "1", "2"]"#)).await, json!([3, 1, 2]), "the order is kept");
        assert_eq!(lab.lands("ids", Some(r#"["11111111-2222-3333-4444-555555555555"]"#)).await, json!(["11111111-2222-3333-4444-555555555555"]));
        assert_eq!(lab.lands("flags", Some(r#"["true", null, "false"]"#)).await, json!([true, null, false]));
        assert_eq!(lab.lands("states", Some(r#"["paused", "draft"]"#)).await, json!(["paused", "draft"]));
        assert_eq!(lab.lands("days", Some(r#"["2026-10-28", "infinity"]"#)).await, json!(["2026-10-28", "infinity"]));
        assert_eq!(lab.lands("stamps", Some(r#"["2026-10-28 14:42:03.482117+03"]"#)).await, json!(["2026-10-28 11:42:03.482117+00"]));
        assert_eq!(lab.lands("locals", Some(r#"["2026-10-28 14:42:03.5"]"#)).await, json!(["2026-10-28 14:42:03.5"]));
        // Lengths are the column's: char(2) pads, varchar(8) refuses what does not fit instead of cutting it.
        assert_eq!(lab.lands("letters", Some(r#"["a", "bc"]"#)).await, json!(["a ", "bc"]));
        assert_eq!(lab.refused("codes", Some(r#"["123456789"]"#)).await.code.as_deref(), Some("22001"));
        assert_eq!(lab.refused("letters", Some(r#"["abc"]"#)).await.code.as_deref(), Some("22001"));
        // An element that is not of the type is the server's to refuse, and nothing changes.
        assert_eq!(lab.refused("counts", Some(r#"["1", "two"]"#)).await.code.as_deref(), Some("22P02"));
        assert_eq!(lab.refused("ids", Some(r#"["not-a-uuid"]"#)).await.code.as_deref(), Some("22P02"));
        assert_eq!(lab.refused("states", Some(r#"["gone"]"#)).await.code.as_deref(), Some("22P02"));
        assert_eq!(lab.refused("days", Some(r#"["2026-02-30"]"#)).await.code.as_deref(), Some("22008"));
        assert_eq!(lab.refused("counts", Some(r#"[1, 2]"#)).await.kind, "input", "elements are sent as text");

        // Multidimensional and bounded arrays: the server's own syntax, checked by the server.
        assert_eq!(lab.lands("grid", Some("{{1,NULL},{3,4}}")).await, json!([[1, null], [3, 4]]));
        assert_eq!(text("grid").await, "{{1,NULL},{3,4}}");
        assert_eq!(lab.refused("grid", Some("{{1,2},{3}}")).await.code.as_deref(), Some("22P02"), "a ragged grid is refused");
        assert_eq!(lab.lands("counts", Some("[0:1]={5,6}")).await, json!("[0:1]={5,6}"), "bounds are kept, and shown as text");
        assert_eq!(admin.text("select array_lower(counts, 1)::text from playground.array_lab where id = 9001").await, "0");

        // Someone else changed the array after it was loaded: conflict, with the array now, and no write.
        lab.lands("roles", Some(r#"["a", "b"]"#)).await;
        let loaded = lab.cell("roles").await;
        admin.run("update playground.array_lab set roles = '{b,a}' where id = 9001").await;
        let e = apply(&s, &reg, &lab.req("roles", loaded.clone(), Some(r#"["c"]"#)), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", Some(r#"["b","a"]"#)), "a reordered array is a different value");
        assert_eq!(text("roles").await, "{b,a}");

        admin.run("delete from playground.array_lab where id = 9001").await;
        assert_eq!(checksum().await, others);
        pool_read_only(&s).await;
    }

    /// The same on MySQL: `edit_lab`, and `temporal_lab` with TIME beyond 24 hours, YEAR 0000 and TIMESTAMP.
    #[tokio::test]
    #[ignore]
    async fn mysql_null_and_temporal() {
        let s = open("t-null-my", "mysql", "loupe", "loupe-dev").await;
        let admin = Admin::my().await;
        ensure_temporal(&admin, &s).await;
        let reg = Registry::default();
        let reset = || async {
            admin.run("delete from edit_lab where id = 9001; delete from temporal_lab where id = 9001").await;
            admin.run("insert into edit_lab (id, title, code, qty, views, price, active, due_date, scheduled_at, state, profile, ref, note) values (9001, 'edit test', 'EDIT-9001', 1, 18446744073709551615, 1.5, 1, '2026-10-01', '2026-10-28 09:30:00.123456', 'draft', '{\"a\": 1}', '00000000-0000-0000-0000-000000009001', 'orig'); insert into temporal_lab (id, label, d_req, t_req, dt_req, ts_req, y_req) values (9001, 'edit test', '2026-10-28', '12:00:00', '2026-10-28 12:00:00', '2026-10-28 12:00:00', 2026)").await;
        };
        let checksum = || admin.text("select concat((select count(*) from edit_lab where id <> 9001), ':', (select coalesce(sum(crc32(concat_ws('|', id, title, code, qty, views, price, active, due_date, scheduled_at, state, profile, ref, note))), 0) from edit_lab where id <> 9001), ':', (select coalesce(sum(crc32(concat_ws('|', id, label, d, d_req, t, t3, t_req, dt, dt3, dt0, dt_req, ts, ts3, ts_req, y, y_req))), 0) from temporal_lab where id <> 9001))");
        reset().await;
        let others = checksum().await;
        let lab = Lab { s: &s, reg: reg.clone(), schema: "storefront", table: "edit_lab", key: json!([{"column": "id", "value": 9001}]), pred: "id = 9001" };
        let tl = Lab { s: &s, reg: reg.clone(), schema: "storefront", table: "temporal_lab", key: json!([{"column": "id", "value": 9001}]), pred: "id = 9001" };

        for col in ["note", "views", "price", "due_date", "scheduled_at", "state", "profile", "ref"] {
            assert!(!is_null(&admin, "edit_lab", col).await, "{col} starts with a value");
            assert_eq!(lab.lands(col, None).await, Value::Null, "{col}");
            assert!(is_null(&admin, "edit_lab", col).await, "{col} is SQL NULL in the database");
        }
        assert_eq!(checksum().await, others);

        assert_eq!(lab.lands("note", Some("")).await, json!(""));
        assert!(!is_null(&admin, "edit_lab", "note").await);
        assert_eq!(lab.lands("views", Some("0")).await, json!(0));
        assert!(!is_null(&admin, "edit_lab", "views").await);
        assert_eq!(lab.lands("active", Some("false")).await, json!(false));
        assert_eq!(lab.lands("profile", Some("null")).await, json!("null"));
        assert!(!is_null(&admin, "edit_lab", "profile").await);
        assert_eq!(admin.text("select cast(json_type(profile) as char) from edit_lab where id = 9001").await, "NULL");
        assert_eq!(lab.lands("profile", None).await, Value::Null);
        assert!(is_null(&admin, "edit_lab", "profile").await, "the document went back to SQL NULL");
        let p = preview(&s, &reg, &lab.req("note", json!(""), None)).await.unwrap();
        assert_eq!(p.sql, "UPDATE `storefront`.`edit_lab` SET `note` = ? WHERE `id` = ?");
        assert_eq!((p.params, p.matches, p.conflict), (vec![Value::Null, json!(9001)], 1, false));
        assert!(preview(&s, &reg, &lab.req("note", json!("not what it holds"), None)).await.unwrap().conflict);
        for col in ["title", "code", "qty", "active"] {
            assert_eq!(lab.refused(col, None).await.code.as_deref(), Some("1048"), "{col}");
        }
        assert_eq!(checksum().await, others);

        let p = preview(&s, &reg, &tl.req("dt3", Value::Null, Some("2026-10-28 14:42:03.482117"))).await.unwrap();
        assert_eq!(p.sql, "UPDATE `storefront`.`temporal_lab` SET `dt3` = ? WHERE `id` = ?");
        assert_eq!((p.matches, p.conflict), (1, false));
        for &(col, typed, want) in MY_DATES {
            let got = tl.lands(col, Some(typed)).await;
            assert_eq!(flat(&got), server_text(&admin, "temporal_lab", col).await, "{col}: {typed} reads back as the server's own text");
            assert_eq!(flat(&got), want, "{col}: {typed}");
        }
        // YEAR 0000 is a year, and the one the UI holds as text: a bare 0 would be stored as 2000.
        assert_eq!(tl.lands("y", Some("0000")).await, json!("0000"));
        assert_eq!(tl.lands("y", Some("2000")).await, json!(2000));
        for col in ["d", "t", "t3", "dt", "dt3", "dt0", "ts", "ts3", "y"] {
            assert!(!is_null(&admin, "temporal_lab", col).await, "{col} holds a value");
            assert_eq!(tl.lands(col, None).await, Value::Null, "{col}");
            assert!(is_null(&admin, "temporal_lab", col).await, "{col}");
        }
        for col in ["d_req", "t_req", "dt_req", "ts_req", "y_req"] {
            assert_eq!(tl.refused(col, None).await.code.as_deref(), Some("1048"), "{col}");
        }
        tl.lands("d", Some("2026-10-28")).await;
        assert_eq!(tl.refused("d", Some("2026-02-30")).await.code.as_deref(), Some("1292"));
        assert_eq!(tl.refused("dt", Some("not a time")).await.code.as_deref(), Some("1292"));
        assert_eq!(tl.refused("t", Some("839:00:00")).await.code.as_deref(), Some("1292"));
        assert_eq!(tl.refused("y", Some("2156")).await.code.as_deref(), Some("1264"));

        tl.lands("ts", Some("2026-10-28 14:42:03.482117")).await;
        let loaded = tl.cell("ts").await;
        admin.run("update temporal_lab set ts = '2030-01-01 00:00:00' where id = 9001").await;
        let now = Some(r#""2030-01-01 00:00:00.000000""#);
        let e = apply(&s, &reg, &tl.req("ts", loaded.clone(), Some("2031-01-01 00:00:00")), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", now));
        let e = apply(&s, &reg, &tl.req("ts", loaded.clone(), None), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", now), "setting NULL is guarded the same way");
        assert_eq!(tl.cell("ts").await, json!("2030-01-01 00:00:00.000000"), "neither wrote");
        assert!(preview(&s, &reg, &tl.req("ts", loaded, None)).await.unwrap().conflict);
        tl.lands("dt", None).await;
        let loaded = tl.cell("dt").await;
        assert_eq!(loaded, Value::Null);
        admin.run("update temporal_lab set dt = '2030-01-01 00:00:00' where id = 9001").await;
        let e = apply(&s, &reg, &tl.req("dt", loaded, Some("2031-01-01 00:00:00")), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", Some(r#""2030-01-01 00:00:00.000000""#)));
        admin.run("update temporal_lab set dt = null where id = 9001").await;
        let e = apply(&s, &reg, &tl.req("dt", json!("2030-01-01 00:00:00.000000"), None), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", Some("null")));
        assert!(is_null(&admin, "temporal_lab", "dt").await);
        assert_eq!(tl.lands("dt", Some("2031-01-01 00:00:00")).await, json!("2031-01-01 00:00:00.000000"));
        // A year changed behind the edit's back, including to 0000, is a conflict too.
        let loaded = tl.lands("y", Some("2026")).await;
        admin.run("update temporal_lab set y = 0 where id = 9001").await;
        let e = apply(&s, &reg, &tl.req("y", loaded, Some("2027")), "c").await.unwrap_err();
        assert_eq!((e.kind, e.detail.as_deref()), ("conflict", Some(r#""0000""#)));

        admin.run("delete from edit_lab where id = 9001; delete from temporal_lab where id = 9001").await;
        assert_eq!(checksum().await, others);
        pool_read_only(&s).await;
    }

    #[test]
    fn set_types_lose_their_modifiers() {
        for (ty, want) in [
            ("integer", "integer"),
            ("character varying(40)", "character varying"),
            ("numeric(20,6)", "numeric"),
            ("timestamp(3) with time zone", "timestamp with time zone"),
            ("time(3) without time zone", "time without time zone"),
            ("character(5)", "text"),
            ("bit(3)", "bit varying"),
            ("bit varying(3)", "bit varying"),
            ("playground.lab_state", "playground.lab_state"),
            (r#""Odd(1)""#, r#""Odd(1)""#),
        ] {
            assert_eq!(pg_set_type(ty), want, "{ty}");
        }
    }

    #[test]
    fn numbers_compare_as_a_browser_holds_them() {
        assert!(same(false, &json!(3.0), &json!(3)));
        assert!(same(false, &json!({"l": [1.0, "x"]}), &json!({"l": [1, "x"]})));
        assert!(!same(false, &json!({"a": 1}), &json!({"a": 2})));
        assert!(!same(false, &json!("1"), &json!(1)));
        assert!(!same(false, &Value::Null, &json!("")));
        // JSON documents: by content, numbers by their digits.
        assert!(same(true, &json!(r#"{"big": 9007199254740993, "l": [1.50]}"#), &json!(r#"{"l":[1.50],"big":9007199254740993}"#)));
        assert!(!same(true, &json!(r#"{"big": 9007199254740993}"#), &json!(r#"{"big":9007199254740992}"#)));
        assert!(!same(false, &json!(r#"{"a":1}"#), &json!(r#"{"a": 1}"#)));
    }
}
