//! Loupe's identity: io.github.alidevs.loupe since 0.15.4, dev.loupe.prototype before. At launch, before anything opens
//! a file, a window or the Keychain, an upgrade carries the earlier identity's data across, once:
//!
//! - Application Support (connections, dashboards, history, AI Activity, MCP policy): copied to a staging folder with
//!   the journal inside, then renamed into place, so the new folder appears complete or not at all.
//! - WebKit storage (workspace tabs, SQL tabs, settings, pins), the same way, before the webview exists.
//! - User defaults: keys the new domain lacks.
//! - Keychain items, by the helper (src-tauri/helper/identity-migrate.swift): only items of connections and clients the
//!   new Loupe still has, never over an item it already has, never one it saved or removed itself (`settled`).
//!
//! The journal (identity-migration.json in the new folder) decides what is done, never the presence of a folder. The
//! earlier identity's data and Keychain items are only read, so going back to an earlier Loupe finds them as they were,
//! except that a client or permission revoked here is revoked there too (mcp::narrow_legacy).
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

/// The bundle identifier (tauri.conf.json), the Keychain service and the data folder's name.
pub const ID: &str = "io.github.alidevs.loupe";
/// Loupe's identifier up to 0.15.3.
pub const LEGACY: &str = "dev.loupe.prototype";
const JOURNAL: &str = "identity-migration.json";
const HELPER: &str = "Helpers/loupe-identity-migrate";

#[derive(Clone, Debug)]
pub struct Paths {
    /// ~/Library/Application Support
    support: PathBuf,
    /// ~/Library/WebKit
    webkit: PathBuf,
}

impl Paths {
    pub fn of_home(home: &Path) -> Self {
        Paths { support: home.join("Library/Application Support"), webkit: home.join("Library/WebKit") }
    }
    /// The data folder Loupe uses (Tauri's app config dir).
    pub fn data(&self) -> PathBuf {
        self.support.join(ID)
    }
    fn legacy_data(&self) -> PathBuf {
        self.support.join(LEGACY)
    }
    fn journal(&self) -> PathBuf {
        self.data().join(JOURNAL)
    }
}

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Journal {
    pub version: u32,
    /// upgrade: copied from the earlier identity | fresh: nothing to copy | kept: the new folder already existed, left
    /// alone | recovered: the journal was unreadable and was replaced (nothing more is copied: what was settled is unknown)
    pub kind: String,
    /// The Loupe that wrote it first, and when.
    pub app: String,
    pub at: i64,
    /// pending | copied | kept (already there) | absent (nothing to copy)
    pub webkit: String,
    pub defaults: bool,
    pub keychain: KeychainStep,
    /// Accounts the new Loupe saved or removed itself before the Keychain step finished: never copied after that.
    pub settled: BTreeSet<String>,
}

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct KeychainStep {
    pub done: bool,
    pub at: i64,
    /// The helper's last answer per account: copied | present | absent are final; anything else is tried again.
    pub accounts: BTreeMap<String, String>,
    pub error: Option<String>,
}

fn is_final(status: &str) -> bool {
    matches!(status, "copied" | "present" | "absent")
}

fn read_journal(path: &Path) -> Result<Option<Journal>, String> {
    match std::fs::read_to_string(path) {
        Ok(s) => serde_json::from_str(&s).map(Some).map_err(|e| format!("Could not read {}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Could not read {}: {e}", path.display())),
    }
}

fn sync_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::File::open(dir)?.sync_all()
}

/// Write a new file, flush it, rename it into place and flush the folder: after a crash the journal is the old one or
/// the new one, never half of either.
fn write_journal(dir: &Path, j: &Journal) -> Result<(), String> {
    use std::io::Write;
    let tmp = dir.join(format!("{JOURNAL}.{}.tmp", std::process::id()));
    let body = serde_json::to_vec_pretty(j).expect("journal serializes");
    (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(&body)?;
        f.sync_all()?;
        std::fs::rename(&tmp, dir.join(JOURNAL))?;
        sync_dir(dir)
    })()
    .map_err(|e: std::io::Error| {
        let _ = std::fs::remove_file(&tmp);
        format!("Could not save {}: {e}", dir.join(JOURNAL).display())
    })
}

/// Copy a folder: files (flushed), folders and symlinks; sockets (mcp.sock) are left out.
fn copy_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::FileTypeExt;
    std::fs::create_dir(dst)?;
    for e in std::fs::read_dir(src)? {
        let e = e?;
        let (from, to, t) = (e.path(), dst.join(e.file_name()), e.file_type()?);
        if t.is_dir() {
            copy_tree(&from, &to)?;
        } else if t.is_symlink() {
            std::os::unix::fs::symlink(std::fs::read_link(&from)?, &to)?;
        } else if t.is_file() {
            std::fs::copy(&from, &to)?;
            std::fs::File::open(&to)?.sync_all()?;
        } else if !t.is_socket() {
            // fifos, devices: nothing Loupe makes
        }
    }
    sync_dir(dst)
}

/// Copy `src` into a staging folder next to `dst`, then rename it into place.
fn copy_into_place(src: &Path, dst: &Path, prepare_staging: impl FnOnce(&Path) -> Result<(), String>) -> Result<(), String> {
    let staging = PathBuf::from(format!("{}.migrating", dst.display()));
    if staging.exists() {
        std::fs::remove_dir_all(&staging).map_err(|e| format!("Could not remove {}: {e}", staging.display()))?;
    }
    copy_tree(src, &staging).map_err(|e| format!("Could not copy {} to {}: {e}", src.display(), staging.display()))?;
    prepare_staging(&staging)?;
    abort_point("copied");
    std::fs::rename(&staging, dst).map_err(|e| format!("Could not move {} into place: {e}", staging.display()))?;
    if let Some(parent) = dst.parent() {
        let _ = sync_dir(parent);
    }
    Ok(())
}

/// Test hook for the crash-recovery matrix (RELEASING.md): LOUPE_TEST_ABORT=<point> stops the process there, as a crash
/// or power loss would. Points: the migration's steps here, and a policy save or revocation in mcp.
pub(crate) fn abort_point(name: &str) {
    if std::env::var("LOUPE_TEST_ABORT").is_ok_and(|v| v == name) {
        std::process::abort();
    }
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Ready(Journal),
    /// The earlier Loupe is running: its files are not copied while it may write them.
    LegacyRunning,
}

/// The file steps (data, WebKit), with the migration lock held. Every step the journal records as done is skipped;
/// a step interrupted before its rename starts over from its source.
pub fn prepare(p: &Paths, version: &str, now: i64, legacy_running: &dyn Fn() -> bool) -> Result<Outcome, String> {
    let fresh = |kind: &str, webkit: &str, defaults: bool, done: bool| Journal {
        version: 1,
        kind: kind.into(),
        app: version.into(),
        at: now,
        webkit: webkit.into(),
        defaults,
        keychain: KeychainStep { done, at: if done { now } else { 0 }, ..Default::default() },
        settled: BTreeSet::new(),
    };
    let data = p.data();
    let mut j = match read_journal(&p.journal()) {
        Ok(Some(j)) => j,
        Ok(None) if data.exists() => {
            let j = fresh("kept", "kept", false, false);
            write_journal(&data, &j)?;
            j
        }
        Ok(None) if p.legacy_data().is_dir() => {
            if legacy_running() {
                return Ok(Outcome::LegacyRunning);
            }
            let j = fresh("upgrade", "pending", false, false);
            copy_into_place(&p.legacy_data(), &data, |staging| write_journal(staging, &j))?;
            abort_point("data");
            j
        }
        Ok(None) => {
            std::fs::create_dir_all(&data).map_err(|e| format!("Could not create {}: {e}", data.display()))?;
            let j = fresh("fresh", "absent", true, true);
            write_journal(&data, &j)?;
            j
        }
        Err(e) => {
            eprintln!("Loupe: {e}; replaced, nothing more is migrated.");
            let mut j = fresh("recovered", "kept", true, true);
            j.keychain.error = Some(e);
            write_journal(&data, &j)?;
            j
        }
    };
    if j.webkit == "pending" {
        let (old, new) = (p.webkit.join(LEGACY), p.webkit.join(ID));
        j.webkit = if new.exists() {
            // Renamed into place by an interrupted run: the webview has never used it (it opens only after this).
            "kept"
        } else if old.is_dir() {
            if legacy_running() {
                return Ok(Outcome::LegacyRunning);
            }
            copy_into_place(&old, &new, |_| Ok(()))?;
            abort_point("webkit");
            "copied"
        } else {
            "absent"
        }
        .into();
        write_journal(&data, &j)?;
    }
    Ok(Outcome::Ready(j))
}

/// The Keychain accounts the data in `dir` refers to: every connection's password, the MCP grants, each client's secret.
pub fn referenced(dir: &Path) -> BTreeSet<String> {
    let json = |name: &str| std::fs::read_to_string(dir.join(name)).ok().and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    let mut out = BTreeSet::from(["mcp-grants".to_string()]);
    if let Some(serde_json::Value::Array(conns)) = json("connections.json") {
        out.extend(conns.iter().filter_map(|c| c.get("id")?.as_str().map(String::from)));
    }
    if let Some(clients) = json("mcp.json").and_then(|p| p.get("clients")?.as_array().cloned()) {
        out.extend(clients.iter().filter_map(|c| Some(format!("mcp-client.{}", c.get("id")?.as_str()?))));
    }
    out
}

/// What the Keychain step still has to ask the helper about.
pub fn wanted(dir: &Path, j: &Journal) -> Vec<String> {
    referenced(dir).into_iter().filter(|a| !j.settled.contains(a) && !j.keychain.accounts.get(a).is_some_and(|s| is_final(s))).collect()
}

/// One Keychain step: ask the helper about every wanted account and record its answers. `verify` reads a copied item
/// the way Loupe will (prompts off).
pub fn keychain_step(dir: &Path, j: &mut Journal, now: i64, helper: &dyn Fn(&[String]) -> Result<String, String>, verify: &dyn Fn(&str) -> bool) {
    let want = wanted(dir, j);
    if !want.is_empty() {
        match helper(&want) {
            Ok(out) => {
                j.keychain.error = None;
                for line in out.lines() {
                    if let Some((account, status)) = line.split_once('\t') {
                        if want.iter().any(|a| a == account) {
                            j.keychain.accounts.insert(account.into(), status.into());
                        }
                    }
                }
                let unread: Vec<&String> = want.iter().filter(|a| j.keychain.accounts.get(*a).is_some_and(|s| s == "copied") && !verify(a)).collect();
                if !unread.is_empty() {
                    j.keychain.error = Some(format!("copied but not readable without a prompt: {}", unread.len()));
                }
            }
            Err(e) => j.keychain.error = Some(e),
        }
    }
    j.keychain.done = wanted(dir, j).is_empty();
    j.keychain.at = now;
}

/* At launch ---------------------------------------------------------------------------------------------------------- */

static PATHS: OnceLock<Paths> = OnceLock::new();
static KEYCHAIN_DONE: AtomicBool = AtomicBool::new(false);
/// Serializes this process's own journal updates; the flock serializes processes.
#[cfg_attr(any(debug_assertions, test), allow(dead_code))] // credentials go through it in release builds only (settings.rs)
static HELD: Mutex<()> = Mutex::new(());

/// The migration lock: an exclusive flock on ~/Library/Application Support (no file of its own to leave behind).
struct Lock(std::fs::File);
impl Lock {
    fn take(p: &Paths) -> Option<Lock> {
        use std::os::fd::AsRawFd;
        std::fs::create_dir_all(&p.support).ok()?;
        let f = std::fs::File::open(&p.support).ok()?;
        // SAFETY: flock on an fd this File owns; released when the File closes.
        (unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX) } == 0).then_some(Lock(f))
    }
}
impl Drop for Lock {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        // SAFETY: as above.
        unsafe { libc::flock(self.0.as_raw_fd(), libc::LOCK_UN) };
    }
}

/// Before Tauri starts: carry the earlier identity's data across (see the top of this file). A failure stops Loupe
/// with a message rather than starting it empty.
pub fn migrate() {
    let Some(home) = std::env::var_os("HOME") else { return };
    let p = Paths::of_home(Path::new(&home));
    let _ = PATHS.set(p.clone());
    let Some(lock) = Lock::take(&p) else { return fail(&format!("Could not lock {}.", p.support.display())) };
    loop {
        match prepare(&p, env!("CARGO_PKG_VERSION"), crate::history::now_ms(), &|| !legacy_pids().is_empty()) {
            Ok(Outcome::Ready(mut j)) => {
                if !j.defaults {
                    merge_defaults();
                    j.defaults = true;
                    if let Err(e) = write_journal(&p.data(), &j) {
                        return fail(&e);
                    }
                }
                if !j.keychain.done {
                    keychain_step(&p.data(), &mut j, crate::history::now_ms(), &run_helper, &verify);
                    abort_point("keychain");
                    // Not fatal: the step is tried again when a missing item is read, and at the next launch.
                    if let Err(e) = write_journal(&p.data(), &j) {
                        eprintln!("Loupe: {e}");
                    }
                }
                KEYCHAIN_DONE.store(j.keychain.done, Ordering::SeqCst);
                drop(lock);
                return;
            }
            Ok(Outcome::LegacyRunning) => {
                if !quit_legacy() {
                    std::process::exit(0);
                }
            }
            Err(e) => return fail(&e),
        }
    }
}

/// The earlier Loupe's data folder, when it exists (after a migration it is kept for going back).
pub fn legacy_dir() -> Option<PathBuf> {
    PATHS.get().map(Paths::legacy_data).filter(|d| d.is_dir())
}

#[cfg_attr(any(debug_assertions, test), allow(dead_code))]
fn update(edit: impl FnOnce(&Path, &mut Journal)) {
    let Some(p) = PATHS.get() else { return };
    if KEYCHAIN_DONE.load(Ordering::SeqCst) {
        return;
    }
    let _held = HELD.lock().unwrap_or_else(|e| e.into_inner());
    let Some(_lock) = Lock::take(p) else { return };
    let Ok(Some(mut j)) = read_journal(&p.journal()) else { return };
    edit(&p.data(), &mut j);
    KEYCHAIN_DONE.store(j.keychain.done, Ordering::SeqCst);
    if let Err(e) = write_journal(&p.data(), &j) {
        eprintln!("Loupe: {e}");
    }
}

/// Loupe saved or removed this account's item itself: the Keychain step must never bring the earlier one back.
#[cfg_attr(any(debug_assertions, test), allow(dead_code))]
pub fn settle(account: &str) {
    update(|dir, j| {
        j.settled.insert(account.into());
        j.keychain.done = wanted(dir, j).is_empty();
    });
}

/// An item Loupe looked for is missing and may still be waiting to be copied (the keychain was locked at launch, say):
/// run the Keychain step again. A locked keychain is unlocked first the way reading any item would (the system asks for
/// its password), unless prompts are off. True when it ran.
#[cfg_attr(any(debug_assertions, test), allow(dead_code))]
pub fn retry_keychain(account: &str) -> bool {
    if PATHS.get().is_none() || KEYCHAIN_DONE.load(Ordering::SeqCst) {
        return false;
    }
    let mut ran = false;
    update(|dir, j| {
        if wanted(dir, j).iter().any(|a| a == account) {
            keychain_step(dir, j, crate::history::now_ms(), &run_helper, &verify);
            if j.keychain.error.as_deref() == Some(LOCKED) && unlock() {
                keychain_step(dir, j, crate::history::now_ms(), &run_helper, &verify);
            }
            ran = true;
        }
    });
    ran
}

/// May the MCP grants be adopted from mcp.json when the Keychain has none? Only when no earlier grants exist that
/// could not be carried across: otherwise adopting would turn on what the user may have turned off.
pub fn may_adopt_grants() -> bool {
    let Some(p) = PATHS.get() else { return true };
    match read_journal(&p.journal()) {
        Ok(Some(j)) => j.kind == "fresh" || j.settled.contains("mcp-grants") || j.keychain.accounts.get("mcp-grants").is_some_and(|s| s == "absent"),
        _ => false,
    }
}

/// For the MCP bridge (which never migrates): has this Mac's Loupe not finished moving to the new identity yet?
pub fn unfinished(home: &Path) -> bool {
    !matches!(read_journal(&Paths::of_home(home).journal()), Ok(Some(j)) if j.keychain.done)
}

fn helper_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    Some(exe.parent()?.parent()?.join(HELPER)).filter(|p| p.is_file())
}

fn run_helper(accounts: &[String]) -> Result<String, String> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let path = helper_path().ok_or("the migration helper is not in this build")?;
    let mut child = Command::new(&path).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| format!("cannot start the migration helper: {e}"))?;
    let input = accounts.join("\n") + "\n";
    let _ = child.stdin.take().expect("piped").write_all(input.as_bytes());
    let out = child.wait_with_output().map_err(|e| format!("the migration helper failed: {e}"))?;
    match out.status.code() {
        Some(0) => Ok(String::from_utf8_lossy(&out.stdout).into_owned()),
        Some(75) => Err(LOCKED.into()),
        c => Err(format!("the migration helper stopped ({c:?})")),
    }
}

#[cfg(all(not(debug_assertions), not(test)))]
fn verify(account: &str) -> bool {
    let _quiet = security_framework::os::macos::keychain::SecKeychain::disable_user_interaction();
    security_framework::passwords::get_generic_password(ID, account).is_ok()
}

#[cfg(any(debug_assertions, test))]
fn verify(_: &str) -> bool {
    true // debug builds have no helper; their credentials live in the sandbox keychain (settings.rs)
}

const LOCKED: &str = "the keychain is locked";

/// Ask the system to unlock the default keychain (its own password prompt). False when it stays locked or prompts are
/// off (MCP grants are read with prompts off).
#[cfg(all(not(debug_assertions), not(test)))]
fn unlock() -> bool {
    security_framework::os::macos::keychain::SecKeychain::default().and_then(|mut k| k.unlock(None)).is_ok()
}

#[cfg(any(debug_assertions, test))]
fn unlock() -> bool {
    false
}

/// User defaults the new domain does not have yet (open/save panel state); its own keys win.
#[cfg(target_os = "macos")]
fn merge_defaults() {
    use objc2_foundation::{NSMutableDictionary, NSString, NSUserDefaults};
    let d = NSUserDefaults::standardUserDefaults();
    let Some(old) = d.persistentDomainForName(&NSString::from_str(LEGACY)) else { return };
    let merged = NSMutableDictionary::dictionaryWithDictionary(&old);
    if let Some(new) = d.persistentDomainForName(&NSString::from_str(ID)) {
        merged.addEntriesFromDictionary(&new);
    }
    // SAFETY: a property-list dictionary read from user defaults, as the domain expects.
    unsafe { d.setPersistentDomain_forName(&merged, &NSString::from_str(ID)) };
}

#[cfg(not(target_os = "macos"))]
fn merge_defaults() {}

/// Running instances of the earlier Loupe.
#[cfg(target_os = "macos")]
fn legacy_pids() -> Vec<i32> {
    use objc2_app_kit::NSRunningApplication;
    use objc2_foundation::NSString;
    NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(LEGACY)).iter().map(|a| a.processIdentifier()).filter(|&pid| alive(pid)).collect()
}

#[cfg(not(target_os = "macos"))]
fn legacy_pids() -> Vec<i32> {
    vec![]
}

fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    pid > 0 && unsafe { libc::kill(pid, 0) } == 0
}

/// Ask to quit the earlier Loupe (it asks about open transactions itself) and wait for it. False: the user declined.
#[cfg(target_os = "macos")]
fn quit_legacy() -> bool {
    use objc2_app_kit::NSRunningApplication;
    use objc2_foundation::NSString;
    if alert("Quit the earlier Loupe to finish updating", "An earlier version of Loupe is still open. Once it quits, Loupe moves your connections, history and settings to the new version. The earlier version's data is kept unchanged.", "Quit Earlier Loupe", Some("Cancel")) != 0 {
        return false;
    }
    for a in NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(LEGACY)).iter() {
        a.terminate();
    }
    // Up to a minute: it may be asking about open transactions. Still running then: the alert comes back.
    for _ in 0..240 {
        if legacy_pids().is_empty() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    true
}

#[cfg(not(target_os = "macos"))]
fn quit_legacy() -> bool {
    false
}

fn fail(e: &str) {
    eprintln!("Loupe: {e}");
    // The earlier Loupe's data is only ever read, so it is unchanged. A fresh install has no earlier folder to point at.
    let kept = if legacy_dir().is_some() { format!(" Your connections, history and settings are unchanged in ~/Library/Application Support/{LEGACY}.") } else { String::new() };
    alert("Loupe could not finish updating", &format!("{e}\n\nOpen Loupe again to retry.{kept}"), "Quit", None);
    std::process::exit(1);
}

/// A system alert, before any window exists (CFUserNotification needs no NSApplication, which Tauri creates later): a
/// question with an alternate button, a stop alert without. Returns 0 for the default button, 1 for the alternate.
#[cfg(target_os = "macos")]
fn alert(header: &str, message: &str, default: &str, alternate: Option<&str>) -> usize {
    use objc2_core_foundation::{CFString, CFUserNotification};
    let (h, m, d) = (CFString::from_str(header), CFString::from_str(message), CFString::from_str(default));
    let alt = alternate.map(CFString::from_str);
    // kCFUserNotificationNoteAlertLevel, kCFUserNotificationStopAlertLevel
    let level = if alt.is_some() { 1 } else { 0 };
    let mut response = 0;
    // SAFETY: every pointer is a live CFString or null; response is a valid out pointer.
    unsafe { CFUserNotification::display_alert(0.0, level, None, None, None, Some(&h), Some(&m), Some(&d), alt.as_deref(), None, &mut response) };
    response & 3
}

#[cfg(not(target_os = "macos"))]
fn alert(_: &str, _: &str, _: &str, _: Option<&str>) -> usize {
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Home(PathBuf);
    impl Home {
        fn new() -> Self {
            // Short: the socket path below must fit a sockaddr_un.
            let d = PathBuf::from(format!("/tmp/li-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]));
            std::fs::create_dir_all(d.join("Library/Application Support")).unwrap();
            Home(d)
        }
        fn paths(&self) -> Paths {
            Paths::of_home(&self.0)
        }
        /// An earlier Loupe's data: settings, SQLite with WAL, a socket, a nested folder, WebKit storage.
        fn legacy(&self) {
            let d = self.paths().legacy_data();
            std::fs::create_dir_all(d.join("script-runs/x")).unwrap();
            std::fs::write(d.join("connections.json"), r#"[{"id":"c1"},{"id":"c2"}]"#).unwrap();
            std::fs::write(d.join("mcp.json"), r#"{"enabled":true,"permissions":{"c1":"read"},"clients":[{"id":"k1","kind":"omp","createdAt":1}]}"#).unwrap();
            std::fs::write(d.join("history.db"), b"db").unwrap();
            std::fs::write(d.join("history.db-wal"), b"wal").unwrap();
            std::fs::write(d.join("script-runs/x/run.json"), b"{}").unwrap();
            let _ = std::os::unix::net::UnixListener::bind(d.join("mcp.sock")).unwrap();
            let w = self.0.join("Library/WebKit").join(LEGACY).join("WebsiteData/Default");
            std::fs::create_dir_all(&w).unwrap();
            std::fs::write(w.join("salt"), b"salt").unwrap();
        }
    }
    impl Drop for Home {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn ready(o: Result<Outcome, String>) -> Journal {
        match o.unwrap() {
            Outcome::Ready(j) => j,
            o => panic!("{o:?}"),
        }
    }
    const NO: &dyn Fn() -> bool = &|| false;

    #[test]
    fn identifier_matches_tauri_conf() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"], ID);
    }

    #[test]
    fn fresh_install_needs_nothing() {
        let h = Home::new();
        let j = ready(prepare(&h.paths(), "0.15.4", 1, NO));
        assert_eq!((j.kind.as_str(), j.webkit.as_str(), j.defaults, j.keychain.done), ("fresh", "absent", true, true));
        assert!(h.paths().journal().is_file());
        assert!(!h.paths().legacy_data().exists());
    }

    #[test]
    fn upgrade_copies_everything_but_the_socket_and_keeps_the_original() {
        let h = Home::new();
        h.legacy();
        let p = h.paths();
        let j = ready(prepare(&p, "0.15.4", 1, NO));
        assert_eq!((j.kind.as_str(), j.webkit.as_str(), j.keychain.done), ("upgrade", "copied", false));
        for f in ["connections.json", "mcp.json", "history.db", "history.db-wal", "script-runs/x/run.json"] {
            assert_eq!(std::fs::read(p.data().join(f)).unwrap(), std::fs::read(p.legacy_data().join(f)).unwrap(), "{f}");
        }
        assert!(!p.data().join("mcp.sock").exists());
        assert!(p.legacy_data().join("mcp.sock").exists(), "the original is untouched");
        assert_eq!(std::fs::read(h.0.join("Library/WebKit").join(ID).join("WebsiteData/Default/salt")).unwrap(), b"salt");
        assert!(!PathBuf::from(format!("{}.migrating", p.data().display())).exists());
        // Idempotent: a second launch changes nothing.
        std::fs::write(p.data().join("connections.json"), "[]").unwrap();
        assert_eq!(ready(prepare(&p, "0.15.5", 2, NO)), j);
        assert_eq!(std::fs::read_to_string(p.data().join("connections.json")).unwrap(), "[]", "newer data is never overwritten");
    }

    #[test]
    fn a_running_earlier_loupe_blocks_the_copy() {
        let h = Home::new();
        h.legacy();
        assert_eq!(prepare(&h.paths(), "0.15.4", 1, &|| true).unwrap(), Outcome::LegacyRunning);
        assert!(!h.paths().data().exists());
        assert_eq!(ready(prepare(&h.paths(), "0.15.4", 1, NO)).kind, "upgrade");
    }

    #[test]
    fn interrupted_copies_start_over() {
        let h = Home::new();
        h.legacy();
        let p = h.paths();
        // A crash during the copy left a partial staging folder (no journal inside, not renamed).
        let staging = PathBuf::from(format!("{}.migrating", p.data().display()));
        std::fs::create_dir_all(&staging).unwrap();
        std::fs::write(staging.join("connections.json"), "partial").unwrap();
        let j = ready(prepare(&p, "0.15.4", 1, NO));
        assert_eq!(j.kind, "upgrade");
        assert_eq!(std::fs::read_to_string(p.data().join("connections.json")).unwrap(), r#"[{"id":"c1"},{"id":"c2"}]"#);
        assert!(!staging.exists());
    }

    #[test]
    fn interrupted_after_the_data_rename_finishes_webkit() {
        let h = Home::new();
        h.legacy();
        let p = h.paths();
        let mut j = ready(prepare(&p, "0.15.4", 1, NO));
        // As if it stopped after the data rename (journal: WebKit pending), with or without WebKit renamed into place.
        j.webkit = "pending".into();
        write_journal(&p.data(), &j).unwrap();
        assert_eq!(ready(prepare(&p, "0.15.4", 2, NO)).webkit, "kept");
        std::fs::remove_dir_all(h.0.join("Library/WebKit").join(ID)).unwrap();
        write_journal(&p.data(), &j).unwrap();
        assert_eq!(ready(prepare(&p, "0.15.4", 2, NO)).webkit, "copied");
    }

    #[test]
    fn existing_data_without_journal_is_kept_and_an_unreadable_journal_copies_nothing_more() {
        let h = Home::new();
        h.legacy();
        let p = h.paths();
        std::fs::create_dir_all(p.data()).unwrap();
        std::fs::write(p.data().join("connections.json"), "[]").unwrap();
        let j = ready(prepare(&p, "0.15.4", 1, NO));
        assert_eq!((j.kind.as_str(), j.webkit.as_str()), ("kept", "kept"));
        assert_eq!(std::fs::read_to_string(p.data().join("connections.json")).unwrap(), "[]");
        std::fs::write(p.journal(), "{broken").unwrap();
        let j = ready(prepare(&p, "0.15.4", 2, NO));
        assert_eq!((j.kind.as_str(), j.keychain.done), ("recovered", true));
    }

    #[test]
    fn keychain_step_asks_only_for_live_unsettled_accounts_and_never_twice() {
        let h = Home::new();
        h.legacy();
        let p = h.paths();
        let mut j = ready(prepare(&p, "0.15.4", 1, NO));
        assert_eq!(wanted(&p.data(), &j), ["c1", "c2", "mcp-client.k1", "mcp-grants"]);
        // Locked keychain: nothing recorded, still pending.
        keychain_step(&p.data(), &mut j, 2, &|_| Err(LOCKED.into()), &|_| true);
        assert!(!j.keychain.done && j.keychain.accounts.is_empty());
        // Meanwhile the user deleted c2, revoked k1 and saved c1's password again in the new Loupe.
        std::fs::write(p.data().join("connections.json"), r#"[{"id":"c1"},{"id":"c3"}]"#).unwrap();
        std::fs::write(p.data().join("mcp.json"), r#"{"clients":[]}"#).unwrap();
        j.settled.insert("c1".into());
        let asked = Mutex::new(vec![]);
        keychain_step(&p.data(), &mut j, 3, &|a| {
            asked.lock().unwrap().extend_from_slice(a);
            Ok("c3\tabsent\nmcp-grants\tunreadable -25308\nother\tcopied\n".into())
        }, &|_| true);
        assert_eq!(*asked.lock().unwrap(), ["c3", "mcp-grants"], "deleted, revoked and settled accounts are never asked for");
        assert!(!j.keychain.accounts.contains_key("other"), "answers for accounts not asked about are ignored");
        assert!(!j.keychain.done, "an unreadable item is tried again");
        keychain_step(&p.data(), &mut j, 4, &|a| {
            assert_eq!(a, ["mcp-grants"]);
            Ok("mcp-grants\tcopied\n".into())
        }, &|_| true);
        assert!(j.keychain.done && j.keychain.error.is_none());
        // Done: final answers are never asked about again, even if the item disappears later.
        keychain_step(&p.data(), &mut j, 5, &|_| panic!("asked again"), &|_| true);
    }

    #[test]
    fn copied_items_that_cannot_be_read_back_are_reported() {
        let h = Home::new();
        h.legacy();
        let p = h.paths();
        let mut j = ready(prepare(&p, "0.15.4", 1, NO));
        keychain_step(&p.data(), &mut j, 2, &|a| Ok(a.iter().map(|x| format!("{x}\tcopied\n")).collect()), &|a| a != "c2");
        assert_eq!(j.keychain.error.as_deref(), Some("copied but not readable without a prompt: 1"));
    }

    #[test]
    fn the_lock_excludes_a_second_holder() {
        use std::os::fd::AsRawFd;
        let h = Home::new();
        let p = h.paths();
        let held = Lock::take(&p).unwrap();
        let other = std::fs::File::open(&p.support).unwrap();
        // SAFETY: flock on an fd this File owns.
        assert_ne!(unsafe { libc::flock(other.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }, 0);
        drop(held);
        assert_eq!(unsafe { libc::flock(other.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }, 0);
    }
}
