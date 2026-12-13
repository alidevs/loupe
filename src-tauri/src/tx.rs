// Write transactions: one database transaction per query page, owned here. Each transaction has its own connection, opened
// for it alone and never returned to a pool, so nothing else can run on it and closing it can only roll back.
// Statements run one at a time; any failure, cancellation or time limit rolls the whole transaction back. Only an
// explicit commit() commits. An idle transaction is rolled back after its idle limit, and one whose server stops
// answering is given up (the server rolls back a transaction whose connection is gone). What a transaction may
// change is the database account's own privileges; Loupe adds no per-connection permission for manual use.
use crate::db::{self, Assist, Cut, Exec, Registry, Session};
use crate::error::{DbError, Res};
use crate::{history, lex};
use crate::settings::ConnConfig;
use serde::Serialize;
use sqlx::{Connection, Executor, MySqlConnection, PgConnection, Row};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Runtime};

enum Conn {
    Pg(PgConnection),
    My(MySqlConnection),
}

pub struct Tx {
    conn_id: String,
    sess: Arc<Session>,
    pid: i64,
    idle: Duration,
    /// None once the transaction has ended. Held for the length of a statement, so a second run is refused, not queued.
    conn: tokio::sync::Mutex<Option<Conn>>,
    /// A statement is in flight: another run is refused rather than queued behind it.
    running: AtomicBool,
    last: Mutex<Instant>,
    /// MySQL: the transaction's default database, which USE changes (for my_guard's unqualified names).
    db: Mutex<Option<String>>,
    /// MySQL: the tables its changes ran on, checked once (my_guard's `held`).
    held: Mutex<Held>,
    /// MySQL: the row cap (sql_select_limit) its session has now; None: the server's default. Set only when a statement
    /// needs another, so reads in a row cost no extra round trips; every statement still runs under the cap it needs.
    limit: Mutex<Option<usize>>,
}

#[derive(Default, Clone)]
pub struct Txs(Arc<Mutex<HashMap<String, Arc<Tx>>>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub tx_id: String,
    pub isolation: String,
    pub idle_ms: u64,
}

/// How a transaction ended, sent to the UI as "tx-ended". `outcome` is "committed", "rolled back" or "unknown"
/// (a commit whose answer never arrived: only the database can say what happened).
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Ended {
    pub tx_id: String,
    pub conn_id: String,
    pub outcome: &'static str,
    pub reason: &'static str,
    pub message: String,
}

const LIFE: &str = "it controls the transaction itself, which runs as the SQL writes it";

/// What a statement admitted to a write transaction does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Admit {
    Read,
    Write,
    /// MySQL `SET @name = …` or `SELECT … INTO @name` (lex::my_set): sets user variables on the transaction's own
    /// connection, which closes when the transaction ends, so they never outlive it or reach another statement's
    /// session. Not data: Roll Back does not undo the assignments.
    Vars,
    /// PostgreSQL `CREATE TEMP TABLE …` (lex::pg_temp_table): a table on the transaction's own connection, for the
    /// statements after it. Not data: Roll Back undoes the creation, and Commit closes the connection, which drops it.
    Temp,
    /// A session setting on the transaction's own connection: MySQL `USE db` (`Tx::db` follows it) or a SET of a setting
    /// in lex's SESSION_VARS, PostgreSQL SET / RESET (lex::pg_set). It lasts until the transaction ends, like `Vars`.
    Session,
    /// PostgreSQL schema changes (CREATE, ALTER, DROP, TRUNCATE, COMMENT, GRANT, REVOKE, SELECT … INTO): PostgreSQL
    /// runs them inside the transaction, so Roll Back undoes them. One that cannot run in a transaction (CREATE DATABASE,
    /// CREATE INDEX CONCURRENTLY, VACUUM) is refused by the server itself. Their locks are held until Commit or Roll Back.
    Schema,
}

/// Can Loupe hold this statement in its transaction, for Commit or Roll Back? What Loupe cannot roll back, or what
/// would end or alter its transaction, comes back with the reason: such SQL runs as written instead (lib.rs run_plan).
pub fn admit(engine: &str, sql: &str) -> Result<Admit, String> {
    let s = lex::scan(engine, sql);
    let executable = lex::executable(sql);
    let my = engine == "mysql";
    if my && executable {
        return Err("MySQL runs what is inside executable comments (/*! … */), which Loupe cannot check, so it cannot promise that Roll Back undoes it.".into());
    }
    let first = s.first.as_str();
    let temp = if !my && first == "CREATE" { lex::pg_temp_table(sql) } else { None };
    let analyzes = || lex::words(engine, sql, 6).iter().any(|w| w == "ANALYZE" || w == "ANALYSE");
    match first {
        "" => Err("There is no statement to run.".into()),
        "BEGIN" | "START" | "COMMIT" | "ROLLBACK" | "SAVEPOINT" | "RELEASE" | "END" | "ABORT" | "XA" | "PREPARE" => Err(format!("{first}: {LIFE}.")),
        "SET" if my => lex::my_set(sql).unwrap_or_else(|| Err("Could not read this SET.".into())).map(|s| if s.session { Admit::Session } else { Admit::Vars }),
        "USE" if my => lex::my_use(sql).unwrap_or_else(|| Err("Could not read this USE.".into())).map(|_| Admit::Session),
        "SET" | "RESET" => lex::pg_set(sql).unwrap_or_else(|| Err(format!("Could not read this {first}."))).map(|_| Admit::Session),
        "CREATE" if temp.is_some() => temp.unwrap().map(|_| Admit::Temp),
        "CREATE" | "ALTER" | "DROP" if !my && pg_outside_tx(engine, sql) => Err(format!("PostgreSQL does not run this {first} inside a transaction block.")),
        "CREATE" | "ALTER" | "DROP" | "TRUNCATE" | "COMMENT" | "GRANT" | "REVOKE" if !my => Ok(Admit::Schema),
        "CREATE" | "ALTER" | "DROP" | "TRUNCATE" | "RENAME" | "GRANT" | "REVOKE" | "LOCK" | "UNLOCK" | "ANALYZE" | "OPTIMIZE" | "REPAIR" | "FLUSH" | "INSTALL" | "UNINSTALL" if my => Err(format!("MySQL commits before and after {first} by itself (an implicit commit), so Roll Back could not undo it.")),
        "LOCK" | "ANALYZE" | "VACUUM" | "REINDEX" | "CLUSTER" | "REFRESH" => Err(format!("{first} is a maintenance command, which a transaction Loupe holds open does not run.")),
        "EXPLAIN" | "DESCRIBE" | "DESC" if analyzes() => Err(format!("{first} ANALYZE runs the statement it measures.")),
        "EXPLAIN" | "DESCRIBE" | "DESC" => Ok(Admit::Read),
        "SELECT" | "WITH" | "VALUES" | "TABLE" | "SHOW" if s.into && !(first == "WITH" && s.dml) => {
            if !my {
                Ok(Admit::Schema) // SELECT … INTO creates a table, inside the transaction
            } else if lex::words(engine, sql, 400).iter().any(|w| w == "OUTFILE" || w == "DUMPFILE") {
                Err("SELECT … INTO OUTFILE writes a file on the server, which Roll Back cannot undo.".into())
            } else {
                Ok(Admit::Vars) // SELECT … INTO @name
            }
        }
        "SELECT" | "VALUES" | "TABLE" | "SHOW" => Ok(Admit::Read),
        "WITH" if s.dml => Ok(Admit::Write),
        "WITH" => Ok(Admit::Read),
        "INSERT" | "UPDATE" | "DELETE" => Ok(Admit::Write),
        "REPLACE" if my => Ok(Admit::Write),
        _ => Err(format!("Loupe cannot tell what {first} does to a transaction.")),
    }
}

/// PostgreSQL statements the server never runs inside a transaction block (it answers 25001): databases, tablespaces,
/// ALTER SYSTEM, subscriptions, and anything CONCURRENTLY.
fn pg_outside_tx(engine: &str, sql: &str) -> bool {
    let w = lex::words(engine, sql, 8);
    let at = |i: usize| w.get(i).map_or("", String::as_str);
    matches!(at(1), "DATABASE" | "TABLESPACE" | "SYSTEM" | "SUBSCRIPTION") || w.iter().any(|x| x == "CONCURRENTLY")
}

/// A run that is only COMMIT or ROLLBACK, as the end of the page's open transaction: "commit" or "rollback".
pub fn ending(engine: &str, sql: &str) -> Option<&'static str> {
    match role(engine, sql) {
        Role::Commit => Some("commit"),
        Role::Other(w, t) if (w == "ROLLBACK" && matches!(t.as_str(), "ROLLBACK" | "ROLLBACK WORK" | "ROLLBACK TRANSACTION")) || (w == "ABORT" && t == "ABORT") => Some("rollback"),
        _ => None,
    }
}

/// What an admitted statement does to the database's own checks, said before it runs: a MySQL SET of
/// foreign_key_checks, unique_checks or a non-strict sql_mode, a PostgreSQL session_replication_role. Not refused: such
/// scripts are ordinary (dumps, bulk loads), but the rows they write are kept unchecked by Commit.
pub fn risk(engine: &str, sql: &str) -> Option<String> {
    if engine == "mysql" {
        lex::my_set(sql).and_then(|r| r.ok()).and_then(|s| s.risk)
    } else {
        lex::pg_set(sql).and_then(|r| r.ok()).flatten()
    }
}

/// The outer BEGIN and COMMIT of a script that wraps itself in a transaction: Loupe's own transaction stands in
/// for them. Neither is ever sent to the server (admit refuses both, so tx_exec would too).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Boundary {
    Begin,
    Commit,
}

/// What one statement of a script is to its transaction.
#[derive(Debug, PartialEq, Eq)]
enum Role {
    /// Not transaction control: judged on its own by admit().
    Plain,
    /// A plain BEGIN / START TRANSACTION, the transaction Loupe begins anyway (READ WRITE, default isolation).
    Begin,
    /// BEGIN / START TRANSACTION asking for something Loupe's transaction is not (READ ONLY, an isolation level…).
    BeginWith(String),
    /// A plain COMMIT (END on PostgreSQL), which ends the transaction and nothing more.
    Commit,
    /// Any other transaction control (ROLLBACK, SAVEPOINT, COMMIT AND CHAIN, XA, two-phase commit…): its first word
    /// and the statement's words.
    Other(String, String),
}

/// Reads the statement's words (comments, strings and quoted names skipped, by the lexer the rest of this file uses).
fn role(engine: &str, sql: &str) -> Role {
    let w = lex::words(engine, sql, 24);
    let w: Vec<&str> = w.iter().map(String::as_str).collect();
    let pg = engine == "postgres";
    let text = || w.join(" ");
    match w.as_slice() {
        [] => Role::Plain,
        ["BEGIN"] | ["BEGIN", "WORK"] | ["START", "TRANSACTION"] | ["START", "TRANSACTION", "READ", "WRITE"] => Role::Begin,
        ["BEGIN", "TRANSACTION"] if pg => Role::Begin,
        ["BEGIN", "TRANSACTION" | "WORK", "READ", "WRITE"] | ["BEGIN", "READ", "WRITE"] if pg => Role::Begin,
        ["BEGIN" | "START", ..] if w[0] == "START" && w.get(1) != Some(&"TRANSACTION") => Role::Plain,
        ["BEGIN" | "START", ..] => Role::BeginWith(text()),
        ["COMMIT"] | ["COMMIT", "WORK"] | ["COMMIT", "AND", "NO", "CHAIN"] | ["COMMIT", "WORK", "AND", "NO", "CHAIN"] => Role::Commit,
        ["COMMIT", "TRANSACTION"] | ["COMMIT", "TRANSACTION", "AND", "NO", "CHAIN"] | ["END"] | ["END", "WORK" | "TRANSACTION"] | ["END", "AND", "NO", "CHAIN"] | ["END", "WORK" | "TRANSACTION", "AND", "NO", "CHAIN"] if pg => Role::Commit,
        ["COMMIT", "NO", "RELEASE"] | ["COMMIT", "WORK", "NO", "RELEASE"] | ["COMMIT", "AND", "NO", "CHAIN", "NO", "RELEASE"] | ["COMMIT", "WORK", "AND", "NO", "CHAIN", "NO", "RELEASE"] if !pg => Role::Commit,
        ["COMMIT" | "ROLLBACK" | "SAVEPOINT" | "RELEASE" | "XA", ..] => Role::Other(w[0].into(), text()),
        ["END" | "ABORT", ..] if pg => Role::Other(w[0].into(), text()),
        ["PREPARE", "TRANSACTION", ..] if pg => Role::Other("PREPARE".into(), text()),
        _ => Role::Plain,
    }
}

/// A script's own transaction, judged as a whole before anything runs. For each statement: None when it is judged
/// alone (admit); Some(Ok) for the script's outer BEGIN or COMMIT, which Loupe handles; Some(Err) with why Loupe's
/// transaction cannot stand in for the script's, so the script runs as written (lib.rs run_plan). `open` is how many
/// statements the page's open transaction already holds.
///
/// Held: one BEGIN, with or without a COMMIT after it, and nothing else that controls the transaction. Statements
/// before the BEGIN or after the COMMIT are judged alone like the rest (sides() says which they are): the whole script
/// runs in Loupe's one transaction, so what would have committed on its own waits for Commit too, and the UI says so
/// before anything runs. Everything else would change what the script does if Loupe stood in for it, so it comes back
/// with the reason rather than reinterpreted: several or nested blocks, ROLLBACK and savepoints, a COMMIT without BEGIN,
/// a BEGIN asking for another kind of transaction, and a script that begins a transaction while the page has one open.
pub fn script(engine: &str, sqls: &[String], open: Option<u64>) -> Vec<Option<Result<Boundary, String>>> {
    let roles: Vec<Role> = sqls.iter().map(|s| role(engine, s)).collect();
    let mut out: Vec<Option<Result<Boundary, String>>> = vec![None; sqls.len()];
    let begins: Vec<usize> = (0..roles.len()).filter(|&i| matches!(roles[i], Role::Begin | Role::BeginWith(_))).collect();
    let commits: Vec<usize> = (0..roles.len()).filter(|&i| roles[i] == Role::Commit).collect();
    if begins.is_empty() && commits.is_empty() {
        return out; // no wrapper: every statement, transaction control included, is judged (and refused) on its own
    }
    let n = |i: usize| i + 1;
    let mut refuse = |i: usize, m: String| {
        if out[i].is_none() {
            out[i] = Some(Err(m));
        }
    };
    // The statements that control the transaction, wherever they are.
    for (i, r) in roles.iter().enumerate() {
        match r {
            Role::Other(w, t) if w == "ROLLBACK" || w == "ABORT" => refuse(i, format!("The script rolls back with “{t}” itself.")),
            Role::Other(w, t) if w == "SAVEPOINT" || w == "RELEASE" => refuse(i, format!("“{t}”: the script uses savepoints, which work in its own transactions.")),
            Role::Other(_, t) => refuse(i, format!("“{t}”: {LIFE}.")),
            Role::BeginWith(t) => refuse(i, format!("“{t}” asks for a kind of transaction other than Loupe's (READ WRITE, at the server's default isolation level).")),
            _ => {}
        }
    }
    if begins.len() > 1 || commits.len() > 1 {
        let nested = begins.len() > 1 && commits.first().is_none_or(|&c| begins[1] < c);
        let m = format!(
            "The script has {} and {}: {}, each committing on its own.",
            plural(begins.len(), "BEGIN"),
            plural(commits.len(), "COMMIT"),
            if nested { "one transaction block begins inside another" } else { "several transaction blocks" }
        );
        for &i in begins.iter().chain(&commits) {
            refuse(i, m.clone());
        }
    }
    // A missing half only explains the script when nothing else that controls its transaction does (BEGIN … ROLLBACK).
    let other = roles.iter().any(|r| matches!(r, Role::Other(..)));
    match (begins.first(), commits.last()) {
        (None, Some(&c)) if !other => refuse(c, "The script commits a transaction it never began: the statements before the COMMIT commit as they run.".into()),
        (Some(&b), Some(&c)) if c < b => refuse(c, format!("This COMMIT comes before the script's BEGIN (statement {}).", n(b))),
        _ => {}
    }
    if let (Some(&b), Some(k)) = (begins.first(), open.filter(|&k| k > 0)) {
        refuse(b, format!("The script begins a transaction of its own, and this page already has one open ({}, nothing committed).", plural(k as usize, "statement")));
    }
    if let Some(k) = out.iter().position(|v| matches!(v, Some(Err(_)))) {
        // The script's BEGIN and COMMIT point at what decides it, rather than at the rule about them alone.
        for &i in begins.iter().chain(&commits) {
            if out[i].is_none() {
                out[i] = Some(Err(format!("Part of the script's own transaction: see statement {}.", n(k))));
            }
        }
        return out;
    }
    // A BEGIN without COMMIT: Loupe's transaction begins in its place and stays open for Commit or Roll Back.
    out[begins[0]] = Some(Ok(Boundary::Begin));
    if let Some(&c) = commits.first() {
        out[c] = Some(Ok(Boundary::Commit));
    }
    out
}

/// Where a statement of a script stands against the script's own transaction.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    /// Before its BEGIN: on its own, it would commit before the script's transaction begins.
    Before,
    /// After its COMMIT: on its own, it would commit separately, and a read would see committed data.
    After,
}

/// For script()'s verdicts: each statement before the handled BEGIN or after the handled COMMIT. None everywhere
/// when the script has no wrapper Loupe stands in for.
pub fn sides(roles: &[Option<Result<Boundary, String>>]) -> Vec<Option<Side>> {
    let at = |b: Boundary| roles.iter().position(|r| matches!(r, Some(Ok(x)) if *x == b));
    let Some(begin) = at(Boundary::Begin) else { return vec![None; roles.len()] };
    let commit = at(Boundary::Commit).unwrap_or(roles.len());
    (0..roles.len()).map(|i| if i < begin { Some(Side::Before) } else if i > commit { Some(Side::After) } else { None }).collect()
}

fn plural(n: usize, w: &str) -> String {
    if n == 1 {
        format!("1 {w}")
    } else {
        format!("{n} {w}s")
    }
}

/// MySQL only rolls back what its storage engine logs. Before a statement runs in a transaction, Loupe proves from the
/// server's own metadata that everything it could change is undoable, and refuses it otherwise:
/// - every stored function it calls is refused (Loupe cannot see what a function writes);
/// - a write's target tables are identified from the statement (lex::my_targets, which refuses what it cannot tell),
///   then each must be a base table (not a view) on a transactional engine (InnoDB, NDB);
/// - each must have no triggers, which MySQL shows only to an account with the TRIGGER privilege on the table: without
///   it Loupe cannot know, so it refuses.
///
/// Foreign-key cascades need no check here: MySQL only enforces foreign keys between InnoDB tables, so Roll Back undoes
/// them too (and a cascade does not fire triggers). What they add to a count is my_impact's.
///
/// A SET of a string with an introducer or COLLATE (and SET NAMES) is checked against the server's catalog: the character
/// set and the collation must exist there, and the collation must belong to the string's character set (its
/// introducer's, else the connection's), as MySQL requires. The statement itself is sent as written.
///
/// `db`: the default database the statement runs in (the transaction's, which USE changes). Each refusal says which
/// of these it is: a table that is missing (or hidden from this account), metadata MySQL does not show this account, or
/// a change Roll Back could not undo. A metadata read the server refuses is a refusal too (the change cannot be
/// checked); a lost connection is an error, not a verdict.
///
/// Ok is the write's target tables as the catalog names them (none for anything else), and the ones checked now.
///
/// `held`: the tables this transaction already changed, as the statement names them (`checked` from an earlier
/// statement): nothing of them is read again. The transaction holds a metadata lock on each of them until it ends, so no
/// other session can add a trigger, change the engine, or replace the table with a view meanwhile (all of which need an
/// exclusive lock), and what was checked still holds.
pub async fn my_guard(c: &mut MySqlConnection, sql: &str, write: bool, db: Option<&str>, held: Option<&Held>) -> Res<Checked> {
    my_guarded(c, sql, write, db, held).await.map_err(|e| match e.kind {
        "db" => DbError::input(format!("MySQL did not let this account read the metadata Loupe needs to check this statement ({}), so it cannot promise that Roll Back undoes it.", e.message)),
        _ => e,
    })
}

/// A table as a statement names it (database, table), and the tables of the catalog it was checked as.
pub type Held = HashMap<(String, String), Vec<(String, String)>>;

/// What my_guard found: the write's target tables as the catalog names them, and what it checked now (for `held`, once
/// the statement has run).
#[derive(Default, Debug)]
pub struct Checked {
    pub tables: Vec<(String, String)>,
    pub fresh: Held,
}

async fn my_guarded(c: &mut MySqlConnection, sql: &str, write: bool, db: Option<&str>, held: Option<&Held>) -> Res<Checked> {
    let refuse = |m: String| DbError::input(m);
    let db = db.filter(|d| !d.is_empty()).map(str::to_string);
    let calls = lex::my_calls(sql);
    if !calls.is_empty() {
        let fns: Vec<(String, String)> = sqlx::query_as("select cast(routine_schema as char), cast(routine_name as char) from information_schema.routines where routine_type = 'FUNCTION'").fetch_all(&mut *c).await?;
        for f in &calls {
            let schema = f.schema.as_ref().or(db.as_ref());
            if let Some((s, n)) = fns.iter().find(|(s, n)| n.eq_ignore_ascii_case(&f.name) && schema.is_some_and(|x| x.eq_ignore_ascii_case(s))) {
                return Err(refuse(format!("This statement calls the stored function {s}.{n}: on MySQL, what a function changes cannot be seen, and a change to a table without transactions would survive Roll Back.")));
            }
        }
    }
    if let Some(Ok(set)) = lex::my_set(sql) {
        for n in set.named {
            my_collated(c, &n).await?;
        }
    }
    if !write {
        return Ok(Checked::default());
    }
    let no_db = || refuse("This statement names a table without its database, and the transaction has no default database. Write it as database.table, or put USE database before it.".into());
    let mut tables: Vec<(String, String)> = vec![];
    for t in lex::my_targets(sql).map_err(|m| refuse(format!("{m} Loupe cannot check this MySQL change, so it cannot promise that Roll Back undoes it.")))? {
        match t {
            lex::Target::Table(n) => tables.push((n.schema.or_else(|| db.clone()).ok_or_else(no_db)?, n.name)),
            lex::Target::Column { column, among } => {
                let before = tables.len();
                for n in among {
                    let s = n.schema.or_else(|| db.clone()).ok_or_else(no_db)?;
                    let has: i64 = sqlx::query_scalar("select cast(count(*) as signed) from information_schema.columns where lower(table_schema) = lower(?) and lower(table_name) = lower(?) and lower(column_name) = lower(?)").bind(&s).bind(&n.name).bind(&column).fetch_one(&mut *c).await?;
                    if has > 0 {
                        tables.push((s, n.name));
                    }
                }
                if tables.len() == before {
                    return Err(refuse(format!("Cannot tell which table the column {column} in SET belongs to. Qualify it with its table or alias.")));
                }
            }
        }
    }
    tables.sort();
    tables.dedup();
    let mut out = Checked::default();
    let mut todo = vec![];
    for named in tables {
        match held.and_then(|h| h.get(&named)) {
            Some(was) => out.tables.extend(was.iter().cloned()),
            None => todo.push(named),
        }
    }
    if todo.is_empty() {
        out.tables.sort();
        out.tables.dedup();
        return Ok(out);
    }
    // Each table with its first trigger (MySQL shows triggers only to an account with the TRIGGER privilege, checked
    // below) and the account's active roles, in one round trip per table: schema, name, type, engine, trigger, roles.
    // MySQL 5.7 has no roles: there the version comment leaves `coalesce(null)`.
    // The same statement reads the table itself, as the statement names it, with LIMIT 0: opening it takes the metadata
    // lock the change would take, before the catalog rows are read, and the transaction keeps it until it ends. Adding a
    // trigger, changing the engine or replacing the table with a view needs an exclusive lock, so another session's
    // change either finished first (and is read here) or waits for this transaction.
    type Found = (String, String, String, Option<String>, Option<String>);
    type Row = (String, String, String, Option<String>, Option<String>, Option<String>, Option<i64>);
    let mut found: Vec<((String, String), Vec<Found>)> = vec![];
    let mut roles: Option<String> = None;
    for (s, t) in todo {
        let sql = |lock: &str| {
            format!(
                "select cast(t.table_schema as char), cast(t.table_name as char), cast(t.table_type as char), cast(t.engine as char), \
                        (select cast(g.trigger_name as char) from information_schema.triggers g where g.event_object_schema = t.table_schema and g.event_object_table = t.table_name limit 1), \
                        coalesce(null /*!80000 , cast(current_role() as char) */), {lock} \
                   from information_schema.tables t where lower(t.table_schema) = lower(?) and lower(t.table_name) = lower(?)"
            )
        };
        let lock = format!("(select 1 from `{}`.`{}` limit 0)", s.replace('`', "``"), t.replace('`', "``"));
        let rows: Vec<Row> = match sqlx::query_as(&sql(&lock)).bind(&s).bind(&t).fetch_all(&mut *c).await.map_err(DbError::from) {
            // No such database or table: told apart below.
            Err(e) if matches!(e.code.as_deref(), Some("1049" | "1146")) => vec![],
            // Not allowed to read it: a table MySQL hides from this account, told apart below, or one it may change but
            // not read, which cannot be locked before it is checked.
            Err(e) if matches!(e.code.as_deref(), Some("1142" | "1143")) => {
                let seen: Vec<Row> = sqlx::query_as(&sql("null")).bind(&s).bind(&t).fetch_all(&mut *c).await?;
                if !seen.is_empty() {
                    return Err(refuse(format!("Loupe needs to read {s}.{t} to check it, and this account may not (SELECT). Reading it keeps anyone from adding a trigger between the check and the change, so without it Loupe cannot promise that Roll Back undoes the change.")));
                }
                vec![]
            }
            r => r?,
        };
        if rows.is_empty() {
            let schema: i64 = sqlx::query_scalar("select cast(count(*) as signed) from information_schema.schemata where lower(schema_name) = lower(?)").bind(&s).fetch_one(&mut *c).await?;
            return Err(refuse(if schema == 0 {
                format!("The database {s} does not exist, or this account has no privileges in it (MySQL shows neither).")
            } else {
                format!("The table {s}.{t} does not exist, or this account has no privileges on it (MySQL hides tables an account cannot use).")
            }));
        }
        roles = rows[0].5.clone().filter(|r| !r.is_empty() && r != "NONE");
        found.push(((s, t), rows.into_iter().map(|(s, t, k, e, g, ..)| (s, t, k, e, g)).collect()));
    }
    // What this account may do, with its active roles expanded, from the server's own grants.
    let grants: Vec<String> = match roles {
        Some(r) => match sqlx::query_scalar(&format!("SHOW GRANTS FOR CURRENT_USER() USING {r}")).fetch_all(&mut *c).await {
            Ok(g) => g,
            Err(_) => sqlx::query_scalar("SHOW GRANTS").fetch_all(&mut *c).await?,
        },
        None => sqlx::query_scalar("SHOW GRANTS").fetch_all(&mut *c).await?,
    };
    for (named, rows) in found {
        let mut checked = vec![];
        for (s, t, kind, engine, trigger) in rows {
            if kind != "BASE TABLE" {
                return Err(refuse(format!("{s}.{t} is a view: on MySQL there is no way to confirm that every table behind it can be rolled back.")));
            }
            let engine = engine.unwrap_or_default();
            if !matches!(engine.to_ascii_uppercase().as_str(), "INNODB" | "NDB" | "NDBCLUSTER") {
                return Err(refuse(format!("{s}.{t} uses the {engine} engine, which has no transactions: Roll Back could not undo a change to it.")));
            }
            let can = grants.iter().any(|g| trigger_granted(g, &s, &t));
            if !can {
                return Err(refuse(format!("Cannot check {s}.{t} for triggers: MySQL shows a table's triggers only to accounts with the TRIGGER privilege on it, which this account does not have. A trigger can change a table that Roll Back cannot undo, and Loupe does not assume there are none.")));
            }
            if let Some(n) = trigger {
                return Err(refuse(format!("{s}.{t} has the trigger {n}: on MySQL, what a trigger changes cannot be seen, and a change to a table without transactions, or outside the database, would survive Roll Back.")));
            }
            checked.push((s, t));
        }
        out.tables.extend(checked.iter().cloned());
        out.fresh.insert(named, checked);
    }
    out.tables.sort();
    out.tables.dedup();
    Ok(out)
}

/// Whether one line of SHOW GRANTS gives the TRIGGER privilege on `schema`.`table`: on everything (`*.*`), on a database
/// (named as a LIKE pattern, `app\_db` or `app%`), or on the table itself.
fn trigger_granted(grant: &str, schema: &str, table: &str) -> bool {
    let Some(rest) = grant.strip_prefix("GRANT ") else { return false };
    let Some((privs, rest)) = rest.split_once(" ON ") else { return false };
    let Some((object, _)) = rest.rsplit_once(" TO ") else { return false };
    if !privs.split(',').map(str::trim).any(|p| p.eq_ignore_ascii_case("TRIGGER") || p.eq_ignore_ascii_case("ALL PRIVILEGES") || p.eq_ignore_ascii_case("ALL")) {
        return false;
    }
    let object = object.trim();
    if object.starts_with("PROCEDURE ") || object.starts_with("FUNCTION ") {
        return false;
    }
    // `db`.`table`, `db`.*, *.*: split at the dot outside backticks.
    let mut quoted = false;
    let Some(dot) = object.char_indices().find(|&(_, ch)| {
        if ch == '`' {
            quoted = !quoted;
        }
        ch == '.' && !quoted
    }).map(|(i, _)| i) else {
        return false;
    };
    let unquote = |s: &str| s.strip_prefix('`').and_then(|s| s.strip_suffix('`')).map_or_else(|| s.to_string(), |s| s.replace("``", "`"));
    let (db, tb) = (unquote(&object[..dot]), unquote(&object[dot + 1..]));
    (db == "*" || like(&db, schema)) && (tb == "*" || tb.eq_ignore_ascii_case(table))
}

/// MySQL's LIKE for a database-level grant: `%` any run, `_` one character, `\` escapes, letters in either case.
fn like(pattern: &str, s: &str) -> bool {
    let (p, s): (Vec<char>, Vec<char>) = (pattern.chars().collect(), s.chars().collect());
    fn at(p: &[char], s: &[char]) -> bool {
        match p.first() {
            None => s.is_empty(),
            Some('%') => (0..=s.len()).any(|k| at(&p[1..], &s[k..])),
            Some('_') => !s.is_empty() && at(&p[1..], &s[1..]),
            Some('\\') if p.len() > 1 => s.first().is_some_and(|c| c.eq_ignore_ascii_case(&p[1])) && at(&p[2..], &s[1..]),
            Some(c) => s.first().is_some_and(|x| x.eq_ignore_ascii_case(c)) && at(&p[1..], &s[1..]),
        }
    }
    at(&p, &s)
}

/// What a MySQL write may change beyond the rows it reports, before it runs: Some(why) when a foreign key's `ON DELETE`
/// or `ON UPDATE` action (CASCADE, SET NULL, SET DEFAULT) can change rows of another table, or when that cannot be ruled
/// out. Triggers need nothing here: my_guard refused every target table that has one, or whose triggers it cannot see.
///
/// MySQL lists a foreign key only to an account with a privilege on the table that holds it, so the catalog is complete
/// only for an account with a global table privilege; otherwise a cascade from a table it cannot see is reported as
/// possible. An UPDATE that assigns no indexed column of its target cannot set one off at all (a referenced column is
/// always indexed), and an INSERT without ON DUPLICATE KEY UPDATE never does: neither is reported. One round trip per
/// target table, for writes that delete or update only. Nothing estimates how many rows a cascade changes.
pub async fn my_impact(c: &mut MySqlConnection, sql: &str, tables: &[(String, String)]) -> Res<Option<String>> {
    let change = lex::my_key_change(sql);
    let (on, rule, doing) = match &change {
        lex::KeyChange::Nothing => return Ok(None),
        lex::KeyChange::Delete => ("DELETE", "delete_rule", "Deleting from"),
        lex::KeyChange::Update(_) => ("UPDATE", "update_rule", "Changing keys of"),
    };
    let assigned = match &change {
        lex::KeyChange::Update(Some(cols)) => Some(cols),
        _ => None,
    };
    let hits = |list: &str| assigned.is_none_or(|cols| list.split(',').any(|x| cols.iter().any(|c| c.eq_ignore_ascii_case(x))));
    let (mut found, mut unseen) = (vec![], vec![]);
    for (s, t) in tables {
        let rows: Vec<(String, Option<String>, Option<String>)> = sqlx::query_as(&format!(
            "select 'fk', cast(concat(rc.constraint_schema, '.', rc.table_name, ' (', rc.constraint_name, ': ON {on} ', rc.{rule}, ')') as char), cast(group_concat(k.referenced_column_name) as char) \
               from information_schema.referential_constraints rc \
               join information_schema.key_column_usage k on k.constraint_schema = rc.constraint_schema and k.constraint_name = rc.constraint_name and k.table_name = rc.table_name \
              where rc.unique_constraint_schema = ? and rc.referenced_table_name = ? and rc.{rule} in ('CASCADE', 'SET NULL', 'SET DEFAULT') \
              group by rc.constraint_schema, rc.table_name, rc.constraint_name, rc.{rule} \
             union all \
             select 'ix', null, cast(group_concat(distinct column_name) as char) from information_schema.statistics where table_schema = ? and table_name = ? \
             union all \
             select 'all', null, cast(exists(select 1 from information_schema.user_privileges \
                where grantee = concat('''', substring_index(current_user(), '@', 1), '''@''', substring_index(current_user(), '@', -1), '''') \
                  and privilege_type in ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'REFERENCES', 'INDEX', 'ALTER', 'CREATE VIEW', 'SHOW VIEW', 'TRIGGER')) as char)"
        ))
        .bind(s)
        .bind(t)
        .bind(s)
        .bind(t)
        .fetch_all(&mut *c)
        .await?;
        let (mut indexed, mut complete) = (String::new(), false);
        for (kind, what, cols) in rows {
            match kind.as_str() {
                "fk" if hits(cols.as_deref().unwrap_or("")) => found.push(what.unwrap_or_default()),
                "ix" => indexed = cols.unwrap_or_default(),
                "all" => complete = cols.as_deref() == Some("1"),
                _ => {}
            }
        }
        if !complete && hits(&indexed) {
            unseen.push(format!("{s}.{t}"));
        }
    }
    let mut why = vec![];
    if !found.is_empty() {
        why.push(format!("{doing} {} can also change rows of other tables through foreign keys: {}.", tables.iter().map(|(s, t)| format!("{s}.{t}")).collect::<Vec<_>>().join(", "), found.join(", ")));
    }
    if !unseen.is_empty() {
        why.push(format!(
            "MySQL shows a foreign key only to accounts with a privilege on the table that holds it, and this account has no global privilege, so a cascade from a table it cannot see cannot be ruled out for {}.",
            unseen.join(", ")
        ));
    }
    Ok((!why.is_empty()).then(|| why.join(" ")))
}

/// One string value's introducer and COLLATE, against the server's catalog. MySQL 8.0.30+ lists `utf8` and `utf8_*`
/// as `utf8mb3` and `utf8mb3_*`; both spellings are looked up.
async fn my_collated(c: &mut MySqlConnection, n: &lex::Collated) -> Res<()> {
    let refuse = |m: String| DbError::input(m);
    let mb3 = |s: &str| s.strip_prefix("utf8").filter(|r| r.is_empty() || r.starts_with('_')).map_or_else(|| s.to_string(), |r| format!("utf8mb3{r}"));
    let charset = match &n.charset {
        Some(cs) => {
            let found: Option<String> = sqlx::query_scalar("select cast(character_set_name as char) from information_schema.character_sets where character_set_name in (?, ?) limit 1").bind(cs).bind(mb3(&cs.to_ascii_lowercase())).fetch_optional(&mut *c).await?;
            Some(found.ok_or_else(|| refuse(format!("_{cs} is not a character set of this server, so the string's introducer cannot be checked.")))?)
        }
        None => None,
    };
    let Some(coll) = &n.collation else { return Ok(()) };
    let of: Option<String> = sqlx::query_scalar("select cast(character_set_name as char) from information_schema.collations where collation_name in (?, ?) limit 1").bind(coll).bind(mb3(&coll.to_ascii_lowercase())).fetch_optional(&mut *c).await?;
    let of = of.ok_or_else(|| refuse(format!("{coll} is not a collation of this server.")))?;
    let (string, how) = match charset {
        Some(cs) => (cs, "its introducer"),
        None => (sqlx::query_scalar::<_, String>("select cast(@@character_set_connection as char)").fetch_one(&mut *c).await?, "the connection's character set, as it has no introducer"),
    };
    if !of.eq_ignore_ascii_case(&string) {
        return Err(refuse(format!("COLLATE {coll} is a collation of {of}, but the string is {string} ({how}). MySQL only applies a collation of the string's own character set: write _{of}'…' COLLATE {coll}, or a {string} collation.")));
    }
    Ok(())
}

/// A temporary table must not hide another relation: PostgreSQL searches the session's temporary schema first, so a
/// temporary `teams` would take the place of the permanent `teams` in every later unqualified statement, and a
/// temporary `pg_class` the catalog's. Before CREATE TEMP TABLE is sent, its name is looked up among the tables, views,
/// sequences and types of every other schema on the search path (pg_catalog included), and refused if it is taken.
/// A temporary table of that name already in the transaction is the server's to refuse (it already exists).
pub async fn pg_guard(c: &mut PgConnection, sql: &str) -> Res<()> {
    let Some(Ok(t)) = lex::pg_temp_table(sql) else { return Ok(()) };
    let taken: Option<(String, String)> = sqlx::query_as(
        "select n.nspname::text, case c.relkind when 'v' then 'view' when 'm' then 'materialized view' when 'S' then 'sequence' when 'f' then 'foreign table' else 'table' end \
           from pg_class c join pg_namespace n on n.oid = c.relnamespace \
          where c.relname = $1 and n.nspname = any(current_schemas(true)) and n.oid <> pg_my_temp_schema() \
         union all \
         select n.nspname::text, 'type' from pg_type t join pg_namespace n on n.oid = t.typnamespace \
          where t.typname = $1 and n.nspname = any(current_schemas(true)) and n.oid <> pg_my_temp_schema() \
         limit 1",
    )
    .bind(&t.name)
    .fetch_optional(&mut *c)
    .await?;
    match taken {
        Some((schema, kind)) => Err(DbError::input(format!(
            "A temporary table named {} would hide the {kind} {schema}.{}: PostgreSQL looks in temporary tables first, so every later statement naming it would read or change the temporary table instead. Choose a name no table on the search path has.",
            t.name, t.name
        ))),
        None => Ok(()),
    }
}

/// Whose rows a write's count is: its target table as the server resolves the name on the transaction's own connection
/// (so `approve_emails` is the temporary table there, `archive.approve_emails` the permanent one), never by the name
/// alone. Unknown when the target cannot be read from the statement (a WITH whose CTEs may write) or resolved: the UI
/// counts it as persistent, so a persistent change is never reported as temporary.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kept {
    Persistent,
    Temporary,
    Unknown,
}

/// What a statement's count does and does not cover.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Attr {
    /// For a write: whose rows its count is.
    pub target: Option<Kept>,
    /// Why it may change rows its count leaves out (PostgreSQL: triggers, rules, cascading foreign keys, a view,
    /// partitioned or foreign table, a function from outside pg_catalog; MySQL: my_impact). The UI shows the count
    /// as a lower bound, with this reason.
    pub beyond: Option<String>,
}

/// Attribution for one PostgreSQL statement, read from the catalog on the transaction's connection before it runs (one
/// round trip; none for a read that calls nothing). The name is passed quoted, so to_regclass only resolves it and never
/// raises: an unknown name or schema gives NULL.
pub async fn pg_attr(c: &mut PgConnection, sql: &str, kind: Admit) -> Res<Attr> {
    let calls: Vec<String> = lex::calls("postgres", sql).into_iter().map(|f| f.name.to_ascii_lowercase()).collect();
    let write = kind == Admit::Write;
    if !matches!(kind, Admit::Read | Admit::Write) || (!write && calls.is_empty()) {
        return Ok(Attr::default());
    }
    // Three-part names (database.schema.table) stay unknown.
    let name = if write { lex::pg_write_target(sql).filter(|p| p.len() <= 2).map(|p| p.iter().map(|x| format!("\"{}\"", x.replace('"', "\"\""))).collect::<Vec<_>>().join(".")) } else { None };
    // A cascade follows an UPDATE or DELETE, an INSERT … ON CONFLICT DO UPDATE included (and whatever a WITH does).
    let words = lex::words("postgres", sql, usize::MAX);
    let cascades = write && (words.first().is_some_and(|w| w != "INSERT") || words.iter().any(|w| w == "CONFLICT"));
    let (persistence, why): (Option<String>, Option<String>) = sqlx::query_as(
        "select c.relpersistence::text, nullif(concat_ws(', ', \
                case c.relkind when 'v' then 'the view it writes through' when 'p' then 'the partitions of its table' when 'f' then 'its foreign table' end, \
                case when exists(select 1 from pg_trigger t where t.tgrelid = c.oid and not t.tgisinternal) then 'triggers on its table' end, \
                case when exists(select 1 from pg_rewrite w where w.ev_class = c.oid and w.rulename <> '_RETURN') then 'rules on its table' end, \
                case when $3 and exists(select 1 from pg_constraint k where k.confrelid = c.oid and k.contype = 'f' and (k.confdeltype in ('c', 'n', 'd') or k.confupdtype in ('c', 'n', 'd'))) then 'foreign keys that cascade from its table' end, \
                (select 'functions from outside pg_catalog (' || string_agg(distinct n.nspname || '.' || p.proname, ', ') || ')' from pg_proc p join pg_namespace n on n.oid = p.pronamespace where lower(p.proname) = any($2) and n.nspname <> 'pg_catalog' having count(*) > 0)), '') \
           from (select to_regclass($1) as oid) r left join pg_class c on c.oid = r.oid",
    )
    .bind(name)
    .bind(&calls)
    .bind(cascades)
    .fetch_one(&mut *c)
    .await?;
    let target = write.then_some(match persistence.as_deref() {
        Some("t") => Kept::Temporary,
        Some(_) => Kept::Persistent,
        None => Kept::Unknown,
    });
    Ok(Attr { target, beyond: why.map(|w| format!("It may also change rows it does not report, through {w}.")) })
}

impl Txs {
    fn get(&self, tx_id: &str) -> Res<Arc<Tx>> {
        self.0.lock().unwrap().get(tx_id).cloned().ok_or_else(|| DbError::input("This transaction has already ended."))
    }
    /// Whether any transaction is open: quitting then asks first (lib.rs run).
    pub fn any(&self) -> bool {
        !self.0.lock().unwrap().is_empty()
    }
    /// Whether a transaction is open on this connection (any database of it).
    pub fn open_on(&self, conn_id: &str) -> bool {
        self.0.lock().unwrap().values().any(|t| t.conn_id == conn_id)
    }
    /// The default database of an open MySQL transaction (USE changes it), if it is open.
    pub fn db_of(&self, tx_id: &str) -> Option<Option<String>> {
        self.0.lock().unwrap().get(tx_id).map(|t| t.db.lock().unwrap().clone())
    }

    /// Begin a transaction on a connection of its own. What it may change is up to the database account's privileges.
    /// The transaction's setup goes in as few round trips as the engine allows, and the whole of it is given up after a
    /// minute (a link that stops answering mid-way must not leave the run waiting).
    pub async fn open<R: Runtime>(&self, h: &AppHandle<R>, cfg: &ConnConfig, sess: Arc<Session>, password: &str, idle_ms: u64) -> Res<Opened> {
        let idle_ms = idle_ms.clamp(5_000, 1_800_000);
        let setup = async {
            Ok::<_, DbError>(match cfg.engine.as_str() {
                "postgres" => {
                    let mut c = PgConnection::connect_with(&db::pg_options(cfg, &sess.database, password)).await?;
                    // If Loupe itself stops answering, the server ends the transaction a minute after Loupe would have.
                    let begin = format!("BEGIN READ WRITE; SET LOCAL idle_in_transaction_session_timeout = {}; select pg_backend_pid(), current_setting('transaction_isolation')", idle_ms + 60_000);
                    let row = c.fetch_all(begin.as_str()).await?.into_iter().next().ok_or_else(|| DbError::new("db", "The server did not say which session the transaction runs on."))?;
                    let (pid, iso): (i32, String) = (row.try_get(0)?, row.try_get(1)?);
                    (Conn::Pg(c), pid as i64, iso)
                }
                _ => {
                    let mut c = MySqlConnection::connect_with(&db::my_options(cfg, &sess.database, password)).await?;
                    let row = c.fetch_all("select connection_id(), cast(@@transaction_isolation as char), cast(@@collation_database as char)").await?.into_iter().next().ok_or_else(|| DbError::new("db", "The server did not say which session the transaction runs on."))?;
                    let (pid, iso, coll): (u64, String, Option<String>) = (row.try_get(0)?, row.try_get(1)?, row.try_get(2)?);
                    // sqlx connects with utf8mb4_unicode_ci. A user variable (SET @u = '…') takes the connection's
                    // collation, and comparing it with a column of another one fails ("Illegal mix of collations"), so
                    // the transaction's session uses the database's own utf8mb4 collation, as its columns usually do.
                    // Not a _bin one: MySQL already compares _bin with _ci by _bin, and under a _bin connection
                    // collation the driver reads Loupe's own text results as binary.
                    let names = coll.filter(|s| s.starts_with("utf8mb4_") && !s.ends_with("_bin") && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')).map(|coll| format!("SET NAMES utf8mb4 COLLATE {coll}; ")).unwrap_or_default();
                    // As on PostgreSQL: if Loupe stops answering (or its link goes silent), the server closes the session,
                    // and with it rolls back and releases the locks, a minute after Loupe would have (MySQL's own default
                    // keeps an idle session for 8 hours).
                    c.execute(format!("{names}SET SESSION wait_timeout = {}; START TRANSACTION READ WRITE", idle_ms / 1000 + 60).as_str()).await?;
                    (Conn::My(c), pid as i64, iso.replace('-', " ").to_lowercase())
                }
            })
        };
        let (conn, pid, isolation) = match tokio::time::timeout(Duration::from_secs(60), setup).await {
            Ok(r) => r?,
            Err(_) => return Err(DbError::new("timeout", "The transaction could not begin: the server did not answer within 60 s.")),
        };
        let tx_id = uuid::Uuid::new_v4().to_string();
        let db = (!sess.database.is_empty()).then(|| sess.database.clone());
        let tx = Arc::new(Tx { conn_id: cfg.id.clone(), sess, pid, idle: Duration::from_millis(idle_ms), conn: tokio::sync::Mutex::new(Some(conn)), running: AtomicBool::new(false), last: Mutex::new(Instant::now()), db: Mutex::new(db), held: Mutex::default(), limit: Mutex::new(None) });
        self.0.lock().unwrap().insert(tx_id.clone(), tx.clone());
        self.watch(h.clone(), tx_id.clone(), tx);
        Ok(Opened { tx_id, isolation, idle_ms })
    }

    /// Roll back when idle too long, or give up when the server stops answering.
    /// Never while a statement runs.
    fn watch<R: Runtime>(&self, h: AppHandle<R>, tx_id: String, tx: Arc<Tx>) {
        let me = self.clone();
        tokio::spawn(async move {
            let mut since_ping = Instant::now();
            loop {
                tokio::time::sleep(Duration::from_millis(500)).await;
                if tx.running.load(Ordering::SeqCst) {
                    continue;
                }
                let Ok(mut guard) = tx.conn.try_lock() else { continue };
                let Some(conn) = guard.as_mut() else { return };
                if tx.last.lock().unwrap().elapsed() >= tx.idle {
                    let secs = tx.idle.as_secs();
                    let after = if secs.is_multiple_of(60) { format!("{} min", secs / 60) } else { format!("{secs} s") };
                    let conn = guard.take().unwrap();
                    drop(guard);
                    me.finish(&h, &tx_id, &tx, conn, "idle", format!("No statement ran for {after}")).await;
                    return;
                }
                if since_ping.elapsed() >= Duration::from_secs(10) {
                    since_ping = Instant::now();
                    let ok = tokio::time::timeout(Duration::from_secs(5), async {
                        match conn {
                            Conn::Pg(c) => c.ping().await,
                            Conn::My(c) => c.ping().await,
                        }
                    })
                    .await
                    .is_ok_and(|r| r.is_ok());
                    if !ok {
                        let conn = guard.take().unwrap();
                        drop(guard);
                        me.finish(&h, &tx_id, &tx, conn, "connection", "The connection to the server was lost".into()).await;
                        return;
                    }
                }
            }
        });
    }

    /// Roll back (closing the connection, which also rolls back if ROLLBACK cannot be sent), forget the transaction,
    /// tell the UI and log it. `cause`: why it ends, a phrase. The message says it was rolled back only when the server
    /// answered ROLLBACK; otherwise that it was not committed (no COMMIT was sent) and the server discards it when it
    /// notices the connection closed. The outcome is "rolled back" either way: nothing of it can be committed.
    async fn finish<R: Runtime>(&self, h: &AppHandle<R>, tx_id: &str, tx: &Tx, conn: Conn, reason: &'static str, cause: String) -> Ended {
        let (at, t0) = (history::now_ms(), Instant::now());
        let r = tokio::time::timeout(Duration::from_secs(10), async {
            match conn {
                Conn::Pg(mut c) => {
                    let r = c.execute("ROLLBACK").await.map(|_| ());
                    let _ = c.close().await;
                    r
                }
                Conn::My(mut c) => {
                    let r = c.execute("ROLLBACK").await.map(|_| ());
                    let _ = c.close().await;
                    r
                }
            }
        })
        .await;
        let r: Res<()> = match r {
            Ok(r) => r.map_err(DbError::from),
            Err(_) => Err(DbError::new("timeout", "The server did not answer ROLLBACK within 10 s.")),
        };
        history::log(&tx.sess, "write", "ROLLBACK", None, at, t0.elapsed().as_millis() as u64, r.as_ref().map(|_| (None, None)));
        self.0.lock().unwrap().remove(tx_id);
        let message = match &r {
            Ok(()) => format!("{cause}, so the transaction was rolled back."),
            Err(e) => format!("{cause}. The transaction was not committed, but the server did not confirm its rollback ({}): it discards the transaction when it notices the connection closed, and holds its locks until then.", e.message.trim_end_matches('.')),
        };
        let ended = Ended { tx_id: tx_id.into(), conn_id: tx.conn_id.clone(), outcome: "rolled back", reason, message };
        let _ = h.emit("tx-ended", ended.clone());
        ended
    }

    /// Run one statement in the transaction. A failure of any kind (refused, server error, cancelled, time limit)
    /// rolls the whole transaction back before the error is returned. Ok is (result, row cap, explicit LIMIT, what it did,
    /// whose rows its count is). With a `sink` the rows are streamed to it, as for db::query.
    #[allow(clippy::too_many_arguments)] // the tx_exec command's arguments, passed through
    pub async fn exec<R: Runtime>(&self, h: &AppHandle<R>, reg: &Registry, tx_id: &str, sql: &str, rid: &str, timeout_ms: u64, row_limit: usize, sink: Option<&(dyn Fn(String) + Sync)>) -> Res<(Exec, usize, bool, Admit, Attr)> {
        let tx = self.get(tx_id)?;
        if tx.running.swap(true, Ordering::SeqCst) {
            // The one refusal that leaves the transaction open: the UI tells it apart by its kind.
            return Err(DbError::new("busy", "A statement is already running in this transaction."));
        }
        let mut guard = tx.conn.lock().await;
        let Some(conn) = guard.as_mut() else {
            tx.running.store(false, Ordering::SeqCst);
            return Err(DbError::input("This transaction has already ended."));
        };
        let engine = tx.sess.engine();
        let timeout_ms = timeout_ms.clamp(500, 3_600_000);
        let started = Instant::now();
        let (at, scan) = (history::now_ms(), lex::scan(engine, sql));
        let cap = if scan.limit { db::SAFETY_CAP } else { row_limit.clamp(1, db::SAFETY_CAP) };
        let checked = admit(engine, sql).map_err(DbError::input);
        let mut kind = Admit::Read;
        let mut attr = Attr::default();
        let out: Res<Exec> = match checked {
            Err(e) => Err(e),
            Ok(k) => {
                kind = k;
                let reason = reg.add(rid, tx.sess.control.clone(), tx.pid, timeout_ms + 250);
                let work = async {
                    match conn {
                        Conn::Pg(c) => {
                            c.execute(format!("SET LOCAL statement_timeout = {timeout_ms}").as_str()).await?;
                            if k == Admit::Temp {
                                pg_guard(c, sql).await?;
                            }
                            attr = pg_attr(c, sql, k).await?;
                            let cursor = scan.cursor_ok();
                            let assist = if cursor { Assist::Cursor(format!("{}{}", db::DECLARE, &sql[..scan.end])) } else { Assist::Drain };
                            // The cursor is closed in the same round trip as its rows.
                            let ran = db::pg_fetch(&tx.sess, c, sql, &Cut { max_rows: cap, assist, binds: vec![], sink: sink.map(db::Sink::Chunks) }, if cursor { "CLOSE loupe_cur" } else { "" }).await?;
                            Ok::<_, DbError>(ran.exec)
                        }
                        Conn::My(c) => {
                            let db = tx.db.lock().unwrap().clone();
                            // The row cap a read without LIMIT runs under (sql_select_limit), left in place after it.
                            // Every other statement, and Loupe's own catalog reads (my_guard, my_impact), run under the
                            // server's default: it is put back first, unless this is a capped read whose checks read nothing.
                            let want = (k == Admit::Read && !scan.limit).then_some(cap + 1);
                            if tx.limit.lock().unwrap().is_some() && !(want.is_some() && lex::my_calls(sql).is_empty()) {
                                c.execute("SET SESSION sql_select_limit = DEFAULT").await?;
                                *tx.limit.lock().unwrap() = None;
                            }
                            let held = std::mem::take(&mut *tx.held.lock().unwrap());
                            let checked = my_guard(c, sql, k == Admit::Write, db.as_deref(), Some(&held)).await;
                            *tx.held.lock().unwrap() = held;
                            let checked = checked?;
                            if k == Admit::Session {
                                // USE and SET of a setting return nothing, and MySQL cannot prepare USE: sent as written.
                                let t0 = Instant::now();
                                let done = c.execute(sql).await?;
                                if let Some(Ok(db)) = lex::my_use(sql) {
                                    *tx.db.lock().unwrap() = Some(db);
                                }
                                return Ok(Exec { columns: vec![], rows: vec![], count: 0, chunks: 0, truncated: false, ms: t0.elapsed().as_millis() as u64, affected: done.rows_affected() });
                            }
                            // No temporary tables here (MySQL's CREATE TEMPORARY TABLE is refused): a write's rows
                            // are its target's.
                            attr = Attr { target: (k == Admit::Write).then_some(Kept::Persistent), beyond: if checked.tables.is_empty() { None } else { my_impact(c, sql, &checked.tables).await? } };
                            if want != *tx.limit.lock().unwrap() {
                                c.execute(match want {
                                    Some(n) => format!("SET SESSION sql_select_limit = {n}"),
                                    None => "SET SESSION sql_select_limit = DEFAULT".into(),
                                }.as_str()).await?;
                                *tx.limit.lock().unwrap() = want;
                            }
                            let ran = db::my_fetch(c, sql, &Cut { max_rows: cap, assist: if want.is_some() { Assist::SelectLimit } else { Assist::Drain }, binds: vec![], sink: sink.map(db::Sink::Chunks) }, "").await?;
                            // It ran, so the transaction holds a lock on each table it changed: they are not checked again.
                            tx.held.lock().unwrap().extend(checked.fresh);
                            Ok(ran.exec)
                        }
                    }
                };
                let out = tokio::time::timeout(Duration::from_millis(timeout_ms + 10_000), work).await;
                reg.remove(rid).await;
                let why = *reason.lock().unwrap();
                match out {
                    Ok(Ok(_)) if why.is_some() => Err(db::classify(DbError::new("timeout", ""), why, timeout_ms, started)),
                    Ok(r) => r.map_err(|e| db::classify(e, why, timeout_ms, started)),
                    Err(_) => {
                        // The transaction's own connection, rolled back and closed just below.
                        db::stop(&tx.sess.control, tx.pid, ());
                        Err(db::classify(DbError::new("timeout", ""), Some(why.unwrap_or("timeout")), timeout_ms, started))
                    }
                }
            }
        };
        let ms = match &out {
            Ok(e) => e.ms,
            Err(_) => started.elapsed().as_millis() as u64,
        };
        if !matches!(&out, Err(e) if e.kind == "input") {
            history::log(&tx.sess, "write", sql, None, at, ms, out.as_ref().map(|e| if e.columns.is_empty() { (None, Some(e.affected)) } else { (Some(e.count as u64), None) }));
        }
        tx.running.store(false, Ordering::SeqCst);
        match out {
            Ok(e) => {
                *tx.last.lock().unwrap() = Instant::now();
                Ok((e, cap, scan.limit, kind, attr))
            }
            Err(e) => {
                let conn = guard.take().unwrap();
                drop(guard);
                let what = match e.kind {
                    "cancelled" => "The statement was canceled",
                    "timeout" => "The statement reached the time limit",
                    "connection" => "The connection was lost",
                    "input" => "The statement was refused",
                    _ => "The statement failed",
                };
                let reason = if e.kind == "cancelled" { "cancelled" } else { "error" };
                self.finish(h, tx_id, &tx, conn, reason, what.into()).await;
                Err(e)
            }
        }
    }

    /// COMMIT. A server error means the server rolled back; no answer at all means the outcome is unknown, and the
    /// UI says so instead of guessing.
    pub async fn commit<R: Runtime>(&self, h: &AppHandle<R>, tx_id: &str) -> Res<Ended> {
        let tx = self.get(tx_id)?;
        if tx.running.load(Ordering::SeqCst) {
            return Err(DbError::input("A statement is still running in this transaction."));
        }
        let mut guard = tx.conn.lock().await;
        let Some(conn) = guard.take() else { return Err(DbError::input("This transaction has already ended.")) };
        drop(guard);
        let (at, t0) = (history::now_ms(), Instant::now());
        let unknown = |e: &DbError| format!("Outcome unknown: COMMIT was sent, but its outcome could not be confirmed ({}). The changes may or may not have been committed. Check the data before running anything again.", e.message.trim_end_matches('.'));
        // The connection closes either way: after an answer, gracefully; without one, it is dropped.
        let done = match conn {
            Conn::Pg(mut c) => {
                let r = db::commit(c.execute("COMMIT")).await;
                if matches!(r, db::Committed::Yes | db::Committed::No(_)) {
                    let _ = tokio::time::timeout(Duration::from_secs(5), c.close()).await;
                }
                r
            }
            Conn::My(mut c) => {
                let r = db::commit(c.execute("COMMIT")).await;
                if matches!(r, db::Committed::Yes | db::Committed::No(_)) {
                    let _ = tokio::time::timeout(Duration::from_secs(5), c.close()).await;
                }
                r
            }
        };
        // The history keeps what is known: an unknown outcome is said as such, never as a plain failure.
        let unsure = match &done {
            db::Committed::Unknown(e) => Some(DbError { kind: db::UNKNOWN, message: unknown(e), ..e.clone() }),
            _ => None,
        };
        let logged = match (&done, &unsure) {
            (_, Some(e)) => Err(e),
            (db::Committed::Yes, _) => Ok((None, None)),
            (db::Committed::No(e) | db::Committed::Unknown(e), _) => Err(e),
        };
        history::log(&tx.sess, "write", "COMMIT", None, at, t0.elapsed().as_millis() as u64, logged);
        self.0.lock().unwrap().remove(tx_id);
        let ended = match &done {
            db::Committed::Yes => Ended { tx_id: tx_id.into(), conn_id: tx.conn_id.clone(), outcome: "committed", reason: "commit", message: "Committed.".into() },
            db::Committed::No(e) => Ended { tx_id: tx_id.into(), conn_id: tx.conn_id.clone(), outcome: "rolled back", reason: "error", message: format!("Commit failed and the server rolled the transaction back: {}", e.message) },
            db::Committed::Unknown(e) => Ended {
                tx_id: tx_id.into(),
                conn_id: tx.conn_id.clone(),
                outcome: "unknown",
                reason: "connection",
                message: unknown(e),
            },
        };
        let _ = h.emit("tx-ended", ended.clone());
        Ok(ended)
    }

    /// Roll back on request. A running statement is stopped first. None when it had already ended.
    pub async fn rollback<R: Runtime>(&self, h: &AppHandle<R>, tx_id: &str, reason: &'static str) -> Res<Option<Ended>> {
        let tx = self.get(tx_id)?;
        if tx.running.load(Ordering::SeqCst) {
            db::kill(&tx.sess.control, tx.pid).await;
        }
        let conn = tx.conn.lock().await.take();
        let Some(conn) = conn else { return Ok(None) };
        let message = match reason {
            "closed" => "The query page was closed",
            "disconnected" => "The connection was closed",
            "quit" => "Loupe quit",
            _ => "Roll Back was chosen",
        };
        Ok(Some(self.finish(h, tx_id, &tx, conn, reason, message.into()).await))
    }

    /// Roll back every transaction of a connection (closed, deleted, reconnected), or all of them (`None`, on quit), all
    /// at once: one whose server went silent waits out its ROLLBACK without holding up the others.
    pub async fn rollback_all<R: Runtime>(&self, h: &AppHandle<R>, conn_id: Option<&str>, reason: &'static str) {
        let ids: Vec<String> = self.0.lock().unwrap().iter().filter(|(_, t)| conn_id.is_none_or(|c| t.conn_id == c)).map(|(k, _)| k.clone()).collect();
        futures_util::future::join_all(ids.iter().map(|id| self.rollback(h, id, reason))).await;
    }
}

#[cfg(test)]
mod tests {
    use super::{admit, ending, script, sides, Admit, Boundary, Side};

    fn judge(engine: &str, sqls: &[&str], open: Option<u64>) -> Vec<String> {
        let sqls: Vec<String> = sqls.iter().map(|s| s.to_string()).collect();
        script(engine, &sqls, open)
            .into_iter()
            .map(|v| match v {
                None => "-".into(),
                Some(Ok(Boundary::Begin)) => "begin".into(),
                Some(Ok(Boundary::Commit)) => "commit".into(),
                Some(Err(m)) => m,
            })
            .collect()
    }

    #[test]
    fn script_wrappers_handled() {
        for (e, sqls) in [
            ("postgres", &["-- wrap\nBEGIN", "update t set a = 1 where id = 1", "update t set a = 1 where id = 2", "COMMIT"][..]),
            ("postgres", &["begin transaction read write", "delete from t where id = 1", "end work"][..]),
            ("postgres", &["START TRANSACTION", "select 1", "commit and no chain"][..]),
            ("mysql", &["START TRANSACTION", "update users set active = 1 where id = 123", "update users set active = 1 where id = 456", "COMMIT"][..]),
            ("mysql", &["/* c */ begin work", "insert into t values (';begin;')", "commit work no release"][..]),
        ] {
            let got = judge(e, sqls, None);
            assert_eq!(got.first().map(String::as_str), Some("begin"), "{e}: {sqls:?} {got:?}");
            assert_eq!(got.last().map(String::as_str), Some("commit"), "{e}: {sqls:?} {got:?}");
            assert!(got[1..got.len() - 1].iter().all(|v| v == "-"), "{e}: {sqls:?} {got:?}");
        }
        // Not a wrapper: the words are in strings, comments or a procedural body, or there is no transaction control.
        for (e, sqls) in [
            ("postgres", &["select 'begin'", "update t set note = 'commit' where id = 1"][..]),
            ("postgres", &["do $$ begin update t set a = 1; commit; end $$"][..]),
            ("mysql", &["-- begin\nupdate t set a = 1 where id = 1", "/* commit */ select 1"][..]),
        ] {
            assert!(judge(e, sqls, None).iter().all(|v| v == "-"), "{e}: {sqls:?}");
        }
    }

    #[test]
    fn statements_outside_the_wrapper_run_in_the_same_transaction() {
        let (b, a) = (Some(Side::Before), Some(Side::After));
        for (e, sqls, want) in [
            // setup.sql: an UPDATE before START TRANSACTION, a verification SELECT inside the block.
            ("mysql", &["UPDATE `x`.t SET IsActive = 0 WHERE Id = '1'", "START TRANSACTION", "INSERT INTO t (id) VALUES (1)", "SELECT * FROM t WHERE id = 1", "COMMIT"][..], vec![b, None, None, None, None]),
            ("mysql", &["SET @u = 'x'", "SET @c = UUID()", "START TRANSACTION", "INSERT INTO t (id, u) VALUES (@c, @u)", "COMMIT", "SELECT * FROM t WHERE u = @u"][..], vec![b, b, None, None, None, a]),
            ("postgres", &["begin", "update t set a = 1 where id = 1", "commit", "select * from t", "delete from t where id = 2"][..], vec![None, None, None, a, a]),
        ] {
            let sqls: Vec<String> = sqls.iter().map(|s| s.to_string()).collect();
            let roles = script(e, &sqls, None);
            assert!(roles.iter().all(|r| !matches!(r, Some(Err(_)))), "{e}: {sqls:?} {roles:?}");
            assert_eq!(sides(&roles), want, "{e}: {sqls:?}");
        }
        // No wrapper, or a refused one: nothing is outside anything.
        let u = "update t set a = 1 where id = 1".to_string();
        assert_eq!(sides(&script("mysql", &[u.clone(), u.clone()], None)), [None, None]);
        assert_eq!(sides(&script("mysql", &[u.clone(), "begin".into(), u.clone(), "rollback".into()], None)), [None; 4]);
    }

    #[test]
    fn script_wrappers_loupe_cannot_stand_in_for_say_why() {
        let why = |e: &str, sqls: &[&str], open: Option<u64>, at: usize, has: &str| {
            let got = judge(e, sqls, open);
            assert!(got[at].contains(has), "{e}: {sqls:?} → statement {}: {}", at + 1, got[at]);
            assert!(got.iter().all(|v| v != "begin" && v != "commit"), "nothing is handled when the script is refused: {got:?}");
        };
        let u = "update t set a = 1 where id = 1";
        why("postgres", &["begin", u, "rollback"], None, 2, "rolls back with “ROLLBACK”");
        why("postgres", &["begin", u, "rollback"], None, 0, "see statement 3");
        why("postgres", &["begin", u, "abort"], None, 2, "rolls back with “ABORT”");
        why("mysql", &["start transaction", "savepoint a", u, "commit"], None, 1, "savepoints");
        why("postgres", &["begin", u, "commit", "begin", u, "commit"], None, 0, "2 BEGINs and 2 COMMITs: several transaction blocks");
        why("mysql", &["begin", "begin", u, "commit", "commit"], None, 1, "begins inside another");
        why("postgres", &["begin", u, "rollback to savepoint a", "commit"], None, 2, "“ROLLBACK TO SAVEPOINT A”");
        why("mysql", &["commit", u, "begin"], None, 0, "comes before the script's BEGIN (statement 3)");
        why("postgres", &[u, "begin", u, "commit"], Some(1), 1, "already has one open");
        why("mysql", &[u, "commit"], None, 1, "never began");
        why("postgres", &["begin isolation level serializable", u, "commit"], None, 0, "kind of transaction");
        why("mysql", &["start transaction read only", u, "commit"], None, 0, "kind of transaction");
        why("mysql", &["start transaction with consistent snapshot", u, "commit"], None, 0, "kind of transaction");
        why("mysql", &["begin", u, "commit and chain"], None, 2, "“COMMIT AND CHAIN”: it controls the transaction itself");
        why("mysql", &["begin", u, "commit release"], None, 2, "“COMMIT RELEASE”: it controls the transaction itself");
        why("mysql", &["xa start 'x'", u, "commit"], None, 0, "“XA START”: it controls the transaction itself");
        why("postgres", &["begin", u, "commit"], Some(2), 0, "already has one open (2 statements");
        // An open transaction with nothing in it yet does not count.
        assert_eq!(judge("postgres", &["begin", u, "commit"], Some(0)), ["begin", "-", "commit"]);
    }

    #[test]
    fn a_begin_without_commit_begins_the_transaction_that_waits_for_commit() {
        let u = "update t set a = 1 where id = 1";
        assert_eq!(judge("postgres", &["begin", u], None), ["begin", "-"]);
        // MySQL has no END statement: it is not a COMMIT there, so the BEGIN stands alone.
        assert_eq!(judge("mysql", &["begin", u, "end"], None), ["begin", "-", "-"]);
        let sqls: Vec<String> = [u, "begin", u].iter().map(|s| s.to_string()).collect();
        assert_eq!(sides(&script("postgres", &sqls, None)), [Some(Side::Before), None, None]);
    }

    #[test]
    fn a_lone_commit_or_rollback_ends_the_open_transaction() {
        for (e, sql, want) in [
            ("postgres", "commit", Some("commit")),
            ("postgres", "END", Some("commit")),
            ("mysql", "COMMIT WORK", Some("commit")),
            ("postgres", "rollback", Some("rollback")),
            ("postgres", "abort", Some("rollback")),
            ("mysql", "ROLLBACK WORK", Some("rollback")),
            ("mysql", "rollback to savepoint a", None),
            ("mysql", "commit and chain", None),
            ("mysql", "end", None),
            ("postgres", "select 1", None),
        ] {
            assert_eq!(ending(e, sql), want, "{e}: {sql}");
        }
    }

    #[test]
    fn postgres_statements_outside_any_transaction_block_run_as_written() {
        for sql in ["create database x", "drop database if exists x", "create index concurrently i on t (a)", "drop index concurrently i", "alter system set work_mem = '8MB'", "create tablespace s location '/x'"] {
            assert!(admit("postgres", sql).unwrap_err().contains("inside a transaction block"), "{sql}");
        }
        assert_eq!(admit("postgres", "create index i on t (a)"), Ok(Admit::Schema));
    }

    #[test]
    fn admits_dml_and_refuses_what_cannot_be_rolled_back() {
        let (r, w, v, s, d) = (Some(Admit::Read), Some(Admit::Write), Some(Admit::Vars), Some(Admit::Session), Some(Admit::Schema));
        for (e, sql, want) in [
            ("postgres", "update t set a = 1 where id = 1 returning id", w),
            ("postgres", "-- note\nselect 1", r),
            ("postgres", "with x as (delete from t returning *) select count(*) from x", w),
            ("postgres", "with x as (select 1) insert into t select * from x", w),
            ("postgres", "(select 1)", r),
            ("postgres", "explain select * from t", r),
            ("postgres", "explain (analyze, buffers) delete from t", None),
            ("postgres", "begin", None),
            ("postgres", "COMMIT", None),
            ("postgres", "do $$ begin end $$", None),
            ("postgres", "call p()", None),
            // Schema changes: PostgreSQL runs them in the transaction, and Roll Back undoes them.
            ("postgres", "create table x (a int)", d),
            ("postgres", "alter table t add column c int", d),
            ("postgres", "truncate t", d),
            ("postgres", "select * into new_t from t", d),
            ("postgres", "vacuum t", None),
            ("postgres", "lock table t", None),
            // Session settings of the transaction's own connection.
            ("postgres", "set search_path = app, public", s),
            ("postgres", "SET LOCAL statement_timeout = 0", s),
            ("postgres", "set constraints all deferred", s),
            ("postgres", "set role reporting", s),
            ("postgres", "reset search_path", s),
            ("postgres", "set transaction read only", None),
            ("postgres", "set session characteristics as transaction read only", None),
            ("postgres", "set transaction_isolation = 'serializable'", None),
            ("postgres", "SET idle_in_transaction_session_timeout = 0", None),
            ("postgres", "reset all", None),
            ("mysql", "replace into t values (1)", w),
            ("mysql", "delete from t where id = 1", w),
            ("mysql", "set autocommit = 1", None),
            ("mysql", "alter table t add c int", None),
            ("mysql", "truncate t", None),
            ("mysql", "lock tables t write", None),
            ("mysql", "start transaction", None),
            ("mysql", "select 1 /*!50000 , sleep(1) */", None),
            ("mysql", "select /*+ MAX_EXECUTION_TIME(10) */ 1", r),
            ("mysql", "describe t", r),
            ("mysql", "explain analyze select 1", None),
            ("mysql", "select * from t where user_id = @u", r),
            ("mysql", "insert into t (id, user_id) values (@c21, @u)", w),
            // User variables: the transaction's session only, no data.
            ("mysql", "SET @u = 'some-uuid';", v),
            ("mysql", "SET @c21 = UUID(), @c24 = UUID(), @c27 = UUID()", v),
            ("mysql", "SET @id = (SELECT Id FROM t WHERE Name = 'x' LIMIT 1)", v),
            ("mysql", "select id into @x from t limit 1", v),
            ("mysql", "select 1 into outfile '/tmp/x'", None),
            ("mysql", "/*!40101 SET @x = 1 */", None),
            ("mysql", "set @x = 1, autocommit = 0", None),
            // USE and session settings.
            ("mysql", "USE shop", s),
            ("mysql", "use `shop-archive`;", s),
            ("mysql", "use a b", None),
            ("mysql", "set names utf8mb4", s),
            ("mysql", "SET FOREIGN_KEY_CHECKS = 0", s),
            ("mysql", "SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0", s),
            ("mysql", "SET SESSION time_zone = '+03:00'", s),
            ("mysql", "SET GLOBAL max_connections = 10", None),
            ("mysql", "SET sql_select_limit = 5", None),
        ] {
            assert_eq!(admit(e, sql).ok(), want, "{e}: {sql}: {:?}", admit(e, sql));
        }
    }

    #[test]
    fn mysql_sets() {
        use crate::lex::{my_set, Collated, MySet};
        let vars = |named: Vec<Collated>| Some(Ok(MySet { named, session: false, risk: None }));
        for sql in [
            "SET @u = 'some-uuid';",
            "SET @c21 = UUID(), @c24 = UUID(), @c27 = UUID();",
            "set @a := 1, @b = -2.5, @c = NULL, @d = true, @e = FALSE, @f = \"x\", @g = 0x1F",
            "SET @copy = @u, @`odd name` = 'x', @'q' = 'y' -- trailing\n",
            "/* lead */ SET @u = uuid() ; -- done",
            "set @s = 'semi;colon', @t = 'it''s'",
            // Any value: what it calls is checked like any statement's (my_guard).
            "SET @a = (SELECT id FROM t WHERE a = 'x, y' LIMIT 1), @b = NOW()",
            "SET @a = CONCAT(@b, '-', 1 + 1), @c = @@autocommit",
        ] {
            assert_eq!(my_set(sql), vars(vec![]), "{sql}");
        }
        // A string's introducer and COLLATE, as written (checked against the server by my_guard).
        let named = |cs: Option<&str>, co: Option<&str>| Collated { charset: cs.map(Into::into), collation: co.map(Into::into) };
        for (sql, want) in [
            ("SET @u = _utf8mb4'example' COLLATE utf8mb4_0900_ai_ci;", vec![named(Some("utf8mb4"), Some("utf8mb4_0900_ai_ci"))]),
            ("set @u = _latin1 'x', @v = 'y' collate `utf8mb4_bin`, @w = 'z'", vec![named(Some("latin1"), None), named(None, Some("utf8mb4_bin"))]),
            ("SET @c = UUID(), @u = _binary'\\x00' COLLATE binary", vec![named(Some("binary"), Some("binary"))]),
        ] {
            assert_eq!(my_set(sql), vars(want), "{sql}");
        }
        assert_eq!(my_set("set names utf8mb4 collate utf8mb4_bin"), Some(Ok(MySet { named: vec![named(Some("utf8mb4"), Some("utf8mb4_bin"))], session: true, risk: None })));
        // Settings that relax the database's own checks run, and say so before they do.
        let risk = |sql: &str| my_set(sql).and_then(|r| r.ok()).and_then(|s| s.risk).unwrap_or_default();
        assert!(risk("SET @a = 1, SESSION sql_mode = ''").starts_with("sql_mode = '': without STRICT_TRANS_TABLES"));
        assert!(risk("SET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO'").contains("STRICT_TRANS_TABLES"));
        let both = risk("SET @@session.unique_checks = 0, @@local.foreign_key_checks = OFF");
        assert!(both.contains("unique_checks = 0") && both.contains("foreign_key_checks = 0"), "{both}");
        assert!(risk("/*!40014 */ SET FOREIGN_KEY_CHECKS=0").contains("foreign_key_checks"));
        for sql in ["SET foreign_key_checks = 1", "SET FOREIGN_KEY_CHECKS = @OLD_FOREIGN_KEY_CHECKS", "SET sql_mode = 'STRICT_TRANS_TABLES,NO_ZERO_DATE'", "SET sql_mode = DEFAULT", "SET time_zone = '+03:00'", "SET NAMES utf8mb4", "SET @fk = 0"] {
            assert_eq!(risk(sql), "", "{sql}");
        }
        assert!(super::risk("mysql", "SET foreign_key_checks = 0").is_some());
        assert!(super::risk("postgres", "SET session_replication_role = replica").is_some_and(|r| r.contains("foreign keys and ordinary triggers")));
        for sql in ["SET session_replication_role = origin", "SET search_path = app", "RESET session_replication_role", "SET client_encoding = 'UTF8'"] {
            assert_eq!(super::risk("postgres", sql), None, "{sql}");
        }
        // Character sets other than UTF-8: Loupe sends and reads UTF-8, so the server would misread what it is sent.
        for sql in ["SET NAMES latin1", "set character set cp1251", "SET NAMES utf8mb4 COLLATE latin1_swedish_ci", "SET character_set_client = latin1", "SET SESSION collation_connection = 'latin1_bin'", "SET character_set_results = koi8r"] {
            assert!(matches!(my_set(sql), Some(Err(m)) if m.contains("sends and reads text as UTF-8")), "{sql}: {:?}", my_set(sql));
        }
        for sql in ["SET NAMES utf8", "SET character_set_results = DEFAULT", "SET collation_connection = utf8mb4_unicode_ci", "SET NAMES DEFAULT"] {
            assert!(matches!(my_set(sql), Some(Ok(_))), "{sql}: {:?}", my_set(sql));
        }
        assert!(matches!(crate::lex::pg_set("SET client_encoding TO 'LATIN1'"), Some(Err(m)) if m.contains("UTF-8")));
        assert!(matches!(crate::lex::pg_set("SET NAMES 'win1252'"), Some(Err(_))));
        for sql in ["select @x := 1", "update t set @x = 1", "USE x"] {
            assert_eq!(my_set(sql), None, "{sql}");
        }
        for (sql, why) in [
            ("SET @a = 1, autocommit = 0", "SET autocommit: it commits"),
            ("SET @a = 1, @@session.autocommit = 0", "SET autocommit: it commits"),
            ("SET @a = 1, GLOBAL x = 1", "SET GLOBAL changes the server's settings"),
            ("SET @@global.sql_mode = ''", "@@global.… changes the server's settings"),
            ("SET PERSIST max_connections = 1", "SET PERSIST changes the server's settings"),
            ("SET sql_log_bin = 0", "binary log"),
            ("SET tx_isolation = 'SERIALIZABLE'", "isolate"),
            ("SET some_unknown_setting = 1", "does not know what this setting does"),
            ("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", "SET TRANSACTION changes the kind of transaction"),
            ("SET PASSWORD = 'x'", "SET PASSWORD changes the account"),
            ("SET DEFAULT ROLE ALL TO u", "SET DEFAULT changes the account"),
            ("SET @a = 1,", "after the last comma"),
            ("SET @a =", "@a has no value"),
            ("SET @a 1", "Expected = after @a"),
            ("SET @a = 'open", "string is not closed"),
            ("SET @a = 1; SET @b = 2", "more than one statement"),
            ("SET NAMES", "Expected a character set"),
        ] {
            let got = my_set(sql);
            assert!(matches!(&got, Some(Err(m)) if m.contains(why)), "{sql}: {got:?}");
        }
    }

    #[test]
    fn mysql_key_changes() {
        use crate::lex::{my_key_change, KeyChange};
        let cols = |c: &[&str]| KeyChange::Update(Some(c.iter().map(|x| x.to_string()).collect()));
        for (sql, want) in [
            ("insert into t values (1)", KeyChange::Nothing),
            ("insert into t (a) select a from u where note = 'on duplicate key update x = 1'", KeyChange::Nothing),
            ("INSERT INTO t VALUES (1, 'c') ON DUPLICATE KEY UPDATE code = VALUES(code), `n` = n + 1", cols(&["code", "n"])),
            ("replace into t values (1)", KeyChange::Delete),
            ("delete a from t a join u on a.id = u.id", KeyChange::Delete),
            ("update t set note = 'x, y' where id = 1", cols(&["note"])),
            ("UPDATE t AS a JOIN u b ON a.id = b.id SET a.code = (select max(c) from v), b.n = 1 ORDER BY a.id LIMIT 3", cols(&["code", "n"])),
            ("update t set code = if(a, 1, 2)", cols(&["code"])),
            ("update t set (a) = 1", KeyChange::Update(None)),
            ("update t", KeyChange::Update(None)),
        ] {
            assert_eq!(my_key_change(sql), want, "{sql}");
        }
    }

    #[test]
    fn postgres_write_targets() {
        use crate::lex::pg_write_target;
        let parts = |s: &[&str]| Some(s.iter().map(|x| x.to_string()).collect::<Vec<_>>());
        for (sql, want) in [
            ("INSERT INTO Invite_Emails (email) VALUES ('x')", parts(&["invite_emails"])),
            ("-- c\ninsert into \"Public\".\"Odd \"\"Name\"\"\" as a values (1)", parts(&["Public", "Odd \"Name\""])),
            ("update only public.clubs t set status = 'x'", parts(&["public", "clubs"])),
            ("UPDATE clubs AS t SET status = 'x' FROM invite_emails a WHERE a.email = t.owner_email", parts(&["clubs"])),
            ("delete from pg_temp.seen s using clubs t where s.id = t.id", parts(&["pg_temp", "seen"])),
            ("delete from db.public.clubs", parts(&["db", "public", "clubs"])),
        ] {
            assert_eq!(pg_write_target(sql), want, "{sql}");
        }
        for sql in ["with s as (delete from t returning *) insert into u select * from s", "select 1", "insert t values (1)", "delete t", "update (select 1) set a = 1", "/* update t */ select 1"] {
            assert_eq!(pg_write_target(sql), None, "{sql}");
        }
    }

    #[test]
    fn postgres_temp_tables() {
        use crate::lex::pg_temp_table;
        for (sql, name) in [
            ("CREATE TEMP TABLE invite_emails (email text)\nON COMMIT DROP;", "invite_emails"),
            ("create temporary table Invite_Emails (email text) on commit drop", "invite_emails"),
            ("CREATE LOCAL TEMP TABLE IF NOT EXISTS \"Mixed \"\"Case\"\"\" (id int)", "Mixed \"Case\""),
            ("/* c */ create temp table pg_temp.x (id bigint primary key, n numeric(10, 2) not null default -1.5, s varchar(20) collate \"C\" unique, t timestamp(3) with time zone default 'now', d double precision, a text[], b int[3] null, flag boolean default false) -- end", "x"),
            ("create temp table x (id int, code text, constraint x_pk primary key (id, code), unique (code))", "x"),
            ("create temp table x (m public.mood, i interval day to second, c character varying(9) constraint c_nn not null)", "x"),
            ("create temp table x ()", "x"),
        ] {
            assert_eq!(pg_temp_table(sql).map(|r| r.map(|t| t.name)), Some(Ok(name.into())), "{sql}");
            assert_eq!(admit("postgres", sql), Ok(Admit::Temp), "{sql}");
        }
        // Not a temporary table: judged as any other statement (a permanent schema change, which PostgreSQL rolls back).
        for sql in ["create table invite_emails (email text)", "create unlogged table x (a int)", "create index on t (a)", "select 'create temp table x (a int)'", "-- create temp table x (a int)\nselect 1"] {
            assert_eq!(pg_temp_table(sql), None, "{sql}");
        }
        for sql in ["create table invite_emails (email text)", "CREATE UNLOGGED TABLE x (a int)", "drop table invite_emails", "alter table t add c int", "truncate t"] {
            assert_eq!(admit("postgres", sql), Ok(Admit::Schema), "{sql}");
        }
        // A temporary relation Loupe cannot check for shadowing stays refused.
        for sql in ["create temp view v as select 1", "create temp sequence s", "create temp table x (a int) on commit preserve rows"] {
            assert!(admit("postgres", sql).is_err(), "{sql}");
        }
        // MySQL is untouched: its temporary tables stay refused with the implicit-commit rule.
        assert!(admit("mysql", "create temporary table x (a int)").unwrap_err().contains("implicit commit"));
        for (sql, why) in [
            ("create temp table x as select * from t", "INSERT INTO x SELECT"),
            ("create temp table x (like t)", "LIKE is not supported"),
            ("create temp table x (id int references t (id))", "adds triggers to the table it references"),
            ("create temp table x (id int, foreign key (id) references t)", "adds triggers"),
            ("create temp table x (id int check (id > 0))", "CHECK is not supported"),
            ("create temp table x (id int generated always as identity)", "GENERATED is not supported"),
            ("create temp table x (id int default nextval('s'))", "is not a literal"),
            ("create temp table x (id int default 1 + 1)", "is not a literal"),
            ("create temp table x (t text default 'x'::text)", "is not a literal"),
            ("create temp table x (t text default now())", "is not a literal"),
            ("create temp table x (a int) inherits (t)", "after the column list"),
            ("create temp table x (a int) on commit delete rows", "only ON COMMIT DROP"),
            ("create temp table x (a int) with (fillfactor = 70)", "after the column list"),
            ("create temp table x (a int) tablespace t", "after the column list"),
            ("create temp table x partition of t for values in (1)", "is not a column list"),
            ("create temp table x of some_type", "is not a column list"),
            ("create temp table public.x (a int)", "without “public.”"),
            ("create global temp table x (a int)", "GLOBAL TEMPORARY is deprecated"),
            ("create temp view v as select 1", "only temporary tables"),
            ("create temp table x (a)", "Column a has no type"),
            ("create temp table x (a numeric(p))", "numbers in parentheses"),
            ("create temp table x (a int", "column list is not closed"),
            ("create temp table x (a text default 'open)", "string is not closed"),
            ("create temp table x (a int); drop table t", "more than one statement"),
            ("create temp table x", "Expected the column list"),
        ] {
            let got = pg_temp_table(sql);
            assert!(matches!(&got, Some(Err(m)) if m.contains(why)), "{sql}: {got:?}");
            assert!(admit("postgres", sql).is_err(), "{sql}");
        }
    }
}

/// Against the write fixtures (dev/seed/write.my.sql). Run with `cargo test tx::live -- --ignored`.
#[cfg(test)]
mod live {
    use super::my_guard;
    use crate::settings::ConnConfig;
    use sqlx::{Connection, MySqlConnection};

    #[tokio::test]
    #[ignore]
    async fn mysql_refuses_what_rollback_cannot_undo() {
        let cfg = ConnConfig { id: "t-tx".into(), name: "t-tx".into(), engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, database: "storefront".into(), user: "loupe".into(), ssl: "prefer".into(), ..Default::default() };
        let mut c = MySqlConnection::connect_with(&crate::db::my_options(&cfg, "storefront", "loupe-dev")).await.unwrap();
        for (sql, write) in [
            ("update tx_lab set balance = balance where id = 1", true),
            ("UPDATE `storefront`.`tx_lab` AS a SET a.status = 'x' WHERE a.id IN (SELECT id FROM tx_myisam)", true),
            ("update tx_lab a join tx_myisam m on a.id = m.id set a.balance = a.balance", true),
            ("update tx_lab, tx_myisam set balance = balance", true), // balance is only tx_lab's
            ("delete a from tx_lab a join tx_myisam m on a.id = m.id where 1 = 0", true),
            ("insert into tx_lab (id, owner, balance) select id + 10, note, 0 from tx_myisam", true),
            ("select * from tx_myisam join tx_lab_view using (id)", false),
        ] {
            assert!(my_guard(&mut c, sql, write, Some("storefront"), None).await.is_ok(), "{sql}: {:?}", my_guard(&mut c, sql, write, Some("storefront"), None).await.err().map(|e| e.message));
        }
        for (sql, write, why) in [
            ("insert into storefront.tx_myisam values (2, 'x')", true, "MyISAM"),
            ("update tx_lab a join tx_myisam m on a.id = m.id set m.note = 'x'", true, "MyISAM"),
            ("update tx_lab, tx_myisam set note = 'x'", true, "MyISAM"),
            ("delete m from tx_lab a join tx_myisam m on a.id = m.id", true, "MyISAM"),
            ("delete from x using tx_lab a join tx_myisam x on a.id = x.id", true, "MyISAM"),
            ("update tx_lab_view set balance = 1", true, "is a view"),
            ("update tx_trig set n = 1", true, "has the trigger tx_trig_audit"),
            ("update tx_quiet set n = 1", true, "TRIGGER privilege"),
            ("update no_such_table set n = 1", true, "The table storefront.no_such_table does not exist, or this account has no privileges on it"),
            ("update no_such_db.t set n = 1", true, "The database no_such_db does not exist, or this account has no privileges in it"),
            ("update tx_lab set balance = tx_fn(1)", true, "stored function storefront.tx_fn"),
            ("select storefront.tx_fn(1)", false, "stored function"),
            ("update tx_lab a join (select 1 as id) d on a.id = d.id set a.balance = 0", true, "subquery or a parenthesised join"),
        ] {
            let e = my_guard(&mut c, sql, write, Some("storefront"), None).await.expect_err(sql);
            assert!(e.message.contains(why), "{sql}: {}", e.message);
        }
        // The default database is the transaction's (USE changes it), not the connection's: unqualified names follow it.
        let e = my_guard(&mut c, "update tx_lab set balance = 0", true, Some("vars_nowhere"), None).await.unwrap_err();
        assert!(e.message.contains("The database vars_nowhere does not exist"), "{}", e.message);
        let e = my_guard(&mut c, "update tx_lab set balance = 0", true, None, None).await.unwrap_err();
        assert!(e.message.contains("put USE database before it"), "{}", e.message);
    }

    /// User variables through the whole Write Mode path (Txs, a mock app handle for its events), on an isolated
    /// `vars_lab` database and `vars_rw` account made as root and dropped at the end.
    #[tokio::test]
    #[ignore]
    async fn mysql_user_variables_live_and_die_with_the_transaction() {
        use super::{Admit, Txs};
        use crate::db::{self, Registry};
        use serde_json::Value;
        use sqlx::Executor;
        use std::sync::Arc;

        crate::history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
        let root_cfg = ConnConfig { engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, user: "root".into(), ssl: "prefer".into(), ..Default::default() };
        let mut root = MySqlConnection::connect_with(&db::my_options(&root_cfg, "mysql", "root-dev")).await.unwrap();
        for s in [
            "drop database if exists vars_lab",
            "create database vars_lab",
            "create table vars_lab.Containers (Id char(36) primary key, UserId varchar(64) not null) engine=InnoDB",
            "drop user if exists vars_rw",
            "create user vars_rw identified by 'vars-rw'",
            "grant select, insert, update, delete, trigger on vars_lab.* to vars_rw",
        ] {
            root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let cfg = ConnConfig { id: "t-vars".into(), name: "t-vars".into(), engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, database: "vars_lab".into(), user: "vars_rw".into(), ssl: "prefer".into(), environment: Some("local".into()), ..Default::default() };
        let sess = Arc::new(db::open(&cfg, "vars_lab", "vars-rw", 1).await.unwrap());
        let app = tauri::test::mock_app();
        let (h, txs, reg) = (app.handle().clone(), Txs::default(), Registry::default());
        let open = || async { txs.open(&h, &cfg, sess.clone(), "vars-rw", 60_000).await.unwrap().tx_id };
        let run = |tx: String, sql: &'static str| {
            let (h, txs, reg) = (h.clone(), txs.clone(), reg.clone());
            async move { txs.exec(&h, &reg, &tx, sql, sql, 10_000, 1000, None).await.map(|(e, _, _, k, _)| (e, k)) }
        };
        let text = |v: &Value| v.as_str().map_or_else(|| v.to_string(), str::to_string);
        let mut root2 = MySqlConnection::connect_with(&db::my_options(&root_cfg, "mysql", "root-dev")).await.unwrap();
        let count = |c: &'static str| format!("select cast(count(*) as signed) from vars_lab.Containers where UserId = '{c}'");
        async fn scalar(c: &mut MySqlConnection, sql: &str) -> i64 {
            sqlx::query_scalar(sql).fetch_one(c).await.unwrap()
        }
        let alive = |pid: String| format!("select cast(count(*) as signed) from information_schema.processlist where id = {pid}");

        // Assign, generate, insert, read: one session. The SETs are neither reads nor writes.
        let t = open().await;
        let pid = text(&run(t.clone(), "select connection_id()").await.unwrap().0.rows[0][0]);
        assert_eq!(run(t.clone(), "SET @u = 'user-rollback';").await.unwrap().1, Admit::Vars);
        let (e, k) = run(t.clone(), "SET @c21 = UUID(), @c24 = UUID(), @c27 = UUID()").await.unwrap();
        assert_eq!((k, e.columns.len()), (Admit::Vars, 0));
        let (e, k) = run(t.clone(), "INSERT INTO Containers (Id, UserId) VALUES (@c21, @u), (@c24, @u), (@c27, @u)").await.unwrap();
        assert_eq!((k, e.affected), (Admit::Write, 3));
        let (e, k) = run(t.clone(), "SELECT Id FROM Containers WHERE UserId = @u").await.unwrap();
        let mut ids: Vec<String> = e.rows.iter().map(|r| text(&r[0])).collect();
        ids.sort();
        ids.dedup();
        assert_eq!((k, ids.len()), (Admit::Read, 3));
        assert!(ids.iter().all(|i| uuid::Uuid::parse_str(i).is_ok()), "{ids:?}");
        // Not on the session's read-only pool, and the rows are not visible outside the transaction.
        let seen = db::execute(&sess, &reg, "select @u, @c21", "ro", 10_000, 10, "query").await.unwrap();
        assert_eq!(seen.rows[0], [Value::Null, Value::Null]);
        assert_eq!(scalar(&mut root2, &count("user-rollback")).await, 0);
        // Roll Back: the rows go, and so does the connection holding the variables.
        txs.rollback(&h, &t, "user").await.unwrap().unwrap();
        assert_eq!(scalar(&mut root2, &count("user-rollback")).await, 0);
        assert_eq!(scalar(&mut root2, &alive(pid)).await, 0);

        // Commit keeps the rows; the variables end with the connection.
        let t = open().await;
        let pid = text(&run(t.clone(), "select connection_id()").await.unwrap().0.rows[0][0]);
        run(t.clone(), "set @u := 'user-commit', @id = uuid()").await.unwrap();
        run(t.clone(), "set @copy = @u").await.unwrap();
        run(t.clone(), "insert into Containers (Id, UserId) values (@id, @copy)").await.unwrap();
        assert_eq!(txs.commit(&h, &t).await.unwrap().outcome, "committed");
        assert_eq!(scalar(&mut root2, &count("user-commit")).await, 1);
        assert_eq!(scalar(&mut root2, &alive(pid)).await, 0);

        // A fresh transaction starts with no variables: nothing leaked from the last one.
        let t = open().await;
        assert_eq!(run(t.clone(), "select @u, @id, @copy").await.unwrap().0.rows[0], [Value::Null, Value::Null, Value::Null]);
        txs.rollback(&h, &t, "user").await.unwrap();

        // Refused before anything is sent (a mixed SET, an unchecked value, malformed): the transaction rolls back.
        for bad in ["SET @a = 1, autocommit = 0", "SET @a = 1, @@session.autocommit = 1", "SET @a = 'open", "SET autocommit = 1", "SET SESSION transaction_isolation = 'SERIALIZABLE'", "SET GLOBAL max_connections = 10"] {
            let t = open().await;
            run(t.clone(), "SET @u = 'user-refused'").await.unwrap();
            run(t.clone(), "insert into Containers (Id, UserId) values (uuid(), @u)").await.unwrap();
            let e = run(t.clone(), bad).await.unwrap_err();
            assert_eq!(e.kind, "input", "{bad}: {}", e.message);
            assert_eq!(run(t.clone(), "select 1").await.unwrap_err().message, "This transaction has already ended.", "{bad}");
            assert_eq!(scalar(&mut root2, &count("user-refused")).await, 0, "{bad}");
        }
        // The server's own error (a later statement) rolls back too.
        let t = open().await;
        run(t.clone(), "SET @u = 'user-failed', @dup = uuid()").await.unwrap();
        run(t.clone(), "insert into Containers (Id, UserId) values (@dup, @u)").await.unwrap();
        assert_eq!(run(t.clone(), "insert into Containers (Id, UserId) values (@dup, @u)").await.unwrap_err().kind, "db");
        assert_eq!(scalar(&mut root2, &count("user-failed")).await, 0);

        // Cancel mid-statement: the transaction rolls back and its connection is gone.
        let t = open().await;
        let pid = text(&run(t.clone(), "select connection_id()").await.unwrap().0.rows[0][0]);
        run(t.clone(), "SET @u = 'user-cancelled'").await.unwrap();
        run(t.clone(), "insert into Containers (Id, UserId) values (uuid(), @u)").await.unwrap();
        let slow = tokio::spawn(run(t.clone(), "select sleep(5), @u"));
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        assert!(reg.cancel("select sleep(5), @u", "cancelled").await);
        assert_eq!(slow.await.unwrap().unwrap_err().kind, "cancelled");
        assert_eq!(scalar(&mut root2, &count("user-cancelled")).await, 0);
        assert_eq!(scalar(&mut root2, &alive(pid)).await, 0);
        assert!(!txs.any());

        sess.close().await;
        for s in ["drop database vars_lab", "drop user vars_rw"] {
            root.execute(s).await.unwrap();
        }
    }

    /// A table is checked the first time the transaction changes it; after that the transaction's lock on it keeps
    /// anyone from adding a trigger. Reads keep their row cap between them; every other statement, and Loupe's own
    /// catalog reads, run without it. Isolated `m3_lab` database and `m3_rw` account, made as root and dropped at the end.
    #[tokio::test]
    #[ignore]
    async fn mysql_checks_each_table_once_and_caps_only_reads() {
        use super::Txs;
        use crate::db::{self, Registry};
        use sqlx::Executor;
        use std::sync::Arc;

        crate::history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
        let root_cfg = ConnConfig { engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, user: "root".into(), ssl: "prefer".into(), ..Default::default() };
        let mut root = MySqlConnection::connect_with(&db::my_options(&root_cfg, "mysql", "root-dev")).await.unwrap();
        let mut setup = vec![
            "drop database if exists m3_lab".to_string(),
            "create database m3_lab".into(),
            "create table m3_lab.t (id int primary key, v int) engine=InnoDB".into(),
            "create table m3_lab.t3 (id int primary key, v int) engine=InnoDB".into(),
            "drop user if exists m3_wo".into(),
            "create table m3_lab.t2 (id int primary key, v int) engine=InnoDB".into(),
            "insert into m3_lab.t values (1,1),(2,2),(3,3),(4,4),(5,5),(6,6),(7,7),(8,8),(9,9),(10,10)".into(),
            "drop user if exists m3_rw".into(),
            "create user m3_rw identified by 'm3-rw'".into(),
            "grant select, insert, update, delete, trigger, execute on m3_lab.* to m3_rw".into(),
        ];
        // More functions than a read's cap: f12 is past it in the catalog.
        setup.extend((1..=12).map(|i| format!("create function m3_lab.f{i:02}() returns int deterministic return {i}")));
        for s in &setup {
            root.execute(s.as_str()).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let cfg = ConnConfig { id: "t-m3".into(), name: "t-m3".into(), engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, database: "m3_lab".into(), user: "m3_rw".into(), ssl: "prefer".into(), environment: Some("local".into()), ..Default::default() };
        let sess = Arc::new(db::open(&cfg, "m3_lab", "m3-rw", 1).await.unwrap());
        let app = tauri::test::mock_app();
        let (h, txs, reg) = (app.handle().clone(), Txs::default(), Registry::default());
        let t = txs.open(&h, &cfg, sess.clone(), "m3-rw", 60_000).await.unwrap().tx_id;
        let run = |sql: &'static str, cap: usize| {
            let (h, txs, reg, t) = (h.clone(), txs.clone(), reg.clone(), t.clone());
            async move { txs.exec(&h, &reg, &t, sql, sql, 10_000, cap, None).await.map(|(e, ..)| e) }
        };

        // Reads in a row, each under its own cap.
        let e = run("select id from t order by id", 3).await.unwrap();
        assert_eq!((e.rows.len(), e.truncated), (3, true));
        let e = run("select id from t order by id", 5).await.unwrap();
        assert_eq!((e.rows.len(), e.truncated), (5, true));
        // A write after a capped read copies every row, and any statement but a capped read runs without the cap.
        assert_eq!(run("insert into t2 select id, v from t", 3).await.unwrap().affected, 10);
        run("set @l = @@session.sql_select_limit", 3).await.unwrap();
        assert_eq!(run("select cast(@l as char)", 3).await.unwrap().rows[0][0], serde_json::json!("18446744073709551615"));
        let e = run("select id from t2", 4).await.unwrap();
        assert_eq!((e.rows.len(), e.truncated), (4, true));
        // A read after a capped read that calls a function: the catalog is read whole, and f12 is found.
        let e = run("select f12()", 3).await.unwrap_err();
        assert!(e.message.contains("stored function m3_lab.f12"), "{}", e.message);

        // The first change to t is checked; while the transaction lasts no trigger can be added to t.
        let t = txs.open(&h, &cfg, sess.clone(), "m3-rw", 60_000).await.unwrap().tx_id;
        let run = |sql: &'static str| {
            let (h, txs, reg, t) = (h.clone(), txs.clone(), reg.clone(), t.clone());
            async move { txs.exec(&h, &reg, &t, sql, sql, 10_000, 100, None).await.map(|(e, ..)| e) }
        };
        assert_eq!(run("update t set v = v + 1 where id = 1").await.unwrap().affected, 1);
        root.execute("set session lock_wait_timeout = 2").await.unwrap();
        let e = root.execute("create trigger m3_lab.tg before update on m3_lab.t for each row set new.v = new.v").await.unwrap_err();
        assert!(e.to_string().contains("Lock wait timeout"), "{e}");
        // Checked once: with TRIGGER taken away (MySQL would hide t's triggers now), t's next change runs, as nothing can
        // have changed t meanwhile; t2, which this transaction has not changed, is checked and refused.
        root.execute("revoke trigger on m3_lab.* from m3_rw").await.unwrap();
        assert_eq!(run("update t set v = v + 1 where id = 2").await.unwrap().affected, 1);
        let e = run("update t2 set v = 0 where id = 1").await.unwrap_err();
        assert!(e.message.contains("Cannot check m3_lab.t2 for triggers"), "{}", e.message);
        root.execute("grant trigger on m3_lab.* to m3_rw").await.unwrap();
        // Once it ends, the trigger can be added, and the next transaction's first change sees it.
        root.execute("create trigger m3_lab.tg before update on m3_lab.t for each row set new.v = new.v").await.unwrap();
        let t2 = txs.open(&h, &cfg, sess.clone(), "m3-rw", 60_000).await.unwrap().tx_id;
        let e = txs.exec(&h, &reg, &t2, "update t set v = 0 where id = 3", "u", 10_000, 100, None).await.unwrap_err();
        assert!(e.message.contains("has the trigger tg"), "{}", e.message);

        // Checked before it ran: the check itself locks the table, so a trigger cannot slip in between the check and the
        // change. While the transaction lasts nobody can add one; after it, they can.
        let mut c = MySqlConnection::connect_with(&db::my_options(&cfg, "m3_lab", "m3-rw")).await.unwrap();
        c.execute("START TRANSACTION READ WRITE").await.unwrap();
        super::my_guard(&mut c, "update t3 set v = 1", true, Some("m3_lab"), None).await.unwrap();
        let e = root.execute("create trigger m3_lab.tg3 before update on m3_lab.t3 for each row set new.v = new.v").await.unwrap_err();
        assert!(e.to_string().contains("Lock wait timeout"), "{e}");
        c.execute("ROLLBACK").await.unwrap();
        root.execute("create trigger m3_lab.tg3 before update on m3_lab.t3 for each row set new.v = new.v").await.unwrap();
        // An account that may change a table but not read it cannot lock it first, so its change is refused.
        root.execute("create user m3_wo identified by 'm3-wo'").await.unwrap();
        root.execute("grant update, trigger on m3_lab.t2 to m3_wo").await.unwrap();
        let wo = ConnConfig { user: "m3_wo".into(), ..cfg.clone() };
        let mut c = MySqlConnection::connect_with(&db::my_options(&wo, "m3_lab", "m3-wo")).await.unwrap();
        c.execute("START TRANSACTION READ WRITE").await.unwrap();
        let e = super::my_guard(&mut c, "update t2 set v = 1", true, Some("m3_lab"), None).await.unwrap_err();
        assert!(e.message.contains("Loupe needs to read m3_lab.t2"), "{}", e.message);
        // A table it has no privilege on at all still reads as missing or hidden.
        let e = super::my_guard(&mut c, "update t3 set v = 1", true, Some("m3_lab"), None).await.unwrap_err();
        assert!(e.message.contains("does not exist, or this account has no privileges on it"), "{}", e.message);
        drop(c);

        sess.close().await;
        for s in ["drop database m3_lab", "drop user m3_rw", "drop user m3_wo"] {
            root.execute(s).await.unwrap();
        }
    }

    /// The transaction's session takes the database's utf8mb4 collation, so `WHERE col = @var` works whatever the
    /// database's default is; a database that is not utf8mb4 keeps the driver's and still compares. Isolated
    /// `coll_lab_*` databases, made and dropped as root.
    #[tokio::test]
    #[ignore]
    async fn mysql_user_variables_compare_in_every_database_collation() {
        use super::{Admit, Txs};
        use crate::db::{self, Registry};
        use serde_json::{json, Value};
        use sqlx::Executor;
        use std::sync::Arc;

        crate::history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
        let cfg = |db: &str| ConnConfig { id: format!("t-{db}"), name: db.into(), engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, database: db.into(), user: "root".into(), ssl: "prefer".into(), environment: Some("local".into()), ..Default::default() };
        let mut root = MySqlConnection::connect_with(&db::my_options(&cfg("mysql"), "mysql", "root-dev")).await.unwrap();
        let app = tauri::test::mock_app();
        let (h, txs, reg) = (app.handle().clone(), Txs::default(), Registry::default());
        for (i, (charset, coll)) in [("utf8mb4", "utf8mb4_0900_ai_ci"), ("utf8mb4", "utf8mb4_unicode_ci"), ("utf8mb4", "utf8mb4_general_ci"), ("utf8mb4", "utf8mb4_bin"), ("utf8mb4", "utf8mb4_0900_bin"), ("utf8mb4", "utf8mb4_0900_as_cs"), ("latin1", "latin1_swedish_ci")].into_iter().enumerate() {
            let name = format!("coll_lab_{i}");
            for s in [format!("drop database if exists {name}"), format!("create database {name} character set {charset} collate {coll}"), format!("create table {name}.t (v varchar(40) not null) engine=InnoDB")] {
                root.execute(s.as_str()).await.unwrap_or_else(|e| panic!("{s}: {e}"));
            }
            let c = cfg(&name);
            let sess = Arc::new(db::open(&c, &name, "root-dev", 1).await.unwrap());
            let t = txs.open(&h, &c, sess.clone(), "root-dev", 60_000).await.unwrap().tx_id;
            let run = |sql: &'static str| {
                let (h, txs, reg, t) = (h.clone(), txs.clone(), reg.clone(), t.clone());
                async move { txs.exec(&h, &reg, &t, sql, sql, 10_000, 100, None).await.map(|(e, _, _, k, _)| (e, k)).unwrap_or_else(|e| panic!("{coll}: {sql}: {}", e.message)) }
            };
            let session: Value = run("select @@collation_connection").await.0.rows[0][0].clone();
            // A _bin or non-utf8mb4 database keeps the driver's collation: MySQL compares _bin against it by _bin.
            let want = if charset == "utf8mb4" && !coll.ends_with("_bin") { json!(coll) } else { json!("utf8mb4_unicode_ci") };
            assert_eq!(session, want, "{coll}");
            assert_eq!(run("SET @u = 'Ünïcode-1', @l = 'ünïcode-1'").await.1, Admit::Vars);
            run("insert into t (v) values (@u)").await;
            let n = |e: &crate::db::Exec, k: usize| e.rows[0][k].to_string().trim_matches('"').to_string();
            let (e, _) = run("select count(*), sum(v = @l) from t where v = @u").await;
            // The column's collation decides: a case-insensitive one matches the lower-case value too.
            let ci = coll.ends_with("_ci");
            assert_eq!((n(&e, 0).as_str(), n(&e, 1).as_str()), ("1", if ci { "1" } else { "0" }), "{coll}");
            txs.rollback(&h, &t, "user").await.unwrap();
            sess.close().await;
            root.execute(format!("drop database {name}").as_str()).await.unwrap();
        }
    }

    /// Columns whose collation is not the database's: a plain @var meets MySQL's own "Illegal mix of collations"
    /// error, and `_charset'…' COLLATE name` gives the variable the column's collation, compared exactly as MySQL does.
    /// Introducer and collation are checked against the server's catalog before the SET is sent. Isolated `coll_mix`.
    #[tokio::test]
    #[ignore]
    async fn mysql_collated_user_variables_match_columns_of_another_collation() {
        use super::Txs;
        use crate::db::{self, Registry};
        use serde_json::json;
        use sqlx::Executor;
        use std::sync::Arc;

        crate::history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
        let cfg = |db: &str| ConnConfig { id: format!("t-{db}"), name: db.into(), engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, database: db.into(), user: "root".into(), ssl: "prefer".into(), environment: Some("local".into()), ..Default::default() };
        let mut root = MySqlConnection::connect_with(&db::my_options(&cfg("mysql"), "mysql", "root-dev")).await.unwrap();
        for s in [
            "drop database if exists coll_mix",
            "create database coll_mix character set utf8mb4 collate utf8mb4_0900_ai_ci",
            "create table coll_mix.t (a varchar(20) collate utf8mb4_unicode_ci, b varchar(20) collate utf8mb4_general_ci, c varchar(20) character set latin1 collate latin1_swedish_ci, d varchar(20) collate utf8mb4_bin) engine=InnoDB",
            "insert into coll_mix.t values ('Abc', 'Abc', 'Abc', 'Abc')",
        ] {
            root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let c = cfg("coll_mix");
        let sess = Arc::new(db::open(&c, "coll_mix", "root-dev", 1).await.unwrap());
        let app = tauri::test::mock_app();
        let (h, txs, reg) = (app.handle().clone(), Txs::default(), Registry::default());
        let open = || async { txs.open(&h, &c, sess.clone(), "root-dev", 60_000).await.unwrap().tx_id };
        let run = |t: String, sql: &'static str| {
            let (h, txs, reg) = (h.clone(), txs.clone(), reg.clone());
            async move { txs.exec(&h, &reg, &t, sql, sql, 10_000, 100, None).await.map(|(e, ..)| e.rows.into_iter().next().unwrap_or_default()) }
        };
        let ok = |r: crate::error::Res<Vec<serde_json::Value>>| r.unwrap_or_else(|e| panic!("{}", e.message));

        // Without COLLATE: the variable has the connection's collation, and MySQL refuses the mix (the transaction ends).
        let t = open().await;
        ok(run(t.clone(), "SET @plain = 'abc'").await);
        assert_eq!(run(t.clone(), "select count(*) from t where a = @plain").await.unwrap_err().code.as_deref(), Some("1267"));

        // With it, each column is matched under its own collation; nothing else about the session changed.
        let t = open().await;
        assert_eq!(ok(run(t.clone(), "select @@collation_connection").await), [json!("utf8mb4_0900_ai_ci")]);
        ok(run(t.clone(), "SET @u = _utf8mb4'abc' COLLATE utf8mb4_unicode_ci, @g = 'abc' COLLATE utf8mb4_general_ci, @l = _latin1'abc' COLLATE latin1_swedish_ci").await);
        ok(run(t.clone(), "SET @bin = 'abc' COLLATE utf8mb4_bin, @BIN2 = _utf8mb4'Abc' COLLATE utf8mb4_bin, @alias = _utf8'abc' COLLATE utf8mb3_general_ci").await);
        assert_eq!(ok(run(t.clone(), "select collation(@u), coercibility(@u), collation(@l)").await), [json!("utf8mb4_unicode_ci"), json!(2), json!("latin1_swedish_ci")]);
        assert_eq!(
            ok(run(t.clone(), "select (select count(*) from t where a = @u), (select count(*) from t where b = @g), (select count(*) from t where c = @l), (select count(*) from t where d = @bin), (select count(*) from t where d = @BIN2), @@collation_connection").await),
            [json!(1), json!(1), json!(1), json!(0), json!(1), json!("utf8mb4_0900_ai_ci")]
        );
        // Two different case-insensitive collations still do not mix: MySQL's error, not Loupe's.
        assert_eq!(run(t.clone(), "select count(*) from t where b = @u").await.unwrap_err().code.as_deref(), Some("1267"));

        // Checked before sending; the transaction is refused and rolled back.
        for (sql, why) in [
            ("SET @x = _utf8mb4'x' COLLATE latin1_swedish_ci", "is a collation of latin1, but the string is utf8mb4 (its introducer)"),
            ("SET @x = 'x' COLLATE latin1_swedish_ci", "the connection's character set"),
            ("SET @x = _nope'x'", "_nope is not a character set"),
            ("SET @x = 'x' COLLATE nope_ci", "nope_ci is not a collation"),
        ] {
            let t = open().await;
            let e = run(t.clone(), sql).await.unwrap_err();
            assert!(e.kind == "input" && e.message.contains(why), "{sql}: {}", e.message);
            assert_eq!(run(t, "select 1").await.unwrap_err().message, "This transaction has already ended.");
        }
        assert!(!txs.any());

        // Never on the shared pool: refused before sending, and the pooled connection has no @u.
        let e = db::query(&sess, &reg, "SET @u = _utf8mb4'abc' COLLATE utf8mb4_unicode_ci", "q", 10_000, 10, "query", None).await.unwrap_err();
        assert!(e.message.contains("changes the session"), "{}", e.message);
        assert_eq!(db::execute(&sess, &reg, "select @u, @plain", "q", 10_000, 10, "query").await.unwrap().rows[0], [json!(null), json!(null)]);
        sess.close().await;
        root.execute("drop database coll_mix").await.unwrap();
    }

    /// PostgreSQL temporary tables through the whole Write Mode path (Txs, a mock app handle for its events), on an
    /// isolated `temp_lab` database and `temp_rw` account made as postgres and dropped at the end.
    #[tokio::test]
    #[ignore]
    async fn postgres_temp_tables_live_and_die_with_the_transaction() {
        use super::{admit, script, Admit, Boundary, Txs};
        use crate::db::{self, Registry};
        use serde_json::Value;
        use sqlx::{Executor, PgConnection};
        use std::sync::Arc;

        crate::history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
        let admin_url = |db: &str| format!("postgres://postgres:postgres-dev@127.0.0.1:55442/{db}?sslmode=require&application_name=temp-lab-admin");
        let mut root = PgConnection::connect(&admin_url("assessments")).await.unwrap();
        for s in ["drop database if exists temp_lab with (force)", "drop role if exists temp_rw", "create role temp_rw login password 'temp-rw'", "create database temp_lab"] {
            root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let mut lab = PgConnection::connect(&admin_url("temp_lab")).await.unwrap();
        for s in [
            "create table clubs (id int primary key, owner_email text not null, status text not null)",
            "insert into clubs values (1, 'example@example.com', 'PENDING'), (2, 'other@example.com', 'PENDING'), (3, 'example@example.com', 'PENDING')",
            "create type mood as enum ('ok', 'not ok')",
            "grant select, insert, update, delete on clubs to temp_rw",
        ] {
            lab.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let scalar = |sql: &'static str| {
            let url = admin_url("temp_lab");
            async move {
                let mut c = PgConnection::connect(&url).await.unwrap();
                let v: i64 = sqlx::query_scalar(sql).fetch_one(&mut c).await.unwrap();
                v
            }
        };
        let approved = || scalar("select count(*) from clubs where status = 'APPROVED'");
        // Temporary tables of any session are rows of pg_class; another session sees committed ones only.
        let temps = || scalar("select count(*) from pg_class where relpersistence = 't' and relname in ('invite_emails', 'scratch', 'Clubs')");
        let alive = |pid: String| async move {
            let mut c = PgConnection::connect(&admin_url("temp_lab")).await.unwrap();
            sqlx::query_scalar::<_, i64>("select count(*) from pg_stat_activity where pid = $1::int").bind(pid).fetch_one(&mut c).await.unwrap()
        };

        for env in ["local", "production"] {
            lab.execute("update clubs set status = 'PENDING'").await.unwrap();
            let cfg = ConnConfig { id: format!("t-temp-{env}"), name: format!("temp {env}"), engine: "postgres".into(), host: "127.0.0.1".into(), port: 55442, database: "temp_lab".into(), user: "temp_rw".into(), ssl: "require".into(), environment: Some(env.into()), ..Default::default() };
            let sess = Arc::new(db::open(&cfg, "temp_lab", "temp-rw", 2).await.unwrap());
            let app = tauri::test::mock_app();
            let (h, txs, reg) = (app.handle().clone(), Txs::default(), Registry::default());
            let open = || async { txs.open(&h, &cfg, sess.clone(), "temp-rw", 60_000).await.unwrap().tx_id };
            let run = |tx: String, sql: &'static str| {
                let (h, txs, reg) = (h.clone(), txs.clone(), reg.clone());
                async move { txs.exec(&h, &reg, &tx, sql, sql, 10_000, 1000, None).await.map(|(e, _, _, k, _)| (e, k)) }
            };
            let text = |v: &Value| v.as_str().map_or_else(|| v.to_string(), str::to_string);
            let ended = move |tx: String| async move { run(tx, "select 1").await.unwrap_err().message == "This transaction has already ended." };

            // The complete script: its BEGIN and COMMIT are Loupe's, the rest runs on the transaction's connection.
            let sqls = [
                "BEGIN",
                "CREATE TEMP TABLE invite_emails (email text)\nON COMMIT DROP",
                "INSERT INTO invite_emails (email)\nVALUES ('example@example.com')",
                "SELECT COUNT(*) FROM invite_emails",
                "UPDATE clubs\nSET status = 'APPROVED'\nWHERE owner_email IN (\n    SELECT email FROM invite_emails\n)",
                "COMMIT",
            ];
            let judged = script("postgres", &sqls.map(String::from), None);
            assert_eq!(judged[0], Some(Ok(Boundary::Begin)));
            assert_eq!(judged[5], Some(Ok(Boundary::Commit)));
            assert!(judged[1..5].iter().all(Option::is_none), "{judged:?}");
            assert_eq!(sqls[1..5].iter().map(|s| admit("postgres", s).unwrap()).collect::<Vec<_>>(), [Admit::Temp, Admit::Write, Admit::Read, Admit::Write]);
            let t = open().await;
            let pid = text(&run(t.clone(), "select pg_backend_pid()").await.unwrap().0.rows[0][0]);
            let (e, k) = run(t.clone(), sqls[1]).await.unwrap();
            assert_eq!((k, e.affected, e.columns.len()), (Admit::Temp, 0, 0));
            assert_eq!(run(t.clone(), sqls[2]).await.unwrap().0.affected, 1);
            assert_eq!(text(&run(t.clone(), sqls[3]).await.unwrap().0.rows[0][0]), "1");
            let (e, k) = run(t.clone(), sqls[4]).await.unwrap();
            assert_eq!((k, e.affected), (Admit::Write, 2));
            // Uncommitted: nobody else sees the change or the table, and the shared read-only pool cannot reach it.
            assert_eq!((approved().await, temps().await), (0, 0));
            assert_eq!(db::execute(&sess, &reg, "select count(*) from invite_emails", "ro", 10_000, 10, "query").await.unwrap_err().code.as_deref(), Some("42P01"));
            let e = db::query(&sess, &reg, "create temp table invite_emails (email text)", "ro", 10_000, 10, "query", None).await.unwrap_err();
            assert!(e.kind == "input" && e.message.contains("belongs to the session"), "{}", e.message);
            assert_eq!(txs.commit(&h, &t).await.unwrap().outcome, "committed", "{env}");
            assert_eq!((approved().await, temps().await, alive(pid).await), (2, 0, 0), "{env}");

            // INSERT, SELECT, UPDATE, DELETE on the temporary table, then Roll Back: nothing stays.
            lab.execute("update clubs set status = 'PENDING'").await.unwrap();
            let t = open().await;
            let pid = text(&run(t.clone(), "select pg_backend_pid()").await.unwrap().0.rows[0][0]);
            assert_eq!(run(t.clone(), "create temporary table scratch (id int primary key, email text not null default 'x', n numeric(6, 2) default 0)").await.unwrap().1, Admit::Temp);
            assert_eq!(run(t.clone(), "insert into scratch (id, email) values (1, 'example@example.com'), (2, 'other@example.com'), (3, 'gone@example.com')").await.unwrap().0.affected, 3);
            assert_eq!(run(t.clone(), "update scratch set n = 1.5 where id < 3").await.unwrap().0.affected, 2);
            assert_eq!(run(t.clone(), "delete from scratch where id = 3").await.unwrap().0.affected, 1);
            let (e, k) = run(t.clone(), "select email, n from scratch order by id").await.unwrap();
            assert_eq!((k, e.rows.len(), text(&e.rows[1][1])), (Admit::Read, 2, "1.50".into()));
            assert_eq!(run(t.clone(), "update clubs t set status = 'APPROVED' from scratch s where s.email = t.owner_email").await.unwrap().0.affected, 3);
            assert_eq!(run(t.clone(), "delete from clubs where owner_email in (select email from scratch where id = 2)").await.unwrap().0.affected, 1);
            txs.rollback(&h, &t, "user").await.unwrap().unwrap();
            assert_eq!((approved().await, scalar("select count(*) from clubs").await, temps().await, alive(pid).await), (0, 3, 0, 0));

            // Without ON COMMIT DROP the table goes too: Commit closes the transaction's connection.
            let t = open().await;
            run(t.clone(), "create temp table scratch (email text)").await.unwrap();
            run(t.clone(), "insert into scratch values ('x')").await.unwrap();
            assert_eq!(txs.commit(&h, &t).await.unwrap().outcome, "committed");
            // The server drops a session's temporary tables as its backend exits, just after the connection closes.
            let mut left = temps().await;
            for _ in 0..50 {
                if left == 0 {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                left = temps().await;
            }
            assert_eq!(left, 0);

            // A fresh transaction starts with no temporary tables.
            let t = open().await;
            assert_eq!(run(t.clone(), "select count(*) from scratch").await.unwrap_err().code.as_deref(), Some("42P01"));
            assert!(ended(t).await);

            // Names taken on the search path are refused before anything is sent, and the transaction rolls back.
            for (sql, why) in [
                ("create temp table clubs (id int)", "would hide the table public.clubs"),
                ("create temp table CLUBS (id int) on commit drop", "would hide the table public.clubs"),
                ("create temp table pg_temp.clubs (id int)", "would hide the table public.clubs"),
                ("create temp table mood (id int)", "would hide the type public.mood"),
                ("create temp table pg_class (id int)", "would hide the table pg_catalog.pg_class"),
                ("create temp table pg_stat_activity (id int)", "would hide the view pg_catalog.pg_stat_activity"),
            ] {
                let t = open().await;
                run(t.clone(), "update clubs set status = 'APPROVED' where id = 1").await.unwrap();
                let e = run(t.clone(), sql).await.unwrap_err();
                assert!(e.kind == "input" && e.message.contains(why), "{sql}: {}", e.message);
                assert!(ended(t).await, "{sql}");
                assert_eq!(approved().await, 0, "{sql}");
            }
            // A quoted name is another name: "Clubs" hides nothing.
            let t = open().await;
            run(t.clone(), "create temp table \"Clubs\" (id int)").await.unwrap();
            run(t.clone(), "insert into \"Clubs\" values (1)").await.unwrap();
            assert_eq!(text(&run(t.clone(), "select (select count(*) from clubs) * 10 + (select count(*) from \"Clubs\")").await.unwrap().0.rows[0][0]), "31");
            // The same temporary table twice: IF NOT EXISTS keeps the first, otherwise the server refuses and all rolls back.
            run(t.clone(), "create temp table if not exists \"Clubs\" (other text)").await.unwrap();
            run(t.clone(), "update clubs set status = 'APPROVED' where id = 2").await.unwrap();
            assert_eq!(run(t.clone(), "create temp table \"Clubs\" (id int)").await.unwrap_err().code.as_deref(), Some("42P07"));
            assert!(ended(t).await);
            assert_eq!((approved().await, temps().await), (0, 0));

            // What the temporary-table subset leaves out stays refused, before anything is sent (permanent schema changes
            // run in the transaction: postgres_schema_changes_and_settings_in_a_transaction).
            for sql in ["create temp table x as select * from clubs", "create temp table x (id int references clubs (id))", "create temp view v as select 1"] {
                let t = open().await;
                run(t.clone(), "update clubs set status = 'APPROVED' where id = 1").await.unwrap();
                assert_eq!(run(t.clone(), sql).await.unwrap_err().kind, "input", "{sql}");
                assert!(ended(t).await, "{sql}");
                assert_eq!(approved().await, 0, "{sql}");
            }
            assert_eq!(scalar("select count(*) from pg_class where relname in ('perm', 'x', 'v')").await, 0);

            // A failure midway (NOT NULL) rolls back everything before it, the temporary table included.
            let t = open().await;
            run(t.clone(), "create temp table invite_emails (email text) on commit drop").await.unwrap();
            run(t.clone(), "insert into invite_emails values ('example@example.com')").await.unwrap();
            run(t.clone(), "update clubs set status = 'APPROVED' where owner_email in (select email from invite_emails)").await.unwrap();
            assert_eq!(run(t.clone(), "update clubs set status = null where owner_email in (select email from invite_emails)").await.unwrap_err().code.as_deref(), Some("23502"));
            assert!(ended(t).await);
            assert_eq!((approved().await, temps().await), (0, 0));

            // Cancel mid-statement: rolled back, connection gone.
            let t = open().await;
            let pid = text(&run(t.clone(), "select pg_backend_pid()").await.unwrap().0.rows[0][0]);
            run(t.clone(), "create temp table invite_emails (email text) on commit drop").await.unwrap();
            run(t.clone(), "insert into invite_emails values ('example@example.com')").await.unwrap();
            run(t.clone(), "update clubs set status = 'APPROVED' where owner_email in (select email from invite_emails)").await.unwrap();
            let slow = tokio::spawn(run(t.clone(), "select pg_sleep(5), email from invite_emails"));
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            assert!(reg.cancel("select pg_sleep(5), email from invite_emails", "cancelled").await);
            assert_eq!(slow.await.unwrap().unwrap_err().kind, "cancelled");
            assert_eq!((approved().await, temps().await, alive(pid).await), (0, 0, 0));

            // The connection lost: the server rolls back, and the transaction is over.
            let t = open().await;
            let pid = text(&run(t.clone(), "select pg_backend_pid()").await.unwrap().0.rows[0][0]);
            run(t.clone(), "create temp table invite_emails (email text) on commit drop").await.unwrap();
            run(t.clone(), "update clubs set status = 'APPROVED' where id = 1").await.unwrap();
            sqlx::query("select pg_terminate_backend($1::int)").bind(&pid).execute(&mut lab).await.unwrap();
            let e = run(t.clone(), "select count(*) from invite_emails").await.unwrap_err();
            assert!(matches!(e.kind, "connection" | "db"), "{}: {}", e.kind, e.message);
            assert!(ended(t).await);
            assert_eq!((approved().await, temps().await), (0, 0));

            assert!(!txs.any());
            sess.close().await;
        }
        drop(lab);
        for s in ["drop database temp_lab with (force)", "drop role temp_rw"] {
            root.execute(s).await.unwrap();
        }
    }

    /// Whose rows each count is, read on the transaction's own connection: temporary and permanent tables of the same
    /// name in different schemas, schema-qualified names, aliases, several temporary tables, a WITH (unknown), and what
    /// a count leaves out (triggers, cascades, functions). Isolated `count_lab` database and `count_rw` account.
    #[tokio::test]
    #[ignore]
    async fn postgres_counts_tell_temporary_rows_from_persistent() {
        use super::{Kept, Txs};
        use crate::db::{self, Registry};
        use sqlx::{Executor, PgConnection};
        use std::sync::Arc;

        crate::history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
        let admin_url = |db: &str| format!("postgres://postgres:postgres-dev@127.0.0.1:55442/{db}?sslmode=require&application_name=count-lab-admin");
        let mut root = PgConnection::connect(&admin_url("assessments")).await.unwrap();
        for s in ["drop database if exists count_lab with (force)", "drop role if exists count_rw", "create role count_rw login password 'count-rw'", "create database count_lab"] {
            root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let mut lab = PgConnection::connect(&admin_url("count_lab")).await.unwrap();
        for s in [
            "create table clubs (id int primary key, owner_email text not null, status text not null)",
            "insert into clubs values (1, 'example@example.com', 'PENDING'), (2, 'other@example.com', 'PENDING'), (3, 'nobody@example.com', 'PENDING')",
            // Off the search path: a permanent table with the temporary table's name.
            "create schema archive",
            "create table archive.invite_emails (email text)",
            "create table audit_log (note text)",
            "create table audited (id int primary key, n int)",
            "insert into audited values (1, 0)",
            "create function audit() returns trigger language plpgsql as $$ begin insert into audit_log values ('changed'); return new; end $$",
            "create trigger audited_log after update on audited for each row execute function audit()",
            "create table parent (id int primary key)",
            "create table child (id int primary key, parent_id int references parent on delete cascade)",
            "insert into parent values (1), (2)",
            "insert into child values (10, 1), (11, 1)",
            "create function bump() returns int language sql as $$ select 1 $$",
            "grant usage on schema archive to count_rw",
            "grant select, insert, update, delete on all tables in schema public, archive to count_rw",
        ] {
            lab.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let cfg = ConnConfig { id: "t-count".into(), name: "count".into(), engine: "postgres".into(), host: "127.0.0.1".into(), port: 55442, database: "count_lab".into(), user: "count_rw".into(), ssl: "require".into(), environment: Some("production".into()), ..Default::default() };
        let sess = Arc::new(db::open(&cfg, "count_lab", "count-rw", 2).await.unwrap());
        let app = tauri::test::mock_app();
        let (h, txs, reg) = (app.handle().clone(), Txs::default(), Registry::default());
        let t = txs.open(&h, &cfg, sess.clone(), "count-rw", 60_000).await.unwrap().tx_id;
        // (rows the statement reports, whose they are, whether it may change rows it does not count)
        let run = |sql: &'static str| {
            let (h, txs, reg, t) = (h.clone(), txs.clone(), reg.clone(), t.clone());
            async move {
                let (e, _, _, _, a) = txs.exec(&h, &reg, &t, sql, sql, 10_000, 1000, None).await.unwrap_or_else(|e| panic!("{sql}: {}", e.message));
                (if a.target.is_some() { e.affected } else { 0 }, a.target, a.beyond.is_some())
            }
        };
        let (p, tmp, unk) = (Some(Kept::Persistent), Some(Kept::Temporary), Some(Kept::Unknown));
        let (mut persistent, mut temporary) = (0, 0);
        for (sql, want) in [
            ("create temp table invite_emails (email text) on commit drop", (0, None, false)),
            ("create temp table seen (id int primary key, note text)", (0, None, false)),
            ("insert into invite_emails select 'u' || g || '@example.org' from generate_series(1, 170) g", (170, tmp, false)),
            ("INSERT INTO invite_emails (email) VALUES ('example@example.com'), ('other@example.com')", (2, tmp, false)),
            ("select count(*) from invite_emails", (0, None, false)),
            ("UPDATE clubs SET status = 'APPROVED' WHERE owner_email IN (SELECT email FROM invite_emails)", (2, p, false)),
            // Schema-qualified: the permanent table off the search path, the temporary one by pg_temp, quoted names.
            ("insert into archive.invite_emails values ('kept')", (1, p, false)),
            ("insert into \"archive\".\"invite_emails\" values ('kept')", (1, p, false)),
            ("insert into pg_temp.invite_emails values ('temp')", (1, tmp, false)),
            ("update \"public\".clubs set status = status where id = 3", (1, p, false)),
            ("update only public.clubs set status = status where id = 3", (1, p, false)),
            // Aliases, joins and upserts: the target is what is named after INSERT INTO, UPDATE or DELETE FROM.
            ("update clubs as t set status = 'SEEN' from invite_emails a where a.email = t.owner_email", (2, p, false)),
            ("insert into seen as s (id, note) values (1, 'a'), (2, 'b') on conflict (id) do update set note = s.note", (2, tmp, false)),
            ("insert into seen as s (id, note) values (1, 'c') on conflict (id) do update set note = excluded.note", (1, tmp, false)),
            ("delete from invite_emails e using clubs t where e.email = t.owner_email", (2, tmp, false)),
            ("delete from seen where id = 2", (1, tmp, false)),
            // A WITH may write in its CTEs: unknown, counted as persistent.
            ("with s as (select email from invite_emails limit 3) insert into invite_emails select email from s", (3, unk, false)),
            // What a count leaves out: a trigger, a cascade, a function from outside pg_catalog.
            ("update audited set n = n + 1", (1, p, true)),
            ("delete from parent where id = 1", (1, p, true)),
            ("insert into parent values (3)", (1, p, false)),
            ("insert into invite_emails select bump()::text", (1, tmp, true)),
            ("insert into invite_emails select lower('X')", (1, tmp, false)),
            ("select bump()", (0, None, true)),
        ] {
            let got = run(sql).await;
            assert_eq!(got, want, "{sql}");
            match got.1 {
                Some(Kept::Temporary) => temporary += got.0,
                Some(_) => persistent += got.0,
                None => {}
            }
        }
        assert_eq!((persistent, temporary), (14, 181));
        // Outside the transaction nothing has changed yet (the cascade's deletes included).
        assert_eq!(sqlx::query_scalar::<_, i64>("select count(*) from child").fetch_one(&mut lab).await.unwrap(), 2);
        // Roll Back: nothing kept anywhere.
        txs.rollback(&h, &t, "user").await.unwrap().unwrap();
        let q = |sql: &'static str| sqlx::query_scalar::<_, i64>(sql);
        assert_eq!(q("select count(*) from clubs where status <> 'PENDING'").fetch_one(&mut lab).await.unwrap(), 0);
        assert_eq!(q("select count(*) from archive.invite_emails").fetch_one(&mut lab).await.unwrap(), 0);
        assert_eq!(q("select count(*) from audit_log").fetch_one(&mut lab).await.unwrap(), 0);
        assert_eq!(q("select count(*) from child").fetch_one(&mut lab).await.unwrap(), 2);
        assert_eq!(q("select count(*) from pg_class where relpersistence = 't' and relname in ('invite_emails', 'seen')").fetch_one(&mut lab).await.unwrap(), 0);
        assert!(!txs.any());
        sess.close().await;
        drop(lab);
        for s in ["drop database count_lab with (force)", "drop role count_rw"] {
            root.execute(s).await.unwrap();
        }
    }

    /// MySQL foreign-key actions that can change rows a count leaves out, read before each write on the transaction's
    /// connection. Isolated `impact_lab` / `impact_other` databases; `impact_all` holds a global SELECT (the catalog
    /// shows it every foreign key), `impact_db` only database grants (it cannot see `impact_other`).
    #[tokio::test]
    #[ignore]
    async fn mysql_counts_say_when_foreign_keys_change_more_rows() {
        use super::Txs;
        use crate::db::{self, Registry};
        use sqlx::Executor;
        use std::sync::Arc;

        crate::history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
        let root_cfg = ConnConfig { engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, user: "root".into(), ssl: "prefer".into(), ..Default::default() };
        let mut root = MySqlConnection::connect_with(&db::my_options(&root_cfg, "mysql", "root-dev")).await.unwrap();
        for s in [
            "drop database if exists impact_other",
            "drop database if exists impact_lab",
            "create database impact_lab",
            "create database impact_other",
            "create table impact_lab.parent (id int primary key, code varchar(10) not null unique, note varchar(20)) engine=InnoDB",
            "create table impact_lab.child_cascade (id int primary key, parent_id int, foreign key (parent_id) references impact_lab.parent (id) on delete cascade) engine=InnoDB",
            "create table impact_lab.child_null (id int primary key, parent_id int, constraint null_fk foreign key (parent_id) references impact_lab.parent (id) on delete set null) engine=InnoDB",
            "create table impact_lab.child_upd (id int primary key, parent_code varchar(10), constraint upd_fk foreign key (parent_code) references impact_lab.parent (code) on update cascade on delete restrict) engine=InnoDB",
            "create table impact_lab.plain (id int primary key, n int, note varchar(20)) engine=InnoDB",
            "create table impact_lab.restrict_parent (id int primary key) engine=InnoDB",
            "create table impact_lab.restrict_child (id int primary key, parent_id int, foreign key (parent_id) references impact_lab.restrict_parent (id)) engine=InnoDB",
            "create table impact_lab.parent2 (id int primary key) engine=InnoDB",
            "create table impact_other.xref (id int primary key, parent_id int, constraint xref_fk foreign key (parent_id) references impact_lab.parent2 (id) on delete cascade) engine=InnoDB",
            "create table impact_lab.trig (id int primary key, n int) engine=InnoDB",
            "create trigger impact_lab.trig_audit after update on impact_lab.trig for each row insert into impact_lab.plain values (new.id + 1000, new.n, 'trigger')",
            "insert into impact_lab.parent values (1, 'a', null), (2, 'b', null), (3, 'c', null), (4, 'd', null)",
            "insert into impact_lab.child_cascade values (10, 1), (11, 1)",
            "insert into impact_lab.child_null values (20, 1)",
            "insert into impact_lab.child_upd values (30, 'b')",
            "insert into impact_lab.plain values (1, 0, 'x'), (2, 0, 'y')",
            "insert into impact_lab.restrict_parent values (1), (99)",
            "insert into impact_lab.restrict_child values (1, 1)",
            "insert into impact_lab.parent2 values (1)",
            "insert into impact_other.xref values (1, 1)",
            "insert into impact_lab.trig values (1, 0)",
            "drop user if exists impact_all, impact_db",
            "create user impact_all identified by 'impact', impact_db identified by 'impact'",
            "grant select on *.* to impact_all",
            "grant select, insert, update, delete, trigger on impact_lab.* to impact_all, impact_db",
        ] {
            root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let admin = &root_cfg;
        let count = move |sql: &'static str| async move {
            let mut c = MySqlConnection::connect_with(&db::my_options(admin, "mysql", "root-dev")).await.unwrap();
            sqlx::query_scalar::<_, i64>(sql).fetch_one(&mut c).await.unwrap()
        };
        let fixture = || async { (count("select cast(count(*) as signed) from impact_lab.child_cascade").await, count("select cast(count(*) as signed) from impact_lab.parent").await, count("select cast(count(*) as signed) from impact_lab.plain").await) };
        let before = fixture().await;

        for (user, env) in [("impact_all", "local"), ("impact_db", "production")] {
            let cfg = ConnConfig { id: format!("t-{user}"), name: user.into(), engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, database: "impact_lab".into(), user: user.into(), ssl: "prefer".into(), environment: Some(env.into()), ..Default::default() };
            let sess = Arc::new(db::open(&cfg, "impact_lab", "impact", 1).await.unwrap());
            let app = tauri::test::mock_app();
            let (h, txs, reg) = (app.handle().clone(), Txs::default(), Registry::default());
            let t = txs.open(&h, &cfg, sess.clone(), "impact", 60_000).await.unwrap().tx_id;
            let run = |sql: &'static str| {
                let (h, txs, reg, t) = (h.clone(), txs.clone(), reg.clone(), t.clone());
                async move { txs.exec(&h, &reg, &t, sql, sql, 10_000, 100, None).await.map(|(e, _, _, _, a)| (e.affected, a.beyond)) }
            };
            let all = user == "impact_all";
            // (statement, exact rows it reports, None when nothing else can change, else words the reason holds)
            let cases: Vec<(&'static str, u64, Option<&str>)> = if all {
                vec![
                    ("insert into plain values (3, 0, 'z')", 1, None),
                    ("update plain set n = n + 1 where id = 1", 1, None),
                    ("delete from plain where id = 3", 1, None),
                    ("delete from restrict_parent where id = 99", 1, None),
                    ("update parent set note = 'seen' where id in (1, 2)", 2, None),
                    ("update parent set id = 40 where id = 4", 1, None), // no ON UPDATE action on id
                    ("update parent p set p.code = 'bb' where p.id = 2", 1, Some("impact_lab.child_upd (upd_fk: ON UPDATE CASCADE)")),
                    ("insert into parent values (3, 'c', null) on duplicate key update code = 'cc'", 2, Some("ON UPDATE CASCADE")),
                    ("insert into parent values (3, 'c3', null) on duplicate key update note = 'n'", 2, None),
                    ("delete from parent where id = 1", 1, Some("impact_lab.child_null (null_fk: ON DELETE SET NULL)")),
                    ("replace into parent values (40, 'dd', null)", 2, Some("ON DELETE CASCADE")),
                    ("delete from parent2 where id = 1", 1, Some("impact_other.xref (xref_fk: ON DELETE CASCADE)")),
                ]
            } else {
                vec![
                    ("insert into plain values (3, 0, 'z')", 1, None),
                    ("update plain set note = 'seen' where id = 1", 1, None), // assigns no indexed column
                    ("update plain set id = 30 where id = 3", 1, Some("cannot be ruled out for impact_lab.plain")),
                    ("delete from plain where id = 30", 1, Some("cannot be ruled out for impact_lab.plain")),
                    ("delete from parent2 where id = 1", 1, Some("cannot be ruled out for impact_lab.parent2")),
                    ("delete from parent where id = 1", 1, Some("child_cascade (")),
                ]
            };
            for (sql, rows, why) in cases {
                let (affected, beyond) = run(sql).await.unwrap_or_else(|e| panic!("{user}: {sql}: {}", e.message));
                assert_eq!(affected, rows, "{user}: {sql}");
                match why {
                    None => assert_eq!(beyond, None, "{user}: {sql}"),
                    Some(w) => assert!(beyond.as_deref().is_some_and(|b| b.contains(w)), "{user}: {sql}: {beyond:?}"),
                }
            }
            // The cascades did happen inside the transaction; each count reported only its own table's rows.
            if all {
                assert_eq!(run("delete from child_cascade where parent_id = 1").await.unwrap(), (0, None));
                assert_eq!(run("delete from child_upd where parent_code = 'bb'").await.unwrap(), (1, None));
            }
            txs.rollback(&h, &t, "user").await.unwrap();
            assert_eq!(fixture().await, before, "{user}: rolled back");
            if !all {
                // impact_db cannot see impact_other at all: a cascade there is why its warnings stay.
                let t2 = txs.open(&h, &cfg, sess.clone(), "impact", 60_000).await.unwrap().tx_id;
                assert!(txs.exec(&h, &reg, &t2, "select count(*) from impact_other.xref", "x", 10_000, 100, None).await.is_err());
                // A trigger that writes another table is refused before anything is sent, as before.
                let t3 = txs.open(&h, &cfg, sess.clone(), "impact", 60_000).await.unwrap().tx_id;
                let e = txs.exec(&h, &reg, &t3, "update trig set n = 1", "trig", 10_000, 100, None).await.unwrap_err();
                assert!(e.kind == "input" && e.message.contains("has the trigger trig_audit"), "{}", e.message);
                // A plain change commits with its exact count.
                let t4 = txs.open(&h, &cfg, sess.clone(), "impact", 60_000).await.unwrap().tx_id;
                assert_eq!(txs.exec(&h, &reg, &t4, "update plain set note = 'kept' where id = 2", "k", 10_000, 100, None).await.map(|(e, _, _, _, a)| (e.affected, a.beyond)).unwrap(), (1, None));
                assert_eq!(txs.commit(&h, &t4).await.unwrap().outcome, "committed");
                assert_eq!(count("select cast(count(*) as signed) from impact_lab.plain where note = 'kept'").await, 1);
            }
            assert!(!txs.any());
            sess.close().await;
        }
        for s in ["drop database impact_other", "drop database impact_lab", "drop user impact_all, impact_db"] {
            root.execute(s).await.unwrap();
        }
    }

    /// A script with statements outside its own START TRANSACTION … COMMIT (setup.sql's shape: SET @ and an UPDATE of
    /// another database before the block, a verification read after it) runs as one Write Mode transaction: nothing
    /// outside the block commits on its own, Roll Back and a failure undo it too, and the read after COMMIT sees the
    /// pending changes. Isolated `wrap_lms` / `wrap_ops` databases and a `wrap_rw` account, made as root and dropped.
    #[tokio::test]
    #[ignore]
    async fn mysql_statements_outside_the_wrapper_share_its_transaction() {
        use super::{admit, script, sides, Admit, Side, Txs};
        use crate::db::{self, Registry};
        use sqlx::Executor;
        use std::sync::Arc;

        crate::history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
        let root_cfg = ConnConfig { engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, user: "root".into(), ssl: "prefer".into(), ..Default::default() };
        let mut root = MySqlConnection::connect_with(&db::my_options(&root_cfg, "mysql", "root-dev")).await.unwrap();
        for s in [
            "drop database if exists wrap_lms",
            "drop database if exists wrap_ops",
            "create database wrap_lms",
            "create database wrap_ops",
            "create table wrap_lms.registers (Id char(36) primary key, IsActive tinyint(1) not null) engine=InnoDB",
            "create table wrap_ops.publishes (Id char(36) primary key, Title varchar(100) not null) engine=InnoDB",
            "drop user if exists wrap_rw",
            "create user wrap_rw identified by 'wrap-rw'",
            "grant select, insert, update, delete, trigger on wrap_lms.* to wrap_rw",
            "grant select, insert, update, delete, trigger on wrap_ops.* to wrap_rw",
        ] {
            root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let sqls = [
            "SET @p = UUID()",
            "UPDATE `wrap_lms`.registers SET IsActive = 0 WHERE Id = 'r1'",
            "START TRANSACTION",
            "INSERT INTO `wrap_ops`.publishes (Id, Title) VALUES (@p, 'gate test')",
            "SELECT Title FROM publishes WHERE Id = @p",
            "COMMIT",
            "SELECT r.IsActive, p.Title FROM `wrap_lms`.registers r JOIN publishes p ON p.Id = @p WHERE r.Id = 'r1'",
        ];
        let judged = script("mysql", &sqls.map(String::from), None);
        assert!(judged.iter().all(|r| !matches!(r, Some(Err(_)))), "{judged:?}");
        let (b, a) = (Some(Side::Before), Some(Side::After));
        assert_eq!(sides(&judged), [b, b, None, None, None, None, a]);
        let sent: Vec<&str> = sqls.iter().zip(&judged).filter(|(_, r)| r.is_none()).map(|(s, _)| *s).collect();
        assert_eq!(sent.iter().map(|s| admit("mysql", s).unwrap()).collect::<Vec<_>>(), [Admit::Vars, Admit::Write, Admit::Write, Admit::Read, Admit::Read]);

        let cfg = ConnConfig { id: "t-wrap".into(), name: "t-wrap".into(), engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, database: "wrap_ops".into(), user: "wrap_rw".into(), ssl: "prefer".into(), environment: Some("local".into()), ..Default::default() };
        let sess = Arc::new(db::open(&cfg, "wrap_ops", "wrap-rw", 1).await.unwrap());
        let app = tauri::test::mock_app();
        let (h, txs, reg) = (app.handle().clone(), Txs::default(), Registry::default());
        let mut root2 = MySqlConnection::connect_with(&db::my_options(&root_cfg, "mysql", "root-dev")).await.unwrap();
        let mut state = async || -> (i64, i64) {
            let active: i64 = sqlx::query_scalar("select cast(IsActive as signed) from wrap_lms.registers where Id = 'r1'").fetch_one(&mut root2).await.unwrap();
            let kept: i64 = sqlx::query_scalar("select cast(count(*) as signed) from wrap_ops.publishes").fetch_one(&mut root2).await.unwrap();
            (active, kept)
        };
        // The script's statements in order, its BEGIN and COMMIT not sent: what Write Mode does.
        let run_all = async |sql: &[&str]| {
            let t = txs.open(&h, &cfg, sess.clone(), "wrap-rw", 60_000).await.unwrap().tx_id;
            let mut out = vec![];
            for s in sql {
                out.push(txs.exec(&h, &reg, &t, s, s, 10_000, 100, None).await.map(|(e, _, _, k, _)| (e, k)));
            }
            (t, out)
        };

        for (end, want) in [("rollback", (1, 0)), ("commit", (0, 1))] {
            root.execute("delete from wrap_lms.registers").await.unwrap();
            root.execute("delete from wrap_ops.publishes").await.unwrap();
            root.execute("insert into wrap_lms.registers values ('r1', 1)").await.unwrap();
            let (t, out) = run_all(&sent).await;
            let out: Vec<_> = out.into_iter().map(|r| r.unwrap()).collect();
            assert_eq!((out[1].0.affected, out[2].0.affected), (1, 1));
            // The read after COMMIT ran before Loupe's Commit: it sees the pending changes, its own and the UPDATE's.
            assert_eq!(out[4].0.rows.len(), 1);
            assert_eq!(out[4].0.rows[0][0], serde_json::Value::Bool(false));
            // Nothing committed on its own, the UPDATE before START TRANSACTION included.
            assert_eq!(state().await, (1, 0), "{end}");
            if end == "commit" {
                assert_eq!(txs.commit(&h, &t).await.unwrap().outcome, "committed");
            } else {
                txs.rollback(&h, &t, "user").await.unwrap().unwrap();
            }
            assert_eq!(state().await, want, "{end}");
        }

        // A statement that fails inside the block rolls back the UPDATE before it too.
        root.execute("update wrap_lms.registers set IsActive = 1").await.unwrap();
        let (_, out) = run_all(&["UPDATE `wrap_lms`.registers SET IsActive = 0 WHERE Id = 'r1'", "INSERT INTO publishes (Id, Title) SELECT Id, 'dup' FROM publishes"]).await;
        assert_eq!(out[1].as_ref().unwrap_err().kind, "db");
        assert_eq!(state().await, (1, 1));
        // An unsafe session setting before the block is still refused, and ends the transaction.
        let (_, out) = run_all(&["UPDATE `wrap_lms`.registers SET IsActive = 0 WHERE Id = 'r1'", "SET autocommit = 1"]).await;
        assert_eq!(out[1].as_ref().unwrap_err().kind, "input");
        assert_eq!(state().await, (1, 1));
        assert!(!txs.any());

        sess.close().await;
        for s in ["drop database wrap_lms", "drop database wrap_ops", "drop user wrap_rw"] {
            root.execute(s).await.unwrap();
        }
    }

    /// The same on PostgreSQL: a change before BEGIN and reads and a change after COMMIT all wait for Loupe's Commit.
    /// Isolated `wrap_lab` database and `wrap_rw` role, made as postgres and dropped.
    #[tokio::test]
    #[ignore]
    async fn postgres_statements_outside_the_wrapper_share_its_transaction() {
        use super::{admit, script, sides, Admit, Side, Txs};
        use crate::db::{self, Registry};
        use sqlx::{Executor, PgConnection};
        use std::sync::Arc;

        crate::history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
        let admin_url = |db: &str| format!("postgres://postgres:postgres-dev@127.0.0.1:55442/{db}?sslmode=require&application_name=wrap-lab-admin");
        let mut root = PgConnection::connect(&admin_url("assessments")).await.unwrap();
        for s in ["drop database if exists wrap_lab with (force)", "drop role if exists wrap_rw", "create role wrap_rw login password 'wrap-rw'", "create database wrap_lab"] {
            root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let mut lab = PgConnection::connect(&admin_url("wrap_lab")).await.unwrap();
        for s in ["create table registers (id text primary key, active boolean not null)", "create table publishes (id text primary key, title text not null)", "grant select, insert, update, delete on registers, publishes to wrap_rw"] {
            lab.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let sqls = [
            "update registers set active = false where id = 'r1'",
            "begin",
            "insert into publishes values ('p1', 'gate test')",
            "commit",
            "select count(*) from publishes p join registers r on not r.active",
            "update publishes set title = 'checked' where id = 'p1'",
        ];
        let judged = script("postgres", &sqls.map(String::from), None);
        assert!(judged.iter().all(|r| !matches!(r, Some(Err(_)))), "{judged:?}");
        let (b, a) = (Some(Side::Before), Some(Side::After));
        assert_eq!(sides(&judged), [b, None, None, None, a, a]);
        let sent: Vec<&str> = sqls.iter().zip(&judged).filter(|(_, r)| r.is_none()).map(|(s, _)| *s).collect();
        assert_eq!(sent.iter().map(|s| admit("postgres", s).unwrap()).collect::<Vec<_>>(), [Admit::Write, Admit::Write, Admit::Read, Admit::Write]);

        let cfg = ConnConfig { id: "t-wrap-pg".into(), name: "t-wrap-pg".into(), engine: "postgres".into(), host: "127.0.0.1".into(), port: 55442, database: "wrap_lab".into(), user: "wrap_rw".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        let sess = Arc::new(db::open(&cfg, "wrap_lab", "wrap-rw", 2).await.unwrap());
        let app = tauri::test::mock_app();
        let (h, txs, reg) = (app.handle().clone(), Txs::default(), Registry::default());
        let mut obs = PgConnection::connect(&admin_url("wrap_lab")).await.unwrap();
        let mut state = async || -> (bool, i64) {
            let active: bool = sqlx::query_scalar("select active from registers where id = 'r1'").fetch_one(&mut obs).await.unwrap();
            let kept: i64 = sqlx::query_scalar("select count(*) from publishes where title = 'checked'").fetch_one(&mut obs).await.unwrap();
            (active, kept)
        };
        for (end, want) in [("rollback", (true, 0)), ("commit", (false, 1))] {
            lab.execute("truncate registers, publishes").await.unwrap();
            lab.execute("insert into registers values ('r1', true)").await.unwrap();
            let t = txs.open(&h, &cfg, sess.clone(), "wrap-rw", 60_000).await.unwrap().tx_id;
            let mut out = vec![];
            for s in &sent {
                out.push(txs.exec(&h, &reg, &t, s, s, 10_000, 100, None).await.unwrap().0);
            }
            assert_eq!((out[0].affected, out[1].affected, out[3].affected), (1, 1, 1));
            assert_eq!(out[2].rows[0][0].to_string().trim_matches('"'), "1", "the read after COMMIT sees pending changes");
            assert_eq!(state().await, (true, 0), "{end}: nothing committed on its own");
            if end == "commit" {
                assert_eq!(txs.commit(&h, &t).await.unwrap().outcome, "committed");
            } else {
                txs.rollback(&h, &t, "user").await.unwrap().unwrap();
            }
            assert_eq!(state().await, want, "{end}");
        }
        assert!(!txs.any());
        sess.close().await;
        drop((lab, obs));
        root.execute("drop database wrap_lab with (force)").await.unwrap();
        root.execute("drop role wrap_rw").await.unwrap();
    }

    /// A pasted MySQL script as people write them: USE of another database, unqualified names that follow it, a
    /// cross-database join, session settings and variables, a transaction wrapper. Everything runs on the transaction's
    /// own connection: the pool's session keeps its database, Roll Back keeps nothing, Commit keeps everything. The
    /// refusals say which kind they are. Isolated `smart_a` / `smart_b` databases and `smart_rw` / `smart_nt` accounts,
    /// made as root and dropped.
    #[tokio::test]
    #[ignore]
    async fn mysql_scripts_run_as_written() {
        use super::{admit, script, Admit, Txs};
        use crate::db::{self, Registry};
        use sqlx::Executor;
        use std::sync::Arc;

        crate::history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
        let root_cfg = ConnConfig { engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, user: "root".into(), ssl: "prefer".into(), ..Default::default() };
        let mut root = MySqlConnection::connect_with(&db::my_options(&root_cfg, "mysql", "root-dev")).await.unwrap();
        for s in [
            "drop database if exists smart_a",
            "drop database if exists smart_b",
            "create database smart_a",
            "create database smart_b",
            "create table smart_a.orders (id int primary key, status varchar(20) not null) engine=InnoDB",
            "create table smart_b.audit (id int auto_increment primary key, order_id int not null, note varchar(40) not null) engine=InnoDB",
            "insert into smart_a.orders values (1, 'new'), (2, 'new')",
            "drop user if exists smart_rw",
            "drop user if exists smart_nt",
            "create user smart_rw identified by 'smart-rw'",
            "create user smart_nt identified by 'smart-nt'",
            "grant select, insert, update, delete, trigger on `smart\\_a`.* to smart_rw",
            "grant select, insert, update, delete, trigger on `smart\\_b`.* to smart_rw",
            "grant select, insert, update, delete on `smart\\_a`.* to smart_nt",
        ] {
            root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let script_sql = [
            "SET NAMES utf8mb4",
            "SET FOREIGN_KEY_CHECKS = 0",
            "USE smart_b",
            "START TRANSACTION",
            "SET @first = (SELECT min(id) FROM smart_a.orders)",
            "INSERT INTO audit (order_id, note) VALUES (@first, 'checked')",
            "UPDATE smart_a.orders o JOIN audit a ON a.order_id = o.id SET o.status = 'audited'",
            "SELECT database(), @first, count(*) FROM audit",
            "COMMIT",
        ];
        let judged = script("mysql", &script_sql.map(String::from), None);
        assert!(judged.iter().all(|r| !matches!(r, Some(Err(_)))), "{judged:?}");
        let sent: Vec<&str> = script_sql.iter().zip(&judged).filter(|(_, r)| r.is_none()).map(|(s, _)| *s).collect();
        assert_eq!(sent.iter().map(|s| admit("mysql", s).unwrap()).collect::<Vec<_>>(), [Admit::Session, Admit::Session, Admit::Session, Admit::Vars, Admit::Write, Admit::Write, Admit::Read]);

        let cfg = ConnConfig { id: "t-smart".into(), name: "t-smart".into(), engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, database: "smart_a".into(), user: "smart_rw".into(), ssl: "prefer".into(), environment: Some("local".into()), ..Default::default() };
        let sess = Arc::new(db::open(&cfg, "smart_a", "smart-rw", 1).await.unwrap());
        let app = tauri::test::mock_app();
        let (h, txs, reg) = (app.handle().clone(), Txs::default(), Registry::default());
        let mut obs = MySqlConnection::connect_with(&db::my_options(&root_cfg, "mysql", "root-dev")).await.unwrap();
        async fn scalar(c: &mut MySqlConnection, sql: &str) -> i64 {
            sqlx::query_scalar(sql).fetch_one(c).await.unwrap()
        }
        let text = |v: &serde_json::Value| v.as_str().map_or_else(|| v.to_string(), str::to_string);
        for end in ["rollback", "commit"] {
            root.execute("truncate smart_b.audit").await.unwrap();
            root.execute("update smart_a.orders set status = 'new'").await.unwrap();
            let t = txs.open(&h, &cfg, sess.clone(), "smart-rw", 60_000).await.unwrap().tx_id;
            let mut out = vec![];
            for s in &sent {
                out.push(txs.exec(&h, &reg, &t, s, s, 10_000, 100, None).await.unwrap_or_else(|e| panic!("{s}: {}", e.message)));
            }
            assert_eq!(out[4].0.affected, 1, "the unqualified INSERT went to smart_b.audit");
            assert_eq!(out[5].0.affected, 1);
            assert_eq!(out[6].0.rows[0].iter().map(text).collect::<Vec<_>>(), ["smart_b", "1", "1"], "USE and @first held for the statements after them");
            assert_eq!(txs.db_of(&t), Some(Some("smart_b".into())));
            // The server closes the transaction's session itself a minute after Loupe's idle limit (60 s here).
            assert_eq!(text(&txs.exec(&h, &reg, &t, "select @@session.wait_timeout", "w", 10_000, 10, None).await.unwrap().0.rows[0][0]), "120");
            // Nothing of it reached the pool's own session (one connection, so a leak would show).
            let pooled = db::execute(&sess, &reg, "select database(), @first, @@foreign_key_checks", "ro", 10_000, 10, "query").await.unwrap();
            assert_eq!(pooled.rows[0].iter().map(text).collect::<Vec<_>>(), ["smart_a", "null", "1"]);
            assert_eq!(scalar(&mut obs, "select count(*) from smart_b.audit").await, 0, "{end}: nothing committed before Commit");
            if end == "commit" {
                assert_eq!(txs.commit(&h, &t).await.unwrap().outcome, "committed");
                assert_eq!(scalar(&mut obs, "select count(*) from smart_b.audit where order_id = 1").await, 1);
                assert_eq!(scalar(&mut obs, "select count(*) from smart_a.orders where status = 'audited'").await, 1);
            } else {
                txs.rollback(&h, &t, "user").await.unwrap().unwrap();
                assert_eq!(scalar(&mut obs, "select count(*) from smart_b.audit").await, 0);
                assert_eq!(scalar(&mut obs, "select count(*) from smart_a.orders where status = 'audited'").await, 0);
            }
        }
        // A USE of a database that does not exist fails on the server: the transaction rolls back, nothing kept.
        let t = txs.open(&h, &cfg, sess.clone(), "smart-rw", 60_000).await.unwrap().tx_id;
        txs.exec(&h, &reg, &t, "insert into smart_b.audit (order_id, note) values (2, 'gone')", "u", 10_000, 100, None).await.unwrap();
        assert_eq!(txs.exec(&h, &reg, &t, "USE smart_nowhere", "u", 10_000, 100, None).await.unwrap_err().kind, "db");
        assert_eq!(scalar(&mut obs, "select count(*) from smart_b.audit where note = 'gone'").await, 0);
        // Refusals, each saying what kind it is.
        let mut c = MySqlConnection::connect_with(&db::my_options(&cfg, "smart_a", "smart-rw")).await.unwrap();
        for (sql, db, why) in [
            ("update orders set status = 'x'", Some("smart_b"), "The table smart_b.orders does not exist, or this account has no privileges on it"),
            ("update smart_c.orders set status = 'x'", Some("smart_a"), "The database smart_c does not exist, or this account has no privileges in it"),
            ("update mysql.user set host = 'x'", Some("smart_a"), "The database mysql does not exist, or this account has no privileges in it"),
        ] {
            let e = super::my_guard(&mut c, sql, true, db, None).await.unwrap_err();
            assert!(e.kind == "input" && e.message.contains(why), "{sql}: {}", e.message);
        }
        let nt = ConnConfig { user: "smart_nt".into(), ..cfg.clone() };
        let mut c = MySqlConnection::connect_with(&db::my_options(&nt, "smart_a", "smart-nt")).await.unwrap();
        let e = super::my_guard(&mut c, "update orders set status = 'x' where id = 1", true, Some("smart_a"), None).await.unwrap_err();
        assert!(e.message.contains("Cannot check smart_a.orders for triggers") && e.message.contains("does not have"), "{}", e.message);
        // A role that holds the TRIGGER privilege counts (MySQL 8 roles).
        for s in ["drop role if exists smart_trig", "create role smart_trig", "grant trigger on smart_a.* to smart_trig", "grant smart_trig to smart_nt", "set default role smart_trig to smart_nt"] {
            root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let mut c = MySqlConnection::connect_with(&db::my_options(&nt, "smart_a", "smart-nt")).await.unwrap();
        super::my_guard(&mut c, "update orders set status = 'x' where id = 1", true, Some("smart_a"), None).await.unwrap();

        assert!(!txs.any());
        sess.close().await;
        for s in ["drop database smart_a", "drop database smart_b", "drop user smart_rw", "drop user smart_nt", "drop role smart_trig"] {
            root.execute(s).await.unwrap();
        }
    }

    /// PostgreSQL: SET search_path for the statements after it, schema changes and a write in one transaction that Roll
    /// Back undoes entirely and Commit keeps. Isolated `smart_lab` database and `smart_rw` role, made as postgres.
    #[tokio::test]
    #[ignore]
    async fn postgres_schema_changes_and_settings_in_a_transaction() {
        use super::{admit, Admit, Txs};
        use crate::db::{self, Registry};
        use sqlx::{Executor, PgConnection};
        use std::sync::Arc;

        crate::history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
        let admin_url = |db: &str| format!("postgres://postgres:postgres-dev@127.0.0.1:55442/{db}?sslmode=require&application_name=smart-lab-admin");
        let mut root = PgConnection::connect(&admin_url("assessments")).await.unwrap();
        for s in ["drop database if exists smart_lab with (force)", "drop role if exists smart_rw", "create role smart_rw login password 'smart-rw'", "create database smart_lab owner smart_rw"] {
            root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let mut lab = PgConnection::connect(&admin_url("smart_lab")).await.unwrap();
        for s in ["create schema app authorization smart_rw", "create table app.items (id int primary key, name text not null)", "alter table app.items owner to smart_rw", "insert into app.items values (1, 'one')"] {
            lab.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let sent = ["SET search_path = app", "CREATE TABLE notes (id int primary key, item int references items)", "INSERT INTO notes VALUES (1, 1)", "ALTER TABLE items ADD COLUMN flagged boolean NOT NULL DEFAULT false", "UPDATE items SET flagged = true WHERE id = 1", "SELECT current_schema(), count(*) FROM notes"];
        assert_eq!(sent.iter().map(|s| admit("postgres", s).unwrap()).collect::<Vec<_>>(), [Admit::Session, Admit::Schema, Admit::Write, Admit::Schema, Admit::Write, Admit::Read]);
        let cfg = ConnConfig { id: "t-smart-pg".into(), name: "t-smart-pg".into(), engine: "postgres".into(), host: "127.0.0.1".into(), port: 55442, database: "smart_lab".into(), user: "smart_rw".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        let sess = Arc::new(db::open(&cfg, "smart_lab", "smart-rw", 1).await.unwrap());
        let app = tauri::test::mock_app();
        let (h, txs, reg) = (app.handle().clone(), Txs::default(), Registry::default());
        let state = async |c: &mut PgConnection| -> (bool, bool) {
            let notes: Option<String> = sqlx::query_scalar("select to_regclass('app.notes')::text").fetch_one(&mut *c).await.unwrap();
            let col: bool = sqlx::query_scalar("select exists(select 1 from information_schema.columns where table_schema = 'app' and table_name = 'items' and column_name = 'flagged')").fetch_one(&mut *c).await.unwrap();
            (notes.is_some(), col)
        };
        for (end, want) in [("rollback", (false, false)), ("commit", (true, true))] {
            let t = txs.open(&h, &cfg, sess.clone(), "smart-rw", 60_000).await.unwrap().tx_id;
            let mut out = vec![];
            for s in sent {
                out.push(txs.exec(&h, &reg, &t, s, s, 10_000, 100, None).await.unwrap_or_else(|e| panic!("{s}: {}", e.message)));
            }
            assert_eq!(out[5].0.rows[0][0], serde_json::json!("app"), "search_path held for the statements after it");
            assert_eq!(state(&mut lab).await, (false, false), "{end}: nothing visible before Commit");
            // The pool's own session keeps its search_path.
            assert_eq!(db::execute(&sess, &reg, "select current_schema()", "ro", 10_000, 10, "query").await.unwrap().rows[0][0], serde_json::json!("public"));
            if end == "commit" {
                assert_eq!(txs.commit(&h, &t).await.unwrap().outcome, "committed");
            } else {
                txs.rollback(&h, &t, "user").await.unwrap().unwrap();
            }
            assert_eq!(state(&mut lab).await, want, "{end}");
        }
        assert!(!txs.any());
        sess.close().await;
        drop(lab);
        root.execute("drop database smart_lab with (force)").await.unwrap();
        root.execute("drop role smart_rw").await.unwrap();
    }
}
