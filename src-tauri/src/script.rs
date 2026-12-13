// Run Script: a script run as written. Every statement goes to the server in order and unchanged, on a connection
// opened for the run alone (never a pooled one, nor a Write Mode transaction's), and the database's own transaction
// semantics apply: the script's BEGIN, COMMIT, ROLLBACK and savepoints are sent like any statement, MySQL commits
// implicitly around DDL as it always does, and USE, session variables and prepared statements last for the run's
// session. Before the first statement the session is set up as a client would set it up (UTF-8, the server's own time
// zone and sql_mode, a 30 s wait for another session's lock, and an idle limit so the server ends a transaction left
// open if Loupe goes away); between two statements Loupe sends nothing on it, so the script's ROW_COUNT(), SHOW
// WARNINGS and FOUND_ROWS() see only its own statements. What Loupe needs to know meanwhile (the text a MySQL PREPARE …
// FROM @var takes, a table's storage engine) it reads over the run's second connection.
//
// The first error stops the run, and Cancel stops the statement running and the rest. Nothing is retried. Whether
// each change was committed is followed statement by statement (Track): what the script's transaction control does,
// what MySQL commits implicitly, a MySQL table without transactions (MyISAM, MEMORY: a change to it is kept as it runs)
// and, when the run ends, what the server says (MySQL refuses SET TRANSACTION inside a transaction) where the
// statements alone cannot tell (a CALL may commit, a failed DDL may have committed before it failed). A transaction the
// script leaves open is rolled back when the run ends, as the mysql and psql clients do when their input ends. A
// statement whose answer never came is unknown, and so is what it would have committed. Each run is kept in History
// (scripts.json): every statement's shape (values masked) and outcome, saved as it goes.
//
// Human-initiated only: the run is a Tauri command behind the SQL page's confirmation; Loupe MCP has no way to it.
use crate::db::{self, Pool, Registry, Session};
use crate::error::{DbError, Res};
use crate::lex::{self, PrepareFrom};
use crate::settings::ConnConfig;
use crate::history;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{Connection, Executor, MySqlConnection, PgConnection};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long a statement waits for another session's lock before it fails, rather than queueing every query on the
/// table behind it (a waiting ALTER TABLE does that). The script may change it.
pub const LOCK_WAIT_S: u32 = 30;
/// How long the server keeps the run's session idle (MySQL) or idle in a transaction (PostgreSQL). Loupe sends the next
/// statement as soon as one ends, so only a Loupe that went away leaves it idle: the server then rolls back.
const IDLE_S: u32 = 60;
/// How often a running statement's connection is looked at from the run's second connection (`watch`).
const WATCH: Duration = if cfg!(test) { Duration::from_secs(1) } else { Duration::from_secs(10) };
/// MySQL errors after which the server has rolled the whole transaction back itself: a deadlock, a lock wait with
/// innodb_rollback_on_timeout, a replication plugin's veto.
const MY_ROLLED_BACK: [&str; 3] = ["1213", "1205", "3101"];
/// MySQL errors from COMMIT that leave nothing committed (db::commit's MY_NOT_COMMITTED); any other may come after part of it.
const MY_NOT_COMMITTED: [&str; 6] = ["1205", "1213", "1290", "1792", "1836", "3101"];

/// What a statement does, for the review and the results.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Effect {
    /// Returns rows and changes nothing.
    Read,
    /// Changes only the run's session: USE, SET, PREPARE, DEALLOCATE, DO.
    Session,
    /// Changes data or schema (or may: a CALL, an EXECUTE).
    Change,
    /// BEGIN, COMMIT, ROLLBACK, savepoints.
    Control,
}

/// What a statement does to its transaction.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Ctl {
    Begin,
    Commit { chain: bool },
    Rollback { chain: bool },
    RollbackTo(String),
    Savepoint(String),
    Release(String),
    /// MySQL: commits the open transaction before it runs, and itself (DDL, accounts, administration).
    Implicit,
    /// MySQL LOCK TABLES: commits implicitly, and UNLOCK TABLES then commits too.
    Lock,
    Unlock,
    /// MySQL SET autocommit: the value, None when it is not a literal.
    Autocommit(Option<bool>),
    /// PostgreSQL PREPARE TRANSACTION: the transaction leaves the session, neither committed nor rolled back.
    TwoPhase,
    /// MySQL CALL or XA: may commit, roll back or open a transaction itself; only the server can say.
    Unsure,
    /// MySQL prepared statements, by name (lower case).
    Prepare(String, PrepareFrom),
    Execute(String),
    Deallocate(String),
    Plain,
}

fn chained(w: &[String]) -> bool {
    w.windows(2).any(|p| p[0] == "AND" && p[1] == "CHAIN")
}

fn kind(engine: &str, sql: &str) -> (Effect, Ctl) {
    if engine == "postgres" {
        pg_kind(sql)
    } else {
        my_kind(sql)
    }
}

fn pg_kind(sql: &str) -> (Effect, Ctl) {
    let w = lex::names("postgres", sql);
    let at = |i: usize| w.get(i).map_or("", String::as_str);
    let has = |x: &str| w.iter().any(|y| y == x);
    let last = || w.last().cloned().unwrap_or_default();
    let ctl = |c| (Effect::Control, c);
    match at(0) {
        "BEGIN" => ctl(Ctl::Begin),
        "START" if at(1) == "TRANSACTION" => ctl(Ctl::Begin),
        "COMMIT" | "ROLLBACK" if at(1) == "PREPARED" => (Effect::Change, Ctl::Plain),
        "COMMIT" | "END" => ctl(Ctl::Commit { chain: chained(&w) }),
        "ROLLBACK" if has("TO") => ctl(Ctl::RollbackTo(last())),
        "ROLLBACK" | "ABORT" => ctl(Ctl::Rollback { chain: chained(&w) }),
        "SAVEPOINT" => ctl(Ctl::Savepoint(last())),
        "RELEASE" => ctl(Ctl::Release(last())),
        "PREPARE" if at(1) == "TRANSACTION" => ctl(Ctl::TwoPhase),
        "PREPARE" => (Effect::Session, lex::pg_prepare(sql).map_or(Ctl::Plain, |(n, body)| Ctl::Prepare(n, PrepareFrom::Text(body)))),
        "EXECUTE" => (Effect::Change, Ctl::Execute(at(1).to_lowercase())),
        "DEALLOCATE" => (Effect::Session, Ctl::Deallocate(last().to_lowercase())),
        // SELECT … INTO creates a table.
        "SELECT" if !has("INTO") => (Effect::Read, Ctl::Plain),
        "SHOW" | "TABLE" | "VALUES" | "FETCH" | "MOVE" => (Effect::Read, Ctl::Plain),
        "EXPLAIN" if !has("ANALYZE") => (Effect::Read, Ctl::Plain),
        "WITH" if !["INSERT", "UPDATE", "DELETE", "MERGE", "INTO"].iter().any(|x| has(x)) => (Effect::Read, Ctl::Plain),
        "SET" | "RESET" | "DISCARD" | "LISTEN" | "UNLISTEN" | "DECLARE" | "CLOSE" | "LOAD" => (Effect::Session, Ctl::Plain),
        _ => (Effect::Change, Ctl::Plain),
    }
}

fn my_kind(sql: &str) -> (Effect, Ctl) {
    let w = lex::names("mysql", &lex::my_opened(sql));
    let at = |i: usize| w.get(i).map_or("", String::as_str);
    let has = |x: &str| w.iter().any(|y| y == x);
    let last = || w.last().cloned().unwrap_or_default();
    let ctl = |c| (Effect::Control, c);
    match at(0) {
        "BEGIN" => ctl(Ctl::Begin),
        "START" if at(1) == "TRANSACTION" => ctl(Ctl::Begin),
        "COMMIT" => ctl(Ctl::Commit { chain: chained(&w) }),
        "ROLLBACK" if has("TO") => ctl(Ctl::RollbackTo(last())),
        "ROLLBACK" => ctl(Ctl::Rollback { chain: chained(&w) }),
        "SAVEPOINT" => ctl(Ctl::Savepoint(last())),
        "RELEASE" => ctl(Ctl::Release(last())),
        "CALL" | "XA" => (Effect::Change, Ctl::Unsure),
        "SET" if at(1) == "PASSWORD" => (Effect::Change, Ctl::Implicit),
        "SET" => (Effect::Session, lex::my_autocommit(sql).map_or(Ctl::Plain, Ctl::Autocommit)),
        "PREPARE" => (Effect::Session, lex::my_prepare(sql).map_or(Ctl::Plain, |(n, f)| Ctl::Prepare(n, f))),
        "EXECUTE" => (Effect::Change, Ctl::Execute(at(1).to_lowercase())),
        "DEALLOCATE" => (Effect::Session, Ctl::Deallocate(last().to_lowercase())),
        "DROP" if at(1) == "PREPARE" => (Effect::Session, Ctl::Deallocate(last().to_lowercase())),
        "USE" | "DO" => (Effect::Session, Ctl::Plain),
        "CREATE" | "DROP" if at(1) == "TEMPORARY" => (Effect::Change, Ctl::Plain),
        "LOCK" if matches!(at(1), "TABLES" | "TABLE") => (Effect::Session, Ctl::Lock),
        "UNLOCK" if matches!(at(1), "TABLES" | "TABLE") => (Effect::Session, Ctl::Unlock),
        "LOCK" | "UNLOCK" => (Effect::Session, Ctl::Plain),
        "RESET" if at(1) == "PERSIST" => (Effect::Change, Ctl::Plain),
        "LOAD" if at(1) == "INDEX" => (Effect::Change, Ctl::Implicit),
        "ALTER" | "CREATE" | "DROP" | "RENAME" | "TRUNCATE" | "GRANT" | "REVOKE" | "ANALYZE" | "CACHE" | "CHECK" | "FLUSH" | "OPTIMIZE" | "REPAIR" | "INSTALL" | "UNINSTALL" | "RESET" | "START" | "STOP" | "CHANGE" => {
            (Effect::Change, Ctl::Implicit)
        }
        "SELECT" | "SHOW" | "DESCRIBE" | "DESC" | "EXPLAIN" | "HELP" | "TABLE" | "VALUES" => (Effect::Read, Ctl::Plain),
        "WITH" if !["INSERT", "UPDATE", "DELETE", "REPLACE"].iter().any(|x| has(x)) => (Effect::Read, Ctl::Plain),
        "" => (Effect::Session, Ctl::Plain),
        _ => (Effect::Change, Ctl::Plain),
    }
}

/// The text of a MySQL string literal as written (quotes included): what PREPARE … FROM 'text' prepares.
fn unquote(lit: &str) -> String {
    let (q, body) = (lit.chars().next().unwrap_or('\''), &lit[1..lit.len().saturating_sub(1).max(1)]);
    let mut out = String::with_capacity(body.len());
    let mut it = body.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\\' => match it.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('r') => out.push('\r'),
                Some('0') => out.push('\0'),
                Some('Z') => out.push('\u{1a}'),
                Some(o) => out.push(o),
                None => {}
            },
            c if c == q && it.peek() == Some(&q) => {
                it.next();
                out.push(q);
            }
            c => out.push(c),
        }
    }
    out
}

/// Whether a change was kept.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Fate {
    /// In a transaction still open.
    Pending,
    Committed,
    RolledBack,
    Unknown,
}

/// The transaction the script's statements run in, followed from what each one does (see the top of this file).
#[derive(Default)]
struct Track {
    my: bool,
    /// An explicit transaction is open (BEGIN, START TRANSACTION, … AND CHAIN).
    open: bool,
    /// MySQL autocommit = 0: every change waits for a COMMIT.
    manual: bool,
    /// MySQL LOCK TABLES holds tables: UNLOCK TABLES commits.
    locked: bool,
    /// A statement ran whose effect on the transaction only the server knows (CALL, XA, SET autocommit = @x).
    unsure: bool,
    /// Changes waiting for the transaction's end, with whether an unsure statement may have committed them already.
    pending: Vec<(usize, bool)>,
    savepoints: Vec<(String, usize)>,
    /// The statement the open transaction began at.
    began: Option<usize>,
    fates: Vec<Option<Fate>>,
}

impl Track {
    fn new(my: bool, n: usize) -> Self {
        Track { my, fates: vec![None; n], ..Default::default() }
    }
    fn in_tx(&self) -> bool {
        self.open || self.manual
    }
    /// The transaction ends so: every pending change takes `fate` (a rolled-back one that an unsure statement may have
    /// committed first is unknown).
    fn end(&mut self, fate: Fate) {
        for (k, unsure) in self.pending.drain(..) {
            self.fates[k] = Some(if unsure && fate == Fate::RolledBack { Fate::Unknown } else { fate });
        }
        self.savepoints.clear();
        self.began = None;
    }
    /// Whether `ctl` commits what is pending (decides what an unanswered statement leaves unknown).
    fn commits(&self, ctl: &Ctl) -> bool {
        match ctl {
            Ctl::Commit { .. } | Ctl::Implicit | Ctl::Lock | Ctl::TwoPhase | Ctl::Unsure => true,
            Ctl::Begin => self.my,
            Ctl::Unlock => self.locked,
            Ctl::Autocommit(v) => self.manual && *v != Some(false),
            _ => false,
        }
    }
    /// Statement `i` succeeded.
    fn ok(&mut self, i: usize, effect: Effect, ctl: &Ctl) {
        match ctl {
            Ctl::Begin => {
                // MySQL commits a transaction a BEGIN finds open; PostgreSQL warns and stays in it.
                if self.my {
                    self.end(Fate::Committed);
                    self.unsure = false;
                }
                if !self.open {
                    self.open = true;
                    self.began = Some(i);
                }
            }
            Ctl::Commit { chain } | Ctl::Rollback { chain } => {
                self.end(if matches!(ctl, Ctl::Commit { .. }) { Fate::Committed } else { Fate::RolledBack });
                self.unsure = false;
                self.open = *chain;
                if *chain {
                    self.began = Some(i);
                }
            }
            Ctl::RollbackTo(name) => {
                if let Some(p) = self.savepoints.iter().rposition(|(s, _)| s.eq_ignore_ascii_case(name)) {
                    let mark = self.savepoints[p].1;
                    for (k, unsure) in self.pending.drain(mark..).collect::<Vec<_>>() {
                        self.fates[k] = Some(if unsure { Fate::Unknown } else { Fate::RolledBack });
                    }
                    self.savepoints.truncate(p + 1);
                }
            }
            Ctl::Savepoint(name) if self.in_tx() => self.savepoints.push((name.clone(), self.pending.len())),
            Ctl::Release(name) => {
                if let Some(p) = self.savepoints.iter().rposition(|(s, _)| s.eq_ignore_ascii_case(name)) {
                    self.savepoints.truncate(p);
                }
            }
            Ctl::Implicit | Ctl::Lock => {
                self.end(Fate::Committed);
                (self.unsure, self.open) = (false, false);
                self.locked |= *ctl == Ctl::Lock;
                if effect == Effect::Change {
                    self.fates[i] = Some(Fate::Committed);
                }
            }
            Ctl::Unlock if self.locked => {
                self.end(Fate::Committed);
                (self.unsure, self.open, self.locked) = (false, false, false);
            }
            Ctl::Autocommit(Some(true)) => {
                if self.manual {
                    self.end(Fate::Committed);
                    (self.unsure, self.open) = (false, false);
                }
                self.manual = false;
            }
            Ctl::Autocommit(Some(false)) => self.manual = true,
            Ctl::Autocommit(None) => self.unsure = true,
            Ctl::TwoPhase => {
                self.end(Fate::Unknown);
                self.open = false;
            }
            Ctl::Unsure => {
                self.unsure = true;
                self.pending.iter_mut().for_each(|p| p.1 = true);
            }
            _ => {}
        }
        if effect == Effect::Change && self.fates[i].is_none() {
            if self.in_tx() || self.unsure {
                self.began.get_or_insert(i);
                self.pending.push((i, self.unsure));
                self.fates[i] = Some(Fate::Pending);
            } else {
                self.fates[i] = Some(Fate::Committed);
            }
        }
    }
    /// No answer came for statement `i`, and the connection is gone. What it would have committed is unknown; what was
    /// only pending is not committed (the server discards a transaction whose connection is gone). A change it made
    /// on its own is unknown; one inside the transaction was not kept either way.
    fn lost(&mut self, i: usize, effect: Effect, ctl: &Ctl) {
        let commits = self.commits(ctl);
        let inside = self.in_tx() && !commits && !self.unsure;
        self.end(if commits { Fate::Unknown } else { Fate::RolledBack });
        if effect == Effect::Change {
            self.fates[i] = Some(if inside { Fate::RolledBack } else { Fate::Unknown });
        }
        (self.open, self.manual) = (false, false);
    }
    /// Whether pending statement `i` can be rolled back is not known (its tables, or their engines, could not be told).
    fn doubt(&mut self, i: usize) {
        if let Some(p) = self.pending.iter_mut().find(|p| p.0 == i) {
            p.1 = true;
        }
    }
}

/// The SQL an EXECUTE runs, as the statement it prepared reads. Unknown (or not prepared): on MySQL it may commit
/// implicitly, so only the server can say; PostgreSQL commits nothing inside a statement.
fn executed(engine: &str, prepared: &HashMap<String, Option<String>>, name: &str) -> (Effect, Ctl) {
    match (prepared.get(name), engine) {
        (Some(Some(text)), _) => match kind(engine, text) {
            (_, Ctl::Execute(_) | Ctl::Prepare(..)) => (Effect::Change, Ctl::Unsure),
            k => k,
        },
        (_, "postgres") => (Effect::Change, Ctl::Plain),
        _ => (Effect::Change, Ctl::Unsure),
    }
}

/// The text a PREPARE gives its statement, when the statement says it: MySQL's string literal, PostgreSQL's AS body.
fn prepared_text(engine: &str, from: &PrepareFrom) -> Option<String> {
    match from {
        PrepareFrom::Text(t) if engine == "postgres" => Some(t.clone()),
        PrepareFrom::Text(t) => Some(unquote(t)),
        PrepareFrom::Var(_) => None,
    }
}

/* Review ----------------------------------------------------------------------------------------------------------- */

/// What the confirmation says before anything runs, from the statements alone (nothing is sent).
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub effects: Vec<Effect>,
    pub changes: usize,
    /// Changes that commit as they run, outside any transaction (MySQL DDL included): nothing can roll them back.
    pub autocommit: Vec<u32>,
    /// Transactions: the statement each begins at and the one that ends it (None: the script ends inside it).
    pub blocks: Vec<(u32, Option<u32>)>,
    /// MySQL statements that commit an open transaction implicitly, ending it there.
    pub implicit: Vec<u32>,
    /// Statements whose effect on the transaction only the server knows (CALL, EXECUTE of SQL built at run time).
    pub unsure: Vec<u32>,
    /// ROLLBACK and ROLLBACK TO.
    pub rollbacks: Vec<u32>,
    /// Statements that remove data outright: DROP of a table, database or column, TRUNCATE, DELETE or UPDATE of every row.
    pub destructive: Vec<u32>,
    /// The databases the script names (USE, `db`.`table`, the default database for tables named without one).
    pub targets: Vec<String>,
    /// Statements whose tables the server decides as they run: a CALL, an EXECUTE of SQL built at run time.
    pub dynamic: Vec<u32>,
    pub database: String,
    /// Why it cannot run now.
    pub blocked: Option<String>,
}

/// Whether a statement removes data outright: DROP of a table, database or column, TRUNCATE, DELETE or UPDATE of every row.
fn destroys(engine: &str, sql: &str) -> bool {
    let w = if engine == "postgres" { lex::names(engine, sql) } else { lex::names(engine, &lex::my_opened(sql)) };
    let at = |i: usize| w.get(i).map_or("", String::as_str);
    match at(0) {
        "DROP" => matches!(at(1), "TABLE" | "DATABASE" | "SCHEMA"),
        "TRUNCATE" => true,
        "DELETE" | "UPDATE" => !w.iter().any(|x| x == "WHERE"),
        "ALTER" if at(1) == "TABLE" => w.windows(2).any(|p| p[0] == "DROP" && !matches!(p[1].as_str(), "INDEX" | "KEY" | "CONSTRAINT" | "FOREIGN" | "PRIMARY" | "CHECK" | "DEFAULT" | "NOT" | "IDENTITY" | "EXPRESSION")),
        _ => false,
    }
}

/// Databases a script reads about, never a target of its own.
const SYSTEM_DBS: [&str; 2] = ["information_schema", "performance_schema"];

/// `db`: the database the run's session starts in.
pub fn review(engine: &str, stmts: &[(u32, String)], db: &str) -> Review {
    let mut t = Track::new(engine != "postgres", stmts.len());
    let mut prepared: HashMap<String, Option<String>> = HashMap::new();
    let mut r = Review { effects: vec![], changes: 0, autocommit: vec![], blocks: vec![], implicit: vec![], unsure: vec![], rollbacks: vec![], destructive: vec![], targets: vec![], dynamic: vec![], database: db.to_string(), blocked: None };
    let mut start: Option<u32> = None;
    let mut cur = db.to_string();
    let target = |d: &str, r: &mut Review| {
        if !d.is_empty() && !SYSTEM_DBS.iter().any(|s| s.eq_ignore_ascii_case(d)) && !r.targets.iter().any(|x| x.eq_ignore_ascii_case(d)) {
            r.targets.push(d.to_string());
        }
    };
    if engine == "postgres" {
        target(db, &mut r);
    }
    for (i, (n, sql)) in stmts.iter().enumerate() {
        let (mut effect, mut ctl) = kind(engine, sql);
        // The SQL whose tables count: an EXECUTE's is the text it prepared.
        let mut text = Some(sql.clone());
        match &ctl {
            Ctl::Execute(name) => {
                text = prepared.get(name).cloned().flatten();
                (effect, ctl) = executed(engine, &prepared, name);
            }
            Ctl::Prepare(name, from) => {
                prepared.insert(name.clone(), prepared_text(engine, from));
            }
            Ctl::Deallocate(name) => {
                prepared.remove(name);
            }
            _ => {}
        }
        if engine == "mysql" {
            match (lex::my_use(sql), &text) {
                (Some(Ok(d)), _) => cur = d,
                (_, Some(text)) if matches!(effect, Effect::Read | Effect::Change) && ctl != Ctl::Unsure => {
                    let (dbs, bare) = lex::my_refs(text);
                    if bare || (dbs.is_empty() && effect == Effect::Change) {
                        target(&cur, &mut r);
                    }
                    dbs.iter().for_each(|d| target(d, &mut r));
                }
                _ if effect == Effect::Change => r.dynamic.push(*n),
                _ => {}
            }
        }
        if text.as_deref().is_some_and(|s| destroys(engine, s)) {
            r.destructive.push(*n);
        }
        r.effects.push(effect);
        r.changes += (effect == Effect::Change) as usize;
        let was = t.in_tx();
        if t.commits(&ctl) && was && !matches!(ctl, Ctl::Commit { .. } | Ctl::Unsure | Ctl::TwoPhase) {
            r.implicit.push(*n);
        }
        if matches!(ctl, Ctl::Unsure) {
            r.unsure.push(*n);
        }
        if matches!(ctl, Ctl::Rollback { .. } | Ctl::RollbackTo(_)) {
            r.rollbacks.push(*n);
        }
        t.ok(i, effect, &ctl);
        if effect == Effect::Change && t.fates[i] == Some(Fate::Committed) {
            r.autocommit.push(*n);
        }
        // A block ends where the transaction does, and one begins where it opens (a MySQL BEGIN does both).
        if was && (!t.in_tx() || (t.my && ctl == Ctl::Begin)) {
            r.blocks.push((start.take().unwrap_or(*n), Some(*n)));
        }
        if t.in_tx() && start.is_none() {
            start = Some(*n);
        }
    }
    if let Some(s) = start {
        r.blocks.push((s, None));
    }
    r
}

/* Running ---------------------------------------------------------------------------------------------------------- */

enum Conn {
    Pg(PgConnection),
    My(MySqlConnection),
}

/// One statement's place in the run, as the page shows it.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    /// Its place in the run: an update carries only the statements that changed since the one before, the last all.
    pub i: usize,
    pub n: u32,
    pub effect: Effect,
    /// pending | running | ok | failed | cancelled | unknown (sent, no answer) | skipped
    pub status: &'static str,
    /// For a change: whether it was kept, as far as is known now.
    pub fate: Option<Fate>,
    pub ms: Option<u64>,
    /// Why it did not run, or what the missing answer means.
    pub note: Option<String>,
    pub error: Option<DbError>,
}

/// A statement's rows, or its count.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Rows {
    pub columns: Vec<db::ResultColumn>,
    pub rows: Vec<Vec<Value>>,
    pub has_more: bool,
    pub command: String,
    pub row_count: u64,
    pub ms: u64,
    pub cap: usize,
    pub explicit_limit: bool,
}

/// The run so far: every statement, the result of statement `at` (sent once, with the update after it ran), whether a
/// transaction is open now, and once `done`, what happened in one sentence.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    pub steps: Vec<Step>,
    pub at: Option<usize>,
    pub result: Option<Rows>,
    pub open: bool,
    pub done: bool,
    pub summary: String,
}

/// Runs in flight: run id → connection id. Quitting is held while one runs, and a connection runs one at a time.
#[derive(Default, Clone)]
pub struct Scripts(Arc<Mutex<HashMap<String, String>>>);

impl Scripts {
    pub fn any_running(&self) -> bool {
        !self.0.lock().unwrap().is_empty()
    }
    pub fn running_on(&self, conn_id: &str) -> bool {
        self.0.lock().unwrap().values().any(|c| c == conn_id)
    }
}

/// What the static review says for this connection now, with why it cannot run if it cannot.
pub fn review_for(scripts: &Scripts, cfg: &ConnConfig, sess: &Session, stmts: &[(u32, String)], tx_open: bool) -> Review {
    let mut r = review(sess.engine(), stmts, &sess.database);
    r.blocked = if tx_open {
        Some("A transaction is open on this connection. Commit or Roll Back it, then Run again: this SQL commits as it runs, and must neither commit that transaction nor wait on its locks.".into())
    } else if scripts.running_on(&cfg.id) {
        Some("SQL is already running as written on this connection.".into())
    } else {
        None
    };
    r
}

/// While a statement runs on connection `pid`, whether to keep waiting for its answer: the server, asked over the run's
/// second connection, still shows it running. Its connection gone, or idle (the statement done, or never received) on
/// two looks in a row, or the server unreachable twice in a row: the answer is not coming, and the outcome is unknown.
/// Without this, a link that went silent mid-statement would hold the run forever (a script has no time limit).
async fn watch(k: &Pool, pid: i64) -> &'static str {
    let (mut idle, mut missed) = (0, 0);
    loop {
        tokio::time::sleep(WATCH).await;
        let look = async {
            match k {
                Pool::My(p) => sqlx::query_scalar::<_, String>("select cast(command as char) from information_schema.processlist where id = ?").bind(pid).fetch_optional(p).await.map(|c| c.map(|c| c.eq_ignore_ascii_case("Query"))),
                Pool::Pg(p) => sqlx::query_scalar::<_, Option<String>>("select state from pg_stat_activity where pid = $1").bind(pid as i32).fetch_optional(p).await.map(|s| s.map(|s| s.as_deref() == Some("active"))),
            }
        };
        match tokio::time::timeout(db::STALL, look).await {
            Ok(Ok(None)) => return "The server no longer has the run's connection.",
            Ok(Ok(Some(true))) => (idle, missed) = (0, 0),
            Ok(Ok(Some(false))) => {
                (idle, missed) = (idle + 1, 0);
                if idle >= 2 {
                    return "The server finished with the run's connection, but its answer never arrived.";
                }
            }
            _ => {
                missed += 1;
                if missed >= 2 {
                    return "The server could not be reached while the statement ran.";
                }
            }
        }
    }
}

/// The run's own connection, set up for the script: (connection, its server id).
async fn connect(cfg: &ConnConfig, database: &str, password: &str) -> Res<(Conn, i64)> {
    use sqlx::Row;
    Ok(match cfg.engine.as_str() {
        "postgres" => {
            // Loupe's connections start read-only (db::pg_options); this one writes, as the script says.
            let mut c = PgConnection::connect_with(&db::pg_options(cfg, database, password)).await?;
            let setup = format!("SET default_transaction_read_only = off; SET lock_timeout = '{LOCK_WAIT_S}s'; SET idle_in_transaction_session_timeout = '{IDLE_S}s'; select pg_backend_pid()");
            let row = c.fetch_all(setup.as_str()).await?.pop().ok_or_else(|| DbError::new("db", "The server did not say which session the script runs on."))?;
            let pid: i32 = row.try_get(0)?;
            (Conn::Pg(c), pid as i64)
        }
        _ => {
            // As the mysql client connects: the server's own sql_mode and time zone (Loupe's pooled connections add
            // PIPES_AS_CONCAT and use UTC), and utf8mb4 with the server's default collation for it.
            let o = db::my_options(cfg, database, password).pipes_as_concat(false).no_engine_substitution(false).timezone(None);
            let mut c = MySqlConnection::connect_with(&o).await?;
            c.execute(format!("SET NAMES utf8mb4; SET SESSION lock_wait_timeout = {LOCK_WAIT_S}, SESSION wait_timeout = {IDLE_S}").as_str()).await?;
            let pid: u64 = sqlx::query_scalar("select connection_id()").fetch_one(&mut c).await?;
            (Conn::My(c), pid as i64)
        }
    })
}

/// MySQL: whether the server holds a transaction open for the session. SET TRANSACTION (for the next transaction only)
/// is refused inside one. Sent only once the script is over (or stopped). None: it could not be asked.
async fn open_on_server(c: &mut MySqlConnection) -> Option<bool> {
    match tokio::time::timeout(db::STALL, c.execute("SET TRANSACTION READ WRITE")).await {
        Ok(Ok(_)) => Some(false),
        Ok(Err(sqlx::Error::Database(_))) => Some(true),
        _ => None,
    }
}

async fn rollback(c: &mut Conn) -> bool {
    let r = tokio::time::timeout(db::STALL, async {
        match c {
            Conn::Pg(c) => c.execute("ROLLBACK").await.map(|_| ()),
            Conn::My(c) => c.execute("ROLLBACK").await.map(|_| ()),
        }
    });
    matches!(r.await, Ok(Ok(())))
}

/// MySQL: the run's user variable `v` (what a PREPARE … FROM @v prepares), read over the run's second connection from
/// performance_schema, so the script's own session sees nothing of it. None where that cannot tell (no privilege on
/// performance_schema, MariaDB, the variable unset).
async fn my_user_var(k: &Pool, pid: i64, v: &str) -> Option<String> {
    let Pool::My(p) = k else { return None };
    let q = sqlx::query_scalar::<_, Option<String>>("select cast(v.variable_value as char) from performance_schema.user_variables_by_thread v join performance_schema.threads t on t.thread_id = v.thread_id where t.processlist_id = ? and lower(v.variable_name) = lower(?)").bind(pid).bind(v).fetch_optional(p);
    tokio::time::timeout(db::STALL, q).await.ok()?.ok().flatten().flatten()
}

/// Table → its storage engine keeps changes as they run (no transactions), None when the server did not say.
type Engines = HashMap<(String, String), Option<bool>>;

/// MySQL: whether a change keeps what it writes whatever its transaction does: a table it changes has no transactions
/// (MyISAM, MEMORY, ARCHIVE …). Some(false): every table it changes is transactional (InnoDB, NDB). None: its tables, or
/// their engines, cannot be told (a statement outside lex::my_targets' forms, a view, a table the account cannot see).
/// Read over the run's second connection, before the statement runs; `db` is the session's database now.
async fn my_nontransactional(k: &Pool, seen: &mut Engines, sql: &str, db: &str) -> Option<bool> {
    let Pool::My(p) = k else { return Some(false) };
    let mut any = false;
    for t in lex::my_targets(sql).ok()? {
        let (tables, column) = match t {
            lex::Target::Table(n) => (vec![n], false),
            lex::Target::Column { among, .. } => (among, true),
        };
        let mut kept = vec![];
        for n in tables {
            let key = (n.schema.unwrap_or_else(|| db.to_string()).to_lowercase(), n.name.to_lowercase());
            if key.0.is_empty() {
                return None;
            }
            let v = match seen.get(&key) {
                Some(v) => *v,
                None => {
                    let q = sqlx::query_scalar::<_, Option<String>>("select cast(engine as char) from information_schema.tables where lower(table_schema) = ? and lower(table_name) = ?").bind(&key.0).bind(&key.1).fetch_optional(p);
                    let v = match tokio::time::timeout(db::STALL, q).await {
                        Ok(Ok(Some(Some(e)))) => Some(!matches!(e.to_ascii_uppercase().as_str(), "INNODB" | "NDB" | "NDBCLUSTER")),
                        _ => None,
                    };
                    seen.insert(key, v);
                    v
                }
            };
            kept.push(v?);
        }
        // An unqualified column of a multi-table UPDATE: one of `among` is changed; only agreeing engines tell.
        if column && kept.iter().any(|k| *k != kept[0]) {
            return None;
        }
        any |= kept.iter().any(|k| *k);
    }
    Some(any)
}

fn plural(n: usize, w: &str) -> String {
    format!("{n} {w}{}", if n == 1 { "" } else { "s" })
}

/// The run in one sentence, from where it stopped and what each change became.
fn summary(steps: &[Step], ended_open: Option<u32>) -> String {
    let count = |f: Fate| steps.iter().filter(|s| s.fate == Some(f)).count();
    let (committed, rolled, unknown) = (count(Fate::Committed), count(Fate::RolledBack), count(Fate::Unknown));
    let mut kept = vec![];
    if committed > 0 {
        kept.push(format!("{} committed", plural(committed, "change")));
    }
    if rolled > 0 {
        kept.push(format!("{} rolled back", if committed > 0 { rolled.to_string() } else { plural(rolled, "change") }));
    }
    if unknown > 0 {
        kept.push(format!("{} with unknown outcome", if committed + rolled > 0 { unknown.to_string() } else { plural(unknown, "change") }));
    }
    let kept = if kept.is_empty() { "Nothing changed.".to_string() } else { format!("{}.", kept.join(", ")) };
    let kept = kept[..1].to_uppercase() + &kept[1..];
    let skipped = steps.iter().filter(|s| s.status == "skipped").count();
    let rest = if skipped > 0 { format!(" {} not run.", plural(skipped, "statement")) } else { String::new() };
    match steps.iter().find(|s| matches!(s.status, "failed" | "cancelled" | "unknown")) {
        Some(s) if s.status == "unknown" => format!("No answer came for statement {}. {kept}{rest} Check the database before running anything again.", s.n),
        Some(s) if s.status == "cancelled" => format!("Canceled at statement {}. {kept}{rest}", s.n),
        Some(s) => format!("Statement {} failed. {kept}{rest}", s.n),
        None if steps.iter().all(|s| s.status == "skipped") => "Canceled before the first statement. Nothing ran.".into(),
        None if skipped > 0 => format!("Canceled. {kept}{rest}"),
        None => match ended_open {
            Some(b) => format!("Ran {}. {kept} The script ended inside the transaction begun at statement {b}, so it was rolled back, as when a client's input ends without COMMIT.", plural(steps.len(), "statement")),
            None => format!("Ran {}. {kept}", plural(steps.len(), "statement")),
        },
    }
}

/// A step's note for a change to a MySQL table without transactions.
const KEPT_AS_RUN: &str = "Kept as it ran: a table it changes has no transactions (MyISAM, MEMORY …), so no ROLLBACK undoes it.";

/// Run `stmts` as written on a connection of their own, after the one confirmation the SQL page shows. `progress` hears
/// every step; the registry entry `rid` lets cancel(rid) stop the statement running and
/// the rest. `dir`: where History's scripts.json is kept (None: the run is not kept).
#[allow(clippy::too_many_arguments)]
pub async fn run(scripts: &Scripts, cfg: &ConnConfig, sess: &Session, password: &str, reg: &Registry, stmts: &[(u32, String)], rid: &str, row_limit: usize, dir: Option<&Path>, progress: &(dyn Fn(&Update) + Sync)) -> Res<Update> {
    if stmts.is_empty() {
        return Err(DbError::input("There is nothing to run."));
    }
    let engine = sess.engine();
    if let Some((n, why)) = lex::corrupts_text_in(engine, stmts) {
        return Err(DbError::input(format!("Nothing ran. Statement {n}: {why}")));
    }
    let targets = review(engine, stmts, &sess.database).targets;
    {
        let mut running = scripts.0.lock().unwrap();
        if running.values().any(|c| c == &cfg.id) {
            return Err(DbError::input("SQL is already running as written on this connection."));
        }
        running.insert(rid.to_string(), cfg.id.clone());
    }
    let my = engine == "mysql";
    let mut steps: Vec<Step> = stmts.iter().enumerate().map(|(i, (n, sql))| Step { i, n: *n, effect: kind(engine, sql).0, status: "pending", fate: None, ms: None, note: None, error: None }).collect();
    let mut t = Track::new(my, stmts.len());
    let mut journal = Journal::start(dir, rid, cfg, sess, targets, stmts);
    // Stoppable from the start: a Cancel while the connection opens is kept, and nothing runs. Stops and the watch go
    // over a second connection of the run's own (opened only when first needed).
    let killer = match engine {
        "postgres" => Pool::Pg(sqlx::postgres::PgPoolOptions::new().max_connections(1).connect_lazy_with(db::pg_options(cfg, &sess.database, password))),
        _ => Pool::My(sqlx::mysql::MySqlPoolOptions::new().max_connections(1).connect_lazy_with(db::my_options(cfg, &sess.database, password))),
    };
    let reason = reg.add(rid, killer.clone(), 0, 24 * 3_600_000);
    let mut ended_open = None;
    // What the page and the journal have of each statement: each update carries (and the journal adds) only the
    // statements that changed since, so a run costs per statement, not per statement times its length.
    let mut had: Vec<(&'static str, Option<Fate>)> = steps.iter().map(|s| (s.status, s.fate)).collect();
    let mut send = |steps: &[Step], at: Option<usize>, result: Option<Rows>, open: bool, journal: &mut Journal| {
        let changed: Vec<Step> = steps.iter().zip(had.iter_mut()).filter(|(s, h)| (s.status, s.fate) != **h).map(|(s, h)| (*h = (s.status, s.fate), s.clone()).1).collect();
        journal.add(&changed);
        progress(&Update { steps: changed, at, result, open, done: false, summary: String::new() });
    };
    let out: Res<()> = async {
        let (mut conn, pid) = match connect(cfg, &sess.database, password).await {
            Ok(c) => c,
            Err(e) => {
                for s in &mut steps {
                    s.status = "skipped";
                    s.note = Some(format!("Not run: could not connect ({}).", e.message.trim_end_matches('.')));
                }
                return Err(e);
            }
        };
        reg.set_pid(rid, pid);
        let mut prepared: HashMap<String, Option<String>> = HashMap::new();
        let mut engines: Engines = HashMap::new();
        let mut cur = sess.database.clone();
        let mut stop: Option<String> = None;
        let (mut lost, mut server_rolled_back) = (false, false);
        for (i, (n, sql)) in stmts.iter().enumerate() {
            if stop.is_none() && reason.lock().unwrap().is_some() {
                stop = Some("Not run: the script was canceled.".into());
            }
            if let Some(why) = &stop {
                steps[i].status = "skipped";
                steps[i].note = Some(why.clone());
                continue;
            }
            let (mut effect, mut ctl) = kind(engine, sql);
            // The SQL that runs: an EXECUTE's is the text it prepared, when known.
            let mut runs = Some(sql.as_str());
            if let Ctl::Execute(name) = &ctl {
                runs = prepared.get(name).and_then(|t| t.as_deref());
                (effect, ctl) = executed(engine, &prepared, name);
                steps[i].effect = effect;
            }
            // PREPARE … FROM @var: the text it is about to prepare, read now (it decides what an EXECUTE commits).
            let text = match &ctl {
                Ctl::Prepare(_, from @ PrepareFrom::Text(_)) => prepared_text(engine, from),
                Ctl::Prepare(_, PrepareFrom::Var(v)) => my_user_var(&killer, pid, v).await,
                _ => None,
            };
            // SQL built as the run goes: one that would change the character set stops the run here, before it is prepared.
            if let Some(why) = text.as_deref().and_then(|t| lex::sql_changes_encoding(engine, t)) {
                steps[i].status = "failed";
                steps[i].error = Some(DbError::input(format!("Not run: {why}")));
                stop = Some(format!("Not run: statement {} would change the character set, and a script stops at its first error.", steps[i].n));
                send(&steps, Some(i), None, t.in_tx(), &mut journal);
                continue;
            }
            // A change inside a MySQL transaction: whether its tables can roll back at all.
            let nontx = match runs {
                Some(s) if my && effect == Effect::Change && ctl == Ctl::Plain && (t.in_tx() || t.unsure) => my_nontransactional(&killer, &mut engines, s, &cur).await,
                None if my && effect == Effect::Change && (t.in_tx() || t.unsure) => None,
                _ => Some(false),
            };
            steps[i].status = "running";
            send(&steps, None, None, t.in_tx(), &mut journal);
            let explicit = lex::scan(engine, sql).limit;
            let cap = if explicit { db::SAFETY_CAP } else { row_limit.clamp(1, db::SAFETY_CAP) };
            let (at, t0) = (history::now_ms(), Instant::now());
            let ran = async {
                match &mut conn {
                    Conn::Pg(c) => db::pg_script(sess, c, sql, cap).await,
                    Conn::My(c) => db::my_script(c, sql, cap).await,
                }
            };
            let r = tokio::select! {
                r = ran => r,
                why = watch(&killer, pid) => Err(DbError::new("connection", why)),
            };
            let ms = t0.elapsed().as_millis() as u64;
            steps[i].ms = Some(ms);
            let cancelled = reason.lock().unwrap().is_some();
            let mut result = None;
            match r {
                Ok(e) => {
                    history::log(sess, "write", sql, None, at, ms, Ok(if e.columns.is_empty() { (None, Some(e.affected)) } else { (Some(e.count as u64), None) }));
                    steps[i].status = "ok";
                    match &ctl {
                        Ctl::Prepare(name, _) => {
                            prepared.insert(name.clone(), text);
                        }
                        Ctl::Deallocate(name) => {
                            prepared.remove(name);
                        }
                        // A schema change may change a table's engine.
                        Ctl::Implicit => engines.clear(),
                        _ => {}
                    }
                    if let Some(Ok(d)) = lex::my_use(sql).filter(|_| my) {
                        cur = d;
                    }
                    if nontx == Some(true) {
                        t.fates[i] = Some(Fate::Committed);
                        steps[i].note = Some(KEPT_AS_RUN.into());
                    }
                    t.ok(i, effect, &ctl);
                    if nontx.is_none() {
                        t.doubt(i);
                    }
                    let row_count = if e.columns.is_empty() { e.affected } else { e.count as u64 };
                    result = Some(Rows { command: db::command_of(sql), row_count, columns: e.columns, rows: e.rows, has_more: e.truncated, ms: e.ms, cap, explicit_limit: explicit });
                    if cancelled {
                        stop = Some("Not run: the script was canceled.".into());
                    }
                }
                Err(e) if e.kind == "connection" => {
                    let unknown = DbError { kind: db::UNKNOWN, message: format!("No answer: {}", e.message), ..e.clone() };
                    history::log(sess, "write", sql, None, at, ms, Err(&unknown));
                    steps[i].status = "unknown";
                    steps[i].note = Some(if effect == Effect::Change || t.commits(&ctl) { "Sent, but no answer came: it may have run. Check the database before running anything again." } else { "Sent, but no answer came." }.into());
                    steps[i].error = Some(e);
                    t.lost(i, effect, &ctl);
                    if nontx != Some(false) && effect == Effect::Change {
                        t.fates[i] = Some(Fate::Unknown);
                    }
                    lost = true;
                    stop = Some(format!("Not run: no answer came for statement {n}."));
                }
                Err(e) => {
                    history::log(sess, "write", sql, None, at, ms, Err(&e));
                    let code = e.code.clone().unwrap_or_default();
                    steps[i].status = if cancelled { "cancelled" } else { "failed" };
                    match &ctl {
                        // A COMMIT the server refused: PostgreSQL rolled back; MySQL only for some errors says so.
                        Ctl::Commit { .. } => {
                            t.end(if !my || MY_NOT_COMMITTED.contains(&code.as_str()) { Fate::RolledBack } else { Fate::Unknown });
                            t.open = false;
                        }
                        // A stop can reach MySQL as a schema change completes (and commits): only the schema can tell.
                        Ctl::Implicit if my && cancelled => {
                            t.fates[i] = Some(Fate::Unknown);
                            steps[i].note = Some("Canceled while it ran: MySQL may have completed it first. Check the schema.".into());
                        }
                        // MySQL keeps what a statement changed in a table without transactions before it failed.
                        _ if nontx == Some(true) => {
                            t.fates[i] = Some(Fate::Unknown);
                            steps[i].note = Some("It failed on a table without transactions (MyISAM, MEMORY …): rows it changed before the error stay changed.".into());
                        }
                        _ => {}
                    }
                    server_rolled_back = my && MY_ROLLED_BACK.contains(&code.as_str());
                    steps[i].error = Some(DbError { message: history::redact(&e.message, engine).into_owned(), ..e });
                    stop = Some(if cancelled { "Not run: the script was canceled.".into() } else { format!("Not run: statement {n} failed, and a script stops at its first error.") });
                }
            }
            for (s, f) in steps.iter_mut().zip(&t.fates) {
                s.fate = *f;
            }
            send(&steps, Some(i), result, t.in_tx(), &mut journal);
        }
        // The end: what is still pending is decided by the server's state, then the session closes.
        if !lost && !t.pending.is_empty() {
            let stopped = stop.is_some();
            let open = match &mut conn {
                Conn::My(c) => open_on_server(c).await,
                Conn::Pg(_) => Some(t.in_tx()),
            };
            match open {
                Some(true) => {
                    if !stopped {
                        ended_open = t.began.map(|b| stmts[b].0);
                    }
                    // Not committed either way: unanswered, the server discards it when the connection closes.
                    rollback(&mut conn).await;
                    t.end(Fate::RolledBack);
                }
                Some(false) => t.end(if server_rolled_back { Fate::RolledBack } else { Fate::Committed }),
                None => t.end(Fate::RolledBack),
            }
        }
        for (s, f) in steps.iter_mut().zip(&t.fates) {
            s.fate = *f;
        }
        let _ = tokio::time::timeout(Duration::from_secs(5), async {
            match conn {
                Conn::Pg(c) => c.close().await,
                Conn::My(c) => c.close().await,
            }
        })
        .await;
        Ok(())
    }
    .await;
    reg.remove(rid).await;
    scripts.0.lock().unwrap().remove(rid);
    match &killer {
        Pool::Pg(p) => {
            let _ = tokio::time::timeout(Duration::from_secs(5), p.close()).await;
        }
        Pool::My(p) => {
            let _ = tokio::time::timeout(Duration::from_secs(5), p.close()).await;
        }
    }
    if let Err(e) = out {
        if steps.iter().any(|s| s.status != "skipped") {
            // A failure of the setup between statements: what ran is in the steps; a statement left running has no answer.
            for s in steps.iter_mut().filter(|s| s.status == "running") {
                s.status = "unknown";
            }
        } else {
            let u = Update { summary: format!("Not run: {}", e.message), steps, at: None, result: None, open: false, done: true };
            journal.finish(&u.steps, &u.summary);
            progress(&u);
            return Ok(u);
        }
    }
    let u = Update { summary: summary(&steps, ended_open), steps, at: None, result: None, open: false, done: true };
    journal.finish(&u.steps, &u.summary);
    progress(&u);
    Ok(u)
}

/* History ----------------------------------------------------------------------------------------------------------
   Every run is kept as it goes, one file per run in script-runs/ beside connections.json: rewritten after each
   statement, so a Loupe that stops mid-run (a crash: quitting is held while a script runs) leaves what it had reached,
   which the next launch marks interrupted (recover). Statements are kept as their shape: values masked (lex::masked),
   errors as the server's message after history::redact. migrations.json, the journal of the Migration Runner of Loupe
   0.14, is read as it is and never written. */

/// A script run as History shows it. `kind`: "script", or "migration" for a run of Loupe 0.14's Migration Runner.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub id: String,
    pub kind: String,
    pub conn_id: String,
    pub conn_name: String,
    pub environment: Option<String>,
    pub engine: String,
    pub database: String,
    pub targets: Vec<String>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    /// running | finished | interrupted (Loupe stopped while it ran)
    pub state: String,
    pub summary: String,
    pub steps: Vec<RecordStep>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RecordStep {
    pub n: u32,
    /// The statement with its values masked, on one line, cut at 240 characters.
    pub shape: String,
    pub effect: Option<Effect>,
    /// As Step's.
    pub status: String,
    pub fate: Option<Fate>,
    pub ms: Option<u64>,
    pub note: Option<String>,
    pub error: Option<String>,
    pub code: Option<String>,
}

const RUNS_DIR: &str = "script-runs";
/// Runs kept; the oldest go as a new one starts.
const KEEP_RUNS: usize = 200;

fn shape(engine: &str, sql: &str) -> String {
    let one = lex::masked(engine, sql).split_whitespace().collect::<Vec<_>>().join(" ");
    match one.char_indices().nth(240) {
        Some((at, _)) => format!("{}…", &one[..at]),
        None => one,
    }
}

/// Whether the record is now on disk, whole.
fn write_atomic(path: &Path, rec: &Record) -> bool {
    let tmp = path.with_extension("tmp");
    let ok = std::fs::write(&tmp, serde_json::to_vec(rec).expect("record serializes")).and_then(|_| std::fs::rename(&tmp, path)).is_ok();
    if !ok {
        let _ = std::fs::remove_file(&tmp);
    }
    ok
}

/// The run files, oldest first (their names start with the run's start time).
fn run_files(dir: &Path) -> Vec<std::path::PathBuf> {
    let mut files: Vec<_> = std::fs::read_dir(dir.join(RUNS_DIR)).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json")).collect();
    files.sort();
    files
}

/// Beside a running run's file: what each statement became, one line per change, in order. The run's file is written
/// once at the start and once at the end; in between the run adds to this, so a run costs per statement, not per
/// statement times its length. A Loupe that stops mid-run leaves both, which reading (read_run) puts together.
fn steps_file(run: &Path) -> std::path::PathBuf {
    run.with_extension("steps")
}

/// One line of a steps file.
#[derive(Serialize, Deserialize)]
struct StepLine {
    i: usize,
    effect: Effect,
    status: String,
    fate: Option<Fate>,
    ms: Option<u64>,
    note: Option<String>,
    error: Option<String>,
    code: Option<String>,
}

impl StepLine {
    fn of(s: &Step) -> Self {
        StepLine { i: s.i, effect: s.effect, status: s.status.into(), fate: s.fate, ms: s.ms, note: s.note.clone(), error: s.error.as_ref().map(|e| e.message.clone()), code: s.error.as_ref().and_then(|e| e.code.clone()) }
    }
    fn apply(self, rec: &mut Record) {
        if let Some(r) = rec.steps.get_mut(self.i) {
            (r.effect, r.status, r.fate, r.ms, r.note, r.error, r.code) = (Some(self.effect), self.status, self.fate, self.ms, self.note, self.error, self.code);
        }
    }
}

/// A run's file, with what its steps file adds when the run has not finished (running, or cut short). The steps file is
/// read first: the run's end writes its file whole and only then removes the steps file, so a steps file found gone
/// means the file read after it is the finished one.
fn read_run(f: &Path) -> Option<Record> {
    let steps = std::fs::read(steps_file(f)).unwrap_or_default();
    let mut rec: Record = serde_json::from_slice(&std::fs::read(f).ok()?).ok()?;
    if rec.state == "running" {
        // A line cut short by a crash is the last one, and is left out.
        for line in steps.split(|b| *b == b'\n') {
            if let Ok(l) = serde_json::from_slice::<StepLine>(line) {
                l.apply(&mut rec);
            }
        }
    }
    Some(rec)
}

struct Journal {
    path: Option<std::path::PathBuf>,
    steps: Option<std::fs::File>,
    rec: Record,
}

impl Journal {
    fn start(dir: Option<&Path>, rid: &str, cfg: &ConnConfig, sess: &Session, targets: Vec<String>, stmts: &[(u32, String)]) -> Self {
        let engine = sess.engine();
        let steps = stmts.iter().map(|(n, sql)| RecordStep { n: *n, shape: shape(engine, sql), effect: None, status: "pending".into(), fate: None, ms: None, note: None, error: None, code: None }).collect();
        let rec = Record { id: rid.to_string(), kind: "script".into(), conn_id: cfg.id.clone(), conn_name: cfg.name.clone(), environment: cfg.environment.clone(), engine: engine.into(), database: sess.database.clone(), targets, started_at: history::now_ms(), finished_at: None, state: "running".into(), summary: String::new(), steps };
        let path = dir.and_then(|d| {
            std::fs::create_dir_all(d.join(RUNS_DIR)).ok()?;
            let old = run_files(d);
            for f in old.iter().take((old.len() + 1).saturating_sub(KEEP_RUNS)) {
                let _ = std::fs::remove_file(f);
                let _ = std::fs::remove_file(steps_file(f));
            }
            let safe: String = rid.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(64).collect();
            Some(d.join(RUNS_DIR).join(format!("{}-{safe}.json", rec.started_at)))
        });
        let steps = path.as_deref().and_then(|p| {
            write_atomic(p, &rec);
            std::fs::File::create(steps_file(p)).ok()
        });
        Journal { path, steps, rec }
    }
    /// Keeps what these statements became (the ones that changed).
    fn add(&mut self, changed: &[Step]) {
        let Some(f) = &mut self.steps else { return };
        let mut buf = Vec::new();
        for s in changed {
            serde_json::to_writer(&mut buf, &StepLine::of(s)).expect("a step serializes");
            buf.push(b'\n');
        }
        let _ = std::io::Write::write_all(f, &buf);
    }
    /// The run is over: its file, whole, and the steps file goes.
    fn finish(&mut self, steps: &[Step], summary: &str) {
        if self.path.is_none() {
            return;
        }
        for s in steps {
            StepLine::of(s).apply(&mut self.rec);
        }
        (self.rec.summary, self.rec.state, self.rec.finished_at) = (summary.into(), "finished".into(), Some(history::now_ms()));
        // The steps file keeps the end too, until the run's file holds it: if that write fails, the next launch still
        // reads what each statement became.
        self.add(steps);
        let Some(path) = &self.path else { return };
        if write_atomic(path, &self.rec) {
            self.steps = None;
            let _ = std::fs::remove_file(steps_file(path));
        }
    }
}

/// At launch: a run still marked running was cut short by Loupe stopping. The statement it was running may have run
/// (and may have committed), and what was pending is unknown: the session is gone, but whether its last statement
/// committed is not known.
pub fn recover(dir: &Path) {
    for f in run_files(dir) {
        let Some(mut rec) = read_run(&f) else { continue };
        if rec.state != "running" {
            continue;
        }
        let at = rec.steps.iter().find(|s| s.status == "running").map(|s| s.n);
        for s in &mut rec.steps {
            match s.status.as_str() {
                "running" => {
                    s.status = "unknown".into();
                    s.note = Some("Loupe stopped while it ran: it may have run.".into());
                    if s.effect == Some(Effect::Change) {
                        s.fate = Some(Fate::Unknown);
                    }
                }
                "pending" => {
                    s.status = "skipped".into();
                    s.note = Some("Not run: Loupe stopped.".into());
                }
                _ if s.fate == Some(Fate::Pending) => s.fate = Some(Fate::Unknown),
                _ => {}
            }
        }
        rec.state = "interrupted".into();
        rec.summary = match at {
            Some(n) => format!("Loupe stopped while statement {n} ran. Check the database before running anything again."),
            None => "Loupe stopped during this run. Check the database before running anything again.".into(),
        };
        if write_atomic(&f, &rec) {
            let _ = std::fs::remove_file(steps_file(&f));
        }
    }
}

/// A run as History lists it: its facts and outcome, without its statements (read with `run`).
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RunHead {
    pub id: String,
    pub kind: String,
    pub conn_id: String,
    pub conn_name: String,
    pub environment: Option<String>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub state: String,
    pub summary: String,
    /// Statements in the run.
    pub count: usize,
    /// ok | bad (one failed or was cancelled) | unknown (one without an answer, or a change whose outcome is unknown) | interrupted
    pub outcome: &'static str,
}

impl RunHead {
    fn of(r: Record) -> Self {
        let st = |f: &dyn Fn(&RecordStep) -> bool| r.steps.iter().any(f);
        let outcome = if r.state == "interrupted" {
            "interrupted"
        } else if st(&|s| s.status == "unknown" || s.fate == Some(Fate::Unknown)) {
            "unknown"
        } else if st(&|s| s.status == "failed" || s.status == "cancelled") {
            "bad"
        } else {
            "ok"
        };
        RunHead { count: r.steps.len(), outcome, id: r.id, kind: r.kind, conn_id: r.conn_id, conn_name: r.conn_name, environment: r.environment, started_at: r.started_at, finished_at: r.finished_at, state: r.state, summary: r.summary }
    }
}

/// Every kept run, newest first, read as they are reached: Run Script's, then (all older) the Migration Runner's from
/// migrations.json.
fn all_runs(dir: &Path) -> impl Iterator<Item = Record> + '_ {
    let scripts = run_files(dir).into_iter().rev().filter_map(|f| read_run(&f));
    let migrations = std::iter::once(()).flat_map(move |_| {
        let mut old: Vec<Record> = std::fs::read(dir.join("migrations.json")).ok().and_then(|b| serde_json::from_slice::<Vec<Value>>(&b).ok()).unwrap_or_default().iter().filter_map(migration).collect();
        old.sort_by_key(|r| std::cmp::Reverse(r.started_at));
        old
    });
    scripts.chain(migrations)
}

/// The newest `limit` runs of a connection (or all), whose summary or a statement contains `search` (any case). Only
/// the runs up to the last one listed are read.
pub fn runs(dir: &Path, conn_id: Option<&str>, search: Option<&str>, limit: usize) -> Vec<RunHead> {
    let q = search.map(str::to_lowercase).filter(|q| !q.is_empty());
    all_runs(dir)
        .filter(|r| conn_id.is_none_or(|c| r.conn_id == c))
        .filter(|r| q.as_ref().is_none_or(|q| r.summary.to_lowercase().contains(q) || r.steps.iter().any(|s| s.shape.to_lowercase().contains(q))))
        .take(limit)
        .map(RunHead::of)
        .collect()
}

/// One run, with its statements.
pub fn run_record(dir: &Path, id: &str) -> Option<Record> {
    all_runs(dir).find(|r| r.id == id)
}

/// A Migration Runner journal (Loupe 0.14) as a Record. Its statements committed as they ran (MySQL DDL, autocommit).
fn migration(j: &Value) -> Option<Record> {
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let steps = j.get("steps")?.as_array()?.iter().map(|st| {
        let status = s(st, "status").unwrap_or_default();
        let changes = st.get("effect").and_then(Value::as_bool).unwrap_or(true);
        let (status, fate) = match status.as_str() {
            "applied" => ("ok", (changes && st.get("changed").and_then(Value::as_bool).unwrap_or(true)).then_some(Fate::Committed)),
            "failed" if st.get("cancelled").and_then(Value::as_bool) == Some(true) => ("cancelled", None),
            "failed" => ("failed", None),
            "unknown" => ("unknown", changes.then_some(Fate::Unknown)),
            "not-attempted" | "refused" => ("skipped", None),
            other => (if other == "running" { "unknown" } else { "pending" }, None),
        };
        let error = st.get("error").filter(|e| !e.is_null());
        RecordStep {
            n: st.get("n").and_then(Value::as_u64).unwrap_or(0) as u32,
            shape: s(st, "label").unwrap_or_default(),
            effect: Some(if changes { Effect::Change } else { Effect::Session }),
            status: status.into(),
            fate,
            ms: st.get("ms").and_then(Value::as_u64),
            note: s(st, "verified").or_else(|| s(st, "response")),
            error: error.and_then(|e| s(e, "message")),
            code: error.and_then(|e| s(e, "code")),
        }
    });
    let database = s(j, "database").unwrap_or_default();
    Some(Record {
        id: s(j, "runId")?,
        kind: "migration".into(),
        conn_id: s(j, "connId").unwrap_or_default(),
        conn_name: s(j, "connName").unwrap_or_default(),
        environment: s(j, "environment"),
        engine: "mysql".into(),
        targets: vec![database.clone()],
        database,
        started_at: j.get("startedAt").and_then(Value::as_i64).unwrap_or(0),
        finished_at: j.get("finishedAt").and_then(Value::as_i64),
        state: if s(j, "outcome").as_deref() == Some("running") { "interrupted".into() } else { "finished".into() },
        summary: s(j, "summary").unwrap_or_default(),
        steps: steps.collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The statements as the SQL page sends them (src/sql/scope.ts `script`): a MySQL DELIMITER line is the client's and
    /// never sent; between two, statements end at the delimiter in effect.
    pub(super) fn numbered(engine: &str, sql: &str) -> Vec<(u32, String)> {
        let (mut out, mut delim, mut chunk) = (vec![], ";".to_string(), String::new());
        let flush = |chunk: &mut String, delim: &str, out: &mut Vec<String>| {
            if delim == ";" {
                out.extend(lex::split(engine, chunk));
            } else {
                out.extend(chunk.split(delim).filter(|s| !s.trim().is_empty()).map(str::to_string));
            }
            chunk.clear();
        };
        for line in sql.trim_start_matches('\u{feff}').split_inclusive('\n') {
            match line.trim().get(..10) {
                Some(d) if engine == "mysql" && d.eq_ignore_ascii_case("delimiter ") => {
                    flush(&mut chunk, &delim, &mut out);
                    delim = line.trim()[10..].trim().to_string();
                }
                _ => chunk.push_str(line),
            }
        }
        flush(&mut chunk, &delim, &mut out);
        out.into_iter().enumerate().map(|(i, s)| (i as u32 + 1, s)).collect()
    }
    fn ctl(engine: &str, sql: &str) -> Ctl {
        kind(engine, sql).1
    }

    #[test]
    fn transaction_control_on_both_engines() {
        for e in ["postgres", "mysql"] {
            assert_eq!(ctl(e, "BEGIN"), Ctl::Begin);
            assert_eq!(ctl(e, "start transaction read write"), Ctl::Begin);
            assert_eq!(ctl(e, "COMMIT"), Ctl::Commit { chain: false });
            assert_eq!(ctl(e, "commit and chain"), Ctl::Commit { chain: true });
            assert_eq!(ctl(e, "COMMIT AND NO CHAIN"), Ctl::Commit { chain: false });
            assert_eq!(ctl(e, "rollback"), Ctl::Rollback { chain: false });
            assert_eq!(ctl(e, "ROLLBACK TO SAVEPOINT a"), Ctl::RollbackTo("A".into()));
            assert_eq!(ctl(e, "savepoint a"), Ctl::Savepoint("A".into()));
            assert_eq!(ctl(e, "RELEASE SAVEPOINT a"), Ctl::Release("A".into()));
        }
        assert_eq!(ctl("postgres", "END"), Ctl::Commit { chain: false });
        assert_eq!(ctl("postgres", "abort"), Ctl::Rollback { chain: false });
        assert_eq!(ctl("postgres", "PREPARE TRANSACTION 'x'"), Ctl::TwoPhase);
        assert_eq!(kind("postgres", "COMMIT PREPARED 'x'"), (Effect::Change, Ctl::Plain));
        // PostgreSQL DDL is transactional: no implicit commit.
        assert_eq!(kind("postgres", "ALTER TABLE t ADD c int"), (Effect::Change, Ctl::Plain));
        assert_eq!(kind("postgres", "DO $$ BEGIN COMMIT; END $$"), (Effect::Change, Ctl::Plain));
        assert_eq!(kind("postgres", "select * into t2 from t").0, Effect::Change);
        assert_eq!(kind("postgres", "with x as (delete from t returning *) select * from x").0, Effect::Change);
        assert_eq!(kind("postgres", "-- c\nSELECT 1").0, Effect::Read);
    }

    #[test]
    fn mysql_implicit_commits_and_session_statements() {
        for sql in ["ALTER TABLE t ADD c int", "create index i on t (c)", "DROP TABLE t", "TRUNCATE t", "RENAME TABLE a TO b", "GRANT SELECT ON *.* TO u", "ANALYZE TABLE t", "SET PASSWORD = 'x'", "LOAD INDEX INTO CACHE t", "/*!40000 ALTER TABLE t DISABLE KEYS */"] {
            assert_eq!(ctl("mysql", sql), Ctl::Implicit, "{sql}");
        }
        for sql in ["CREATE TEMPORARY TABLE t (a int)", "DROP TEMPORARY TABLE t", "insert into t values (1)", "UPDATE t SET a = 1", "REPLACE INTO t VALUES (1)"] {
            assert_eq!(kind("mysql", sql), (Effect::Change, Ctl::Plain), "{sql}");
        }
        assert_eq!(kind("mysql", "USE `bookshop`").0, Effect::Session);
        assert_eq!(kind("mysql", "SET @x = (SELECT 1)"), (Effect::Session, Ctl::Plain));
        assert_eq!(kind("mysql", "SELECT ROW_COUNT()").0, Effect::Read);
        assert_eq!(kind("mysql", "DO 0").0, Effect::Session);
        assert_eq!(ctl("mysql", "SET autocommit = 0"), Ctl::Autocommit(Some(false)));
        assert_eq!(ctl("mysql", "set @@session.autocommit=ON"), Ctl::Autocommit(Some(true)));
        assert_eq!(ctl("mysql", "SET SESSION autocommit = 1, sql_mode = ''"), Ctl::Autocommit(Some(true)));
        assert_eq!(ctl("mysql", "SET autocommit = @saved"), Ctl::Autocommit(None));
        assert_eq!(ctl("mysql", "SET @autocommit = 0"), Ctl::Plain);
        assert_eq!(ctl("mysql", "SET GLOBAL autocommit = 0"), Ctl::Plain);
        assert_eq!(ctl("mysql", "/*!40101 SET autocommit=0 */"), Ctl::Autocommit(Some(false)));
        assert_eq!(ctl("mysql", "LOCK TABLES t WRITE"), Ctl::Lock);
        assert_eq!(ctl("mysql", "CALL p()"), Ctl::Unsure);
        assert_eq!(ctl("mysql", "PREPARE s FROM @sql"), Ctl::Prepare("s".into(), PrepareFrom::Var("sql".into())));
        assert_eq!(ctl("mysql", "PREPARE `S` FROM 'select 1'"), Ctl::Prepare("s".into(), PrepareFrom::Text("'select 1'".into())));
        assert_eq!(ctl("mysql", "EXECUTE S"), Ctl::Execute("s".into()));
        assert_eq!(ctl("mysql", "DEALLOCATE PREPARE s"), Ctl::Deallocate("s".into()));
        assert_eq!(ctl("mysql", "DROP PREPARE s"), Ctl::Deallocate("s".into()));
        assert_eq!(unquote(r"'it''s \'x\'\n'"), "it's 'x'\n");
    }

    fn fates(engine: &str, sql: &str) -> Vec<Option<Fate>> {
        let stmts = numbered(engine, sql);
        let mut t = Track::new(engine == "mysql", stmts.len());
        let mut prepared = HashMap::new();
        for (i, (_, s)) in stmts.iter().enumerate() {
            let (mut e, mut c) = kind(engine, s);
            if let Ctl::Prepare(n, from) = &c {
                prepared.insert(n.clone(), prepared_text(engine, from));
            }
            if let Ctl::Execute(n) = &c {
                (e, c) = executed(engine, &prepared, n);
            }
            t.ok(i, e, &c);
        }
        t.fates
    }
    use Fate::*;

    #[test]
    fn blocks_implicit_commits_and_savepoints() {
        // MySQL: the ALTER commits the UPDATE before it; the INSERT after it waits for COMMIT.
        let f = fates("mysql", "START TRANSACTION; UPDATE t SET a = 1; ALTER TABLE t ADD c int; INSERT INTO t VALUES (2); COMMIT;");
        assert_eq!(f, [None, Some(Committed), Some(Committed), Some(Committed), None]);
        // PostgreSQL: DDL waits with the rest, and ROLLBACK undoes both.
        assert_eq!(fates("postgres", "BEGIN; ALTER TABLE t ADD c int; UPDATE t SET c = 1; ROLLBACK;"), [None, Some(RolledBack), Some(RolledBack), None]);
        // A second BEGIN commits the first block on MySQL, and is only a warning on PostgreSQL.
        assert_eq!(fates("mysql", "BEGIN; UPDATE t SET a = 1; BEGIN; UPDATE t SET a = 2; ROLLBACK;"), [None, Some(Committed), None, Some(RolledBack), None]);
        assert_eq!(fates("postgres", "BEGIN; UPDATE t SET a = 1; BEGIN; UPDATE t SET a = 2; ROLLBACK;"), [None, Some(RolledBack), None, Some(RolledBack), None]);
        // Savepoints: ROLLBACK TO undoes what came after it only.
        assert_eq!(fates("postgres", "BEGIN; INSERT INTO t VALUES (1); SAVEPOINT s; INSERT INTO t VALUES (2); ROLLBACK TO SAVEPOINT s; INSERT INTO t VALUES (3); COMMIT;"), [None, Some(Committed), None, Some(RolledBack), None, Some(Committed), None]);
        // autocommit = 0: every change waits for COMMIT; SET autocommit = 1 commits.
        assert_eq!(fates("mysql", "SET autocommit = 0; UPDATE t SET a = 1; COMMIT; UPDATE t SET a = 2; SET autocommit = 1; UPDATE t SET a = 3;"), [None, Some(Committed), None, Some(Committed), None, Some(Committed)]);
        // Left open: still pending (the run rolls it back at its end).
        assert_eq!(fates("mysql", "UPDATE t SET a = 1; START TRANSACTION; UPDATE t SET a = 2;"), [Some(Committed), None, Some(Pending)]);
        // EXECUTE of a prepared DDL commits implicitly; a prepared DO changes nothing.
        assert_eq!(fates("mysql", "BEGIN; UPDATE t SET a = 1; PREPARE s FROM 'ALTER TABLE t ADD c int'; EXECUTE s; PREPARE d FROM 'DO 0'; EXECUTE d;"), [None, Some(Committed), None, Some(Committed), None, None]);
        // CALL: unsure, pending until the server says.
        assert_eq!(fates("mysql", "UPDATE t SET a = 1; CALL p(); UPDATE t SET a = 2;"), [Some(Committed), Some(Pending), Some(Pending)]);
    }

    #[test]
    fn lost_answers() {
        // A COMMIT with no answer: what it would have committed is unknown.
        let mut t = Track::new(false, 3);
        t.ok(0, Effect::Control, &Ctl::Begin);
        t.ok(1, Effect::Change, &Ctl::Plain);
        t.lost(2, Effect::Control, &Ctl::Commit { chain: false });
        assert_eq!(t.fates, [None, Some(Unknown), None]);
        // A change inside the transaction with no answer: nothing was committed.
        let mut t = Track::new(true, 3);
        t.ok(0, Effect::Control, &Ctl::Begin);
        t.ok(1, Effect::Change, &Ctl::Plain);
        t.lost(2, Effect::Change, &Ctl::Plain);
        assert_eq!(t.fates, [None, Some(RolledBack), Some(RolledBack)]);
        // A change on its own (autocommit), or a MySQL DDL: unknown, and the DDL's implicit commit too.
        let mut t = Track::new(true, 3);
        t.ok(0, Effect::Control, &Ctl::Begin);
        t.ok(1, Effect::Change, &Ctl::Plain);
        t.lost(2, Effect::Change, &Ctl::Implicit);
        assert_eq!(t.fates, [None, Some(Unknown), Some(Unknown)]);
    }

    #[test]
    fn review_of_the_bookshop_migration() {
        let sql = include_str!("../fixtures/scripts/bookshop-loyalty-migration.sql");
        let stmts = numbered("mysql", sql);
        let r = review("mysql", &stmts, "bookshop");
        let begins: Vec<u32> = stmts.iter().filter(|(_, s)| ctl("mysql", s) == Ctl::Begin).map(|(n, _)| *n).collect();
        assert_eq!(begins.len(), 4);
        // Each block's first ALTER TABLE commits implicitly, ending the transaction at once: everything after it in the
        // block commits as it runs, and its COMMIT commits nothing.
        assert_eq!(r.implicit, begins.iter().map(|b| b + 1).collect::<Vec<_>>());
        assert_eq!(r.blocks, begins.iter().map(|&b| (b, Some(b + 1))).collect::<Vec<_>>());
        assert_eq!(r.changes, r.autocommit.len());
        assert!(r.unsure.is_empty() && r.rollbacks.is_empty() && r.dynamic.is_empty());
        assert_eq!(r.targets, ["bookshop"]);
        // P1–P5 (6), six SELECT ROW_COUNT() checks, Q1–Q7 (7).
        assert_eq!(r.effects.iter().filter(|e| **e == Effect::Read).count(), 19);
    }

    #[test]
    fn review_names_what_matters() {
        let r = review("mysql", &numbered("mysql", "START TRANSACTION; UPDATE t SET a = 1; ALTER TABLE t ADD c int; INSERT INTO t VALUES (1); COMMIT; BEGIN; DELETE FROM t;"), "app");
        assert_eq!(r.implicit, [3]);
        assert_eq!(r.blocks, [(1, Some(3)), (6, None)]);
        assert_eq!(r.autocommit, [3, 4]);
        assert_eq!(r.destructive, [2, 7], "UPDATE and DELETE of every row");
        let r = review("postgres", &numbered("postgres", "BEGIN; ALTER TABLE t ADD c int; COMMIT; BEGIN; UPDATE t SET c = 1; ROLLBACK;"), "app");
        assert_eq!((r.blocks.clone(), r.rollbacks.clone(), r.autocommit.len(), r.changes), (vec![(1, Some(3)), (4, Some(6))], vec![6], 0, 2));
        assert_eq!((r.targets, r.destructive), (vec!["app".to_string()], vec![5]));
    }

    #[test]
    fn target_databases() {
        let targets = |db: &str, sql: &str| {
            let r = review("mysql", &numbered("mysql", sql), db);
            (r.targets, r.dynamic)
        };
        let none: Vec<u32> = vec![];
        assert_eq!(targets("app", "select 1"), (vec![], none.clone()), "names no table");
        assert_eq!(targets("app", "update t set a = 1"), (vec!["app".into()], none.clone()));
        assert_eq!(targets("app", "USE other; update t set a = 1; insert into `third`.`x` select * from app.y join fourth.z"), (vec!["other".into(), "app".into(), "fourth".into(), "third".into()], none.clone()));
        assert_eq!(targets("", "insert into a.t values (1); delete x from b.t x join c.u on 1"), (vec!["a".into(), "b".into(), "c".into()], none.clone()), "no default database: only the named ones");
        assert_eq!(targets("app", "select * from information_schema.tables; drop database if exists scratch"), (vec!["scratch".into()], none.clone()));
        assert_eq!(targets("app", "create table s.t (a int references r.p (id)); create index i on q.t (a); rename table m.a to n.b; truncate table o.t"), (vec!["r".into(), "s".into(), "q".into(), "m".into(), "n".into(), "o".into()], none.clone()));
        assert_eq!(targets("app", "select * from t for update; insert into t values (1) on duplicate key update a = 2"), (vec!["app".into()], none.clone()));
        // Decided at run time: a CALL, an EXECUTE of SQL in a variable. A prepared literal is read.
        assert_eq!(targets("app", "call p(); set @q = 'drop table x'; prepare s from @q; execute s; prepare k from 'delete from k.t'; execute k"), (vec!["k".into()], vec![1, 4]));
        let r = review("mysql", &numbered("mysql", "prepare k from 'truncate t'; execute k; alter table t drop column c; alter table t drop index i; drop temporary table x"), "app");
        assert_eq!(r.destructive, [2, 3]);
    }

    #[test]
    fn adding_columns_removes_no_data() {
        for (engine, sql) in [
            ("mysql", "ALTER TABLE ux_db.m1 ADD COLUMN after_shot int"),
            ("mysql", "alter table t add column c int not null default 0 after b, add index i (c)"),
            ("mysql", "alter table t add c varchar(20) default 'drop', algorithm=instant"),
            ("mysql", "alter table t add column dropped_at datetime, drop index old_i, drop foreign key fk, drop primary key, alter column c drop default"),
            ("mysql", "alter table t add column `drop` int, add constraint fk foreign key (c) references p (id) on delete cascade on update set null"),
            ("postgres", "alter table t add column c int"),
            ("postgres", "alter table t add column if not exists c int not null default 1, alter column d drop not null, alter column e drop default, drop constraint t_ck"),
            ("postgres", "alter table t add column \"drop\" text, alter column f drop expression, alter column g drop identity if exists"),
        ] {
            assert!(!destroys(engine, sql), "{engine}: {sql}");
        }
        for (engine, sql) in [("mysql", "alter table t add column c int, drop column d"), ("mysql", "alter table t drop d"), ("postgres", "alter table t drop column if exists d"), ("postgres", "alter table t add column c int, drop d")] {
            assert!(destroys(engine, sql), "{engine}: {sql}");
        }
    }

    #[test]
    fn ef_core_idempotent_scripts() {
        // As `dotnet ef migrations script --idempotent` (Pomelo) generates them for an invented bookshop model: every migration step is
        // a procedure created between DELIMITER lines, then called and dropped. Counts as the editor splits them
        // (dev/statements-check.ts asserts the same).
        for (sql, sent, creates, calls) in [(include_str!("../fixtures/scripts/bookshop-ef-idempotent-range.sql"), 120, 30, 28), (include_str!("../fixtures/scripts/bookshop-ef-idempotent-all.sql"), 613, 153, 151)] {
            let stmts = numbered("mysql", sql);
            assert_eq!(stmts.len(), sent);
            let bodies: Vec<&String> = stmts.iter().map(|(_, s)| s).filter(|s| s.trim_start().starts_with("CREATE PROCEDURE")).collect();
            assert_eq!(bodies.len(), creates);
            assert!(bodies.iter().all(|s| s.trim_end().ends_with("END")), "a body is one statement");
            let r = review("mysql", &stmts, "app");
            assert_eq!((r.unsure.len(), r.dynamic.len()), (calls, calls), "what a CALL does is the server's to tell");
            assert_eq!(r.targets, ["app"]);
            assert!(r.destructive.is_empty(), "DROP PROCEDURE removes no data");
        }
    }

    #[test]
    fn shapes_and_old_journals() {
        assert_eq!(shape("mysql", "UPDATE t\n  SET email = 'a@b.c' -- who\n WHERE id = 42"), "UPDATE t SET email = ? /* … */ WHERE id = ?");
        assert!(shape("postgres", &"select 1, ".repeat(100)).ends_with('…'));
        let dir = std::env::temp_dir().join(format!("loupe-runs-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        // migrations.json as Loupe 0.14 wrote it.
        let old = r#"[{"runId":"m1","connId":"c","connName":"Local","environment":"local","database":"shop","account":"loupe@%","startedAt":10,"finishedAt":20,"outcome":"partial","summary":"Statement 2 failed.","migrations":[],"steps":[{"n":1,"kind":"add-column","label":"ALTER TABLE `t` ADD COLUMN `c`","object":"shop.t","status":"applied","startedAt":11,"ms":5,"response":"OK, 0 rows affected","error":null,"verified":null},{"n":2,"kind":"insert","label":"INSERT INTO `h`","object":"shop.h","status":"failed","startedAt":12,"ms":1,"response":null,"error":{"code":"1062","message":"Duplicate entry","detail":null},"verified":null},{"n":3,"kind":"other","label":"USE `x`","object":"","status":"not-attempted","startedAt":null,"ms":null,"response":"Not attempted.","error":null,"verified":null,"effect":false}]}]"#;
        std::fs::write(dir.join("migrations.json"), old).unwrap();
        let runs: Vec<Record> = all_runs(&dir).collect();
        assert_eq!(runs.len(), 1);
        let m = &runs[0];
        assert_eq!((m.kind.as_str(), m.database.as_str(), m.state.as_str()), ("migration", "shop", "finished"));
        assert_eq!(m.steps.iter().map(|s| (s.status.as_str(), s.fate)).collect::<Vec<_>>(), [("ok", Some(Committed)), ("failed", None), ("skipped", None)]);
        assert_eq!(m.steps[1].code.as_deref(), Some("1062"));
        assert_eq!(std::fs::read_to_string(dir.join("migrations.json")).unwrap(), old, "never written");
        // A run Loupe stopped in the middle of: the next launch says so, and what it reached stays, with what its
        // steps file adds (statement 2 started; a last line cut short by the crash is left out).
        std::fs::create_dir_all(dir.join(RUNS_DIR)).unwrap();
        let step = |n: u32, status: &str, fate: Option<Fate>| RecordStep { n, shape: "UPDATE t SET a = ?".into(), effect: Some(Effect::Change), status: status.into(), fate, ms: None, note: None, error: None, code: None };
        let rec = Record { id: "r1".into(), kind: "script".into(), conn_id: "c".into(), conn_name: "Local".into(), environment: None, engine: "mysql".into(), database: "shop".into(), targets: vec!["shop".into()], started_at: 30, finished_at: None, state: "running".into(), summary: String::new(), steps: vec![step(1, "ok", Some(Pending)), step(2, "pending", None), step(3, "pending", None)] };
        let file = dir.join(RUNS_DIR).join("30-r1.json");
        write_atomic(&file, &rec);
        std::fs::write(steps_file(&file), "{\"i\":1,\"effect\":\"change\",\"status\":\"running\",\"fate\":null,\"ms\":null,\"note\":null,\"error\":null,\"code\":null}\n{\"i\":1,\"effect\":\"change\",\"sta").unwrap();
        assert_eq!(super::runs(&dir, None, None, 10).iter().map(|h| (h.id.as_str(), h.count, h.outcome)).collect::<Vec<_>>(), [("r1", 3, "ok"), ("m1", 3, "bad")]);
        recover(&dir);
        assert!(!steps_file(&file).exists(), "put together into the run's file");
        let runs: Vec<Record> = all_runs(&dir).collect();
        assert_eq!(runs.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["r1", "m1"], "newest first");
        let r = &runs[0];
        assert_eq!(r.state, "interrupted");
        assert_eq!(r.steps.iter().map(|s| (s.status.as_str(), s.fate)).collect::<Vec<_>>(), [("ok", Some(Unknown)), ("unknown", Some(Unknown)), ("skipped", None)]);
        assert!(r.summary.starts_with("Loupe stopped while statement 2 ran."), "{}", r.summary);
        // History's list: newest first, by connection, by text, a page at a time; one run read whole.
        assert_eq!(runs_ids(&dir, None, None, 1), ["r1"]);
        assert_eq!(runs_ids(&dir, Some("c"), Some("2 FAILED"), 10), ["m1"], "the summary, any case");
        assert_eq!(runs_ids(&dir, None, Some("set a ="), 10), ["r1"], "a statement's shape");
        assert!(runs_ids(&dir, Some("other"), None, 10).is_empty());
        assert_eq!(super::runs(&dir, None, None, 10)[0].outcome, "interrupted");
        assert_eq!(run_record(&dir, "m1").unwrap().steps.len(), 3);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn runs_ids(dir: &Path, conn: Option<&str>, q: Option<&str>, limit: usize) -> Vec<String> {
        super::runs(dir, conn, q, limit).into_iter().map(|h| h.id).collect()
    }

    #[test]
    fn summaries() {
        let s = |status: &'static str, fate: Option<Fate>| Step { i: 0, n: 0, effect: Effect::Change, status, fate, ms: None, note: None, error: None };
        let mut steps = vec![s("ok", Some(Committed)), s("ok", Some(RolledBack)), s("failed", None), s("skipped", None)];
        for (i, x) in steps.iter_mut().enumerate() {
            x.n = i as u32 + 1;
        }
        assert_eq!(summary(&steps, None), "Statement 3 failed. 1 change committed, 1 rolled back. 1 statement not run.");
        steps[2].status = "unknown";
        steps[2].fate = Some(Unknown);
        assert_eq!(summary(&steps, None), "No answer came for statement 3. 1 change committed, 1 rolled back, 1 with unknown outcome. 1 statement not run. Check the database before running anything again.");
        let ok = vec![s("ok", Some(RolledBack)), s("ok", None)];
        assert_eq!(summary(&ok, Some(1)), "Ran 2 statements. 1 change rolled back. The script ended inside the transaction begun at statement 1, so it was rolled back, as when a client's input ends without COMMIT.");
        assert_eq!(summary(&[s("ok", None)], None), "Ran 1 statement. Nothing changed.");
    }
}

/// Against the dev databases (`docker compose -f dev/docker-compose.yml up -d`), each on an isolated database and
/// account made as admin and dropped at the end. Run with `cargo test --lib script::live -- --ignored --test-threads=1`.
#[cfg(test)]
mod live {
    use super::*;
    use serde_json::json;

    const MY_ROOT: (u16, &str, &str) = (53316, "root", "root-dev");

    fn cfg(engine: &str, database: &str, user: &str, env: &str) -> ConnConfig {
        let port = if engine == "postgres" { 55442 } else { 53316 };
        ConnConfig { id: format!("script-{engine}-{env}"), name: format!("{user} ({env})"), engine: engine.into(), host: "127.0.0.1".into(), port, database: database.into(), user: user.into(), ssl: "require".into(), environment: Some(env.into()), ..Default::default() }
    }
    async fn admin(engine: &str, database: &str, sqls: &[&str]) {
        if engine == "postgres" {
            let mut c = PgConnection::connect(&format!("postgres://postgres:postgres-dev@127.0.0.1:55442/{database}?sslmode=require")).await.unwrap();
            for s in sqls {
                c.execute(*s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
            }
        } else {
            let root = ConnConfig { engine: "mysql".into(), host: "127.0.0.1".into(), port: MY_ROOT.0, user: MY_ROOT.1.into(), ssl: "prefer".into(), ..Default::default() };
            let mut c = MySqlConnection::connect_with(&db::my_options(&root, database, MY_ROOT.2)).await.unwrap();
            for s in sqls {
                c.execute(*s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
            }
        }
    }
    /// One value, read as admin.
    async fn value(engine: &str, database: &str, sql: &str) -> Value {
        let s = db::open(&cfg(engine, database, if engine == "postgres" { "postgres" } else { "root" }, "local"), database, if engine == "postgres" { "postgres-dev" } else { "root-dev" }, 1).await.unwrap();
        let e = db::execute(&s, &Registry::default(), sql, "v", 10_000, 10, "query").await.unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        s.close().await;
        e.rows.first().and_then(|r| r.first()).cloned().unwrap_or(Value::Null)
    }
    struct Lab {
        cfg: ConnConfig,
        pw: &'static str,
        sess: Arc<Session>,
        reg: Registry,
        scripts: Scripts,
        /// Where the runs are kept (History).
        dir: std::path::PathBuf,
    }
    impl Lab {
        async fn new(c: ConnConfig, pw: &'static str) -> Lab {
            let sess = Arc::new(db::open(&c, &c.database.clone(), pw, 2).await.unwrap());
            let dir = std::env::temp_dir().join(format!("loupe-live-runs-{}", uuid::Uuid::new_v4().simple()));
            Lab { cfg: c, pw, sess, reg: Registry::default(), scripts: Scripts::default(), dir }
        }
        async fn run(&self, sql: &str) -> (Update, Vec<Update>) {
            let stmts = super::tests::numbered(self.sess.engine(), sql);
            self.run_stmts(&stmts, "run").await
        }
        async fn run_stmts(&self, stmts: &[(u32, String)], rid: &str) -> (Update, Vec<Update>) {
            let seen = Mutex::new(vec![]);
            let u = run(&self.scripts, &self.cfg, &self.sess, self.pw, &self.reg, stmts, rid, 100, Some(&self.dir), &|u| seen.lock().unwrap().push(u.clone())).await.unwrap();
            let seen = seen.into_inner().unwrap();
            self.same_everywhere(rid, &u, &seen);
            (u, seen)
        }
        /// Every run's answer, what History keeps of it, and what the page put together from its updates (each carries
        /// only what changed) agree. The page's picture may lag only where the run's end decides: statements never
        /// reached become skipped, one left running unknown, and changes still pending get their fate.
        fn same_everywhere(&self, rid: &str, u: &Update, seen: &[Update]) {
            let kept = run_record(&self.dir, rid).expect("History keeps the run");
            let k: Vec<(&str, Option<Fate>, Option<&str>)> = kept.steps.iter().map(|s| (s.status.as_str(), s.fate, s.note.as_deref())).collect();
            let w: Vec<(&str, Option<Fate>, Option<&str>)> = u.steps.iter().map(|s| (s.status, s.fate, s.note.as_deref())).collect();
            assert_eq!(k, w, "History keeps what the run answered");
            assert_eq!((kept.state.as_str(), kept.summary.as_str()), ("finished", u.summary.as_str()));
            assert!(!steps_file(&self.dir.join(RUNS_DIR).join(format!("{}-{rid}.json", kept.started_at))).exists(), "the steps file goes at the end");
            let mut page: Vec<(&str, Option<Fate>)> = vec![("pending", None); u.steps.len()];
            for x in seen.iter().filter(|x| !x.done) {
                for s in &x.steps {
                    page[s.i] = (s.status, s.fate);
                }
            }
            for (p, s) in page.iter().zip(&u.steps) {
                let status = p.0 == s.status || (p.0 == "pending" && s.status == "skipped") || (p.0 == "running" && s.status == "unknown");
                assert!(status && (p.1 == s.fate || matches!(p.1, None | Some(Fate::Pending))), "statement {}: the page had {p:?}, the run ended {:?}", s.n, (s.status, s.fate));
            }
        }
        /// The run History kept last.
        fn kept(&self) -> Record {
            all_runs(&self.dir).next().unwrap()
        }
    }
    impl Drop for Lab {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
    fn statuses(u: &Update) -> Vec<&str> {
        u.steps.iter().map(|s| s.status).collect()
    }
    fn fates(u: &Update) -> Vec<Option<Fate>> {
        u.steps.iter().map(|s| s.fate).collect()
    }
    /// The rows statement `n` returned (first column), from the progress updates.
    fn rows_of(seen: &[Update], n: usize) -> Vec<Value> {
        seen.iter().find(|u| u.at == Some(n - 1)).and_then(|u| u.result.as_ref()).map(|r| r.rows.iter().map(|r| r[0].clone()).collect()).unwrap_or_default()
    }
    use Fate::*;

    /// The synthetic bookshop migration (src-tauri/fixtures/scripts/bookshop-loyalty-migration.sql), byte for byte, on a
    /// `bookshop` database shaped as the script expects: four START TRANSACTION … COMMIT blocks MySQL commits implicitly
    /// at their first ALTER TABLE, a JSON_TABLE conversion, ROW_COUNT() checks, foreign keys, and read-only pre- and
    /// post-checks. Run once (everything applies), again (the first ALTER TABLE fails: nothing changes), and on a copy
    /// holding an orphan order line (blocks 1–3 apply, block 4's second foreign key fails, nothing after it runs).
    #[tokio::test]
    #[ignore]
    async fn bookshop_migration_exactly_as_written() {
        crate::history::init(std::env::temp_dir().join(format!("loupe-live-script-bookshop-{}", std::process::id())));
        let sql = include_str!("../fixtures/scripts/bookshop-loyalty-migration.sql");
        let stmts = super::tests::numbered("mysql", sql);
        assert_eq!(stmts.iter().map(|(_, s)| s.as_str()).collect::<String>(), sql.trim_end(), "the statements are the file, byte for byte");
        assert_eq!(stmts.len(), 45);
        let n_of = |head: &str| stmts.iter().position(|(_, s)| s.contains(head)).unwrap() + 1;
        let schema = |orphan: bool| {
            let mut s = vec![
                "drop database if exists bookshop",
                "create database bookshop",
                "create table bookshop.`__EFMigrationsHistory` (MigrationId varchar(150) not null primary key, ProductVersion varchar(32) not null)",
                "insert into bookshop.`__EFMigrationsHistory` values ('20260301090000_Initial', '9.0.8'), ('20260901090000_AddOrderLines', '9.0.8'), ('20261015080000_AddGiftCards', '9.0.8')",
                "create table bookshop.customers (id int primary key, email varchar(200) not null, discount_pct tinyint not null default 0)",
                "create table bookshop.books (id int primary key, title varchar(200) not null, tags json null)",
                "create table bookshop.orders (id int primary key, customer_id int not null)",
                "create table bookshop.order_lines (id int primary key, order_id int not null, book_id int not null)",
                "create table bookshop.gift_cards (id varchar(20) primary key, meta json null)",
                "insert into bookshop.customers values (1, 'ada@bookshop.test', 0), (2, 'ben@bookshop.test', 5), (3, 'cy@bookshop.test', 15), (4, 'founder@bookshop.test', 0), (5, 'dee@bookshop.test', 10)",
                r#"insert into bookshop.books values (1, 'Dune', '["Classic", "SciFi"]'), (2, 'Emma', '["classic"]'), (3, 'Atlas', null)"#,
                "insert into bookshop.orders values (1, 1), (2, 3)",
                "insert into bookshop.order_lines values (1, 1, 1), (2, 1, 2), (3, 2, 1)",
                r#"insert into bookshop.gift_cards values ('gc-1', '{"currency": "EUR"}'), ('gc-2', null), ('gc-3', '{"currency": "GBP"}')"#,
                "drop user if exists shop_run",
                "create user shop_run identified by 'shop-run'",
                "grant all on bookshop.* to shop_run",
            ];
            if orphan {
                s.push("insert into bookshop.order_lines values (4, 2, 99)");
            }
            s
        };
        let q = |sql: &'static str| value("mysql", "bookshop", sql);
        admin("mysql", "mysql", &schema(false)).await;
        // The connection selects no database: the script's own USE does.
        let lab = Lab::new(cfg("mysql", "", "shop_run", "local"), "shop-run").await;

        // 1. Everything applies, in order, every change committed (MySQL commits each block at its first ALTER TABLE,
        // and everything after it as it runs).
        let (u, seen) = lab.run_stmts(&stmts, "shop1").await;
        assert!(statuses(&u).iter().all(|s| *s == "ok"), "{}: {:?}", u.summary, u.steps.iter().find(|s| s.status != "ok"));
        assert!(u.steps.iter().all(|s| s.fate.is_none_or(|f| f == Committed)), "{:?}", fates(&u));
        let changes = u.steps.iter().filter(|s| s.effect == Effect::Change).count();
        assert_eq!(u.summary, format!("Ran 45 statements. {changes} changes committed."));
        // Its own checks, as the script expects them: P1 the last migration; the ROW_COUNT()s (the client counts
        // matched rows, as Loupe's connections do; the last UPDATE matches no card); Q1 four history rows; Q3 the tiers;
        // Q4–Q6 0; Q7 two keys.
        assert_eq!(rows_of(&seen, 2), [json!("20261015080000_AddGiftCards")]);
        let counts: Vec<Value> = (1..=stmts.len()).filter(|&n| stmts[n - 1].1.contains("SELECT\n  ROW_COUNT()")).flat_map(|n| rows_of(&seen, n)).collect();
        assert_eq!(counts, [json!(3), json!(1), json!(3), json!(2), json!(2), json!(0)]);
        assert_eq!(rows_of(&seen, n_of("MigrationId >= '20261101'")).len(), 4);
        let mut tiers = seen.iter().find(|u| u.at == Some(n_of("Q3. Tier conversion") - 1)).unwrap().result.clone().unwrap().rows;
        tiers.sort_by_key(|r| r[0].as_i64());
        assert_eq!(tiers, [vec![json!(0), json!(1)], vec![json!(1), json!(1)], vec![json!(2), json!(2)], vec![json!(3), json!(1)]], "15% and 10% are tier 2, the founder tier 3");
        for head in ["Q4. Every tagged book", "Q5. Tags are lower case", "Q6. Every gift card"] {
            assert_eq!(rows_of(&seen, n_of(head)), [json!(0)], "{head}");
        }
        assert_eq!(rows_of(&seen, n_of("Q7. Two foreign keys")).len(), 2);
        assert_eq!(q("select group_concat(tag order by book_id, tag) from book_tags").await, json!("classic,scifi,classic"));
        assert_eq!(q("select group_concat(currency order by id) from gift_cards").await, json!("EUR,USD,GBP"));
        // History kept it: every statement's shape and outcome, values masked.
        let kept = lab.kept();
        assert_eq!((kept.state.as_str(), kept.summary.as_str(), kept.steps.len(), kept.targets.clone()), ("finished", u.summary.as_str(), 45, vec!["bookshop".to_string()]));
        assert!(kept.steps.iter().zip(&u.steps).all(|(k, s)| k.status == s.status && k.fate == s.fate));
        assert!(!kept.steps.iter().any(|s| s.shape.contains("founder@bookshop.test") || s.shape.contains("gc-legacy-001")), "values are masked");

        // 2. Unchanged, again: the first ALTER TABLE finds its column and fails; nothing changed, nothing after it ran.
        let (u, _) = lab.run_stmts(&stmts, "shop2").await;
        let failed = u.steps.iter().position(|s| s.status == "failed").unwrap() + 1;
        assert_eq!(failed, n_of("ALTER TABLE `customers`\nADD `loyalty_tier`"), "{}", u.summary);
        assert_eq!(u.steps[failed - 1].error.as_ref().and_then(|e| e.code.as_deref()), Some("1060"));
        assert_eq!(u.summary, format!("Statement {failed} failed. Nothing changed. {} statements not run.", 45 - failed));
        assert_eq!(q("select count(*) from `__EFMigrationsHistory`").await, json!(7));

        // 3. A copy with an order line whose book is gone (P4 counts it; the pre-checks only report): blocks 1–3 apply
        // and stay; block 4's first foreign key is added and committed, its second fails.
        admin("mysql", "mysql", &schema(true)).await;
        let (u, _) = lab.run_stmts(&stmts, "shop3").await;
        let fk = n_of("FK_order_lines_orders_order_id");
        let failed = u.steps.iter().position(|s| s.status == "failed").unwrap() + 1;
        assert_eq!(failed, fk + 1, "the orders key needs nothing missing; the books one does: {}", u.summary);
        assert!(u.steps[..fk].iter().all(|s| s.status == "ok" && s.fate.is_none_or(|f| f == Committed)));
        assert_eq!(u.steps[fk - 1].fate, Some(Committed), "the first key was added, and committed");
        assert!(u.steps[failed..].iter().all(|s| s.status == "skipped"));
        assert_eq!(q("select count(*) from `__EFMigrationsHistory` where MigrationId like '202611%'").await, json!(3), "three new rows, not the fourth");
        assert_eq!(q("select count(*) from customers where loyalty_tier = 3").await, json!(1));
        let kept = lab.kept();
        assert_eq!((kept.steps[failed - 1].status.as_str(), kept.steps[failed - 1].code.as_deref()), ("failed", Some("1452")));

        lab.sess.close().await;
        admin("mysql", "mysql", &["drop database bookshop", "drop user shop_run"]).await;
    }

    /// The guarded index script (src-tauri/fixtures/scripts/bookshop-lookup-indexes.sql), byte for byte:
    /// conditional DDL through SET @sql := IF(…) / PREPARE … FROM @sql / EXECUTE, on a `bookshop` copy,
    /// first without the indexes (each EXECUTE creates one, which MySQL commits), then with them (each runs DO 0).
    /// What an EXECUTE ran is read from performance_schema over the run's second connection: without the privilege to
    /// read it, the server's state at the end decides; with it, a DO 0 is known to change nothing.
    #[tokio::test]
    #[ignore]
    async fn bookshop_lookup_indexes_exactly_as_written() {
        crate::history::init(std::env::temp_dir().join(format!("loupe-live-script-indexes-{}", std::process::id())));
        let stmts = super::tests::numbered("mysql", include_str!("../fixtures/scripts/bookshop-lookup-indexes.sql"));
        assert_eq!(stmts.len(), 18);
        admin("mysql", "mysql", &[
            "drop database if exists bookshop",
            "create database bookshop",
            "create table bookshop.order_lines (id int primary key, order_id int not null, book_id int not null)",
            "create table bookshop.reviews (id int primary key, customer_id int not null, rating int not null)",
            "create table bookshop.shipments (id int primary key, order_id int not null)",
            "create table bookshop.`__EFMigrationsHistory` (MigrationId varchar(150) not null primary key, ProductVersion varchar(32) not null)",
            "drop user if exists idx_run",
            "create user idx_run identified by 'idx-run'",
            "grant all on bookshop.* to idx_run",
        ])
        .await;
        let lab = Lab::new(cfg("mysql", "", "idx_run", "local"), "idx-run").await;
        let indexes = || value("mysql", "bookshop", "select count(*) from information_schema.statistics where table_schema = 'bookshop' and index_name like '%_Lookup'");
        let executes = [5, 10, 15];
        let r = review("mysql", &stmts, "");
        assert_eq!((r.targets, r.dynamic), (vec!["bookshop".to_string()], executes.map(|n| n as u32).to_vec()), "the EXECUTEs run SQL built at run time");

        let (u, seen) = lab.run_stmts(&stmts, "idx1").await;
        assert!(statuses(&u).iter().all(|s| *s == "ok"), "{}", u.summary);
        assert!(executes.iter().all(|&n| u.steps[n - 1].fate == Some(Committed) && u.steps[n - 1].effect == Effect::Change), "each EXECUTE ran a CREATE INDEX: {:?}", fates(&u));
        assert_eq!(indexes().await, json!(3));
        assert_eq!(rows_of(&seen, 18), [json!("20261110080000_AddLookupIndexes")]);

        // Again: each EXECUTE runs DO 0. Unread, it may have changed anything, and committed it (no transaction is open
        // at the end); read, it changed nothing.
        let (u, seen) = lab.run_stmts(&stmts, "idx2").await;
        assert!(statuses(&u).iter().all(|s| *s == "ok"), "{}", u.summary);
        assert!(executes.iter().all(|&n| u.steps[n - 1].fate == Some(Committed) && u.steps[n - 1].effect == Effect::Change), "{:?}", fates(&u));
        assert_eq!(seen.iter().find(|x| x.at == Some(16)).unwrap().result.as_ref().unwrap().row_count, 0, "INSERT IGNORE of a row already there");
        admin("mysql", "mysql", &["grant select on performance_schema.* to idx_run"]).await;
        let (u, _) = lab.run_stmts(&stmts, "idx3").await;
        assert!(executes.iter().all(|&n| u.steps[n - 1].fate.is_none() && u.steps[n - 1].effect == Effect::Session), "each EXECUTE ran DO 0: {:?}", fates(&u));
        assert_eq!(indexes().await, json!(3));

        lab.sess.close().await;
        admin("mysql", "mysql", &["drop database bookshop", "drop user idx_run"]).await;
    }

    /// The bookshop EF Core migrations as `dotnet ef migrations script --idempotent` writes them (Pomelo):
    /// DELIMITER, a procedure per migration step, CALL, DROP PROCEDURE. Every migration on an empty database, then the
    /// same script again (each step finds its migration recorded and does nothing), then the range script.
    #[tokio::test]
    #[ignore]
    async fn ef_core_idempotent_migrations() {
        crate::history::init(std::env::temp_dir().join(format!("loupe-live-script-ef-{}", std::process::id())));
        admin("mysql", "mysql", &["drop database if exists ef_lab", "create database ef_lab", "drop user if exists ef_run", "create user ef_run identified by 'ef-run'", "grant all on ef_lab.* to ef_run"]).await;
        let lab = Lab::new(cfg("mysql", "ef_lab", "ef_run", "local"), "ef-run").await;
        let all = super::tests::numbered("mysql", include_str!("../fixtures/scripts/bookshop-ef-idempotent-all.sql"));
        let migrations = || value("mysql", "ef_lab", "select count(*) from `__EFMigrationsHistory`");
        let tables = || value("mysql", "ef_lab", "select count(*) from information_schema.tables where table_schema = 'ef_lab'");

        let (u, _) = lab.run_stmts(&all, "ef1").await;
        assert!(statuses(&u).iter().all(|s| *s == "ok"), "{}: {:?}", u.summary, u.steps.iter().find(|s| s.status != "ok"));
        assert!(u.steps.iter().all(|s| s.fate.is_none_or(|f| f == Committed)), "{:?}", fates(&u));
        let (done, made) = (migrations().await, tables().await);
        assert!(done.as_i64().unwrap() > 50 && made.as_i64().unwrap() > 20, "{done} migrations, {made} tables");
        assert_eq!(value("mysql", "ef_lab", "select count(*) from information_schema.routines where routine_schema = 'ef_lab'").await, json!(0), "every procedure it made, the script dropped");

        let (u, _) = lab.run_stmts(&all, "ef2").await;
        assert!(statuses(&u).iter().all(|s| *s == "ok"), "{}", u.summary);
        assert_eq!((migrations().await, tables().await), (done.clone(), made.clone()), "idempotent: nothing more");

        let range = super::tests::numbered("mysql", include_str!("../fixtures/scripts/bookshop-ef-idempotent-range.sql"));
        let (u, _) = lab.run_stmts(&range, "ef3").await;
        assert!(statuses(&u).iter().all(|s| *s == "ok"), "{}", u.summary);
        assert_eq!(migrations().await, done);
        assert_eq!(lab.kept().steps.len(), range.len());

        lab.sess.close().await;
        admin("mysql", "mysql", &["drop database ef_lab", "drop user ef_run"]).await;
    }

    /// Native transactions on both engines (isolated `script_lab` database, `script_rw` account): several blocks,
    /// savepoints, MySQL's implicit commits (also of a DDL that fails) and autocommit = 0, session state between
    /// statements with nothing of Loupe's in between (ROW_COUNT, prepared statements, variables), failures midway, a
    /// COMMIT the server refuses, a script that ends inside a transaction, Cancel, a connection killed mid-statement,
    /// Production's one confirmation (no typing), and one script per connection.
    async fn transactions(engine: &'static str) {
        crate::history::init(std::env::temp_dir().join(format!("loupe-live-script-{engine}-{}", std::process::id())));
        let pg = engine == "postgres";
        if pg {
            admin(engine, "assessments", &["drop database if exists script_lab with (force)", "drop role if exists script_rw", "create role script_rw login password 'script-rw'", "create database script_lab owner script_rw"]).await;
        } else {
            admin(engine, "mysql", &["drop database if exists script_lab", "drop user if exists script_rw", "create database script_lab", "create user script_rw identified by 'script-rw'", "grant all on script_lab.* to script_rw"]).await;
        }
        let lab = Lab::new(cfg(engine, "script_lab", "script_rw", "local"), "script-rw").await;
        let have = |list: &'static str| async move {
            let sql = if pg { "select coalesce(string_agg(id::text, ',' order by id), '') from a" } else { "select coalesce(group_concat(id order by id), '') from a" };
            assert_eq!(value(engine, "script_lab", sql).await, json!(list));
        };

        // Several blocks, savepoints and DDL.
        let (u, seen) = if pg {
            lab.run("CREATE TABLE a (id int primary key, v text);
                BEGIN; INSERT INTO a VALUES (1, 'one'); SAVEPOINT s; INSERT INTO a VALUES (2, 'two'); ROLLBACK TO SAVEPOINT s; COMMIT;
                BEGIN; ALTER TABLE a ADD COLUMN w int; UPDATE a SET w = 1; ROLLBACK;
                SET search_path = public; SELECT count(*) FROM a;
                PREPARE q AS SELECT v FROM a WHERE id = $1; EXECUTE q(1); DEALLOCATE q;").await
        } else {
            lab.run("CREATE TABLE a (id int primary key, v varchar(20)) ENGINE=InnoDB;
                START TRANSACTION; INSERT INTO a (id, v) VALUES (1, 'one'); ALTER TABLE a ADD COLUMN w int; INSERT INTO a (id, v) VALUES (2, 'two'); ROLLBACK;
                BEGIN; INSERT INTO a (id, v) VALUES (3, 's'); SAVEPOINT s; INSERT INTO a (id, v) VALUES (4, 't'); ROLLBACK TO SAVEPOINT s; COMMIT;
                SET autocommit = 0; INSERT INTO a (id, v) VALUES (5, 'm'); ROLLBACK; INSERT INTO a (id, v) VALUES (6, 'n'); COMMIT; SET autocommit = 1;
                SET @x = (SELECT COUNT(*) FROM a); SELECT @x;
                UPDATE a SET v = 'u' WHERE id IN (1, 2); SELECT ROW_COUNT();
                PREPARE p FROM 'SELECT v FROM a WHERE id = ?'; SET @id = 3; EXECUTE p USING @id; DEALLOCATE PREPARE p;
                USE script_lab; SELECT @@time_zone, @@sql_mode LIKE '%PIPES_AS_CONCAT%';").await
        };
        assert!(statuses(&u).iter().all(|s| *s == "ok"), "{}", u.summary);
        if pg {
            assert_eq!(fates(&u), [Some(Committed), None, Some(Committed), None, Some(RolledBack), None, None, None, Some(RolledBack), Some(RolledBack), None, None, None, None, None, None]);
            assert_eq!((rows_of(&seen, 13), rows_of(&seen, 15)), (vec![json!(1)], vec![json!("one")]));
            assert_eq!(value(engine, "script_lab", "select count(*) from information_schema.columns where table_name = 'a' and column_name = 'w'").await, json!(0), "the ALTER was rolled back");
            have("1").await;
        } else {
            let f = fates(&u);
            assert_eq!(&f[..6], [Some(Committed), None, Some(Committed), Some(Committed), Some(Committed), None], "the ALTER commits the INSERT before it; the one after commits as it runs");
            assert_eq!(&f[6..12], [None, Some(Committed), None, Some(RolledBack), None, None]);
            assert_eq!(&f[12..17], [None, Some(RolledBack), None, Some(Committed), None]);
            assert_eq!(rows_of(&seen, 20), [json!(4)]);
            assert_eq!(rows_of(&seen, 22), [json!(2)], "ROW_COUNT() saw the UPDATE: Loupe sent nothing in between");
            assert_eq!(rows_of(&seen, 25), [json!("s")]);
            let last = seen.iter().find(|u| u.at == Some(27)).unwrap().result.clone().unwrap().rows;
            assert_eq!(last, [vec![json!("SYSTEM"), json!(0)]], "the server's own time zone and sql_mode");
            have("1,2,3,6").await;
        }

        // A failure inside a transaction: what it held is rolled back; nothing after it runs. A change before it on its
        // own stays committed.
        let (u, _) = lab.run("INSERT INTO a (id, v) VALUES (7, 'own'); BEGIN; INSERT INTO a (id, v) VALUES (8, 'x'); INSERT INTO a (id, v) VALUES (1, 'dup'); COMMIT; INSERT INTO a (id, v) VALUES (9, 'y');").await;
        assert_eq!(statuses(&u), ["ok", "ok", "ok", "failed", "skipped", "skipped"]);
        assert_eq!(fates(&u), [Some(Committed), None, Some(RolledBack), None, None, None]);
        assert_eq!(u.summary, "Statement 4 failed. 1 change committed, 1 rolled back. 2 statements not run.");
        have(if pg { "1,7" } else { "1,2,3,6,7" }).await;

        // Left inside a transaction: rolled back at the end, as a client does when its input ends.
        let (u, _) = lab.run("BEGIN; INSERT INTO a (id, v) VALUES (10, 'open'); SELECT 1;").await;
        assert_eq!(fates(&u), [None, Some(RolledBack), None]);
        assert!(u.summary.contains("ended inside the transaction begun at statement 1"), "{}", u.summary);
        have(if pg { "1,7" } else { "1,2,3,6,7" }).await;

        if pg {
            // A COMMIT the server refuses (a deferred unique key): everything it held is rolled back.
            let (u, _) = lab.run("CREATE TABLE d (id int UNIQUE DEFERRABLE INITIALLY DEFERRED); BEGIN; INSERT INTO d VALUES (1); INSERT INTO d VALUES (1); COMMIT;").await;
            assert_eq!(statuses(&u), ["ok", "ok", "ok", "ok", "failed"]);
            assert_eq!(fates(&u), [Some(Committed), None, Some(RolledBack), Some(RolledBack), None]);
        } else {
            // A DDL that fails after the open transaction's changes: MySQL committed them before it failed, as the
            // server says once the script stops (no transaction left open).
            let (u, _) = lab.run("START TRANSACTION; INSERT INTO a (id, v) VALUES (11, 'y'); ALTER TABLE missing ADD c int;").await;
            assert_eq!(statuses(&u), ["ok", "ok", "failed"]);
            assert_eq!(fates(&u), [None, Some(Committed), None], "{}", u.summary);
            have("1,2,3,6,7,11").await;
            // A syntax error is refused before MySQL commits anything: the change is rolled back.
            let (u, _) = lab.run("START TRANSACTION; INSERT INTO a (id, v) VALUES (12, 'z'); ALTER TABLE a ADD;").await;
            assert_eq!(fates(&u), [None, Some(RolledBack), None], "{}", u.summary);
        }
        let base = if pg { "1,7" } else { "1,2,3,6,7,11" };
        have(base).await;
        if !pg {
            // A table without transactions keeps its change whatever the transaction does; the InnoDB one beside it
            // rolls back.
            let (u, _) = lab.run("CREATE TABLE b (id int primary key) ENGINE=InnoDB; CREATE TABLE m (id int primary key) ENGINE=MyISAM; START TRANSACTION; INSERT INTO b VALUES (1); INSERT INTO m VALUES (1); ROLLBACK;").await;
            assert_eq!(fates(&u), [Some(Committed), Some(Committed), None, Some(RolledBack), Some(Committed), None], "{}", u.summary);
            assert_eq!(u.steps[4].note.as_deref(), Some(KEPT_AS_RUN));
            assert_eq!((value(engine, "script_lab", "select count(*) from b").await, value(engine, "script_lab", "select count(*) from m").await), (json!(0), json!(1)));
            // A BEGIN inside a transaction commits it; SET autocommit = 1 with autocommit already on does not.
            let (u, _) = lab.run("START TRANSACTION; INSERT INTO b VALUES (2); BEGIN; INSERT INTO b VALUES (3); SET autocommit = 1; ROLLBACK;").await;
            assert_eq!(fates(&u), [None, Some(Committed), None, Some(RolledBack), None, None], "{}", u.summary);
            assert_eq!(value(engine, "script_lab", "select group_concat(id) from b").await, json!("2"));
            // The script's diagnostics are its own: b's engine is read over the run's second connection, nothing is
            // sent between the INSERT IGNORE and its SHOW WARNINGS.
            let (u, seen) = lab.run("START TRANSACTION; INSERT IGNORE INTO b VALUES (2); SHOW WARNINGS; ROLLBACK;").await;
            assert_eq!(statuses(&u), ["ok"; 4]);
            let w = seen.iter().find(|x| x.at == Some(2)).unwrap().result.clone().unwrap().rows;
            assert_eq!((w.len(), w[0][1].clone()), (1, json!(1062)), "{w:?}");
            // EXECUTE of SQL in a variable inside a transaction: unread (no privilege on performance_schema), a ROLLBACK
            // leaves it unknown, as it may have committed; read, it is the INSERT it is, and rolled back.
            let script = "START TRANSACTION; INSERT INTO b VALUES (4); SET @q = 'INSERT INTO b VALUES (5)'; PREPARE s FROM @q; EXECUTE s; ROLLBACK;";
            let (u, _) = lab.run(script).await;
            assert_eq!(fates(&u), [None, Some(Unknown), None, None, Some(Unknown), None], "{}", u.summary);
            admin(engine, "mysql", &["grant select on performance_schema.* to script_rw"]).await;
            let (u, _) = lab.run(script).await;
            assert_eq!(fates(&u), [None, Some(RolledBack), None, None, Some(RolledBack), None], "{}", u.summary);
            assert_eq!(value(engine, "script_lab", "select group_concat(id) from b").await, json!("2"));
        }

        // Cancel: the statement waiting on another session's lock is stopped, the transaction rolled back, the rest skipped.
        let holder = async {
            if pg {
                let mut c = PgConnection::connect("postgres://postgres:postgres-dev@127.0.0.1:55442/script_lab?sslmode=require").await.unwrap();
                c.execute("begin; select * from a where id = 1 for update").await.unwrap();
                Conn::Pg(c)
            } else {
                let root = ConnConfig { engine: "mysql".into(), host: "127.0.0.1".into(), port: MY_ROOT.0, user: MY_ROOT.1.into(), ssl: "prefer".into(), ..Default::default() };
                let mut c = MySqlConnection::connect_with(&db::my_options(&root, "script_lab", MY_ROOT.2)).await.unwrap();
                c.execute("begin").await.unwrap();
                c.execute("select * from a where id = 1 for update").await.unwrap();
                Conn::My(c)
            }
        };
        let waiting_for = |what: &'static str| async move {
            let what = what.replace('\'', "''");
            let sql = if pg { format!("select count(*) from pg_stat_activity where state = 'active' and usename = 'script_rw' and query like '%{what}%'") } else { format!("select count(*) from information_schema.processlist where info like '%{what}%' and user = 'script_rw'") };
            let end = Instant::now() + Duration::from_secs(10);
            while value(engine, "script_lab", &sql).await == json!(0) {
                assert!(Instant::now() < end, "{what} never ran");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        let mut h = holder.await;
        let lab = Arc::new(lab);
        let l2 = lab.clone();
        let run_c = tokio::spawn(async move { l2.run_stmts(&super::tests::numbered(engine, "BEGIN; INSERT INTO a (id, v) VALUES (20, 'c'); UPDATE a SET v = 'w' WHERE id = 1; COMMIT;"), "cancel-me").await });
        waiting_for("UPDATE a SET v = 'w'").await;
        // One script per connection.
        let e = run(&lab.scripts, &lab.cfg, &lab.sess, lab.pw, &lab.reg, &[(1, "SELECT 1".into())], "second", 10, None, &|_| {}).await.unwrap_err();
        assert!(e.message.contains("already running"), "{}", e.message);
        // Loupe killed now leaves the run's file and its steps file as they are (both written as the run goes): the run
        // reads as it stands, and the next launch marks it interrupted, the statement running unknown, and the change
        // still in its transaction unknown too.
        let crashed = std::env::temp_dir().join(format!("loupe-crashed-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(crashed.join(RUNS_DIR)).unwrap();
        for f in std::fs::read_dir(lab.dir.join(RUNS_DIR)).unwrap().flatten() {
            std::fs::copy(f.path(), crashed.join(RUNS_DIR).join(f.file_name())).unwrap();
        }
        let mid = run_record(&crashed, "cancel-me").unwrap();
        assert_eq!((mid.state.as_str(), mid.steps.iter().map(|s| s.status.as_str()).collect::<Vec<_>>()), ("running", vec!["ok", "ok", "running", "pending"]));
        assert_eq!(mid.steps[1].fate, Some(Pending));
        recover(&crashed);
        let r = run_record(&crashed, "cancel-me").unwrap();
        assert_eq!(r.state, "interrupted");
        assert_eq!(r.steps.iter().map(|s| (s.status.as_str(), s.fate)).collect::<Vec<_>>(), [("ok", None), ("ok", Some(Unknown)), ("unknown", Some(Unknown)), ("skipped", None)]);
        assert!(r.summary.starts_with("Loupe stopped while statement 3 ran."), "{}", r.summary);
        assert!(std::fs::read_dir(crashed.join(RUNS_DIR)).unwrap().flatten().all(|f| f.path().extension().is_some_and(|x| x == "json")), "put together, the steps file goes");
        std::fs::remove_dir_all(&crashed).unwrap();
        let t0 = Instant::now();
        assert!(lab.reg.cancel("cancel-me", "cancelled").await);
        let (u, _) = run_c.await.unwrap();
        assert!(t0.elapsed() < Duration::from_secs(5), "{:?}", t0.elapsed());
        assert_eq!(statuses(&u), ["ok", "ok", "cancelled", "skipped"], "{}", u.summary);
        assert_eq!(u.steps[1].fate, Some(RolledBack));
        assert!(u.summary.starts_with("Canceled at statement 3."), "{}", u.summary);
        have(base).await;

        // A connection killed mid-statement (no answer): unknown, for a change on its own; never retried.
        let l2 = lab.clone();
        let run_k = tokio::spawn(async move { l2.run("UPDATE a SET v = 'killed' WHERE id = 1; SELECT 1;").await });
        waiting_for("UPDATE a SET v = 'killed'").await;
        if pg {
            admin(engine, "script_lab", &["select pg_terminate_backend(pid) from pg_stat_activity where usename = 'script_rw' and query like 'UPDATE a SET v = ''killed''%'"]).await;
        } else {
            let pid = value(engine, "script_lab", "select id from information_schema.processlist where info like 'UPDATE a SET v = ''killed''%'").await;
            admin(engine, "mysql", &[&format!("kill {pid}")]).await;
        }
        let (u, _) = run_k.await.unwrap();
        assert_eq!((statuses(&u), u.steps[0].fate), (vec!["unknown", "skipped"], Some(Unknown)), "{}", u.summary);
        assert!(u.summary.starts_with("No answer came for statement 1."), "{}", u.summary);
        match &mut h {
            Conn::Pg(c) => c.execute("rollback").await.map(|_| ()).unwrap(),
            Conn::My(c) => c.execute("rollback").await.map(|_| ()).unwrap(),
        }
        assert_eq!(value(engine, "script_lab", "select v from a where id = 1").await, if pg { json!("one") } else { json!("u") });

        // Production: the page's one confirmation is the decision; the backend asks for nothing typed. The review
        // names every database the script reaches.
        let prod = Lab::new(cfg(engine, "script_lab", "script_rw", "production"), "script-rw").await;
        let (u, _) = prod.run_stmts(&[(1, "INSERT INTO a (id, v) VALUES (30, 'p')".into())], "p2").await;
        assert_eq!(fates(&u), [Some(Committed)]);
        let r = review_for(&prod.scripts, &prod.cfg, &prod.sess, &[(1, "INSERT INTO a (id, v) VALUES (31, 'p')".into())], false);
        assert_eq!((r.targets.clone(), r.blocked), (vec!["script_lab".to_string()], None));
        if !pg {
            let two = [(1, "INSERT INTO a (id, v) VALUES (31, 'p')".to_string()), (2, "DELETE FROM mysql.nothing WHERE 1 = 0".to_string())];
            let r = review_for(&prod.scripts, &prod.cfg, &prod.sess, &two, false);
            assert_eq!(r.targets, vec!["script_lab".to_string(), "mysql".to_string()]);
        }

        lab.sess.close().await;
        prod.sess.close().await;
        drop(h);
        if pg {
            admin(engine, "assessments", &["drop database script_lab with (force)", "drop role script_rw"]).await;
        } else {
            admin(engine, "mysql", &["drop database script_lab", "drop user script_rw"]).await;
        }
    }

    #[tokio::test]
    #[ignore]
    async fn transactions_postgres() {
        transactions("postgres").await;
    }

    #[tokio::test]
    #[ignore]
    async fn transactions_mysql() {
        transactions("mysql").await;
    }

    /// The session's character set never leaves UTF-8 through variables: mysqldump's save-and-restore runs and stores
    /// non-ASCII text intact; a restore from a variable that did not save it, and SQL built at run time that would set
    /// another character set (read from performance_schema just before PREPARE), stop the run there, after what ran
    /// before it and with nothing after it.
    #[tokio::test]
    #[ignore]
    async fn character_set_restored_through_variables_mysql() {
        crate::history::init(std::env::temp_dir().join(format!("loupe-live-script-enc-{}", std::process::id())));
        admin("mysql", "mysql", &["drop database if exists enc_lab", "drop user if exists enc_run", "create database enc_lab", "create table enc_lab.t (id int primary key, v varchar(10)) engine=InnoDB", "create user enc_run identified by 'enc-run'", "grant all on enc_lab.* to enc_run", "grant select on performance_schema.* to enc_run"]).await;
        let lab = Lab::new(cfg("mysql", "enc_lab", "enc_run", "local"), "enc-run").await;

        // mysqldump's header and footer around a non-ASCII value.
        let dump = "/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;\n/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;\n/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;\n/*!50503 SET NAMES utf8mb4 */;\nINSERT INTO t VALUES (1, 'é');\n/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;\n/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;\n/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;\nINSERT INTO t VALUES (2, 'ü');";
        let (u, _) = lab.run(dump).await;
        assert!(statuses(&u).iter().all(|s| *s == "ok"), "{:?}", statuses(&u));
        assert_eq!(value("mysql", "enc_lab", "select group_concat(hex(v) order by id) from t").await, json!("C3A9,C3BC"), "stored as UTF-8");

        // A restore from a variable holding another character set: refused before anything is sent.
        let stmts = super::tests::numbered("mysql", "INSERT INTO t VALUES (3, 'x'); SET @cs = 'latin1'; SET character_set_client = @cs; INSERT INTO t VALUES (4, 'ö')");
        let e = run(&lab.scripts, &lab.cfg, &lab.sess, lab.pw, &lab.reg, &stmts, "refused", 100, None, &|_| {}).await.unwrap_err();
        assert!(e.message.starts_with("Nothing ran. Statement 3: SET character_set_client = @cs"), "{}", e.message);
        assert_eq!(value("mysql", "enc_lab", "select count(*) from t where id in (3, 4)").await, json!(0));

        // SQL built at run time that sets another character set: the run stops before PREPARE, nothing after it runs.
        let (u, _) = lab.run("INSERT INTO t VALUES (5, 'a'); SET @q = CONCAT('SET NA', 'MES latin1'); PREPARE s FROM @q; EXECUTE s; INSERT INTO t VALUES (6, 'ö')").await;
        assert_eq!(statuses(&u), ["ok", "ok", "failed", "skipped", "skipped"]);
        let why = u.steps[2].error.as_ref().unwrap().message.clone();
        assert!(why.starts_with("Not run:") && why.contains("latin1"), "{why}");
        assert_eq!(value("mysql", "enc_lab", "select group_concat(id order by id) from t where id in (5, 6)").await, json!("5"), "what ran before it is kept; nothing after it ran");

        lab.sess.close().await;
        admin("mysql", "mysql", &["drop database enc_lab", "drop user enc_run"]).await;
    }
}
