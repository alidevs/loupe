// DbError travels to the UI as-is; it is large by design and only built on failure.
#![allow(clippy::result_large_err)]
mod activity;
mod db;
mod edit;
mod dash;
mod drift;
mod explore;
mod devguard;
mod error;
mod discover;
mod glass;
mod export;
mod grants;
mod history;
mod identity;
mod introspect;
mod jsontext;
mod lex;
mod mcp;
mod script;
mod menu;
mod plan;
mod queries;
mod relations;
mod settings;
mod tx;
mod timeline;
mod tabularis;

use db::{Exec, Filter, PageRequest, Registry, ResultColumn, Session};
use error::{DbError, Res};
use introspect::Catalog;
use serde::Serialize;
use serde_json::Value;
use settings::ConnConfig;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{Emitter, Manager, State};
use tokio::sync::RwLock;

/// A session opened once for one (connection, database), shared by the pages that ask for it while it opens.
type Other = Arc<tokio::sync::OnceCell<Arc<Session>>>;

#[derive(Default)]
struct App {
    dir: Mutex<PathBuf>,
    sessions: RwLock<HashMap<String, Arc<Session>>>,
    passwords: Mutex<HashMap<String, String>>, // read from the Keychain once per launch
    /// Sessions for databases other than a connection's own: a query page may target one. Opened on first use with the connection's saved settings and password; closed whenever the connection reconnects, disconnects or is deleted.
    others: Mutex<HashMap<(String, String), Other>>,
    running: Registry,
    /// Schema comparisons in flight: set to stop them between statements.
    drift: Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
    /// Database lookups from the connection form in flight: notified to abandon them.
    discovering: Mutex<HashMap<String, Arc<tokio::sync::Notify>>>,
    /// Write Mode transactions, each on a connection of its own.
    txs: tx::Txs,
    /// Run Script: scripts in flight.
    scripts: script::Scripts,
    /// Which files the window may read, write or show in Finder: only what the user chose in macOS itself (grants.rs).
    grants: grants::Grants,
    /// Loupe MCP: agents' access, sessions and activity.
    mcp: mcp::Mcp,
    /// Set once the user chose to quit with transactions open (quit_app): the quit is no longer held.
    quitting: std::sync::atomic::AtomicBool,
}

/// Quitting or closing the window is held and the window asked ("quit-requested"): it saves the query text typed in the
/// last moment, and with Write Mode transactions open names them and rolls them back first, or keeps working; then it
/// quits (quit_app). Returns whether the quit was held.
fn hold_quit(h: &tauri::AppHandle) -> bool {
    use std::sync::atomic::Ordering::SeqCst;
    let app = h.state::<App>();
    if app.quitting.load(SeqCst) {
        return false;
    }
    let _ = h.emit("quit-requested", ());
    if !app.txs.any() && !app.scripts.any_running() {
        // Nothing to ask: a window that does not answer (hung, or still loading) never keeps Loupe from quitting.
        let h = h.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let app = h.state::<App>();
            if !app.quitting.load(SeqCst) && !app.txs.any() && !app.scripts.any_running() {
                app.quitting.store(true, SeqCst);
                h.exit(0);
            }
        });
    }
    true
}

/// Frees the window-sized snapshots finished View Transitions still hold (src/lib/fade.ts): the WebKit of macOS 26
/// keeps them until the page's JavaScript is garbage-collected, so the page asks for a collection once a cross-fade
/// ends. The only way to ask is WebKit's own private call for it; without it (another WebKit) nothing happens and
/// fade.ts still caps how many snapshots can be alive. On the main thread, where WebKit is called.
#[tauri::command]
fn release_snapshots(webview: tauri::Webview) {
    #[cfg(target_os = "macos")]
    let _ = webview.with_webview(|wv| {
        use objc2::{msg_send, runtime::AnyObject, sel};
        unsafe {
            let view = wv.inner() as *mut AnyObject;
            let config: *mut AnyObject = msg_send![view, configuration];
            let pool: *mut AnyObject = msg_send![config, processPool];
            let collect = sel!(_garbageCollectJavaScriptObjectsForTesting);
            let can: bool = msg_send![pool, respondsToSelector: collect];
            if can {
                let _: () = msg_send![pool, _garbageCollectJavaScriptObjectsForTesting];
            }
        }
    });
    #[cfg(not(target_os = "macos"))]
    let _ = webview;
}

/// The window answered "Roll Back and Quit" to quitting: quit, without asking again.
#[tauri::command]
fn quit_app(app: State<'_, App>, h: tauri::AppHandle) {
    app.quitting.store(true, std::sync::atomic::Ordering::SeqCst);
    h.exit(0);
}

impl App {
    fn dir(&self) -> PathBuf {
        self.dir.lock().unwrap().clone()
    }
    /// A CA certificate path from the window is read only when the user chose that file, and only as a PEM
    /// certificate; the bytes read are what the driver uses (grants.rs).
    fn check_ca(&self, config: &mut ConnConfig) -> Res<()> {
        config.ssl_root_cert_pem = match config.ssl_root_cert.as_deref().filter(|s| !s.is_empty()) {
            Some(ca) => Some(self.grants.ca_pem(ca, &settings::load(&self.dir())?)?),
            None => None,
        };
        Ok(())
    }
    fn config(&self, id: &str) -> Res<ConnConfig> {
        settings::load(&self.dir())?.into_iter().find(|c| c.id == id).ok_or_else(|| DbError::input("This connection no longer exists."))
    }
    fn password(&self, id: &str, given: Option<String>) -> Res<String> {
        if let Some(p) = given {
            return Ok(p);
        }
        if let Some(p) = self.passwords.lock().unwrap().get(id) {
            return Ok(p.clone());
        }
        let p = settings::read_password(id)?.unwrap_or_default();
        self.passwords.lock().unwrap().insert(id.to_string(), p.clone());
        Ok(p)
    }
    async fn session(&self, id: &str) -> Res<Arc<Session>> {
        self.sessions.read().await.get(id).cloned().ok_or_else(|| DbError::new("connection", "Not connected. Reconnect, then try again."))
    }

    /// The session a statement runs on, and whether it is another database's rather than the connection's own. A
    /// database that is not the connection's own gets a session opened for it on first use, with the saved settings and
    /// password. What the server answers (does not exist, permission denied) is the error, and it never marks the
    /// connection lost: one page's database failing leaves the others alone.
    async fn session_in(&self, id: &str, database: Option<&str>) -> Res<(Arc<Session>, bool)> {
        let main = self.session(id).await?;
        let Some(d) = database.filter(|d| !d.is_empty() && *d != main.database) else { return Ok((main, false)) };
        let cell = self.others.lock().unwrap().entry((id.to_string(), d.to_string())).or_default().clone();
        let opened = cell
            .get_or_try_init(|| async {
                let (cfg, pw) = (self.config(id)?, self.password(id, None)?);
                let s = db::open(&cfg, d, &pw, db::MAX_POOL).await.map_err(|e| DbError { message: format!("Could not open database {d}: {}", e.message), ..e })?;
                Ok::<_, DbError>(Arc::new(s))
            })
            .await?;
        Ok((opened.clone(), true))
    }

    /// Closes a connection's other-database sessions. Its transactions are rolled back first: stopping a statement goes through its session's pool.
    async fn close_others(&self, id: &str) {
        let gone: Vec<_> = {
            let mut m = self.others.lock().unwrap();
            let keys: Vec<_> = m.keys().filter(|(c, _)| c == id).cloned().collect();
            keys.into_iter().filter_map(|k| m.remove(&k)).collect()
        };
        for cell in gone {
            if let Some(s) = cell.get() {
                s.close().await;
            }
        }
    }

    /// Puts `new` in place of a connection's session (None removes it) and closes the one it replaces. The old session
    /// is closed after the lock is released: closing waits up to a few seconds for a silent server, and every other
    /// connection's statements must not wait with it.
    async fn swap_session(&self, id: &str, new: Option<Arc<Session>>) {
        let old = {
            let mut all = self.sessions.write().await;
            match new {
                Some(s) => all.insert(id.to_string(), s),
                None => all.remove(id),
            }
        };
        if let Some(old) = old {
            old.close().await;
        }
    }
}

/// A command's result. When the server went away the UI hears about it too (event "session-lost").
fn lost<T>(h: &tauri::AppHandle, id: &str, r: Res<T>) -> Res<T> {
    if let Err(e) = &r {
        if e.kind == "connection" {
            let _ = h.emit("session-lost", serde_json::json!({ "id": id, "message": e.message }));
        }
    }
    r
}

/// The origin a statement is logged under (see QueryOrigin in src/data/api.ts); a page with a filter-bar condition is a "filter".
fn origin_of(origin: &str, filtered: bool) -> Res<String> {
    if !history::ORIGINS.contains(&origin) {
        return Err(DbError::input(format!("Unknown query origin {origin}.")));
    }
    Ok(if origin == "browse" && filtered { "filter" } else { origin }.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionInfo {
    id: String,
    server_version: String,
    database: String,
    databases: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Rows {
    columns: Vec<ResultColumn>,
    rows: Vec<Vec<Value>>,
    ms: u64,
    has_more: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QueryResult {
    columns: Vec<ResultColumn>,
    /// Empty when the rows were streamed: then they arrived as `chunks` messages on the command's channel.
    rows: Vec<Vec<Value>>,
    chunks: u32,
    ms: u64,
    has_more: bool,
    command: String,
    row_count: u64,
    cap: usize,
    explicit_limit: bool,
}

impl QueryResult {
    fn of(e: Exec, sql: &str, cap: usize, explicit_limit: bool) -> Self {
        let row_count = if e.columns.is_empty() { e.affected } else { e.count as u64 };
        QueryResult { command: db::command_of(sql), row_count, columns: e.columns, rows: e.rows, chunks: e.chunks, ms: e.ms, has_more: e.truncated, cap, explicit_limit }
    }
}

/// Rows streamed to the webview: each chunk is one JSON array of rows, parsed there on its own.
fn row_sink(ch: &Channel<InvokeResponseBody>) -> impl Fn(String) + Sync + '_ {
    move |json| {
        let _ = ch.send(InvokeResponseBody::Json(json));
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Tested {
    server_version: String,
    ms: u64,
}

#[tauri::command]
fn list_connections(app: State<'_, App>) -> Res<Vec<ConnConfig>> {
    settings::load(&app.dir())
}

#[tauri::command]
fn save_connection(app: State<'_, App>, mut config: ConnConfig, password: Option<String>) -> Res<ConnConfig> {
    config.validate()?;
    app.check_ca(&mut config)?;
    if config.id.is_empty() {
        config.id = uuid::Uuid::new_v4().to_string();
    }
    // The agent permission belongs to a Production connection: relabelling it drops it, so labelling it Production
    // again later does not quietly bring agent writes back.
    if config.environment.as_deref() != Some("production") {
        config.allow_write = false;
    }
    match password.as_deref() {
        None => {}
        Some("") => {
            settings::delete_password(&config.id)?;
            app.passwords.lock().unwrap().remove(&config.id);
        }
        Some(p) => {
            settings::write_password(&config.id, p)?;
            app.passwords.lock().unwrap().insert(config.id.clone(), p.to_string());
        }
    }
    let mut all = settings::load(&app.dir())?;
    match all.iter_mut().find(|c| c.id == config.id) {
        Some(c) => *c = config.clone(),
        None => all.push(config.clone()),
    }
    settings::store(&app.dir(), &all)?;
    app.mcp.connection_saved(&config);
    Ok(config)
}

#[tauri::command]
async fn delete_connection(app: State<'_, App>, h: tauri::AppHandle, id: String) -> Res<()> {
    app.txs.rollback_all(&h, Some(&id), "disconnected").await;
    app.close_others(&id).await;
    app.swap_session(&id, None).await;
    let all = settings::load(&app.dir())?;
    let name = all.iter().find(|c| c.id == id).map_or_else(|| "The connection".to_string(), |c| c.name.clone());
    let all: Vec<ConnConfig> = all.into_iter().filter(|c| c.id != id).collect();
    settings::store(&app.dir(), &all)?;
    app.mcp.connection_deleted(&id).await;
    app.passwords.lock().unwrap().remove(&id);
    // The connection is gone by now. A password left in the Keychain is reported as that, in the Keychain's own words;
    // the window tells it from a failed delete by its kind ("keychain").
    settings::delete_password(&id).map_err(|e| {
        let cause = e.detail.clone().unwrap_or_else(|| e.message.clone());
        DbError { message: format!("{name} was deleted, but its password could not be removed from the Keychain: {cause}"), ..e }
    })
}

#[tauri::command]
async fn test_connection(app: State<'_, App>, mut config: ConnConfig, password: Option<String>) -> Res<Tested> {
    config.validate()?;
    app.check_ca(&mut config)?;
    let pw = match password {
        Some(p) => p,
        None if config.id.is_empty() => String::new(),
        None => app.password(&config.id, None)?,
    };
    let t0 = std::time::Instant::now();
    let s = db::open(&config, &config.database, &pw, 1).await?;
    let out = Tested { server_version: s.server_version.clone(), ms: t0.elapsed().as_millis() as u64 };
    s.close().await;
    Ok(out)
}

/// The databases a server shows the form's account, through one temporary connection made with the form's settings
/// (password: null uses the saved connection's own password; an unsaved one has none). Nothing is saved and no session changes.
#[tauri::command]
async fn discover_databases(app: State<'_, App>, mut config: ConnConfig, password: Option<String>, request_id: String) -> Res<discover::Discovered> {
    config.validate()?;
    app.check_ca(&mut config)?;
    let pw = match password {
        Some(p) => p,
        None if settings::load(&app.dir())?.iter().any(|c| c.id == config.id) => app.password(&config.id, None)?,
        None => String::new(),
    };
    let stop = Arc::new(tokio::sync::Notify::new());
    app.discovering.lock().unwrap().insert(request_id.clone(), stop.clone());
    let out = tokio::select! {
        r = tokio::time::timeout(std::time::Duration::from_secs(15), discover::discover(&config, &pw)) =>
            r.unwrap_or_else(|_| Err(DbError::new("timeout", "The server did not answer within 15 s."))),
        _ = stop.notified() => Err(DbError::new("cancelled", "Stopped.")),
    };
    app.discovering.lock().unwrap().remove(&request_id);
    out
}

#[tauri::command]
fn cancel_discovery(app: State<'_, App>, request_id: String) -> bool {
    app.discovering.lock().unwrap().get(&request_id).map(|n| n.notify_one()).is_some()
}

#[tauri::command]
async fn connect(app: State<'_, App>, h: tauri::AppHandle, id: String, database: Option<String>, password: Option<String>) -> Res<SessionInfo> {
    let cfg = app.config(&id)?;
    let given = password.is_some();
    let pw = app.password(&id, password)?;
    let s = db::open(&cfg, database.as_deref().unwrap_or(&cfg.database), &pw, db::MAX_POOL).await?;
    if given {
        app.passwords.lock().unwrap().insert(id.clone(), pw);
    }
    let info = SessionInfo { id: id.clone(), server_version: s.server_version.clone(), database: s.database.clone(), databases: s.databases.clone() };
    // A transaction belongs to the session it began in: reconnecting (or switching database) rolls it back.
    app.txs.rollback_all(&h, Some(&id), "disconnected").await;
    app.close_others(&id).await;
    app.swap_session(&id, Some(Arc::new(s))).await;
    Ok(info)
}

#[tauri::command]
async fn disconnect(app: State<'_, App>, h: tauri::AppHandle, id: String) -> Res<()> {
    app.txs.rollback_all(&h, Some(&id), "disconnected").await;
    app.close_others(&id).await;
    app.swap_session(&id, None).await;
    Ok(())
}

#[tauri::command]
async fn introspect(app: State<'_, App>, h: tauri::AppHandle, id: String, database: Option<String>) -> Res<Catalog> {
    let (s, other) = app.session_in(&id, database.as_deref()).await?;
    let found = s.introspect().await.map(|c| (*c).clone());
    if other { found } else { lost(&h, &id, found) }
}

/// One table's size, for the table on screen (the catalog leaves PostgreSQL sizes out: see introspect::postgres).
#[tauri::command]
async fn table_size(app: State<'_, App>, h: tauri::AppHandle, id: String, schema: String, table: String) -> Res<Option<f64>> {
    let s = app.session(&id).await?;
    lost(&h, &id, s.table_size(&schema, &table).await)
}

#[tauri::command]
async fn fetch_page(app: State<'_, App>, h: tauri::AppHandle, id: String, req: PageRequest, request_id: String, timeout_ms: u64, origin: String) -> Res<Rows> {
    let s = app.session(&id).await?;
    let origin = origin_of(&origin, req.cond.is_some())?;
    let page = async {
        let sql = db::page_sql(&s, &req).await?;
        let limit = req.limit.clamp(1, 1000) as usize;
        let Exec { columns, mut rows, ms, .. } = db::execute(&s, &app.running, &sql, &request_id, timeout_ms, limit + 1, &origin).await?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        Ok(Rows { columns, rows, ms, has_more })
    };
    lost(&h, &id, page.await)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // mirrors the command's argument list in src/data/api.ts
async fn count_rows(app: State<'_, App>, h: tauri::AppHandle, id: String, schema: String, table: String, filters: Vec<Filter>, r#where: Option<String>, cap: Option<u64>, request_id: String, timeout_ms: u64) -> Res<u64> {
    let s = app.session(&id).await?;
    let origin = if r#where.is_some() { "filter" } else { "count" };
    let count = async {
        let sql = db::count_sql(&s, &schema, &table, &filters, r#where.as_deref(), cap).await?;
        let e = db::execute(&s, &app.running, &sql, &request_id, timeout_ms, 1, origin).await?;
        e.rows.first().and_then(|r| r.first()).and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))).ok_or_else(|| DbError::new("db", "The server returned no count."))
    };
    lost(&h, &id, count.await)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // mirrors the command's argument list in src/data/api.ts
async fn run_query(app: State<'_, App>, h: tauri::AppHandle, id: String, sql: String, request_id: String, timeout_ms: u64, row_limit: usize, origin: String, database: Option<String>, on_rows: Channel<InvokeResponseBody>) -> Res<QueryResult> {
    let (s, other) = app.session_in(&id, database.as_deref()).await?;
    if sql.trim().is_empty() {
        return Err(DbError::input("There is no SQL to run."));
    }
    let origin = origin_of(&origin, false)?;
    let sink = row_sink(&on_rows);
    let ran = db::query(&s, &app.running, &sql, &request_id, timeout_ms, row_limit, &origin, Some(&sink)).await;
    let done = (if other { ran } else { lost(&h, &id, ran) })?;
    Ok(QueryResult::of(done.exec, &sql, done.cap, done.explicit_limit))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WriteCheck {
    write: bool,
    /// MySQL SET @name = …: needs the transaction's session (later statements read the variables), changes no data.
    vars: bool,
    /// PostgreSQL CREATE TEMP TABLE: needs the transaction's session (later statements use the table), changes no data.
    temp: bool,
    /// USE, or SET of a session setting: lasts on the transaction's own connection, changes no data.
    session: bool,
    /// A PostgreSQL schema change: Roll Back undoes it; its locks are held until Commit or Roll Back.
    schema: bool,
    refused: Option<String>,
    /// What it does to the database's own checks (tx::risk), said before it runs.
    risk: Option<String>,
    /// The script's own outer BEGIN or COMMIT: Write Mode's transaction stands in for it, and it is never sent.
    boundary: Option<tx::Boundary>,
    /// Before the script's own BEGIN or after its COMMIT (tx::sides): it runs in the same transaction all the same.
    outside: Option<tx::Side>,
}

/// A reason the SQL runs as written, with the statements it applies to.
#[derive(Serialize)]
struct Why {
    reason: String,
    statements: Vec<u32>,
}

/// How one Run goes, decided before anything is sent. Nothing ever moves from one route to another after a statement
/// was sent: a failed write is never sent again another way.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RunPlan {
    /// "read": read-only, on shared connections. "transaction": in the page's transaction, which waits for Commit or
    /// Roll Back. "script": as written, on a connection of its own, with the SQL's own transactions and commits.
    /// "commit" / "rollback": the run is only COMMIT or ROLLBACK, and ends the page's open transaction. "refused":
    /// nothing runs (`why` says which statements would store text misread).
    route: &'static str,
    /// Each statement as the transaction route reads it ("read" and "transaction").
    checks: Vec<WriteCheck>,
    /// Why Loupe's transaction cannot hold it: each reason once, with its statements ("script").
    why: Vec<Why>,
    /// What the SQL does to its own transactions, and why it cannot run now if it cannot ("script").
    review: Option<script::Review>,
}

const DIRECTIVE: &str = "DELIMITER is a command of the mysql client, not SQL: Loupe follows it and never sends it.";

/// One Run, routed. Loupe's transaction holds what Roll Back can undo, so it waits for Commit; anything it cannot hold
/// (MySQL schema changes and other implicit commits, the SQL's own savepoints or several transaction blocks, tables
/// without transactions or with triggers, PostgreSQL statements outside transaction blocks …) runs as written, the way
/// the mysql or psql client would run it: never refused for that alone. Reads alone run read-only. `statements`: the
/// statements as numbered in the editor; `directives`: the numbers of the mysql client's DELIMITER lines, never sent.
/// `open`: how many statements the page's open transaction holds (`tx_id`), if it has one. `force`: a read that turned
/// out to write (refused read-only) goes to the transaction.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // mirrors the command's argument list in src/data/api.ts
async fn run_plan(app: State<'_, App>, id: String, statements: Vec<(u32, String)>, directives: Vec<u32>, database: Option<String>, open: Option<u64>, tx_id: Option<String>, force: bool) -> Res<RunPlan> {
    let cfg = app.config(&id)?;
    let (s, _) = app.session_in(&id, database.as_deref()).await?;
    let plan = |route, checks, why, review| Ok(RunPlan { route, checks, why, review });
    if let ([(_, sql)], Some(_), true) = (statements.as_slice(), tx_id.as_ref(), directives.is_empty()) {
        if let Some(end) = tx::ending(s.engine(), sql) {
            return plan(end, vec![], vec![], None);
        }
    }
    // Text in another character set than UTF-8 would be stored misread: never run, whichever way.
    if let Some((n, reason)) = lex::corrupts_text_in(s.engine(), &statements) {
        return plan("refused", vec![], vec![Why { reason, statements: vec![n] }], None);
    }
    let sqls: Vec<String> = statements.iter().map(|(_, s)| s.clone()).collect();
    let checks = write_checks(&app, &s, &sqls, open, tx_id).await?;
    let mut why: Vec<Why> = vec![];
    let mut add = |reason: &str, n: u32| match why.iter_mut().find(|w| w.reason == reason) {
        Some(w) => w.statements.push(n),
        None => why.push(Why { reason: reason.to_string(), statements: vec![n] }),
    };
    for ((n, _), c) in statements.iter().zip(&checks) {
        if let Some(r) = &c.refused {
            add(r, *n);
        }
    }
    for n in &directives {
        add(DIRECTIVE, *n);
    }
    if why.is_empty() {
        let changes = force || open.is_some() || checks.iter().any(|c| c.write || c.schema || c.vars || c.temp || c.session || c.boundary.is_some());
        return plan(if changes { "transaction" } else { "read" }, checks, why, None);
    }
    let review = script::review_for(&app.scripts, &cfg, &s, &statements, app.txs.open_on(&id));
    plan("script", vec![], why, Some(review))
}

/// What Loupe's transaction makes of each statement before anything runs: the same rules tx_exec applies again (the
/// metadata checks of tx::my_guard on MySQL and tx::pg_guard on PostgreSQL), and of the script as a whole (tx::script:
/// its own BEGIN … COMMIT). The checks read through one connection of the session, had once for the whole script, and
/// follow the script's USE statements as the transaction will (from the open transaction's database, `tx_id`, if the
/// page has one). What the transaction cannot hold is a verdict (`refused`, with the reason); a check that could not be
/// made at all (the connection failed) is an error, never a verdict. `open`: statements the page's open transaction holds.
async fn write_checks(app: &App, s: &Session, sqls: &[String], open: Option<u64>, tx_id: Option<String>) -> Res<Vec<WriteCheck>> {
    let script = tx::script(s.engine(), sqls, open);
    let sides = tx::sides(&script);
    let mut current = tx_id.and_then(|t| app.txs.db_of(&t)).unwrap_or_else(|| (!s.database.is_empty()).then(|| s.database.clone()));
    let (mut my, mut pg) = (None, None);
    let mut out = Vec::with_capacity(sqls.len());
    for ((sql, whole), outside) in sqls.iter().zip(script).zip(sides) {
        let none = WriteCheck { write: false, vars: false, temp: false, session: false, schema: false, refused: None, risk: None, boundary: None, outside };
        let verdict = match (whole, tx::admit(s.engine(), sql)) {
            (Some(Ok(b)), _) => {
                out.push(WriteCheck { boundary: Some(b), ..none });
                continue;
            }
            (Some(Err(m)), _) | (None, Err(m)) => Err(m),
            (None, Ok(k)) => {
                let checked = match &s.pool {
                    db::Pool::My(p) => {
                        if my.is_none() {
                            my = Some(db::take(p).await?);
                        }
                        tx::my_guard(my.as_mut().unwrap(), sql, k == tx::Admit::Write, current.as_deref(), None).await.map(|_| k)
                    }
                    db::Pool::Pg(p) if k == tx::Admit::Temp => {
                        if pg.is_none() {
                            pg = Some(db::take(p).await?);
                        }
                        tx::pg_guard(pg.as_mut().unwrap(), sql).await.map(|_| k)
                    }
                    _ => Ok(k),
                };
                match checked {
                    Err(e) if e.kind != "input" => return Err(e),
                    r => r.map_err(|e| e.message),
                }
            }
        };
        if let (Ok(tx::Admit::Session), Some(Ok(db))) = (&verdict, lex::my_use(sql)) {
            current = Some(db);
        }
        out.push(match verdict {
            Ok(k) => WriteCheck { write: k == tx::Admit::Write, vars: k == tx::Admit::Vars, temp: k == tx::Admit::Temp, session: k == tx::Admit::Session, schema: k == tx::Admit::Schema, risk: tx::risk(s.engine(), sql), ..none },
            Err(m) => WriteCheck { refused: Some(m), ..none },
        });
    }
    match (&s.pool, my, pg) {
        (db::Pool::My(p), Some(c), _) => db::release(p, c),
        (db::Pool::Pg(p), _, Some(c)) => db::release(p, c),
        _ => {}
    }
    Ok(out)
}

/// Begin a Write Mode transaction on its own connection. Manual writes follow the database account's privileges; the
/// connection's `allow_write` is only about coding agents.
#[tauri::command]
async fn tx_open(app: State<'_, App>, h: tauri::AppHandle, id: String, idle_ms: u64, database: Option<String>) -> Res<tx::Opened> {
    let cfg = app.config(&id)?;
    let (s, _) = app.session_in(&id, database.as_deref()).await?;
    let pw = app.password(&id, None)?;
    app.txs.open(&h, &cfg, s, &pw, idle_ms).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TxResult {
    #[serde(flatten)]
    result: QueryResult,
    /// Rows the statement changed, as the server counted them (0 for a read).
    affected: u64,
    write: bool,
    /// It set user variables (SET @name = …), which Roll Back does not undo.
    vars: bool,
    /// It created a temporary table (CREATE TEMP TABLE), which ends with the transaction.
    temp: bool,
    /// It changed the session (USE, a session setting), which lasts until the transaction ends.
    session: bool,
    /// It changed the schema (PostgreSQL), which Roll Back undoes.
    schema: bool,
    /// For a write: whose rows `affected` counts (tx::Kept). The UI counts "unknown" as persistent.
    target: Option<tx::Kept>,
    /// Why it may change rows `affected` leaves out (tx::Attr::beyond): the UI shows the count as a lower bound.
    beyond: Option<String>,
}

/// One statement inside a Write Mode transaction. Any failure rolls the whole transaction back (event "tx-ended").
#[tauri::command]
#[allow(clippy::too_many_arguments)] // mirrors the command's argument list in src/data/api.ts
async fn tx_exec(app: State<'_, App>, h: tauri::AppHandle, id: String, tx_id: String, sql: String, request_id: String, timeout_ms: u64, row_limit: usize, on_rows: Channel<InvokeResponseBody>) -> Res<TxResult> {
    app.config(&id)?;
    let sink = row_sink(&on_rows);
    let (e, cap, explicit_limit, kind, attr) = app.txs.exec(&h, &app.running, &tx_id, &sql, &request_id, timeout_ms, row_limit, Some(&sink)).await?;
    let write = kind == tx::Admit::Write;
    let affected = if write { e.affected } else { 0 };
    Ok(TxResult { result: QueryResult::of(e, &sql, cap, explicit_limit), affected, write, vars: kind == tx::Admit::Vars, temp: kind == tx::Admit::Temp, session: kind == tx::Admit::Session, schema: kind == tx::Admit::Schema, target: attr.target, beyond: attr.beyond })
}

#[tauri::command]
async fn tx_commit(app: State<'_, App>, h: tauri::AppHandle, id: String, tx_id: String) -> Res<tx::Ended> {
    app.config(&id)?;
    app.txs.commit(&h, &tx_id).await
}

#[tauri::command]
async fn tx_rollback(app: State<'_, App>, h: tauri::AppHandle, tx_id: String, closed: bool) -> Res<Option<tx::Ended>> {
    app.txs.rollback(&h, &tx_id, if closed { "closed" } else { "user" }).await
}

/// The plan of one statement: estimated (Explain) or measured by running it (Analyze), on any environment. See plan.rs
/// for what is refused.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // mirrors the command's argument list in src/data/api.ts
async fn explain_query(app: State<'_, App>, h: tauri::AppHandle, id: String, sql: String, analyze: bool, request_id: String, timeout_ms: u64, database: Option<String>) -> Res<plan::Explained> {
    let (s, other) = app.session_in(&id, database.as_deref()).await?;
    let plan = plan::explain(&s, &app.running, &sql, &request_id, timeout_ms, analyze, "query").await;
    if other { plan } else { lost(&h, &id, plan) }
}

/// Checks a filter-bar condition against the table without running it; errors carry a position inside it.
#[tauri::command]
async fn validate_where(app: State<'_, App>, h: tauri::AppHandle, id: String, schema: String, table: String, r#where: String) -> Res<()> {
    let s = app.session(&id).await?;
    lost(&h, &id, db::validate_where(&s, &schema, &table, &r#where).await)
}

/// Is the database still there, and answering? Rejects with kind "connection" (and emits "session-lost") only when the
/// server is gone; a reachable server that does not answer resolves "unresponsive".
#[tauri::command]
async fn ping_session(app: State<'_, App>, h: tauri::AppHandle, id: String) -> Res<db::Health> {
    let s = app.session(&id).await?;
    lost(&h, &id, db::ping(&s).await)
}

#[tauri::command]
async fn history_list(query: history::HistoryQuery) -> Res<Vec<history::HistoryEntry>> {
    history::list(query).await
}

/// Deletes entries that started before `before_ms` (all when null); returns how many went.
#[tauri::command]
async fn history_clear(before_ms: Option<i64>) -> Res<u64> {
    history::clear(before_ms).await
}

/// Retention: entries older than `retention_days` and entries beyond the newest `max_entries` go (0: no limit).
#[tauri::command]
async fn history_configure(retention_days: u32, max_entries: u32) -> Res<()> {
    history::configure(retention_days, max_entries).await
}

/// What the key of one cell selects now, and the UPDATE an edit would run. Read-only.
#[tauri::command]
async fn preview_edit(app: State<'_, App>, h: tauri::AppHandle, id: String, edit: edit::EditRequest) -> Res<edit::EditPreview> {
    let s = app.session(&id).await?;
    lost(&h, &id, edit::preview(&s, &app.running, &edit).await)
}

/// Changes one cell, if it is still what the user loaded (otherwise a "conflict" error, and nothing is written).
#[tauri::command]
async fn apply_edit(app: State<'_, App>, h: tauri::AppHandle, id: String, edit: edit::EditRequest, request_id: String) -> Res<edit::EditResult> {
    let s = app.session(&id).await?;
    lost(&h, &id, edit::apply(&s, &app.running, &edit, &request_id).await)
}

#[tauri::command]
async fn cancel(app: State<'_, App>, request_id: String) -> Res<bool> {
    Ok(app.running.cancel(&request_id, "cancelled").await)
}

/// Run SQL as written on a connection of its own (run_plan's "script" route). Progress arrives on `on_step`;
/// cancel(run_id) stops it.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // mirrors the command's argument list in src/data/api.ts
async fn script_run(app: State<'_, App>, id: String, database: Option<String>, statements: Vec<(u32, String)>, run_id: String, row_limit: usize, on_step: Channel<script::Update>) -> Res<script::Update> {
    let cfg = app.config(&id)?;
    if app.txs.open_on(&id) {
        return Err(DbError::input("A transaction is open on this connection. Commit or Roll Back it first: SQL that commits as it runs never starts while one is open."));
    }
    let (s, _) = app.session_in(&id, database.as_deref()).await?;
    let pw = app.password(&id, None)?;
    let send = |u: &script::Update| {
        let _ = on_step.send(u.clone());
    };
    script::run(&app.scripts, &cfg, &s, &pw, &app.running, &statements, &run_id, row_limit, Some(&app.dir()), &send).await
}

/// Script runs History lists (Run Script's, and the Migration Runner's of Loupe 0.14), newest first: the newest `limit`
/// of a connection (or all) matching `search`, without their statements.
#[tauri::command]
async fn script_runs(app: State<'_, App>, conn_id: Option<String>, search: Option<String>, limit: usize) -> Res<Vec<script::RunHead>> {
    let dir = app.dir();
    tokio::task::spawn_blocking(move || script::runs(&dir, conn_id.as_deref(), search.as_deref(), limit)).await.map_err(|e| DbError::new("db", e.to_string()))
}

/// One run History keeps, with its statements; None once it is no longer kept.
#[tauri::command]
async fn script_run_record(app: State<'_, App>, id: String) -> Res<Option<script::Record>> {
    let dir = app.dir();
    tokio::task::spawn_blocking(move || script::run_record(&dir, &id)).await.map_err(|e| DbError::new("db", e.to_string()))
}

/// One dashboard widget or dropdown query: read-only, bound variables, bounded on the server. Production gets a
/// shorter time limit, taken from the stored connection.
#[tauri::command]
async fn dash_query(app: State<'_, App>, h: tauri::AppHandle, id: String, req: dash::DashRequest, request_id: String, timeout_ms: u64) -> Res<dash::DashResult> {
    let cfg = app.config(&id)?;
    let s = app.session(&id).await?;
    lost(&h, &id, dash::query(&s, &app.running, &req, &request_id, dash::timeout_for(cfg.environment.as_deref(), timeout_ms)).await)
}

#[tauri::command]
fn dashboards_list(app: State<'_, App>) -> Res<Vec<Value>> {
    dash::load(&app.dir())
}

#[tauri::command]
fn dashboards_save(app: State<'_, App>, dashboard: Value) -> Res<Value> {
    dash::save(&app.dir(), dashboard)
}

#[tauri::command]
fn dashboards_delete(app: State<'_, App>, id: String) -> Res<()> {
    dash::delete(&app.dir(), &id, None).map(|_| ())
}

/// Schema names on a connection, for the drift comparison's picker. Metadata only.
#[tauri::command]
async fn drift_schemas(app: State<'_, App>, h: tauri::AppHandle, id: String, request_id: String) -> Res<Vec<String>> {
    let s = app.session(&id).await?;
    lost(&h, &id, drift::schemas(&s, &app.running, &request_id).await)
}

/// Snapshot two connections' schema metadata (concurrently, read-only) and diff them, source → target. Progress
/// arrives as "drift-progress" events; cancel_comparison stops both sides. Either side failing fails the whole
/// comparison: a partial snapshot never reads as a clean one.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // mirrors the command's argument list in src/data/api.ts
async fn compare_schemas(app: State<'_, App>, h: tauri::AppHandle, source: String, target: String, pairs: Vec<(String, String)>, request_id: String, timeout_ms: u64) -> Res<drift::Comparison> {
    if pairs.is_empty() {
        return Err(DbError::input("Choose at least one schema to compare."));
    }
    let (src, dst) = (app.session(&source).await?, app.session(&target).await?);
    if src.engine() != dst.engine() {
        return Err(DbError::input("Schema comparison works between two PostgreSQL or two MySQL connections, not across engines."));
    }
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    app.drift.lock().unwrap().insert(request_id.clone(), stop.clone());
    let (src_schemas, dst_schemas): (Vec<String>, Vec<String>) = pairs.iter().cloned().unzip();
    let report = |side: &'static str| {
        let (h, rid) = (h.clone(), request_id.clone());
        move |p: drift::Step| {
            let _ = h.emit("drift-progress", serde_json::json!({ "requestId": rid, "side": side, "done": p.done, "total": p.total, "label": p.label }));
        }
    };
    let (on_src, on_dst) = (report("source"), report("target"));
    let (rs, rt) = (format!("{request_id}/source"), format!("{request_id}/target"));
    let (a, b) = tokio::join!(
        async {
            let r = drift::collect::snapshot(&src, &app.running, &rs, &src_schemas, timeout_ms, &stop, &on_src).await;
            // One side failing stops the other, so it does not keep loading its server for nothing.
            if r.is_err() {
                stop.store(true, std::sync::atomic::Ordering::SeqCst);
                app.running.cancel(&rt, "cancelled").await;
            }
            r
        },
        async {
            let r = drift::collect::snapshot(&dst, &app.running, &rt, &dst_schemas, timeout_ms, &stop, &on_dst).await;
            if r.is_err() {
                stop.store(true, std::sync::atomic::Ordering::SeqCst);
                app.running.cancel(&rs, "cancelled").await;
            }
            r
        },
    );
    app.drift.lock().unwrap().remove(&request_id);
    // The first real failure explains it; a side stopped because the other failed would only say "cancelled".
    let named = |e: DbError, who: &Session| if e.kind == "cancelled" { e } else { DbError { message: format!("{}: {}", who.meta.name, e.message), ..e } };
    match (lost(&h, &source, a), lost(&h, &target, b)) {
        (Ok(a), Ok(b)) => Ok(drift::assemble(&src, a, &dst, b, pairs)),
        (Err(e), Ok(_)) => Err(named(e, &src)),
        (Ok(_), Err(e)) => Err(named(e, &dst)),
        (Err(e), Err(f)) => Err(if e.kind == "cancelled" { named(f, &dst) } else { named(e, &src) }),
    }
}

#[tauri::command]
async fn cancel_comparison(app: State<'_, App>, request_id: String) -> Res<bool> {
    let Some(stop) = app.drift.lock().unwrap().get(&request_id).cloned() else { return Ok(false) };
    stop.store(true, std::sync::atomic::Ordering::SeqCst);
    app.running.cancel(&format!("{request_id}/source"), "cancelled").await;
    app.running.cancel(&format!("{request_id}/target"), "cancelled").await;
    Ok(true)
}

/// A native open dialog for one file; None when cancelled.
async fn pick_one(app: &tauri::AppHandle, title: &str, filter: (&str, &[&str]), downloads: bool) -> Res<Option<PathBuf>> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut picker = app.dialog().file().set_title(title).add_filter(filter.0, filter.1);
    if let (true, Ok(dir)) = (downloads, app.path().download_dir()) {
        picker = picker.set_directory(dir);
    }
    picker.pick_file(move |f| {
        let _ = tx.send(f);
    });
    let picked = rx.await.map_err(|_| DbError::input("The file picker closed unexpectedly."))?;
    Ok(picked.and_then(|f| f.into_path().ok()))
}

/// The native file picker; None when cancelled. Opens in Downloads, where exports usually land. The file it returns is
/// the only one preview_import and import_connections read.
#[tauri::command]
async fn pick_import_file(app: tauri::AppHandle, state: State<'_, App>) -> Res<Option<String>> {
    let Some(path) = pick_one(&app, "Import connections", ("Tabularis export", &["json"]), true).await? else { return Ok(None) };
    state.grants.picked_import(&path).map(Some).ok_or_else(|| DbError::input("That file could not be read."))
}

/// The CA certificate a connection verifies its server against; None when cancelled.
#[tauri::command]
async fn pick_ca_file(app: tauri::AppHandle, state: State<'_, App>) -> Res<Option<String>> {
    let Some(path) = pick_one(&app, "Choose the CA certificate", ("Certificate", &["pem", "crt", "cer"]), false).await? else { return Ok(None) };
    state.grants.picked_ca(&path).map(Some)
}

/// The picked import file's name and text (the same text for the preview and the import).
fn import_text(app: &App, path: &str, spend: bool) -> Res<(String, Arc<str>)> {
    let text = app.grants.import_text(path, spend)?;
    let file = std::path::Path::new(path).file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default();
    Ok((file, text))
}

#[tauri::command]
fn preview_import(app: State<'_, App>, path: String) -> Res<tabularis::Preview> {
    let (file, text) = import_text(&app, &path, false)?;
    tabularis::preview(&file, &text, &settings::load(&app.dir())?)
}

#[tauri::command]
fn import_connections(app: State<'_, App>, path: String, keys: Vec<String>, environments: HashMap<String, String>) -> Res<Vec<tabularis::Outcome>> {
    let (file, text) = import_text(&app, &path, true)?;
    let (outcomes, added) = tabularis::import(&file, &text, &app.dir(), &keys, &environments)?;
    // Imported passwords are already known; connecting later need not ask the Keychain.
    app.passwords.lock().unwrap().extend(added);
    Ok(outcomes)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // A development build outside its sandbox stops here, before any window, file or Keychain access.
    devguard::enforce();
    // An upgrade from dev.loupe.prototype carries its data across first: before the defaults below, the webview and
    // anything that opens the data folder or the Keychain.
    identity::migrate();
    menu::disable_text_assistance();
    // Screenshot automation of a development build (LOUPE_QA): the app never takes focus and its window stays behind
    // every other one, so the developer's desktop is left alone.
    let qa = cfg!(debug_assertions) && std::env::var_os("LOUPE_QA").is_some();
    tauri::Builder::default()
        .activate_ignoring_other_apps(!qa)
        .menu(menu::build)
        .on_menu_event(|h, e| {
            if e.id().as_ref() == "quit" {
                if !hold_quit(h) {
                    h.exit(0);
                }
            } else {
                menu::on_event(h, e);
            }
        })
        .plugin(tauri_plugin_dialog::init())
        // Copies started from native context menus run outside a user gesture, where the web clipboard refuses.
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(App::default())
        // A file dropped on the window is something only the user can do: macOS reports it here, never the page. The
        // page hears of the drop from the same main-thread callback, so its read_sql_file (an IPC request, handled on
        // the main thread too) cannot arrive before the permission is recorded.
        .on_window_event(|w, e| {
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = e {
                w.state::<App>().grants.dropped(paths);
            }
        })
        .setup(move |app| {
            let dir = devguard::data_dir(app.path().app_config_dir()?)?;
            history::init(dir.clone());
            script::recover(&dir);
            *app.state::<App>().dir.lock().unwrap() = dir.clone();
            if qa {
                if let Some(w) = app.get_webview_window("main") {
                    w.set_always_on_bottom(true)?;
                }
            }
            app.state::<App>().mcp.start(app.handle().clone(), dir);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![quit_app, release_snapshots, menu::region_format, glass::set_glass, list_connections, save_connection, delete_connection, test_connection, discover_databases, cancel_discovery, connect, disconnect, introspect, table_size, fetch_page, count_rows, relations::count_references, timeline::timeline_fetch, explore::explore_column, activity::activity_snapshot, run_query, run_plan, tx_open, tx_exec, tx_commit, tx_rollback, script_run, script_runs, script_run_record, explain_query, validate_where, ping_session, history_list, history_clear, history_configure, preview_edit, apply_edit, cancel, drift_schemas, compare_schemas, cancel_comparison, pick_import_file, pick_ca_file, preview_import, import_connections, export::pick_save_path, export::export_result, export::save_text, export::reveal_path, export::read_sql_file, queries::queries_load, queries::queries_save, dash_query, dashboards_list, dashboards_save, dashboards_delete, mcp::mcp_state, mcp::mcp_set_enabled, mcp::mcp_set_permission, mcp::mcp_set_dashboards, mcp::mcp_set_exports, mcp::mcp_set_limits, mcp::mcp_set_retention, mcp::mcp_live, mcp::mcp_end_session, mcp::mcp_cancel, mcp::mcp_activity, mcp::mcp_activity_clear, mcp::dash_agent_reply, mcp::clients::mcp_clients, mcp::clients::mcp_configure, mcp::clients::mcp_client_snippet, mcp::clients::mcp_revoke])
        .build(tauri::generate_context!())
        .expect("error while building Loupe")
        .run(|h, e| {
            // Quitting with transactions open asks first (hold_quit): ⌘Q, the Dock and the last window closing all end here.
            if let tauri::RunEvent::ExitRequested { api, .. } = &e {
                if hold_quit(h) {
                    api.prevent_exit();
                }
            }
            if let tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::CloseRequested { api, .. }, .. } = &e {
                if hold_quit(h) {
                    api.prevent_close();
                }
            }
            // Quitting never commits: every open transaction is rolled back before the connections close. Agents'
            // sessions end with Loupe: their statements are cancelled and the socket goes away. Both at once, so a stuck
            // agent connection never uses up the time the rollbacks need; then the history writes what is still queued
            // (the rollbacks among it).
            if let tauri::RunEvent::Exit = e {
                let (txs, mcp) = (h.state::<App>().txs.clone(), h.state::<App>().mcp.clone());
                tauri::async_runtime::block_on(async {
                    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async { tokio::join!(txs.rollback_all(h, None, "quit"), mcp.stop()) }).await;
                    let _ = tokio::time::timeout(std::time::Duration::from_secs(1), history::flush()).await;
                });
            }
        });
}

/// The bridge agents run (`loupe mcp --client <id>`); returns the exit code.
pub fn mcp_bridge(args: &[String]) -> i32 {
    devguard::enforce();
    mcp::bridge(args)
}

/// Engine checks against the dev databases (`docker compose -f dev/docker-compose.yml up -d`).
/// Run with `cargo test -- --ignored`.
#[cfg(test)]
mod live {
    use super::*;
    use history::HistoryQuery;
    use serde_json::json;
    use std::time::Duration;

    /// One history file for every test in the process.
    fn history_on() {
        history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
    }

    async fn open_as(id: &str, engine: &str, user: &str, pw: &str, max: u32) -> Arc<Session> {
        history_on();
        let (port, db) = if engine == "postgres" { (55442, "assessments") } else { (53316, "storefront") };
        let cfg = ConnConfig { id: id.into(), name: id.into(), engine: engine.into(), host: "127.0.0.1".into(), port, database: db.into(), user: user.into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        Arc::new(db::open(&cfg, db, pw, max).await.unwrap())
    }
    async fn open(engine: &str, user: &str, pw: &str) -> Arc<Session> {
        open_as("t", engine, user, pw, 4).await
    }
    async fn q(s: &Session, sql: &str) -> Res<Exec> {
        db::execute(s, &Registry::default(), sql, "t", 10_000, 1000, "query").await
    }
    async fn one(s: &Session, sql: &str) -> Value {
        q(s, sql).await.unwrap().rows[0][0].clone()
    }
    fn code(r: Res<Exec>) -> String {
        r.err().and_then(|e| e.code).unwrap_or_default()
    }

    /// The CA certificate reaches the driver as the bytes Loupe checked (ConnConfig::ssl_root_cert_pem): with them the
    /// path is never opened, the server's own CA verifies it, and an unrelated CA does not. PostgreSQL only: the dev
    /// MySQL's auto-generated certificate is valid for ten years, longer than macOS accepts for a TLS server, so it can
    /// never be verified; there the test shows the bytes were used (a certificate error, not a missing file).
    #[tokio::test]
    #[ignore]
    async fn the_driver_verifies_with_the_ca_bytes_it_is_given() {
        history_on();
        let cat = |c: &str, f: &str| std::process::Command::new("docker").args(["exec", c, "cat", f]).output().unwrap().stdout;
        let dir = std::env::temp_dir().join(format!("loupe-ca-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let st = std::process::Command::new("openssl").args(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=elsewhere", "-keyout"]).arg(dir.join("k")).arg("-out").arg(dir.join("c")).output().unwrap();
        assert!(st.status.success());
        let unrelated = std::fs::read(dir.join("c")).unwrap();
        let cfg = |engine: &str, port, ssl: &str, pem: &[u8]| ConnConfig { engine: engine.into(), host: "127.0.0.1".into(), port, user: "loupe".into(), ssl: ssl.into(), ssl_root_cert: Some("/nonexistent/ca.pem".into()), ssl_root_cert_pem: Some(pem.to_vec()), ..Default::default() };

        // dev/postgres-ssl.sh: the server's certificate is signed by ca.crt for localhost and 127.0.0.1.
        let pg_ca = cat("loupe-dev-postgres", "/var/lib/postgresql-ssl/ca.crt");
        assert!(pg_ca.starts_with(b"-----BEGIN CERTIFICATE-----"), "restart loupe-dev-postgres after updating dev/postgres-ssl.sh");
        db::open(&cfg("postgres", 55442, "verify-full", &pg_ca), "assessments", "loupe-dev", 1).await.unwrap_or_else(|e| panic!("{}", e.message)).close().await;
        let e = db::open(&cfg("postgres", 55442, "verify-full", &unrelated), "assessments", "loupe-dev", 1).await.err().expect("an unrelated CA must not verify the server");
        assert!(e.message.contains("TLS"), "{}", e.message);

        let my_ca = cat("loupe-dev-mysql", "/var/lib/mysql/ca.pem");
        let e = db::open(&cfg("mysql", 53316, "verify-ca", &my_ca), "storefront", "loupe-dev", 1).await.err().expect("see above");
        assert!(!e.message.contains("No such file") && !e.message.contains("nonexistent"), "{}", e.message);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Quitting rolls every open transaction back at once: transactions whose server stopped hearing Loupe (their
    /// ROLLBACK waits up to 10 s) do not keep a healthy one waiting past the quit's few seconds.
    #[tokio::test]
    #[ignore]
    async fn quit_rolls_back_every_transaction_at_once() {
        history_on();
        let direct = ConnConfig { id: "t-quit".into(), name: "t-quit".into(), engine: "postgres".into(), host: "127.0.0.1".into(), port: 55442, database: "assessments".into(), user: "loupe".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        let link = Link::to(55442).await;
        let through = ConnConfig { port: link.port, ..direct.clone() };
        let (healthy, silent) = (Arc::new(db::open(&direct, "assessments", "loupe-dev", 1).await.unwrap()), Arc::new(db::open(&through, "assessments", "loupe-dev", 1).await.unwrap()));
        let obs = open_as("t-quit-obs", "postgres", "loupe", "loupe-dev", 1).await;
        let app = tauri::test::mock_app();
        let (h, txs, reg) = (app.handle().clone(), tx::Txs::default(), Registry::default());
        for _ in 0..3 {
            let t = txs.open(&h, &through, silent.clone(), "loupe-dev", 60_000).await.unwrap().tx_id;
            txs.exec(&h, &reg, &t, "select 1", "w", 10_000, 10, None).await.unwrap();
        }
        let t = txs.open(&h, &direct, healthy.clone(), "loupe-dev", 60_000).await.unwrap().tx_id;
        let pid = txs.exec(&h, &reg, &t, "select pg_backend_pid()", "w", 10_000, 10, None).await.unwrap().0.rows[0][0].clone();
        let state = format!("select count(*) from pg_stat_activity where state like 'idle in transaction%' and pid = {pid}");
        assert_eq!(one(&obs, &state).await, json!(1));
        link.mute();

        let t0 = std::time::Instant::now();
        let _ = tokio::time::timeout(Duration::from_secs(3), txs.rollback_all(&h, None, "quit")).await;
        assert_eq!(one(&obs, &state).await, json!(0), "the healthy transaction was rolled back within the quit's time ({:?})", t0.elapsed());
        // The quit's last step: the rollback is in the history once flush returns.
        history::flush().await.unwrap();
        let rows = history::list(HistoryQuery { conn_id: Some("t-quit".into()), search: Some("rollback".into()), ..Default::default() }).await.unwrap();
        assert!(!rows.is_empty(), "the quit's rollback was not written");
        link.cut();
    }

    /// Closing a connection whose server went silent (a reconnect, a disconnect) takes a few seconds; the other
    /// connections' statements carry on meanwhile.
    #[tokio::test]
    #[ignore]
    async fn closing_a_silent_connection_leaves_the_others_alone() {
        history_on();
        let direct = ConnConfig { id: "t-close".into(), name: "t-close".into(), engine: "postgres".into(), host: "127.0.0.1".into(), port: 55442, database: "assessments".into(), user: "loupe".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        let link = Link::to(55442).await;
        let silent = Arc::new(db::open(&ConnConfig { port: link.port, ..direct.clone() }, "assessments", "loupe-dev", 2).await.unwrap());
        let app = Arc::new(App::default());
        app.swap_session("silent", Some(silent.clone())).await;
        app.swap_session("other", Some(Arc::new(db::open(&direct, "assessments", "loupe-dev", 2).await.unwrap()))).await;
        // A statement holds one of the silent connection's pool connections when its server stops answering.
        let (s, reg) = (silent.clone(), Registry::default());
        let held = tokio::spawn(async move { db::execute(&s, &reg, "select pg_sleep(20)", "held", 30_000, 10, "query").await });
        tokio::time::sleep(Duration::from_millis(500)).await;
        link.freeze();
        let a = app.clone();
        let t0 = std::time::Instant::now();
        let closing = tokio::spawn(async move { a.swap_session("silent", None).await });
        tokio::time::sleep(Duration::from_millis(200)).await;
        let t1 = std::time::Instant::now();
        let other = app.session("other").await.unwrap();
        assert_eq!(one(&other, "select 1").await, json!(1));
        let waited = t1.elapsed();
        closing.await.unwrap();
        assert!(waited < Duration::from_millis(500), "a statement on another connection waited {waited:?} for the close ({:?})", t0.elapsed());
        held.abort();
        link.cut();
    }
    /// The SQL workspace's result, read twice: collected, and streamed as JSON chunks the way the webview gets it.
    /// The streamed rows are the ones returned, so every check on them checks what the webview receives.
    async fn capped(s: &Session, sql: &str, row_limit: usize) -> db::Capped {
        let c = db::query(s, &Registry::default(), sql, "t", 60_000, row_limit, "query", None).await.unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        let (rows, chunks) = streamed(s, sql, row_limit).await;
        assert_eq!((chunks.exec.count, chunks.exec.truncated, chunks.cap, chunks.explicit_limit), (c.exec.rows.len(), c.exec.truncated, c.cap, c.explicit_limit), "{sql}");
        db::Capped { exec: Exec { rows, ..chunks.exec }, ..chunks }
    }
    async fn streamed(s: &Session, sql: &str, row_limit: usize) -> (Vec<Vec<Value>>, db::Capped) {
        let (got, chunks) = (Mutex::new(vec![]), std::sync::atomic::AtomicU32::new(0));
        let sink = |json: String| {
            chunks.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            got.lock().unwrap().extend(serde_json::from_str::<Vec<Vec<Value>>>(&json).unwrap());
        };
        let st = db::query(s, &Registry::default(), sql, "t", 60_000, row_limit, "query", Some(&sink)).await.unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        assert!(st.exec.rows.is_empty() && st.exec.chunks == chunks.into_inner(), "{sql}");
        (got.into_inner().unwrap(), st)
    }
    /// An ordered result is the same streamed and collected, value for value (50,000 rows span several chunks).
    async fn streams_as_collected(s: &Session, sql: &str) {
        let c = db::query(s, &Registry::default(), sql, "t", 60_000, 50_000, "query", None).await.unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        let (rows, st) = streamed(s, sql, 50_000).await;
        assert!(st.exec.chunks > 1, "{sql}");
        assert_eq!(rows, c.exec.rows, "{sql}");
    }
    fn first_column(c: &db::Capped) -> Vec<Value> {
        c.exec.rows.iter().map(|r| r[0].clone()).collect()
    }
    fn page(v: Value) -> PageRequest {
        serde_json::from_value(v).unwrap()
    }

    /// Admin accounts can write, so these prove the session itself is read-only, not the grants. Both the plain
    /// path and the SQL workspace path (PostgreSQL cursor, MySQL sql_select_limit) must refuse: a statement that starts
    /// as a read and writes is refused by the server (`denied`); one that does not start as a read never reaches it.
    async fn rejects_writes(s: &Session, denied: &str, writes: &[&str]) {
        for sql in writes {
            let read = matches!(lex::scan(s.engine(), sql).first.as_str(), "SELECT" | "WITH");
            let want = |e: Option<DbError>| if read { e.and_then(|e| e.code).unwrap_or_default() == denied } else { e.is_some_and(|e| e.kind == "input") };
            assert!(want(q(s, sql).await.err()), "{sql}");
            assert!(want(db::query(s, &Registry::default(), sql, "t", 10_000, 2000, "query", None).await.err()), "{sql}");
        }
    }

    /// Timeout and cancel both end as errors (MySQL's SLEEP returns 1 when interrupted), and a
    /// truncated read leaves the pool usable.
    async fn stops(s: Arc<Session>, sleep: &str, big: &str) {
        let t = db::execute(&s, &Registry::default(), sleep, "t", 1000, 10, "query").await.unwrap_err();
        assert_eq!(t.kind, "timeout");
        let reg = Registry::default();
        let (r2, s2, sql) = (reg.clone(), s.clone(), sleep.to_string());
        let h = tokio::spawn(async move { db::execute(&s2, &r2, &sql, "c", 30_000, 10, "query").await });
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(reg.cancel("c", "cancelled").await);
        assert_eq!(h.await.unwrap().unwrap_err().kind, "cancelled");
        // The SQL workspace path stops the same way.
        let t = db::query(&s, &Registry::default(), sleep, "t", 1000, 2000, "query", None).await.unwrap_err();
        assert_eq!(t.kind, "timeout");
        let reg = Registry::default();
        let (r2, s2, sql) = (reg.clone(), s.clone(), sleep.to_string());
        let h = tokio::spawn(async move { db::query(&s2, &r2, &sql, "c", 30_000, 2000, "query", None).await });
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(reg.cancel("c", "cancelled").await);
        assert_eq!(h.await.unwrap().unwrap_err().kind, "cancelled");
        let tr = db::execute(&s, &Registry::default(), &format!("select * from {big}"), "t", 30_000, 50, "query").await.unwrap();
        assert!(tr.truncated && tr.rows.len() == 50);
        assert_eq!(q(&s, &format!("select count(*) from {big}")).await.unwrap().rows[0][0], json!(320000));
    }

    /// The row cap: the default limit on a 320k-row table, explicit LIMITs, and statement shapes that must neither
    /// fool the lexer nor change which rows come first (each shape is compared with its explicit-LIMIT twin).
    async fn limits(s: &Session, big: &str, shapes: &[(&str, &str)]) {
        let all = capped(s, &format!("select * from {big}"), 2000).await;
        assert_eq!((all.exec.rows.len(), all.exec.truncated, all.cap, all.explicit_limit), (2000, true, 2000, false));
        let five = capped(s, &format!("select * from {big} limit 5"), 2000).await;
        assert_eq!((five.exec.rows.len(), five.exec.truncated, five.cap, five.explicit_limit), (5, false, 50_000, true));
        let huge = capped(s, &format!("select * from {big} limit 100000"), 2000).await;
        assert_eq!((huge.exec.rows.len(), huge.exec.truncated, huge.cap, huge.explicit_limit), (50_000, true, 50_000, true));
        let small = capped(s, &format!("select * from {big}"), 37).await;
        assert_eq!((small.exec.rows.len(), small.exec.truncated, small.cap), (37, true, 37));
        for (implicit, explicit) in shapes {
            let (a, b) = (capped(s, implicit, 2000).await, capped(s, explicit, 2000).await);
            assert!(!a.explicit_limit && b.explicit_limit, "{implicit}");
            assert_eq!(a.exec.rows.len(), 2000, "{implicit}");
            assert!(a.exec.truncated && a.cap == 2000, "{implicit}");
            assert!(!b.exec.truncated && b.exec.rows.len() == 2000, "{explicit}");
            assert_eq!(first_column(&a), first_column(&b), "{implicit}");
        }
    }

    /// Statements that are not row streams of a SELECT still come back whole and uncut.
    async fn small_results(s: &Session, statements: &[&str]) {
        for sql in statements {
            let c = capped(s, sql, 2000).await;
            assert!(!c.exec.truncated && !c.exec.rows.is_empty() && c.cap == 2000 && !c.explicit_limit, "{sql}");
        }
    }

    /// A cut made by the server (cursor, sql_select_limit) leaves the very same connection usable, with no cap left on it.
    async fn keeps_connection(engine: &str, big: &str, who: &str) {
        let (user, pw) = ("loupe", "loupe-dev");
        let s = open_as("t-one", engine, user, pw, 1).await;
        let id = one(&s, who).await;
        assert!(capped(&s, &format!("select * from {big}"), 50).await.exec.truncated);
        assert_eq!(one(&s, who).await, id);
        if engine == "mysql" {
            assert_eq!(one(&s, "select @@session.sql_select_limit").await, json!("18446744073709551615"));
            // Introspection on the same connection is not capped either.
            assert!(s.introspect().await.unwrap().tables.len() > 5);
        }
    }

    /// Filter-bar conditions that must be refused before they reach the server, with the offending character.
    async fn rejects_conditions(s: &Session, schema: &str, table: &str) {
        for (cond, at) in [("1=1; drop table x", 4), ("1=1 --", 5), ("(a = 1", 1), ("a = 1)", 6), ("a = 'x", 5), ("", 1)] {
            let e = db::validate_where(s, schema, table, cond).await.unwrap_err();
            assert_eq!((e.kind, e.position), ("input", Some(at)), "{cond:?}");
            let req = page(json!({"schema": schema, "table": table, "orderBy": [], "filters": [], "where": cond, "offset": 0, "limit": 10}));
            let e = db::page_sql(s, &req).await.unwrap_err();
            assert_eq!((e.kind, e.position), ("input", Some(at)), "{cond:?}");
            assert!(db::count_sql(s, schema, table, &[], Some(cond), None).await.is_err(), "{cond:?}");
        }
    }

    /// A page and a count built from a structured filter plus a condition agree with the equivalent plain SQL.
    async fn conditions_filter_pages(s: &Session, filters: Value, cond: &str, equivalent: &str, schema: &str, table: &str) {
        let req = page(json!({"schema": schema, "table": table, "orderBy": [], "filters": filters, "where": cond, "offset": 0, "limit": 50}));
        let sql = db::page_sql(s, &req).await.unwrap();
        assert!(sql.contains(&format!("(\n{cond}\n)")), "{sql}");
        let rows = db::execute(s, &Registry::default(), &sql, "t", 10_000, 51, "filter").await.unwrap().rows.len() as u64;
        let want = one(s, &format!("select count(*) from {equivalent}")).await;
        let count = db::count_sql(s, schema, table, &req.filters, req.cond.as_deref(), None).await.unwrap();
        let got = db::execute(s, &Registry::default(), &count, "t", 10_000, 1, "filter").await.unwrap().rows[0][0].clone();
        assert_eq!(got.to_string().trim_matches('"'), want.to_string().trim_matches('"'));
        assert_eq!(rows, want.to_string().trim_matches('"').parse::<u64>().unwrap().min(51)); // a page asks for one row more than it shows
    }

    async fn logged(id: &str, internal: bool) -> Vec<history::HistoryEntry> {
        history::list(HistoryQuery { conn_id: Some(id.into()), include_internal: internal, limit: Some(1000), ..Default::default() }).await.unwrap()
    }

    /// Every statement lands in the history with its origin, outcome and the connection's context; Loupe's own reads
    /// are flagged internal and hidden by default.
    async fn history_records(s: &Session, id: &str) {
        s.introspect().await.unwrap();
        let before = logged(id, false).await.len();
        q(s, "select 1").await.unwrap();
        q(s, "SELECT 2 AS Two").await.unwrap();
        db::query(s, &Registry::default(), "select 3", "t", 10_000, 2000, "query", None).await.unwrap();
        assert!(!code(q(s, "select nope_column").await).is_empty());
        let now = logged(id, false).await;
        assert_eq!(now.len(), before + 4);
        let failed = &now[0];
        assert!(!failed.ok && failed.error.is_some() && failed.error_code.is_some() && failed.rows.is_none() && failed.origin == "query" && !failed.internal, "{failed:?}");
        let three = &now[1];
        assert!(three.ok && three.rows == Some(1) && three.sql == "select 3" && three.error.is_none(), "{three:?}");
        assert_eq!((three.environment.as_deref(), three.conn_id.as_str(), three.engine.as_str(), three.database.as_str()), (Some("local"), id, s.engine(), s.database.as_str()));
        assert!((history::now_ms() - three.at).abs() < 60_000);
        assert!(now.iter().all(|e| !e.internal));
        let all = logged(id, true).await;
        assert!(all.iter().any(|e| e.origin == "connect" && e.internal), "connect queries are logged");
        assert!(all.iter().any(|e| e.origin == "introspection" && e.internal), "introspection queries are logged");
        let hits = history::list(HistoryQuery { conn_id: Some(id.into()), search: Some("select 2 as TWO".into()), ..Default::default() }).await.unwrap();
        assert_eq!(hits.len(), 1);
        let errors = history::list(HistoryQuery { conn_id: Some(id.into()), status: Some("error".into()), ..Default::default() }).await.unwrap();
        assert!(errors.iter().all(|e| !e.ok) && errors.iter().any(|e| e.sql == "select nope_column"));
    }

    /// The server going away mid-statement reads as a lost connection, whatever the engine calls it.
    async fn lost_mid_statement(engine: &str, sleep: &str, who: &str) {
        let victim = open_as("t-lost", engine, "loupe", "loupe-dev", 1).await;
        let admin = if engine == "postgres" { open("postgres", "postgres", "postgres-dev").await } else { open("mysql", "root", "root-dev").await };
        let pid = one(&victim, who).await.as_i64().unwrap();
        let (v2, sleep) = (victim.clone(), sleep.to_string());
        let h = tokio::spawn(async move { db::execute(&v2, &Registry::default(), &sleep, "t", 30_000, 10, "query").await });
        tokio::time::sleep(Duration::from_millis(500)).await;
        match &admin.pool {
            db::Pool::Pg(p) => drop(sqlx::query("select pg_terminate_backend($1::int)").bind(pid).execute(p).await.unwrap()),
            db::Pool::My(p) => drop(sqlx::Executor::execute(p, format!("KILL {pid}").as_str()).await.unwrap()),
        };
        let e = h.await.unwrap().unwrap_err();
        assert_eq!(e.kind, "connection", "{e:?}");
        // The pool replaces the dead connection by itself, and a closed session answers ping with a connection error.
        assert_eq!(one(&victim, "select 1").await, json!(1));
        db::ping(&victim).await.unwrap();
        // A connection the server closes while it sits idle in the pool (within PING_IDLE, so not tested before it is
        // handed out) is replaced on the first round trip: statements, catalog reads and pings go on, none reports a
        // lost connection.
        let close_idle = |pid: i64| {
            let admin = admin.clone();
            async move {
                match &admin.pool {
                    db::Pool::Pg(p) => drop(sqlx::query("select pg_terminate_backend($1::int)").bind(pid).execute(p).await.unwrap()),
                    db::Pool::My(p) => drop(sqlx::Executor::execute(p, format!("KILL {pid}").as_str()).await.unwrap()),
                };
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        };
        close_idle(one(&victim, who).await.as_i64().unwrap()).await;
        assert_eq!(one(&victim, "select 2").await, json!(2));
        close_idle(one(&victim, who).await.as_i64().unwrap()).await;
        victim.introspect().await.unwrap();
        close_idle(one(&victim, who).await.as_i64().unwrap()).await;
        db::ping(&victim).await.unwrap();
        // A restarted server leaves every idle connection of the pool closed: the next statement still goes through.
        let wide = open_as("t-wide", engine, "loupe", "loupe-dev", db::MAX_POOL).await;
        let held = if engine == "postgres" { format!("{who} from pg_sleep(0.3)") } else { format!("{who} from (select sleep(0.3)) s") };
        let pids = futures_util::future::join_all((0..db::MAX_POOL).map(|_| one(&wide, &held))).await;
        for pid in pids {
            close_idle(pid.as_i64().unwrap()).await;
        }
        // The first read after it may be any of them: a table's size (PostgreSQL), else a statement.
        if engine == "postgres" {
            assert!(wide.table_size("audit", "request_log").await.unwrap().is_some());
        }
        assert_eq!(one(&wide, "select 3").await, json!(3));
        victim.close().await;
        assert_eq!(db::ping(&victim).await.unwrap_err().kind, "connection");
    }

    #[tokio::test]
    #[ignore]
    async fn postgres() {
        let s = open_as("t-pg", "postgres", "loupe", "loupe-dev", 4).await;
        let e = q(&s, "select 1234567890.0123456789::numeric(30,10), 9007199254740993::int8, 42, array['a', null, 'q\"x']::text[], '{\"a\":[1,{\"c\":null}],\"big\":12345678901234567890.123456789}'::jsonb, '\\x0102'::bytea, 'NaN'::float8").await.unwrap();
        // JSON arrives as the server's text, every digit intact; the UI parses it without rounding.
        assert_eq!(e.rows[0], vec![json!("1234567890.0123456789"), json!("9007199254740993"), json!(42), json!(["a", null, "q\"x"]), json!(r#"{"a": [1, {"c": null}], "big": 12345678901234567890.123456789}"#), json!("\\x0102"), json!("NaN")]);
        assert_eq!(code(q(&s, "select 1; select 2").await), "42601");
        assert_eq!(q(&s, "select a.id, 1 from attempts a limit 1").await.unwrap().columns[0].origin.as_ref().map(|o| o.column.as_str()), Some("id"));
        let req: PageRequest = serde_json::from_value(json!({"schema":"public","table":"attempts","orderBy":[{"column":"score","desc":true}],"filters":[{"column":"integrity","path":["risk","level"],"op":"=","value":"high"},{"column":"status","op":"=","value":"x'; drop table attempts; --"}],"offset":0,"limit":3})).unwrap();
        assert_eq!(code(q(&s, &db::page_sql(&s, &req).await.unwrap()).await), "22P02"); // the injection stays one enum literal
        let admin = open("postgres", "postgres", "postgres-dev").await;
        rejects_writes(&admin, "25006", &["create table nope(id int)", "truncate audit.events", "select nextval(pg_get_serial_sequence('audit.events', 'id'))", "with d as (delete from audit.events returning id) select id from d", "select * into nope_copy from audit.events"]).await;
        q(&admin, "select set_config('default_transaction_read_only', 'off', false)").await.unwrap();
        rejects_writes(&admin, "25006", &["create table nope(id int)", "select * into nope_copy2 from audit.events"]).await;

        let big = "audit.request_log";
        let twin = |sql: &str| (sql.to_string(), format!("{sql} limit 2000"));
        let shapes: Vec<(String, String)> = [
            "select id from audit.request_log order by id",
            "with x as (select id from audit.request_log) select id from x order by id",
            "select id from audit.request_log union all select id from audit.request_log order by 1",
            "select id from audit.request_log order by id offset 100",
            "select id from (select id from audit.request_log order by id limit 3000) x order by id",
            "select id from audit.request_log where id in (select id from audit.request_log order by id limit 5000) order by id",
        ]
        .iter()
        .map(|sql| twin(sql))
        .collect();
        let shapes: Vec<(&str, &str)> = shapes.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
        limits(&s, big, &shapes).await;
        // A trailing semicolon and comment stay out of the cursor declaration.
        let c = capped(&s, "select id from audit.request_log order by id; -- all of them", 10).await;
        assert_eq!((c.exec.rows.len(), c.exec.truncated, c.cap), (10, true, 10));
        small_results(&s, &["explain select * from audit.request_log", "show server_version", "values (1), (2), (3)", "with x as (select 1 as n) select * from x"]).await;
        streams_as_collected(&s, r#"select r.*, r.id::float8 / 7 as f, 'NaN'::float8 as nan, r.status >= 500 as bad, array[r.id, null] as arr, E'q"\\\t\n\u00e9 ' || r.id as esc, null::int as n, r.id::int8 * 1000000000000 as big from audit.request_log r order by r.id limit 50000"#).await;
        // Runtime errors and positions come back as the server gives them.
        let e = db::query(&s, &Registry::default(), "select 1\n, 1/0 from audit.request_log", "t", 10_000, 2000, "query", None).await.unwrap_err();
        assert_eq!(e.code.as_deref(), Some("22012"));
        let e = db::query(&s, &Registry::default(), "select id from audit.request_log where nope = 1", "t", 10_000, 2000, "query", None).await.unwrap_err();
        assert_eq!((e.code.as_deref(), e.position), (Some("42703"), Some(40)));
        keeps_connection("postgres", big, "select pg_backend_pid()").await;

        rejects_conditions(&s, "public", "attempts").await;
        db::validate_where(&s, "public", "attempts", "score > 90 and status = 'graded'").await.unwrap();
        let e = db::validate_where(&s, "public", "attempts", "scor > 90").await.unwrap_err();
        assert_eq!((e.code.as_deref(), e.position), (Some("42703"), Some(1)));
        let e = db::validate_where(&s, "public", "attempts", "score > 1 and\n  status = 'bogus'").await.unwrap_err();
        assert_eq!((e.code.as_deref(), e.position), (Some("22P02"), Some(26)));
        conditions_filter_pages(&s, json!([{"column": "status", "op": "=", "value": "graded"}]), "score >= 90", "public.attempts where status = 'graded' and score >= 90", "public", "attempts").await;
        conditions_filter_pages(&s, json!([]), "integrity ->> 'risk' is not null or duration_s > 3000", "public.attempts where integrity ->> 'risk' is not null or duration_s > 3000", "public", "attempts").await;

        history_records(&s, "t-pg").await;
        // Sizes are read one table at a time, not with the catalog.
        assert!(s.introspect().await.unwrap().tables.iter().all(|t| t.size_bytes.is_none()));
        assert!(s.table_size("audit", "request_log").await.unwrap().is_some_and(|n| n > 1e6));
        assert_eq!(s.table_size("audit", "no_such_table").await.unwrap(), None);
        let origins: Vec<String> = logged("t-pg", true).await.into_iter().map(|e| e.origin).collect();
        assert!(origins.iter().any(|o| o == "validate") && origins.iter().any(|o| o == "filter"), "{origins:?}");
        lost_mid_statement("postgres", "select pg_sleep(20)", "select pg_backend_pid()").await;
        stops(s, "select pg_sleep(5)", big).await;
    }

    #[tokio::test]
    #[ignore]
    async fn mysql() {
        let s = open_as("t-my", "mysql", "loupe", "loupe-dev", 4).await;
        let e = q(&s, "select cast(1234567890.0123456789 as decimal(30,10)), cast(18446744073709551615 as unsigned), json_object('a', json_array(1, null), 'big', 18446744073709551615), x'0102'").await.unwrap();
        assert_eq!(e.rows[0], vec![json!("1234567890.0123456789"), json!("18446744073709551615"), json!(r#"{"a": [1, null], "big": 18446744073709551615}"#), json!("\\x0102")]);
        assert_eq!(code(q(&s, "select 1; select 2").await), "1064");
        let admin = open("mysql", "root", "root-dev").await;
        // Refused on the shared path; set behind its back on every pooled connection, the read path's own
        // read-only re-assertion still holds.
        assert_eq!(q(&admin, "set session transaction read write").await.unwrap_err().kind, "input");
        let db::Pool::My(p) = &admin.pool else { unreachable!() };
        let mut held = vec![];
        for _ in 0..4 {
            held.push(p.acquire().await.unwrap());
        }
        for c in held.iter_mut() {
            sqlx::query("set session transaction read write").execute(&mut **c).await.unwrap();
        }
        drop(held);
        rejects_writes(&admin, "1792", &["create table nope(id int)", "truncate page_views", "update orders set status = 'paid'", "with x as (select 1) update orders set status = 'paid'", "with x as (select 1) delete from orders where id = -1"]).await;

        let big = "page_views";
        let shapes: Vec<(String, String)> = [
            "select id from page_views order by id",
            "with x as (select id from page_views) select id from x order by id",
            "select id from page_views union all select id from page_views order by 1",
            "select id from (select id from page_views order by id limit 3000) x order by id",
            "select id from page_views where id in (select id from (select id from page_views order by id limit 5000) y) order by id",
        ]
        .iter()
        .map(|sql| (sql.to_string(), format!("{sql} limit 2000")))
        .collect();
        let shapes: Vec<(&str, &str)> = shapes.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
        limits(&s, big, &shapes).await;
        let c = capped(&s, "select id from page_views order by id;", 10).await;
        assert_eq!((c.exec.rows.len(), c.exec.truncated, c.cap), (10, true, 10));
        small_results(&s, &["explain select * from page_views", "show tables", "show full columns from orders", "values row(1), row(2)"]).await;
        streams_as_collected(&s, r#"select p.*, p.id / 7 as d, cast(p.id as double) / 7 as f, concat('q"\\', char(9), p.id, 'é') as esc, null as n, p.id * 1000000000000 as big, p.id > 5 as b from page_views p order by p.id limit 50000"#).await;
        keeps_connection("mysql", big, "select connection_id()").await;

        rejects_conditions(&s, "storefront", "orders").await;
        db::validate_where(&s, "storefront", "orders", "total > 10 and status = 'paid'").await.unwrap();
        let e = db::validate_where(&s, "storefront", "orders", "nope > 1").await.unwrap_err();
        assert_eq!((e.code.as_deref(), e.position), (Some("1054"), None));
        let e = db::validate_where(&s, "storefront", "orders", "total >").await.unwrap_err();
        assert_eq!(e.code.as_deref(), Some("1064"));
        assert!(e.message.ends_with("at line 2"), "{}", e.message);
        conditions_filter_pages(&s, json!([{"column": "status", "op": "=", "value": "paid"}]), "total >= 100", "orders where status = 'paid' and total >= 100", "storefront", "orders").await;

        history_records(&s, "t-my").await;
        assert!(s.table_size("storefront", "page_views").await.unwrap().is_some_and(|n| n > 1e6));
        let origins: Vec<String> = logged("t-my", true).await.into_iter().map(|e| e.origin).collect();
        assert!(origins.iter().any(|o| o == "validate") && origins.iter().any(|o| o == "filter"), "{origins:?}");
        lost_mid_statement("mysql", "select sleep(20)", "select connection_id()").await;
        stops(s, "select sleep(5)", big).await;
    }

    /// One connection through a Link: its task, whether its answers are held (`freeze`) and whether its requests are
    /// dropped (`mute`).
    type Through = (tokio::task::AbortHandle, Arc<std::sync::atomic::AtomicBool>, Arc<std::sync::atomic::AtomicBool>);

    /// A TCP link in front of a dev database: each server→client chunk waits `delay` ms (a slow network), `freeze`
    /// holds the answers on the connections open now (new ones go through) until `thaw`, `mute` drops what the client
    /// sends on them (a half-open connection: the server never hears), and `cut` drops it (every connection through
    /// it closes, new ones are refused). Nothing it does closes a connection by itself: a silent network looks like one.
    struct Link {
        port: u16,
        delay: Arc<std::sync::atomic::AtomicU64>,
        listener: tokio::task::JoinHandle<()>,
        conns: Arc<std::sync::Mutex<Vec<Through>>>,
    }
    impl Link {
        async fn to(target: u16) -> Link {
            use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = l.local_addr().unwrap().port();
            let delay = Arc::new(std::sync::atomic::AtomicU64::new(0));
            let conns = Arc::new(std::sync::Mutex::new(vec![]));
            let (d, cs) = (delay.clone(), conns.clone());
            let listener = tokio::spawn(async move {
                while let Ok((c, _)) = l.accept().await {
                    let (d, frozen, muted) = (d.clone(), Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
                    let (f, m) = (frozen.clone(), muted.clone());
                    let h = tokio::spawn(async move {
                        let Ok(s) = tokio::net::TcpStream::connect(("127.0.0.1", target)).await else { return };
                        let ((mut cr, mut cw), (mut sr, mut sw)) = (c.into_split(), s.into_split());
                        let down = async {
                            let mut b = vec![0u8; 65536];
                            while let Ok(n @ 1..) = sr.read(&mut b).await {
                                // u64::MAX holds every answer (a database that accepts and never answers), a frozen
                                // connection its own, until that changes.
                                while d.load(Relaxed) == u64::MAX || f.load(Relaxed) {
                                    tokio::time::sleep(Duration::from_millis(20)).await;
                                }
                                tokio::time::sleep(Duration::from_millis(d.load(Relaxed))).await;
                                if cw.write_all(&b[..n]).await.is_err() {
                                    break;
                                }
                            }
                        };
                        let up = async {
                            let mut b = vec![0u8; 65536];
                            while let Ok(n @ 1..) = cr.read(&mut b).await {
                                if !m.load(Relaxed) && sw.write_all(&b[..n]).await.is_err() {
                                    break;
                                }
                            }
                        };
                        tokio::select! { _ = up => {}, _ = down => {} }
                    });
                    cs.lock().unwrap().push((h.abort_handle(), frozen, muted));
                }
            });
            Link { port, delay, listener, conns }
        }
        fn slow(&self, ms: u64) {
            self.delay.store(ms, std::sync::atomic::Ordering::Relaxed);
        }
        fn freeze(&self) {
            for (_, f, _) in self.conns.lock().unwrap().iter() {
                f.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        }
        fn thaw(&self) {
            for (_, f, m) in self.conns.lock().unwrap().iter() {
                f.store(false, std::sync::atomic::Ordering::Relaxed);
                m.store(false, std::sync::atomic::Ordering::Relaxed);
            }
        }
        fn mute(&self) {
            for (_, _, m) in self.conns.lock().unwrap().iter() {
                m.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        }
        /// Connections made through it so far: each one a sign-in.
        fn made(&self) -> usize {
            self.conns.lock().unwrap().len()
        }
        fn cut(&self) {
            self.listener.abort();
            for (h, _, _) in self.conns.lock().unwrap().drain(..) {
                h.abort();
            }
        }
    }

    /// The session's pool: (connections, idle ones, most it holds).
    fn pool_state(s: &Session) -> (u32, usize, u32) {
        match &s.pool {
            db::Pool::Pg(p) => (p.size(), p.num_idle(), p.options().get_max_connections()),
            db::Pool::My(p) => (p.size(), p.num_idle(), p.options().get_max_connections()),
        }
    }
    /// Waits (at most 60 s) until the pool is in the state `ok` asks for: synchronises on what happened, not on a guess
    /// of how long it takes.
    async fn until(s: &Session, what: &str, ok: impl Fn((u32, usize, u32)) -> bool) {
        let end = std::time::Instant::now() + Duration::from_secs(60);
        while !ok(pool_state(s)) {
            assert!(std::time::Instant::now() < end, "pool never {what}: {:?}", pool_state(s));
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    /// Every connection back in the pool (sqlx pings each one as it returns, a round trip on the link).
    async fn settled(s: &Session) {
        until(s, "settled", |(size, idle, _)| idle as u32 == size).await;
    }

    /// Slow is not lost, and reachable is not healthy. A session opens over a link so slow that signing in takes longer
    /// than the normal pool wait (which a normal link keeps); a health check answered late is "slow"; a server that
    /// accepts connections and answers nothing is "unresponsive" once nothing was answered for 20 s; a pool whose every
    /// connection runs a statement is "busy" for the health check and for statements. Only a link that is really gone
    /// reads as a lost connection, from the health check and from statements alike.
    async fn slow_is_not_lost(engine: &str, sleep: &str) {
        history_on();
        let (target, db) = if engine == "postgres" { (55442, "assessments") } else { (53316, "storefront") };
        let link = Link::to(target).await;
        let cfg = ConnConfig { id: "t-slow".into(), name: "t-slow".into(), engine: engine.into(), host: "127.0.0.1".into(), port: link.port, database: db.into(), user: "loupe".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        let health = |s: Arc<Session>| async move { db::ping(&s).await.map(|h| h.state) };

        // Opened over a 2.5 s link: signing in takes several round trips, more than the 10 s a statement waits for a
        // busy pool.
        link.slow(2500);
        let slow = Arc::new(db::open(&cfg, db, "loupe-dev", 2).await.unwrap());
        assert_eq!(one(&slow, "select 1").await, json!(1));
        // Statements one after another take the connection on its way back to the pool (sqlx tests it on release, a
        // round trip) rather than signing in again.
        let made = link.made();
        for n in 2..5 {
            assert_eq!(one(&slow, &format!("select {n}")).await, json!(n));
        }
        assert_eq!(link.made(), made, "sequential statements signed in again");
        // Right after a statement its connection is on its way back: the health check leaves it alone ("busy", the UI
        // keeps what it showed) rather than open another over the slow link. Once it is back, the check uses it.
        assert_eq!(health(slow.clone()).await.unwrap(), "busy");
        settled(&slow).await;
        assert_eq!(health(slow.clone()).await.unwrap(), "ok");
        slow.close().await;
        // Opened on a fast link that then slows down: a connection opened afterwards signs in at the link's new pace
        // (4 s a round trip: longer than 10 s on both engines), not within a wait measured when the session opened.
        link.slow(0);
        let s = Arc::new(db::open(&cfg, db, "loupe-dev", 2).await.unwrap());
        assert_eq!(one(&s, "select 1").await, json!(1));
        settled(&s).await;
        assert_eq!(pool_state(&s).0, 1, "the statement after connecting reused the connection");
        link.slow(4000);
        // Each statement takes a few round trips: a time limit that fits them.
        let ask = |s: Arc<Session>, sql: &'static str| async move { db::execute(&s, &Registry::default(), sql, "t", 60_000, 10, "query").await.unwrap().rows[0][0].clone() };
        let (a, b) = tokio::join!(ask(s.clone(), "select 10"), async {
            until(&s, "taken", |(_, idle, _)| idle == 0).await;
            ask(s.clone(), "select 11").await
        });
        assert_eq!((a, b), (json!(10), json!(11)), "the second statement waited for a new connection on the slower link");
        assert_eq!(pool_state(&s).0, 2);
        link.slow(0);
        settled(&s).await;

        // A statement over a 1.5 s link answers, slowly.
        link.slow(1500);
        assert_eq!(one(&s, "select 2").await, json!(2));
        // A ping answered after 6 s: slow, neither unresponsive nor lost.
        link.slow(6000);
        let t0 = std::time::Instant::now();
        assert_eq!(health(s.clone()).await.unwrap(), "slow");
        assert!(t0.elapsed() >= Duration::from_secs(5), "{:?}", t0.elapsed());
        // sqlx pings the connection again as it goes back to the pool, over the same 6 s link: until then it is not
        // idle, and with the pool full the next check would rightly find it "busy".
        settled(&s).await;
        // A server that accepts connections and answers nothing: unresponsive after 20 s, though the network
        // connection is made.
        link.slow(u64::MAX);
        let t0 = std::time::Instant::now();
        assert_eq!(health(s.clone()).await.unwrap(), "unresponsive");
        assert!(t0.elapsed() >= Duration::from_secs(20), "{:?}", t0.elapsed());
        link.slow(0);
        assert_eq!(health(s.clone()).await.unwrap(), "ok");

        // Every connection running a statement: the health check asks nothing and takes nothing; a third statement
        // waits, then is told the connections are busy, not that the server is gone. The two statements sleep well past
        // that wait: a sign-in can take seconds, so one may start before the other.
        let long: Vec<_> = (0..2).map(|_| {
            let (s, sleep) = (s.clone(), sleep.to_string());
            tokio::spawn(async move { db::execute(&s, &Registry::default(), &sleep, "t", 60_000, 10, "query").await })
        }).collect();
        until(&s, "saturated", |(size, idle, max)| size == max && idle == 0).await;
        // Saturated counts a connection still signing in, which the pool may hand to the next statement instead: wait
        // until the server runs both statements (asked over a direct session).
        let direct = db::open(&ConnConfig { port: target, ..cfg.clone() }, db, "loupe-dev", 1).await.unwrap();
        let like = db::lit(engine, &format!("{sleep}%"));
        let running = if engine == "postgres" { format!("select count(*) from pg_stat_activity where state = 'active' and query like {like}") } else { format!("select count(*) from information_schema.processlist where info like {like}") };
        let end = std::time::Instant::now() + Duration::from_secs(60);
        while one(&direct, &running).await.to_string().trim_matches('"') != "2" {
            assert!(std::time::Instant::now() < end, "the two statements never ran together");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        direct.close().await;
        let t0 = std::time::Instant::now();
        assert_eq!(health(s.clone()).await.unwrap(), "busy");
        assert!(t0.elapsed() < Duration::from_millis(500), "{:?}", t0.elapsed());
        assert_eq!(q(&s, "select 3").await.unwrap_err().kind, "busy");
        for h in long {
            h.await.unwrap().unwrap();
        }
        assert_eq!(one(&s, "select 4").await, json!(4));
        settled(&s).await;

        // A query answered while the health check waits on a silent connection: the database is working, so the
        // check says "slow", never "unresponsive". A fresh session holds one connection; it is frozen and the check
        // takes it; the query then opens a connection of its own (new ones go through) and completes during the
        // check's 20 s.
        let fresh = Arc::new(db::open(&cfg, db, "loupe-dev", 2).await.unwrap());
        settled(&fresh).await;
        assert_eq!(pool_state(&fresh).0, 1);
        link.freeze();
        let check = tokio::spawn(health(fresh.clone()));
        until(&fresh, "taken by the check", |(_, idle, _)| idle == 0).await;
        assert_eq!(one(&fresh, "select 6").await, json!(6));
        assert_eq!(check.await.unwrap().unwrap(), "slow", "a query was answered during the check");

        // The link drops: the health check and the next statement both say the connection is lost.
        link.cut();
        assert_eq!(db::ping(&s).await.unwrap_err().kind, "connection");
        assert_eq!(q(&s, "select 5").await.unwrap_err().kind, "connection");
    }

    /// A network that goes silent without closing anything, on an isolated `silent_lab` database and `silent_rw`
    /// account (made as admin, dropped at the end): nothing waits forever, nothing is retried that was the user's,
    /// connections are not leaked, and a commit whose answer never came is reported as unknown, never as done.
    async fn silent_network(engine: &str, sleep: &str) {
        use std::time::Instant;
        use tx::Txs;
        history_on();
        let pg = engine == "postgres";
        let target = if pg { 55442 } else { 53316 };
        // Made as admin, on connections of its own (Loupe's sessions are read-only).
        let admin = |db: &'static str, sqls: Vec<&'static str>| async move {
            use sqlx::{Connection, Executor};
            if pg {
                let mut c = sqlx::PgConnection::connect(&format!("postgres://postgres:postgres-dev@127.0.0.1:55442/{db}?sslmode=require")).await.unwrap();
                for s in sqls {
                    c.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
                }
            } else {
                let root = ConnConfig { engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, user: "root".into(), ssl: "prefer".into(), ..Default::default() };
                let mut c = sqlx::MySqlConnection::connect_with(&db::my_options(&root, db, "root-dev")).await.unwrap();
                for s in sqls {
                    c.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
                }
            }
        };
        if pg {
            admin("assessments", vec!["drop database if exists silent_lab with (force)", "drop role if exists silent_rw", "create role silent_rw login password 'silent-rw'", "create database silent_lab owner silent_rw"]).await;
            // A COMMIT that takes a few seconds (a deferred trigger), so its answer can be lost on its way back.
            admin("silent_lab", vec![
                "create table t (id int primary key, note varchar(20))",
                "alter table t owner to silent_rw",
                "create function slow_commit() returns trigger language plpgsql as $$ begin perform pg_sleep(3); return null; end $$",
                "create constraint trigger t_slow after insert on t deferrable initially deferred for each row when (new.id = 8) execute function slow_commit()",
            ])
            .await;
        } else {
            admin("mysql", vec!["drop database if exists silent_lab", "drop user if exists silent_rw", "create database silent_lab", "create user silent_rw identified by 'silent-rw'", "grant all on silent_lab.* to silent_rw", "create table silent_lab.t (id int primary key, note varchar(20)) engine=InnoDB"]).await;
        }
        let direct = ConnConfig { id: "t-silent-d".into(), name: "t-silent-d".into(), engine: engine.into(), host: "127.0.0.1".into(), port: target, database: "silent_lab".into(), user: "silent_rw".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        let obs = Arc::new(db::open(&direct, "silent_lab", "silent-rw", 1).await.unwrap());
        let link = Link::to(target).await;
        let cfg = ConnConfig { id: "t-silent".into(), port: link.port, ..direct.clone() };
        let s = Arc::new(db::open(&cfg, "silent_lab", "silent-rw", 2).await.unwrap());
        let app = tauri::test::mock_app();
        let (h, txs, reg) = (app.handle().clone(), Txs::default(), Registry::default());
        let rows = |obs: Arc<Session>| async move { one(&obs, "select count(*) from t").await.to_string().trim_matches('"').parse::<i64>().unwrap() };
        // The server discards a transaction once it sees its connection close: a moment after Loupe gives it up.
        let rows_become = |want: i64| {
            let obs = obs.clone();
            async move {
                let end = Instant::now() + Duration::from_secs(15);
                while rows(obs.clone()).await != want {
                    assert!(Instant::now() < end, "rows never became {want}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        };
        let lab = |sql: &'static str| {
            let s = s.clone();
            let (h, txs, reg) = (h.clone(), txs.clone(), reg.clone());
            async move {
                let t = txs.open(&h, &cfg_of(&s), s.clone(), "silent-rw", 60_000).await.unwrap().tx_id;
                txs.exec(&h, &reg, &t, sql, "w", 10_000, 10, None).await.unwrap();
                t
            }
        };
        fn cfg_of(s: &Session) -> ConnConfig {
            let port = match &s.pool {
                db::Pool::Pg(p) => p.connect_options().get_port(),
                db::Pool::My(p) => p.connect_options().get_port(),
            };
            ConnConfig { id: "t-silent".into(), name: "t-silent".into(), engine: s.engine().into(), host: "127.0.0.1".into(), port, database: "silent_lab".into(), user: "silent_rw".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() }
        }

        // Blackholed after sign-in: the pool's idle connection never answers again. The statement's first round trip
        // (nothing of the user's) gets no answer for STALL; the idle connections go, a fresh one runs the statement once.
        assert_eq!(one(&s, "select 1").await, json!(1));
        settled(&s).await;
        link.freeze();
        let t0 = Instant::now();
        assert_eq!(one(&s, "select 2").await, json!(2));
        assert!(t0.elapsed() >= db::STALL && t0.elapsed() < db::STALL + Duration::from_secs(10), "{:?}", t0.elapsed());
        settled(&s).await;
        assert!(pool_state(&s).0 <= 2);

        // Lost mid-read: the answer stops while the statement runs. Its 3 s limit ends it (the server is asked to stop
        // over a new connection) and Loupe's own guard ends the wait 10 s later: an error, never a hang. The silent
        // connection is dropped, not returned to the pool.
        let (s2, r2, sleep) = (s.clone(), reg.clone(), sleep.to_string());
        let t0 = Instant::now();
        let read = tokio::spawn(async move { db::execute(&s2, &r2, &sleep, "r", 3_000, 10, "query").await });
        until(&s, "running", |(size, idle, _)| size > idle as u32).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        link.freeze();
        assert_eq!(read.await.unwrap().unwrap_err().kind, "timeout");
        assert!(t0.elapsed() < Duration::from_secs(16), "{:?}", t0.elapsed());
        link.thaw();
        assert_eq!(one(&s, "select 3").await, json!(3));
        settled(&s).await;
        assert!(pool_state(&s).0 <= 2, "{:?}", pool_state(&s));

        // Lost during a transaction: the next statement gets no answer. Its limit ends it, the transaction is given up
        // and the server discards it: the row written before is not kept, and nothing is sent again.
        let t = lab("insert into t values (1, 'before')").await;
        link.freeze();
        let t0 = Instant::now();
        let e = txs.exec(&h, &reg, &t, "insert into t values (2, 'during')", "w2", 2_000, 10, None).await.unwrap_err();
        assert_eq!(e.kind, "timeout", "{}", e.message);
        assert!(t0.elapsed() < Duration::from_secs(40), "{:?}", t0.elapsed());
        assert!(!txs.any());
        link.thaw();
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(rows(obs.clone()).await, 0, "nothing of the given-up transaction was kept");

        // A commit whose answer never comes: the server did commit (the request got through), Loupe cannot know, and
        // says so. Never "committed", never "rolled back".
        let t = lab("insert into t values (3, 'answer lost')").await;
        link.freeze();
        let t0 = Instant::now();
        let ended = txs.commit(&h, &t).await.unwrap();
        assert_eq!(ended.outcome, "unknown", "{}", ended.message);
        assert!(t0.elapsed() < Duration::from_secs(35));
        rows_become(1).await;
        link.thaw();

        // Half-open: the request itself is lost, so the server never commits; Loupe still cannot know which, and says so.
        let t = lab("insert into t values (4, 'request lost')").await;
        link.mute();
        let ended = txs.commit(&h, &t).await.unwrap();
        assert_eq!(ended.outcome, "unknown", "{}", ended.message);
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(rows(obs.clone()).await, 1, "the commit that never arrived kept nothing");
        link.thaw();

        // Back to normal: the same session works, the health check says so, nothing leaked.
        let t = lab("insert into t values (5, 'after')").await;
        assert_eq!(txs.commit(&h, &t).await.unwrap().outcome, "committed");
        assert_eq!(rows(obs.clone()).await, 2);
        assert_eq!(db::ping(&s).await.unwrap().state, "ok");
        settled(&s).await;
        assert!(pool_state(&s).0 <= 2, "{:?}", pool_state(&s));

        // An agent's write whose COMMIT request never reaches the server (sent while the statement's own answer is on its
        // way, the link half-open by then): the agent is told the outcome is unknown, and nothing was kept.
        let agent = |sql: &'static str| {
            let (s, cfg) = (s.clone(), cfg.clone());
            tokio::spawn(async move { mcp::exec::write(&cfg, &s, "silent-rw", &Registry::default(), sql, &[], false, 10, "aw", 20_000, || Ok(())).await })
        };
        let w = agent(if pg { "insert into t select 7, 'agent' from pg_sleep(2)" } else { "insert into t select 7, 'agent' from (select sleep(2)) s" });
        tokio::time::sleep(Duration::from_millis(1000)).await;
        link.mute();
        let e = w.await.unwrap().unwrap_err();
        assert_eq!(e.kind, "unknown", "{}", e.message);
        assert!(e.message.contains("COMMIT was sent, but its outcome could not be confirmed") && e.message.contains("may or may not have been committed"), "{}", e.message);
        link.thaw();
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(one(&obs, "select count(*) from t where id = 7").await.to_string().trim_matches('"'), "0", "nothing of it was kept");
        if pg {
            // The answer is lost after the server committed (COMMIT runs a 3 s deferred trigger; the answer is held):
            // still unknown to the agent, never "failed", and the row is there.
            let w = agent("insert into t values (8, 'agent-commit')");
            tokio::time::sleep(Duration::from_millis(1000)).await;
            link.freeze();
            let e = w.await.unwrap().unwrap_err();
            assert!(e.kind == "unknown" && e.message.contains("may or may not have been committed"), "{}", e.message);
            link.thaw();
            let end = std::time::Instant::now() + Duration::from_secs(10);
            while one(&obs, "select count(*) from t where id = 8").await != json!(1) {
                assert!(std::time::Instant::now() < end, "the commit the server received never showed");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
        if !pg {
            // A schema change commits by itself. Held by another session's metadata lock until the link is frozen,
            // then let through: the server applies it, its answer never comes, and the agent is told it may have been.
            let mut holder = {
                use sqlx::{Connection, Executor};
                let root = ConnConfig { engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, user: "root".into(), ssl: "prefer".into(), ..Default::default() };
                let mut c = sqlx::MySqlConnection::connect_with(&db::my_options(&root, "silent_lab", "root-dev")).await.unwrap();
                c.execute("begin").await.unwrap();
                c.execute("select count(*) from t").await.unwrap();
                c
            };
            let waiting = |obs: Arc<Session>, what: &'static str| async move {
                let end = Instant::now() + Duration::from_secs(10);
                while one(&obs, &format!("select count(*) from information_schema.processlist where info like '{what}%'")).await == json!(0) {
                    assert!(Instant::now() < end, "{what} never ran");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            };
            let column = |obs: Arc<Session>, c: &'static str| async move { one(&obs, &format!("select count(*) from information_schema.columns where table_schema = 'silent_lab' and table_name = 't' and column_name = '{c}'")).await };
            // `half_open`: the link goes half-open at the last moment before the statement is sent (its permission check).
            let ddl = |sql: &'static str, half_open: bool| {
                let (s, cfg, conns) = (s.clone(), cfg.clone(), link.conns.clone());
                tokio::spawn(async move {
                    let allowed = move || {
                        for (_, _, m) in conns.lock().unwrap().iter().filter(|_| half_open) {
                            m.store(true, std::sync::atomic::Ordering::Relaxed);
                        }
                        Ok(())
                    };
                    mcp::exec::write(&cfg, &s, "silent-rw", &Registry::default(), sql, &[], true, 10, "ad", 3_000, allowed).await
                })
            };
            let w = ddl("alter table t add column c1 int", false);
            waiting(obs.clone(), "alter table t add column c1").await;
            link.freeze();
            sqlx::Executor::execute(&mut holder, "rollback").await.unwrap();
            let e = w.await.unwrap().unwrap_err();
            assert!(e.kind == "unknown" && e.message.contains("may have been applied"), "{}: {}", e.kind, e.message);
            assert_eq!(column(obs.clone(), "c1").await, json!(1), "it was applied");
            link.thaw();
            // Its request lost on the way (the link half-open): never applied, and still said to be unknown.
            let w = ddl("alter table t add column c2 int", true);
            let e = w.await.unwrap().unwrap_err();
            assert!(e.kind == "unknown" && e.message.contains("may have been applied"), "{}: {}", e.kind, e.message);
            link.thaw();
            assert_eq!(column(obs.clone(), "c2").await, json!(0));

            // Run Script: a script has no time limit, so a statement whose answer is lost would be waited for forever.
            // The run's second connection sees the server finished with it: unknown, and so is the change it made.
            let scripts = script::Scripts::default();
            let run_script = |stmts: Vec<(u32, String)>, rid: &'static str| {
                let (sc, c2, s2, r2) = (scripts.clone(), cfg.clone(), s.clone(), reg.clone());
                tokio::spawn(async move { script::run(&sc, &c2, &s2, "silent-rw", &r2, &stmts, rid, 100, None, &|_| {}).await.unwrap() })
            };
            sqlx::Executor::execute(&mut holder, "begin").await.unwrap();
            sqlx::Executor::execute(&mut holder, "select count(*) from t").await.unwrap();
            let run = run_script(vec![(1, "ALTER TABLE `t` ADD `c3` int NULL;".into())], "sr");
            waiting(obs.clone(), "ALTER TABLE `t` ADD `c3`").await;
            link.freeze();
            sqlx::Executor::execute(&mut holder, "rollback").await.unwrap();
            let t0 = Instant::now();
            let u = run.await.unwrap();
            assert!(t0.elapsed() < Duration::from_secs(30), "{:?}", t0.elapsed());
            assert_eq!((u.steps[0].status, u.steps[0].fate), ("unknown", Some(script::Fate::Unknown)), "{}", u.summary);
            assert!(u.summary.starts_with("No answer came for statement 1.") && u.summary.contains("Check the database"), "{}", u.summary);
            link.thaw();
            assert_eq!(column(obs.clone(), "c3").await, json!(1), "it was applied");
            // The same for a schema change the script prepares (conditional DDL): the EXECUTE's answer is lost.
            let script = "SET @n := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 't' AND COLUMN_NAME = 'c4');|SET @q := IF(@n > 0, 'SELECT 1', 'ALTER TABLE `t` ADD `c4` int NULL');|PREPARE s FROM @q;|EXECUTE s;|DEALLOCATE PREPARE s;";
            let stmts: Vec<(u32, String)> = script.split('|').enumerate().map(|(i, s)| (i as u32 + 1, s.to_string())).collect();
            sqlx::Executor::execute(&mut holder, "begin").await.unwrap();
            sqlx::Executor::execute(&mut holder, "select count(*) from t").await.unwrap();
            let run = run_script(stmts, "sr2");
            waiting(obs.clone(), "ALTER TABLE `t` ADD `c4`").await;
            link.freeze();
            sqlx::Executor::execute(&mut holder, "rollback").await.unwrap();
            let u = run.await.unwrap();
            let st: Vec<&str> = u.steps.iter().map(|s| s.status).collect();
            assert_eq!(st, ["ok", "ok", "ok", "unknown", "skipped"], "{}", u.summary);
            assert_eq!(u.steps[3].fate, Some(script::Fate::Unknown), "the EXECUTE ran a schema change: {:?}", u.steps[3]);
            link.thaw();
            assert_eq!(column(obs.clone(), "c4").await, json!(1), "it was applied");
        }
        if pg {
            // Run Script: the answer to a statement inside the script's own transaction is lost. Unknown, and the INSERT
            // before it was not committed: no COMMIT was sent, and the server discards the transaction with its connection.
            let stmts: Vec<(u32, String)> = vec![(1, "BEGIN".into()), (2, "insert into t values (9, 'script')".into()), (3, "select pg_sleep(3)".into()), (4, "COMMIT".into())];
            let (c2, s2, r2) = (cfg.clone(), s.clone(), reg.clone());
            let run = tokio::spawn(async move { script::run(&script::Scripts::default(), &c2, &s2, "silent-rw", &r2, &stmts, "sp", 100, None, &|_| {}).await.unwrap() });
            let end = Instant::now() + Duration::from_secs(10);
            while one(&obs, "select count(*) from pg_stat_activity where state = 'active' and query = 'select pg_sleep(3)'").await == json!(0) {
                assert!(Instant::now() < end, "the script's pg_sleep never ran");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            link.freeze();
            let u = run.await.unwrap();
            let st: Vec<&str> = u.steps.iter().map(|s| s.status).collect();
            assert_eq!(st, ["ok", "ok", "unknown", "skipped"], "{}", u.summary);
            assert_eq!(u.steps[1].fate, Some(script::Fate::RolledBack), "{}", u.summary);
            link.thaw();
            assert_eq!(one(&obs, "select count(*) from t where id = 9").await, json!(0), "nothing of it was kept");
            // A COMMIT whose answer is lost (it runs the 3 s deferred trigger; the link goes silent meanwhile): the
            // INSERT it would commit is unknown, never committed nor rolled back. The server did commit it.
            admin("silent_lab", vec!["delete from t where id = 8"]).await;
            let stmts: Vec<(u32, String)> = vec![(1, "BEGIN".into()), (2, "insert into t values (8, 'script-commit')".into()), (3, "COMMIT".into())];
            let (c2, s2, r2) = (cfg.clone(), s.clone(), reg.clone());
            let run = tokio::spawn(async move { script::run(&script::Scripts::default(), &c2, &s2, "silent-rw", &r2, &stmts, "sc", 100, None, &|_| {}).await.unwrap() });
            let end = Instant::now() + Duration::from_secs(10);
            while one(&obs, "select count(*) from pg_stat_activity where state = 'active' and query = 'COMMIT' and usename = 'silent_rw'").await == json!(0) {
                assert!(Instant::now() < end, "the script's COMMIT never ran");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            link.freeze();
            let u = run.await.unwrap();
            let st: Vec<&str> = u.steps.iter().map(|s| s.status).collect();
            assert_eq!(st, ["ok", "ok", "unknown"], "{}", u.summary);
            assert_eq!(u.steps[1].fate, Some(script::Fate::Unknown), "{}", u.summary);
            link.thaw();
            let end = Instant::now() + Duration::from_secs(10);
            while one(&obs, "select count(*) from t where id = 8").await != json!(1) {
                assert!(Instant::now() < end, "the COMMIT the server received never showed");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }

        s.close().await;
        obs.close().await;
        if pg {
            admin("assessments", vec!["drop database silent_lab with (force)", "drop role silent_rw"]).await;
        } else {
            admin("mysql", vec!["drop database silent_lab", "drop user silent_rw"]).await;
        }
    }

    #[tokio::test]
    #[ignore]
    async fn silent_network_postgres() {
        silent_network("postgres", "select pg_sleep(5)").await;
    }

    #[tokio::test]
    #[ignore]
    async fn silent_network_mysql() {
        silent_network("mysql", "select sleep(5)").await;
    }

    #[tokio::test]
    #[ignore]
    async fn slow_link_postgres() {
        slow_is_not_lost("postgres", "select pg_sleep(30)").await;
    }

    #[tokio::test]
    #[ignore]
    async fn slow_link_mysql() {
        slow_is_not_lost("mysql", "select sleep(30)").await;
    }

    /// Stopping statements while every connection of the pool runs one: Cancel and the time limit go over the session's
    /// own control connection, never through the saturated pool; the statement asked for stops and the others go on; a
    /// stop that arrives as its statement ends never stops the next statement on that connection; a transaction stopped
    /// is rolled back, said so only when the server confirmed it, and "not committed" otherwise.
    async fn stops_under_saturation(engine: &str) {
        use std::time::Instant;
        use tx::Txs;
        history_on();
        let pg = engine == "postgres";
        let target = if pg { 55442 } else { 53316 };
        let sleep = |s: &str| if pg { format!("select pg_sleep({s})") } else { format!("select sleep({s})") };
        let admin = |db: &'static str, sqls: Vec<&'static str>| async move {
            use sqlx::{Connection, Executor};
            if pg {
                let mut c = sqlx::PgConnection::connect(&format!("postgres://postgres:postgres-dev@127.0.0.1:55442/{db}?sslmode=require")).await.unwrap();
                for s in sqls {
                    c.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
                }
            } else {
                let root = ConnConfig { engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, user: "root".into(), ssl: "prefer".into(), ..Default::default() };
                let mut c = sqlx::MySqlConnection::connect_with(&db::my_options(&root, db, "root-dev")).await.unwrap();
                for s in sqls {
                    c.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
                }
            }
        };
        if pg {
            admin("assessments", vec!["drop database if exists stop_lab with (force)", "drop role if exists stop_rw", "create role stop_rw login password 'stop-rw'", "create database stop_lab owner stop_rw"]).await;
            admin("stop_lab", vec!["create table t (id int primary key)", "alter table t owner to stop_rw"]).await;
        } else {
            admin("mysql", vec!["drop database if exists stop_lab", "drop user if exists stop_rw", "create database stop_lab", "create user stop_rw identified by 'stop-rw'", "grant all on stop_lab.* to stop_rw", "create table stop_lab.t (id int primary key) engine=InnoDB"]).await;
        }
        let direct = ConnConfig { id: "t-stop-d".into(), name: "t-stop-d".into(), engine: engine.into(), host: "127.0.0.1".into(), port: target, database: "stop_lab".into(), user: "stop_rw".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        let obs = Arc::new(db::open(&direct, "stop_lab", "stop-rw", 1).await.unwrap());
        let link = Link::to(target).await;
        let cfg = ConnConfig { id: "t-stop".into(), port: link.port, ..direct.clone() };
        let s = Arc::new(db::open(&cfg, "stop_lab", "stop-rw", 2).await.unwrap());
        // How many statements containing `text` run on the server now (a cursor's DECLARE has it in the middle).
        let running = |text: String| {
            let obs = obs.clone();
            async move {
                let like = db::lit(if pg { "postgres" } else { "mysql" }, &format!("%{text}%"));
                let sql = if pg { format!("select count(*) from pg_stat_activity where state = 'active' and pid <> pg_backend_pid() and query like {like}") } else { format!("select count(*) from information_schema.processlist where id <> connection_id() and info like {like}") };
                one(&obs, &sql).await.to_string().trim_matches('"').parse::<u32>().unwrap()
            }
        };
        let until_running = |text: String, n: u32| async move {
            let end = Instant::now() + Duration::from_secs(30);
            while running(text.clone()).await != n {
                assert!(Instant::now() < end, "{text} never ran {n} times");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        let spawn = |s: Arc<Session>, reg: Registry, sql: String, rid: &'static str, timeout_ms: u64| tokio::spawn(async move { db::execute(&s, &reg, &sql, rid, timeout_ms, 10, "query").await });

        // Cancel with the pool saturated: the statement stops at once, the other one goes on to its end.
        let (ra, rb) = (Registry::default(), Registry::default());
        let a = spawn(s.clone(), ra.clone(), sleep("30"), "a", 60_000);
        let b = spawn(s.clone(), rb.clone(), sleep("8"), "b", 60_000);
        until_running(sleep("30"), 1).await;
        until_running(sleep("8"), 1).await;
        assert_eq!((pool_state(&s).1, pool_state(&s).0), (0, 2), "saturated");
        let t0 = Instant::now();
        assert!(ra.cancel("a", "cancelled").await);
        assert_eq!(a.await.unwrap().unwrap_err().kind, "cancelled");
        assert!(t0.elapsed() < Duration::from_secs(5), "cancel took {:?}", t0.elapsed());
        assert_eq!(b.await.unwrap().unwrap().rows.len(), 1, "the other statement ran to its end");

        // The time limit with the pool saturated: stopped at its limit, not at the guard 10 s later.
        let (rc, rd) = (Registry::default(), Registry::default());
        let t0 = Instant::now();
        let c = spawn(s.clone(), rc, sleep("30.5"), "c", 2_000);
        let d = spawn(s.clone(), rd.clone(), sleep("30"), "d", 60_000);
        until_running(sleep("30"), 1).await;
        let e = c.await.unwrap().unwrap_err();
        assert!(e.kind == "timeout" && t0.elapsed() < Duration::from_secs(7), "{}: {} after {:?}", e.kind, e.message, t0.elapsed());
        assert!(rd.cancel("d", "cancelled").await);
        assert_eq!(d.await.unwrap().unwrap_err().kind, "cancelled");

        // A stop that arrives as its statement ends never stops the next statement on that connection. Made certain
        // first: a session whose control connection is not open yet signs it in over a slow link, so the stop arrives a
        // couple of seconds after its statement ended, while the next one would be running on that connection. (An
        // interrupted MySQL SLEEP returns 1 instead of failing, so its value says whether it was stopped.)
        let late = Arc::new(db::open(&cfg, "stop_lab", "stop-rw", 1).await.unwrap());
        let rx = Registry::default();
        let x = spawn(late.clone(), rx.clone(), sleep("0.5"), "x", 60_000);
        until_running(sleep("0.5"), 1).await;
        // (Its sign-in must stay within MySQL's 10 s connect_timeout.)
        link.slow(600);
        let stop = {
            let rx = rx.clone();
            tokio::spawn(async move { rx.cancel("x", "cancelled").await })
        };
        let y = spawn(late.clone(), Registry::default(), format!("{}, 'next'", sleep("8")), "y", 60_000);
        let _ = x.await.unwrap();
        assert!(stop.await.unwrap());
        let r = y.await.unwrap().unwrap_or_else(|e| panic!("the next statement was stopped: {} {}", e.kind, e.message));
        assert_eq!(r.rows[0][1], json!("next"));
        if !pg {
            assert_eq!(r.rows[0][0].to_string().trim_matches('"'), "0", "the next statement was interrupted");
        }
        link.slow(0);
        late.close().await;
        // Then the cancel landing all around the end of a statement, a statement queued behind each one.
        let one_conn = Arc::new(db::open(&cfg, "stop_lab", "stop-rw", 1).await.unwrap());
        for i in 0..30u64 {
            let rx = Registry::default();
            let x = spawn(one_conn.clone(), rx.clone(), sleep("0.25"), "x", 60_000);
            until(&one_conn, "taken", |(_, idle, _)| idle == 0).await;
            let y = spawn(one_conn.clone(), Registry::default(), format!("{}, {i}", sleep("0.3")), "y", 60_000);
            tokio::time::sleep(Duration::from_millis(180 + (i * 7) % 120)).await;
            rx.cancel("x", "cancelled").await;
            let _ = x.await.unwrap();
            let r = y.await.unwrap().unwrap_or_else(|e| panic!("round {i}: the next statement was stopped: {} {}", e.kind, e.message));
            assert_eq!(r.rows[0][1].to_string().trim_matches('"'), i.to_string());
            if !pg {
                assert_eq!(r.rows[0][0].to_string().trim_matches('"'), "0", "round {i}: the next statement was interrupted");
            }
        }
        one_conn.close().await;

        // A transaction's statement cancelled with the pool saturated: rolled back, confirmed, nothing kept.
        let app = tauri::test::mock_app();
        let (h, txs) = (app.handle().clone(), Txs::default());
        let fill = (spawn(s.clone(), Registry::default(), sleep("8"), "f1", 60_000), spawn(s.clone(), Registry::default(), sleep("8"), "f2", 60_000));
        until_running(sleep("8"), 2).await;
        let t = txs.open(&h, &cfg, s.clone(), "stop-rw", 60_000).await.unwrap().tx_id;
        let rt = Registry::default();
        txs.exec(&h, &rt, &t, "insert into t values (1)", "w", 10_000, 10, None).await.unwrap();
        let (txs2, h2, rt2, t2, long) = (txs.clone(), h.clone(), rt.clone(), t.clone(), sleep("30"));
        let w = tokio::spawn(async move { txs2.exec(&h2, &rt2, &t2, &long, "tw", 60_000, 10, None).await });
        until_running(sleep("30"), 1).await;
        let t0 = Instant::now();
        assert!(rt.cancel("tw", "cancelled").await);
        assert_eq!(w.await.unwrap().unwrap_err().kind, "cancelled");
        assert!(t0.elapsed() < Duration::from_secs(5), "{:?}", t0.elapsed());
        assert!(!txs.any(), "the transaction ended");
        assert_eq!(one(&obs, "select count(*) from t").await.to_string().trim_matches('"'), "0", "nothing of it was kept");
        let _ = fill.0.await;
        let _ = fill.1.await;

        // The network fails as the transaction is stopped: the stop reaches the server over a new control connection,
        // but no answer comes back on the transaction's own (frozen). Never "committed", never a confirmed rollback.
        let ended = Arc::new(Mutex::new(None::<tx::Ended>));
        let seen = ended.clone();
        use tauri::Listener;
        app.handle().listen("tx-ended", move |e| *seen.lock().unwrap() = serde_json::from_str::<Value>(e.payload()).ok().map(|v| tx::Ended { tx_id: v["txId"].as_str().unwrap_or("").into(), conn_id: String::new(), outcome: if v["outcome"] == "rolled back" { "rolled back" } else { "other" }, reason: "", message: v["message"].as_str().unwrap_or("").into() }));
        let t = txs.open(&h, &cfg, s.clone(), "stop-rw", 60_000).await.unwrap().tx_id;
        txs.exec(&h, &rt, &t, "insert into t values (2)", "w", 10_000, 10, None).await.unwrap();
        let (txs2, h2, rt2, t2, long) = (txs.clone(), h.clone(), rt.clone(), t.clone(), sleep("30"));
        let w = tokio::spawn(async move { txs2.exec(&h2, &rt2, &t2, &long, "tw", 3_000, 10, None).await });
        until_running(sleep("30"), 1).await;
        link.freeze();
        rt.cancel("tw", "cancelled").await;
        let e = w.await.unwrap().unwrap_err();
        assert!(matches!(e.kind, "cancelled" | "timeout"), "{}: {}", e.kind, e.message);
        let got = ended.lock().unwrap().take().expect("tx-ended");
        assert_eq!(got.outcome, "rolled back", "never committed");
        assert!(got.message.contains("not committed") && got.message.contains("did not confirm its rollback"), "{}", got.message);
        link.thaw();
        let end = Instant::now() + Duration::from_secs(20);
        while one(&obs, "select count(*) from t").await.to_string().trim_matches('"') != "0" {
            assert!(Instant::now() < end, "the server kept the stopped transaction's row");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        s.close().await;
        obs.close().await;
        if pg {
            admin("assessments", vec!["drop database stop_lab with (force)", "drop role stop_rw"]).await;
        } else {
            admin("mysql", vec!["drop database stop_lab", "drop user stop_rw"]).await;
        }
    }

    #[tokio::test]
    #[ignore]
    async fn stops_under_saturation_postgres() {
        stops_under_saturation("postgres").await;
    }

    #[tokio::test]
    #[ignore]
    async fn stops_under_saturation_mysql() {
        stops_under_saturation("mysql").await;
    }

    fn dreq(sql: &str, params: Value, purpose: &str, limit: Option<usize>) -> dash::DashRequest {
        dash::DashRequest { sql: sql.into(), params: serde_json::from_value(params).unwrap(), purpose: purpose.into(), limit }
    }
    async fn dq(s: &Session, sql: &str, params: Value, purpose: &str, limit: Option<usize>) -> Res<dash::DashResult> {
        dash::query(s, &Registry::default(), &dreq(sql, params, purpose, limit), "d", 10_000).await
    }

    /// Dashboards: values bound by the driver into typed spots, exact results, server-side caps, refusals.
    #[tokio::test]
    #[ignore]
    async fn dashboards() {
        let pg = open("postgres", "loupe", "loupe-dev").await;
        // An integer spot, a uuid spot and a text spot: each value takes the type of where it stands.
        let r = dq(&pg, "select count(*) as n from public.attempts where score >= :min and candidate_id = any(select id from public.candidates where email ilike '%' || :q || '%')", json!([{"name":"min","kind":"number","value":"60"},{"name":"q","kind":"text","value":"mail.test"}]), "widget", None).await.unwrap();
        assert_eq!(r.rows.len(), 1);
        // `:x IS NULL`: the server cannot type it, so the variable's own type is used; an unset optional is NULL.
        let all = dq(&pg, "select count(*) from public.attempts where (:st is null or status::text = :st)", json!([{"name":"st","kind":"text","value":null}]), "widget", None).await.unwrap();
        let some = dq(&pg, "select count(*) from public.attempts where (:st is null or status::text = :st)", json!([{"name":"st","kind":"text","value":"graded"}]), "widget", None).await.unwrap();
        assert_ne!(all.rows[0][0], some.rows[0][0]);
        // A value that looks like SQL is only ever a value.
        let none = dq(&pg, "select count(*) from public.candidates where email = :e", json!([{"name":"e","kind":"text","value":"x' or '1'='1"}]), "widget", None).await.unwrap();
        assert_eq!(none.rows[0][0], json!(0));
        // Exact numbers come back as the server wrote them.
        let exact = dq(&pg, "select 12345678901234567890.123456789::numeric as n, 9007199254740993::int8 as b, :d::date as d", json!([{"name":"d","kind":"date","value":"2026-11-02"}]), "widget", None).await.unwrap();
        assert_eq!(exact.rows[0], vec![json!("12345678901234567890.123456789"), json!("9007199254740993"), json!("2026-11-02")]);
        // Dropdowns: no LIMIT means the default bound on the server; an explicit LIMIT still meets the hard cap.
        let opts = dq(&pg, "select id as value, path as label from audit.request_log", json!([]), "options", None).await.unwrap();
        assert!(opts.truncated && opts.rows.len() == dash::OPTIONS_DEFAULT && opts.cap == 100);
        let hard = dq(&pg, "select id from audit.request_log limit 50000", json!([]), "options", None).await.unwrap();
        assert!(hard.truncated && hard.rows.len() == dash::OPTIONS_HARD);
        let w = dq(&pg, "select id from audit.request_log", json!([]), "widget", None).await.unwrap();
        assert!(w.truncated && w.rows.len() == dash::WIDGET_CAP);
        // Error positions point into the text as written.
        let e = dq(&pg, "select :min, nope from public.attempts", json!([{"name":"min","kind":"number","value":"1"}]), "widget", None).await.unwrap_err();
        assert_eq!((e.code.as_deref(), e.position), (Some("42703"), Some(14)));
        // Refused before the server sees them, and writes refused by the server in any case.
        assert_eq!(dq(&pg, "delete from public.attempts", json!([]), "widget", None).await.unwrap_err().kind, "input");
        assert_eq!(dq(&pg, "select 1; select 2", json!([]), "widget", None).await.unwrap_err().kind, "input");
        assert_eq!(dq(&pg, "select :nope", json!([]), "widget", None).await.unwrap_err().kind, "input");
        let w = dq(&pg, "select lo_create(0)", json!([]), "widget", None).await.unwrap_err();
        assert_eq!(w.code.as_deref(), Some("25006"), "{}", w.message);

        let my = open("mysql", "loupe", "loupe-dev").await;
        let r = dq(&my, "select count(*) as n, max(external_ref) as big from customers where id >= :min and email like concat('%', :q, '%')", json!([{"name":"min","kind":"number","value":"0"},{"name":"q","kind":"text","value":"@"}]), "widget", None).await.unwrap();
        assert_eq!(r.rows.len(), 1);
        let none = dq(&my, "select count(*) from customers where email = :e", json!([{"name":"e","kind":"text","value":"x' or '1'='1"}]), "widget", None).await.unwrap();
        assert_eq!(none.rows[0][0], json!(0));
        let opts = dq(&my, "select id as value, path as label from page_views", json!([]), "options", Some(25)).await.unwrap();
        assert!(opts.truncated && opts.rows.len() == 25);
        let opts = dq(&my, "with p as (select id from page_views) select id from p", json!([]), "options", None).await.unwrap();
        assert!(opts.truncated && opts.rows.len() == dash::OPTIONS_DEFAULT);
        // Bound and without LIMIT: the server-side prepared statement still obeys the session's row cap.
        let opts = dq(&my, "select id as value, path as label from page_views where id > :min", json!([{"name":"min","kind":"number","value":"0"}]), "options", None).await.unwrap();
        assert!(opts.truncated && opts.rows.len() == dash::OPTIONS_DEFAULT, "{}", opts.rows.len());
        // Nothing of a run stays on the pooled connection afterwards, and the session cap is back to its default.
        assert_eq!(one(&my, "select @loupe_p1 is null and @loupe_sql is null").await, json!(1));
        assert_eq!(capped(&my, "select id from page_views", 2000).await.exec.rows.len(), 2000);
    }

    /// A statement that would change a pooled MySQL session is refused on every shared path before it is sent; one pooled
    /// connection, so a leak would show in the next read. PostgreSQL rolls such changes back with the read.
    #[tokio::test]
    #[ignore]
    async fn session_changes_never_reach_a_pooled_connection() {
        let my = open_as("t-leak-my", "mysql", "loupe", "loupe-dev", 1).await;
        let db::Pool::My(pool) = &my.pool else { unreachable!() };
        // The test can see a leak: what one statement sets on the pool's connection, the next read meets.
        sqlx::query("set @leak = 42").execute(pool).await.unwrap();
        assert_eq!(one(&my, "select @leak").await, json!(42));
        sqlx::query("set @leak = null").execute(pool).await.unwrap();

        let reg = Registry::default();
        let file = std::env::temp_dir().join(format!("loupe-leak-{}.csv", std::process::id()));
        for sql in [
            "select @x := sleep(3)",
            "SELECT id, @n := @n + 1 FROM customers, (SELECT @n := 0) z",
            "select 1 into @x",
            "select sleep(3) into @x",
            "select 1 /*!50000 , @x := sleep(3) */",
            "select 1, --(@x := sleep(3))\n 2",
            "set @x = 5",
            "set session sql_select_limit = 7",
            "SET autocommit = 0",
            "set names latin1",
            "do @x := sleep(3)",
        ] {
            let t0 = std::time::Instant::now();
            let errs = [
                db::query(&my, &reg, sql, "q", 10_000, 100, "query", None).await.map(|_| ()).unwrap_err(),
                db::execute(&my, &reg, sql, "q", 10_000, 100, "query").await.map(|_| ()).unwrap_err(),
                mcp::exec::read(&my, &reg, sql, &[], 100, "m", 10_000).await.map(|_| ()).unwrap_err(),
                export::export(&my, &reg, &export::Source::Sql { sql: sql.into() }, export::Format::Csv, true, &file, "e", 10_000, |_, _| {}).await.map(|_| ()).unwrap_err(),
            ];
            assert!(errs.iter().all(|e| e.kind == "input" && e.message.contains("changes the session")), "{sql}: {:?}", errs.iter().map(|e| &e.message).collect::<Vec<_>>());
            // Refused before sending: none of the sleeps ran.
            assert!(t0.elapsed() < Duration::from_secs(2), "{sql}");
            if sql.starts_with("select") {
                // Dashboards refuse SELECT … INTO in their own check, before this one.
                assert_eq!(dq(&my, sql, json!([]), "widget", None).await.unwrap_err().kind, "input", "{sql}");
            }
        }
        assert!(!file.exists());
        let r = q(&my, "select @x is null, @n is null, @@session.sql_select_limit = 18446744073709551615, @@autocommit, @@character_set_client").await.unwrap();
        assert_eq!(r.rows[0], [json!(1), json!(1), json!(1), json!(1), json!("utf8mb4")]);
        // Reading a variable, or assignment syntax inside strings and comments, still runs.
        assert_eq!(one(&my, "select @x").await, Value::Null);
        assert_eq!(q(&my, "select ':=' as a, 'into @x' as b /* @x := 1 */ -- @y := 2\n").await.unwrap().rows[0], [json!(":="), json!("into @x")]);
        my.close().await;

        let pg = open_as("t-leak-pg", "postgres", "loupe", "loupe-dev", 1).await;
        for sql in ["set application_name = 'leak'", "select set_config('application_name', 'leak', false)", "select make_interval(days := 1)"] {
            db::query(&pg, &reg, sql, "q", 10_000, 100, "query", None).await.unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        }
        assert_ne!(one(&pg, "select current_setting('application_name')").await, json!("leak"));
        pg.close().await;
    }

    /// Reads share pooled connections, so nothing they run may leave state on the session that a read-only
    /// transaction's ROLLBACK does not undo: session locks, temporary tables, prepared statements, table locks, killed
    /// sessions. One connection per pool (as an admin, who could do all of it), so a leak shows in the next read.
    /// What is undone with the transaction (PostgreSQL SET, set_config, transaction-level advisory locks) still runs.
    #[tokio::test]
    #[ignore]
    async fn shared_connections_keep_no_session_state() {
        let reg = Registry::default();
        let refused = |r: Res<Exec>, sql: &str| {
            let e = r.map(|_| ()).expect_err(sql);
            assert_eq!(e.kind, "input", "{sql}: {}", e.message);
        };
        let my = open_as("t-state-my", "mysql", "root", "root-dev", 1).await;
        let customers = one(&my, "select count(*) from storefront.customers").await;
        for sql in [
            "select get_lock('loupe_leak', 0)",
            "SELECT IS_FREE_LOCK('a'), GET_LOCK ('loupe_leak', 0)",
            "select 1 /*!50000 , get_lock('loupe_leak', 0) */",
            "do get_lock('loupe_leak', 0)",
            "create temporary table storefront.customers (id int)",
            "lock tables storefront.customers read",
            "handler storefront.customers open",
            "flush tables with read lock",
            "kill 999999",
            "call storefront.nope()",
            "/*!50000 kill 999999 */",
        ] {
            refused(q(&my, sql).await, sql);
            refused(mcp::exec::read(&my, &reg, sql, &[], 100, "m", 10_000).await, sql);
        }
        let r = q(&my, "select is_used_lock('loupe_leak') is null, count(*) from storefront.customers").await.unwrap();
        assert_eq!(r.rows[0], [json!(1), customers]);
        assert_eq!(one(&my, "select release_lock('never_taken') is null").await, json!(1), "reads that only look at locks still run");
        my.close().await;

        let pg = open_as("t-state-pg", "postgres", "postgres", "postgres-dev", 1).await;
        for sql in ["select pg_advisory_lock(4242)", "select pg_try_advisory_lock_shared(4242)", "SELECT x FROM pg_try_advisory_lock(4242, 1) x", "prepare loupe_leak as select 1", "deallocate all", "discard plans", "load 'auto_explain'", "listen loupe_leak"] {
            refused(q(&pg, sql).await, sql);
            refused(mcp::exec::read(&pg, &reg, sql, &[], 100, "m", 10_000).await, sql);
        }
        // Undone with the read's ROLLBACK, so they still run.
        for sql in ["select pg_advisory_xact_lock(4242)", "set application_name = 'leak'", "reset search_path", "select pg_advisory_unlock_all()"] {
            q(&pg, sql).await.unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        }
        assert_eq!(one(&pg, "select count(*) from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()").await, json!(0));
        assert_eq!(one(&pg, "select count(*) from pg_prepared_statements where name = 'loupe_leak'").await, json!(0));
        pg.close().await;
    }

    /// What a read runs that its text does not show (a stored function, called directly or through a view) is checked
    /// on the server after the read's ROLLBACK, in the same round trip: a connection left holding a session lock, a
    /// statement prepared by SQL, or (MySQL) a changed setting is closed rather than reused, and the lock released.
    /// Reads that leave nothing keep their connection. One-connection pools; isolated `state_lab` databases.
    #[tokio::test]
    #[ignore]
    async fn functions_cannot_leave_session_state_on_shared_connections() {
        use sqlx::{Connection, Executor};
        let reg = Registry::default();
        let file = std::env::temp_dir().join("loupe-state-lab.csv");
        let my_root = ConnConfig { id: "t-state-lab-my".into(), name: "lab".into(), engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, user: "root".into(), database: "state_lab".into(), ssl: "prefer".into(), environment: Some("local".into()), ..Default::default() };
        let mut root = sqlx::MySqlConnection::connect_with(&db::my_options(&my_root, "mysql", "root-dev")).await.unwrap();
        for s in [
            "drop database if exists state_lab",
            "create database state_lab",
            "create function state_lab.lk() returns int reads sql data return get_lock('state_lab_x', 0)",
            "create function state_lab.tz() returns int reads sql data begin set session time_zone = '+05:00'; return 1; end",
            "create function state_lab.lim() returns int reads sql data begin set session sql_select_limit = 1; return 1; end",
            "create function state_lab.iso() returns int reads sql data begin set session transaction_isolation = 'READ-UNCOMMITTED'; return 1; end",
            // Undetectable: a user variable. Only a statement that reads it can see it, and a trigger of a table a cell
            // edit changes is one; edits run on connections of their own, so it never reaches them.
            "create function state_lab.setvar() returns int reads sql data begin set @state_bypass = 1; return 1; end",
            "create table state_lab.items (id int primary key, note varchar(20)) engine=InnoDB",
            "insert into state_lab.items values (1, 'orig')",
            "create trigger state_lab.items_bu before update on state_lab.items for each row set new.note = if(@state_bypass is null, new.note, 'tainted')",
            "create view state_lab.v as select state_lab.lk() as l",
        ] {
            root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let my = db::open(&my_root, "state_lab", "root-dev", 1).await.unwrap();
        let my = &my;
        let id = || one(my, "select connection_id()");
        let first = id().await;
        assert_eq!(id().await, first, "a read that leaves nothing keeps its connection");
        let held = || async { sqlx::query_scalar::<_, Option<i64>>("select is_used_lock('state_lab_x')").fetch_one(&mut sqlx::MySqlConnection::connect_with(&db::my_options(&my_root, "mysql", "root-dev")).await.unwrap()).await.unwrap() };
        let mut last = first;
        for (sql, what) in [("select * from v", "a lock taken through a view"), ("select lk()", "a lock"), ("select tz()", "time_zone"), ("select lim()", "sql_select_limit"), ("select iso()", "transaction_isolation")] {
            assert_eq!(q(my, sql).await.unwrap().rows.len(), 1, "{sql}: its result is still returned");
            assert_eq!(held().await, None, "{what}: released");
            let now = id().await;
            assert_ne!(now, last, "{what}: the connection was closed, not reused");
            last = now;
            assert_eq!(q(my, "select @@session.time_zone, @@session.sql_select_limit > 1, (select count(*) from (select 1 union all select 2) two), @@session.transaction_isolation").await.unwrap().rows[0], [json!("+00:00"), json!(1), json!(2), json!("REPEATABLE-READ")], "{what}");
        }
        // Dashboards, agents and exports take the same path.
        dq(my, "select * from v where l = :v", json!([{"name": "v", "kind": "number", "value": "1"}]), "widget", None).await.unwrap();
        assert_eq!(held().await, None, "dashboard");
        mcp::exec::read(my, &reg, "select lk()", &[], 10, "m", 10_000).await.unwrap();
        assert_eq!(held().await, None, "agent");
        export::export(my, &reg, &export::Source::Sql { sql: "select * from v".into() }, export::Format::Csv, true, &file, "e", 10_000, |_, _| {}).await.unwrap();
        assert_eq!(held().await, None, "export");
        // A failed read that took the lock first.
        q(my, "select json_extract(concat('[', lk(), ']x'), '$')").await.unwrap_err();
        assert_eq!(held().await, None, "failed read");
        let now = id().await;
        assert_eq!(id().await, now, "and clean reads keep reusing it");
        // The user variable stays on the shared connection (nothing can see it), yet the cell edit's trigger never does.
        q(my, "select setvar()").await.unwrap();
        assert_eq!(one(my, "select @state_bypass").await.to_string().trim_matches('"'), "1", "undetectable, so it stays");
        let edit: edit::EditRequest = serde_json::from_value(json!({"schema": "state_lab", "table": "items", "key": [{"column": "id", "value": 1}], "column": "note", "original": "orig", "proposed": "edited"})).unwrap();
        let r = serde_json::to_value(edit::apply(my, &reg, &edit, "e").await.unwrap()).unwrap();
        assert_eq!(r["value"], json!("edited"), "the edit ran where the read's variable is not");
        my.close().await;
        root.execute("drop database state_lab").await.unwrap();

        let pg_url = |db: &str| format!("postgres://postgres:postgres-dev@127.0.0.1:55442/{db}?sslmode=require");
        let mut pg_root = sqlx::PgConnection::connect(&pg_url("assessments")).await.unwrap();
        for s in ["drop database if exists state_lab with (force)", "create database state_lab"] {
            pg_root.execute(s).await.unwrap();
        }
        let mut lab = sqlx::PgConnection::connect(&pg_url("state_lab")).await.unwrap();
        for s in [
            "create function lk() returns int language plpgsql as $$begin perform pg_advisory_lock(4343); return 1; end$$",
            "create function pr() returns int language plpgsql as $$begin execute 'prepare state_leak as select 1'; return 1; end$$",
            "create view v as select lk() as l",
        ] {
            lab.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let pg_cfg = ConnConfig { id: "t-state-lab-pg".into(), name: "lab".into(), engine: "postgres".into(), host: "127.0.0.1".into(), port: 55442, user: "postgres".into(), database: "state_lab".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        let pg = db::open(&pg_cfg, "state_lab", "postgres-dev", 1).await.unwrap();
        let pg = &pg;
        let pid = || one(pg, "select pg_backend_pid()");
        // A closed connection's locks go when its backend has exited, a moment after the socket closes.
        let locks = || async {
            let mut c = sqlx::PgConnection::connect(&pg_url("state_lab")).await.unwrap();
            for _ in 0..40 {
                let n = sqlx::query_scalar::<_, i64>("select count(*) from pg_locks where locktype = 'advisory' and objid = 4343").fetch_one(&mut c).await.unwrap();
                if n == 0 {
                    return 0;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            1
        };
        let first = pid().await;
        assert_eq!(pid().await, first);
        let mut last = first;
        for (sql, what) in [("select * from v", "a lock taken through a view"), ("select lk()", "a lock"), ("select pr()", "a prepared statement")] {
            assert_eq!(q(pg, sql).await.unwrap().rows.len(), 1, "{sql}");
            let now = pid().await;
            assert_ne!(now, last, "{what}: the connection was closed, not reused");
            last = now;
            assert_eq!(locks().await, 0, "{what}: released with it");
            assert_eq!(one(pg, "select count(*) from pg_prepared_statements where from_sql").await, json!(0), "{what}");
        }
        dq(pg, "select * from v where l = :v", json!([{"name": "v", "kind": "number", "value": "1"}]), "widget", None).await.unwrap();
        mcp::exec::read(pg, &reg, "select lk()", &[], 10, "m", 10_000).await.unwrap();
        export::export(pg, &reg, &export::Source::Sql { sql: "select * from v".into() }, export::Format::Csv, true, &file, "e", 10_000, |_, _| {}).await.unwrap();
        q(pg, "select (lk()::text || 'x')::int").await.unwrap_err();
        assert_eq!(locks().await, 0, "dashboard, agent, export, failed read");
        let now = pid().await;
        assert_eq!(pid().await, now);
        pg.close().await;
        drop(lab);
        pg_root.execute("drop database state_lab with (force)").await.unwrap();
        let _ = std::fs::remove_file(file);
    }

    /// MySQL fixes a prepared statement's parameter type at its first execution on a connection: a string bound where a
    /// number was bound before is read as a number (`email = 'x'' or ''1''=''1'` became `email = 0`, every row). Values
    /// bound through dashboards and agents, on a one-connection pool so every run reuses the same connection, in every
    /// order of kinds; a failed run leaves no value behind; agents' parameterized UPDATE and DELETE on both engines.
    /// Isolated `bind_lab` databases and a `bind_rw` account, made as admin and dropped.
    #[tokio::test]
    #[ignore]
    async fn bound_values_keep_their_type_on_a_reused_connection() {
        use sqlx::{Connection, Executor};
        let my = open_as("t-bind-my", "mysql", "loupe", "loupe-dev", 1).await;
        let p = |kind: &str, v: Value| json!([{"name": "v", "kind": kind, "value": v}]);
        let count = |r: dash::DashResult| r.rows[0][0].to_string().trim_matches('"').to_string();
        let kinds = [("number", json!("5")), ("text", json!("x' or '1'='1")), ("number", json!("5.5")), ("text", json!(null)), ("number", json!("7")), ("text", json!("5"))];
        for (k, v) in kinds.iter().chain(kinds.iter().rev()) {
            let r = dq(&my, "select count(*) from customers where email = :v", p(k, v.clone()), "widget", None).await.unwrap();
            assert_eq!(count(r), "0", "{k} {v}");
            let r = mcp::exec::read(&my, &Registry::default(), "select count(*) from customers where email = :v", &serde_json::from_value::<Vec<dash::ParamIn>>(p(k, v.clone())).unwrap(), 10, "m", 10_000).await.unwrap();
            assert_eq!(r.rows[0][0].to_string().trim_matches('"'), "0", "agent {k} {v}");
        }
        // The same spot read back exactly, whatever kind came before it: a number as a number, a string as a string.
        for (k, v, test) in [("number", "42", "= 42"), ("text", "abc", "= 'abc'"), ("number", "1.25", "= 1.25"), ("text", "42", "= '42'"), ("number", "9007199254740993", "= 9007199254740993")] {
            let sql = format!("select count(*) from (select 1) one where :v {test} and cast(:v as char) like '{}%'", v.trim_end_matches('5').trim_end_matches(".2"));
            assert_eq!(count(dq(&my, &sql, p(k, json!(v)), "widget", None).await.unwrap()), "1", "{k} {v}");
        }
        // A run that fails after its values were set leaves none of them on the shared connection.
        dq(&my, "select count(*) from customers where email = :v and no_such_column = 1", p("text", json!("secret-value")), "widget", None).await.unwrap_err();
        assert_eq!(q(&my, "select @loupe_p1 is null and @loupe_sql is null").await.unwrap().rows[0][0], json!(1));
        my.close().await;

        // Agents' parameterized writes, numbers and strings in the same spots one after another.
        history_on();
        let my_root = ConnConfig { engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, user: "root".into(), ssl: "prefer".into(), ..Default::default() };
        let mut root = sqlx::MySqlConnection::connect_with(&db::my_options(&my_root, "mysql", "root-dev")).await.unwrap();
        for s in ["drop database if exists bind_lab", "create database bind_lab", "create table bind_lab.t (id int primary key, code varchar(20) not null, n decimal(10,2)) engine=InnoDB", "insert into bind_lab.t values (1, 'a', 1), (2, '5', 2), (3, 'c', 3)", "drop user if exists bind_rw", "create user bind_rw identified by 'bind-rw'", "grant select, insert, update, delete, trigger on bind_lab.* to bind_rw"] {
            root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let pg_url = |db: &str| format!("postgres://postgres:postgres-dev@127.0.0.1:55442/{db}?sslmode=require");
        let mut pg_root = sqlx::PgConnection::connect(&pg_url("assessments")).await.unwrap();
        for s in ["drop database if exists bind_lab with (force)", "drop role if exists bind_rw", "create role bind_rw login password 'bind-rw'", "create database bind_lab owner bind_rw"] {
            pg_root.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let mut pg_lab = sqlx::PgConnection::connect(&pg_url("bind_lab")).await.unwrap();
        for s in ["create table t (id int primary key, code text not null, n numeric(10,2))", "alter table t owner to bind_rw", "insert into t values (1, 'a', 1), (2, '5', 2), (3, 'c', 3)"] {
            pg_lab.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        for engine in ["mysql", "postgres"] {
            let cfg = ConnConfig { id: format!("t-bind-{engine}"), name: "bind".into(), engine: engine.into(), host: "127.0.0.1".into(), port: if engine == "mysql" { 53316 } else { 55442 }, database: "bind_lab".into(), user: "bind_rw".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
            let s = Arc::new(db::open(&cfg, "bind_lab", "bind-rw", 1).await.unwrap());
            let w = |sql: &'static str, params: Value| {
                let (cfg, s) = (cfg.clone(), s.clone());
                async move {
                    let params: Vec<dash::ParamIn> = serde_json::from_value(params).unwrap();
                    mcp::exec::write(&cfg, &s, "bind-rw", &Registry::default(), sql, &params, false, 100, "w", 10_000, || Ok(())).await.unwrap_or_else(|e| panic!("{sql}: {}", e.message)).affected
                }
            };
            let two = |a: (&str, &str), b: (&str, &str)| json!([{"name": "code", "kind": a.0, "value": a.1}, {"name": "id", "kind": b.0, "value": b.1}]);
            assert_eq!(w("update t set code = :code where id = :id", two(("number", "9"), ("number", "1"))).await, 1);
            assert_eq!(w("update t set code = :code where id = :id", two(("text", "x' or '1'='1"), ("number", "3"))).await, 1);
            // A string that looks like an injection, or a number, stays one value in its spot.
            assert_eq!(w("delete from t where code = :code and id >= :id", two(("text", "x' or '1'='1"), ("number", "4"))).await, 0, "{engine}");
            assert_eq!(w("delete from t where code = :code and id >= :id", two(("text", "nope"), ("number", "1"))).await, 0, "{engine}: no row has code 'nope'");
            assert_eq!(w("update t set n = :code where id = :id", two(("number", "2.75"), ("text", "2"))).await, 1);
            let sql = if engine == "mysql" { "select id, code, cast(n as char) from t order by id" } else { "select id, code, n::text from t order by id" };
            let rows = db::execute(&s, &Registry::default(), sql, "r", 10_000, 10, "query").await.unwrap().rows;
            let text = |v: &Value| v.as_str().map_or_else(|| v.to_string(), str::to_string);
            assert_eq!(rows.iter().map(|r| r.iter().map(text).collect::<Vec<_>>().join("|")).collect::<Vec<_>>(), ["1|9|1.00", "2|5|2.75", "3|x' or '1'='1|3.00"], "{engine}");
            s.close().await;
        }
        drop(pg_lab);
        for s in ["drop database bind_lab", "drop user bind_rw"] {
            root.execute(s).await.unwrap();
        }
        for s in ["drop database bind_lab with (force)", "drop role bind_rw"] {
            pg_root.execute(s).await.unwrap();
        }
    }

    /// Agents' exports (execute_query output): every row of a large result streamed to a file only the user can read,
    /// values exact (NULL against empty text, Unicode, integers past 2^53, decimals, JSON), values bound as params, CSV
    /// guarded against formulas, the row and size limits cut at a row, a cancel mid-stream or a refused statement leaves
    /// no file, and an exports folder that is a link is refused.
    #[tokio::test]
    #[ignore]
    async fn agents_export_whole_results_to_files() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("loupe-exports-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("exports");
        let reg = Registry::default();
        let n = 20_000u64;
        for engine in ["postgres", "mysql"] {
            let s = open(engine, "loupe", "loupe-dev").await;
            let base = if engine == "postgres" {
                format!("select g as id, case when g % 3 = 0 then null when g % 3 = 1 then '' else '=SUM(A1) · é ✓' end as label, 9007199254740993 + g as big, (g * 1.5)::numeric(12,2) as amount, '{{\"k\": 1.10}}'::jsonb as doc from generate_series(1, {n}) g")
            } else {
                let d = "(select 0 n union all select 1 union all select 2 union all select 3 union all select 4 union all select 5 union all select 6 union all select 7 union all select 8 union all select 9)";
                let g = format!("(select a.n + 10*b.n + 100*c.n + 1000*d.n + 10000*e.n + 1 as g from {d} a, {d} b, {d} c, {d} d, {d} e) s where g <= {n}");
                format!("select g as id, case when g % 3 = 0 then null when g % 3 = 1 then '' else '=SUM(A1) · é ✓' end as label, 9007199254740993 + g as big, cast(g * 1.5 as decimal(12,2)) as amount, json_object('k', 1.5) as doc from {g}")
            };
            let all = format!("select * from ({base}) t order by id");
            let x = mcp::exec::export(&s, &reg, &all, &[], export::Format::Csv, &dir, &format!("{engine}-full"), 1_000_000, u64::MAX, "x1", 60_000).await.unwrap_or_else(|e| panic!("{engine}: {}", e.message));
            assert_eq!((x.rows, x.cut), (n, None), "{engine}");
            assert_eq!(x.guarded, (1..=n).filter(|g| g % 3 == 2).count() as u64, "{engine}");
            assert_eq!(std::fs::metadata(&x.path).unwrap().permissions().mode() & 0o777, 0o600, "{engine}");
            assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700, "{engine}");
            let text = std::fs::read_to_string(&x.path).unwrap();
            let lines: Vec<&str> = text.lines().collect();
            assert_eq!(lines.len() as u64, n + 1, "{engine}");
            assert_eq!(lines[0], "id,label,big,amount,doc");
            let doc = if engine == "postgres" { r#""{""k"":1.10}""# } else { r#""{""k"":1.5}""# };
            assert_eq!(lines[1..4].to_vec(), [format!(r#"1,"",9007199254740994,1.50,{doc}"#), format!("2,'=SUM(A1) · é ✓,9007199254740995,3.00,{doc}"), format!("3,,9007199254740996,4.50,{doc}")], "{engine}");
            // The preview is what execute_query returns for the same rows.
            let first = mcp::exec::read(&s, &reg, &all, &[], 10, "r", 10_000).await.unwrap();
            assert_eq!(x.preview, first.rows, "{engine}");
            assert_eq!(x.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "label", "big", "amount", "doc"]);

            // JSON Lines, with a bound value: every value keeps its JSON type and digits; nothing is guarded.
            let params: Vec<dash::ParamIn> = serde_json::from_value(json!([{ "name": "max", "kind": "number", "value": "500" }])).unwrap();
            let x = mcp::exec::export(&s, &reg, &format!("select * from ({base}) t where id <= :max order by id"), &params, export::Format::Jsonl, &dir, &format!("{engine}-jsonl"), 1_000_000, u64::MAX, "x2", 60_000).await.unwrap_or_else(|e| panic!("{engine}: {}", e.message));
            assert_eq!((x.rows, x.guarded), (500, 0), "{engine}");
            let text = std::fs::read_to_string(&x.path).unwrap();
            let doc = if engine == "postgres" { r#"{"k":1.10}"# } else { r#"{"k":1.5}"# };
            assert_eq!(text.lines().nth(2).unwrap(), format!(r#"{{"id":3,"label":null,"big":9007199254740996,"amount":4.50,"doc":{doc}}}"#), "{engine}");
            assert_eq!(text.lines().nth(1).unwrap(), format!(r#"{{"id":2,"label":"=SUM(A1) · é ✓","big":9007199254740995,"amount":3.00,"doc":{doc}}}"#), "{engine}");

            // The row and size limits: the file ends at a whole row and says why.
            let x = mcp::exec::export(&s, &reg, &all, &[], export::Format::Csv, &dir, &format!("{engine}-rows"), 1000, u64::MAX, "x3", 60_000).await.unwrap();
            assert_eq!((x.rows, x.cut), (1000, Some("rows")), "{engine}");
            let x = mcp::exec::export(&s, &reg, &all, &[], export::Format::Csv, &dir, &format!("{engine}-bytes"), 1_000_000, 10_000, "x4", 60_000).await.unwrap();
            let text = std::fs::read_to_string(&x.path).unwrap();
            assert!(x.cut == Some("bytes") && x.bytes <= 10_000 && text.len() as u64 == x.bytes && text.ends_with('\n') && x.rows == text.lines().count() as u64 - 1, "{engine}: {} rows, {} bytes", x.rows, x.bytes);

            // Cancelled with rows already written: no file, no partial file.
            let slow = if engine == "postgres" { format!("select id, case when id = 15000 then (select 1 from pg_sleep(5)) end from ({base}) t") } else { format!("select id, if(id = 15000, sleep(5), 0) from ({base}) t") };
            let stop = {
                let reg = reg.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(1500)).await;
                    reg.cancel("x5", "cancelled").await
                })
            };
            let e = mcp::exec::export(&s, &reg, &slow, &[], export::Format::Csv, &dir, &format!("{engine}-cancel"), 1_000_000, u64::MAX, "x5", 60_000).await.err().expect("cancelled");
            assert!(stop.await.unwrap(), "{engine}: the export was running");
            assert_eq!(e.kind, "cancelled", "{engine}: {}", e.message);
            // Not a read: refused before anything is written.
            mcp::exec::export(&s, &reg, "delete from nowhere", &[], export::Format::Csv, &dir, &format!("{engine}-write"), 10, u64::MAX, "x6", 10_000).await.err().expect("refused");
            let names: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).filter(|f| f.starts_with(engine)).collect();
            assert!(!names.iter().any(|f| f.contains("cancel") || f.contains("write") || f.ends_with(".partial")), "{engine}: {names:?}");
            s.close().await;
        }
        // An exports folder that is a link (to anywhere) is never written through.
        let link = root.join("linked");
        std::os::unix::fs::symlink(&dir, &link).unwrap();
        let s = open("postgres", "loupe", "loupe-dev").await;
        let e = mcp::exec::export(&s, &reg, "select 1", &[], export::Format::Csv, &link, "x", 10, u64::MAX, "x7", 10_000).await.err().expect("refused");
        assert!(e.message.contains("not a folder"), "{}", e.message);
        s.close().await;
        std::fs::remove_dir_all(&root).unwrap();
    }
}
