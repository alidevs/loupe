// Non-sensitive connection settings in the app config dir; passwords in the macOS Keychain.
use crate::error::{DbError, Res};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const ENVIRONMENTS: [&str; 3] = ["production", "staging", "local"];

#[cfg_attr(test, allow(dead_code))] // unit tests keep credentials in memory
const SERVICE: &str = crate::identity::ID;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConnConfig {
    pub id: String,
    pub name: String,
    pub engine: String, // postgres | mysql
    pub host: String,
    pub port: u16,
    pub database: String,
    pub user: String,
    pub ssl: String, // disable | prefer | require | verify-ca | verify-full
    pub ssl_root_cert: Option<String>,
    /// The CA file's bytes as checked when a path came from the window (grants.rs): the driver gets exactly these.
    /// Never saved and never sent to the window.
    #[serde(skip)]
    pub ssl_root_cert_pem: Option<Vec<u8>>,
    /// production | staging | local. Context for the UI; the one restriction it carries is agent writes below. None: not chosen yet.
    #[serde(default)]
    pub environment: Option<String>,
    /// Production only: coding agents (Loupe MCP) may be given Read & write on this connection. Off by default and per
    /// connection; the backend checks it from this file, not from the UI. Loupe's own Write Mode and cell editing never
    /// read it: they follow the database account's privileges. The name is kept so saved connections need no migration.
    /// A guard against accidents, not a security boundary: whoever can edit this file or label the connection can change it.
    #[serde(default)]
    pub allow_write: bool,
}

impl ConnConfig {
    pub fn validate(&self) -> Res<()> {
        if self.engine != "postgres" && self.engine != "mysql" {
            return Err(DbError::input(format!("Unknown engine {}", self.engine)));
        }
        if self.host.trim().is_empty() || self.user.trim().is_empty() || self.port == 0 {
            return Err(DbError::input("Host, port and user are required."));
        }
        if !["disable", "prefer", "require", "verify-ca", "verify-full"].contains(&self.ssl.as_str()) {
            return Err(DbError::input(format!("Unknown TLS mode {}.", self.ssl)));
        }
        if !self.environment.as_deref().is_none_or(|e| ENVIRONMENTS.contains(&e)) {
            return Err(DbError::input("Environment must be production, staging or local."));
        }
        Ok(())
    }
}

pub fn file(dir: &Path) -> PathBuf {
    dir.join("connections.json")
}

/// Connections on this machine are local until the user says otherwise.
pub fn is_loopback(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    h == "localhost" || h == "127.0.0.1" || h == "::1"
}

fn read(dir: &Path) -> Res<Vec<ConnConfig>> {
    match std::fs::read_to_string(file(dir)) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| DbError::input(format!("Could not read connections.json: {e}"))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(DbError::input(format!("Could not read connections.json: {e}"))),
    }
}

/// The environment an unset connection unambiguously has: local on this machine, or the one in the
/// " (Production)" / " (Staging)" suffix Loupe's earlier Tabularis import added to shared names.
fn inferred(c: &ConnConfig) -> Option<&'static str> {
    if c.environment.is_some() {
        return None;
    }
    if is_loopback(&c.host) {
        return Some("local");
    }
    let name = c.name.trim_end();
    [(" (Production)", "production"), (" (Staging)", "staging")].into_iter().find(|(suffix, _)| name.ends_with(suffix)).map(|(_, env)| env)
}

/// Saves are serialized, so the migration in `load` never overwrites a connection saved a moment ago.
static WRITE: Mutex<()> = Mutex::new(());

pub fn load(dir: &Path) -> Res<Vec<ConnConfig>> {
    let all = read(dir)?;
    if !all.iter().any(|c| inferred(c).is_some()) {
        return Ok(all);
    }
    let _held = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = read(dir)?; // may have been saved since
    for c in all.iter_mut() {
        if let Some(env) = inferred(c) {
            c.environment = Some(env.into());
        }
    }
    // Best effort: when saving fails the same migration runs again on the next load.
    let _ = write(dir, &all);
    Ok(all)
}

pub fn store(dir: &Path, all: &[ConnConfig]) -> Res<()> {
    let _held = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    write(dir, all)
}

/// Write a new file and rename it into place, so a crash never leaves half a connections.json.
fn write(dir: &Path, all: &[ConnConfig]) -> Res<()> {
    std::fs::create_dir_all(dir).map_err(|e| DbError::input(format!("Could not create {}: {e}", dir.display())))?;
    let tmp = dir.join(format!("connections.{}.tmp", uuid::Uuid::new_v4().simple()));
    let json = serde_json::to_string_pretty(all).expect("settings serialize");
    std::fs::write(&tmp, json).and_then(|_| std::fs::rename(&tmp, file(dir))).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        DbError::input(format!("Could not save connections.json: {e}"))
    })
}

// Credentials. A release build uses the user's Keychain through `keyring`, as it always has. A debug build reaches only
// the sandbox's own keychain file, by path (devguard): never the search list, so never the installed Loupe's items.
// Unit tests keep them in memory and touch no Keychain at all.
// So debug and test builds still declare `keyring` wanted (Cargo's unused-dependency lint), without using it.
#[cfg(any(debug_assertions, test))]
use keyring as _;
#[cfg(all(not(debug_assertions), not(test)))]
fn entry(id: &str) -> Res<keyring::Entry> {
    keyring::Entry::new(SERVICE, id).map_err(|e| DbError::new("keychain", format!("Keychain unavailable: {e}")))
}

/// A missing item may still be waiting for the identity migration (a keychain locked at launch): it runs again, then
/// the item is looked up once more.
#[cfg(all(not(debug_assertions), not(test)))]
pub fn read_password(id: &str) -> Res<Option<String>> {
    let read = || match entry(id)?.get_password() {
        Ok(p) => Ok(Some(p)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(DbError::new("keychain", format!("Could not read the password from the Keychain: {e}"))),
    };
    match read()? {
        None if crate::identity::retry_keychain(id) => read(),
        found => Ok(found),
    }
}

#[cfg(all(not(debug_assertions), not(test)))]
pub fn write_password(id: &str, password: &str) -> Res<()> {
    crate::identity::settle(id);
    entry(id)?.set_password(password).map_err(|e| DbError::new("keychain", format!("Could not save the password to the Keychain: {e}")))
}

#[cfg(all(not(debug_assertions), not(test)))]
pub fn delete_password(id: &str) -> Res<()> {
    crate::identity::settle(id);
    match entry(id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(DbError { detail: Some(e.to_string()), ..DbError::new("keychain", format!("Could not remove the password from the Keychain: {e}")) }),
    }
}

#[cfg(all(debug_assertions, not(test)))]
mod sandboxed {
    use super::SERVICE;
    use crate::error::{DbError, Res};
    use security_framework::os::macos::keychain::SecKeychain;
    use security_framework::os::macos::passwords::find_generic_password;

    /// errSecItemNotFound
    const NOT_FOUND: i32 = -25300;

    fn keychain() -> Res<SecKeychain> {
        let s = crate::devguard::sandbox().map_err(|e| DbError::new("keychain", e))?;
        SecKeychain::open(&s.keychain).map_err(|e| DbError::new("keychain", format!("Development keychain unavailable: {e}")))
    }

    pub fn read_password(id: &str) -> Res<Option<String>> {
        match find_generic_password(Some(&[keychain()?]), SERVICE, id) {
            Ok((p, _)) => Ok(Some(String::from_utf8_lossy(p.as_ref()).into_owned())),
            Err(e) if e.code() == NOT_FOUND => Ok(None),
            Err(e) => Err(DbError::new("keychain", format!("Could not read the password from the development keychain: {e}"))),
        }
    }

    pub fn write_password(id: &str, password: &str) -> Res<()> {
        keychain()?.set_generic_password(SERVICE, id, password.as_bytes()).map_err(|e| DbError::new("keychain", format!("Could not save the password to the development keychain: {e}")))
    }

    pub fn delete_password(id: &str) -> Res<()> {
        match find_generic_password(Some(&[keychain()?]), SERVICE, id) {
            Ok((_, item)) => {
                item.delete();
                Ok(())
            }
            Err(e) if e.code() == NOT_FOUND => Ok(()),
            Err(e) => Err(DbError { detail: Some(e.to_string()), ..DbError::new("keychain", format!("Could not remove the password from the development keychain: {e}")) }),
        }
    }
}
#[cfg(all(debug_assertions, not(test)))]
pub use sandboxed::{delete_password, read_password, write_password};

#[cfg(test)]
mod in_memory {
    use crate::error::Res;
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};

    static STORE: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

    pub fn read_password(id: &str) -> Res<Option<String>> {
        Ok(STORE.lock().unwrap().get(id).cloned())
    }
    pub fn write_password(id: &str, password: &str) -> Res<()> {
        STORE.lock().unwrap().insert(id.to_string(), password.to_string());
        Ok(())
    }
    pub fn delete_password(id: &str) -> Res<()> {
        STORE.lock().unwrap().remove(id);
        Ok(())
    }
}
#[cfg(test)]
pub use in_memory::{delete_password, read_password, write_password};

#[cfg(test)]
mod tests {
    use super::*;

    fn conn(host: &str, environment: Option<&str>) -> ConnConfig {
        ConnConfig { id: host.into(), name: host.into(), engine: "postgres".into(), host: host.into(), port: 5432, user: "u".into(), ssl: "prefer".into(), environment: environment.map(Into::into), ..Default::default() }
    }

    #[test]
    fn loopback_connections_become_local_once_and_stay_saved() {
        let dir = std::env::temp_dir().join(format!("loupe-settings-{}", uuid::Uuid::new_v4()));
        let named = |name: &str| ConnConfig { name: name.into(), ..conn("db.example.com", None) };
        store(&dir, &[conn("127.0.0.1", None), conn("LOCALHOST", None), conn("::1", None), conn("db.example.com", None), conn("127.0.0.1", Some("production")), named("Core (Production)"), named("Core (Staging)"), named("Production notes")]).unwrap();
        let envs = |all: &[ConnConfig]| all.iter().map(|c| c.environment.clone()).collect::<Vec<_>>();
        let want = [Some("local".to_string()), Some("local".into()), Some("local".into()), None, Some("production".into()), Some("production".into()), Some("staging".into()), None];
        assert_eq!(envs(&load(&dir).unwrap()), want);
        assert_eq!(envs(&read(&dir).unwrap()), want); // saved, not just returned
        assert!(conn("x", Some("prod")).validate().is_err());
        assert!(conn("x", Some("staging")).validate().is_ok());
        // A file written before environments existed still loads.
        std::fs::write(file(&dir), r#"[{"id":"a","name":"a","engine":"mysql","host":"h","port":1,"database":"","user":"u","ssl":"prefer","sslRootCert":null}]"#).unwrap();
        assert_eq!(load(&dir).unwrap()[0].environment, None);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
