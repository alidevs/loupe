// The tools an agent sees. Every call re-reads the policy and the saved connection, checks the permission, takes a
// concurrency slot, runs within the connection's limits, and lands in AI Activity, whatever its outcome.
use super::{audit, exec, guard, label, now_ms, Mcp, Permission, Running};
use crate::dash::ParamIn;
use crate::export::Format;
use crate::db::{self, Exec, Session};
use crate::error::DbError;
use crate::introspect::{Catalog, TableMeta};
use crate::settings::{self, ConnConfig};
use rmcp::model::{CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation, InitializeResult, ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool, ToolAnnotations};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer, ServerHandler};
use serde_json::{json, Map, Value};
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::Manager;
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct Agent {
    pub m: Mcp,
    pub session_id: String,
    pub client_id: String,
    pub kind: String,
    /// What started the bridge (AgentSession::launcher), kept with each operation in AI Activity.
    pub launcher: String,
}

const INSTRUCTIONS: &str = "Loupe gives this agent access to the databases its user enabled in Loupe (Settings → AI Access). \
Start with list_connections; each shows its configured database (empty when none is configured) and what Loupe last knew of reaching it. Name a connection by its id or its exact name. list_databases names the databases the connection's account can see (visible) and the one currently selected (null when none is: MySQL without a configured database). Visible is not selected: pass database to read one, which changes nothing about the connection; without a selected database, name one or qualify table names. On MySQL a schema is a database: schema and database mean the same. Each connection is read-only or read & write, as the user set it; agents cannot change that. \
Schema: list_tables finds tables by name (search) and columns by name (columns: \"email|national\"); on MySQL allDatabases searches every visible database at once. describe_table takes several tables at once (tables) and a compact form (columnsOnly). Both answer from the schema Loupe read earlier (catalogAgeSeconds); pass refresh after a schema change. \
Send one statement per call. Pass values as params ({name: value}, or [{name, type, value}] for dates and times) and refer to them as :name in the SQL. Results are capped in rows, size and time. \
Whole results: execute_query with output: {format: \"csv\" | \"jsonl\"} streams every row of a read into a new file in Loupe's exports folder and returns its path, row count, columns and a preview; no pagination needed (list_connections says where exports are allowed). \
Handing SQL to the user: open_in_loupe hands a statement or a whole script to Loupe, where it waits without interrupting the user until they open it in a query page to review and run with Loupe's own confirmations; nothing runs and nothing connects by itself. \
Dashboards: list_dashboards and get_dashboard read them. Changing them needs the user's “Allow agents to manage dashboards” (list_connections says manageDashboards); it never lets queries write. \
To build one: preview_dashboard_query a query to see its columns and the recommended visualizations with ready mappings, then create_dashboard with variables and widgets in one call (layout is automatic when x and y are left out). \
Every change names the revision it is based on; a change from an older revision is refused, so read the dashboard again and repeat it. Saving never runs a query.";

/// How long a call waits for a free slot when the agents' concurrency limit is reached, before it is told Busy. Short:
/// it comes on top of the call's own time limit, and the whole call must answer before the client gives up on it.
const SLOT_WAIT: Duration = Duration::from_secs(5);
/// A call from a session that may no longer act (Mcp::current).
const REVOKED: &str = "Permission denied: this agent's Loupe session is no longer valid. The agent was revoked, Loupe MCP was turned off, or the user ended the session. Ask the user to check Loupe → Settings → AI Access; if the session only ended, reconnect the MCP server.";
/// The most tables one describe_table call takes.
const MAX_DESCRIBE: usize = 50;

pub(super) fn schema(props: Value, required: &[&str]) -> Arc<Map<String, Value>> {
    let Value::Object(o) = json!({ "type": "object", "properties": props, "required": required, "additionalProperties": false }) else { unreachable!() };
    Arc::new(o)
}

fn conn_props(extra: Value) -> Value {
    let mut p = json!({
        "connection": { "type": "string", "description": "Connection id from list_connections, or the connection's exact name (case-insensitive)." },
        "database": { "type": "string", "description": "Database to select for this call instead of the configured one (MySQL: the schema); one list_databases names. Required on MySQL connections with no configured database, unless table names are qualified. Changes nothing saved." }
    });
    if let (Value::Object(a), Value::Object(b)) = (&mut p, extra) {
        a.extend(b);
    }
    p
}

fn defs() -> Vec<Tool> {
    let ro = ToolAnnotations::new().read_only(true);
    let refresh = json!({ "type": "boolean", "description": "Read the schema again (after a schema change) instead of answering from the one Loupe read earlier." });
    let schema_arg = json!({ "type": "string", "description": "PostgreSQL: the schema. MySQL: the database (the same as database)." });
    vec![
        Tool::new("list_connections", "Connections the user made available to agents: id, name, engine, configured database (empty when none), environment and permission (read-only or read & write). No credentials. health is what Loupe last knew, never a check made now: when the database last answered an agent, and a later failure to reach it. list_databases shows which databases a connection can see and which is selected.", schema(json!({}), &[])).annotate(ro.clone()),
        Tool::new(
            "list_databases",
            "Databases visible to the connection's account (MySQL: schemas), read from the catalog, each with whether it is a system database and whether it is currently selected; plus configured (the connection's setting, empty when none) and current (what the server reports as selected: the database argument if given, else the configured one; null when none is selected, never a guess). PostgreSQL lists only databases that accept connections and that the account may CONNECT to, and adds the schemas of the current database. Read-only; selects nothing.",
            schema(conn_props(json!({})), &["connection"]),
        )
        .annotate(ro.clone()),
        Tool::new(
            "list_tables",
            "Tables and views, with kind, estimated rows and comment; or, with columns, the columns whose names match, each with its table and type. Narrow with schema and search; long lists are cut. Answers from the schema Loupe read earlier (catalogAgeSeconds says how old); refresh reads it again. MySQL with no database selected, or allDatabases, searches every visible database in one statement.",
            schema(
                conn_props(json!({
                    "schema": schema_arg,
                    "search": { "type": "string", "description": "Case-insensitive part of the table name." },
                    "columns": { "type": "string", "description": "Find columns by name: case-insensitive parts separated by |, e.g. \"email|national_id\"." },
                    "allDatabases": { "type": "boolean", "description": "MySQL: search every database the account can see, not only the selected one." },
                    "refresh": refresh
                })),
                &["connection"],
            ),
        )
        .annotate(ro.clone()),
        Tool::new(
            "describe_table",
            "Tables or views: columns and types, primary key, foreign keys both ways, indexes and constraints. table names one, tables several at once; columnsOnly answers with each table's primary key and columns (\"name type\", \" null\" when nullable) only. Names match exactly, or case-insensitively when that is unique. Answers from the schema Loupe read earlier (catalogAgeSeconds); refresh reads it again.",
            schema(
                conn_props(json!({
                    "schema": schema_arg,
                    "table": { "type": "string" },
                    "tables": { "type": "array", "items": { "type": "string" }, "maxItems": MAX_DESCRIBE, "description": "Several tables at once; each may be schema.table." },
                    "columnsOnly": { "type": "boolean" },
                    "refresh": refresh
                })),
                &["connection"],
            ),
        )
        .annotate(ro.clone()),
        Tool::new(
            "execute_query",
            "Run one SQL statement. Read-only connections run reads only, inside a read-only transaction. Read & write connections also commit INSERT, UPDATE, DELETE and (outside Production) schema changes, one statement per call. A change that fails is rolled back. When the server's answer is lost, the outcome is reported as unknown: check the data before running anything again. MySQL commits schema changes by itself, so a stopped or unanswered one may already be applied. \
Values: write :name in the SQL and pass params, either {name: value} (a string binds as text, a number as a number, true/false as bool) or [{name, type, value}] with type one of text, number, bool, date, timestamp; a value in the map may also be {type, value}. Send exact decimals as strings with type number. Returns columns with types, rows, rows affected, duration, and whether the result was cut. \
output: {format: \"csv\" | \"jsonl\"} streams a read's whole result into a new file in Loupe's exports folder instead of returning rows (Loupe names the file; no path is accepted): returns its path, rows, bytes, columns with types and the first rows. \
CSV: header row, NULL as an empty field, empty text as \"\", text starting with = + - @ prefixed with ' so spreadsheets never run it. JSON Lines: one object per row, numbers, booleans and NULL kept as JSON types, exact decimals as numbers with every digit. \
Needs the user's “Allow agents to export results to files” (and its Production part on Production connections); limited in rows, size and time by Loupe's export limits, which are lower on Production connections; limit lowers the row limit.",
            schema(
                conn_props(json!({
                    "sql": { "type": "string" },
                    "params": {
                        "type": ["object", "array"],
                        "description": "{name: value}, or [{name, type, value}].",
                        "additionalProperties": { "type": ["string", "number", "boolean", "null", "object"] },
                        "items": { "type": "object", "properties": {
                            "name": { "type": "string" },
                            "type": { "type": "string", "enum": ["text", "number", "bool", "date", "timestamp"] },
                            "value": { "type": ["string", "number", "boolean", "null"] }
                        }, "required": ["name", "value"] }
                    },
                    "limit": { "type": "integer", "minimum": 1, "description": "Rows to return at most (never more than the connection's limit). With output: rows to write at most." },
                    "output": {
                        "type": "object",
                        "description": "Write the whole result to a file instead of returning its rows.",
                        "properties": { "format": { "type": "string", "enum": ["csv", "jsonl"] } },
                        "required": ["format"],
                        "additionalProperties": false
                    }
                })),
                &["connection", "sql"],
            ),
        ),
        Tool::new(
            "open_in_loupe",
            "Hand SQL (one statement or a whole script) to Loupe's window, for the user to review and run there. Loupe never switches what the user is working on: the SQL waits, listed above their workspace, until they open it in a query page. Nothing runs, nothing connects, and no permission changes: running it is the user's choice, with Loupe's usual checks and confirmations (a transaction that waits for their Commit where Roll Back can undo the change, Production safeguards). \
The page says the SQL came from this agent and shows the connection and whether it is Production. It runs in `database`, else the connection's configured database (as execute_query). Never replaces an open query; the same SQL sent again is not added twice. Returns whether it is waiting for the user and whether the connection is connected in Loupe.",
            schema(
                conn_props(json!({
                    "sql": { "type": "string" },
                    "title": { "type": "string", "maxLength": 80, "description": "The query page's name, e.g. \"Backfill missing cities\"." }
                })),
                &["connection", "sql"],
            ),
        ),
        Tool::new(
            "explain_query",
            "The plan of one statement without running it. analyze: true runs a read (SELECT, WITH, VALUES, TABLE) in a read-only transaction to measure it, on any environment, and returns actual times, row counts and loops per plan step.",
            schema(conn_props(json!({ "sql": { "type": "string" }, "analyze": { "type": "boolean" } })), &["connection", "sql"]),
        )
        .annotate(ro.clone()),
        Tool::new(
            "sample_rows",
            "A few rows of a table or view, read-only.",
            schema(conn_props(json!({ "schema": schema_arg, "table": { "type": "string" }, "limit": { "type": "integer", "minimum": 1, "maximum": 100 } })), &["connection", "table"]),
        )
        .annotate(ro),
    ]
    .into_iter()
    .chain(super::dashboards::defs())
    .collect()
}

impl ServerHandler for Agent {
    fn get_info(&self) -> ServerConfig {
        InitializeResult::new(ServerCapabilities::builder().enable_tools().build()).with_server_info(Implementation::new("loupe", env!("CARGO_PKG_VERSION"))).with_instructions(INSTRUCTIONS)
    }

    async fn list_tools(&self, _: Option<PaginatedRequestParams>, _: RequestContext<RoleServer>) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(defs()))
    }

    async fn call_tool(&self, req: CallToolRequestParams, ctx: RequestContext<RoleServer>) -> Result<CallToolResponse, ErrorData> {
        let args = req.arguments.unwrap_or_default();
        let out = self.call(&req.name, &args, ctx.ct).await;
        Ok(match out {
            Ok(v) => CallToolResult::structured(v),
            Err(message) => CallToolResult::error(vec![ContentBlock::text(message)]),
        }
        .into())
    }
}

/// What one call did, for AI Activity.
#[derive(Default)]
pub(super) struct Done {
    pub(super) conn: Option<ConnConfig>,
    pub(super) operation: String,
    pub(super) sql: Option<String>,
    pub(super) rows: Option<u64>,
    pub(super) affected: Option<u64>,
    pub(super) status: &'static str,
    /// What a change did, in words (dashboard tools).
    pub(super) message: Option<String>,
}

/// A refusal or failure, with what is known about it for the audit.
pub(super) struct Fail {
    pub(super) message: String,
    pub(super) status: &'static str,
    conn: Option<ConnConfig>,
    operation: String,
    sql: Option<String>,
    /// The database error's kind and code, when the failure is one.
    kind: &'static str,
    code: Option<String>,
    /// The server's own message, without its detail and hint, when the failure is a database error: what AI Activity
    /// keeps of it (see masked_quotes), since the message the agent gets can quote the values the statement held.
    server: Option<String>,
}

impl Fail {
    pub(super) fn new(status: &'static str, message: impl Into<String>) -> Self {
        Fail { message: message.into(), status, conn: None, operation: String::new(), sql: None, kind: "", code: None, server: None }
    }
    pub(super) fn on(mut self, cfg: &ConnConfig) -> Self {
        self.conn = Some(cfg.clone());
        self
    }
    pub(super) fn sql(mut self, op: &str, sql: &str) -> Self {
        self.operation = op.to_string();
        self.sql = Some(sql.to_string());
        self
    }
}

impl From<DbError> for Fail {
    fn from(e: DbError) -> Self {
        // "unknown": a write whose outcome could not be established; the message says to check before running it again.
        let status = match e.kind {
            "cancelled" => "cancelled",
            "unknown" => "unknown",
            _ => "error",
        };
        let server = (e.kind == "db").then(|| e.message.clone());
        let mut message = e.message;
        if let Some(d) = e.detail {
            message.push_str(&format!(" Detail: {d}"));
        }
        if let Some(hint) = e.hint {
            message.push_str(&format!(" Hint: {hint}"));
        }
        if let Some(p) = e.position {
            message.push_str(&format!(" (at character {p})"));
        }
        Fail { kind: e.kind, code: e.code, server, ..Fail::new(status, message) }
    }
}

/// Holds one of the agents' concurrency slots until dropped.
pub(super) struct Slot {
    m: Mcp,
    client: String,
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut s = self.m.slots.lock().unwrap();
        s.0 = s.0.saturating_sub(1);
        if let Some(n) = s.1.get_mut(&self.client) {
            *n = n.saturating_sub(1);
        }
        self.m.freed.notify_waiters();
    }
}

pub(super) fn arg<'a>(args: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    args.get(k).and_then(Value::as_str).filter(|s| !s.trim().is_empty())
}

pub(super) fn need<'a>(args: &'a Map<String, Value>, k: &str) -> Result<&'a str, Fail> {
    arg(args, k).ok_or_else(|| Fail::new("error", format!("{k} is required.")))
}

fn flag(args: &Map<String, Value>, k: &str) -> bool {
    args.get(k).and_then(Value::as_bool).unwrap_or(false)
}

/// The statement's values: a list of {name, type, value}, or a map of name to value (or to {type, value}). A value
/// without a type takes its JSON type: a string is text, never guessed to be a date; dates and times say their type.
fn params(args: &Map<String, Value>) -> Result<Vec<ParamIn>, Fail> {
    match args.get("params") {
        None | Some(Value::Null) => Ok(vec![]),
        Some(Value::Array(list)) => list
            .iter()
            .map(|p| {
                let name = p.get("name").and_then(Value::as_str).ok_or_else(|| Fail::new("error", "Each param needs a name."))?;
                param(name, p.get("value"), p.get("type"))
            })
            .collect(),
        Some(Value::Object(map)) => map
            .iter()
            .map(|(name, v)| match v {
                Value::Object(o) if o.contains_key("value") => param(name, o.get("value"), o.get("type")),
                Value::Object(_) => Err(Fail::new("error", format!("The value of :{name} is an object: pass the value itself, or {{type, value}}."))),
                v => param(name, Some(v), None),
            })
            .collect(),
        Some(_) => Err(Fail::new("error", "params is {name: value} or a list of {name, type, value}.")),
    }
}

fn param(name: &str, value: Option<&Value>, ty: Option<&Value>) -> Result<ParamIn, Fail> {
    let name = name.trim_start_matches(':');
    let text = match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(v @ (Value::Number(_) | Value::Bool(_))) => Some(v.to_string()),
        _ => return Err(Fail::new("error", format!("The value of :{name} is not text, a number or true/false."))),
    };
    let kind = match ty {
        Some(Value::String(t)) => t.clone(),
        Some(Value::Null) | None => match value {
            Some(Value::Number(_)) => "number".into(),
            Some(Value::Bool(_)) => "bool".into(),
            _ => "text".into(),
        },
        Some(_) => return Err(Fail::new("error", format!("The type of :{name} is one of text, number, bool, date, timestamp."))),
    };
    Ok(ParamIn { name: name.to_string(), kind, value: text })
}

pub(super) fn env_label(e: Option<&str>) -> &'static str {
    match e {
        Some("production") => "production",
        Some("staging") => "staging",
        Some("local") => "local",
        _ => "unspecified",
    }
}

fn perm_label(p: Permission) -> &'static str {
    match p {
        Permission::Read => "read-only",
        Permission::Write => "read-write",
        Permission::Off => "off",
    }
}

/// Rows that fit in `budget` bytes of JSON; true when some were left out.
pub(super) fn fit(mut rows: Vec<Vec<Value>>, budget: usize) -> (Vec<Vec<Value>>, bool) {
    let mut used = 0;
    for (i, r) in rows.iter().enumerate() {
        used += serde_json::to_string(r).map_or(0, |s| s.len() + 1);
        if used > budget {
            rows.truncate(i);
            return (rows, true);
        }
    }
    (rows, false)
}

/// "812 B", "4.2 KB", "3.1 MB".
fn size(n: u64) -> String {
    match n {
        0..1024 => format!("{n} B"),
        1024..1_048_576 => format!("{:.1} KB", n as f64 / 1024.0),
        _ => format!("{:.1} MB", n as f64 / 1_048_576.0),
    }
}

/// A connection's name as a file name part: lowercase letters, digits and dashes only, never empty.
fn slug(name: &str) -> String {
    let s: String = name.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let s = s.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-");
    let s: String = s.chars().take(40).collect();
    if s.is_empty() {
        "export".into()
    } else {
        s
    }
}

/// "45 s", "12 min", "3 h".
fn ago(ms: i64) -> String {
    let s = (now_ms() - ms).max(0) / 1000;
    match s {
        0..120 => format!("{s} s"),
        120..7200 => format!("{} min", s / 60),
        _ => format!("{} h", s / 3600),
    }
}

/// MySQL: a schema is a database, so `schema` selects one as `database` does. Both, naming different ones: refused.
/// Returns (database, schema); on MySQL the schema is then always None (the catalog holds the one database).
fn scope<'a>(cfg: &ConnConfig, args: &'a Map<String, Value>) -> Result<(Option<&'a str>, Option<&'a str>), Fail> {
    let (database, schema) = (arg(args, "database"), arg(args, "schema"));
    if cfg.engine != "mysql" {
        return Ok((database, schema));
    }
    match (database, schema) {
        (Some(d), Some(s)) if d != s => Err(Fail::new("error", format!("On MySQL a schema is a database: database {d} and schema {s} disagree. Pass one of them.")).on(cfg)),
        (d, s) => Ok((d.or(s), None)),
    }
}

/// One spelling among `names`: the exact one, else the only one equal ignoring case.
fn spelled<'a>(names: impl Iterator<Item = &'a str> + Clone, want: &str) -> Option<&'a str> {
    if let Some(n) = names.clone().find(|n| *n == want) {
        return Some(n);
    }
    let mut folded = names.filter(|n| n.eq_ignore_ascii_case(want));
    match (folded.next(), folded.next()) {
        (Some(n), None) => Some(n),
        _ => None,
    }
}

/// Lowercase parts of `columns`, "a|b" → [a, b].
fn alternatives(s: &str) -> Vec<String> {
    s.split('|').map(|p| p.trim().to_lowercase()).filter(|p| !p.is_empty()).collect()
}

/// A server's error message for AI Activity: the text inside each '…' or "…" becomes ?, as servers quote the values
/// they failed on (Duplicate entry 'x', invalid input syntax: "x"), unless it is a name `sql` (already masked) uses, as
/// in relation "users" or column 't.emial'. A quote right after a letter or digit is an apostrophe (doesn't).
fn masked_quotes(msg: &str, sql: &str) -> String {
    let names: std::collections::HashSet<&str> = sql.split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$')).filter(|w| !w.is_empty()).collect();
    let b = msg.as_bytes();
    let (mut out, mut at, mut i) = (String::with_capacity(msg.len()), 0, 0);
    while i < b.len() {
        let q = b[i];
        let opens = matches!(q, b'\'' | b'"') && (i == 0 || !b[i - 1].is_ascii_alphanumeric());
        if let Some(j) = opens.then(|| msg[i + 1..].find(q as char)).flatten() {
            let inner = &msg[i + 1..i + 1 + j];
            out.push_str(&msg[at..=i]);
            out.push_str(if !inner.is_empty() && inner.split('.').all(|p| names.contains(p)) { inner } else { "?" });
            // From the closing quote on.
            at = i + 1 + j;
            i = at + 1;
        } else {
            i += 1;
        }
    }
    out.push_str(&msg[at..]);
    out
}

/// A LIKE pattern matching `s` anywhere, with MySQL's default escape.
fn like(s: &str) -> String {
    format!("%{}%", s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"))
}

fn text_param(name: String, value: String) -> ParamIn {
    ParamIn { name, kind: "text".into(), value: Some(value) }
}

impl Agent {
    pub(super) async fn call(&self, tool: &str, args: &Map<String, Value>, ct: CancellationToken) -> Result<Value, String> {
        let (at, t0) = (now_ms(), Instant::now());
        let r = self.dispatch(tool, args, &ct).await;
        let (done, out, server) = match r {
            Ok((v, d)) => (d, Ok(v), None),
            Err(mut f) => {
                if let (Some(c), "connection") = (&f.conn, f.kind) {
                    let said = self.unreachable(c, &f.message);
                    self.m.failed.lock().unwrap().insert(c.id.clone(), (now_ms(), std::mem::replace(&mut f.message, said)));
                }
                let server = f.server.map(|m| (m, f.code));
                (Done { conn: f.conn, operation: f.operation, sql: f.sql, status: f.status, ..Default::default() }, Err(f.message), server)
            }
        };
        let conn = done.conn.as_ref();
        // AI Activity keeps what the agent did, not the values it sent: literals and comments masked (lex::masked), and a
        // database error as the server's message with quoted values masked and its code, never its detail.
        let sql = done.sql.map(|s| crate::lex::masked(conn.map_or("postgres", |c| c.engine.as_str()), &s));
        let message = match (&out, server) {
            (Err(_), Some((m, code))) => Some(format!("{}{}", masked_quotes(&m, sql.as_deref().unwrap_or_default()), code.map(|c| format!(" (code {c})")).unwrap_or_default())),
            (Err(e), None) => Some(e.clone()),
            (Ok(_), _) => done.message,
        };
        self.m
            .record(audit::Entry {
                at,
                client_id: self.client_id.clone(),
                client_name: label(&self.kind).into(),
                launcher: Some(self.launcher.clone()).filter(|l| !l.is_empty()),
                session_id: self.session_id.clone(),
                conn_id: conn.map(|c| c.id.clone()),
                conn_name: conn.map(|c| c.name.clone()),
                environment: conn.and_then(|c| c.environment.clone()),
                tool: tool.to_string(),
                operation: if done.operation.is_empty() { tool.to_string() } else { done.operation },
                sql,
                ms: t0.elapsed().as_millis() as u64,
                rows: done.rows,
                affected: done.affected,
                status: if out.is_ok() { "ok" } else { done.status },
                message,
            })
            .await;
        out
    }

    /// A connection that failed to open or was lost, said with what Loupe knows: where it goes, when the database last
    /// answered an agent (last known, nothing is checked for this), and that the same call fails again until the network
    /// path is back. Loupe never retries by itself: that would only hide an outage.
    fn unreachable(&self, cfg: &ConnConfig, cause: &str) -> String {
        let last = match self.m.last_answered(&cfg.id) {
            Some(t) => format!("It last answered an agent {} ago (last known; not checked since).", ago(t)),
            None => "No agent call has reached it since Loupe started.".into(),
        };
        format!("{} Loupe could not reach {} ({}:{}) for this call. {last} The failure is in reaching the server, not in the statement: the same call fails again until the server is reachable from this Mac (check the VPN, tunnel or network).", cause.trim_end(), cfg.name, cfg.host, cfg.port)
    }

    /// The connection, if agents may see it now: by id, or by its exact name ignoring case when only one connection
    /// agents may see has it (never a partial or fuzzy match). Disabled connections do not exist as far as agents can tell.
    pub(super) fn connection(&self, id: &str) -> Result<(ConnConfig, Permission), Fail> {
        let p = self.m.policy();
        if !p.enabled {
            return Err(Fail::new("blocked", "Loupe MCP is off. The user can turn it on in Loupe → Settings → AI Access."));
        }
        let missing = || Fail::new("blocked", format!("No connection {id} is available to agents. list_connections shows the ones that are."));
        let visible: Vec<ConnConfig> = settings::load(&self.m.dir()).map_err(Fail::from)?.into_iter().filter(|c| p.permission(&c.id) != Permission::Off).collect();
        if let Some(c) = visible.iter().find(|c| c.id == id) {
            return Ok((c.clone(), p.permission(&c.id)));
        }
        let named: Vec<&ConnConfig> = visible.iter().filter(|c| c.name.trim().eq_ignore_ascii_case(id.trim())).collect();
        match named.as_slice() {
            [c] => Ok(((*c).clone(), p.permission(&c.id))),
            [] => Err(missing()),
            many => Err(Fail::new("error", format!("Several connections are named {id}: {}. Pass the id.", many.iter().map(|c| format!("{} ({})", c.name, c.id)).collect::<Vec<_>>().join(", ")))),
        }
    }

    /// A concurrency slot, waiting up to SLOT_WAIT for one when the limits are reached.
    pub(super) async fn slot(&self, cfg: &ConnConfig) -> Result<Slot, Fail> {
        let until = tokio::time::Instant::now() + SLOT_WAIT;
        loop {
            // Registered before looking, so a slot freed in between still wakes this call.
            let freed = self.m.freed.notified();
            tokio::pin!(freed);
            freed.as_mut().enable();
            // A session ended meanwhile (its client revoked, AI Access turned off) wakes its waiting calls: they end here.
            self.current().map_err(|f| f.on(cfg))?;
            {
                let l = self.m.policy().limits;
                let mut s = self.m.slots.lock().unwrap();
                let mine = s.1.get(&self.client_id).copied().unwrap_or(0);
                if s.0 < l.concurrent && mine < l.per_client {
                    s.0 += 1;
                    *s.1.entry(self.client_id.clone()).or_default() += 1;
                    return Ok(Slot { m: self.m.clone(), client: self.client_id.clone() });
                }
                if tokio::time::Instant::now() >= until {
                    return Err(Fail::new("blocked", format!("Busy: {} agent statements are still running ({} for this agent) after waiting {} s. Wait for one to finish and try again.", s.0, mine, SLOT_WAIT.as_secs())).on(cfg));
                }
            }
            let _ = tokio::time::timeout_at(until, freed).await;
        }
    }

    /// This session may act now (Mcp::current). A session whose client is gone is ended here as well.
    pub(super) fn current(&self) -> Result<(), Fail> {
        if self.m.current(&self.session_id, &self.client_id) {
            return Ok(());
        }
        if self.m.sessions.lock().unwrap().contains_key(&self.session_id) && !self.m.policy().clients.iter().any(|c| c.id == self.client_id) {
            let (m, id) = (self.m.clone(), self.session_id.clone());
            tokio::spawn(async move { m.end_session(&id).await });
        }
        Err(Fail::new("blocked", REVOKED))
    }

    /// The agents' session on this connection and database, opened within the connection's time limit. An opening
    /// that takes longer goes on by itself, for the next call. A database is matched exactly, or ignoring case when
    /// that names only one.
    pub(super) async fn session(&self, cfg: &ConnConfig, database: Option<&str>) -> Result<Arc<Session>, Fail> {
        let h = self.m.handle.get().ok_or_else(|| Fail::new("error", "Loupe is still starting. Try again in a few seconds."))?;
        let pw = h.state::<crate::App>().password(&cfg.id, None).map_err(|e| Fail::from(e).on(cfg))?;
        let limit = Duration::from_secs(self.m.policy().limits.for_env(cfg.environment.as_deref()).timeout_s as u64);
        let open = async {
            let database = match database {
                Some(d) => {
                    // Only a database the connection can already see: the name goes into a connection, never into SQL.
                    let base = self.m.pool(cfg, None, &pw).await?;
                    let names: std::collections::BTreeSet<&str> = base.databases.iter().map(String::as_str).chain([base.database.as_str()]).filter(|n| !n.is_empty()).collect();
                    Some(spelled(names.iter().copied(), d).ok_or_else(|| DbError::input(format!("{d} is not a database on this connection. list_databases shows them.")))?.to_string())
                }
                None => None,
            };
            self.m.pool(cfg, database.as_deref(), &pw).await
        };
        match tokio::time::timeout(limit, open).await {
            Ok(r) => r.map_err(|e| Fail::from(e).on(cfg)),
            Err(_) => Err(Fail::new("error", format!("Opening a session on {} took longer than {} s. Loupe goes on opening it, so a later call can use it.", cfg.name, limit.as_secs())).on(cfg)),
        }
    }

    /// Run `work` as a tracked statement: listed as running, cancellable from Loupe or by the agent. An agent that stopped
    /// waiting (it cancelled the call, or its bridge went away and the session ended) gets nothing started, and work it
    /// leaves running is stopped as soon as it reaches the server. Listed first, then authorized again (the session, its
    /// client, the connection's permission): a revocation or a narrower permission either comes before that look and
    /// refuses the statement, or comes after it and finds the statement listed, and stops it.
    #[allow(clippy::too_many_arguments)] // what the running list shows, and the work itself
    pub(super) async fn tracked<T>(&self, cfg: &ConnConfig, tool: &str, op: &str, sql: Option<&str>, write: bool, ct: &CancellationToken, work: impl Future<Output = Result<T, DbError>>, rid: &str) -> Result<T, Fail> {
        let with_sql = |f: Fail| if let Some(s) = sql { f.sql(op, s) } else { f };
        if ct.is_cancelled() {
            return Err(with_sql(Fail::new("cancelled", "The agent stopped waiting for this call, so nothing was started.").on(cfg)));
        }
        let stop = CancellationToken::new();
        self.m.running.lock().unwrap().insert(
            rid.to_string(),
            Running { session_id: self.session_id.clone(), conn_id: cfg.id.clone(), conn_name: cfg.name.clone(), environment: cfg.environment.clone(), tool: tool.into(), operation: op.into(), sql: sql.map(|s| crate::history::redact(s, &cfg.engine).into_owned()), write, started: now_ms(), stop: stop.clone() },
        );
        let p = self.m.policy();
        let now = p.permission(&cfg.id);
        let refused = match self.current() {
            Err(f) => Some(f),
            Ok(()) if !p.enabled || now == Permission::Off || (write && now != Permission::Write) => Some(Fail::new("blocked", format!("Permission denied: agent access to {} changed before the statement ran, so it was not started.", cfg.name))),
            Ok(()) => None,
        };
        if let Some(f) = refused {
            self.m.running.lock().unwrap().remove(rid);
            return Err(with_sql(f.on(cfg)));
        }
        self.m.changed();
        let watch = {
            let (reg, rid, ct) = (self.m.reg.clone(), rid.to_string(), ct.clone());
            tokio::spawn(async move {
                tokio::select! {
                    _ = ct.cancelled() => {}
                    _ = stop.cancelled() => {}
                }
                // The statement is known to the registry only once its connection is open (and an export's plan is made):
                // a cancel before that would be lost, so it is asked again until it lands. Aborted when the work ends.
                while !reg.cancel(&rid, "cancelled").await {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            })
        };
        let out = work.await;
        watch.abort();
        self.m.running.lock().unwrap().remove(rid);
        self.m.changed();
        out.map_err(|e| {
            let mut f = Fail::from(e).on(cfg);
            // Stopped because the user narrowed the permission or revoked the client meanwhile: say so, not just "cancelled".
            let p = self.m.policy();
            let now = p.permission(&cfg.id);
            // A MySQL schema change commits by itself: one that was stopped may have been applied, so it is never said to be rolled back.
            let commits = write && cfg.engine == "mysql" && sql.is_some_and(|s| guard::classify("mysql", s).is_ok_and(|v| v.class == guard::Class::Schema));
            let undone = match (write, commits) {
                (_, true) => ". MySQL commits schema changes by itself, so it may have been applied. Check the schema before running anything again",
                (true, false) => " and rolled back",
                _ => "",
            };
            if f.status == "cancelled" && !self.m.current(&self.session_id, &self.client_id) {
                f.status = "blocked";
                f.message = format!("Permission denied: this agent was revoked, Loupe MCP was turned off or its session ended while the statement ran, so it was stopped{undone}.");
            } else if f.status == "cancelled" && (!p.enabled || now == Permission::Off || (write && now != Permission::Write)) {
                f.status = "blocked";
                f.message = format!("Permission denied: agent access to {} changed while the statement ran, so it was stopped{undone}.", cfg.name);
            }
            with_sql(f)
        })
    }

    async fn dispatch(&self, tool: &str, args: &Map<String, Value>, ct: &CancellationToken) -> Result<(Value, Done), Fail> {
        self.current()?;
        let meta = |cfg: &ConnConfig, op: &str, rows: usize| Done { conn: Some(cfg.clone()), operation: op.into(), rows: Some(rows as u64), status: "ok", ..Default::default() };
        if tool == "list_connections" {
            let p = self.m.policy();
            if !p.enabled {
                return Err(Fail::new("blocked", "Loupe MCP is off. The user can turn it on in Loupe → Settings → AI Access."));
            }
            let list: Vec<Value> = settings::load(&self.m.dir())
                .map_err(Fail::from)?
                .into_iter()
                .filter_map(|c| {
                    let perm = p.permission(&c.id);
                    (perm != Permission::Off).then(|| {
                        let a = super::allowed(perm, &c);
                        let answered = self.m.last_answered(&c.id);
                        // A failure counts only while no answer came after it.
                        let failed = self.m.failed.lock().unwrap().get(&c.id).filter(|(t, _)| answered.is_none_or(|a| *t > a)).cloned();
                        json!({
                            "id": c.id, "name": c.name, "engine": c.engine, "environment": env_label(c.environment.as_deref()),
                            "database": c.database, "permission": perm_label(perm),
                            "writes": a.writes,
                            "schemaChanges": a.schema,
                            "manageDashboards": p.dashboards,
                            "exports": p.exports_on(&c),
                            "health": {
                                "lastAnswerSecondsAgo": answered.map(|t| (now_ms() - t).max(0) / 1000),
                                "lastFailure": failed.map(|(t, m)| json!({ "secondsAgo": (now_ms() - t).max(0) / 1000, "message": m })),
                            },
                        })
                    })
                })
                .collect();
            let n = list.len();
            return Ok((json!({ "connections": list }), Done { operation: "list_connections".into(), rows: Some(n as u64), status: "ok", ..Default::default() }));
        }
        if let Some(r) = self.dashboard_tool(tool, args, ct).await {
            return r;
        }
        let (cfg, perm) = self.connection(need(args, "connection")?)?;
        let env = self.m.policy().limits.for_env(cfg.environment.as_deref());
        let timeout_ms = env.timeout_s as u64 * 1000;
        let refresh = flag(args, "refresh");
        match tool {
            "list_databases" => {
                let s = self.session(&cfg, arg(args, "database")).await?;
                let limit = Duration::from_millis(timeout_ms);
                let l = match tokio::time::timeout(limit, crate::discover::on_session(&s)).await {
                    Ok(r) => r.map_err(|e| Fail::from(e).on(&cfg))?,
                    Err(_) => return Err(Fail::new("error", format!("Listing databases took longer than {} s.", timeout_ms / 1000)).on(&cfg)),
                };
                // PostgreSQL: templates and databases the account cannot open are no use to an agent.
                let list: Vec<Value> = l.databases.iter().filter(|d| d.can_connect && !(cfg.engine == "postgres" && d.system)).map(|d| json!({ "name": d.name, "system": d.system, "current": l.current.as_deref() == Some(d.name.as_str()) })).collect();
                let n = list.len();
                let mut out = json!({ "engine": cfg.engine, "configured": cfg.database, "current": l.current, "databases": list });
                if cfg.engine == "postgres" {
                    let cat = self.catalog(&s, timeout_ms, false).await.map_err(|e| e.on(&cfg))?;
                    out["schemas"] = json!(cat.schemas);
                } else {
                    // Without the global SHOW DATABASES privilege the server lists only databases the account holds privileges on.
                    out["limited"] = json!(l.limited);
                }
                Ok((out, meta(&cfg, "schema", n)))
            }
            "list_tables" => {
                let (database, schema) = scope(&cfg, args)?;
                let search = arg(args, "search").map(str::to_lowercase);
                let columns = arg(args, "columns").map(alternatives).filter(|c| !c.is_empty());
                let max = self.m.policy().limits.max_tables as usize;
                if flag(args, "allDatabases") {
                    if cfg.engine != "mysql" {
                        return Err(Fail::new("error", "allDatabases is for MySQL. A PostgreSQL session reads one database: pass database to read another (list_databases names them).").on(&cfg));
                    }
                    if let Some(d) = database {
                        return Err(Fail::new("error", format!("allDatabases searches every database; database {d} names one. Pass one of them.")).on(&cfg));
                    }
                }
                // MySQL with no database selected, or asked to: every visible database, in one statement.
                if cfg.engine == "mysql" && database.is_none() && (cfg.database.is_empty() || flag(args, "allDatabases")) {
                    return self.everywhere(&cfg, search, columns, max, timeout_ms, ct).await;
                }
                let s = self.session(&cfg, database).await?;
                let cat = self.catalog(&s, timeout_ms, refresh).await.map_err(|e| e.on(&cfg))?;
                let schema = schema.map(|x| in_schema(&cat, x)).transpose().map_err(|e| Fail::new("error", e).on(&cfg))?;
                let tables = cat.tables.iter().filter(|t| schema.is_none_or(|x| t.schema == x) && search.as_ref().is_none_or(|q| t.name.to_lowercase().contains(q)));
                let age = (now_ms() - cat.read_at).max(0) / 1000;
                if let Some(qs) = columns {
                    let all: Vec<Value> = tables
                        .flat_map(|t| t.columns.iter().filter(|c| qs.iter().any(|q| c.name.to_lowercase().contains(q))).map(move |c| json!({ "schema": t.schema, "table": t.name, "column": c.name, "type": c.ty })))
                        .collect();
                    let list: Vec<&Value> = all.iter().take(max).collect();
                    let n = list.len();
                    return Ok((json!({ "columns": list, "total": all.len(), "truncated": all.len() > max, "catalogAgeSeconds": age }), meta(&cfg, "schema", n)));
                }
                let all: Vec<_> = tables.collect();
                let list: Vec<Value> = all.iter().take(max).map(|t| json!({ "schema": t.schema, "name": t.name, "kind": t.kind, "rowsEstimate": t.estimate, "comment": t.comment })).collect();
                let n = list.len();
                Ok((json!({ "tables": list, "total": all.len(), "truncated": all.len() > max, "catalogAgeSeconds": age }), meta(&cfg, "schema", n)))
            }
            "describe_table" => {
                let (database, schema) = scope(&cfg, args)?;
                let many = args.get("tables").and_then(Value::as_array);
                let names: Vec<&str> = match (many, arg(args, "table")) {
                    (Some(list), one) => list.iter().filter_map(Value::as_str).chain(one).collect(),
                    (None, Some(one)) => vec![one],
                    (None, None) => return Err(Fail::new("error", "table (or tables, for several) is required.").on(&cfg)),
                };
                if names.is_empty() || names.len() > MAX_DESCRIBE {
                    return Err(Fail::new("error", format!("tables names 1 to {MAX_DESCRIBE} tables.")).on(&cfg));
                }
                let compact = flag(args, "columnsOnly");
                let s = self.session(&cfg, database).await?;
                let cat = self.catalog(&s, timeout_ms, refresh).await.map_err(|e| e.on(&cfg))?;
                let schema = schema.map(|x| in_schema(&cat, x)).transpose().map_err(|e| Fail::new("error", e).on(&cfg))?;
                let age = (now_ms() - cat.read_at).max(0) / 1000;
                if many.is_none() {
                    // One table: the answer it always was (sizes included), plus the catalog's age.
                    let t = find(&cat, schema, names[0]).map_err(|e| Fail::new("error", e).on(&cfg))?;
                    let mut v = if compact { brief(t) } else { full(&cat, t) };
                    // PostgreSQL catalogs leave sizes out (read per table): read this one's, as describe_table always said it.
                    if !compact && t.size_bytes.is_none() {
                        if let Ok(Some(n)) = s.table_size(&t.schema, &t.name).await {
                            v["sizeBytes"] = json!(n);
                        }
                    }
                    v["catalogAgeSeconds"] = json!(age);
                    return Ok((v, meta(&cfg, "schema", 1)));
                }
                let (mut found, mut missing) = (vec![], vec![]);
                for name in names {
                    match find(&cat, schema, name) {
                        Ok(t) => found.push(if compact { brief(t) } else { full(&cat, t) }),
                        Err(e) => missing.push(json!({ "table": name, "error": e })),
                    }
                }
                let n = found.len();
                Ok((json!({ "tables": found, "notFound": missing, "catalogAgeSeconds": age }), meta(&cfg, "schema", n)))
            }
            "sample_rows" => {
                let (database, schema) = scope(&cfg, args)?;
                let s = self.session(&cfg, database).await?;
                let cat = self.catalog(&s, timeout_ms, false).await.map_err(|e| e.on(&cfg))?;
                let schema = schema.map(|x| in_schema(&cat, x)).transpose().map_err(|e| Fail::new("error", e).on(&cfg))?;
                let t = find(&cat, schema, need(args, "table")?).map_err(|e| Fail::new("error", e).on(&cfg))?;
                let n = args.get("limit").and_then(Value::as_u64).unwrap_or(20).clamp(1, 100).min(env.max_rows as u64) as usize;
                let engine = s.engine();
                let sql = format!("SELECT * FROM {}.{}", db::ident(engine, &t.schema), db::ident(engine, &t.name));
                let _slot = self.slot(&cfg).await?;
                let rid = uuid::Uuid::new_v4().to_string();
                let e = self.tracked(&cfg, tool, "SELECT", Some(&sql), false, ct, exec::read(&s, &self.m.reg, &sql, &[], n, &rid, timeout_ms), &rid).await?;
                let (v, done) = self.result(&cfg, "SELECT", &sql, e, env.max_kb as usize * 1024, false);
                Ok((v, done))
            }
            "explain_query" => {
                let sql = need(args, "sql")?;
                let analyze = flag(args, "analyze");
                let v = guard::classify(&cfg.engine, sql).map_err(|r| Fail::new("blocked", r.message).on(&cfg).sql(&r.op, sql))?;
                if analyze && v.class != guard::Class::Read {
                    return Err(Fail::new("blocked", "analyze runs the statement, so it is only for reads. Leave it off to see the plan of a change.").on(&cfg).sql(&v.op, sql));
                }
                let s = self.session(&cfg, arg(args, "database")).await?;
                let _slot = self.slot(&cfg).await?;
                let rid = uuid::Uuid::new_v4().to_string();
                let op = if analyze { "EXPLAIN ANALYZE" } else { "EXPLAIN" };
                let x = match self.tracked(&cfg, tool, op, Some(sql), false, ct, crate::plan::explain(&s, &self.m.reg, sql, &rid, timeout_ms, analyze, "mcp"), &rid).await {
                    Ok(x) => x,
                    Err(f) => return Err(self.with_schema(&s, sql, f, timeout_ms).await),
                };
                let plan = if x.format == "pg-json" { serde_json::from_str(&x.raw).unwrap_or(Value::String(x.raw.clone())) } else { Value::String(x.raw.clone()) };
                Ok((json!({ "format": x.format, "statement": x.statement, "analyzed": x.analyzed, "durationMs": x.ms, "plan": plan }), Done { conn: Some(cfg.clone()), operation: op.into(), sql: Some(sql.into()), status: "ok", ..Default::default() }))
            }
            "execute_query" => {
                let sql = need(args, "sql")?;
                let v = guard::classify(&cfg.engine, sql).map_err(|r| Fail::new("blocked", r.message).on(&cfg).sql(&r.op, sql))?;
                super::authorize(perm, &cfg, v.class).map_err(|m| Fail::new("blocked", m).on(&cfg).sql(&v.op, sql))?;
                let params = params(args).map_err(|f| f.on(&cfg).sql(&v.op, sql))?;
                if let Some(o) = args.get("output") {
                    return self.export(&cfg, o, sql, &v, &params, args, ct).await;
                }
                let cap = args.get("limit").and_then(Value::as_u64).map_or(env.max_rows as usize, |n| (n as usize).clamp(1, env.max_rows as usize));
                let s = self.session(&cfg, arg(args, "database")).await?;
                let _slot = self.slot(&cfg).await?;
                let rid = uuid::Uuid::new_v4().to_string();
                let r = if v.class == guard::Class::Read {
                    self.tracked(&cfg, tool, &v.op, Some(sql), false, ct, exec::read(&s, &self.m.reg, sql, &params, cap, &rid, timeout_ms), &rid).await
                } else {
                    let h = self.m.handle.get().ok_or_else(|| Fail::new("error", "Loupe is still starting. Try again in a few seconds."))?;
                    let pw = h.state::<crate::App>().password(&cfg.id, None).map_err(|e| Fail::from(e).on(&cfg))?;
                    let (agent, id, class) = (self.clone(), cfg.id.clone(), v.class);
                    // Asked again right before COMMIT: the client, the permission or the saved connection may have changed meanwhile.
                    let allowed = move || agent.may_commit(&id, class);
                    let work = exec::write(&cfg, &s, &pw, &self.m.reg, sql, &params, v.class == guard::Class::Schema, cap, &rid, timeout_ms, allowed);
                    self.tracked(&cfg, tool, &v.op, Some(sql), true, ct, work, &rid).await
                };
                let e = match r {
                    Ok(e) => e,
                    Err(f) => return Err(self.with_schema(&s, sql, f, timeout_ms).await),
                };
                let (out, done) = self.result(&cfg, &v.op, sql, e, env.max_kb as usize * 1024, v.class != guard::Class::Read);
                Ok((out, done))
            }
            "open_in_loupe" => self.open_in_loupe(&cfg, args).await,
            other => Err(Fail::new("error", format!("Unknown tool {other}."))),
        }
    }

    /// The catalog Loupe holds for the session, or read now when it holds none or `refresh` asks for a new one. The
    /// read runs in a task of its own, one at a time per session: past the time limit the call answers, and the read
    /// goes on so the next call is answered from it (introspection is not one statement the registry could stop).
    async fn catalog(&self, s: &Arc<Session>, timeout_ms: u64, refresh: bool) -> Result<Arc<Catalog>, Fail> {
        // MySQL with no database selected has no tables to read: say so rather than return an empty list.
        if s.engine() == "mysql" && s.database.is_empty() {
            return Err(Fail::new("error", "No database is selected on this connection. Pass schema or database (list_databases names them); list_tables with search finds which databases have a table."));
        }
        if !refresh {
            if let Some(c) = s.catalog.read().await.clone() {
                return Ok(c);
            }
        }
        let since = if refresh { now_ms() } else { 0 };
        let read = tokio::spawn({
            let s = s.clone();
            async move { s.catalog_since(since).await }
        });
        match tokio::time::timeout(Duration::from_millis(timeout_ms), read).await {
            Ok(Ok(r)) => r.map_err(Fail::from),
            Ok(Err(e)) => Err(Fail::new("error", e.to_string())),
            Err(_) => Err(Fail::new("error", format!("Reading the schema is taking longer than {} s. Loupe goes on reading it: call again in a moment and the answer comes from what it read.", timeout_ms / 1000))),
        }
    }

    /// An undefined column or table, followed by the columns of the tables the statement names (or tables with a
    /// similar name), from the catalog Loupe holds or reads within a few seconds. Only names the agent can already read.
    async fn with_schema(&self, s: &Arc<Session>, sql: &str, mut f: Fail, timeout_ms: u64) -> Fail {
        let table = match f.code.as_deref() {
            Some("42703" | "1054") => false,
            Some("42P01" | "1146") => true,
            _ => return f,
        };
        let Ok(cat) = self.catalog(s, timeout_ms.min(5_000), false).await else { return f };
        let words: std::collections::HashSet<String> = sql.split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$')).filter(|w| !w.is_empty()).map(str::to_lowercase).collect();
        let named: Vec<String> = cat.tables.iter().filter(|t| words.contains(&t.name.to_lowercase())).take(6).map(|t| format!("{}.{} ({})", t.schema, t.name, t.columns.iter().take(100).map(|c| c.name.as_str()).collect::<Vec<_>>().join(", "))).collect();
        if !named.is_empty() {
            f.message.push_str(&format!(" Columns of the tables it names: {}.", named.join("; ")));
        }
        if table {
            // The missing name, as the server quotes it: relation "x" / Table 'db.x'.
            let missing = f.message.split(['"', '\'']).nth(1).map(|n| n.rsplit('.').next().unwrap_or(n).to_string());
            if let Some(like) = missing.map(|m| similar(&cat, &m)).filter(|l| !l.is_empty()) {
                f.message.push_str(&format!(" Tables with a similar name: {}.", like.join(", ")));
            }
        }
        f
    }

    /// list_tables over every database the MySQL account can see: one information_schema statement.
    async fn everywhere(&self, cfg: &ConnConfig, search: Option<String>, columns: Option<Vec<String>>, max: usize, timeout_ms: u64, ct: &CancellationToken) -> Result<(Value, Done), Fail> {
        let mut params = vec![];
        let mut cond = String::from("TABLE_SCHEMA not in ('information_schema', 'performance_schema', 'mysql', 'sys')");
        if let Some(q) = &search {
            // TABLE_NAME compares as the server stores it (case-sensitive on Linux): folded here, as the search is.
            cond.push_str(" and lower(TABLE_NAME) like :q");
            params.push(text_param("q".into(), like(q)));
        }
        let sql = match &columns {
            Some(qs) => {
                let alts: Vec<String> = qs.iter().enumerate().map(|(i, _)| format!("lower(COLUMN_NAME) like :c{i}")).collect();
                params.extend(qs.iter().enumerate().map(|(i, q)| text_param(format!("c{i}"), like(q))));
                format!("select cast(TABLE_SCHEMA as char), cast(TABLE_NAME as char), cast(COLUMN_NAME as char), cast(COLUMN_TYPE as char) from information_schema.COLUMNS where {cond} and ({}) order by 1, 2, ORDINAL_POSITION", alts.join(" or "))
            }
            // Cast to text: the server sends information_schema names as binary strings.
            None => format!("select cast(TABLE_SCHEMA as char), cast(TABLE_NAME as char), cast(TABLE_TYPE as char), TABLE_ROWS, cast(TABLE_COMMENT as char) from information_schema.TABLES where {cond} order by 1, 2"),
        };
        let s = self.session(cfg, None).await?;
        let _slot = self.slot(cfg).await?;
        let rid = uuid::Uuid::new_v4().to_string();
        let e = self.tracked(cfg, "list_tables", "SELECT", Some(&sql), false, ct, exec::read(&s, &self.m.reg, &sql, &params, max, &rid, timeout_ms), &rid).await?;
        let str_at = |r: &[Value], i: usize| r.get(i).and_then(Value::as_str).unwrap_or_default().to_string();
        let list: Vec<Value> = e
            .rows
            .iter()
            .map(|r| match columns {
                Some(_) => json!({ "schema": str_at(r, 0), "table": str_at(r, 1), "column": str_at(r, 2), "type": str_at(r, 3) }),
                None => json!({ "schema": str_at(r, 0), "name": str_at(r, 1), "kind": if str_at(r, 2) == "VIEW" { "view" } else { "table" }, "rowsEstimate": r.get(3).cloned().unwrap_or(Value::Null), "comment": Some(str_at(r, 4)).filter(|c| !c.is_empty()) }),
            })
            .collect();
        let n = list.len();
        let key = if columns.is_some() { "columns" } else { "tables" };
        let done = Done { conn: Some(cfg.clone()), operation: "schema".into(), sql: Some(sql), rows: Some(n as u64), status: "ok", ..Default::default() };
        // Read now, every database: nothing cached to be stale.
        Ok((json!({ key: list, "total": if e.truncated { Value::Null } else { json!(n) }, "truncated": e.truncated, "allDatabases": true }), done))
    }

    /// execute_query with output: a read's whole result streamed into a new file in Loupe's exports folder.
    #[allow(clippy::too_many_arguments)] // execute_query's checked arguments
    async fn export(&self, cfg: &ConnConfig, output: &Value, sql: &str, v: &guard::Verdict, params: &[ParamIn], args: &Map<String, Value>, ct: &CancellationToken) -> Result<(Value, Done), Fail> {
        let format = match (output.get("format").and_then(Value::as_str), output.as_object().map_or(0, Map::len)) {
            (Some("csv"), 1) => Format::Csv,
            (Some("jsonl"), 1) => Format::Jsonl,
            _ => return Err(Fail::new("error", "output takes only format: \"csv\" or \"jsonl\". Loupe chooses where the file goes.").on(cfg).sql(&v.op, sql)),
        };
        let op = format!("EXPORT {}", format.ext().to_uppercase());
        if v.class != guard::Class::Read {
            return Err(Fail::new("blocked", format!("output writes the rows of a read to a file; {} is not a read. Run it without output.", v.op)).on(cfg).sql(&op, sql));
        }
        let p = self.m.policy();
        if !p.exports_on(cfg) {
            let why = match (p.exports, p.production_exports) {
                (false, _) => "exporting results to files is off".into(),
                (true, true) => format!("exports from Production MySQL connections are not supported ({})", cfg.name),
                (true, false) => format!("{} is a Production connection, and exporting Production results is off", cfg.name),
            };
            // Only where the user can change it: Production MySQL exports have no switch.
            let ask = if p.exports && p.production_exports { "" } else { " The user can allow it in Loupe → Settings → AI Access." };
            return Err(Fail::new("blocked", format!("Permission denied: {why}.{ask} Without output, execute_query returns rows within the connection's limits.")).on(cfg).sql(&op, sql));
        }
        let prod = cfg.environment.as_deref() == Some("production");
        let l = p.limits.export_for(cfg.environment.as_deref());
        let max_rows = args.get("limit").and_then(Value::as_u64).map_or(l.max_rows as u64, |n| n.clamp(1, l.max_rows as u64)) as usize;
        let timeout_ms = l.timeout_s as u64 * 1000;
        let t0 = Instant::now();
        let s = self.session(cfg, arg(args, "database")).await?;
        let _slot = self.slot(cfg).await?;
        let rid = uuid::Uuid::new_v4().to_string();
        let stem = format!("{}-{}-{}", slug(&cfg.name), exec::stamp(), &rid[..8]);
        let dir = self.m.dir().join("exports");
        let work = exec::export(&s, &self.m.reg, sql, params, format, &dir, &stem, max_rows, l.max_mb as u64 * 1024 * 1024, &rid, timeout_ms);
        let x = match self.tracked(cfg, "export", &op, Some(sql), false, ct, work, &rid).await {
            Ok(x) => x,
            Err(mut f) => {
                if f.status == "cancelled" && !self.m.policy().exports_on(cfg) {
                    f.status = "blocked";
                    f.message = format!("Permission denied: exports from {} were turned off while this one ran, so it was stopped and its unfinished file deleted.", cfg.name);
                }
                return Err(self.with_schema(&s, sql, f, timeout_ms).await);
            }
        };
        // The agent stopped waiting (cancelled, or its bridge went away) while the file was finished: nobody learns its
        // path, so it is not kept.
        if ct.is_cancelled() {
            let _ = std::fs::remove_file(&x.path);
            return Err(Fail::new("cancelled", "The agent stopped waiting for this export, so its file was deleted.").on(cfg).sql(&op, sql));
        }
        let name = x.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let cut = match x.cut {
            Some("rows") => Some(format!("The file stops at {} rows, the export row limit: the result has more.", x.rows)),
            Some(_) => Some(format!("The file stops at {}, the export size limit ({} MB): the result has more.", size(x.bytes), l.max_mb)),
            None => None,
        };
        let raise = if prod { format!("Narrow the query: Production exports stop at {} rows, {} MB and {} s.", l.max_rows, l.max_mb, l.timeout_s) } else { "Narrow the query, or ask the user to raise Settings → AI Access → Limits.".into() };
        let mut notes: Vec<String> = cut.iter().map(|c| format!("{c} {raise}")).collect();
        if format == Format::Csv {
            notes.push(format!("NULL is an empty field and empty text is \"\". {} cells starting with = + - @ or a tab got a leading ' so spreadsheets show them as text.", x.guarded));
        }
        notes.push("Loupe deletes exports after 7 days.".into());
        let preview_rows = x.preview.len();
        let (preview, _) = fit(x.preview, p.limits.for_env(cfg.environment.as_deref()).max_kb as usize * 1024);
        let out = json!({
            "output": { "path": x.path, "format": format.ext(), "rows": x.rows, "bytes": x.bytes, "complete": x.cut.is_none(), "cutBy": x.cut },
            "columns": x.columns.iter().map(|c| json!({ "name": c.name, "type": c.ty })).collect::<Vec<_>>(),
            "preview": preview, "previewRows": preview_rows.min(x.rows as usize),
            "durationMs": t0.elapsed().as_millis() as u64,
            "note": notes.join(" "),
        });
        let message = format!("Exported {} row{} ({}) to {name}.{}", x.rows, if x.rows == 1 { "" } else { "s" }, size(x.bytes), cut.map(|c| format!(" {c}")).unwrap_or_default());
        Ok((out, Done { conn: Some(cfg.clone()), operation: op, sql: Some(sql.into()), rows: Some(x.rows), status: "ok", message: Some(message), ..Default::default() }))
    }

    /// open_in_loupe: the SQL is handed to Loupe's window (src/sql/handoff.ts), where it waits, listed above the
    /// workspace, until the user opens it in a query page. Nothing else happens: what the user is working on stays in
    /// front, no statement runs, nothing connects, no permission changes. AI Activity records that it was handed over,
    /// not the SQL itself.
    async fn open_in_loupe(&self, cfg: &ConnConfig, args: &Map<String, Value>) -> Result<(Value, Done), Fail> {
        let sql = args.get("sql").and_then(Value::as_str).filter(|s| !s.trim().is_empty()).ok_or_else(|| Fail::new("error", "sql is required.").on(cfg))?;
        if sql.len() as u64 > crate::export::MAX_SQL_FILE {
            return Err(Fail::new("error", format!("That SQL is {}; Loupe's editor opens at most {}.", size(sql.len() as u64), size(crate::export::MAX_SQL_FILE))).on(cfg));
        }
        let title: Option<String> = arg(args, "title").map(|t| t.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(80).collect()).filter(|t: &String| !t.is_empty());
        let database = arg(args, "database");
        if database.is_some_and(|d| d.len() > 128 || d.chars().any(char::is_control)) {
            return Err(Fail::new("error", "database is not a database name. list_databases names them.").on(cfg));
        }
        // Without one, the connection's own database, as execute_query reads it: never whatever the user's tab shows now.
        let database = database.or_else(|| Some(cfg.database.as_str()).filter(|d| !d.is_empty()));
        // The Dock icon bounces once; the window is never brought forward, shown or focused.
        if let Some(w) = self.m.handle.get().and_then(|h| h.get_webview_window("main")) {
            let _ = w.request_user_attention(Some(tauri::UserAttentionType::Informational));
        }
        // A request the window takes up only after the agent was told it did not answer is dropped, never added late.
        let r = self.m.ask_window("sql-handoff", "open", json!({ "connection": cfg.id, "database": database, "sql": sql, "title": title, "client": label(&self.kind), "expires": now_ms() + 14_000 })).await.map_err(|m| Fail::new("error", m).on(cfg))?;
        let existing = r.get("page").and_then(Value::as_str) == Some("existing");
        let waiting = r.get("waiting").and_then(Value::as_bool).unwrap_or(true);
        let connected = r.get("connected").and_then(Value::as_bool).unwrap_or(false);
        let statements = r.get("statements").and_then(Value::as_u64).unwrap_or(0);
        let name = r.get("title").and_then(Value::as_str).unwrap_or_default().to_string();
        let mut note = String::from(if waiting {
            "Nothing ran. Loupe lists the SQL above the user's workspace without interrupting them; they open it in a query page when ready, then review and run it with Loupe's own confirmations."
        } else {
            "Nothing ran. The same SQL is already open in a Loupe query page for the user to review and run, with Loupe's own confirmations."
        });
        if !connected {
            note.push_str(&format!(" {} is not connected in Loupe; the user connects it first (Loupe does not connect by itself).", cfg.name));
        }
        let out = json!({
            "opened": true, "page": if existing { "existing" } else { "new" }, "waiting": waiting, "title": name,
            "connection": cfg.name, "environment": env_label(cfg.environment.as_deref()), "database": database,
            "statements": statements, "connected": connected, "ran": false, "note": note,
        });
        let message = format!("{} “{name}” ({statements} statement{}, {}){}; nothing ran.", if existing { "Already held" } else { "Handed over" }, if statements == 1 { "" } else { "s" }, size(sql.len() as u64), if waiting { ", waiting for the user to open it" } else { " in a query page" });
        Ok((out, Done { conn: Some(cfg.clone()), operation: "OPEN IN EDITOR".into(), status: "ok", message: Some(message), ..Default::default() }))
    }

    /// A write may commit now: this session may still act, AI Access is on, and the connection (still saved) still
    /// allows the statement's class. Asked right before COMMIT (a MySQL schema change commits by itself, so it is asked before the statement is sent); an Err rolls the write back or keeps it from being sent.
    pub(super) fn may_commit(&self, conn_id: &str, class: guard::Class) -> Result<(), DbError> {
        let saved = settings::load(&self.m.dir());
        let unsent = class == guard::Class::Schema && saved.as_ref().is_ok_and(|all| all.iter().any(|c| c.id == conn_id && c.engine == "mysql"));
        let then = if unsent { "before the statement was sent, so it did not run" } else { "while the statement ran, so it was rolled back" };
        if !self.m.current(&self.session_id, &self.client_id) {
            return Err(DbError::input(format!("Permission denied: this agent was revoked, Loupe MCP was turned off or its session ended {then}.")));
        }
        let p = self.m.policy();
        let cfg = saved?.into_iter().find(|c| c.id == conn_id).ok_or_else(|| DbError::input("Permission denied: the connection was removed."))?;
        if !p.enabled || super::authorize(p.permission(conn_id), &cfg, class).is_err() {
            return Err(DbError::input(format!("Permission denied: what agents may do on this connection changed {then}.")));
        }
        Ok(())
    }

    fn result(&self, cfg: &ConnConfig, op: &str, sql: &str, e: Exec, budget: usize, write: bool) -> (Value, Done) {
        let returned = e.rows.len();
        let (rows, cut) = fit(e.rows, budget);
        let truncated = if e.truncated { Some("rows") } else if cut { Some("size") } else { None };
        let columns: Vec<Value> = e.columns.iter().map(|c| json!({ "name": c.name, "type": c.ty })).collect();
        let affected = (write || e.columns.is_empty()).then_some(e.affected);
        let v = json!({
            "operation": op, "columns": columns, "rows": rows, "rowCount": rows.len(),
            "rowsAffected": affected, "durationMs": e.ms, "truncated": truncated.is_some(), "truncatedBy": truncated,
        });
        (v, Done { conn: Some(cfg.clone()), operation: op.into(), sql: Some(sql.into()), rows: (!e.columns.is_empty()).then_some(returned as u64), affected, status: "ok", ..Default::default() })
    }
}

/// The schema as the catalog spells it (see `spelled`); an unknown one is refused with the ones there are, never
/// answered with an empty list.
fn in_schema<'a>(cat: &'a Catalog, want: &str) -> Result<&'a str, String> {
    spelled(cat.schemas.iter().map(String::as_str), want).ok_or_else(|| {
        let some: Vec<&str> = cat.schemas.iter().take(30).map(String::as_str).collect();
        format!("No schema {want} with tables or views. Schemas: {}{}.", some.join(", "), if cat.schemas.len() > 30 { ", …" } else { "" })
    })
}

/// Up to 8 tables whose name contains `name` or is contained in it, ignoring case.
fn similar(cat: &Catalog, name: &str) -> Vec<String> {
    let n = name.to_lowercase();
    if n.len() < 3 {
        return vec![];
    }
    cat.tables.iter().filter(|t| t.name.to_lowercase() != n && (t.name.to_lowercase().contains(&n) || (t.name.len() >= 3 && n.contains(&t.name.to_lowercase())))).take(8).map(|t| format!("{}.{}", t.schema, t.name)).collect()
}

/// describe_table's full answer for one table.
fn full(cat: &Catalog, t: &TableMeta) -> Value {
    let referenced_by: Vec<Value> = cat
        .tables
        .iter()
        .flat_map(|o| o.foreign_keys.iter().filter(|f| f.ref_schema == t.schema && f.ref_table == t.name).map(move |f| json!({ "schema": o.schema, "table": o.name, "name": f.name, "columns": f.columns, "refColumns": f.ref_columns })))
        .collect();
    let mut v = serde_json::to_value(t).unwrap_or_default();
    v["referencedBy"] = json!(referenced_by);
    v
}

/// describe_table's columnsOnly answer: "name type", " null" when nullable.
fn brief(t: &TableMeta) -> Value {
    let columns: Vec<String> = t.columns.iter().map(|c| format!("{} {}{}", c.name, c.ty, if c.nullable { " null" } else { "" })).collect();
    json!({ "schema": t.schema, "name": t.name, "kind": t.kind, "primaryKey": t.primary_key, "columns": columns })
}

/// A table by name, in the given schema or, without one, the only schema that has it. The exact spelling first; when
/// it matches nothing, the name ignoring case, when that is unique. A name schema.table that matches nothing as
/// written is read as qualified.
fn find<'a>(cat: &'a Catalog, schema: Option<&str>, name: &str) -> Result<&'a TableMeta, String> {
    let pick = |exact: bool| -> Vec<&'a TableMeta> {
        let same = |a: &str, b: &str| if exact { a == b } else { a.eq_ignore_ascii_case(b) };
        cat.tables.iter().filter(|t| same(&t.name, name) && schema.is_none_or(|s| same(&t.schema, s))).collect()
    };
    let mut hits = pick(true);
    if hits.is_empty() {
        hits = pick(false);
    }
    if hits.is_empty() && schema.is_none() {
        if let Some((s, n)) = name.split_once('.') {
            return find(cat, Some(s), n);
        }
    }
    match hits.as_slice() {
        [t] => Ok(t),
        [] => {
            let like = similar(cat, name);
            let hint = if like.is_empty() { "list_tables shows them".to_string() } else { format!("Similar: {}", like.join(", ")) };
            Err(format!("No table or view {}{name}. {hint}.", schema.map(|s| format!("{s}.")).unwrap_or_default()))
        }
        many => Err(format!("{name} matches several tables ({}). Pass schema, or the exact name.", many.iter().map(|t| format!("{}.{}", t.schema, t.name)).collect::<Vec<_>>().join(", "))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::introspect::ColumnMeta;

    fn table(schema: &str, name: &str, cols: &[&str]) -> TableMeta {
        TableMeta {
            schema: schema.into(),
            name: name.into(),
            kind: "table",
            comment: None,
            estimate: None,
            size_bytes: None,
            primary_key: vec![],
            columns: cols.iter().map(|c| ColumnMeta { name: (*c).into(), ty: "text".into(), category: "text", nullable: true, default: None, comment: None, enum_values: None, elem: None }).collect(),
            foreign_keys: vec![],
            indexes: vec![],
            constraints: vec![],
        }
    }

    #[test]
    fn names_resolve_exactly_then_by_unique_case() {
        let cat = Catalog { schemas: vec!["app".into(), "audit".into()], tables: vec![table("app", "crm_customerprofiles", &[]), table("app", "Orders", &[]), table("app", "orders", &[]), table("audit", "events", &[]), table("app", "events", &[])], read_at: 0 };
        // MySQL stores the name in lower case; the agent writes it as the application does.
        assert_eq!(find(&cat, None, "Crm_CustomerProfiles").unwrap().name, "crm_customerprofiles");
        // Two spellings exist: the exact one wins, a third spelling is ambiguous.
        assert_eq!(find(&cat, None, "Orders").unwrap().name, "Orders");
        assert!(find(&cat, None, "ORDERS").unwrap_err().contains("several"));
        // Several schemas: refused without one, found with it, also written qualified and in another case.
        assert!(find(&cat, None, "events").unwrap_err().contains("app.events, audit.events") || find(&cat, None, "events").unwrap_err().contains("audit.events, app.events"));
        assert_eq!(find(&cat, Some("AUDIT"), "events").unwrap().schema, "audit");
        assert_eq!(find(&cat, None, "audit.Events").unwrap().schema, "audit");
        assert!(find(&cat, None, "profiles").unwrap_err().contains("Similar: app.crm_customerprofiles"));
        assert_eq!(in_schema(&cat, "Audit").unwrap(), "audit");
        assert!(in_schema(&cat, "shop-archive").unwrap_err().contains("Schemas: app, audit"));
    }

    #[test]
    fn params_take_a_list_or_a_map_and_keep_explicit_types() {
        let args = |v: Value| serde_json::from_value::<Map<String, Value>>(json!({ "params": v })).unwrap();
        let got = |v: Value| params(&args(v)).map(|ps| ps.into_iter().map(|p| (p.name, p.kind, p.value)).collect::<Vec<_>>()).map_err(|f| f.message);
        let s = |x: &str| Some(x.to_string());
        // A map: each value's JSON type; a string stays text even when it looks like a number or a date.
        let mut m = got(json!({ "e": "a@b.c", "n": 5, "b": true, "z": null, "d": "2026-11-25", "t": { "type": "timestamp", "value": "2026-11-25 10:00:00" } })).unwrap();
        m.sort();
        assert_eq!(m, [("b".into(), "bool".into(), s("true")), ("d".into(), "text".into(), s("2026-11-25")), ("e".into(), "text".into(), s("a@b.c")), ("n".into(), "number".into(), s("5")), ("t".into(), "timestamp".into(), s("2026-11-25 10:00:00")), ("z".into(), "text".into(), None)]);
        // The list, as before: explicit types kept, an untyped number inferred.
        assert_eq!(got(json!([{ "name": ":id", "type": "number", "value": "12.50" }, { "name": "n", "value": 3 }])).unwrap(), [("id".into(), "number".into(), s("12.50")), ("n".into(), "number".into(), s("3"))]);
        assert!(got(json!({ "x": { "nope": 1 } })).is_err());
        assert!(got(json!({ "x": [1, 2] })).is_err());
        assert!(got(json!("e=1")).is_err());
    }

    #[test]
    fn mysql_schema_is_the_database() {
        let my = ConnConfig { engine: "mysql".into(), ..Default::default() };
        let pg = ConnConfig { engine: "postgres".into(), ..Default::default() };
        let args = |v: Value| serde_json::from_value::<Map<String, Value>>(v).unwrap();
        let a = args(json!({ "schema": "shop-archive" }));
        assert_eq!(scope(&my, &a).ok(), Some((Some("shop-archive"), None)));
        assert_eq!(scope(&pg, &a).ok(), Some((None, Some("shop-archive"))));
        assert!(scope(&my, &args(json!({ "schema": "a", "database": "b" }))).is_err());
        assert_eq!(spelled(["Shop", "other"].into_iter(), "shop"), Some("Shop"));
        assert_eq!(spelled(["Shop", "shop"].into_iter(), "SHOP"), None);
        assert_eq!(alternatives(" National | email ||"), ["national", "email"]);
        assert_eq!(like("national_id%"), "%national\\_id\\%%");
    }

    /// Values passed as a map bind with their JSON type, and keep it on a reused MySQL connection: MySQL fixes a
    /// prepared statement's parameter type at its first execution there, so a string sent where a number went before
    /// must still arrive as a string. A one-connection pool, every kind after every other. Against the dev databases
    /// (`docker compose -f dev/docker-compose.yml up -d`); run with `cargo test mcp::tools -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn map_params_keep_their_type_on_a_reused_mysql_connection() {
        let cfg = ConnConfig { id: "t-map-my".into(), name: "t".into(), engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, database: "storefront".into(), user: "loupe".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        let s = crate::db::open_as(&cfg, "storefront", "loupe-dev", 1, true).await.unwrap();
        let reg = crate::db::Registry::default();
        let bind = |v: Value| params(&serde_json::from_value::<Map<String, Value>>(json!({ "params": { "v": v } })).unwrap()).map_err(|f| f.message).unwrap();
        let one = |r: Exec| r.rows[0][0].as_str().map_or_else(|| r.rows[0][0].to_string(), str::to_string);
        let kinds = [(json!(5), "INTEGER"), (json!("x' or '1'='1"), "STRING"), (json!(5.5), "DECIMAL"), (json!(null), "NULL"), (json!(true), "INTEGER"), (json!("5"), "STRING"), (json!(7), "INTEGER"), (json!({ "type": "text", "value": "7" }), "STRING")];
        for (v, want) in kinds.iter().chain(kinds.iter().rev()) {
            let r = exec::read(&s, &reg, "select cast(json_type(json_extract(json_array(:v), '$[0]')) as char)", &bind(v.clone()), 10, "m", 10_000).await.unwrap();
            assert_eq!(one(r), *want, "{v}");
            // A string that looks like an injection is one value: no customer has it as an email.
            let r = exec::read(&s, &reg, "select count(*) from customers where email = :v", &bind(v.clone()), 10, "m", 10_000).await.unwrap();
            assert_eq!(one(r), "0", "{v}");
        }
        s.close().await;
    }

    /// AI Activity keeps which statement an agent sent and what came of it, never the values in it: literals, numbers
    /// and comments are masked in the SQL, and a server's error keeps the names it quotes but not the values.
    #[tokio::test]
    async fn activity_never_keeps_the_values_an_agent_sent() {
        let dir = std::env::temp_dir().join(format!("loupe-audit-{}", uuid::Uuid::new_v4()));
        let m = Mcp::default();
        *m.dir.lock().unwrap() = dir.clone();
        settings::store(&dir, &[ConnConfig { id: "c".into(), name: "Shop".into(), engine: "postgres".into(), environment: Some("local".into()), ..Default::default() }]).unwrap();
        m.save(|p| {
            p.enabled = true;
            p.permissions.insert("c".into(), Permission::Read);
            p.clients.push(super::super::Client { id: "k".into(), kind: "omp".into(), created_at: 1 });
        })
        .unwrap();
        let _ = m.audit.set(audit::open(&dir).await.unwrap());
        let agent = super::super::test_session(&m, "k", "/opt/homebrew/bin/omp");
        let args = json!({ "connection": "Shop", "sql": "/* token sk-live-123 */ update users set password = 'hunter2' where national_id = 1098765432 and email = $1", "params": { "e": "a@b.sa" } });
        let out = agent.call("execute_query", args.as_object().unwrap(), CancellationToken::new()).await;
        assert!(out.unwrap_err().contains("read-only"), "refused, and recorded");
        let rows = audit::list(m.audit.get().unwrap(), &audit::Query::default()).await.unwrap();
        let a = &rows[0];
        assert_eq!(a.sql.as_deref(), Some("/* … */ update users set password = ? where national_id = ? and email = $1"));
        assert_eq!((a.status.as_str(), a.operation.as_str(), a.tool.as_str(), a.conn_name.as_deref(), a.client_name.as_str()), ("blocked", "UPDATE", "execute_query", Some("Shop"), "OMP"));
        assert_eq!(a.launcher.as_deref(), Some("/opt/homebrew/bin/omp"), "what started the bridge is kept with the operation");
        let kept = format!("{:?} {:?}", a.sql, a.message);
        for secret in ["sk-live", "hunter2", "1098765432", "a@b.sa"] {
            assert!(!kept.contains(secret), "{secret} in {kept}");
        }

        // Server errors: the values they quote are masked, the names the statement uses are kept, the detail is dropped.
        let my = crate::lex::masked("mysql", "insert into users (email) values ('a@b.sa')");
        assert_eq!(masked_quotes("Duplicate entry 'a@b.sa' for key 'users.email'", &my), "Duplicate entry '?' for key 'users.email'");
        assert_eq!(masked_quotes("Table 'shop.userz' doesn't exist", &crate::lex::masked("mysql", "select * from shop.userz")), "Table 'shop.userz' doesn't exist");
        let pg = crate::lex::masked("postgres", "select * from t where id = '1098765432x'");
        assert_eq!(masked_quotes("invalid input syntax for type integer: \"1098765432x\"", &pg), "invalid input syntax for type integer: \"?\"");
        let f = Fail::from(DbError { kind: "db", message: "duplicate key value violates unique constraint \"users_email_key\"".into(), code: Some("23505".into()), position: None, detail: Some("Key (email)=(a@b.sa) already exists.".into()), hint: None });
        assert!(f.message.contains("a@b.sa"), "the agent still gets the whole error");
        assert_eq!(f.server.as_deref(), Some("duplicate key value violates unique constraint \"users_email_key\""));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    async fn export_as(agent: &Agent, s: &Session, dir: &std::path::Path, sql: &str, rows: usize, bytes: u64, ct: &CancellationToken) -> Result<exec::Exported, (&'static str, String)> {
        let cfg = ConnConfig { id: "t-exp".into(), name: "t".into(), engine: "postgres".into(), ..Default::default() };
        let rid = uuid::Uuid::new_v4().to_string();
        let work = exec::export(s, &agent.m.reg, sql, &[], Format::Csv, dir, &rid[..8], rows, bytes, &rid, 60_000);
        agent.tracked(&cfg, "export", "EXPORT CSV", Some(sql), false, ct, work, &rid).await.map_err(|f| (f.status, f.message))
    }

    /// An agent that goes away mid-export (OMP cancels the call, or its bridge closes and Loupe ends the session, whose
    /// token every call's token descends from, as in rmcp) leaves nothing running on the server and no file, even when
    /// it goes before the statement reached the server; a result larger than the limits is cut at a row within them.
    /// Against the dev Postgres (`docker compose -f dev/docker-compose.yml up -d`); `cargo test mcp::tools -- --ignored`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore]
    async fn abandoned_and_oversized_exports_leave_nothing_behind() {
        let cfg = ConnConfig { id: "t-exp".into(), name: "t".into(), engine: "postgres".into(), host: "127.0.0.1".into(), port: 55442, database: "assessments".into(), user: "loupe".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        let s = Arc::new(crate::db::open_as(&cfg, "assessments", "loupe-dev", 4, true).await.unwrap());
        // AI access on, Read-only on the connection: what an agent exporting has.
        let m = Mcp::default();
        let home = std::env::temp_dir().join(format!("loupe-home-{}", uuid::Uuid::new_v4()));
        *m.dir.lock().unwrap() = home.clone();
        m.save(|p| {
            p.enabled = true;
            p.permissions.insert(cfg.id.clone(), Permission::Read);
            p.clients.push(super::super::Client { id: "c".into(), kind: "omp".into(), created_at: 1 });
        })
        .unwrap();
        let agent = super::super::test_session(&m, "c", "");
        let dir = std::env::temp_dir().join(format!("loupe-exp-{}", uuid::Uuid::new_v4()));
        let files = || std::fs::read_dir(&dir).map(|d| d.count()).unwrap_or(0);
        // generate_series in the select list streams (in FROM it would first be written whole to a temporary file).
        let huge = "select g, repeat('x', 200) from (select generate_series(1, 200000000) as g) s";
        // Whether the huge statement is still on the server (the pattern is split, so this statement does not match itself).
        let on_server = || async {
            let e = exec::read(&s, &db::Registry::default(), "select count(*) from pg_stat_activity where state = 'active' and query like '%' || 'generate_series(1, ' || '200000000)%'", &[], 1, "probe", 5_000).await.unwrap();
            e.rows[0][0].as_i64().unwrap_or_else(|| e.rows[0][0].as_str().unwrap().parse().unwrap())
        };
        // Another run's leftovers (a test process killed mid-export) are not this run's.
        let already = on_server().await;

        // The session ended before the call got its turn: nothing starts.
        let session = CancellationToken::new();
        session.cancel();
        assert_eq!(export_as(&agent, &s, &dir, huge, 1_000_000_000, 1 << 40, &session.child_token()).await.map(|x| x.rows).unwrap_err().0, "cancelled");
        assert_eq!(files(), 0);

        // Gone at once, while the statement is still on its way to the server, then part-way through the stream.
        for wait in [0, 5, 700] {
            let session = CancellationToken::new();
            let call = session.child_token();
            let t0 = std::time::Instant::now();
            let h = tokio::spawn({
                let (agent, s, dir) = (agent.clone(), s.clone(), dir.clone());
                async move { export_as(&agent, &s, &dir, huge, 1_000_000_000, 1 << 40, &call).await.map(|x| x.rows) }
            });
            tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
            session.cancel();
            let r = tokio::time::timeout(std::time::Duration::from_secs(10), h).await.expect("stopped within seconds").unwrap();
            assert_eq!(r.unwrap_err().0, "cancelled", "after {wait} ms");
            println!("abandoned after {wait} ms: stopped in {} ms", t0.elapsed().as_millis());
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            assert_eq!((files(), on_server().await), (0, already), "after {wait} ms: no file, nothing running");
        }

        // The server ends the export part-way (as its own bounds do when they fire): an error, never a finished file. Ended
        // while it builds the FETCH's result (1M rows of 1 KB), from a session of its own (the export's holds its own
        // session's reads), as soon as it is seen running.
        let k = crate::db::open_as(&cfg, "assessments", "loupe-dev", 1, true).await.unwrap();
        let h = tokio::spawn({
            let (agent, s, dir) = (agent.clone(), s.clone(), dir.clone());
            async move { export_as(&agent, &s, &dir, &huge.replace("200)", "1000)"), 1_000_000, 1 << 40, &CancellationToken::new()).await.map(|x| x.rows) }
        });
        let mut killed = 0;
        while killed == 0 && !h.is_finished() {
            killed = exec::read(&k, &db::Registry::default(), "select pg_terminate_backend(pid) from pg_stat_activity where usename = current_user and pid <> pg_backend_pid() and state = 'active' and query like '%' || 'generate_series(1, ' || '200000000)%'", &[], 5, "kill", 5_000).await.unwrap().rows.len();
        }
        k.close().await;
        assert_eq!(killed, 1, "the export's statement was seen running");
        let (status, message) = match h.await.unwrap() {
            Ok(n) => panic!("reported as finished, {n} rows, after the server ended it"),
            Err(e) => e,
        };
        assert_eq!(status, "error", "{message}");
        assert_eq!(files(), 0, "no file from an export the server ended: {message}");
        println!("server ended the export: {message}");

        // Oversized: cut at the size limit, and at the row limit, never past either.
        let wide = "select g, repeat('x', 200) from generate_series(1, 100000) g";
        let x = export_as(&agent, &s, &dir, wide, 1_000_000, 1 << 20, &CancellationToken::new()).await.unwrap();
        assert_eq!(x.cut, Some("bytes"));
        assert!(x.bytes <= 1 << 20 && std::fs::metadata(&x.path).unwrap().len() == x.bytes, "{} bytes", x.bytes);
        let y = export_as(&agent, &s, &dir, wide, 1_000, 1 << 30, &CancellationToken::new()).await.unwrap();
        assert_eq!((y.cut, y.rows), (Some("rows"), 1_000));
        assert_eq!(files(), 2, "only the two finished exports, no partial file");
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_dir_all(&home).unwrap();
        s.close().await;
    }

    /// GHSA-3qqj-cvwm-pxxm: revoking a client while its statements are on the server stops them there: the read ends,
    /// the write rolls back (nothing is committed). Against the dev Postgres (`docker compose -f dev/docker-compose.yml
    /// up -d`); `cargo test mcp::tools -- --ignored`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore]
    async fn a_revocation_stops_statements_already_on_the_server() {
        use sqlx::{Connection, Executor};
        let cfg = ConnConfig { id: "t-revoke".into(), name: "t".into(), engine: "postgres".into(), host: "127.0.0.1".into(), port: 55442, database: "assessments".into(), user: "loupe".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        let admin_cfg = ConnConfig { user: "postgres".into(), ..cfg.clone() };
        let mut admin = sqlx::PgConnection::connect_with(&db::pg_options(&admin_cfg, "assessments", "postgres-dev")).await.unwrap();
        admin.execute("begin read write; drop table if exists loupe_revoke_lab; create table loupe_revoke_lab (x int); grant select, insert on loupe_revoke_lab to loupe; commit").await.unwrap();
        let home = std::env::temp_dir().join(format!("loupe-revoke-{}", uuid::Uuid::new_v4()));
        let m = Mcp::default();
        *m.dir.lock().unwrap() = home.clone();
        settings::store(&home, std::slice::from_ref(&cfg)).unwrap();
        m.session_writes.lock().unwrap().insert(cfg.id.clone());
        m.save(|p| {
            p.enabled = true;
            p.permissions.insert(cfg.id.clone(), Permission::Write);
            p.clients.extend([super::super::Client { id: "r".into(), kind: "omp".into(), created_at: 1 }, super::super::Client { id: "w".into(), kind: "omp".into(), created_at: 1 }]);
        })
        .unwrap();
        let s = Arc::new(crate::db::open_as(&cfg, "assessments", "loupe-dev", 2, true).await.unwrap());
        // The agent's statements sleeping on the server (the dev database runs nothing else as loupe that sleeps).
        async fn sleeping(admin: &mut sqlx::PgConnection) -> i64 {
            sqlx::query_scalar("select count(*) from pg_stat_activity where usename = 'loupe' and wait_event = 'PgSleep'").fetch_one(admin).await.unwrap()
        }

        let reader = super::super::test_session(&m, "r", "");
        let rid = uuid::Uuid::new_v4().to_string();
        let read = tokio::spawn({
            let (agent, cfg, s, rid) = (reader.clone(), cfg.clone(), s.clone(), rid.clone());
            async move {
                let work = exec::read(&s, &agent.m.reg, "select pg_sleep(30)", &[], 1, &rid, 60_000);
                agent.tracked(&cfg, "execute_query", "SELECT", Some("select pg_sleep(30)"), false, &CancellationToken::new(), work, &rid).await.map(|_| ()).map_err(|f| (f.status, f.message))
            }
        });
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert_eq!(sleeping(&mut admin).await, 1, "the read is on the server");
        super::super::clients::forget(&m, "r").await.unwrap();
        let (status, message) = tokio::time::timeout(Duration::from_secs(10), read).await.expect("stopped within seconds").unwrap().unwrap_err();
        assert_eq!(status, "blocked", "{message}");
        assert!(message.contains("revoked"), "{message}");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(sleeping(&mut admin).await, 0, "nothing left running");

        let writer = super::super::test_session(&m, "w", "");
        let rid = uuid::Uuid::new_v4().to_string();
        let write = tokio::spawn({
            let (agent, cfg, s, rid) = (writer.clone(), cfg.clone(), s.clone(), rid.clone());
            async move {
                let check = agent.clone();
                let work = exec::write(&cfg, &s, "loupe-dev", &agent.m.reg, "insert into loupe_revoke_lab select 7 from pg_sleep(30)", &[], false, 10, &rid, 60_000, move || check.may_commit("t-revoke", guard::Class::Write));
                agent.tracked(&cfg, "execute_query", "INSERT", Some("insert"), true, &CancellationToken::new(), work, &rid).await.map(|_| ()).map_err(|f| (f.status, f.message))
            }
        });
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert_eq!(sleeping(&mut admin).await, 1, "the write is on the server");
        super::super::clients::forget(&m, "w").await.unwrap();
        let (status, message) = tokio::time::timeout(Duration::from_secs(10), write).await.expect("stopped within seconds").unwrap().unwrap_err();
        assert_eq!(status, "blocked", "{message}");
        assert!(message.contains("rolled back"), "{message}");
        let rows: i64 = sqlx::query_scalar("select count(*) from loupe_revoke_lab").fetch_one(&mut admin).await.unwrap();
        assert_eq!(rows, 0, "nothing committed");
        admin.execute("begin read write; drop table loupe_revoke_lab; commit").await.unwrap();
        s.close().await;
        std::fs::remove_dir_all(&home).unwrap();
    }

    /// An agent's MySQL write with Read & write: committed on a table Roll Back can undo; refused before it runs on a
    /// table without transactions or with a trigger (nothing changed, and the agent is told to hand it to the user);
    /// rolled back once the connection is Read-only again. Against the dev MySQL (`docker compose -f
    /// dev/docker-compose.yml up -d`); `cargo test mcp::tools -- --ignored`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore]
    async fn agent_writes_commit_only_where_roll_back_can_undo_them() {
        use sqlx::{Connection, Executor};
        let root = ConnConfig { engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, user: "root".into(), ssl: "prefer".into(), ..Default::default() };
        let mut admin = sqlx::MySqlConnection::connect_with(&db::my_options(&root, "mysql", "root-dev")).await.unwrap();
        for s in [
            "drop database if exists agent_write_lab",
            "drop user if exists agent_rw",
            "create database agent_write_lab",
            "create user agent_rw identified by 'agent-rw'",
            "grant all on agent_write_lab.* to agent_rw",
            "create table agent_write_lab.t (id int primary key) engine=InnoDB",
            "create table agent_write_lab.m (id int primary key) engine=MyISAM",
            "create table agent_write_lab.g (id int primary key) engine=InnoDB",
            "create table agent_write_lab.log (id int) engine=MyISAM",
            "create trigger agent_write_lab.g_ai after insert on agent_write_lab.g for each row insert into agent_write_lab.log values (new.id)",
        ] {
            admin.execute(s).await.unwrap_or_else(|e| panic!("{s}: {e}"));
        }
        let cfg = ConnConfig { id: "t-agent-w".into(), name: "t".into(), engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, database: "agent_write_lab".into(), user: "agent_rw".into(), ssl: "prefer".into(), environment: Some("local".into()), ..Default::default() };
        let home = std::env::temp_dir().join(format!("loupe-agent-w-{}", uuid::Uuid::new_v4()));
        let m = Mcp::default();
        *m.dir.lock().unwrap() = home.clone();
        settings::store(&home, std::slice::from_ref(&cfg)).unwrap();
        m.session_writes.lock().unwrap().insert(cfg.id.clone());
        m.save(|p| {
            p.enabled = true;
            p.permissions.insert(cfg.id.clone(), Permission::Write);
            p.clients.push(super::super::Client { id: "w".into(), kind: "omp".into(), created_at: 1 });
        })
        .unwrap();
        let s = Arc::new(crate::db::open_as(&cfg, "agent_write_lab", "agent-rw", 2, true).await.unwrap());
        let agent = super::super::test_session(&m, "w", "");
        let write = |sql: &'static str| {
            let (agent, cfg, s) = (agent.clone(), cfg.clone(), s.clone());
            async move {
                let rid = uuid::Uuid::new_v4().to_string();
                let check = agent.clone();
                let work = exec::write(&cfg, &s, "agent-rw", &agent.m.reg, sql, &[], false, 10, &rid, 30_000, move || check.may_commit("t-agent-w", guard::Class::Write));
                agent.tracked(&cfg, "execute_query", "INSERT", Some(sql), true, &CancellationToken::new(), work, &rid).await.map(|e| e.affected).map_err(|f| (f.status, f.message))
            }
        };
        async fn count(admin: &mut sqlx::MySqlConnection, table: &str) -> i64 {
            sqlx::query_scalar(&format!("select count(*) from agent_write_lab.{table}")).fetch_one(admin).await.unwrap()
        }

        assert_eq!(write("insert into t values (1)").await, Ok(1));
        assert_eq!(count(&mut admin, "t").await, 1, "committed");
        for (sql, why) in [("insert into m values (1)", "uses the MyISAM engine"), ("insert into g values (1)", "has the trigger g_ai")] {
            let (_, message) = write(sql).await.unwrap_err();
            assert!(message.starts_with("Not run:") && message.contains(why) && message.contains("Ask the user to run it in Loupe"), "{sql}: {message}");
        }
        assert_eq!((count(&mut admin, "m").await, count(&mut admin, "g").await, count(&mut admin, "log").await), (0, 0, 0), "nothing ran");

        // Read-only again: the write is not committed.
        m.save(|p| {
            p.permissions.insert(cfg.id.clone(), Permission::Read);
        })
        .unwrap();
        let (_, message) = write("insert into t values (2)").await.unwrap_err();
        assert!(message.contains("Permission denied") || message.contains("rolled back"), "{message}");
        assert_eq!(count(&mut admin, "t").await, 1, "nothing more committed");

        s.close().await;
        for s in ["drop database agent_write_lab", "drop user agent_rw"] {
            admin.execute(s).await.unwrap();
        }
        std::fs::remove_dir_all(&home).unwrap();
    }
}
