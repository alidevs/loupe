// Sessions, read-only execution, cancellation and exact value conversion for PostgreSQL and MySQL.
use crate::error::{DbError, Res};
use crate::history;
use crate::introspect::Catalog;
use crate::lex;
use crate::settings::ConnConfig;
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::mysql::{MySqlConnectOptions, MySqlPool, MySqlSslMode};
use sqlx::postgres::{PgConnectOptions, PgPool, PgRow, PgSslMode};
use sqlx::{Column, Connection, Decode, Either, Executor, MySql, Postgres, Row, Statement, TypeInfo, ValueRef};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::RwLock;

#[derive(Clone)]
pub enum Pool {
    Pg(PgPool),
    My(MySqlPool),
}

/// A relation by OID: schema, name, and attribute names by attnum.
pub(crate) type Rel = (String, String, HashMap<i16, String>);

/// Whose session this is, for the history.
#[derive(Debug, Clone)]
pub struct ConnMeta {
    pub id: String,
    pub name: String,
    pub environment: Option<String>,
    pub engine: &'static str,
    /// Opened for coding agents: nothing it runs goes into the query history (AI Activity records agents' work).
    pub agent: bool,
}

pub struct Session {
    pub meta: ConnMeta,
    pub pool: Pool,
    /// Where statements are stopped from: a pool of its own (one connection at most, opened when first needed), so a
    /// cancel or a time limit never waits for a connection of `pool`, whose every connection may be running a statement.
    pub(crate) control: Pool,
    pub database: String,
    pub server_version: String,
    pub databases: Vec<String>,
    pub catalog: RwLock<Option<Arc<Catalog>>>,
    /// Held while the catalog is read, so callers that need it at once share one read.
    reading: tokio::sync::Mutex<()>,
    pg_types: Mutex<HashMap<u32, PgType>>,
    pg_rels: Mutex<HashMap<u32, Rel>>,
    /// When the database last answered a statement of this session (ms since the epoch): the health check's evidence
    /// that a slow database is still working.
    answered: std::sync::atomic::AtomicI64,
}

#[derive(Clone)]
pub(crate) struct PgType {
    pub(crate) name: String,
    pub(crate) category: String,
    pub(crate) typtype: String,
    pub(crate) elem: u32,
}

/// Queries in flight, so cancel(requestId) can reach the right server-side session.
#[derive(Default, Clone)]
pub struct Registry(Arc<Mutex<HashMap<String, Running>>>);
struct Running {
    pool: Pool,
    pid: i64,
    reason: Arc<Mutex<Option<&'static str>>>,
    timer: tokio::task::AbortHandle,
    /// Held while a stop request is on its way (`cancel`); `remove` waits for it, so the statement's connection never
    /// runs another statement that a late request could stop instead.
    gate: Arc<tokio::sync::Mutex<()>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Origin {
    pub schema: String,
    pub table: String,
    pub column: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultColumn {
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
    pub category: &'static str,
    pub origin: Option<Origin>,
}

#[derive(Debug)]
pub struct Exec {
    pub columns: Vec<ResultColumn>,
    /// Empty when the rows went to a `Cut::sink`.
    pub rows: Vec<Vec<Value>>,
    /// Rows read, wherever they went.
    pub count: usize,
    /// JSON chunks handed to the sink (0 without one).
    pub chunks: u32,
    pub truncated: bool,
    pub ms: u64,
    pub affected: u64,
}

/* Connecting ---------------------------------------------------------------- */

pub(crate) fn pg_options(cfg: &ConnConfig, database: &str, password: &str) -> PgConnectOptions {
    let mut o = PgConnectOptions::new()
        .host(&cfg.host)
        .port(cfg.port)
        .username(&cfg.user)
        .password(password)
        .database(if database.is_empty() { "postgres" } else { database })
        .application_name("Loupe")
        // Server-side defaults for every connection in the pool: read-only transactions, ISO dates,
        // standard strings (Loupe's literal escaping depends on it).
        .options([("default_transaction_read_only", "on"), ("DateStyle", "ISO"), ("IntervalStyle", "postgres"), ("standard_conforming_strings", "on"), ("extra_float_digits", "3")])
        .ssl_mode(match cfg.ssl.as_str() {
            "disable" => PgSslMode::Disable,
            "require" => PgSslMode::Require,
            "verify-ca" => PgSslMode::VerifyCa,
            "verify-full" => PgSslMode::VerifyFull,
            _ => PgSslMode::Prefer,
        });
    if let Some(pem) = root_cert(cfg) {
        o = o.ssl_root_cert_from_pem(pem);
    } else if let Some(ca) = cfg.ssl_root_cert.as_deref().filter(|s| !s.is_empty()) {
        o = o.ssl_root_cert(ca); // unreadable: the driver reports why when it connects
    }
    o
}

pub(crate) fn my_options(cfg: &ConnConfig, database: &str, password: &str) -> MySqlConnectOptions {
    let mut o = MySqlConnectOptions::new()
        .host(&cfg.host)
        .port(cfg.port)
        .username(&cfg.user)
        .password(password)
        .charset("utf8mb4")
        .ssl_mode(match cfg.ssl.as_str() {
            "disable" => MySqlSslMode::Disabled,
            "require" => MySqlSslMode::Required,
            "verify-ca" => MySqlSslMode::VerifyCa,
            "verify-full" => MySqlSslMode::VerifyIdentity,
            _ => MySqlSslMode::Preferred,
        });
    if !database.is_empty() {
        o = o.database(database);
    }
    if let Some(pem) = root_cert(cfg) {
        o = o.ssl_ca_from_pem(pem);
    } else if let Some(ca) = cfg.ssl_root_cert.as_deref().filter(|s| !s.is_empty()) {
        o = o.ssl_ca(ca); // unreadable: the driver reports why when it connects
    }
    o
}

/// The CA certificate as bytes, so the driver never opens a path: the bytes checked for a path from the window, else
/// the saved connection's own file, read once when the connection options are built.
fn root_cert(cfg: &ConnConfig) -> Option<Vec<u8>> {
    cfg.ssl_root_cert_pem.clone().or_else(|| std::fs::read(cfg.ssl_root_cert.as_deref().filter(|s| !s.is_empty())?).ok())
}

/// sql_mode flags that change how MySQL reads quotes, and the combined modes that turn them on. Agents' statements
/// are checked by a lexer that reads quotes MySQL's default way (a backslash escapes in a string, double quotes
/// enclose a string); with one of these on, `'x\' , load_file(…) , '#'` is code to the server and one string to the
/// lexer. Agents' sessions run without them.
const MY_QUOTING_MODES: [&str; 8] = ["NO_BACKSLASH_ESCAPES", "ANSI_QUOTES", "ANSI", "ORACLE", "MSSQL", "DB2", "POSTGRESQL", "MAXDB"];

/// Take the quoting modes out of a MySQL session's sql_mode (agents' connections, before their first statement).
pub(crate) async fn my_plain_quotes(c: &mut sqlx::MySqlConnection) -> Result<(), sqlx::Error> {
    let mode: String = sqlx::query_scalar("SELECT CAST(@@SESSION.sql_mode AS CHAR)").fetch_one(&mut *c).await?;
    if let Some(kept) = plain_quotes(&mode) {
        c.execute(format!("SET SESSION sql_mode = '{kept}'").as_str()).await?;
    }
    Ok(())
}

/// The sql_mode without the quoting modes; None when it has none. Mode names are letters, digits and underscores.
fn plain_quotes(mode: &str) -> Option<String> {
    let all: Vec<&str> = mode.split(',').map(str::trim).filter(|m| !m.is_empty()).collect();
    let kept: Vec<&str> = all.iter().copied().filter(|m| !MY_QUOTING_MODES.contains(&m.to_ascii_uppercase().as_str()) && m.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')).collect();
    (kept.len() != all.len()).then(|| kept.join(","))
}

/// sqlx's pool retries a connect that fails on the network (refused, unreachable) until its acquire timeout, then
/// reports only that it timed out. The network is asked directly (`reach`), so the error names the cause: the server
/// cannot be reached, or it can and signing in is only slow.
async fn explained<C: Connection>(e: sqlx::Error, o: &C::Options) -> DbError
where
    C::Options: Endpoint,
{
    if !matches!(e, sqlx::Error::PoolTimedOut) {
        return e.into();
    }
    match reach(o).await {
        Err(gone) => gone,
        Ok(()) => DbError::new("timeout", format!("The server accepts connections but did not finish signing in within {} seconds: it is not responding.", SIGN_IN.as_secs())),
    }
}

/// sqlx pings every connection it hands out unless told otherwise: a round trip before each statement. A connection
/// used in the last few seconds is taken as alive; one idle for longer is pinged first, so one the server or the
/// network dropped in the meantime is replaced instead of failing the statement. One closed within that window is
/// caught by `first_trip!`.
const PING_IDLE: Duration = Duration::from_secs(15);

/// Connections a session's pool holds at most.
pub(crate) const MAX_POOL: u32 = 4;

/// The pooled connection was closed under us (server restart, terminated backend, dropped network) while it sat idle.
pub(crate) fn stale(e: &sqlx::Error) -> bool {
    match e {
        sqlx::Error::Io(_) | sqlx::Error::Protocol(_) => true,
        // PostgreSQL: terminated by an administrator, crash or shutdown, not accepting connections yet. MySQL: killed,
        // shut down, or closed for inactivity.
        sqlx::Error::Database(d) => matches!(d.code().as_deref(), Some("57P01" | "57P02" | "57P03" | "1927" | "1053" | "4031")),
        _ => false,
    }
}

/// A connection from `$pool` (`take`) and the result of `$first`, its first round trip, which must send nothing of the
/// user's: a session id lookup, BEGIN, a prepare, a ping, a catalog read. When that round trip finds the connection
/// closed (`stale`), the connection is dropped and the next one tried: a restarted server leaves every idle connection
/// of the pool closed, so up to the pool's size (MAX_POOL) of them, then a new one. When it gets no answer at all within
/// STALL (or `within`), the network dropped the connection's traffic without closing it, and the pool's idle
/// connections went over the same link: all are dropped and one fresh connection is tried, once. Statements themselves
/// are never retried.
macro_rules! first_trip {
    ($pool:expr, $c:ident => $first:expr) => {
        $crate::db::first_trip!($pool, within $crate::db::STALL, $c => $first)
    };
    ($pool:expr, within $limit:expr, $c:ident => $first:expr) => {{
        let (mut closed, mut silent) = (0, false);
        loop {
            let mut $c = match $crate::db::take(&$pool).await {
                Ok(c) => c,
                Err(e) => break Err(e),
            };
            let t0 = std::time::Instant::now();
            let r = tokio::time::timeout($limit, $first).await;
            match r {
                Ok(Ok(v)) => {
                    $crate::db::tripped(&$pool, t0.elapsed());
                    break Ok::<_, $crate::error::DbError>(($c, v));
                }
                Ok(Err(e)) => {
                    // Whatever part of the round trip ran, the connection is not known to be clean.
                    drop($c.detach());
                    if !($crate::db::stale(&e) && closed < $crate::db::MAX_POOL) {
                        break Err($crate::error::DbError::from(e));
                    }
                    closed += 1;
                }
                Err(_) => {
                    drop($c.detach());
                    $crate::db::drain(&$pool);
                    if silent {
                        break Err($crate::db::silence($limit));
                    }
                    silent = true;
                }
            }
        }
    }};
}
pub(crate) use first_trip;

/// No answer to a round trip that sends nothing of the user's, on a fresh connection too.
pub(crate) fn silence(limit: Duration) -> DbError {
    DbError::new("timeout", format!("No answer from the database for {} seconds, on a new connection either. The network may have stopped passing traffic.", limit.as_secs()))
}

/// Where a pool's connections go, for `reachable`; None over a Unix socket, which a network cannot drop.
pub(crate) trait Endpoint {
    fn endpoint(&self) -> Option<(String, u16)>;
}
impl Endpoint for PgConnectOptions {
    fn endpoint(&self) -> Option<(String, u16)> {
        self.get_socket().is_none().then(|| (self.get_host().to_string(), self.get_port()))
    }
}
impl Endpoint for MySqlConnectOptions {
    fn endpoint(&self) -> Option<(String, u16)> {
        self.get_socket().is_none().then(|| (self.get_host().to_string(), self.get_port()))
    }
}

/// How long `reachable` waits for a TCP connection: a few round trips of even a slow link.
const REACH: Duration = Duration::from_secs(10);

/// Slow, or gone? A wait that ran out says neither, so this asks the network directly: a fresh TCP connection to the
/// server, closed at once with nothing sent (no sign-in, no session, no statement). Made: the server is there and the
/// link is only slow or busy. Refused, unroutable, or not made within REACH: it is not there.
pub(crate) async fn reachable<DB: sqlx::Database>(p: &sqlx::Pool<DB>) -> Res<()>
where
    <DB::Connection as Connection>::Options: Endpoint,
{
    reach(&*p.connect_options()).await
}

pub(crate) async fn reach(o: &impl Endpoint) -> Res<()> {
    let Some((host, port)) = o.endpoint() else { return Ok(()) };
    match tokio::time::timeout(REACH, tokio::net::TcpStream::connect((host.as_str(), port))).await {
        Ok(Ok(_)) => Ok(()),
        // Said after "Could not reach host:port" in the UI: the cause alone.
        Ok(Err(e)) => Err(DbError::new("connection", format!("{e}."))),
        Err(_) => Err(DbError::new("connection", format!("No network connection within {} seconds.", REACH.as_secs()))),
    }
}

fn busy(max: u32) -> DbError {
    DbError::new("busy", format!("All {max} connections are busy with running queries. Try again when one finishes, or cancel one."))
}

/// A pool that gave no connection, said for what it is: the server is gone ("connection"), every connection is running
/// a statement ("busy"), or a new connection could not sign in, in time (SIGN_IN) or at all because the link dropped it
/// mid-way while the server stays reachable ("timeout"). Only the first is a lost connection; the others leave the
/// session open.
pub(crate) async fn acquire_failed<DB: sqlx::Database>(p: sqlx::Pool<DB>, e: sqlx::Error) -> DbError
where
    <DB::Connection as Connection>::Options: Endpoint,
{
    let cut = matches!(e, sqlx::Error::Io(_) | sqlx::Error::Protocol(_));
    if !cut && !matches!(e, sqlx::Error::PoolTimedOut) {
        return e.into();
    }
    if let Err(gone) = reachable(&p).await {
        return gone;
    }
    if cut {
        return DbError::new("timeout", format!("A new connection was closed before it finished signing in ({}), though the server accepts connections. The network may be dropping traffic.", DbError::from(e).message));
    }
    let max = p.options().get_max_connections();
    if p.size() >= max && p.num_idle() == 0 {
        return busy(max);
    }
    DbError::new("timeout", format!("A new connection did not finish signing in within {} seconds. The network may be very slow.", SIGN_IN.as_secs()))
}

/// How long a statement waits for a connection that running statements hold: then it is told they are busy.
const ACQUIRE: Duration = Duration::from_secs(10);
/// The longest a new connection may take to sign in (the pool's own acquire timeout). How long it takes is the link's
/// at that moment, not the one measured when the session opened: a link that slows down afterwards still signs in.
const SIGN_IN: Duration = Duration::from_secs(60);
/// A round trip that sends nothing of the user's is unanswered after this long. The database is "unresponsive" only once
/// neither the health check's ping nor any statement of the session was answered for this long: a slow database answers
/// within it, or keeps answering statements meanwhile.
pub(crate) const STALL: Duration = Duration::from_secs(20);

/// What a pool's link has shown lately, for `take`: when a connection last began its way back to the pool, and how long
/// the latest first round trip took. sqlx tests every connection as it is released, a round trip during which the
/// connection is neither idle nor in use: a statement that comes in meanwhile would open a connection of its own, a
/// whole sign-in of several round trips on a slow link, where waiting for the released one costs at most one. `waiting`:
/// statements waiting for a connection now, which the health check never takes one from.
#[derive(Default)]
pub(crate) struct Link {
    released: Mutex<Option<Instant>>,
    trip: Mutex<Duration>,
    waiting: std::sync::atomic::AtomicUsize,
}

/// Links by pool. A pool is known by its connect options' allocation, which lives as long as the pool and is replaced
/// only by set_connect_options (`register` again after it).
static LINKS: std::sync::LazyLock<Mutex<HashMap<usize, Arc<Link>>>> = std::sync::LazyLock::new(Default::default);

fn pool_key<DB: sqlx::Database>(p: &sqlx::Pool<DB>) -> usize {
    Arc::as_ptr(&p.connect_options()) as *const () as usize
}

fn link_of<DB: sqlx::Database>(p: &sqlx::Pool<DB>) -> Option<Arc<Link>> {
    LINKS.lock().unwrap().get(&pool_key(p)).cloned()
}

fn register<DB: sqlx::Database>(p: &sqlx::Pool<DB>, link: &Arc<Link>) {
    LINKS.lock().unwrap().insert(pool_key(p), link.clone());
}

fn unregister<DB: sqlx::Database>(p: &sqlx::Pool<DB>) {
    LINKS.lock().unwrap().remove(&pool_key(p));
}

/// A first round trip answered in `took`: the link's current round trip, for `take`.
pub(crate) fn tripped<DB: sqlx::Database>(p: &sqlx::Pool<DB>, took: Duration) {
    if let Some(l) = link_of(p) {
        *l.trip.lock().unwrap() = took;
    }
}

/// Drop every idle connection of a pool (their link went silent): the next statement opens a fresh one.
pub(crate) fn drain<DB: sqlx::Database>(p: &sqlx::Pool<DB>) {
    while let Some(c) = p.try_acquire() {
        drop(c.detach());
    }
}

/// Back to the pool, as dropping it would, but closed when the link does not answer sqlx's test on release within
/// STALL: on a link that went silent that test would wait forever and keep the connection's place in the pool.
fn back<DB: sqlx::Database>(mut c: sqlx::pool::PoolConnection<DB>) {
    let back = c.return_to_pool();
    tokio::spawn(async move {
        let _ = tokio::time::timeout(STALL, back).await;
    });
}

/// `back`, telling the pool's link at once that a connection is on its way back (`take` waits for it): before the
/// spawned task even starts, a statement that comes right after would otherwise open a connection of its own.
pub(crate) fn release<DB: sqlx::Database>(p: &sqlx::Pool<DB>, c: sqlx::pool::PoolConnection<DB>) {
    if let Some(l) = link_of(p) {
        *l.released.lock().unwrap() = Some(Instant::now());
    }
    back(c);
}

/// A connection from the pool, or why there is none, decided by what the wait is for rather than by one deadline:
/// - one on its way back to the pool (sqlx's test on release) is waited for, about a round trip (`Link`);
/// - every connection running a statement: "busy" after ACQUIRE;
/// - a new connection signing in: as long as the server stays reachable, up to SIGN_IN, however slow the link is now;
/// - the server unreachable: "connection" as soon as that is seen (checked every ACQUIRE).
///
/// ponytail: whether this wait opens a connection is read when it starts; one that loses its opening to a concurrent
/// statement then waits for the slower sign-in limit instead of being told "busy" after ACQUIRE.
pub(crate) async fn take<DB: sqlx::Database>(p: &sqlx::Pool<DB>) -> Res<sqlx::pool::PoolConnection<DB>>
where
    <DB::Connection as Connection>::Options: Endpoint,
{
    let max = p.options().get_max_connections();
    let link = link_of(p);
    let _waiting = link.as_ref().map(|l| Waiting::new(l.clone()));
    if let (Some(l), true) = (&link, p.num_idle() == 0 && p.size() > 0) {
        let (at, trip) = (*l.released.lock().unwrap(), *l.trip.lock().unwrap());
        if let Some(at) = at {
            let until = at + trip * 2 + Duration::from_millis(50);
            while p.num_idle() == 0 && Instant::now() < until {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
    }
    let opening = p.num_idle() == 0 && p.size() < max;
    let acquire = p.acquire();
    tokio::pin!(acquire);
    loop {
        match tokio::time::timeout(ACQUIRE, &mut acquire).await {
            Ok(Ok(c)) => return Ok(c),
            Ok(Err(e)) => return Err(acquire_failed(p.clone(), e).await),
            Err(_) => {
                reachable(p).await?;
                if !opening && p.num_idle() == 0 && p.size() >= max {
                    return Err(busy(max));
                }
            }
        }
    }
}

/// A wait in `take`, counted in its link while it lasts.
struct Waiting(Arc<Link>);
impl Waiting {
    fn new(l: Arc<Link>) -> Self {
        l.waiting.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Waiting(l)
    }
}
impl Drop for Waiting {
    fn drop(&mut self) {
        self.0.waiting.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Statements are waiting for a connection of this pool now.
fn wanted<DB: sqlx::Database>(p: &sqlx::Pool<DB>) -> bool {
    link_of(p).is_some_and(|l| l.waiting.load(std::sync::atomic::Ordering::SeqCst) > 0)
}

/// Every pool of a session: SIGN_IN as its acquire timeout (`take` decides what a wait means), the idle test of
/// PING_IDLE, and its link watched (`Link`).
fn pool_options<DB: sqlx::Database>(max: u32, link: &Arc<Link>) -> sqlx::pool::PoolOptions<DB> {
    let link = link.clone();
    sqlx::pool::PoolOptions::<DB>::new()
        .max_connections(max)
        .acquire_timeout(SIGN_IN)
        .idle_timeout(Duration::from_secs(300))
        .test_before_acquire(false)
        .before_acquire(|conn, meta| Box::pin(async move { if meta.idle_for >= PING_IDLE { conn.ping().await?; } Ok(true) }))
        .after_release(move |_, _| {
            *link.released.lock().unwrap() = Some(Instant::now());
            Box::pin(async { Ok(true) })
        })
}

/// Version, database and the databases this account may connect to, in one round trip.
const PG_OPENED: &str = "select 'PostgreSQL ' || current_setting('server_version'), current_database()::text, array(select datname::text from pg_database where datallowconn and not datistemplate and has_database_privilege(datname, 'CONNECT') order by 1)";
/// Version and visible schemas, in one round trip: one row per schema, and one with no schema when none is visible.
const MY_OPENED: &str = "select cast(concat(if(@@version_comment like '%MariaDB%', 'MariaDB ', 'MySQL '), version()) as char), cast(s.SCHEMA_NAME as char) from (select 1) one left join information_schema.SCHEMATA s on s.SCHEMA_NAME not in ('information_schema','performance_schema','mysql','sys') order by 2";

pub async fn open(cfg: &ConnConfig, database: &str, password: &str, max: u32) -> Res<Session> {
    open_as(cfg, database, password, max, false).await
}

/// `open`, for agents when `agent` is set: its statements, the ones that open it included, stay out of the history.
///
/// One sign-in: the pool's first connection, which then reads what the session needs to know. An unreachable server is
/// said at once (`reach`), before the pool would retry it until its timeout.
pub async fn open_as(cfg: &ConnConfig, database: &str, password: &str, max: u32, agent: bool) -> Res<Session> {
    let meta = ConnMeta { id: cfg.id.clone(), name: cfg.name.clone(), environment: cfg.environment.clone(), engine: if cfg.engine == "postgres" { "postgres" } else { "mysql" }, agent };
    let link = Arc::new(Link::default());
    if cfg.engine == "postgres" {
        let o = pg_options(cfg, database, password);
        reach(&o).await?;
        let pool = match pool_options::<Postgres>(max, &link).connect_with(o.clone()).await {
            Ok(p) => p,
            Err(e) => return Err(explained::<sqlx::PgConnection>(e, &o).await),
        };
        register(&pool, &link);
        let mut sess = Session::new(meta, Pool::Pg(pool.clone()), database.to_string());
        let mut c = pool.acquire().await?;
        let t0 = Instant::now();
        let (version, current, databases): (String, String, Vec<String>) = history::logged(&sess, "connect", PG_OPENED, None, |_| 1, sqlx::query_as(PG_OPENED).fetch_one(&mut *c)).await?;
        *link.trip.lock().unwrap() = t0.elapsed();
        release(&pool, c);
        (sess.database, sess.databases) = (current, databases);
        sess.server_version = clean_version(&version);
        Ok(sess)
    } else {
        let o = my_options(cfg, database, password);
        reach(&o).await?;
        let pool = match pool_options::<MySql>(max, &link)
            .after_connect(move |conn, _| {
                Box::pin(async move {
                    // Every new session starts read-only; each statement re-asserts it before running.
                    conn.execute("SET SESSION TRANSACTION READ ONLY").await?;
                    if agent {
                        my_plain_quotes(conn).await?;
                    }
                    Ok(())
                })
            })
            .connect_with(o.clone())
            .await
        {
            Ok(p) => p,
            Err(e) => return Err(explained::<sqlx::MySqlConnection>(e, &o).await),
        };
        let mut sess = Session::new(meta, Pool::My(pool.clone()), database.to_string());
        let mut c = pool.acquire().await?;
        let t0 = Instant::now();
        let rows: Vec<(String, Option<String>)> = history::logged(&sess, "connect", MY_OPENED, None, |r: &Vec<(String, Option<String>)>| r.len() as u64, sqlx::query_as(MY_OPENED).fetch_all(&mut *c)).await?;
        *link.trip.lock().unwrap() = t0.elapsed();
        let version = rows.first().map(|r| r.0.clone()).unwrap_or_default();
        let schemas: Vec<String> = rows.into_iter().filter_map(|r| r.1).collect();
        // No default schema configured: Loupe's own tabs open bound to the first visible one so unqualified SQL works.
        // Agents get no such choice made for them: their session stays without a database until they name one. The
        // connection already open takes it with USE, the ones the pool opens later from their options: no second sign-in.
        let db = if !database.is_empty() || agent { database.to_string() } else { schemas.first().cloned().unwrap_or_default() };
        if database.is_empty() && !db.is_empty() {
            if let Err(e) = (&mut *c).execute(format!("USE {}", ident("mysql", &db)).as_str()).await {
                drop(c.detach());
                pool.close().await;
                return Err(e.into());
            }
            pool.set_connect_options(my_options(cfg, &db, password));
        }
        register(&pool, &link);
        release(&pool, c);
        sess.database = db;
        sess.databases = schemas;
        sess.server_version = clean_version(&version);
        Ok(sess)
    }
}

pub(crate) fn clean_version(v: &str) -> String {
    // "PostgreSQL 16.4 (Debian 16.4-1.pgdg120+1)" → "PostgreSQL 16.4"; "MySQL 8.4.3" stays.
    v.split(" (").next().unwrap_or(v).split('-').next().unwrap_or(v).trim().to_string()
}

impl Session {
    fn new(meta: ConnMeta, pool: Pool, database: String) -> Self {
        // Signs in as the statements' pool does, but only when a statement has to be stopped; kept 5 minutes after. No
        // test before use: a request that gets no answer within STALL drops its connection (`kill`), where sqlx's test
        // on a silent link would wait out the whole acquire timeout.
        let control = match &pool {
            Pool::Pg(p) => Pool::Pg(sqlx::pool::PoolOptions::new().max_connections(1).acquire_timeout(SIGN_IN).idle_timeout(Duration::from_secs(300)).test_before_acquire(false).connect_lazy_with((*p.connect_options()).clone())),
            Pool::My(p) => Pool::My(sqlx::pool::PoolOptions::new().max_connections(1).acquire_timeout(SIGN_IN).idle_timeout(Duration::from_secs(300)).test_before_acquire(false).connect_lazy_with((*p.connect_options()).clone())),
        };
        Session { meta, pool, control, database, server_version: String::new(), databases: vec![], catalog: RwLock::new(None), reading: tokio::sync::Mutex::new(()), pg_types: Mutex::new(HashMap::new()), pg_rels: Mutex::new(HashMap::new()), answered: std::sync::atomic::AtomicI64::new(history::now_ms()) }
    }

    /// The database answered one of this session's statements (a result or an error of its own).
    pub(crate) fn heard(&self) {
        self.answered.store(history::now_ms(), std::sync::atomic::Ordering::Relaxed);
    }

    /// When the database last answered one of this session's statements (ms since the epoch).
    pub fn last_answered(&self) -> i64 {
        self.answered.load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn engine(&self) -> &'static str {
        match self.pool {
            Pool::Pg(_) => "postgres",
            Pool::My(_) => "mysql",
        }
    }

    /// Closes the pool, waiting for its connections at most a few seconds: one whose link went silent never comes back,
    /// and closing (a reconnect, a disconnect) must not wait for it. The pool is closed for every use at once.
    pub async fn close(&self) {
        let wait = Duration::from_secs(5);
        match (&self.pool, &self.control) {
            (Pool::Pg(p), Pool::Pg(c)) => {
                unregister(p);
                let _ = tokio::time::timeout(wait, async { tokio::join!(p.close(), c.close()) }).await;
            }
            (Pool::My(p), Pool::My(c)) => {
                unregister(p);
                let _ = tokio::time::timeout(wait, async { tokio::join!(p.close(), c.close()) }).await;
            }
            _ => unreachable!("a session's pools are of one engine"),
        }
    }

    pub async fn introspect(&self) -> Res<Arc<Catalog>> {
        let mut cat = match &self.pool {
            Pool::Pg(p) => crate::introspect::postgres(self, p).await?,
            Pool::My(p) => crate::introspect::mysql(self, p, &self.database).await?,
        };
        cat.read_at = history::now_ms();
        let cat = Arc::new(cat);
        *self.catalog.write().await = Some(cat.clone());
        Ok(cat)
    }

    /// The catalog read at `since` (ms since the epoch) or later: the one held if it is that recent, else a new read.
    /// One read at a time: a caller that waited for another's read takes its result.
    pub async fn catalog_since(&self, since: i64) -> Res<Arc<Catalog>> {
        let _one = self.reading.lock().await;
        if let Some(c) = self.catalog.read().await.clone().filter(|c| c.read_at >= since) {
            return Ok(c);
        }
        self.introspect().await
    }

    /// A table's size on disk, read when it is shown. PostgreSQL only: MySQL's catalog already carries sizes, which its
    /// server keeps as statistics, so they cost nothing there.
    pub async fn table_size(&self, schema: &str, table: &str) -> Res<Option<f64>> {
        match &self.pool {
            Pool::Pg(p) => crate::introspect::pg_table_size(self, p, schema, table).await,
            Pool::My(_) => Ok(self.catalog().await?.table(schema, table).and_then(|t| t.size_bytes)),
        }
    }

    pub async fn catalog(&self) -> Res<Arc<Catalog>> {
        if let Some(c) = self.catalog.read().await.clone() {
            return Ok(c);
        }
        self.catalog_since(0).await
    }
}

/* Execution ------------------------------------------------------------------ */

fn first_word(sql: &str) -> String {
    let mut s = sql.trim_start();
    // skip leading comments so "-- note\nselect" reports SELECT
    loop {
        if let Some(rest) = s.strip_prefix("--") {
            s = rest.split_once('\n').map(|x| x.1).unwrap_or("").trim_start();
        } else if let Some(rest) = s.strip_prefix("/*") {
            s = rest.split_once("*/").map(|x| x.1).unwrap_or("").trim_start();
        } else {
            break;
        }
    }
    s.split(|c: char| !c.is_alphanumeric() && c != '_').next().unwrap_or("").to_uppercase()
}

impl Registry {
    /// Track a running statement and arm its time limit: at timeout_ms the server is asked to stop it. `pool` is the
    /// one stop requests go through: a session's `control`, never the pool the statement's connection came from.
    pub(crate) fn add(&self, rid: &str, pool: Pool, pid: i64, timeout_ms: u64) -> Arc<Mutex<Option<&'static str>>> {
        let reason = Arc::new(Mutex::new(None));
        let me = self.clone();
        let id = rid.to_string();
        let timer = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(timeout_ms)).await;
            me.cancel(&id, "timeout").await;
        });
        self.0.lock().unwrap().insert(rid.to_string(), Running { pool, pid, reason: reason.clone(), timer: timer.abort_handle(), gate: Arc::default() });
        reason
    }
    /// The statement ended. Waits for a stop request already on its way: once this returns, nothing sent for this
    /// statement can reach its connection, which may then run another statement.
    pub(crate) async fn remove(&self, rid: &str) {
        let r = self.0.lock().unwrap().remove(rid);
        if let Some(r) = r {
            let _sent = r.gate.lock().await;
            r.timer.abort();
        }
    }
    /// A stop was asked for this statement (cancel or time limit): a reader can stop taking its rows. PostgreSQL does not
    /// act on a cancel while it sends a FETCH's rows, so a reader that kept reading would wait for all of them.
    pub(crate) fn stopped(&self, rid: &str) -> bool {
        self.0.lock().unwrap().get(rid).is_some_and(|r| r.reason.lock().unwrap().is_some())
    }
    /// The server's id of the connection a tracked request runs on, once it is known (0 until then: a cancel before is
    /// still recorded as its reason).
    pub(crate) fn set_pid(&self, rid: &str, pid: i64) {
        if let Some(r) = self.0.lock().unwrap().get_mut(rid) {
            r.pid = pid;
        }
    }

    /// Ask the server to stop a running statement. Returns false when nothing with this id is running. The request
    /// holds the statement's gate from the moment it is found registered, so `remove` cannot let the connection go to
    /// another statement before the request has arrived (or given up). One request at a time: a second finds it taken.
    pub async fn cancel(&self, rid: &str, why: &'static str) -> bool {
        let target = {
            let map = self.0.lock().unwrap();
            map.get(rid).map(|r| {
                r.reason.lock().unwrap().get_or_insert(why);
                (r.pool.clone(), r.pid, r.gate.clone().try_lock_owned().ok())
            })
        };
        let Some((pool, pid, gate)) = target else { return false };
        if let (true, Some(_sent)) = (pid > 0, gate) {
            kill(&pool, pid).await;
        }
        true
    }
}

/// What a COMMIT did, as far as Loupe can know.
#[derive(Debug)]
pub(crate) enum Committed {
    Yes,
    /// The server answered with an error that establishes the transaction did not commit.
    No(DbError),
    /// Anything else (no answer, a closed connection, a protocol error, the wait ran out, a MySQL error that can come
    /// after part of the commit was done): the server may or may not have committed. Never reported as either, nor retried.
    Unknown(DbError),
}

/// How long a COMMIT's answer is waited for.
const COMMIT_WAIT: Duration = Duration::from_secs(30);

/// MySQL errors from COMMIT that leave nothing committed: InnoDB rolled the transaction back (deadlock, lock wait,
/// a replication plugin's veto), or refused to commit it while read-only, leaving it open until the connection, which
/// Loupe then closes, ends it. Others (an engine or binary-log failure during the commit) can come after part of it.
const MY_NOT_COMMITTED: [u16; 6] = [1205, 1213, 1290, 1792, 1836, 3101];

/// Sends COMMIT (`sent`: the driver's execute of it) and says what came of it. PostgreSQL reports an error from COMMIT
/// only before it commits (a failure after is a server crash, which closes the connection); MySQL only for the codes
/// above. Any other outcome is unknown.
pub(crate) async fn commit<T>(sent: impl std::future::Future<Output = sqlx::Result<T>>) -> Committed {
    match tokio::time::timeout(COMMIT_WAIT, sent).await {
        Ok(Ok(_)) => Committed::Yes,
        Ok(Err(e @ sqlx::Error::Database(_))) => {
            let my = e.as_database_error().and_then(|d| d.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()).map(|m| m.number());
            match DbError::from(e) {
                e if e.kind == "connection" => Committed::Unknown(e),
                e if my.is_some_and(|n| !MY_NOT_COMMITTED.contains(&n)) => Committed::Unknown(e),
                e => Committed::No(e),
            }
        }
        Ok(Err(e)) => Committed::Unknown(e.into()),
        Err(_) => Committed::Unknown(DbError::new("connection", format!("The server did not answer COMMIT within {} seconds.", COMMIT_WAIT.as_secs()))),
    }
}

/// The kind of an error whose write may or may not have been applied: never to be retried as if it failed.
pub(crate) const UNKNOWN: &str = "unknown";

impl Committed {
    /// For a one-statement write (an agent's, a cell edit): Ok when committed, else an error that says what is known.
    pub(crate) fn into_res(self) -> Res<()> {
        match self {
            Committed::Yes => Ok(()),
            Committed::No(e) => Err(DbError { message: format!("COMMIT failed, so the server rolled the change back: {}", e.message), ..e }),
            Committed::Unknown(e) => Err(DbError {
                kind: UNKNOWN,
                message: format!("Outcome unknown: COMMIT was sent, but its outcome could not be confirmed ({}). The change may or may not have been committed: check the data before running it again.", e.message.trim_end_matches('.')),
                ..e
            }),
        }
    }
}

/// Asks the server to stop a statement, over `pool` (a session's `control`: never one whose connections the running
/// statements hold). The control connection may have to sign in first (up to SIGN_IN); the request itself is waited
/// for STALL at most, and a control connection that does not answer within it is dropped, so the next stop signs in
/// afresh rather than queueing behind a link that went silent. The statement's own guard ends its wait anyway.
pub(crate) async fn kill(pool: &Pool, pid: i64) {
    match pool {
        Pool::Pg(p) => kill_on(p, format!("select pg_cancel_backend({pid}::int)")).await,
        Pool::My(p) => kill_on(p, format!("KILL QUERY {pid}")).await,
    }
}

async fn kill_on<DB: sqlx::Database>(p: &sqlx::Pool<DB>, sql: String)
where
    for<'c> &'c mut DB::Connection: Executor<'c, Database = DB>,
{
    let Ok(Ok(mut c)) = tokio::time::timeout(SIGN_IN, p.acquire()).await else { return };
    if !matches!(tokio::time::timeout(STALL, (&mut *c).execute(sql.as_str())).await, Ok(Ok(_))) {
        drop(c.detach());
    }
}

/// `kill` without waiting for it, for a statement whose connection the caller gives up. `held` (the connection) is
/// kept open until the request has gone: while it is, the server's id still names this connection's session (a closed
/// PostgreSQL backend's id can be given to a new session).
pub(crate) fn stop(pool: &Pool, pid: i64, held: impl Send + 'static) {
    let pool = pool.clone();
    tokio::spawn(async move {
        kill(&pool, pid).await;
        drop(held);
    });
}

/// Map an execution failure, knowing whether Loupe itself stopped the statement.
pub(crate) fn classify(e: DbError, reason: Option<&'static str>, timeout_ms: u64, started: Instant) -> DbError {
    let secs = started.elapsed().as_secs_f64();
    match reason {
        Some("cancelled") => return DbError::new("cancelled", format!("Cancelled after {secs:.1} s.")),
        Some(_) => return DbError::new("timeout", format!("Stopped after {:.1} s: the {} s time limit was reached.", secs, timeout_ms as f64 / 1000.0)),
        None => {}
    }
    let code = e.code.as_deref().unwrap_or("");
    let server_timeout = (code == "57014" && e.message.contains("timeout")) || code == "3024";
    if server_timeout {
        return DbError { kind: "timeout", ..e };
    }
    e
}

/// The most rows one SQL workspace statement may return, whatever its own LIMIT says.
pub const SAFETY_CAP: usize = 50_000;

/// What the server does to help hold a row cap (SQL workspace statements only).
pub(crate) enum Assist {
    None,
    /// PostgreSQL: declare this cursor, then fetch cap + 1 rows from it.
    Cursor(String),
    /// MySQL: sql_select_limit = cap + 1 while the statement runs.
    SelectLimit,
    /// Read the whole result (keeping at most the cap): a write's RETURNING rows on a connection that must stay usable.
    Drain,
}

/// How far one statement may read: `max_rows` come back, and one more existing row marks the result as cut.
pub(crate) struct Cut<'a> {
    pub(crate) max_rows: usize,
    pub(crate) assist: Assist,
    /// Values bound to the statement by the driver, never spliced into it. PostgreSQL: bound to `$1…` of the cursor's
    /// DECLARE (so rows still come back as text). MySQL: each set into `@loupe_p1…` with a prepared `SET`, then passed
    /// to the statement's `?` by EXECUTE USING (see my_fetch). Only dashboards bind.
    pub(crate) binds: Vec<Param>,
    /// Where the rows go instead of `Exec::rows` (see `Sink`). A large result then never exists whole in memory.
    pub(crate) sink: Option<Sink<'a>>,
}

/// Where a run's rows go as they are read, instead of `Exec::rows`.
#[derive(Clone, Copy)]
pub(crate) enum Sink<'a> {
    /// JSON arrays of rows, about CHUNK_BYTES each (the SQL workspace's channel to the webview).
    Chunks(&'a (dyn Fn(String) + Sync)),
    /// Each row's values, with the result's columns. false: take no more rows; the run ends as cut off (`truncated`),
    /// and its connection, left mid-result, is discarded. Agents' exports to files (mcp/exec.rs).
    Rows(&'a (dyn Fn(&[ResultColumn], Vec<Value>) -> bool + Sync)),
}

/// Size of one streamed chunk. The webview parses each in a task of its own: 2 MiB of JSON takes it about 5 ms.
const CHUNK_BYTES: usize = 2 << 20;

/// A run's rows as they are read: kept, or handed to the sink.
struct Out<'a> {
    rows: Vec<Vec<Value>>,
    count: usize,
    chunks: u32,
    buf: Vec<u8>,
    sink: Option<Sink<'a>>,
}

impl<'a> Out<'a> {
    fn new(sink: Option<Sink<'a>>) -> Self {
        Out { rows: vec![], count: 0, chunks: 0, buf: vec![], sink }
    }
    /// One row: its values made into JSON values, or written straight into the chunk. false: the sink takes no more.
    fn row<'r>(&mut self, cols: &[ResultColumn], cells: impl Iterator<Item = Res<Cell<'r>>>) -> Res<bool> {
        match self.sink {
            None => self.rows.push(cells.map(|c| c.map(Cell::value)).collect::<Res<_>>()?),
            Some(Sink::Rows(take)) => {
                if !take(cols, cells.map(|c| c.map(Cell::value)).collect::<Res<_>>()?) {
                    return Ok(false);
                }
            }
            Some(Sink::Chunks(_)) => {
                self.buf.push(if self.buf.is_empty() { b'[' } else { b',' });
                self.buf.push(b'[');
                for (i, c) in cells.enumerate() {
                    if i > 0 {
                        self.buf.push(b',');
                    }
                    c?.write(&mut self.buf);
                }
                self.buf.push(b']');
                if self.buf.len() >= CHUNK_BYTES {
                    self.flush();
                }
            }
        }
        self.count += 1;
        Ok(true)
    }
    fn flush(&mut self) {
        let Some(Sink::Chunks(send)) = self.sink else { return };
        if self.buf.is_empty() {
            return;
        }
        self.buf.push(b']');
        let full = std::mem::replace(&mut self.buf, Vec::with_capacity(CHUNK_BYTES + CHUNK_BYTES / 4));
        send(String::from_utf8(full).expect("JSON written from str and serde_json is UTF-8"));
        self.chunks += 1;
    }
}

/// One bound value. Numbers stay text until the driver gets them, so no digit is lost on the way.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Param {
    Null,
    Text(String),
    Int(i64),
    /// An exact decimal, as written.
    Dec(String),
    Bool(bool),
}

/// MySQL user variable holding bound value `k` (1-based).
pub(crate) fn my_var(k: usize) -> String {
    format!("@loupe_p{k}")
}

/// A finished run. `complete` is false when reading stopped with rows left, which leaves the connection mid-protocol.
/// `leftover`: the probe sent after the run (`PG_LEFTOVER`, `my_leftover`) found session state on the connection.
pub(crate) struct Ran {
    pub(crate) exec: Exec,
    pub(crate) complete: bool,
    pub(crate) leftover: bool,
}

pub(crate) const DECLARE: &str = "DECLARE loupe_cur NO SCROLL CURSOR FOR ";

/// How long what a PostgreSQL server sends for an export may stay unacknowledged before the server drops the connection.
pub(crate) const PG_EXPORT_SILENCE_MS: u64 = 30_000;
/// How long a PostgreSQL session may sit idle inside an export's transaction: between two of its statements the client
/// answers within a round trip, and after a statement failed (its time limit) a client that went away never does.
pub(crate) const PG_EXPORT_IDLE_MS: u64 = 10_000;

/// The settings that let a PostgreSQL server end an export by itself when Loupe crashes, freezes or loses the network,
/// for the export's transaction alone (SET LOCAL). Each covers what the others cannot:
/// - statement_timeout: a statement running (computing, or sending to a client that still reads);
/// - idle_in_transaction_session_timeout: a session left inside the transaction, between two statements or after one
///   failed (a statement stopped by its time limit leaves the transaction open until the client, maybe gone, ends it);
/// - tcp_user_timeout (12+, applied by Linux servers): a server blocked sending to a client that acknowledges nothing (a
///   lost network, a frozen client). While blocked in a send the server acts on neither timeout above nor on
///   transaction_timeout, so this is the bound that holds there;
/// - transaction_timeout (17+): the whole transaction, statements and gaps together.
pub(crate) fn pg_export_bounds(server_version: &str, timeout_ms: u64) -> String {
    let major: u32 = server_version.trim_start_matches("PostgreSQL ").chars().take_while(char::is_ascii_digit).collect::<String>().parse().unwrap_or(0);
    let mut s = format!("SET LOCAL statement_timeout = {timeout_ms}; SET LOCAL idle_in_transaction_session_timeout = {PG_EXPORT_IDLE_MS}");
    if major >= 12 {
        s.push_str(&format!("; SET LOCAL tcp_user_timeout = {PG_EXPORT_SILENCE_MS}"));
    }
    if major >= 17 {
        s.push_str(&format!("; SET LOCAL transaction_timeout = {}", timeout_ms + 10_000));
    }
    s
}

/// Why an agent's Production export may not run on this PostgreSQL connection, from what the server said in the export's
/// first round trip: its tcp_user_timeout (as applied to the socket), and the client address it sees. None: it may run.
/// The server's bounds act on the server's own TCP connection. They cover Loupe's connection only when that is the same
/// one: when the server sees Loupe's own socket as its client. A pooler (PgBouncer), an SSH or database tunnel, a TCP
/// proxy or NAT each end the connection and open their own, so the server would end its link to them, not Loupe's, and
/// how they treat a Loupe that went away is theirs: refused, as nothing here can check it.
pub(crate) fn production_export_refusal(server_version: &str, seen: (Option<String>, Option<String>, Option<i32>)) -> Option<String> {
    let (ack, addr, port) = seen;
    match ack.as_deref() {
        None => return Some(format!("{server_version} has no tcp_user_timeout (PostgreSQL 12 or later has it)")),
        Some("0") => return Some("the server does not apply tcp_user_timeout to this connection (it runs on another system than Linux, or the connection is a Unix socket)".into()),
        _ => {}
    }
    let client = addr.as_deref().and_then(|a| a.parse::<std::net::IpAddr>().ok()).zip(port.and_then(|p| u16::try_from(p).ok()));
    match client {
        Some((a, p)) if own_socket(a, p) => None,
        Some((a, p)) => Some(format!("the server sees its client at {a}:{p}, which is not Loupe's own end of the connection, so a pooler such as PgBouncer, a tunnel, a proxy or NAT sits between them, and the server's limits would end its link to that, not Loupe's")),
        None => Some("the server does not say which client it sees".into()),
    }
}

/// Whether this process holds a socket bound to `addr:port` (the server's view of its client): then no intermediary
/// stands between them. ponytail: scans file descriptors below 16384; one above it is missed, which refuses (safe).
fn own_socket(addr: std::net::IpAddr, port: u16) -> bool {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    // SAFETY: getdtablesize has no preconditions.
    let max = unsafe { libc::getdtablesize() }.clamp(0, 16_384);
    (0..max).any(|fd| {
        // SAFETY: getsockname writes at most `len` bytes into the storage it is given; any fd is fine (EBADF, ENOTSOCK).
        let mut ss: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
        let mut len = std::mem::size_of::<libc::sockaddr_storage>() as libc::socklen_t;
        if unsafe { libc::getsockname(fd, (&mut ss as *mut libc::sockaddr_storage).cast(), &mut len) } != 0 {
            return false;
        }
        let (ip, p) = match ss.ss_family as i32 {
            // SAFETY: the family says which address the storage holds.
            libc::AF_INET => {
                let a = unsafe { &*(&ss as *const libc::sockaddr_storage).cast::<libc::sockaddr_in>() };
                (IpAddr::V4(Ipv4Addr::from(u32::from_be(a.sin_addr.s_addr))), u16::from_be(a.sin_port))
            }
            libc::AF_INET6 => {
                let a = unsafe { &*(&ss as *const libc::sockaddr_storage).cast::<libc::sockaddr_in6>() };
                (IpAddr::V6(Ipv6Addr::from(a.sin6_addr.s6_addr)), u16::from_be(a.sin6_port))
            }
            _ => return false,
        };
        p == port && ip.to_canonical() == addr.to_canonical()
    })
}

/// A SQL workspace result: at most `cap` rows, and which cap applied.
#[derive(Debug)]
pub struct Capped {
    pub exec: Exec,
    pub cap: usize,
    pub explicit_limit: bool,
}

/// Run one statement, read-only, with a time limit and cancellation, and return every value exactly. Reading
/// stops after `max_rows` (`truncated` says more existed). Logged to the history under `origin`.
///
/// The statement is first prepared, which makes both servers reject anything that is not a single
/// statement and yields precise syntax errors; it then runs over the text protocol so values arrive
/// as the server renders them (exact decimals, timestamps with their precision, enum labels…).
pub async fn execute(sess: &Session, reg: &Registry, sql: &str, rid: &str, timeout_ms: u64, max_rows: usize, origin: &str) -> Res<Exec> {
    run_logged(sess, reg, sql, rid, timeout_ms, Cut { max_rows, assist: Assist::None, binds: vec![], sink: None }, origin).await
}

/// The SQL workspace: `row_limit` applies to a statement with no top-level LIMIT, otherwise SAFETY_CAP does. The
/// server enforces it where it can (a PostgreSQL cursor, MySQL's sql_select_limit); nothing is appended to the SQL.
/// With a `sink` the rows are streamed to it (see `Cut::sink`) and `Exec::rows` stays empty.
#[allow(clippy::too_many_arguments)]
pub async fn query(sess: &Session, reg: &Registry, sql: &str, rid: &str, timeout_ms: u64, row_limit: usize, origin: &str, sink: Option<&(dyn Fn(String) + Sync)>) -> Res<Capped> {
    let scan = lex::scan(sess.engine(), sql);
    let cap = if scan.limit { SAFETY_CAP } else { row_limit.clamp(1, SAFETY_CAP) };
    let assist = match &sess.pool {
        Pool::Pg(_) if scan.cursor_ok() => Assist::Cursor(format!("{DECLARE}{}", &sql[..scan.end])),
        Pool::My(_) if !scan.limit => Assist::SelectLimit,
        _ => Assist::None,
    };
    let exec = run_logged(sess, reg, sql, rid, timeout_ms, Cut { max_rows: cap, assist, binds: vec![], sink: sink.map(Sink::Chunks) }, origin).await?;
    Ok(Capped { exec, cap, explicit_limit: scan.limit })
}

async fn run_logged(sess: &Session, reg: &Registry, sql: &str, rid: &str, timeout_ms: u64, cut: Cut<'_>, origin: &str) -> Res<Exec> {
    let (at, started) = (history::now_ms(), Instant::now());
    let out = run(sess, reg, sql, rid, timeout_ms, cut).await;
    let ms = match &out {
        Ok(e) => e.ms,
        Err(_) => started.elapsed().as_millis() as u64,
    };
    history::log(sess, origin, sql, None, at, ms, out.as_ref().map(|e| if e.columns.is_empty() { (None, Some(e.affected)) } else { (Some(e.count as u64), None) }));
    out
}

/// A position counted from the start of `DECLARE ... FOR <sql>` becomes one counted from the user's SQL.
fn shifted(mut e: DbError, by: usize) -> DbError {
    e.position = e.position.and_then(|p| p.checked_sub(by)).filter(|&p| p > 0);
    e
}

/// Reads run on pooled connections that Loupe reuses for other queries. MySQL keeps what a statement sets in the session
/// (user variables, settings) after the read's ROLLBACK, where the next query on that connection would meet it, so such a
/// statement is refused before anything is sent. PostgreSQL rolls SET and set_config back with the transaction; a
/// temporary table belongs to a session too, so CREATE TEMP TABLE is refused here as well (the read-only transaction
/// would refuse it anyway).
pub(crate) fn shared_ok(engine: &str, sql: &str) -> Res<()> {
    if engine != "mysql" {
        if lex::pg_temp_table(sql).is_some() {
            return Err(DbError::input("A temporary table belongs to the session that creates it, and reads run on connections shared with other queries, so it was not run. Run it in a query page's transaction: the table then lives on that transaction's own connection, for the statements after it, until Commit or Roll Back."));
        }
    } else if let Some(what) = lex::my_session_change(sql) {
        return Err(DbError::input(format!(
            "“{what}” changes the session, and reads run on connections shared with other queries, where it would stay behind, so it was not run. To keep a value for the statements after it, assign it with SET @name = … in a query page: that runs in the page's transaction, on a connection of its own."
        )));
    }
    // MySQL runs what is inside executable comments: they are read as code here.
    let code = if engine == "mysql" { lex::my_opened(sql) } else { sql.to_string() };
    let first = lex::scan(engine, &code).first;
    let reads: &[&str] = if engine == "mysql" { &MY_READS } else { &PG_READS };
    if !first.is_empty() && !reads.contains(&first.as_str()) {
        return Err(DbError::input(format!(
            "{first} is not a read. Reads run on connections shared with other queries, where what it leaves behind on the session (locks, prepared statements, loaded code) would stay after the read's ROLLBACK, so it was not run. Run it in a query page, where it is judged for a transaction of its own."
        )));
    }
    let locks: &[&str] = if engine == "mysql" { &MY_SESSION_LOCKS } else { &PG_SESSION_LOCKS };
    if let Some(f) = lex::calls(engine, &code).into_iter().find(|f| locks.iter().any(|l| l.eq_ignore_ascii_case(&f.name))) {
        return Err(DbError::input(format!(
            "{}() takes a lock that belongs to the session and outlives the read's ROLLBACK. Reads run on connections shared with other queries, where the lock would stay held, so it was not run.{}",
            f.name,
            if engine == "mysql" { "" } else { " A transaction-level lock (pg_advisory_xact_lock) is released with the read." }
        )));
    }
    Ok(())
}

/// Statements a shared read may start with. Everything else either fails in a read-only transaction anyway or leaves
/// state on the session that its ROLLBACK does not undo (FLUSH TABLES WITH READ LOCK, KILL, PREPARE, DEALLOCATE, LOAD…).
/// PostgreSQL's SET and RESET are undone with the transaction, so they may run.
const MY_READS: [&str; 9] = ["SELECT", "WITH", "VALUES", "TABLE", "SHOW", "EXPLAIN", "DESCRIBE", "DESC", "HELP"];
const PG_READS: [&str; 8] = ["SELECT", "WITH", "VALUES", "TABLE", "SHOW", "EXPLAIN", "SET", "RESET"];
/// Functions that take a session-level lock, which a ROLLBACK does not release.
const MY_SESSION_LOCKS: [&str; 1] = ["GET_LOCK"];
const PG_SESSION_LOCKS: [&str; 4] = ["pg_advisory_lock", "pg_advisory_lock_shared", "pg_try_advisory_lock", "pg_try_advisory_lock_shared"];

/// Round trips before the first row: the session's id with the transaction's start (one), preparing the statement
/// (one, plus a catalog lookup for a type or table the session has not seen yet) and the statement with its
/// ROLLBACK (one). The session id comes first, on its own, so cancel() can reach the statement while it runs.
pub(crate) async fn run(sess: &Session, reg: &Registry, sql: &str, rid: &str, timeout_ms: u64, cut: Cut<'_>) -> Res<Exec> {
    shared_ok(sess.engine(), sql)?;
    let timeout_ms = timeout_ms.clamp(500, 3_600_000);
    let started = Instant::now();
    // The registry's timer asks the server to stop at timeout_ms; this guard only covers a server that stops answering.
    let guard = Duration::from_millis(timeout_ms + 10_000);
    match &sess.pool {
        Pool::Pg(pool) => {
            // An agent's export streams a whole result: it gets the bounds that let the server end it alone (pg_export_bounds).
            // On Production it runs only where those bounds are known to cover Loupe's own connection (production_export_refusal).
            let export = matches!(cut.sink, Some(Sink::Rows(_)));
            let begin = if export {
                format!("select pg_backend_pid(); BEGIN READ ONLY; {}; select current_setting('tcp_user_timeout', true), host(inet_client_addr()), inet_client_port()", pg_export_bounds(&sess.server_version, timeout_ms))
            } else {
                format!("select pg_backend_pid(); BEGIN READ ONLY; SET LOCAL statement_timeout = {timeout_ms}")
            };
            let (mut conn, (pid, seen)) = first_trip!(pool, c => async {
                let rows = (&mut *c).fetch_all(begin.as_str()).await?;
                let pid = rows.first().ok_or(sqlx::Error::RowNotFound)?.try_get::<i32, _>(0)?;
                let seen = rows.get(1).map(|r| (r.try_get::<Option<String>, _>(0).ok().flatten(), r.try_get::<Option<String>, _>(1).ok().flatten(), r.try_get::<Option<i32>, _>(2).ok().flatten()));
                Ok::<_, sqlx::Error>((pid, seen.unwrap_or_default()))
            })?;
            if export && sess.meta.environment.as_deref() == Some("production") {
                if let Some(why) = production_export_refusal(&sess.server_version, seen) {
                    settle(conn, None, None).await;
                    return Err(DbError::input(format!(
                        "Production exports are refused on this connection: {why}. The server could then not be relied on to end an export by itself if Loupe or the network went away mid-way. execute_query without output still returns rows within the connection's limits."
                    )));
                }
            }
            let reason = reg.add(rid, sess.control.clone(), pid as i64, timeout_ms + 250);
            let out = tokio::time::timeout(guard, pg_fetch(sess, &mut conn, sql, &cut, &format!("ROLLBACK;{PG_LEFTOVER}"))).await;
            reg.remove(rid).await;
            let why = *reason.lock().unwrap();
            match out {
                // Some statements end normally when interrupted (MySQL's SLEEP returns 1): never report that as a result.
                Ok(Ok(ran)) if why.is_some() => {
                    // Stopped taking rows mid-stream (an export that saw the stop): the connection is mid-result, so it is
                    // discarded, which ends the statement on the server even while it is still sending.
                    if ran.complete {
                        settle(conn, None, Some(PG_LEFTOVER)).await;
                    } else {
                        stop(&sess.control, pid as i64, conn.detach());
                    }
                    Err(classify(DbError::new("timeout", ""), why, timeout_ms, started))
                }
                // Read to the end: the ROLLBACK that followed the statement has run, and the probe after it says
                // whether anything stayed on the connection (then it is closed, which the server cleans up).
                Ok(Ok(ran)) if ran.complete => {
                    if ran.leftover {
                        drop(conn.detach());
                    } else {
                        release(pool, conn);
                    }
                    Ok(ran.exec)
                }
                Ok(Ok(ran)) => {
                    // Stopped reading mid-stream: the connection is mid-protocol, so it is discarded (the server rolls back).
                    stop(&sess.control, pid as i64, conn.detach());
                    Ok(ran.exec)
                }
                Ok(Err(e)) => {
                    settle(conn, None, Some(PG_LEFTOVER)).await;
                    Err(classify(e, why, timeout_ms, started))
                }
                Err(_) => {
                    stop(&sess.control, pid as i64, conn.detach());
                    Err(classify(DbError::new("timeout", ""), Some(why.unwrap_or("timeout")), timeout_ms, started))
                }
            }
        }
        Pool::My(pool) => {
            let limited = matches!(cut.assist, Assist::SelectLimit);
            // Session settings are not transactional in MySQL, so they are re-asserted on every run.
            let limit = if limited { format!(" SET SESSION sql_select_limit = {};", cut.max_rows + 1) } else { String::new() };
            let begin = format!("SELECT connection_id(), {}; SET SESSION TRANSACTION READ ONLY;{limit} START TRANSACTION READ ONLY", my_state(sess));
            let (mut conn, (pid, state)) = first_trip!(pool, c => async {
                let r = first_row((&mut *c).fetch_all(begin.as_str()).await?)?;
                Ok::<_, sqlx::Error>((r.try_get::<u64, _>(0)?, r.try_get::<String, _>(1)?))
            })?;
            let leftover = my_leftover(sess, &state);
            let reason = reg.add(rid, sess.control.clone(), pid as i64, timeout_ms);
            let then = if limited { format!("ROLLBACK; SET SESSION sql_select_limit = DEFAULT; {leftover}") } else { format!("ROLLBACK; {leftover}") };
            let out = tokio::time::timeout(guard, my_fetch(&mut conn, sql, &cut, &then)).await;
            reg.remove(rid).await;
            let why = *reason.lock().unwrap();
            match out {
                Ok(Ok(ran)) if why.is_some() => {
                    if ran.complete {
                        settle_my(conn, limited, cut.binds.len(), &leftover).await;
                    } else {
                        stop(&sess.control, pid as i64, conn.detach());
                    }
                    Err(classify(DbError::new("timeout", ""), why, timeout_ms, started))
                }
                // Read to the end: the ROLLBACK (and the reset limit) that followed the statement have run, and so has the probe.
                Ok(Ok(ran)) if ran.complete => {
                    if ran.leftover {
                        drop(conn.detach());
                    } else {
                        release(pool, conn);
                    }
                    Ok(ran.exec)
                }
                Ok(Ok(ran)) => {
                    stop(&sess.control, pid as i64, conn.detach());
                    Ok(ran.exec)
                }
                Ok(Err(e)) => {
                    settle_my(conn, limited, cut.binds.len(), &leftover).await;
                    Err(classify(e, why, timeout_ms, started))
                }
                Err(_) => {
                    stop(&sess.control, pid as i64, conn.detach());
                    Err(classify(DbError::new("timeout", ""), Some(why.unwrap_or("timeout")), timeout_ms, started))
                }
            }
        }
    }
}

fn first_row<R>(rows: Vec<R>) -> sqlx::Result<R> {
    rows.into_iter().next().ok_or(sqlx::Error::RowNotFound)
}

/// One statement on a PostgreSQL connection already inside a transaction: describe it, run it (through the cursor
/// in `cut`, if any), and read its rows as the server renders them. `then`: statements sent after it in the same
/// round trip (the caller's ROLLBACK); they have run when the result is `complete`.
pub(crate) async fn pg_fetch(sess: &Session, conn: &mut sqlx::PgConnection, sql: &str, cut: &Cut<'_>, then: &str) -> Res<Ran> {
    let stmt = (&mut *conn).prepare(sql).await?;
    let cols: Vec<(String, u32, Option<u32>, Option<i16>)> = stmt.columns().iter().map(|c| (c.name().to_string(), c.type_info().oid().map(|o| o.0).unwrap_or(25), c.relation_id().map(|o| o.0), c.relation_attribute_no())).collect();
    drop(stmt);
    let (types, origins) = pg_lookup(sess, conn, cols.iter().map(|c| c.1).collect(), cols.iter().filter_map(|c| c.2).collect()).await?;
    // Each column's type, looked up once rather than for every value.
    let tys: Vec<Option<&PgType>> = cols.iter().map(|c| types.get(&c.1)).collect();
    let columns: Vec<ResultColumn> = cols
        .iter()
        .map(|(name, oid, rel, att)| ResultColumn {
            name: name.clone(),
            ty: pg_type_name(*oid, &types),
            category: pg_category(*oid, &types),
            origin: rel.and_then(|r| origins.get(&r)).and_then(|(s, t, cols)| att.and_then(|a| cols.get(&a)).map(|c| Origin { schema: s.clone(), table: t.clone(), column: c.clone() })),
        })
        .collect();
    let t0 = Instant::now();
    let then = if then.is_empty() { String::new() } else { format!(";{then}") };
    // With a cursor the server stops at cap + 1 rows, so the stream ends by itself and the connection stays usable.
    // Unbound, the DECLARE goes in the same round trip as the FETCH, so positions in errors count from its start.
    let (text, drain, shift): (Cow<str>, bool, usize) = match &cut.assist {
        Assist::Cursor(declare) if cut.binds.is_empty() => (Cow::Owned(format!("{declare};FETCH {} FROM loupe_cur{then}", cut.max_rows + 1)), true, DECLARE.chars().count()),
        Assist::Cursor(declare) => {
            // Bound as text; the statement casts each one to the type it needs. FETCH below still reads text.
            cut.binds
                .iter()
                .fold(sqlx::query(declare.as_str()), |q, b| {
                    q.bind(match b {
                        Param::Null => None,
                        Param::Text(s) | Param::Dec(s) => Some(s.clone()),
                        Param::Int(i) => Some(i.to_string()),
                        Param::Bool(v) => Some(v.to_string()),
                    })
                })
                .execute(&mut *conn)
                .await
                .map_err(|e| shifted(e.into(), DECLARE.chars().count()))?;
            (Cow::Owned(format!("FETCH {} FROM loupe_cur{then}", cut.max_rows + 1)), true, 0)
        }
        // The statement ends at its own text (a trailing `;` and comments dropped); a line break keeps a trailing
        // `--` comment from swallowing what follows.
        _ if !then.is_empty() => (Cow::Owned(format!("{}\n{then}", &sql[..lex::scan("postgres", sql).end])), false, 0),
        _ => (Cow::Borrowed(sql), false, 0),
    };
    let endless = matches!(cut.assist, Assist::Drain);
    // Results that are the statement's own (an unbound cursor's DECLARE, then its FETCH); rows after them are `then`'s.
    let own = if matches!(cut.assist, Assist::Cursor(_)) && cut.binds.is_empty() { 2 } else { 1 };
    let mut out = Out::new(cut.sink);
    let (mut affected, mut truncated, mut complete, mut extra, mut ended, mut leftover) = (0, false, true, 0, 0, false);
    {
        // A plain &str runs over the simple (text) protocol, which is what keeps values exact.
        let mut stream = (&mut *conn).fetch_many(&*text);
        while let Some(item) = stream.try_next().await.map_err(|e| shifted(e.into(), shift))? {
            match item {
                Either::Left(r) => {
                    if ended < own {
                        affected += r.rows_affected();
                    }
                    ended += 1;
                }
                Either::Right(_) if ended >= own => leftover = true,
                Either::Right(row) => {
                    if out.count >= cut.max_rows {
                        // One row past the cap says there is more. A cursor ends right after it; otherwise stop reading.
                        truncated = true;
                        extra += 1;
                        if !endless && (!drain || extra > 1) {
                            complete = false;
                            break;
                        }
                        continue;
                    }
                    let more = out.row(&columns, tys.iter().enumerate().map(|(i, t)| {
                        let raw = row.try_get_raw(i)?;
                        Ok(if raw.is_null() { Cell::Null } else { pg_cell(<&str as Decode<Postgres>>::decode(raw).map_err(|e| DbError::new("db", e.to_string()))?, *t, &types) })
                    }))?;
                    if !more {
                        // The sink took no more: as when the cap is passed without a cursor, stop reading.
                        truncated = true;
                        complete = false;
                        break;
                    }
                }
            }
        }
    }
    out.flush();
    let ms = t0.elapsed().as_millis() as u64;
    Ok(Ran { exec: Exec { columns, rows: out.rows, count: out.count, chunks: out.chunks, truncated, ms, affected }, complete, leftover })
}

/// One statement on a MySQL connection already inside a transaction. With `SelectLimit` the caller has set
/// sql_select_limit to cap + 1, so the server stops one row past the cap. `then`: as for pg_fetch.
pub(crate) async fn my_fetch(conn: &mut sqlx::MySqlConnection, sql: &str, cut: &Cut<'_>, then: &str) -> Res<Ran> {
    let limited = matches!(cut.assist, Assist::SelectLimit);
    let endless = matches!(cut.assist, Assist::Drain);
    // Bound values: each set into a user variable by a prepared statement of its own, then passed to the statement
    // (written with `?`) through a server-side PREPARE / EXECUTE USING. The rows of EXECUTE come back as text, and
    // its parameters compare like literals (a variable referenced directly would clash with a column's collation).
    let bound = !cut.binds.is_empty();
    for (i, b) in cut.binds.iter().enumerate() {
        let var = my_var(i + 1);
        // One statement text per bound type: sqlx keeps a prepared statement per text and connection, and MySQL reads a
        // later execution's value by the type of the first (a string bound where a number was read as 0). A pooled
        // connection that ran `SET @loupe_p1 = ?` with a number must never read a string through it.
        let q = match b {
            Param::Dec(_) => format!("SET {var} = CAST(? AS DECIMAL(65,30))"),
            Param::Int(_) | Param::Bool(_) => format!("SET {var} = CAST(? AS SIGNED)"),
            Param::Null | Param::Text(_) => format!("SET {var} = ?"),
        };
        let q = sqlx::query(&q);
        match b {
            Param::Null => q.bind(None::<String>),
            Param::Text(s) | Param::Dec(s) => q.bind(s.clone()),
            Param::Int(n) => q.bind(*n),
            Param::Bool(v) => q.bind(*v as i64),
        }
        .execute(&mut *conn)
        .await?;
    }
    let stmt = (&mut *conn).prepare(sql).await?;
    let mut cols: Vec<(String, String)> = stmt.columns().iter().map(|c| (c.name().to_string(), c.type_info().name().to_string())).collect();
    drop(stmt);
    let then = if then.is_empty() { String::new() } else { format!(";{then}") };
    let text: Cow<str> = if bound {
        sqlx::query("SET @loupe_sql = ?").bind(sql).execute(&mut *conn).await?;
        (&mut *conn).execute("PREPARE loupe_dash FROM @loupe_sql").await?;
        // The connection goes back to the pool with no value or statement of this run on it: cleared in the same
        // round trip as the rows. (A cut-off run's connection is dropped.)
        let clear = (1..=cut.binds.len()).map(|k| format!("{} = NULL", my_var(k))).collect::<Vec<_>>().join(", ");
        let args = (1..=cut.binds.len()).map(my_var).collect::<Vec<_>>().join(", ");
        Cow::Owned(format!("EXECUTE loupe_dash USING {args};DEALLOCATE PREPARE loupe_dash;SET {clear}, @loupe_sql = NULL{then}"))
    } else if !then.is_empty() {
        // As in pg_fetch: the statement's own text, then a line break before what follows.
        Cow::Owned(format!("{}\n{then}", &sql[..lex::scan("mysql", sql).end]))
    } else {
        Cow::Borrowed(sql)
    };
    let t0 = Instant::now();
    let mut out = Out::new(cut.sink);
    let mut kinds: Vec<MyKind> = vec![];
    let my_columns = |cols: &[(String, String)]| cols.iter().map(|(name, ty)| ResultColumn { name: name.clone(), ty: ty.to_lowercase(), category: category_my_result(ty), origin: None }).collect::<Vec<_>>();
    let mut columns = my_columns(&cols);
    let (mut affected, mut truncated, mut complete, mut extra, mut ended, mut leftover) = (0, false, true, 0, false, false);
    {
        let mut stream = (&mut *conn).fetch_many(&*text);
        while let Some(item) = stream.try_next().await? {
            match item {
                // The first result is the statement's (EXECUTE's when bound); rows after it are `then`'s.
                Either::Left(r) => {
                    if !ended {
                        affected += r.rows_affected();
                    }
                    ended = true;
                }
                Either::Right(_) if ended => leftover = true,
                Either::Right(row) => {
                    if out.count >= cut.max_rows {
                        // sql_select_limit makes the server stop one row past the cap; otherwise stop reading.
                        truncated = true;
                        extra += 1;
                        if !endless && (!limited || extra > 1) {
                            complete = false;
                            break;
                        }
                        continue;
                    }
                    // MySQL describes no columns when preparing some statements (EXPLAIN FORMAT=TREE, EXPLAIN ANALYZE): the rows do.
                    if cols.is_empty() && !row.is_empty() {
                        cols = row.columns().iter().map(|c| (c.name().to_string(), c.type_info().name().to_string())).collect();
                        columns = my_columns(&cols);
                    }
                    if kinds.len() != cols.len() {
                        kinds = cols.iter().map(|c| my_kind(&c.1)).collect();
                    }
                    let more = out.row(&columns, kinds.iter().enumerate().map(|(i, k)| {
                        let raw = row.try_get_raw(i)?;
                        Ok(if raw.is_null() { Cell::Null } else { my_cell(<&[u8] as Decode<MySql>>::decode(raw).map_err(|e| DbError::new("db", e.to_string()))?, *k) })
                    }))?;
                    if !more {
                        truncated = true;
                        complete = false;
                        break;
                    }
                }
            }
        }
    }
    out.flush();
    let ms = t0.elapsed().as_millis() as u64;
    Ok(Ran { exec: Exec { columns, rows: out.rows, count: out.count, chunks: out.chunks, truncated, ms, affected }, complete, leftover })
}

/* Run Script ---------------------------------------------------------------------------------------------------------
   One statement of a script (script.rs), sent exactly as written over the text protocol and nothing else with it: no
   PREPARE to describe it first and no setting around it, so the script's own ROW_COUNT(), FOUND_ROWS(), SHOW WARNINGS
   and transaction see only its own statements. Columns come from the rows, so a result without rows has none. Every
   row is read (the connection runs the next statement); at most `max_rows` are kept, and only the first result's (a
   MySQL CALL may return several). */

/// A script statement's failure: the server's own error answer keeps its kind; anything else (a lost connection, a
/// network, TLS or protocol failure mid-answer) is "connection": the statement may or may not have run.
fn answered(e: sqlx::Error) -> DbError {
    let server = matches!(e, sqlx::Error::Database(_));
    let d = DbError::from(e);
    if server { d } else { DbError { kind: "connection", ..d } }
}

pub(crate) async fn my_script(conn: &mut sqlx::MySqlConnection, sql: &str, max_rows: usize) -> Res<Exec> {
    let t0 = Instant::now();
    let mut out = Out::new(None);
    let (mut columns, mut kinds): (Vec<ResultColumn>, Vec<MyKind>) = (vec![], vec![]);
    let (mut affected, mut truncated, mut ended) = (0, false, false);
    let mut stream = conn.fetch_many(sql);
    while let Some(item) = stream.try_next().await.map_err(answered)? {
        match item {
            Either::Left(r) => {
                affected += r.rows_affected();
                ended = true;
            }
            Either::Right(_) if ended => {}
            Either::Right(_) if out.count >= max_rows => truncated = true,
            Either::Right(row) => {
                if columns.is_empty() {
                    let cols: Vec<(String, String)> = row.columns().iter().map(|c| (c.name().to_string(), c.type_info().name().to_string())).collect();
                    kinds = cols.iter().map(|c| my_kind(&c.1)).collect();
                    columns = cols.into_iter().map(|(name, ty)| ResultColumn { category: category_my_result(&ty), ty: ty.to_lowercase(), name, origin: None }).collect();
                }
                out.row(&columns, kinds.iter().enumerate().map(|(i, k)| {
                    let raw = row.try_get_raw(i)?;
                    Ok(if raw.is_null() { Cell::Null } else { my_cell(<&[u8] as Decode<MySql>>::decode(raw).map_err(|e| DbError::new("db", e.to_string()))?, *k) })
                }))?;
            }
        }
    }
    Ok(Exec { columns, rows: out.rows, count: out.count, chunks: 0, truncated, ms: t0.elapsed().as_millis() as u64, affected })
}

/// As my_script. The result's types are looked up on a connection of the session's pool, never on the script's (a type
/// the script created and has not committed reads as its oid, its values as text).
pub(crate) async fn pg_script(sess: &Session, conn: &mut sqlx::PgConnection, sql: &str, max_rows: usize) -> Res<Exec> {
    let t0 = Instant::now();
    let mut out = Out::new(None);
    let mut columns: Vec<ResultColumn> = vec![];
    let mut oids: Vec<u32> = vec![];
    let mut types: HashMap<u32, PgType> = HashMap::new();
    let (mut affected, mut truncated, mut ended) = (0, false, false);
    let mut stream = conn.fetch_many(sql);
    while let Some(item) = stream.try_next().await.map_err(answered)? {
        match item {
            Either::Left(r) => {
                affected += r.rows_affected();
                ended = true;
            }
            Either::Right(_) if ended => {}
            Either::Right(_) if out.count >= max_rows => truncated = true,
            Either::Right(row) => {
                if columns.is_empty() && !row.is_empty() {
                    oids = row.columns().iter().map(|c| c.type_info().oid().map(|o| o.0).unwrap_or(25)).collect();
                    types = match &sess.pool {
                        Pool::Pg(p) if !missing(&sess.pg_types, &oids).is_empty() => match take(p).await {
                            Ok(mut c) => {
                                let t = pg_types(sess, &mut c, oids.clone()).await.unwrap_or_default();
                                release(p, c);
                                t
                            }
                            Err(_) => HashMap::new(),
                        },
                        _ => known_types(sess, &oids),
                    };
                    columns = row.columns().iter().zip(&oids).map(|(c, &oid)| ResultColumn { name: c.name().to_string(), ty: pg_type_name(oid, &types), category: pg_category(oid, &types), origin: None }).collect();
                }
                out.row(&columns, oids.iter().enumerate().map(|(i, oid)| {
                    let raw = row.try_get_raw(i)?;
                    Ok(if raw.is_null() { Cell::Null } else { pg_cell(<&str as Decode<Postgres>>::decode(raw).map_err(|e| DbError::new("db", e.to_string()))?, types.get(oid), &types) })
                }))?;
            }
        }
    }
    Ok(Exec { columns, rows: out.rows, count: out.count, chunks: 0, truncated, ms: t0.elapsed().as_millis() as u64, affected })
}

/// A ping answered later than this is "slow".
const PING_WAIT: Duration = Duration::from_secs(5);

/// What the health check found; a lost connection is not one of them, it rejects (kind "connection").
#[derive(Debug, Serialize)]
pub struct Health {
    /// "ok": the database answered. "slow": it answered late, or kept answering statements while the ping waited.
    /// "busy": every connection is running a statement, so nothing was asked (a statement whose connection drops says
    /// so itself). "unresponsive": for STALL, nothing the session asked was answered, though the server can be reached.
    pub state: &'static str,
    pub message: Option<String>,
}
impl Health {
    fn of(state: &'static str, message: Option<String>) -> Res<Health> {
        Ok(Health { state, message })
    }
}

/// Is the database there? Not a statement, so not logged, and it never takes a connection a statement is waiting for.
/// Rejects (kind "connection") only when the server is gone: refused or unroutable (`reachable`). A server that can be
/// reached proves nothing about the database: it is "unresponsive" when nothing was answered for STALL, "slow" when
/// the ping or a statement was answered late, "ok" otherwise.
pub async fn ping(sess: &Session) -> Res<Health> {
    let since = history::now_ms();
    let recent = since - sess.answered.load(std::sync::atomic::Ordering::Relaxed) < STALL.as_millis() as i64;
    let state = match &sess.pool {
        Pool::Pg(p) => ping_on(p, recent).await,
        Pool::My(p) => ping_on(p, recent).await,
    }?;
    // Unanswered, but the database answered a statement meanwhile: slow, not stopped.
    if state.state == "unresponsive" && sess.answered.load(std::sync::atomic::Ordering::Relaxed) >= since {
        return Health::of("slow", None);
    }
    Ok(state)
}

/// `recent`: the session's statements were answered within STALL. Then a pool whose connections are all taken (running a
/// statement, or on their way back from one) is left alone; otherwise one is opened for the ping, as a statement would.
async fn ping_on<DB: sqlx::Database>(p: &sqlx::Pool<DB>, recent: bool) -> Res<Health>
where
    <DB::Connection as Connection>::Options: Endpoint,
{
    let mut tried = 0;
    loop {
        // A statement waiting for a connection gets it first: the health check takes none it could have.
        if wanted(p) {
            return Health::of("busy", None);
        }
        let mut conn = match p.try_acquire() {
            Some(c) => c,
            None if p.size() >= p.options().get_max_connections() || (recent && p.size() > 0) => return Health::of("busy", None),
            // None idle: one is had as a statement would have it (`take`).
            None => match take(p).await {
                Ok(c) => c,
                Err(e) => {
                    return match e.kind {
                        "connection" => Err(e),
                        "busy" => Health::of("busy", None),
                        // No connection in time though the server can be reached: unanswered, unless statements were
                        // answered meanwhile (`ping` checks).
                        _ => Health::of("unresponsive", Some(e.message)),
                    };
                }
            },
        };
        let t0 = Instant::now();
        let why = match tokio::time::timeout(STALL, Connection::ping(&mut *conn)).await {
            Ok(Ok(())) => {
                let slow = t0.elapsed() > PING_WAIT;
                release(p, conn);
                return Health::of(if slow { "slow" } else { "ok" }, None);
            }
            Ok(Err(e)) => e,
            Err(_) => {
                drop(conn.detach());
                reachable(p).await?;
                return Health::of("unresponsive", Some(format!("No answer from the database for {} seconds.", STALL.as_secs())));
            }
        };
        // Failed mid-ping: not known to be clean. A server that is gone is said at once; a connection the server closed
        // while it sat idle (a restart, an idle limit) says nothing about the server: the next one is tried, as
        // first_trip! does.
        drop(conn.detach());
        reachable(p).await?;
        if stale(&why) && tried < MAX_POOL {
            tried += 1;
            continue;
        }
        return Health::of("unresponsive", Some(DbError::from(why).message));
    }
}

/// Session state a read can leave on its connection that its ROLLBACK does not undo, even through a function or view
/// the statement never names (verified on the server, not read from the statement): a session-level advisory lock, or a
/// statement prepared by SQL (a PL/pgSQL `EXECUTE 'PREPARE …'`). Settings, temporary tables and LISTEN roll back.
/// A row means the connection must not be reused.
pub(crate) const PG_LEFTOVER: &str = "SELECT 1 WHERE EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()) OR EXISTS (SELECT 1 FROM pg_prepared_statements WHERE from_sql)";

/// MySQL session settings that change what later statements on a connection read or do, as one fingerprint. ROLLBACK
/// leaves them as a read set them, which a stored function the read calls (or a view calls) can do. Every one exists
/// in MySQL 5.7+ and MariaDB 10.x: an unknown name would fail every read.
const MY_STATE_COMMON: &str = "@@session.sql_mode, @@session.time_zone, @@session.character_set_client, @@session.character_set_connection, @@session.character_set_results, @@session.collation_connection, @@session.autocommit, @@session.sql_select_limit, @@session.div_precision_increment, @@session.group_concat_max_len, @@session.lc_time_names, @@session.foreign_key_checks, @@session.unique_checks, @@session.sql_safe_updates, @@session.max_join_size, @@session.sql_big_selects, @@session.default_week_format, @@session.optimizer_switch, @@session.sql_auto_is_null, @@session.auto_increment_increment, @@session.auto_increment_offset, @@session.explicit_defaults_for_timestamp, @@session.lock_wait_timeout, @@session.innodb_lock_wait_timeout";

/// MariaDB's version as (major, minor); None for MySQL.
fn mariadb(sess: &Session) -> Option<(u32, u32)> {
    let v = sess.server_version.strip_prefix("MariaDB ")?;
    let mut n = v.split(|c: char| !c.is_ascii_digit()).filter_map(|p| p.parse::<u32>().ok());
    Some((n.next().unwrap_or(0), n.next().unwrap_or(0)))
}

/// MY_STATE_COMMON plus the isolation level and statement time limit, whose names differ between servers.
pub(crate) fn my_state(sess: &Session) -> String {
    let mysql8 = sess.server_version.strip_prefix("MySQL ").and_then(|v| v.split('.').next()?.parse::<u32>().ok()).is_some_and(|m| m >= 8);
    let extra = match mariadb(sess) {
        Some(_) => "@@session.tx_isolation, @@session.max_statement_time",
        None if mysql8 => "@@session.transaction_isolation, @@session.max_execution_time",
        None => "@@session.tx_isolation, @@session.max_execution_time",
    };
    format!("md5(concat_ws('|', {MY_STATE_COMMON}, {extra}))")
}

/// The MySQL counterpart of PG_LEFTOVER, for a connection whose my_state read `state` before the run: releases any
/// user-level lock the session holds (GET_LOCK, called directly or by a stored function) and returns a row when it
/// held one or a setting changed. MariaDB before 10.5 has no RELEASE_ALL_LOCKS; there only settings are compared.
pub(crate) fn my_leftover(sess: &Session, state: &str) -> String {
    let locks = if mariadb(sess).is_none_or(|v| v >= (10, 5)) { "RELEASE_ALL_LOCKS() > 0 OR " } else { "" };
    // A plain literal takes the connection's collation, as md5's result does (an introducer could clash with it).
    let state = if state.bytes().all(|b| b.is_ascii_hexdigit()) { state } else { "" };
    format!("SELECT 1 FROM DUAL WHERE {locks}NOT ({} <=> '{state}')", my_state(sess))
}

/// A statement's connection given back after a failure: rolled back, or closed when the rollback fails or is not
/// answered within STALL (a link that went silent would otherwise hold the request, and the connection, forever).
/// `probe` (PG_LEFTOVER, my_leftover) runs after the ROLLBACK; a row from it closes the connection too.
async fn settle<DB: sqlx::Database>(mut conn: sqlx::pool::PoolConnection<DB>, reset: Option<&str>, probe: Option<&str>)
where
    for<'c> &'c mut DB::Connection: Executor<'c, Database = DB>,
{
    let mut sql = match reset {
        Some(r) => format!("{r}; ROLLBACK"),
        None => "ROLLBACK".into(),
    };
    if let Some(p) = probe {
        sql = format!("{sql}; {p}");
    }
    match tokio::time::timeout(STALL, (&mut *conn).fetch_all(sql.as_str())).await {
        Ok(Ok(rows)) if rows.is_empty() => back(conn),
        _ => drop(conn.detach()),
    }
}

pub(crate) async fn finish_pg(conn: sqlx::pool::PoolConnection<Postgres>) {
    settle(conn, None, None).await;
}

pub(crate) async fn finish_my(conn: sqlx::pool::PoolConnection<MySql>) {
    settle(conn, None, None).await;
}

/// End of a read of a user's statement outside `run` (an export): rolled back, and closed if it left session state.
pub(crate) async fn end_read_pg(conn: sqlx::pool::PoolConnection<Postgres>) {
    settle(conn, None, Some(PG_LEFTOVER)).await;
}

pub(crate) async fn end_read_my(conn: sqlx::pool::PoolConnection<MySql>, leftover: &str) {
    settle(conn, None, Some(leftover)).await;
}

/// End of a MySQL run that did not read to its end. One that set a row cap puts sql_select_limit back first: the
/// connection returns to the pool, and introspection or any other statement on it must never inherit that cap. One
/// that bound values (`bound` of them) clears their variables, which the run clears itself only when it completes: a
/// value must never stay behind on a shared connection, where the next query could read it. Then `leftover` probes.
async fn settle_my(conn: sqlx::pool::PoolConnection<MySql>, capped: bool, bound: usize, leftover: &str) {
    let mut reset: Vec<String> = (1..=bound).map(|k| format!("{} = NULL", my_var(k))).collect();
    if bound > 0 {
        reset.push("@loupe_sql = NULL".into());
    }
    if capped {
        reset.push("SESSION sql_select_limit = DEFAULT".into());
    }
    settle(conn, (!reset.is_empty()).then(|| format!("SET {}", reset.join(", "))).as_deref(), Some(leftover)).await;
}

/* PostgreSQL types ------------------------------------------------------------ */

/// Types by oid (`$1`), with their element types (one level: an array's element is never an array), domains as their base.
const PG_TYPES: &str = "select t.oid::int8, t.typname::text, t.typcategory::text, t.typtype::text, t.typelem::int8, coalesce(b.typname, t.typname)::text, coalesce(b.typcategory, t.typcategory)::text, coalesce(b.typtype, t.typtype)::text from pg_type t left join pg_type b on t.typtype = 'd' and b.oid = t.typbasetype where t.oid::int8 = any($1) or t.oid = any(select e.typelem from pg_type e where e.oid::int8 = any($1) and e.typelem <> 0)";
const PG_RELS: &str = "select c.oid::int8, n.nspname::text, c.relname::text, a.attnum::int2, a.attname::text from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 where c.oid::int8 = any($1)";

/// What the session has not cached yet of `want`, sorted and without repeats.
fn missing<V>(cache: &Mutex<HashMap<u32, V>>, want: &[u32]) -> Vec<i64> {
    let cache = cache.lock().unwrap();
    let mut m: Vec<i64> = want.iter().filter(|o| !cache.contains_key(o)).map(|&o| o as i64).collect();
    m.sort();
    m.dedup();
    m
}

/// The types (`oids`) and origin tables (`rels`) of a result's columns, from the session's caches, the ones not seen yet
/// read in one round trip: both lookups go in one message over the simple protocol, their oids written as integer
/// literals (numbers only, so nothing can be injected). A domain over an array may need its element in another.
async fn pg_lookup(sess: &Session, conn: &mut sqlx::PgConnection, oids: Vec<u32>, rels: Vec<u32>) -> Res<(HashMap<u32, PgType>, HashMap<u32, Rel>)> {
    let mut want = oids.clone();
    let asked = rels;
    let mut rels = missing(&sess.pg_rels, &asked);
    for _ in 0..3 {
        let types = missing(&sess.pg_types, &want);
        if types.is_empty() && rels.is_empty() {
            break;
        }
        let lit = |v: &[i64]| format!("'{{{}}}'::int8[]", v.iter().map(i64::to_string).collect::<Vec<_>>().join(","));
        let parts: Vec<String> = [(PG_TYPES, &types), (PG_RELS, &rels)].iter().filter(|(_, v)| !v.is_empty()).map(|(q, v)| q.replace("$1", &lit(v))).collect();
        let text = parts.join(";");
        let items = history::logged(sess, "introspection", &text, None, |i: &Vec<Either<sqlx::postgres::PgQueryResult, PgRow>>| i.iter().filter(|x| x.is_right()).count() as u64, (&mut *conn).fetch_many(text.as_str()).try_collect()).await?;
        // Each statement's rows come before its completion; the lookups ran in the order of `parts`.
        let mut sets: Vec<Vec<PgRow>> = vec![vec![]];
        for item in items {
            match item {
                Either::Left(_) => sets.push(vec![]),
                Either::Right(r) => sets.last_mut().expect("never empty").push(r),
            }
        }
        let mut sets = sets.into_iter();
        let mut next = vec![];
        if !types.is_empty() {
            let mut cache = sess.pg_types.lock().unwrap();
            for r in sets.next().unwrap_or_default() {
                let elem = r.try_get::<i64, _>(4)? as u32;
                // Domains are rendered and decoded as their base type.
                let (name, category, typtype) = (r.try_get::<String, _>(5)?, r.try_get::<String, _>(6)?, r.try_get::<String, _>(7)?);
                cache.insert(r.try_get::<i64, _>(0)? as u32, PgType { name, category, typtype, elem });
                if elem != 0 {
                    next.push(elem);
                }
            }
        }
        if !rels.is_empty() {
            let mut cache = sess.pg_rels.lock().unwrap();
            for r in sets.next().unwrap_or_default() {
                let e = cache.entry(r.try_get::<i64, _>(0)? as u32).or_insert_with(|| (r.get(1), r.get(2), HashMap::new()));
                e.2.insert(r.try_get(3)?, r.try_get(4)?);
            }
        }
        (want, rels) = (next, vec![]);
    }
    let cache = sess.pg_rels.lock().unwrap();
    Ok((known_types(sess, &oids), asked.iter().filter_map(|r| Some((*r, cache.get(r)?.clone()))).collect()))
}

/// What the session's cache has of these types and their element types: only those, not the whole cache, which grows
/// with every relation and type the session has seen.
fn known_types(sess: &Session, oids: &[u32]) -> HashMap<u32, PgType> {
    let cache = sess.pg_types.lock().unwrap();
    let mut out = HashMap::new();
    let mut todo = oids.to_vec();
    while let Some(o) = todo.pop() {
        if let Some(t) = cache.get(&o).filter(|_| !out.contains_key(&o)) {
            if t.elem != 0 {
                todo.push(t.elem);
            }
            out.insert(o, t.clone());
        }
    }
    out
}

pub(crate) async fn pg_types(sess: &Session, conn: &mut sqlx::PgConnection, oids: Vec<u32>) -> Res<HashMap<u32, PgType>> {
    Ok(pg_lookup(sess, conn, oids, vec![]).await?.0)
}

/// Column category from PostgreSQL's own classification (shared with introspection).
pub fn category_pg(name: &str, category: &str, typtype: &str) -> &'static str {
    match (name, category, typtype) {
        ("uuid", _, _) => "uuid",
        ("int2" | "int4" | "int8" | "oid", _, _) => "int",
        ("money", _, _) => "money",
        (_, "N", _) => "num",
        ("bool", _, _) => "bool",
        ("timestamp" | "timestamptz", _, _) => "time",
        ("date", _, _) => "date",
        ("json" | "jsonb", _, _) => "json",
        (_, _, "e") => "enum",
        (_, "A", _) => "array",
        ("inet" | "cidr" | "macaddr" | "macaddr8", _, _) => "inet",
        ("bytea", _, _) => "binary",
        (_, "S", _) => "text",
        _ => "other",
    }
}

pub(crate) fn pg_category(oid: u32, types: &HashMap<u32, PgType>) -> &'static str {
    types.get(&oid).map(|t| category_pg(&t.name, &t.category, &t.typtype)).unwrap_or("other")
}

pub(crate) fn pg_type_name(oid: u32, types: &HashMap<u32, PgType>) -> String {
    match types.get(&oid) {
        Some(t) if t.category == "A" && t.elem != 0 => format!("{}[]", pg_type_name(t.elem, types)),
        Some(t) => t.name.clone(),
        None => format!("oid {oid}"),
    }
}

const MAX_SAFE: i128 = 9_007_199_254_740_992; // 2^53

/// One value as the converters below read it, borrowing the server's text: made into a JSON value (`value`) or
/// written straight into a streamed chunk (`write`), with the same result either way.
pub(crate) enum Cell<'a> {
    Null,
    Bool(bool),
    Int(i64),
    /// Always finite.
    Float(f64),
    Text(&'a str),
    Value(Value),
}

impl Cell<'_> {
    pub(crate) fn value(self) -> Value {
        match self {
            Cell::Null => Value::Null,
            Cell::Bool(b) => Value::Bool(b),
            Cell::Int(i) => Value::from(i),
            Cell::Float(f) => serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null),
            Cell::Text(s) => Value::String(s.to_string()),
            Cell::Value(v) => v,
        }
    }

    fn write(&self, out: &mut Vec<u8>) {
        let written = match self {
            Cell::Null => return out.extend_from_slice(b"null"),
            Cell::Bool(b) => return out.extend_from_slice(if *b { b"true" } else { b"false" }),
            // Most text needs no escaping (serde_json escapes control characters, `"` and `\`, nothing else), and is
            // copied in one piece. The fold has no early exit, so it compiles to a vector loop.
            Cell::Text(s) if !s.bytes().fold(false, |e, b| e | (b < 0x20) | (b == b'"') | (b == b'\\')) => {
                out.reserve(s.len() + 2);
                out.push(b'"');
                out.extend_from_slice(s.as_bytes());
                return out.push(b'"');
            }
            Cell::Int(i) => serde_json::to_writer(&mut *out, i),
            Cell::Float(f) => serde_json::to_writer(&mut *out, f),
            Cell::Text(s) => serde_json::to_writer(&mut *out, s),
            Cell::Value(v) => serde_json::to_writer(&mut *out, v),
        };
        written.expect("writing JSON to memory cannot fail");
    }
}

fn int_cell(s: &str) -> Cell<'_> {
    match s.parse::<i128>() {
        Ok(v) if v.abs() <= MAX_SAFE => Cell::Int(v as i64),
        _ => Cell::Text(s),
    }
}

fn float_cell(s: &str) -> Cell<'_> {
    match s.parse::<f64>() {
        Ok(f) if f.is_finite() => Cell::Float(f),
        _ => Cell::Text(s),
    }
}

/// A value of type `t` (looked up by the caller, once per column), from the server's text.
pub(crate) fn pg_value(s: &str, t: Option<&PgType>, types: &HashMap<u32, PgType>) -> Value {
    pg_cell(s, t, types).value()
}

fn pg_cell<'a>(s: &'a str, t: Option<&PgType>, types: &HashMap<u32, PgType>) -> Cell<'a> {
    let Some(t) = t else { return Cell::Text(s) };
    match (t.name.as_str(), t.category.as_str()) {
        ("bool", _) => Cell::Bool(s == "t"),
        ("int2" | "int4" | "int8" | "oid", _) => int_cell(s),
        ("float4" | "float8", _) => float_cell(s),
        // Kept as the server's text: parsing into doubles would round big integers and long decimals.
        ("json" | "jsonb", _) => Cell::Text(s),
        // An array with its own bounds ([0:1]={a,b}) stays the server's text: as a list it would lose where it starts.
        (_, "A") if t.elem != 0 && !s.starts_with('[') => match parse_pg_array(s) {
            Some(a) => Cell::Value(array_value(a, t.elem, types)),
            None => Cell::Text(s),
        },
        _ => Cell::Text(s),
    }
}

enum ArrayItem {
    Null,
    Text(String),
    Nested(Vec<ArrayItem>),
}

fn array_value(items: Vec<ArrayItem>, elem: u32, types: &HashMap<u32, PgType>) -> Value {
    Value::Array(
        items
            .into_iter()
            .map(|i| match i {
                ArrayItem::Null => Value::Null,
                ArrayItem::Text(s) => pg_value(&s, types.get(&elem), types),
                ArrayItem::Nested(v) => array_value(v, elem, types),
            })
            .collect(),
    )
}

/// PostgreSQL array literal: {a,"b c",NULL,"x\"y"}, nested {{1,2},{3,4}}. A bounds prefix ([1:2]=) is not parsed.
fn parse_pg_array(s: &str) -> Option<Vec<ArrayItem>> {
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    let out = parse_level(&chars, &mut i)?;
    (i == chars.len()).then_some(out)
}

fn parse_level(c: &[char], i: &mut usize) -> Option<Vec<ArrayItem>> {
    if c.get(*i) != Some(&'{') {
        return None;
    }
    *i += 1;
    let mut out = vec![];
    if c.get(*i) == Some(&'}') {
        *i += 1;
        return Some(out);
    }
    loop {
        match c.get(*i)? {
            '{' => out.push(ArrayItem::Nested(parse_level(c, i)?)),
            '"' => {
                *i += 1;
                let mut s = String::new();
                loop {
                    match c.get(*i)? {
                        '\\' => {
                            s.push(*c.get(*i + 1)?);
                            *i += 2;
                        }
                        '"' => {
                            *i += 1;
                            break;
                        }
                        ch => {
                            s.push(*ch);
                            *i += 1;
                        }
                    }
                }
                out.push(ArrayItem::Text(s));
            }
            _ => {
                let start = *i;
                while !matches!(c.get(*i)?, ',' | '}') {
                    *i += 1;
                }
                let s: String = c[start..*i].iter().collect::<String>().trim().to_string();
                out.push(if s.eq_ignore_ascii_case("NULL") { ArrayItem::Null } else { ArrayItem::Text(s) });
            }
        }
        match c.get(*i)? {
            ',' => *i += 1,
            '}' => {
                *i += 1;
                return Some(out);
            }
            _ => return None,
        }
    }
}

/* MySQL types ------------------------------------------------------------------ */

pub fn category_my(data_type: &str, column_type: &str) -> &'static str {
    match data_type {
        "tinyint" if column_type.starts_with("tinyint(1)") => "bool",
        "tinyint" | "smallint" | "mediumint" | "int" | "bigint" | "year" => "int",
        "decimal" | "float" | "double" => "num",
        "datetime" | "timestamp" => "time",
        "date" => "date",
        "json" => "json",
        "enum" => "enum",
        "binary" | "varbinary" | "tinyblob" | "blob" | "mediumblob" | "longblob" | "bit" | "geometry" | "point" | "linestring" | "polygon" => "binary",
        "char" | "varchar" | "tinytext" | "text" | "mediumtext" | "longtext" | "set" | "time" => "text",
        _ => "other",
    }
}

pub(crate) fn category_my_result(name: &str) -> &'static str {
    match name {
        "BOOLEAN" => "bool",
        n if n.contains("INT") || n == "YEAR" => "int",
        "DECIMAL" | "FLOAT" | "DOUBLE" => "num",
        "DATETIME" | "TIMESTAMP" => "time",
        "DATE" => "date",
        "JSON" => "json",
        "ENUM" => "enum",
        n if n.contains("BLOB") || n.contains("BINARY") || n == "BIT" || n == "GEOMETRY" => "binary",
        _ => "text",
    }
}

pub(crate) fn hex(b: &[u8]) -> String {
    let mut s = String::with_capacity(2 + b.len() * 2);
    s.push_str("\\x");
    for x in b {
        s.push_str(&format!("{x:02x}"));
    }
    s
}

pub(crate) fn my_value(b: &[u8], ty: &str) -> Value {
    my_cell(b, my_kind(ty)).value()
}

/// How a MySQL result column's values read, from its type name: decided once per column, not for every value.
#[derive(Clone, Copy)]
pub(crate) enum MyKind {
    Binary,
    Bool,
    Int,
    Year,
    Float,
    Text,
}

pub(crate) fn my_kind(ty: &str) -> MyKind {
    match ty {
        _ if category_my_result(ty) == "binary" => MyKind::Binary,
        "BOOLEAN" => MyKind::Bool,
        "FLOAT" | "DOUBLE" => MyKind::Float,
        "YEAR" => MyKind::Year,
        n if n.contains("INT") => MyKind::Int,
        _ => MyKind::Text,
    }
}

fn my_cell(b: &[u8], kind: MyKind) -> Cell<'_> {
    if let MyKind::Binary = kind {
        return Cell::Value(Value::String(hex(b)));
    }
    let Ok(s) = std::str::from_utf8(b) else { return Cell::Value(Value::String(hex(b))) };
    match kind {
        // TINYINT(1) reads as a boolean, but it holds -128..127: only 0 and 1 are a boolean's values. Any other
        // number stays that number, so a 2 is never shown, copied or written back as true (that is 1).
        MyKind::Bool if s == "0" || s == "1" => Cell::Bool(s == "1"),
        MyKind::Bool | MyKind::Int => int_cell(s),
        // YEAR 0000 is a year of its own. Read as the number 0 and written back as the text '0', MySQL stores 2000.
        MyKind::Year if s == "0000" => Cell::Text(s),
        MyKind::Year => int_cell(s),
        MyKind::Float => float_cell(s),
        // JSON included: kept as the server's text.
        _ => Cell::Text(s),
    }
}

/* Paging and counting ------------------------------------------------------------ */

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Filter {
    pub column: String,
    pub path: Option<Vec<Value>>,
    pub op: String,
    pub value: Option<String>,
    pub values: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Order {
    pub column: String,
    pub desc: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageRequest {
    pub schema: String,
    pub table: String,
    pub columns: Option<Vec<String>>,
    pub order_by: Vec<Order>,
    pub filters: Vec<Filter>,
    /// The filter bar's condition, ANDed with `filters`: one SQL expression, checked before it is used.
    #[serde(rename = "where", default)]
    pub cond: Option<String>,
    pub offset: u64,
    pub limit: u64,
}

pub(crate) fn ident(engine: &str, s: &str) -> String {
    if engine == "mysql" {
        format!("`{}`", s.replace('`', "``"))
    } else {
        format!("\"{}\"", s.replace('"', "\"\""))
    }
}

/// String literal that cannot be broken out of: PG relies on standard_conforming_strings (set at connect),
/// MySQL uses a hex literal so neither backslashes nor sql_mode matter.
pub(crate) fn lit(engine: &str, s: &str) -> String {
    if engine == "mysql" {
        if s.is_empty() {
            return "''".into();
        }
        let h: String = s.bytes().map(|b| format!("{b:02X}")).collect();
        format!("_utf8mb4 X'{h}'")
    } else {
        format!("'{}'", s.replace('\'', "''").replace('\0', ""))
    }
}

fn like_escape(s: &str) -> String {
    s.replace('!', "!!").replace('%', "!%").replace('_', "!_")
}

/// One filter as SQL over a validated column; values only ever appear as escaped literals.
fn filter_sql(engine: &str, col: &crate::introspect::ColumnMeta, f: &Filter) -> Res<String> {
    let c = ident(engine, &col.name);
    let path = f.path.as_ref().filter(|p| !p.is_empty());
    // A JSON path reads the text at that path; everything else compares typed where that is meaningful.
    let (target, typed) = match path {
        Some(p) => {
            if engine == "mysql" {
                let mut jp = String::from("$");
                for seg in p {
                    match seg {
                        Value::Number(n) => jp.push_str(&format!("[{n}]")),
                        Value::String(k) => jp.push_str(&format!(".\"{}\"", k.replace('\\', "\\\\").replace('"', "\\\""))),
                        _ => return Err(DbError::input("Invalid JSON path")),
                    }
                }
                (format!("JSON_UNQUOTE(JSON_EXTRACT({c}, {}))", lit(engine, &jp)), false)
            } else {
                let parts: Vec<String> = p
                    .iter()
                    .map(|seg| match seg {
                        Value::Number(n) => Ok(n.to_string()),
                        Value::String(k) => Ok(format!("\"{}\"", k.replace('\\', "\\\\").replace('"', "\\\""))),
                        _ => Err(DbError::input("Invalid JSON path")),
                    })
                    .collect::<Res<_>>()?;
                (format!("({c} #>> {})", lit(engine, &format!("{{{}}}", parts.join(",")))), false)
            }
        }
        None => (c.clone(), !matches!(col.category, "json" | "array" | "binary" | "other")),
    };
    let as_text = if engine == "mysql" { format!("CAST({target} AS CHAR)") } else { format!("{target}::text") };
    let value = |v: &str| -> String {
        if engine == "postgres" && typed {
            format!("{}::{}", lit(engine, v), col.ty)
        } else {
            lit(engine, v)
        }
    };
    let lhs = if typed { target.clone() } else { as_text.clone() };
    let need = || f.value.as_deref().ok_or_else(|| DbError::input(format!("The {} filter needs a value", f.op)));
    Ok(match f.op.as_str() {
        "is null" => format!("{target} IS NULL"),
        "is not null" => format!("{target} IS NOT NULL"),
        "=" => format!("{lhs} = {}", value(need()?)),
        "≠" if engine == "mysql" => format!("NOT ({lhs} <=> {})", value(need()?)),
        "≠" => format!("{lhs} IS DISTINCT FROM {}", value(need()?)),
        ">" => format!("{lhs} > {}", value(need()?)),
        "<" => format!("{lhs} < {}", value(need()?)),
        "contains" if engine == "mysql" => format!("LOWER({as_text}) LIKE LOWER({}) ESCAPE '!'", lit(engine, &format!("%{}%", like_escape(need()?)))),
        "contains" => format!("{as_text} ILIKE {} ESCAPE '!'", lit(engine, &format!("%{}%", like_escape(need()?)))),
        "in" => {
            let vs = f.values.as_deref().unwrap_or_default();
            if vs.is_empty() {
                "FALSE".into()
            } else if vs.len() > 500 {
                return Err(DbError::input("At most 500 values per IN filter"));
            } else {
                format!("{lhs} IN ({})", vs.iter().map(|v| value(v)).collect::<Vec<_>>().join(", "))
            }
        }
        other => return Err(DbError::input(format!("Unknown filter operator {other}"))),
    })
}

/// A filter-bar condition is spliced into the statement, so it is checked first (see lex::check_fragment).
pub(crate) fn check_cond(engine: &str, cond: &str) -> Res<()> {
    lex::check_fragment(engine, cond).map_err(|(position, message)| DbError { position: Some(position), ..DbError::input(message) })
}

pub(crate) fn where_sql(engine: &str, t: &crate::introspect::TableMeta, filters: &[Filter], cond: Option<&str>) -> Res<String> {
    let mut parts = vec![];
    for f in filters {
        let col = t.columns.iter().find(|c| c.name == f.column).ok_or_else(|| DbError::input(format!("{}.{} has no column {}", t.schema, t.name, f.column)))?;
        parts.push(filter_sql(engine, col, f)?);
    }
    if let Some(c) = cond {
        check_cond(engine, c)?;
        parts.push(format!("(\n{c}\n)"));
    }
    Ok(if parts.is_empty() { String::new() } else { format!(" WHERE {}", parts.join(" AND ")) })
}

pub(crate) fn from_sql(engine: &str, t: &crate::introspect::TableMeta) -> String {
    format!("{}.{}", ident(engine, &t.schema), ident(engine, &t.name))
}

/// The page's SELECT without LIMIT and OFFSET: columns, filters and condition, ordered with the primary key as tiebreaker.
pub async fn page_sql_unbounded(sess: &Session, req: &PageRequest) -> Res<String> {
    let cat = sess.catalog().await?;
    let engine = sess.engine();
    let t = cat.table(&req.schema, &req.table).ok_or_else(|| DbError::input(format!("{}.{} is not in the catalog. Refresh the connection.", req.schema, req.table)))?;
    let cols: Vec<String> = match &req.columns {
        Some(cs) => {
            for c in cs {
                if !t.columns.iter().any(|x| &x.name == c) {
                    return Err(DbError::input(format!("{}.{} has no column {c}", t.schema, t.name)));
                }
            }
            cs.clone()
        }
        None => t.columns.iter().map(|c| c.name.clone()).collect(),
    };
    let mut order = vec![];
    for o in &req.order_by {
        if !t.columns.iter().any(|x| x.name == o.column) {
            return Err(DbError::input(format!("{}.{} has no column {}", t.schema, t.name, o.column)));
        }
        order.push(format!("{} {}", ident(engine, &o.column), if o.desc { "DESC" } else { "ASC" }));
    }
    for k in &t.primary_key {
        if !req.order_by.iter().any(|o| &o.column == k) {
            order.push(ident(engine, k));
        }
    }
    Ok(format!(
        "SELECT {} FROM {}{}{}",
        cols.iter().map(|c| ident(engine, c)).collect::<Vec<_>>().join(", "),
        from_sql(engine, t),
        where_sql(engine, t, &req.filters, req.cond.as_deref())?,
        if order.is_empty() { String::new() } else { format!(" ORDER BY {}", order.join(", ")) },
    ))
}

/// One page plus one row (to learn whether another page exists).
pub async fn page_sql(sess: &Session, req: &PageRequest) -> Res<String> {
    let limit = req.limit.clamp(1, 1000);
    Ok(format!("{} LIMIT {} OFFSET {}", page_sql_unbounded(sess, req).await?, limit + 1, req.offset))
}

pub async fn count_sql(sess: &Session, schema: &str, table: &str, filters: &[Filter], cond: Option<&str>, cap: Option<u64>) -> Res<String> {
    let cat = sess.catalog().await?;
    let engine = sess.engine();
    let t = cat.table(schema, table).ok_or_else(|| DbError::input(format!("{schema}.{table} is not in the catalog. Refresh the connection.")))?;
    let w = where_sql(engine, t, filters, cond)?;
    Ok(match cap {
        Some(cap) => format!("SELECT count(*) FROM (SELECT 1 AS one FROM {}{w} LIMIT {}) capped", from_sql(engine, t), cap + 1),
        None => format!("SELECT count(*) FROM {}{w}", from_sql(engine, t)),
    })
}

/// A server error about `WHERE (\n<cond>\n)` as an error about the condition: PostgreSQL's position moves into it
/// (a position outside it is dropped, one after its end points at the end), and MySQL's "at line N" loses the
/// wrapper's first line.
fn in_condition(mut e: DbError, prefix: usize, cond: &str) -> DbError {
    let len = cond.chars().count();
    e.position = e.position.and_then(|p| p.checked_sub(prefix)).filter(|&p| p > 0).map(|p| p.min(len + 1));
    if let Some((head, n)) = e.message.rsplit_once(" at line ") {
        if let Ok(n) = n.trim().parse::<usize>() {
            if n > 1 {
                e.message = format!("{head} at line {}", n - 1);
            }
        }
    }
    e
}

/// Check a filter-bar condition without running it: the lexical rules, then the server's own PREPARE of
/// `SELECT 1 FROM table WHERE (cond)`. Errors carry a position inside `cond`.
pub async fn validate_where(sess: &Session, schema: &str, table: &str, cond: &str) -> Res<()> {
    let engine = sess.engine();
    check_cond(engine, cond)?;
    let cat = sess.catalog().await?;
    let t = cat.table(schema, table).ok_or_else(|| DbError::input(format!("{schema}.{table} is not in the catalog. Refresh the connection.")))?;
    let prefix = format!("SELECT 1 FROM {} WHERE (\n", from_sql(engine, t));
    let sql = format!("{prefix}{cond}\n)");
    let (at, t0) = (history::now_ms(), Instant::now());
    let probe = async {
        match &sess.pool {
            Pool::Pg(p) => first_trip!(p, c => async { (&mut *c).prepare(sql.as_str()).await.map(|_| ()) }).map(|_| ()),
            Pool::My(p) => first_trip!(p, c => async { (&mut *c).prepare(sql.as_str()).await.map(|_| ()) }).map(|_| ()),
        }
    };
    let out = match tokio::time::timeout(Duration::from_secs(15), probe).await {
        Ok(r) => r.map_err(|e| in_condition(e, prefix.chars().count(), cond)),
        Err(_) => Err(DbError::new("timeout", "The server did not answer within 15 seconds.")),
    };
    history::log(sess, "validate", &sql, None, at, t0.elapsed().as_millis() as u64, out.as_ref().map(|_| (None, None)));
    out
}

/// The columns a statement would return, from the server's own PREPARE (parse and describe): nothing runs. Used to map
/// a dashboard widget an agent saves without having previewed it.
pub async fn describe(sess: &Session, sql: &str, timeout_ms: u64) -> Res<Vec<ResultColumn>> {
    let probe = async {
        match &sess.pool {
            Pool::Pg(p) => {
                let (mut c, oids) = first_trip!(p, c => async {
                    let stmt = (&mut *c).prepare(sql).await?;
                    Ok::<Vec<(String, u32)>, sqlx::Error>(stmt.columns().iter().map(|c| (c.name().to_string(), c.type_info().oid().map(|o| o.0).unwrap_or(25))).collect())
                })?;
                let types = pg_types(sess, &mut c, oids.iter().map(|c| c.1).collect()).await?;
                Ok(oids.iter().map(|(name, oid)| ResultColumn { name: name.clone(), ty: pg_type_name(*oid, &types), category: pg_category(*oid, &types), origin: None }).collect())
            }
            Pool::My(p) => {
                let (_c, cols) = first_trip!(p, c => async {
                    let stmt = (&mut *c).prepare(sql).await?;
                    Ok::<Vec<ResultColumn>, sqlx::Error>(stmt.columns().iter().map(|c| { let ty = c.type_info().name().to_string(); ResultColumn { name: c.name().to_string(), ty: ty.to_lowercase(), category: category_my_result(&ty), origin: None } }).collect())
                })?;
                Ok(cols)
            }
        }
    };
    match tokio::time::timeout(Duration::from_millis(timeout_ms.clamp(1000, 15_000)), probe).await {
        Ok(r) => r,
        Err(_) => Err(DbError::new("timeout", "The server did not answer in time.")),
    }
}

pub fn command_of(sql: &str) -> String {
    first_word(sql)
}

#[cfg(test)]
mod tests {
    use super::{commit, Committed};
    use std::future::ready;

    /// Only the server's own error says a COMMIT rolled back; a broken connection or a garbled answer says nothing.
    #[tokio::test]
    async fn commit_outcomes() {
        assert!(matches!(commit(ready(Ok::<_, sqlx::Error>(()))).await, Committed::Yes));
        let io = sqlx::Error::Io(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "eof"));
        assert!(matches!(commit(ready(Err::<(), _>(io))).await, Committed::Unknown(_)));
        assert!(matches!(commit(ready(Err::<(), _>(sqlx::Error::Protocol("unexpected packet".into())))).await, Committed::Unknown(_)));
        assert!(matches!(commit(ready(Err::<(), _>(sqlx::Error::PoolClosed))).await, Committed::Unknown(_)));
        let e = Committed::Unknown(crate::error::DbError::new("connection", "eof")).into_res().unwrap_err();
        assert!(e.message.contains("may or may not have been committed"), "{}", e.message);
    }

    /// A Production export runs only where the server applies tcp_user_timeout and sees Loupe's own socket as its client;
    /// a client address of a pooler, tunnel or proxy refuses it.
    #[test]
    fn production_exports_need_the_server_to_see_loupe_itself() {
        let ours = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let conn = std::net::TcpStream::connect(ours.local_addr().unwrap()).unwrap();
        let me = conn.local_addr().unwrap();
        let seen = |ack: Option<&str>, addr: &str, port: u16| super::production_export_refusal("PostgreSQL 16.4", (ack.map(Into::into), Some(addr.into()), Some(port as i32)));
        assert_eq!(seen(Some("30s"), &me.ip().to_string(), me.port()), None);
        // The same address, mapped into IPv6 as some servers report it.
        assert_eq!(seen(Some("30s"), &format!("::ffff:{}", me.ip()), me.port()), None);
        assert!(seen(Some("30s"), "192.0.2.10", 51234).unwrap().contains("PgBouncer"));
        assert!(seen(Some("30s"), &me.ip().to_string(), 1).is_some(), "another port is not this socket");
        assert!(seen(None, &me.ip().to_string(), me.port()).unwrap().contains("PostgreSQL 12"));
        assert!(seen(Some("0"), &me.ip().to_string(), me.port()).unwrap().contains("Linux"));
        assert!(super::production_export_refusal("PostgreSQL 16.4", (Some("30s".into()), None, None)).is_some(), "a Unix socket shows no client");
    }

    /// Agents' MySQL sessions read quotes the way guard::classify does, whatever the server's sql_mode says; the modes
    /// that change nothing about quotes stay as they were.
    #[test]
    fn agent_sessions_drop_only_the_quoting_modes() {
        let p = |m: &str| super::plain_quotes(m);
        assert_eq!(p("ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION"), None);
        assert_eq!(p(""), None);
        assert_eq!(p("STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES").as_deref(), Some("STRICT_TRANS_TABLES"));
        assert_eq!(p("REAL_AS_FLOAT,PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,ONLY_FULL_GROUP_BY,ANSI").as_deref(), Some("REAL_AS_FLOAT,PIPES_AS_CONCAT,IGNORE_SPACE,ONLY_FULL_GROUP_BY"));
        assert_eq!(p("PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,ORACLE,NO_KEY_OPTIONS,SIMULTANEOUS_ASSIGNMENT").as_deref(), Some("PIPES_AS_CONCAT,IGNORE_SPACE,NO_KEY_OPTIONS,SIMULTANEOUS_ASSIGNMENT"));
        assert_eq!(p("no_backslash_escapes").as_deref(), Some(""));
        // Only mode names reach the SET that follows.
        assert_eq!(p("STRICT_TRANS_TABLES,ANSI_QUOTES,X'; DROP").as_deref(), Some("STRICT_TRANS_TABLES"));
    }
}
