// Loupe MCP: coding agents reach the databases Loupe already knows, through Loupe, while Loupe runs.
//
// An agent starts the bridge (this same executable, `loupe mcp --client <id>`), which connects to a Unix socket in
// Loupe's app data directory and forwards MCP's stdio messages over it. Loupe checks the peer (same user, same
// executable), the client's Keychain secret and the process that launched the bridge, then serves the tools in
// tools.rs. The bridge never opens a database connection, and nothing listens on the network. What each connection
// allows is the AI permission below, kept in `mcp.json`, read again for every operation, never changeable over MCP.
pub mod audit;
mod auth;
pub mod clients;
pub(crate) mod exec;
pub mod guard;
mod dashboards;
mod server;
mod tools;

use crate::db::{Registry, Session};
use crate::error::{DbError, Res};
use crate::settings::{self, ConnConfig};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{Emitter, Manager};
use tokio_util::sync::CancellationToken;

pub use server::bridge;

/// What agents may do on one connection. Absent from the file: Off.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Permission {
    #[default]
    Off,
    Read,
    Write,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EnvLimits {
    pub timeout_s: u32,
    pub max_rows: u32,
    pub max_kb: u32,
}

/// execute_query with `output`: a whole result streamed into a file.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportLimits {
    /// The whole export, from its first statement to the file's last byte.
    pub timeout_s: u32,
    pub max_rows: u32,
    pub max_mb: u32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Limits {
    pub standard: EnvLimits,
    pub production: EnvLimits,
    /// Agent statements running at once, across every agent.
    pub concurrent: u32,
    /// Agent statements running at once for one client.
    pub per_client: u32,
    /// The most tables and views one list_tables answer names.
    pub max_tables: u32,
    /// Exports to files, on every connection that allows them but Production.
    pub export: ExportLimits,
    /// Exports from Production connections: never above PRODUCTION_EXPORT, whatever mcp.json says (it can only lower them).
    pub production_export: ExportLimits,
}

/// The most a Production export may take. Fixed here rather than kept in mcp.json, which any process running as the user
/// can edit: Production rows leave the database only in amounts the user would not mind finding in a file.
/// ponytail: fixed ceilings; a Keychain-held setting when someone needs bigger Production exports.
pub const PRODUCTION_EXPORT: ExportLimits = ExportLimits { timeout_s: 60, max_rows: 50_000, max_mb: 32 };

impl Default for Limits {
    fn default() -> Self {
        // 25 s, below the 30 s some MCP clients allow a tool call: Loupe's own message arrives before the client gives up.
        Limits {
            standard: EnvLimits { timeout_s: 25, max_rows: 500, max_kb: 512 },
            production: EnvLimits { timeout_s: 15, max_rows: 200, max_kb: 256 },
            concurrent: 4,
            per_client: 2,
            max_tables: 500,
            // Longer than a statement: the client waits for the file. Some MCP clients give up on a tool call sooner;
            // the export then still finishes, or is cancelled when the client says so.
            export: ExportLimits { timeout_s: 120, max_rows: 1_000_000, max_mb: 512 },
            production_export: PRODUCTION_EXPORT,
        }
    }
}

impl Limits {
    fn clamped(mut self) -> Self {
        for e in [&mut self.standard, &mut self.production] {
            e.timeout_s = e.timeout_s.clamp(1, 600);
            e.max_rows = e.max_rows.clamp(1, 10_000);
            e.max_kb = e.max_kb.clamp(16, 8192);
        }
        self.concurrent = self.concurrent.clamp(1, 32);
        self.per_client = self.per_client.clamp(1, self.concurrent);
        self.max_tables = self.max_tables.clamp(10, 10_000);
        self.export.timeout_s = self.export.timeout_s.clamp(5, 3600);
        self.export.max_rows = self.export.max_rows.clamp(1, 1_000_000);
        self.export.max_mb = self.export.max_mb.clamp(1, 4096);
        let (p, c) = (&mut self.production_export, PRODUCTION_EXPORT);
        p.timeout_s = p.timeout_s.clamp(5, c.timeout_s);
        p.max_rows = p.max_rows.clamp(1, c.max_rows);
        p.max_mb = p.max_mb.clamp(1, c.max_mb);
        self
    }
    pub fn for_env(&self, environment: Option<&str>) -> EnvLimits {
        if environment == Some("production") {
            self.production
        } else {
            self.standard
        }
    }
    pub fn export_for(&self, environment: Option<&str>) -> ExportLimits {
        if environment == Some("production") {
            self.production_export
        } else {
            self.export
        }
    }
}

/// A client Loupe set up: the agent configuration names it by id, and its secret is in the Keychain.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Client {
    pub id: String,
    /// claude-code | opencode | omp
    pub kind: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Policy {
    pub enabled: bool,
    pub permissions: BTreeMap<String, Permission>,
    /// Agents may create, change and delete dashboards of the connections they can reach. Separate from (and never
    /// granting) database writes: a Read-only connection's dashboards can be edited, nothing it runs ever writes.
    pub dashboards: bool,
    /// Agents may stream a read's whole result into a file in Loupe's exports folder (execute_query output), on the
    /// connections they can read. `production_exports` adds Production connections, and holds only with `exports`.
    pub exports: bool,
    pub production_exports: bool,
    pub limits: Limits,
    pub clients: Vec<Client>,
    pub retention_days: u32,
}

impl Default for Policy {
    fn default() -> Self {
        Policy { enabled: false, permissions: BTreeMap::new(), dashboards: false, exports: false, production_exports: false, limits: Limits::default(), clients: vec![], retention_days: 30 }
    }
}

impl Policy {
    pub fn permission(&self, conn_id: &str) -> Permission {
        self.permissions.get(conn_id).copied().unwrap_or_default()
    }
    /// May agents export results of this connection to files? Never Production MySQL: that a MySQL server ends an export
    /// by itself when Loupe goes away mid-way has not been tested (PostgreSQL's is, see db::production_export_refusal).
    pub fn exports_on(&self, cfg: &ConnConfig) -> bool {
        let prod = cfg.environment.as_deref() == Some("production");
        self.exports && (!prod || (self.production_exports && cfg.engine != "mysql"))
    }
}

/// What a permission lets agents do on one connection. The single source for what list_connections reports and
/// what execute_query (and the check before COMMIT) enforces, so the two cannot disagree.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Allowed {
    pub reads: bool,
    /// INSERT, UPDATE, DELETE and the like. Production also needs the connection's own “Let coding agents write here”.
    pub writes: bool,
    /// CREATE, ALTER, DROP and the like. Never on Production.
    pub schema: bool,
}

/// Only an explicit Read & write grants changes. The connection's `allow_write` (“Let coding agents write here”) never grants
/// anything alone: on Production it is one more condition for agents, elsewhere it plays no part. Loupe's own Write
/// Mode does not read it.
pub fn allowed(perm: Permission, cfg: &ConnConfig) -> Allowed {
    let prod = cfg.environment.as_deref() == Some("production");
    let write = perm == Permission::Write;
    Allowed { reads: perm != Permission::Off, writes: write && (!prod || cfg.allow_write), schema: write && !prod }
}

/// May a statement of this class run on this connection now? Err is the permission-denied message.
pub fn authorize(perm: Permission, cfg: &ConnConfig, class: guard::Class) -> Result<(), String> {
    let a = allowed(perm, cfg);
    let name = &cfg.name;
    match class {
        _ if !a.reads => Err(format!("Permission denied: {name} is not available to agents.")),
        guard::Class::Read => Ok(()),
        _ if perm != Permission::Write => Err(format!("Permission denied: {name} is read-only for agents. The user can allow writes in Loupe → Settings → AI Access, or run the statement themselves: send it with open_in_loupe.")),
        guard::Class::Write if !a.writes => Err(format!("Permission denied: {name} is a Production connection without “Let coding agents write here”. The user can turn it on in the connection's settings, then grant Read & write in Settings → AI Access.")),
        guard::Class::Schema if !a.schema => Err(format!("Permission denied: schema changes are not available to agents on Production ({name}). To have the user run it, send it with open_in_loupe.")),
        _ => Ok(()),
    }
}

fn file(dir: &Path) -> PathBuf {
    dir.join("mcp.json")
}

fn load(dir: &Path) -> Policy {
    match std::fs::read_to_string(file(dir)) {
        Ok(s) => serde_json::from_str::<Policy>(&s).map(|p| Policy { limits: p.limits.clamped(), ..p }).unwrap_or_else(|e| {
            // An unreadable file never widens access: everything stays off until it is saved again.
            eprintln!("mcp.json is unreadable ({e}); AI access stays off.");
            Policy::default()
        }),
        Err(_) => Policy::default(),
    }
}

fn store(dir: &Path, p: &Policy) -> Res<()> {
    std::fs::create_dir_all(dir).map_err(|e| DbError::input(format!("Could not create {}: {e}.", dir.display())))?;
    let tmp = dir.join(format!("mcp.{}.tmp", uuid::Uuid::new_v4().simple()));
    let json = serde_json::to_string_pretty(p).expect("policy serializes");
    std::fs::write(&tmp, json).and_then(|_| std::fs::rename(&tmp, file(dir))).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        DbError::input(format!("Could not save mcp.json: {e}."))
    })
}

/// What Settings authorized, kept in the Keychain: the service switch and which connections agents may read.
/// `mcp.json` can narrow these but never widen them. The record never carries Read & write: that is granted only for
/// the running Loupe, after the user proves their presence (see auth.rs), and is gone when Loupe quits. Any process
/// running as the user can overwrite this Keychain item without a prompt (its "encrypt" right is open to every app),
/// so it is read with prompts suppressed: an item changed by another program cannot be read silently and is treated
/// as tampered (access off) instead of asking the user to approve it. Known limit: someone who has the user's Keychain
/// password and code running as the user can forge this record and re-authorize Loupe to read it, which exposes
/// connections read-only (never writes). Such a party can already read every saved database password from the
/// Keychain directly, so nothing more is added here. No protection here holds against code that can drive the user's
/// own input.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Grants {
    pub enabled: bool,
    pub permissions: BTreeMap<String, Permission>,
    /// “Allow agents to manage dashboards”: a record from before it existed holds false.
    pub dashboards: bool,
    /// “Allow agents to export results to files”, and its Production part: a record from before they existed holds false.
    pub exports: bool,
    pub production_exports: bool,
}

const GRANTS: &str = "mcp-grants";

fn narrower(a: Permission, b: Permission) -> Permission {
    match (a, b) {
        (Permission::Off, _) | (_, Permission::Off) => Permission::Off,
        (Permission::Read, _) | (_, Permission::Read) => Permission::Read,
        _ => Permission::Write,
    }
}

/// Does `after` only take away from `before`: no switch turned on, no permission raised or added, no client added?
fn takes_away_only(before: &Policy, after: &Policy) -> bool {
    let off = |b: bool, a: bool| b || !a;
    off(before.enabled, after.enabled)
        && off(before.dashboards, after.dashboards)
        && off(before.exports, after.exports)
        && off(before.production_exports, after.production_exports)
        && after.permissions.iter().all(|(id, p)| narrower(*p, before.permission(id)) == *p)
        && after.clients.iter().all(|c| before.clients.iter().any(|b| b.id == c.id))
}

impl Grants {
    /// At most Read-only on every connection: what may be stored or trusted from storage.
    fn capped(mut self) -> Self {
        self.permissions = self.permissions.into_iter().map(|(id, p)| (id, narrower(p, Permission::Read))).filter(|(_, p)| *p != Permission::Off).collect();
        self
    }
}

/// The file, held to what was authorized: each permission is the narrower of the file's and the grant's, where the
/// grant is Read & write only for connections authorized in this session; the service is on only when both say so.
fn effective(mut file: Policy, g: &Grants, session: &HashSet<String>) -> Policy {
    file.enabled &= g.enabled;
    file.dashboards &= g.dashboards;
    file.exports &= g.exports;
    file.production_exports &= g.production_exports && file.exports;
    let grant = |id: &str| match g.permissions.get(id).copied().unwrap_or_default() {
        Permission::Off => Permission::Off,
        _ if session.contains(id) => Permission::Write,
        _ => Permission::Read,
    };
    file.permissions = file.permissions.into_iter().map(|(id, p)| (id.clone(), narrower(p, grant(&id)))).filter(|(_, p)| *p != Permission::Off).collect();
    file
}

/// Grants for a policy file written before grants existed: its switch and connections, but never more than Read-only,
/// and never dashboard management or exports (those switches are newer than grants, so a file claiming them was not
/// written by Settings).
fn adopted(file: &Policy) -> Grants {
    Grants { enabled: file.enabled, permissions: file.permissions.clone(), ..Default::default() }.capped()
}

/// After an upgrade the earlier identity's data is kept for going back (identity.rs). A client or permission revoked
/// here is revoked in its mcp.json too, so going back to an earlier Loupe never brings it back; nothing there is ever
/// widened.
fn narrow_legacy(now: &Policy) {
    if let Some(dir) = crate::identity::legacy_dir() {
        narrow_file(&dir, now);
    }
}

fn narrow_file(dir: &Path, now: &Policy) {
    let Ok(text) = std::fs::read_to_string(file(dir)) else { return };
    let Ok(mut old) = serde_json::from_str::<Policy>(&text) else { return };
    let before = serde_json::to_value(&old).ok();
    old.enabled &= now.enabled;
    old.dashboards &= now.dashboards;
    old.exports &= now.exports;
    old.production_exports &= now.production_exports;
    old.permissions = old.permissions.into_iter().map(|(id, p)| (id.clone(), narrower(p, now.permission(&id)))).filter(|(_, p)| *p != Permission::Off).collect();
    old.clients.retain(|c| now.clients.iter().any(|n| n.id == c.id));
    if serde_json::to_value(&old).ok() != before {
        if let Err(e) = store(dir, &old) {
            eprintln!("Loupe MCP: earlier version's {}", e.message);
        }
    }
}

pub fn label(kind: &str) -> &'static str {
    match kind {
        "claude-code" => "Claude Code",
        "opencode" => "OpenCode",
        "omp" => "OMP",
        _ => "Unknown agent",
    }
}

/// One connected agent (one bridge process).
pub struct AgentSession {
    pub id: String,
    pub client_id: String,
    pub kind: String,
    /// The program that started the bridge (its executable's path), as found by Loupe, not as the client describes
    /// itself. A record for the user, not a check: any program running as the user can start the bridge.
    pub launcher: String,
    pub pid: i32,
    pub started: i64,
    pub ct: CancellationToken,
}

/// One agent statement in flight.
pub struct Running {
    pub session_id: String,
    pub conn_id: String,
    pub conn_name: String,
    pub environment: Option<String>,
    pub tool: String,
    pub operation: String,
    pub sql: Option<String>,
    pub write: bool,
    pub started: i64,
    /// Cancelled when Loupe stops the statement (its session ended, its permission narrowed, the user cancelled it),
    /// also before it reaches the server: Agent::tracked watches it until the statement is stopped there.
    pub stop: CancellationToken,
}

#[derive(Default)]
pub struct Inner {
    dir: Mutex<PathBuf>,
    /// What Settings authorized (see Grants). None until loaded: nothing is granted.
    grants: Mutex<Option<Grants>>,
    /// Connections the user authorized for Read & write in this run of Loupe. Never stored.
    session_writes: Mutex<HashSet<String>>,
    /// Why AI access was reset at launch, for Settings to say (the stored grants could not be trusted).
    notice: Mutex<Option<String>>,
    /// Grants are kept in the Keychain (off in unit tests, which never touch it).
    keychain: std::sync::atomic::AtomicBool,
    /// The earlier version's grants are still to be carried across (load_grants returned false): everything shows as
    /// off until they arrive, so the policy shown is no base for a change that only takes something away (see save).
    pending: std::sync::atomic::AtomicBool,
    /// Held while the policy is changed, so two changes never overwrite each other.
    saving: Mutex<()>,
    handle: OnceLock<tauri::AppHandle>,
    audit: OnceLock<sqlx::SqlitePool>,
    /// The accept loop, while the service runs.
    listening: Mutex<Option<CancellationToken>>,
    sessions: Mutex<HashMap<String, AgentSession>>,
    running: Mutex<HashMap<String, Running>>,
    reg: Registry,
    /// Database sessions agents use, by (connection, database), each opened once on first use by whichever call needs
    /// it first (calls for other connections never wait for it). Separate from the UI's own sessions.
    pools: Mutex<HashMap<(String, String), Pooled>>,
    /// Client secrets read from the Keychain, by client id.
    secrets: Mutex<HashMap<String, String>>,
    /// Agent statements running: in total, and per client.
    slots: Mutex<(u32, HashMap<String, u32>)>,
    /// Signalled when a slot is given back, for calls waiting for one.
    freed: tokio::sync::Notify,
    /// The latest failure to reach each connection, by connection id: (when, what), as agents' calls found it.
    failed: Mutex<HashMap<String, (i64, String)>>,
    /// Requests waiting for the window to apply a dashboard change (see dashboards.rs and src/dash/agent.ts).
    ui: Mutex<HashMap<String, tokio::sync::oneshot::Sender<Result<serde_json::Value, String>>>>,
}

/// One agents' session, opened once by whichever call needs it first.
type Pooled = Arc<tokio::sync::OnceCell<Arc<Session>>>;

#[derive(Default, Clone)]
pub struct Mcp(Arc<Inner>);

impl std::ops::Deref for Mcp {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.0
    }
}

pub fn now_ms() -> i64 {
    crate::history::now_ms()
}

impl Mcp {
    pub fn dir(&self) -> PathBuf {
        self.dir.lock().unwrap().clone()
    }
    /// The policy agents get now: `mcp.json`, read from disk on every call (so a downgrade or a broken file applies
    /// at once, and an unreadable one turns access off), held to what Settings authorized.
    pub fn policy(&self) -> Policy {
        let dir = self.dir();
        if dir.as_os_str().is_empty() {
            return Policy::default();
        }
        let g = self.grants.lock().unwrap().clone().unwrap_or_default();
        effective(load(&dir), &g, &self.session_writes.lock().unwrap())
    }
    fn changed(&self) {
        if let Some(h) = self.handle.get() {
            let _ = h.emit("mcp-changed", ());
        }
    }
    /// Ask Loupe's window to work on a dashboard (src/dash/agent.ts holds the dashboard model the editor uses). The
    /// window only computes; whatever it answers is checked again and saved here.
    async fn ask_ui(&self, op: &str, payload: serde_json::Value) -> Result<serde_json::Value, String> {
        self.ask_window("dash-agent", op, payload).await
    }
    /// Ask Loupe's window something only it can do: `event` names its listener, which answers with dash_agent_reply.
    async fn ask_window(&self, event: &str, op: &str, payload: serde_json::Value) -> Result<serde_json::Value, String> {
        let h = self.handle.get().ok_or("Loupe is still starting. Try again in a few seconds.")?;
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.ui.lock().unwrap().insert(id.clone(), tx);
        if let Err(e) = h.emit(event, serde_json::json!({ "id": id, "op": op, "payload": payload })) {
            self.ui.lock().unwrap().remove(&id);
            return Err(format!("Could not reach Loupe's window: {e}."));
        }
        let out = tokio::time::timeout(std::time::Duration::from_secs(15), rx).await;
        self.ui.lock().unwrap().remove(&id);
        match out {
            Ok(Ok(r)) => r,
            _ => Err("Loupe's window did not answer. Ask the user to open Loupe, then try again.".into()),
        }
    }
    /// A change made in Settings: saved as the new grants (Keychain, never above Read-only) and the new file. Starts
    /// from the effective policy, so whatever the file claimed beyond the grants is dropped rather than confirmed.
    /// Read & write survives only for connections already authorized in this session. The earlier identity's policy is
    /// narrowed first: interrupted anywhere after that, a revocation can no longer come back by going back to it.
    /// While the earlier grants are still to be carried across, the edit is applied to the file as it is as well: the
    /// earlier identity loses only what the user took away, and a change that only takes away (a revoked client, a
    /// lowered permission, a switch turned off) is made to the file alone, leaving the grants to arrive, so nothing the
    /// user did not touch is lost or turned on. A change that grants something starts over from what Settings shows.
    fn save(&self, mut edit: impl FnMut(&mut Policy)) -> Res<Policy> {
        use std::sync::atomic::Ordering::SeqCst;
        let held = self.saving.lock().unwrap();
        let pending = self.pending.load(SeqCst).then(|| {
            let on_disk = load(&self.dir());
            let mut edited = on_disk.clone();
            edit(&mut edited);
            // Unchanged on disk (switching on what the file already has on): it grants what Settings shows as off.
            let changed = serde_json::to_value(&edited).ok() != serde_json::to_value(&on_disk).ok();
            (changed && takes_away_only(&on_disk, &edited), edited)
        });
        if let Some((true, edited)) = &pending {
            narrow_legacy(edited);
            crate::identity::abort_point("save-legacy");
            store(&self.dir(), edited)?;
            crate::identity::abort_point("save-file");
            drop(held);
            self.changed();
            return Ok(self.policy());
        }
        let mut next = self.policy();
        edit(&mut next);
        self.session_writes.lock().unwrap().retain(|id| next.permission(id) == Permission::Write);
        narrow_legacy(pending.as_ref().map_or(&next, |(_, edited)| edited));
        crate::identity::abort_point("save-legacy");
        let g = Grants { enabled: next.enabled, permissions: next.permissions.clone(), dashboards: next.dashboards, exports: next.exports, production_exports: next.production_exports }.capped();
        if self.keychain.load(SeqCst) {
            settings::write_password(GRANTS, &serde_json::to_string(&g).expect("grants serialize"))?;
        }
        crate::identity::abort_point("save-grants");
        self.pending.store(false, SeqCst);
        *self.grants.lock().unwrap() = Some(g);
        *self.notice.lock().unwrap() = None;
        store(&self.dir(), &next)?;
        crate::identity::abort_point("save-file");
        drop(held);
        self.changed();
        Ok(next)
    }

    /// Read the grants once at launch, with Keychain prompts suppressed. None stored yet (a policy from before
    /// grants): adopt the file's, never above Read-only. Anything else that fails (an item another program changed,
    /// which macOS would otherwise ask the user to approve; a broken value): nothing is granted until Settings saves.
    /// False when the earlier version's grants are still to be carried across (identity.rs): off for now, and the file
    /// is left as it is, so they apply once they arrive.
    fn load_grants(&self, dir: &Path) -> bool {
        self.keychain.store(true, std::sync::atomic::Ordering::SeqCst);
        let read = {
            let _quiet = security_framework::os::macos::keychain::SecKeychain::disable_user_interaction();
            settings::read_password(GRANTS)
        };
        let reset = |why: &str| {
            eprintln!("Loupe MCP: {why}; AI access stays off.");
            *self.notice.lock().unwrap() = Some("Loupe MCP was turned off because its stored permissions were changed outside Loupe or could not be read. If you did not change them, another program may have. Turn Loupe MCP on and choose the connections again.".into());
            Grants::default()
        };
        let g = match read {
            Ok(Some(s)) => serde_json::from_str::<Grants>(&s).map(Grants::capped).unwrap_or_else(|e| reset(&format!("the stored grants are unreadable ({e})"))),
            // Grants an earlier Loupe stored that were not carried across (yet, as when the keychain was locked at
            // launch): adopting the file could turn on what was turned off, and bringing the file down would lose them.
            Ok(None) if !crate::identity::may_adopt_grants() => {
                eprintln!("Loupe MCP: the earlier version's grants are not carried across yet; AI access stays off.");
                *self.notice.lock().unwrap() = Some("Loupe MCP is off until Loupe can read the permissions it carried over from the earlier version (the Keychain may have been locked). Quit Loupe, unlock the Keychain, and open Loupe again. If Loupe MCP stays off, turn it on in Settings → AI Access.".into());
                *self.grants.lock().unwrap() = Some(Grants::default());
                self.pending.store(true, std::sync::atomic::Ordering::SeqCst);
                return false;
            }
            Ok(None) => {
                let g = adopted(&load(dir));
                if let Err(e) = settings::write_password(GRANTS, &serde_json::to_string(&g).expect("grants serialize")) {
                    eprintln!("Loupe MCP: {}", e.message);
                }
                g
            }
            Err(e) => reset(&e.message),
        };
        *self.grants.lock().unwrap() = Some(g);
        true
    }
    pub fn socket(&self) -> PathBuf {
        server::socket_path(&self.dir())
    }

    /// At launch: read the policy, open the activity store, and listen when the service is on.
    pub fn start(&self, h: tauri::AppHandle, dir: PathBuf) {
        *self.dir.lock().unwrap() = dir.clone();
        // Exports past their time, and unfinished ones no export is writing any more (none runs yet), go at every launch.
        exec::sweep(&dir.join("exports"), true);
        let settled = self.load_grants(&dir);
        // Read & write never survives a restart: the file is brought down to what agents now get, so it never shows
        // more than Settings and agents see. Only an existing, readable file is rewritten.
        if let (true, Ok(text)) = (settled, std::fs::read_to_string(file(&dir))) {
            if let Ok(on_disk) = serde_json::from_str::<Policy>(&text) {
                let now = self.policy();
                if on_disk.permissions != now.permissions || on_disk.enabled != now.enabled {
                    let _ = store(&dir, &now);
                }
            }
        }
        let _ = self.handle.set(h);
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            match audit::open(&dir).await {
                Ok(pool) => {
                    let days = me.policy().retention_days;
                    let _ = audit::clear(&pool, Some(now_ms() - days as i64 * 86_400_000)).await;
                    let _ = me.audit.set(pool);
                }
                Err(e) => eprintln!("AI Activity: {}", e.message),
            }
            if me.policy().enabled {
                if let Err(e) = me.listen().await {
                    eprintln!("Loupe MCP: {}", e.message);
                }
            }
        });
    }

    async fn listen(&self) -> Res<()> {
        if self.listening.lock().unwrap().is_some() {
            return Ok(());
        }
        let ct = CancellationToken::new();
        server::listen(self.clone(), ct.clone()).await?;
        *self.listening.lock().unwrap() = Some(ct);
        self.changed();
        Ok(())
    }

    /// Stop listening and end every agent session (its statements are cancelled, writes roll back).
    pub async fn stop(&self) {
        // The socket is removed only by the Loupe that made it.
        if let Some(ct) = self.listening.lock().unwrap().take() {
            ct.cancel();
            let _ = std::fs::remove_file(self.socket());
        }
        let ids: Vec<String> = self.sessions.lock().unwrap().keys().cloned().collect();
        for id in ids {
            self.end_session(&id).await;
        }
        let pools: Vec<Arc<Session>> = self.pools.lock().unwrap().drain().filter_map(|(_, c)| c.get().cloned()).collect();
        futures_util::future::join_all(pools.iter().map(|s| s.close())).await;
        self.changed();
    }

    /// Whether a session may act now: it is still registered, AI Access is on and its client is still set up. Checked
    /// when a call arrives, while it waits for a slot, right before its statement runs and right before a write commits.
    pub(crate) fn current(&self, session_id: &str, client_id: &str) -> bool {
        let live = self.sessions.lock().unwrap().contains_key(session_id);
        let p = self.policy();
        live && p.enabled && p.clients.iter().any(|c| c.id == client_id)
    }

    /// End a session: its calls are cancelled, whether their statements are on the server yet or not (writes roll back).
    pub async fn end_session(&self, id: &str) -> bool {
        let Some(s) = self.sessions.lock().unwrap().remove(id) else { return false };
        s.ct.cancel();
        self.cancel_running(|_, r| r.session_id == id);
        // Calls waiting for a concurrency slot look again, and find the session gone.
        self.freed.notify_waiters();
        self.changed();
        true
    }

    /// Stop the agent statements `which` picks (by request id and what is running); returns how many. Each one's
    /// tracked call stops it on the server as soon as it is there, and never starts one not yet started.
    pub(crate) fn cancel_running(&self, which: impl Fn(&str, &Running) -> bool) -> usize {
        let stop: Vec<CancellationToken> = self.running.lock().unwrap().iter().filter(|(k, r)| which(k, r)).map(|(_, r)| r.stop.clone()).collect();
        for t in &stop {
            t.cancel();
        }
        stop.len()
    }

    async fn record(&self, e: audit::Entry) {
        if let Some(pool) = self.audit.get() {
            if let Err(err) = audit::insert(pool, &e).await {
                eprintln!("AI Activity: cannot record: {}", err.message);
            }
        }
        self.changed();
    }

    /// A permission change, in AI Activity: who can do what on which connection is part of what agents did.
    async fn record_permission(&self, cfg: &ConnConfig, from: Permission, to: Permission, why: &str) {
        let name = |p: Permission| match p {
            Permission::Off => "Disabled",
            Permission::Read => "Read-only",
            Permission::Write => "Read & write",
        };
        self.record(audit::Entry {
            at: now_ms(),
            client_id: "loupe".into(),
            client_name: "Loupe".into(),
            conn_id: Some(cfg.id.clone()),
            conn_name: Some(cfg.name.clone()),
            environment: cfg.environment.clone(),
            tool: "permission".into(),
            operation: format!("{} → {}", name(from), name(to)),
            status: "ok",
            message: Some(why.into()),
            ..Default::default()
        })
        .await;
    }

    /// The database session agents use for this connection and database, opened on first use. The opening runs in a
    /// task of its own: callers for the same session share it, and one that stops waiting (its time limit) leaves it to
    /// finish for the next call.
    async fn pool(&self, cfg: &ConnConfig, database: Option<&str>, password: &str) -> Res<Arc<Session>> {
        let db = database.map(str::to_string).unwrap_or_else(|| cfg.database.clone());
        let cell = self.pools.lock().unwrap().entry((cfg.id.clone(), db.clone())).or_default().clone();
        if let Some(s) = cell.get() {
            return Ok(s.clone());
        }
        let (cfg, pw, max) = (cfg.clone(), password.to_string(), self.policy().limits.concurrent.min(8));
        tokio::spawn(async move { cell.get_or_try_init(|| async { crate::db::open_as(&cfg, &db, &pw, max, true).await.map(Arc::new) }).await.cloned() }).await.map_err(|e| DbError::new("db", e.to_string()))?
    }

    async fn close_pools(&self, conn_id: &str) {
        let gone: Vec<Arc<Session>> = {
            let mut pools = self.pools.lock().unwrap();
            let keys: Vec<_> = pools.keys().filter(|(c, _)| c == conn_id).cloned().collect();
            keys.into_iter().filter_map(|k| pools.remove(&k)).filter_map(|c| c.get().cloned()).collect()
        };
        self.failed.lock().unwrap().remove(conn_id);
        for s in gone {
            s.close().await;
        }
    }

    /// When the database last answered one of agents' sessions on this connection (ms since the epoch): last known
    /// from statements already run, nothing is asked for it.
    pub(crate) fn last_answered(&self, conn_id: &str) -> Option<i64> {
        self.pools.lock().unwrap().iter().filter(|((c, _), _)| c == conn_id).filter_map(|(_, cell)| cell.get().map(|s| s.last_answered())).max()
    }

    /// A saved connection changed: agents reconnect with its new settings, and a Read & write permission that a
    /// Production label without “Let coding agents write here” no longer allows drops to Read-only (statements writing now stop).
    pub fn connection_saved(&self, cfg: &ConnConfig) {
        let narrow = cfg.environment.as_deref() == Some("production") && !cfg.allow_write && self.policy().permission(&cfg.id) == Permission::Write;
        if narrow {
            let _ = self.save(|p| {
                p.permissions.insert(cfg.id.clone(), Permission::Read);
            });
        }
        let (me, cfg) = (self.clone(), cfg.clone());
        tauri::async_runtime::spawn(async move {
            if narrow {
                me.record_permission(&cfg, Permission::Write, Permission::Read, "“Let coding agents write here” was turned off for this Production connection").await;
            }
            me.stop_running(&cfg.id, |r| narrow && r.write).await;
            me.close_pools(&cfg.id).await;
        });
    }

    /// A connection was deleted: its permission goes, and so does everything agents had running on it.
    pub async fn connection_deleted(&self, id: &str) {
        if self.policy().permissions.contains_key(id) {
            let _ = self.save(|p| {
                p.permissions.remove(id);
            });
        }
        self.stop_running(id, |_| true).await;
        self.close_pools(id).await;
    }

    async fn stop_running(&self, conn_id: &str, which: impl Fn(&Running) -> bool) {
        self.cancel_running(|_, r| r.conn_id == conn_id && which(r));
    }
}

/// A registered session of client `client_id`, as server::accept leaves one, and the agent that speaks for it.
#[cfg(test)]
pub(crate) fn test_session(m: &Mcp, client_id: &str, launcher: &str) -> tools::Agent {
    let id = uuid::Uuid::new_v4().to_string();
    m.sessions.lock().unwrap().insert(id.clone(), AgentSession { id: id.clone(), client_id: client_id.into(), kind: "omp".into(), launcher: launcher.into(), pid: 0, started: now_ms(), ct: CancellationToken::new() });
    tools::Agent { m: m.clone(), session_id: id, client_id: client_id.into(), kind: "omp".into(), launcher: launcher.into() }
}

/* Tauri commands ---------------------------------------------------------------------------------------------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    enabled: bool,
    running: bool,
    socket: String,
    /// The bridge agents run: this executable.
    bridge: String,
    sessions: usize,
    permissions: BTreeMap<String, Permission>,
    dashboards: bool,
    exports: bool,
    production_exports: bool,
    limits: Limits,
    /// The most a Production export may take (PRODUCTION_EXPORT), for Settings to say.
    production_export_ceiling: ExportLimits,
    retention_days: u32,
    /// Why AI access was reset at launch, if it was.
    notice: Option<String>,
}

fn state(m: &Mcp) -> State {
    let p = m.policy();
    State {
        enabled: p.enabled,
        running: m.listening.lock().unwrap().is_some(),
        socket: m.socket().display().to_string(),
        bridge: clients::bridge_path(),
        sessions: m.sessions.lock().unwrap().len(),
        permissions: p.permissions,
        dashboards: p.dashboards,
        exports: p.exports,
        production_exports: p.production_exports,
        limits: p.limits,
        production_export_ceiling: PRODUCTION_EXPORT,
        retention_days: p.retention_days,
        notice: m.notice.lock().unwrap().clone(),
    }
}

fn mcp(h: &tauri::AppHandle) -> Mcp {
    h.state::<crate::App>().mcp.clone()
}

#[tauri::command]
pub fn mcp_state(h: tauri::AppHandle) -> State {
    state(&mcp(&h))
}

#[tauri::command]
pub async fn mcp_set_enabled(h: tauri::AppHandle, on: bool) -> Res<State> {
    let m = mcp(&h);
    // Turned on only once the socket listens, so a failure leaves the switch off rather than half on.
    if on {
        m.listen().await?;
        m.save(|p| p.enabled = true)?;
    } else {
        m.save(|p| p.enabled = false)?;
        m.stop().await;
    }
    Ok(state(&m))
}

/// Set one connection's AI permission. Applies at once: statements it no longer allows are cancelled (a write in
/// flight rolls back), and Off closes the agents' database sessions for the connection. Read & write needs the user
/// to prove their presence to macOS (Touch ID or the account password) and lasts until Loupe quits; it is never
/// stored. Every change is recorded in AI Activity.
#[tauri::command]
pub async fn mcp_set_permission(h: tauri::AppHandle, id: String, permission: Permission) -> Res<State> {
    let m = mcp(&h);
    let cfg = settings::load(&m.dir())?.into_iter().find(|c| c.id == id).ok_or_else(|| DbError::input("This connection no longer exists."))?;
    if permission == Permission::Write && cfg.environment.as_deref() == Some("production") && !cfg.allow_write {
        return Err(DbError::input("Agents cannot write to this Production connection. Turn on “Let coding agents write here” in its connection settings first."));
    }
    if permission == Permission::Write && m.policy().permission(&id) != Permission::Write {
        // A verb phrase: macOS shows it after its own lead-in. It names what the grant allows (see allowed()): data and schema, but never schema on Production.
        let reason = if cfg.environment.as_deref() == Some("production") { format!("allow coding agents to change data in the Production connection “{}” until Loupe quits", cfg.name) } else { format!("allow coding agents to change data and schema in “{}” until Loupe quits", cfg.name) };
        tauri::async_runtime::spawn_blocking(move || auth::confirm(&reason)).await.map_err(|e| DbError::input(e.to_string()))?.map_err(|e| DbError::input(format!("Read & write was not allowed: {e}")))?;
        m.session_writes.lock().unwrap().insert(id.clone());
    }
    let mut before = Permission::Off;
    let saved = m.save(|p| {
        before = p.permission(&id);
        if permission == Permission::Off {
            p.permissions.remove(&id);
        } else {
            p.permissions.insert(id.clone(), permission);
        }
    });
    if let Err(e) = saved {
        m.session_writes.lock().unwrap().remove(&id);
        return Err(e);
    }
    m.stop_running(&id, |r| permission == Permission::Off || (permission == Permission::Read && r.write)).await;
    if permission == Permission::Off {
        m.close_pools(&id).await;
    }
    if before != permission {
        m.record_permission(&cfg, before, permission, "Changed in Settings").await;
    }
    Ok(state(&m))
}

/// “Allow agents to manage dashboards”. Applies at once (every dashboard tool reads it again, also right before
/// saving), is stored with the grants so agents cannot turn it on by editing mcp.json, and is recorded in AI Activity.
#[tauri::command]
pub async fn mcp_set_dashboards(h: tauri::AppHandle, on: bool) -> Res<State> {
    let m = mcp(&h);
    let before = m.policy().dashboards;
    m.save(|p| p.dashboards = on)?;
    if before != on {
        let word = |b: bool| if b { "On" } else { "Off" };
        m.record(audit::Entry { at: now_ms(), client_id: "loupe".into(), client_name: "Loupe".into(), tool: "permission".into(), operation: format!("Manage dashboards: {} → {}", word(before), word(on)), status: "ok", message: Some("Changed in Settings".into()), ..Default::default() }).await;
    }
    Ok(state(&m))
}

/// “Allow agents to export results to files” and “Including Production”. Stored with the grants, so agents cannot turn
/// them on by editing mcp.json; read again by every export; recorded in AI Activity. Production needs exports on.
#[tauri::command]
pub async fn mcp_set_exports(h: tauri::AppHandle, on: bool, production: bool) -> Res<State> {
    let m = mcp(&h);
    let was = m.policy();
    let word = |b: bool| if b { "On" } else { "Off" };
    let (from, to) = ((was.exports, was.production_exports), (on, on && production));
    m.save(|p| (p.exports, p.production_exports) = to)?;
    // Exports the switches no longer allow stop now; their partial files are deleted.
    let (p, conns) = (m.policy(), settings::load(&m.dir()).unwrap_or_default());
    m.cancel_running(|_, r| r.tool == "export" && !conns.iter().any(|c| c.id == r.conn_id && p.exports_on(c)));
    for (what, a, b) in [("Export results to files", from.0, to.0), ("Export Production results", from.1, to.1)] {
        if a != b {
            m.record(audit::Entry { at: now_ms(), client_id: "loupe".into(), client_name: "Loupe".into(), tool: "permission".into(), operation: format!("{what}: {} → {}", word(a), word(b)), status: "ok", message: Some("Changed in Settings".into()), ..Default::default() }).await;
        }
    }
    Ok(state(&m))
}

/// The window's answer to a dashboard request (src/dash/agent.ts).
#[tauri::command]
pub fn dash_agent_reply(h: tauri::AppHandle, id: String, ok: bool, value: serde_json::Value) {
    if let Some(tx) = mcp(&h).ui.lock().unwrap().remove(&id) {
        let _ = tx.send(if ok { Ok(value) } else { Err(value.as_str().unwrap_or("Loupe could not apply this.").to_string()) });
    }
}

#[tauri::command]
pub fn mcp_set_limits(h: tauri::AppHandle, limits: Limits) -> Res<State> {
    let m = mcp(&h);
    m.save(|p| p.limits = limits.clamped())?;
    Ok(state(&m))
}

#[tauri::command]
pub async fn mcp_set_retention(h: tauri::AppHandle, days: u32) -> Res<State> {
    let m = mcp(&h);
    let days = days.clamp(1, 3650);
    m.save(|p| p.retention_days = days)?;
    if let Some(pool) = m.audit.get() {
        audit::clear(pool, Some(now_ms() - days as i64 * 86_400_000)).await?;
        m.changed();
    }
    Ok(state(&m))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSession {
    id: String,
    client_id: String,
    client: &'static str,
    launcher: String,
    pid: i32,
    started: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveQuery {
    id: String,
    session_id: String,
    client: &'static str,
    conn_id: String,
    conn_name: String,
    environment: Option<String>,
    tool: String,
    operation: String,
    sql: Option<String>,
    write: bool,
    started: i64,
}

#[derive(Serialize)]
pub struct Live {
    sessions: Vec<LiveSession>,
    queries: Vec<LiveQuery>,
}

#[tauri::command]
pub fn mcp_live(h: tauri::AppHandle) -> Live {
    let m = mcp(&h);
    let kinds: HashMap<String, String> = m.sessions.lock().unwrap().values().map(|s| (s.id.clone(), s.kind.clone())).collect();
    let mut sessions: Vec<LiveSession> = m.sessions.lock().unwrap().values().map(|s| LiveSession { id: s.id.clone(), client_id: s.client_id.clone(), client: label(&s.kind), launcher: s.launcher.clone(), pid: s.pid, started: s.started }).collect();
    sessions.sort_by_key(|s| s.started);
    let mut queries: Vec<LiveQuery> = m
        .running
        .lock()
        .unwrap()
        .iter()
        .map(|(id, r)| LiveQuery {
            id: id.clone(),
            session_id: r.session_id.clone(),
            client: label(kinds.get(&r.session_id).map_or("", |k| k.as_str())),
            conn_id: r.conn_id.clone(),
            conn_name: r.conn_name.clone(),
            environment: r.environment.clone(),
            tool: r.tool.clone(),
            operation: r.operation.clone(),
            sql: r.sql.clone(),
            write: r.write,
            started: r.started,
        })
        .collect();
    queries.sort_by_key(|q| q.started);
    Live { sessions, queries }
}

#[tauri::command]
pub async fn mcp_end_session(h: tauri::AppHandle, id: String) -> bool {
    mcp(&h).end_session(&id).await
}

#[tauri::command]
pub async fn mcp_cancel(h: tauri::AppHandle, id: String) -> bool {
    mcp(&h).cancel_running(|k, _| k == id) > 0
}

/// Said when the activity store could not be opened at launch: agents are still served, and record() skips a missing store, so nothing is recorded.
const ACTIVITY_CLOSED: &str = "AI Activity could not be opened, so agent operations are not being recorded. Quit and reopen Loupe. Until then, turn Loupe MCP off if you need every operation recorded.";

#[tauri::command]
pub async fn mcp_activity(h: tauri::AppHandle, query: audit::Query) -> Res<Vec<audit::Activity>> {
    let m = mcp(&h);
    let pool = m.audit.get().ok_or_else(|| DbError::new("db", ACTIVITY_CLOSED))?;
    audit::list(pool, &query).await
}

#[tauri::command]
pub async fn mcp_activity_clear(h: tauri::AppHandle, before_ms: Option<i64>) -> Res<u64> {
    let m = mcp(&h);
    let pool = m.audit.get().ok_or_else(|| DbError::new("db", ACTIVITY_CLOSED))?;
    let n = audit::clear(pool, before_ms).await?;
    m.changed();
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_starts_closed_and_never_widens_on_a_bad_file() {
        let dir = std::env::temp_dir().join(format!("loupe-mcp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        // No file: off, every connection Disabled.
        let p = load(&dir);
        assert!(!p.enabled && p.permission("any") == Permission::Off);
        // Saved and read back; an absent connection is still Disabled; limits out of range are pulled in.
        let mut p = Policy { enabled: true, ..Policy::default() };
        p.permissions.insert("a".into(), Permission::Write);
        p.limits.standard.max_rows = 0;
        p.limits.per_client = 99;
        store(&dir, &p).unwrap();
        let back = load(&dir);
        assert!(back.enabled && back.permission("a") == Permission::Write && back.permission("b") == Permission::Off);
        assert_eq!((back.limits.standard.max_rows, back.limits.per_client), (1, back.limits.concurrent));
        // A file that does not parse turns access off rather than guessing.
        std::fs::write(file(&dir), "{\"enabled\": true, \"permissions\": {\"a\": \"admin\"}}").unwrap();
        let broken = load(&dir);
        assert!(!broken.enabled && broken.permission("a") == Permission::Off);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn conn(environment: Option<&str>, allow_write: bool) -> ConnConfig {
        ConnConfig { id: "c".into(), name: "c".into(), engine: "postgres".into(), environment: environment.map(Into::into), allow_write, ..Default::default() }
    }

    /// Every permission on every kind of connection: what discovery reports and what authorization allows agree,
    /// and only an explicit Read & write grants changes. The connection's “Let coding agents write here” never grants anything alone.
    #[test]
    fn every_permission_state_reports_and_enforces_the_same() {
        use guard::Class::{Read, Schema, Write};
        for env in [None, Some("local"), Some("staging"), Some("production")] {
            for allow_write in [false, true] {
                let c = conn(env, allow_write);
                let prod = env == Some("production");
                for perm in [Permission::Off, Permission::Read, Permission::Write] {
                    let a = allowed(perm, &c);
                    let ok = |class| authorize(perm, &c, class).is_ok();
                    let at = format!("{env:?} allow_write={allow_write} {perm:?}");
                    // Reported and enforced agree, for every class of statement.
                    assert_eq!((a.reads, a.writes, a.schema), (ok(Read), ok(Write), ok(Schema)), "{at}");
                    let want = match perm {
                        Permission::Off => (false, false, false),
                        Permission::Read => (true, false, false),
                        Permission::Write => (true, !prod || allow_write, !prod),
                    };
                    assert_eq!((a.reads, a.writes, a.schema), want, "{at}");
                }
            }
        }
    }

    /// The file narrows at once and never widens: an agent session sees a downgrade or a broken file on its next
    /// call, while a hand-edit granting more than Settings authorized grants nothing.
    #[test]
    fn the_file_can_narrow_but_never_widen() {
        let dir = std::env::temp_dir().join(format!("loupe-mcp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let m = Mcp::default();
        assert_eq!(m.policy().permission("c"), Permission::Off, "no directory yet: closed");
        *m.dir.lock().unwrap() = dir.clone();
        let c = conn(Some("local"), false);
        let check = |m: &Mcp| authorize(m.policy().permission("c"), &c, guard::Class::Write);
        // A file written before any grant: nothing is granted.
        std::fs::write(file(&dir), r#"{"enabled": true, "permissions": {"c": "write"}}"#).unwrap();
        assert!(!m.policy().enabled && m.policy().permission("c") == Permission::Off);
        // Asking for Read & write without the user's authentication (no session grant) gets Read-only.
        m.save(|p| {
            p.enabled = true;
            p.permissions.insert("c".into(), Permission::Write);
        })
        .unwrap();
        assert!(check(&m).unwrap_err().contains("read-only"));
        // Authorized (what mcp_set_permission does once macOS confirms the user): writes allowed.
        m.session_writes.lock().unwrap().insert("c".into());
        m.save(|p| {
            p.permissions.insert("c".into(), Permission::Write);
        })
        .unwrap();
        assert!(check(&m).is_ok());
        // What is stored never says Read & write; a restart (same file and grants, no session) is Read-only.
        let stored = m.grants.lock().unwrap().clone().unwrap();
        assert_eq!(stored.permissions.get("c"), Some(&Permission::Read));
        let restarted = Mcp::default();
        *restarted.dir.lock().unwrap() = dir.clone();
        *restarted.grants.lock().unwrap() = Some(stored);
        assert!(authorize(restarted.policy().permission("c"), &c, guard::Class::Write).unwrap_err().contains("read-only"));
        // Narrowed by hand: applies at once, the grant stays.
        std::fs::write(file(&dir), r#"{"enabled": true, "permissions": {"c": "read"}}"#).unwrap();
        assert!(check(&m).unwrap_err().contains("read-only"));
        std::fs::write(file(&dir), r#"{"enabled": true, "permissions": {"c": "write"}}"#).unwrap();
        assert!(check(&m).is_ok(), "back within the grant");
        // Downgraded in Settings, then widened by hand, and a new connection added by hand: neither is granted.
        m.save(|p| {
            p.permissions.insert("c".into(), Permission::Read);
        })
        .unwrap();
        std::fs::write(file(&dir), r#"{"enabled": true, "permissions": {"c": "write", "x": "write"}}"#).unwrap();
        assert!(check(&m).unwrap_err().contains("read-only"));
        assert_eq!(m.policy().permission("x"), Permission::Off);
        // An unrelated save in Settings does not confirm what the file claimed.
        m.save(|p| p.retention_days = 7).unwrap();
        assert_eq!(m.grants.lock().unwrap().as_ref().unwrap().permissions.get("c"), Some(&Permission::Read));
        // Turned off in Settings: switching it on in the file does nothing.
        m.save(|p| p.enabled = false).unwrap();
        std::fs::write(file(&dir), r#"{"enabled": true, "permissions": {"c": "read"}}"#).unwrap();
        assert!(!m.policy().enabled);
        // Broken: off.
        m.save(|p| p.enabled = true).unwrap();
        std::fs::write(file(&dir), r#"{"enabled": true, "permissions": {"c": "write""#).unwrap();
        assert!(!m.policy().enabled && m.policy().permission("c") == Permission::Off);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Revoked while the earlier version's grants are still to be carried across (all shows as off): only what was
    /// taken away goes, nothing is granted meanwhile, and a change that grants something starts from what Settings shows.
    #[test]
    fn a_revocation_while_grants_are_pending_keeps_the_rest() {
        let dir = std::env::temp_dir().join(format!("loupe-mcp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let m = Mcp::default();
        *m.dir.lock().unwrap() = dir.clone();
        *m.grants.lock().unwrap() = Some(Grants::default());
        m.pending.store(true, std::sync::atomic::Ordering::SeqCst);
        std::fs::write(file(&dir), r#"{"enabled": true, "permissions": {"c": "read", "d": "read"}, "clients": [{"id": "a", "kind": "omp", "createdAt": 1}, {"id": "b", "kind": "opencode", "createdAt": 1}]}"#).unwrap();
        m.save(|p| p.clients.retain(|c| c.id != "a")).unwrap();
        m.save(|p| {
            p.permissions.remove("d");
        })
        .unwrap();
        let on_disk = load(&dir);
        assert!(on_disk.enabled && on_disk.permission("c") == Permission::Read && on_disk.permission("d") == Permission::Off);
        assert_eq!(on_disk.clients.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["b"]);
        assert!(!m.policy().enabled, "nothing is granted before the earlier grants arrive");
        assert!(m.pending.load(std::sync::atomic::Ordering::SeqCst));
        // Turning it on is a change that grants: Settings starts over from what it shows, and the wait is over.
        m.save(|p| p.enabled = true).unwrap();
        assert!(!m.pending.load(std::sync::atomic::Ordering::SeqCst));
        assert!(m.policy().enabled && m.policy().permission("c") == Permission::Off);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A policy from before grants is adopted once, with every Read & write lowered to Read-only.
    #[test]
    fn adopting_an_old_policy_never_grants_writes() {
        let mut p = Policy { enabled: true, ..Policy::default() };
        p.permissions.insert("r".into(), Permission::Read);
        p.permissions.insert("w".into(), Permission::Write);
        let g = adopted(&p);
        assert!(g.enabled);
        assert_eq!(g.permissions.get("r"), Some(&Permission::Read));
        assert_eq!(g.permissions.get("w"), Some(&Permission::Read));
        assert_eq!(effective(p.clone(), &g, &HashSet::new()).permission("w"), Permission::Read);
        // Grants forged to say Read & write are capped when read back; only a session grant gives writes.
        let forged: Grants = serde_json::from_str(r#"{"enabled": true, "permissions": {"w": "write", "x": "write"}}"#).unwrap();
        let forged = forged.capped();
        assert_eq!(effective(p.clone(), &forged, &HashSet::new()).permission("w"), Permission::Read);
        assert_eq!(effective(p, &forged, &HashSet::from(["w".to_string()])).permission("w"), Permission::Write);
    }

    /// Going back to the earlier identity after revoking here never brings the client or permission back.
    #[test]
    fn revocations_reach_the_earlier_identity_and_nothing_widens_there() {
        let dir = std::env::temp_dir().join(format!("loupe-mcp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let client = |id: &str| Client { id: id.into(), kind: "omp".into(), created_at: 1 };
        let mut old = Policy { enabled: true, dashboards: true, clients: vec![client("k1"), client("k2")], ..Policy::default() };
        old.permissions.insert("a".into(), Permission::Read);
        old.permissions.insert("b".into(), Permission::Read);
        store(&dir, &old).unwrap();
        // Here: k2 revoked, b turned off, c added, dashboards turned off, exports turned on.
        let mut now = Policy { enabled: true, exports: true, clients: vec![client("k1"), client("k3")], ..Policy::default() };
        now.permissions.insert("a".into(), Permission::Write);
        now.permissions.insert("c".into(), Permission::Read);
        narrow_file(&dir, &now);
        let back = load(&dir);
        assert_eq!(back.clients.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["k1"]);
        assert_eq!(back.permissions, BTreeMap::from([("a".to_string(), Permission::Read)]));
        assert!(back.enabled && !back.dashboards && !back.exports);
        // AI access turned off here: off there too. No file there: none is created.
        narrow_file(&dir, &Policy::default());
        assert!(!load(&dir).enabled && load(&dir).clients.is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
        narrow_file(&dir, &now);
        assert!(!dir.exists());
    }

    #[test]
    fn dashboard_management_needs_the_grant_not_the_file() {
        let p = Policy { enabled: true, dashboards: true, ..Policy::default() };
        // A file that says yes is not enough: an agent could have written it.
        assert!(!effective(p.clone(), &Grants { enabled: true, ..Grants::default() }, &HashSet::new()).dashboards);
        assert!(!adopted(&p).dashboards);
        // A grant from before the switch existed reads as off.
        let old: Grants = serde_json::from_str(r#"{"enabled": true, "permissions": {}}"#).unwrap();
        assert!(!effective(p.clone(), &old, &HashSet::new()).dashboards);
        assert!(effective(p.clone(), &Grants { enabled: true, dashboards: true, ..Grants::default() }, &HashSet::new()).dashboards);
        // Turned off in the file (or in Settings): off, whatever was granted.
        assert!(!effective(Policy { dashboards: false, ..p }, &Grants { enabled: true, dashboards: true, ..Grants::default() }, &HashSet::new()).dashboards);
    }

    #[test]
    fn exports_need_the_grant_and_production_its_own() {
        let cfg = |env: &str| ConnConfig { id: "c".into(), environment: Some(env.into()), ..Default::default() };
        let p = Policy { enabled: true, exports: true, production_exports: true, ..Policy::default() };
        let all = Grants { enabled: true, exports: true, production_exports: true, ..Grants::default() };
        let on = |p: &Policy, g: &Grants, env: &str| effective(p.clone(), g, &HashSet::new()).exports_on(&cfg(env));
        // The file alone (an agent could have written it), an adopted or older grant: no exports.
        assert!(!on(&p, &Grants { enabled: true, ..Grants::default() }, "local"));
        assert!(!on(&p, &adopted(&p), "local"));
        let old: Grants = serde_json::from_str(r#"{"enabled": true, "permissions": {}, "dashboards": true}"#).unwrap();
        assert!(!on(&p, &old, "local"));
        // Granted: everywhere but Production, which needs its own grant.
        let standard = Grants { exports: true, production_exports: false, ..all.clone() };
        assert!(on(&p, &standard, "local") && !on(&p, &standard, "production"));
        assert!(on(&p, &all, "production"));
        // Production never holds without exports, whatever the file or the grant say.
        assert!(!on(&Policy { exports: false, ..p.clone() }, &all, "production"));
        assert!(!on(&p, &Grants { exports: false, ..all.clone() }, "production"));
        // Production MySQL stays closed with every switch on; other MySQL connections export.
        let my = |env: &str| ConnConfig { engine: "mysql".into(), ..cfg(env) };
        let granted = effective(p.clone(), &all, &HashSet::new());
        assert!(!granted.exports_on(&my("production")) && granted.exports_on(&my("staging")) && granted.exports_on(&cfg("production")));
        // Nothing stored or defaulted turns Production exports on.
        assert!(!Policy::default().production_exports && !Grants::default().production_exports && !Policy::default().exports_on(&cfg("production")));
    }

    /// Production exports stop at their own ceiling, whatever mcp.json says: an agent (or anything running as the user)
    /// that edits the file can lower them, never raise them; Settings cannot either; other connections keep theirs.
    #[test]
    fn production_export_limits_only_go_down() {
        let dir = std::env::temp_dir().join(format!("loupe-mcp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let limits = |json: &str| {
            std::fs::write(file(&dir), format!(r#"{{"enabled": true, "limits": {json}}}"#)).unwrap();
            load(&dir).limits
        };
        let big = r#"{"timeoutS": 3600, "maxRows": 1000000, "maxMb": 4096}"#;
        let l = limits(&format!(r#"{{"export": {big}, "productionExport": {big}}}"#));
        assert_eq!(l.export_for(Some("production")), PRODUCTION_EXPORT);
        assert_eq!(l.export_for(Some("staging")), ExportLimits { timeout_s: 3600, max_rows: 1_000_000, max_mb: 4096 });
        assert_eq!(l.export_for(None), l.export);
        // Lowered: kept.
        let low = ExportLimits { timeout_s: 10, max_rows: 100, max_mb: 1 };
        assert_eq!(limits(r#"{"productionExport": {"timeoutS": 10, "maxRows": 100, "maxMb": 1}}"#).export_for(Some("production")), low);
        // A file from before Production had its own: the ceiling.
        assert_eq!(limits(&format!(r#"{{"export": {big}}}"#)).production_export, PRODUCTION_EXPORT);
        // What Settings saves goes through the same clamp (mcp_set_limits).
        assert_eq!(Limits { production_export: ExportLimits { timeout_s: 9_999, max_rows: 9_999_999, max_mb: 9_999 }, ..Limits::default() }.clamped().production_export, PRODUCTION_EXPORT);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
