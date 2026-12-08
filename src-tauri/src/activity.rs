// Activity: what the server is doing now, read from its own monitoring views with the connection's own account.
// Read-only diagnostics: every statement is a bounded SELECT in a read-only transaction on a pooled connection
// (relations::read), under a short time limit, cancellable. Write Mode transactions hold connections of their own,
// so a refresh never waits on or touches them. Monitored SQL is returned to the window and kept nowhere: nothing
// here writes to the history.
//
// PostgreSQL: pg_stat_activity, with pg_blocking_pids() only for sessions waiting on a lock, and pg_locks only for
// those waiters. MySQL: performance_schema (threads, events_statements_current, data_lock_waits, metadata_locks,
// session_connect_attrs) and information_schema.innodb_trx; information_schema.PROCESSLIST only when
// performance_schema cannot be read. What the account cannot see is said, never guessed: `scope` and `notes`.
use crate::db::Session;
use crate::error::{DbError, Res};
use crate::relations::{read, Bind};
use crate::{lost, App};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::time::Instant;
use tauri::State;

/// Sessions listed at most; the most telling ones (waiting, active, in a transaction) come first.
const MAX_SESSIONS: usize = 1000;
/// Characters of SQL kept per session.
const SQL_CHARS: usize = 16_384;

#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Sess {
    pub id: String,
    pub db: String,
    pub user: String,
    pub app: String,
    pub client: String,
    /// active, idle, idle in transaction, idle in transaction (aborted), hidden, or the server's own word.
    pub state: String,
    /// client, autovacuum, parallel, replication, background.
    pub kind: &'static str,
    /// Its details are not visible to this account (PostgreSQL without pg_read_all_stats).
    pub hidden: bool,
    /// Since the current (active) or last statement began.
    pub query_ms: Option<u64>,
    /// Since its transaction began; None outside a transaction or when it cannot be seen.
    pub xact_ms: Option<u64>,
    /// Since its state last changed (how long it has been idle, for an idle session).
    pub state_ms: Option<u64>,
    pub wait: Option<String>,
    /// The session waits on a lock (another session holds what it needs).
    pub lock_wait: bool,
    pub sql: Option<String>,
    /// `sql` is running now; otherwise it is the last statement the session ran.
    pub sql_running: bool,
}

/// One session waiting for another: only real conflicts, never every holder of a lock on the same object.
#[derive(Debug, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Wait {
    pub waiter: String,
    pub blocker: String,
    /// row, table, metadata, transaction, advisory or other.
    pub kind: String,
    pub object: Option<String>,
    pub mode: Option<String>,
    pub wait_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub engine: &'static str,
    /// server: every session with its details. limited: every session, details only for some. own: only this account's.
    pub scope: &'static str,
    pub user: String,
    pub notes: Vec<String>,
    /// Lock waits could be read (PostgreSQL: always; MySQL: performance_schema lock tables).
    pub locks: bool,
    /// Transactions could be read (MySQL needs PROCESS for innodb_trx).
    pub transactions: bool,
    /// Sessions the server reported before the cap.
    pub total: u64,
    pub sessions: Vec<Sess>,
    pub waits: Vec<Wait>,
    pub ms: u64,
}

type Rows = Vec<Vec<Option<String>>>;

fn s(r: &[Option<String>], i: usize) -> Option<String> {
    r.get(i).cloned().flatten().filter(|v| !v.is_empty())
}
fn st(r: &[Option<String>], i: usize) -> String {
    s(r, i).unwrap_or_default()
}
/// A non-negative whole number of milliseconds (or count), from text the server printed.
fn n(r: &[Option<String>], i: usize) -> Option<u64> {
    let v = r.get(i)?.as_deref()?;
    let f: f64 = v.trim().parse().ok()?;
    (f.is_finite()).then(|| f.max(0.0) as u64)
}
fn cut(sql: String) -> String {
    match sql.char_indices().nth(SQL_CHARS) {
        Some((i, _)) => sql[..i].to_string(),
        None => sql,
    }
}

/// The server refused for lack of a privilege (PostgreSQL 42501; MySQL 1142, 1143, 1227).
fn denied(e: &DbError) -> bool {
    matches!(e.code.as_deref(), Some("42501") | Some("1142") | Some("1143") | Some("1227") | Some("1044"))
}

/* PostgreSQL --------------------------------------------------------------------------------------------------- */

const PG_SCOPE: &str = "select (r.rolsuper or pg_has_role(current_user, 'pg_read_all_stats', 'member'))::text, current_user::text from pg_roles r where r.rolname = current_user";

const PG_SESSIONS: &str = "select a.pid::text, coalesce(a.datname, '')::text, coalesce(a.usename, '')::text, coalesce(a.application_name, '')::text,
  coalesce(host(a.client_addr), case when a.client_port = -1 then 'local socket' end, '')::text, a.state::text, a.backend_type::text,
  floor(extract(epoch from clock_timestamp() - a.query_start) * 1000)::bigint::text,
  floor(extract(epoch from clock_timestamp() - a.xact_start) * 1000)::bigint::text,
  floor(extract(epoch from clock_timestamp() - a.state_change) * 1000)::bigint::text,
  a.wait_event_type::text, a.wait_event::text, left(a.query, 16384)::text,
  case when a.wait_event_type = 'Lock' then pg_blocking_pids(a.pid)::text end,
  count(*) over ()::text
from pg_stat_activity a
where a.pid <> pg_backend_pid() and (a.backend_type in ('client backend', 'autovacuum worker', 'parallel worker', 'walsender') or (a.backend_type is null and a.usename is not null))
order by (a.wait_event_type = 'Lock') desc nulls last, (a.state = 'idle') asc nulls last, a.xact_start nulls last, a.pid
limit 1000";

/// What each waiter is waiting for: its ungranted locks only. pg_locks is read for these pids alone.
const PG_WAITING: &str = "select l.pid::text, l.locktype::text, l.mode::text,
  case when l.relation is null then null when l.database = (select oid from pg_database where datname = current_database()) then l.relation::regclass::text else l.relation::text end,
  l.transactionid::text,
  floor(extract(epoch from clock_timestamp() - l.waitstart) * 1000)::bigint::text,
  l.granted::text
from pg_locks l where l.pid = any($1::int[]) and (not l.granted or l.locktype = 'tuple') limit 2000";

fn pg_kind(backend: &str) -> &'static str {
    match backend {
        "client backend" => "client",
        "autovacuum worker" => "autovacuum",
        "parallel worker" => "parallel",
        "walsender" => "replication",
        _ => "background",
    }
}

fn pg_pids(arr: &str) -> Vec<String> {
    arr.trim_matches(|c| c == '{' || c == '}').split(',').map(str::trim).filter(|p| !p.is_empty()).map(String::from).collect()
}

fn pg_lock_kind(locktype: &str) -> &'static str {
    match locktype {
        "relation" => "table",
        "tuple" | "transactionid" => "row",
        "virtualxid" => "transaction",
        "advisory" => "advisory",
        _ => "other",
    }
}

/// Sessions and waits from the rows of PG_SESSIONS and PG_WAITING.
fn pg_build(rows: &Rows, waiting: &Rows) -> (Vec<Sess>, Vec<Wait>, u64) {
    let total = rows.first().and_then(|r| n(r, 14)).unwrap_or(0);
    let mut sessions = Vec::with_capacity(rows.len());
    let mut blocked: Vec<(String, Vec<String>, Option<u64>)> = vec![];
    for r in rows.iter().take(MAX_SESSIONS) {
        let id = st(r, 0);
        // Without pg_read_all_stats the server hides another user's backend type too: such a session is a client's.
        let kind = s(r, 6).map_or("client", |b| pg_kind(&b));
        let state = s(r, 5);
        let sql = s(r, 12);
        // Another user's session without pg_read_all_stats: the server hides its state and query.
        let hidden = kind == "client" && state.is_none() && sql.as_deref().is_none_or(|q| q == "<insufficient privilege>");
        let running = state.as_deref() == Some("active") || (kind != "client" && state.is_none() && sql.is_some());
        let wait = match (s(r, 10), s(r, 11)) {
            (Some(t), Some(e)) => Some(format!("{t}: {e}")),
            (None, Some(e)) | (Some(e), None) => Some(e),
            _ => None,
        };
        let lock_wait = s(r, 10).as_deref() == Some("Lock");
        if let Some(b) = s(r, 13) {
            let pids = pg_pids(&b);
            if !pids.is_empty() {
                blocked.push((id.clone(), pids, n(r, 9)));
            }
        }
        sessions.push(Sess {
            id,
            db: st(r, 1),
            user: st(r, 2),
            app: st(r, 3),
            client: st(r, 4),
            state: if hidden { "hidden".into() } else { state.unwrap_or_else(|| if running { "active".into() } else { String::new() }) },
            kind,
            hidden,
            query_ms: n(r, 7),
            xact_ms: n(r, 8),
            state_ms: n(r, 9),
            wait,
            lock_wait,
            sql: if hidden { None } else { sql.map(cut) },
            sql_running: running && !hidden,
        });
    }
    // What each waiter waits for, from its ungranted lock (one per waiter in practice). A row wait is a wait for the
    // holder's transaction; the tuple lock the waiter already holds names the table.
    type Want = (String, Option<String>, Option<String>, Option<u64>);
    let mut what: HashMap<String, Want> = HashMap::new();
    let mut table_of: HashMap<String, String> = HashMap::new();
    for r in waiting {
        if s(r, 6).as_deref() == Some("true") {
            if let Some(t) = s(r, 3) {
                table_of.insert(st(r, 0), t);
            }
            continue;
        }
        let object = s(r, 3).or_else(|| s(r, 4).map(|x| format!("transaction {x}")));
        what.entry(st(r, 0)).or_insert((pg_lock_kind(&st(r, 1)).to_string(), object, s(r, 2), n(r, 5)));
    }
    for (pid, t) in table_of {
        if let Some(w) = what.get_mut(&pid).filter(|w| w.0 == "row") {
            w.1 = Some(t);
        }
    }
    let mut waits = vec![];
    for (waiter, blockers, state_ms) in blocked {
        let w = what.get(&waiter);
        for b in blockers {
            waits.push(Wait {
                waiter: waiter.clone(),
                blocker: b,
                kind: w.map(|w| w.0.clone()).unwrap_or_else(|| "other".into()),
                object: w.and_then(|w| w.1.clone()),
                mode: w.and_then(|w| w.2.clone()),
                wait_ms: w.and_then(|w| w.3).or(state_ms),
            });
        }
    }
    (sessions, waits, total)
}

async fn pg_snapshot(sess: &Session, reg: &crate::db::Registry, rid: &str, timeout_ms: u64) -> Res<Snapshot> {
    let t0 = Instant::now();
    let scope = read(sess, reg, rid, PG_SCOPE, &[], timeout_ms).await?;
    let full = scope.first().and_then(|r| s(r, 0)).as_deref() == Some("true");
    let user = scope.first().map(|r| st(r, 1)).unwrap_or_default();
    let rows = read(sess, reg, rid, PG_SESSIONS, &[], timeout_ms).await?;
    let waiters: Vec<String> = rows.iter().filter(|r| s(r, 13).is_some_and(|b| !pg_pids(&b).is_empty())).map(|r| st(r, 0)).collect();
    let mut notes = vec![];
    let waiting = if waiters.is_empty() {
        vec![]
    } else {
        match read(sess, reg, rid, PG_WAITING, &[Bind::Text(format!("{{{}}}", waiters.join(",")))], timeout_ms).await {
            Ok(w) => w,
            Err(e) if denied(&e) => {
                notes.push("What each waiting session waits for is not shown: this account cannot read pg_locks.".into());
                vec![]
            }
            Err(e) => return Err(e),
        }
    };
    let (sessions, waits, total) = pg_build(&rows, &waiting);
    if !full {
        notes.insert(0, "Other users' sessions are listed without their state, SQL or waits: that needs the pg_read_all_stats role (pg_monitor includes it). Blocking is shown only between sessions whose details are visible.".into());
    }
    Ok(Snapshot { engine: "postgres", scope: if full { "server" } else { "limited" }, user, notes, locks: true, transactions: true, total: total.max(sessions.len() as u64), sessions, waits, ms: t0.elapsed().as_millis() as u64 })
}

/* MySQL -------------------------------------------------------------------------------------------------------- */

const MY_CAPS: &str = "select cast(@@performance_schema as char),
  cast((select count(*) from information_schema.user_privileges where privilege_type = 'PROCESS'
    and grantee = concat('''', substring_index(current_user(), '@', 1), '''@''', substring_index(current_user(), '@', -1), '''')) as char),
  cast(current_user() as char)";

const MY_THREADS: &str = "select cast(t.PROCESSLIST_ID as char), cast(t.THREAD_ID as char), cast(coalesce(t.PROCESSLIST_DB, '') as char), cast(coalesce(t.PROCESSLIST_USER, '') as char),
  cast(coalesce(t.PROCESSLIST_HOST, '') as char), cast(t.PROCESSLIST_COMMAND as char), cast(t.PROCESSLIST_STATE as char), cast(t.PROCESSLIST_TIME as char),
  cast(left(t.PROCESSLIST_INFO, 16384) as char), cast(count(*) over () as char)
from performance_schema.threads t
where t.PROCESSLIST_ID is not null and t.PROCESSLIST_ID <> connection_id()
order by (t.PROCESSLIST_COMMAND <> 'Sleep') desc, t.PROCESSLIST_TIME desc, t.PROCESSLIST_ID
limit 1000";

/// Only when performance_schema cannot be read: the same columns from the (deprecated) process list, no thread ids.
const MY_PROCESSLIST: &str = "select cast(p.ID as char), null, cast(coalesce(p.DB, '') as char), cast(coalesce(p.USER, '') as char), cast(coalesce(p.HOST, '') as char),
  cast(p.COMMAND as char), cast(p.STATE as char), cast(p.TIME as char), cast(left(p.INFO, 16384) as char), cast(count(*) over () as char)
from information_schema.PROCESSLIST p where p.ID <> connection_id()
order by (p.COMMAND <> 'Sleep') desc, p.TIME desc, p.ID limit 1000";

/// Each thread's current or last top-level statement: its text, whether it still runs, and for how long so far.
const MY_STATEMENTS: &str = "select cast(e.THREAD_ID as char), cast(left(e.SQL_TEXT, 16384) as char), cast(e.END_EVENT_ID is null as char), cast(floor(e.TIMER_WAIT / 1000000000) as char)
from performance_schema.events_statements_current e where e.NESTING_EVENT_LEVEL = 0 and e.SQL_TEXT is not null limit 2000";

const MY_TRX: &str = "select cast(x.trx_mysql_thread_id as char), cast(timestampdiff(microsecond, x.trx_started, now(6)) div 1000 as char), cast(x.trx_state as char),
  cast(timestampdiff(microsecond, x.trx_wait_started, now(6)) div 1000 as char)
from information_schema.innodb_trx x limit 2000";

const MY_APPS: &str = "select cast(a.PROCESSLIST_ID as char), cast(a.ATTR_VALUE as char) from performance_schema.session_connect_attrs a where a.ATTR_NAME = 'program_name' limit 2000";

const MY_ROW_WAITS: &str = "select cast(w.REQUESTING_THREAD_ID as char), cast(w.BLOCKING_THREAD_ID as char),
  cast(concat_ws('.', l.OBJECT_SCHEMA, l.OBJECT_NAME) as char), cast(l.INDEX_NAME as char), cast(l.LOCK_MODE as char)
from performance_schema.data_lock_waits w
left join performance_schema.data_locks l on l.ENGINE = w.ENGINE and l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
limit 2000";

/// Metadata locks on objects someone waits for, and nothing else (metadata_locks lists every open table otherwise).
const MY_MDL: &str = "select cast(m.OWNER_THREAD_ID as char), cast(m.OBJECT_TYPE as char), cast(concat_ws('.', m.OBJECT_SCHEMA, m.OBJECT_NAME) as char), cast(m.LOCK_TYPE as char), cast(m.LOCK_STATUS as char)
from performance_schema.metadata_locks m
where (m.OBJECT_TYPE, coalesce(m.OBJECT_SCHEMA, ''), coalesce(m.OBJECT_NAME, '')) in
  (select p.OBJECT_TYPE, coalesce(p.OBJECT_SCHEMA, ''), coalesce(p.OBJECT_NAME, '') from performance_schema.metadata_locks p where p.LOCK_STATUS = 'PENDING')
limit 2000";

const MDL_TYPES: [&str; 10] = ["SHARED", "SHARED_HIGH_PRIO", "SHARED_READ", "SHARED_WRITE", "SHARED_WRITE_LOW_PRIO", "SHARED_UPGRADABLE", "SHARED_READ_ONLY", "SHARED_NO_WRITE", "SHARED_NO_READ_WRITE", "EXCLUSIVE"];
// MySQL's metadata lock compatibility for objects (sql/mdl.cc): rows are the requested type, columns the other lock,
// in MDL_TYPES order. '+' compatible. GRANTED: against locks held. PENDING: against locks others already wait for,
// which a new request queues behind (a waiting ALTER makes later readers wait too).
const MDL_GRANTED: [&str; 10] = ["+++++++++-", "+++++++++-", "++++++++--", "++++++----", "++++++----", "+++++-+---", "+++--++---", "+++---+---", "++--------", "----------"];
const MDL_PENDING: [&str; 10] = ["+++++++++-", "++++++++++", "++++++++--", "+++++++---", "++++++----", "+++++++++-", "+++-++++--", "+++++++++-", "+++++++++-", "++++++++++"];

/// Whether a waiting metadata lock request of type `want` must wait for `other` (held when `granted`, else also waiting).
/// Scoped objects (GLOBAL, SCHEMA, COMMIT, BACKUP LOCK, ...) have intention-exclusive, shared and exclusive locks only.
fn mdl_blocks(object_type: &str, want: &str, other: &str, granted: bool) -> bool {
    let scoped = matches!(object_type, "GLOBAL" | "SCHEMA" | "COMMIT" | "BACKUP LOCK" | "BACKUP TABLES" | "TABLESPACE" | "RESOURCE_GROUPS" | "FOREIGN KEY" | "CHECK CONSTRAINT" | "SRID" | "ACL_CACHE" | "COLUMN_STATISTICS" | "USER_LEVEL_LOCK" | "LOCKING_SERVICE");
    if scoped || want == "INTENTION_EXCLUSIVE" || other == "INTENTION_EXCLUSIVE" {
        if !granted && other != "EXCLUSIVE" {
            return false;
        }
        let compatible = (want == "INTENTION_EXCLUSIVE" && other == "INTENTION_EXCLUSIVE") || (want == "SHARED" && other == "SHARED");
        return !compatible;
    }
    let (Some(r), Some(c)) = (MDL_TYPES.iter().position(|t| *t == want), MDL_TYPES.iter().position(|t| *t == other)) else { return false };
    let row = if granted { MDL_GRANTED[r] } else { MDL_PENDING[r] };
    row.as_bytes()[c] == b'-'
}

struct Mdl {
    thread: String,
    object_type: String,
    object: String,
    lock_type: String,
    pending: bool,
}

/// Waits from metadata locks: each pending request against the other threads' locks that really conflict with it.
fn mdl_waits(locks: &[Mdl]) -> Vec<(String, String, String, String)> {
    let mut out = vec![];
    let mut seen = HashSet::new();
    for w in locks.iter().filter(|l| l.pending) {
        for o in locks.iter().filter(|o| o.thread != w.thread && o.object_type == w.object_type && o.object == w.object) {
            if mdl_blocks(&w.object_type, &w.lock_type, &o.lock_type, !o.pending) && seen.insert((w.thread.clone(), o.thread.clone())) {
                out.push((w.thread.clone(), o.thread.clone(), w.object.clone(), w.lock_type.clone()));
            }
        }
    }
    out
}

/// Each optional read: rows, or a note saying what is missing and why (a missing privilege), or the error itself.
async fn optional(sess: &Session, reg: &crate::db::Registry, rid: &str, sql: &str, timeout_ms: u64, notes: &mut Vec<String>, missing: &str) -> Res<Option<Rows>> {
    match read(sess, reg, rid, sql, &[], timeout_ms).await {
        Ok(r) => Ok(Some(r)),
        Err(e) if denied(&e) || e.code.as_deref() == Some("1146") || e.code.as_deref() == Some("1054") => {
            notes.push(missing.to_string());
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

struct MyParts {
    threads: Rows,
    statements: Option<Rows>,
    trx: Option<Rows>,
    apps: Option<Rows>,
    row_waits: Option<Rows>,
    mdl: Option<Rows>,
}

fn my_build(p: &MyParts) -> (Vec<Sess>, Vec<Wait>, u64) {
    let total = p.threads.first().and_then(|r| n(r, 9)).unwrap_or(0);
    // thread id → connection id; statements, transactions and program names by thread or connection.
    let conn_of: HashMap<String, String> = p.threads.iter().filter_map(|r| Some((s(r, 1)?, st(r, 0)))).collect();
    let stmt: HashMap<String, (Option<String>, bool, Option<u64>)> = p.statements.iter().flatten().map(|r| (st(r, 0), (s(r, 1), s(r, 2).as_deref() == Some("1"), n(r, 3)))).collect();
    let trx: HashMap<String, (Option<u64>, String, Option<u64>)> = p.trx.iter().flatten().map(|r| (st(r, 0), (n(r, 1), st(r, 2), n(r, 3)))).collect();
    let apps: HashMap<String, String> = p.apps.iter().flatten().map(|r| (st(r, 0), st(r, 1))).collect();
    let mut sessions = vec![];
    let mut stmt_ms: HashMap<String, Option<u64>> = HashMap::new();
    for r in p.threads.iter().take(MAX_SESSIONS) {
        let id = st(r, 0);
        let command = st(r, 5);
        let time_ms = n(r, 7).map(|t| t * 1000);
        let info = s(r, 8);
        let e = s(r, 1).and_then(|t| stmt.get(&t));
        let x = trx.get(&id);
        let active = matches!(command.as_str(), "Query" | "Execute");
        let background = matches!(command.as_str(), "Daemon" | "Binlog Dump" | "Binlog Dump GTID" | "Connect" | "Register Slave") || st(r, 3).is_empty();
        let state = if active {
            "active".to_string()
        } else if command == "Sleep" {
            if x.is_some() { "idle in transaction" } else { "idle" }.to_string()
        } else {
            command.to_lowercase()
        };
        // The running statement's own clock when performance_schema has one, else the process list's whole seconds.
        let running_ms = e.filter(|e| e.1).and_then(|e| e.2).or(time_ms);
        let sql = if active { info.or_else(|| e.and_then(|e| e.0.clone())) } else { e.and_then(|e| e.0.clone()) };
        let lock_wait = x.is_some_and(|x| x.1 == "LOCK WAIT");
        stmt_ms.insert(id.clone(), if active { running_ms } else { None });
        sessions.push(Sess {
            db: st(r, 2),
            user: st(r, 3),
            app: apps.get(&id).cloned().unwrap_or_default(),
            client: st(r, 4),
            kind: if background { "background" } else { "client" },
            hidden: false,
            query_ms: if active { running_ms } else { None },
            xact_ms: x.and_then(|x| x.0),
            state_ms: time_ms,
            wait: s(r, 6).map(|w| if lock_wait && !w.to_lowercase().contains("lock") { format!("{w} (row lock wait)") } else { w }),
            lock_wait: lock_wait || s(r, 6).is_some_and(|w| w.starts_with("Waiting for") && w.contains("lock")),
            sql: sql.map(cut),
            sql_running: active,
            state,
            id,
        });
    }
    let mut waits = vec![];
    let mut seen = HashSet::new();
    for r in p.row_waits.iter().flatten() {
        let (Some(w), Some(b)) = (s(r, 0).and_then(|t| conn_of.get(&t)), s(r, 1).and_then(|t| conn_of.get(&t))) else { continue };
        if !seen.insert((w.clone(), b.clone(), "row")) {
            continue;
        }
        let object = s(r, 2).map(|o| match s(r, 3) { Some(i) => format!("{o} ({i})"), None => o });
        waits.push(Wait { waiter: w.clone(), blocker: b.clone(), kind: "row".into(), object, mode: s(r, 4), wait_ms: trx.get(w).and_then(|x| x.2).or_else(|| stmt_ms.get(w).copied().flatten()) });
    }
    let locks: Vec<Mdl> = p.mdl.iter().flatten().filter_map(|r| Some(Mdl { thread: s(r, 0)?, object_type: st(r, 1), object: st(r, 2), lock_type: st(r, 3), pending: st(r, 4) == "PENDING" })).collect();
    for (wt, bt, object, mode) in mdl_waits(&locks) {
        let (Some(w), Some(b)) = (conn_of.get(&wt), conn_of.get(&bt)) else { continue };
        if seen.insert((w.clone(), b.clone(), "metadata")) {
            waits.push(Wait { waiter: w.clone(), blocker: b.clone(), kind: "metadata".into(), object: Some(object), mode: Some(mode), wait_ms: stmt_ms.get(w).copied().flatten() });
        }
    }
    (sessions, waits, total)
}

async fn my_snapshot(sess: &Session, reg: &crate::db::Registry, rid: &str, timeout_ms: u64) -> Res<Snapshot> {
    let t0 = Instant::now();
    let caps = read(sess, reg, rid, MY_CAPS, &[], timeout_ms).await?;
    let c = caps.first().cloned().unwrap_or_default();
    let ps_on = s(&c, 0).as_deref() == Some("1");
    let process = n(&c, 1).unwrap_or(0) > 0;
    let user = st(&c, 2);
    let mut notes = vec![];
    let (threads, from_ps) = match if ps_on { optional(sess, reg, rid, MY_THREADS, timeout_ms, &mut vec![], "").await? } else { None } {
        Some(t) => (t, true),
        None => (read(sess, reg, rid, MY_PROCESSLIST, &[], timeout_ms).await?, false),
    };
    let scope = if from_ps || process { "server" } else { "own" };
    if !from_ps {
        notes.push(if ps_on { "performance_schema cannot be read by this account (it needs SELECT on performance_schema): sessions come from the process list, without lock waits or last statements." } else { "performance_schema is off on this server: sessions come from the process list, without lock waits or last statements." }.into());
    }
    if scope == "own" {
        notes.insert(0, "Only this account's own sessions are visible. Seeing every session needs the PROCESS privilege or SELECT on performance_schema.".into());
    }
    let mut parts = MyParts { threads, statements: None, trx: None, apps: None, row_waits: None, mdl: None };
    if from_ps {
        parts.statements = optional(sess, reg, rid, MY_STATEMENTS, timeout_ms, &mut notes, "Last statements of idle sessions are not shown: performance_schema.events_statements_current cannot be read.").await?;
        parts.apps = optional(sess, reg, rid, MY_APPS, timeout_ms, &mut vec![], "").await?;
        parts.row_waits = optional(sess, reg, rid, MY_ROW_WAITS, timeout_ms, &mut notes, "Row lock waits are not shown: performance_schema.data_lock_waits cannot be read.").await?;
        parts.mdl = optional(sess, reg, rid, MY_MDL, timeout_ms, &mut notes, "Metadata lock waits are not shown: performance_schema.metadata_locks cannot be read.").await?;
    }
    if process {
        parts.trx = optional(sess, reg, rid, MY_TRX, timeout_ms, &mut notes, "Open transactions are not shown: information_schema.innodb_trx cannot be read.").await?;
    } else {
        notes.push("Open transactions are not shown: information_schema.innodb_trx needs the PROCESS privilege, so idle sessions inside a transaction look idle.".into());
    }
    let (sessions, waits, total) = my_build(&parts);
    Ok(Snapshot { engine: "mysql", scope, user, notes, locks: parts.row_waits.is_some() || parts.mdl.is_some(), transactions: parts.trx.is_some(), total: total.max(sessions.len() as u64), sessions, waits, ms: t0.elapsed().as_millis() as u64 })
}

pub async fn snapshot(sess: &Session, reg: &crate::db::Registry, rid: &str, timeout_ms: u64) -> Res<Snapshot> {
    if sess.engine() == "postgres" {
        pg_snapshot(sess, reg, rid, timeout_ms).await
    } else {
        my_snapshot(sess, reg, rid, timeout_ms).await
    }
}

/// One snapshot of the server's activity (see the top of this file). The UI polls it, never two at once.
#[tauri::command]
pub async fn activity_snapshot(app: State<'_, App>, h: tauri::AppHandle, id: String, request_id: String, timeout_ms: u64) -> Res<Snapshot> {
    let s = app.session(&id).await?;
    lost(&h, &id, snapshot(&s, &app.running, &request_id, timeout_ms.clamp(1_000, 15_000)).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(v: &[Option<&str>]) -> Vec<Option<String>> {
        v.iter().map(|x| x.map(String::from)).collect()
    }

    #[test]
    fn mdl_conflicts() {
        // A waiting ALTER (exclusive) waits for every holder, readers included.
        assert!(mdl_blocks("TABLE", "EXCLUSIVE", "SHARED_READ", true));
        // Readers and writers do not block each other at the metadata level.
        assert!(!mdl_blocks("TABLE", "SHARED_READ", "SHARED_WRITE", true));
        assert!(!mdl_blocks("TABLE", "SHARED_WRITE", "SHARED_WRITE", true));
        // A reader arriving after a waiting ALTER queues behind it; a high-priority shared request does not.
        assert!(mdl_blocks("TABLE", "SHARED_READ", "EXCLUSIVE", false));
        assert!(!mdl_blocks("TABLE", "SHARED_HIGH_PRIO", "EXCLUSIVE", false));
        // LOCK TABLES ... READ (shared read only) blocks writers, not readers.
        assert!(mdl_blocks("TABLE", "SHARED_WRITE", "SHARED_READ_ONLY", true));
        assert!(!mdl_blocks("TABLE", "SHARED_READ", "SHARED_READ_ONLY", true));
        // FLUSH TABLES WITH READ LOCK: a global shared lock blocks intention-exclusive (writes), not other shared.
        assert!(mdl_blocks("GLOBAL", "INTENTION_EXCLUSIVE", "SHARED", true));
        assert!(!mdl_blocks("GLOBAL", "SHARED", "SHARED", true));
        assert!(!mdl_blocks("GLOBAL", "INTENTION_EXCLUSIVE", "INTENTION_EXCLUSIVE", true));
        // An unknown type is never claimed to block.
        assert!(!mdl_blocks("TABLE", "SOMETHING_NEW", "EXCLUSIVE", true));
    }

    #[test]
    fn mdl_chain_without_unrelated_holders() {
        let l = |t: &str, ty: &str, pending: bool| Mdl { thread: t.into(), object_type: "TABLE".into(), object: "app.t".into(), lock_type: ty.into(), pending };
        // 10 reads the table (granted), 11 holds a write lock (granted), 12 runs ALTER (waits), 13 reads after it (waits).
        let w = mdl_waits(&[l("10", "SHARED_READ", false), l("11", "SHARED_WRITE", false), l("12", "EXCLUSIVE", true), l("13", "SHARED_READ", true)]);
        let pairs: Vec<(&str, &str)> = w.iter().map(|x| (x.0.as_str(), x.1.as_str())).collect();
        // The ALTER waits for both holders; the late reader waits for the ALTER only, not for the compatible holders.
        assert_eq!(pairs, vec![("12", "10"), ("12", "11"), ("13", "12")]);
    }

    #[test]
    fn pg_rows() {
        let rows = vec![
            row(&[Some("11"), Some("app"), Some("ana"), Some("psql"), Some("10.0.0.2"), Some("idle in transaction"), Some("client backend"), Some("90000"), Some("120000"), Some("90000"), Some("Client"), Some("ClientRead"), Some("update t set n = 1 where id = 1"), None, Some("4")]),
            row(&[Some("12"), Some("app"), Some("bo"), Some("api"), Some(""), Some("active"), Some("client backend"), Some("30500"), Some("30500"), Some("30500"), Some("Lock"), Some("transactionid"), Some("update t set n = 2 where id = 1"), Some("{11}"), Some("4")]),
            row(&[Some("13"), Some("app"), Some("cy"), Some(""), Some(""), None, Some("client backend"), None, None, None, None, None, Some("<insufficient privilege>"), None, Some("4")]),
            row(&[Some("14"), Some("app"), Some(""), Some(""), Some(""), Some("active"), Some("autovacuum worker"), Some("5000"), Some("5000"), Some("5000"), None, None, Some("autovacuum: VACUUM public.t"), None, Some("4")]),
        ];
        // The waiter waits for 11's transaction, and holds the tuple lock that names the table.
        let waiting = vec![row(&[Some("12"), Some("transactionid"), Some("ShareLock"), None, Some("7701"), Some("30400"), Some("false")]), row(&[Some("12"), Some("tuple"), Some("ExclusiveLock"), Some("public.t"), None, None, Some("true")])];
        let (s, w, total) = pg_build(&rows, &waiting);
        assert_eq!(total, 4);
        assert_eq!((s[0].state.as_str(), s[0].sql_running, s[0].xact_ms), ("idle in transaction", false, Some(120_000)));
        assert!(s[1].sql_running && s[1].lock_wait);
        assert_eq!((s[2].hidden, s[2].state.as_str(), s[2].sql.clone()), (true, "hidden", None));
        assert_eq!(s[3].kind, "autovacuum");
        assert_eq!(w, vec![Wait { waiter: "12".into(), blocker: "11".into(), kind: "row".into(), object: Some("public.t".into()), mode: Some("ShareLock".into()), wait_ms: Some(30_400) }]);
        assert_eq!(pg_pids("{1, 22,333}"), vec!["1", "22", "333"]);
        assert!(pg_pids("{}").is_empty());
    }

    #[test]
    fn my_rows() {
        let threads = vec![
            row(&[Some("101"), Some("201"), Some("shop"), Some("ana"), Some("10.0.0.2:5000"), Some("Sleep"), Some(""), Some("75"), None, Some("4")]),
            row(&[Some("102"), Some("202"), Some("shop"), Some("bo"), Some("10.0.0.3:5000"), Some("Query"), Some("updating"), Some("12"), Some("update t set n = 2 where id = 1"), Some("4")]),
            row(&[Some("103"), Some("203"), Some("shop"), Some("cy"), Some("x"), Some("Query"), Some("Waiting for table metadata lock"), Some("3"), Some("alter table t add c int"), Some("4")]),
            row(&[Some("5"), Some("40"), None, Some("event_scheduler"), Some("localhost"), Some("Daemon"), Some("Waiting on empty queue"), Some("900"), None, Some("4")]),
        ];
        let p = MyParts {
            threads,
            statements: Some(vec![row(&[Some("201"), Some("update t set n = 1 where id = 1"), Some("0"), Some("4")]), row(&[Some("202"), Some("update t set n = 2 where id = 1"), Some("1"), Some("12345")])]),
            trx: Some(vec![row(&[Some("101"), Some("80000"), Some("RUNNING"), None]), row(&[Some("102"), Some("12400"), Some("LOCK WAIT"), Some("12300")])]),
            apps: Some(vec![row(&[Some("102"), Some("api")])]),
            row_waits: Some(vec![row(&[Some("202"), Some("201"), Some("shop.t"), Some("PRIMARY"), Some("X,REC_NOT_GAP")]), row(&[Some("202"), Some("201"), Some("shop.t"), Some("PRIMARY"), Some("X,REC_NOT_GAP")])]),
            mdl: Some(vec![row(&[Some("201"), Some("TABLE"), Some("shop.t"), Some("SHARED_WRITE"), Some("GRANTED")]), row(&[Some("203"), Some("TABLE"), Some("shop.t"), Some("EXCLUSIVE"), Some("PENDING")])]),
        };
        let (s, w, total) = my_build(&p);
        assert_eq!(total, 4);
        // An idle session with an open transaction, its last statement shown as not running.
        assert_eq!((s[0].state.as_str(), s[0].xact_ms, s[0].sql.as_deref(), s[0].sql_running), ("idle in transaction", Some(80_000), Some("update t set n = 1 where id = 1"), false));
        // A running statement timed by performance_schema, waiting on a row lock.
        assert_eq!((s[1].state.as_str(), s[1].query_ms, s[1].lock_wait, s[1].app.as_str()), ("active", Some(12_345), true, "api"));
        assert_eq!(s[3].kind, "background");
        // One row wait (duplicates folded) and one metadata wait, by connection id.
        assert_eq!(w.len(), 2);
        assert_eq!((w[0].waiter.as_str(), w[0].blocker.as_str(), w[0].kind.as_str(), w[0].wait_ms), ("102", "101", "row", Some(12_300)));
        assert_eq!((w[1].waiter.as_str(), w[1].blocker.as_str(), w[1].kind.as_str()), ("103", "101", "metadata"));
    }
}

/// Against the dev databases with dev/seed/activity.*.sql applied: real sessions, real locks.
/// Run with `cargo test --manifest-path src-tauri/Cargo.toml activity:: -- --include-ignored --test-threads=1`.
#[cfg(test)]
mod live {
    use super::*;
    use crate::db::{self, Registry};
    use crate::settings::ConnConfig;
    use sqlx::{Connection, Executor, MySqlConnection, PgConnection};
    use std::time::Duration;

    async fn open(engine: &str, user: &str) -> Session {
        let (port, database) = if engine == "postgres" { (55442, "assessments") } else { (53316, "storefront") };
        let cfg = ConnConfig { id: format!("t-act-{engine}-{user}"), name: "x".into(), engine: engine.into(), host: "127.0.0.1".into(), port, database: database.into(), user: user.into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        db::open(&cfg, database, "loupe-dev", 2).await.unwrap()
    }

    async fn pg(user: &str) -> PgConnection {
        let pw = if user == "postgres" { "postgres-dev" } else { "loupe-dev" };
        PgConnection::connect(&format!("postgres://{user}:{pw}@127.0.0.1:55442/assessments?sslmode=require&application_name=act-test")).await.unwrap()
    }
    async fn my(user: &str) -> MySqlConnection {
        let pw = if user == "root" { "root-dev" } else { "loupe-dev" };
        MySqlConnection::connect(&format!("mysql://{user}:{pw}@127.0.0.1:53316/storefront")).await.unwrap()
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_blocking_chain() {
        let reg = Registry::default();
        // A holds row 1 inside a transaction and goes idle (its last statement is the update); B waits for A.
        let mut a = pg("postgres").await;
        let a_pid: i32 = sqlx::query_scalar("select pg_backend_pid()").fetch_one(&mut a).await.unwrap();
        a.execute("begin; update playground.activity_lab set n = n + 1 where id = 1").await.unwrap();
        let mut b = pg("postgres").await;
        let b_pid: i32 = sqlx::query_scalar("select pg_backend_pid()").fetch_one(&mut b).await.unwrap();
        let bt = tokio::spawn(async move {
            let _ = b.execute("begin; update playground.activity_lab set n = n + 1 where id = 1; rollback").await;
        });
        // An unrelated session holding a lock on another row of the same table must not be named a blocker.
        let mut u = pg("postgres").await;
        u.execute("begin; update playground.activity_lab set n = n + 1 where id = 2").await.unwrap();
        let u_pid: i32 = sqlx::query_scalar("select pg_backend_pid()").fetch_one(&mut u).await.unwrap();
        tokio::time::sleep(Duration::from_millis(700)).await;

        let mon = open("postgres", "loupe_monitor").await;
        let snap = snapshot(&mon, &reg, "a", 5000).await.unwrap();
        assert_eq!(snap.scope, "server");
        let find = |pid: i32| snap.sessions.iter().find(|s| s.id == pid.to_string()).unwrap();
        assert_eq!(find(a_pid).state, "idle in transaction");
        assert!(find(a_pid).xact_ms.is_some() && find(a_pid).sql.as_deref().unwrap().contains("id = 1"));
        assert!(find(b_pid).lock_wait && find(b_pid).sql_running);
        let w: Vec<_> = snap.waits.iter().filter(|w| w.waiter == b_pid.to_string()).collect();
        assert_eq!(w.len(), 1, "{:?}", snap.waits);
        assert_eq!((w[0].blocker.as_str(), w[0].kind.as_str()), (a_pid.to_string().as_str(), "row"));
        assert!(!snap.waits.iter().any(|w| w.blocker == u_pid.to_string()), "an unrelated lock holder is not a blocker");
        // Monitoring changed nothing: the holder is still idle in its transaction, the waiter still waits.
        let again = snapshot(&mon, &reg, "b", 5000).await.unwrap();
        assert!(again.waits.iter().any(|w| w.waiter == b_pid.to_string() && w.blocker == a_pid.to_string()));

        // Without pg_read_all_stats: the same sessions are listed, their details hidden, and that is said.
        let plain = open("postgres", "loupe").await;
        let lim = snapshot(&plain, &reg, "c", 5000).await.unwrap();
        assert_eq!(lim.scope, "limited");
        assert!(lim.sessions.iter().any(|s| s.id == a_pid.to_string() && s.hidden && s.sql.is_none()));
        assert!(!lim.notes.is_empty());

        a.execute("rollback").await.unwrap();
        u.execute("rollback").await.unwrap();
        bt.await.unwrap();
    }

    #[tokio::test]
    #[ignore]
    async fn mysql_row_and_metadata_waits() {
        let reg = Registry::default();
        let mut a = my("root").await;
        let a_id: u64 = sqlx::query_scalar("select connection_id()").fetch_one(&mut a).await.unwrap();
        a.execute("start transaction").await.unwrap();
        a.execute("update activity_lab set n = n + 1 where id = 1").await.unwrap();
        let mut b = my("root").await;
        let b_id: u64 = sqlx::query_scalar("select connection_id()").fetch_one(&mut b).await.unwrap();
        b.execute("set innodb_lock_wait_timeout = 20").await.unwrap();
        let bt = tokio::spawn(async move {
            let _ = b.execute("update activity_lab set n = n + 1 where id = 1").await;
        });
        // An ALTER waits for A's metadata lock; a reader after it waits for the ALTER, not for A.
        let mut c = my("root").await;
        let c_id: u64 = sqlx::query_scalar("select connection_id()").fetch_one(&mut c).await.unwrap();
        c.execute("set lock_wait_timeout = 20").await.unwrap();
        let ct = tokio::spawn(async move {
            let _ = c.execute("alter table activity_lab comment = 'Activity monitor: rows to contend on.'").await;
        });
        tokio::time::sleep(Duration::from_millis(700)).await;
        let mut d = my("root").await;
        let d_id: u64 = sqlx::query_scalar("select connection_id()").fetch_one(&mut d).await.unwrap();
        d.execute("set lock_wait_timeout = 20").await.unwrap();
        let dt = tokio::spawn(async move {
            let _ = d.execute("select count(*) from activity_lab").await;
        });
        tokio::time::sleep(Duration::from_millis(700)).await;

        let mon = open("mysql", "loupe_monitor").await;
        let snap = snapshot(&mon, &reg, "a", 5000).await.unwrap();
        assert_eq!((snap.scope, snap.locks, snap.transactions), ("server", true, true));
        let has = |w: u64, b: u64, k: &str| snap.waits.iter().any(|x| x.waiter == w.to_string() && x.blocker == b.to_string() && x.kind == k);
        assert!(has(b_id, a_id, "row"), "{:?}", snap.waits);
        assert!(has(c_id, a_id, "metadata"), "{:?}", snap.waits);
        assert!(has(d_id, c_id, "metadata"), "{:?}", snap.waits);
        assert!(!has(d_id, a_id, "metadata"), "a compatible holder is not a blocker: {:?}", snap.waits);
        let ses = |id: u64| snap.sessions.iter().find(|s| s.id == id.to_string()).unwrap();
        assert_eq!(ses(a_id).state, "idle in transaction");
        assert!(ses(a_id).sql.as_deref().unwrap_or("").contains("activity_lab"), "the idle holder's last statement: {:?}", ses(a_id));

        // performance_schema without PROCESS: every session, but no transactions, and that is said.
        let ps = open("mysql", "loupe_ps").await;
        let p = snapshot(&ps, &reg, "b", 5000).await.unwrap();
        assert_eq!((p.scope, p.transactions), ("server", false));
        assert!(p.sessions.iter().any(|s| s.id == a_id.to_string()));
        // Neither: only its own sessions, from the process list.
        let plain = open("mysql", "loupe").await;
        let own = snapshot(&plain, &reg, "c", 5000).await.unwrap();
        assert_eq!((own.scope, own.locks), ("own", false));
        assert!(own.sessions.iter().all(|s| s.user == "loupe"), "{:?}", own.sessions);

        a.execute("rollback").await.unwrap();
        bt.await.unwrap();
        ct.await.unwrap();
        dt.await.unwrap();
    }
}
