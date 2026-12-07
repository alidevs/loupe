//! Import from a Tabularis connections export (`tabularis-connections.json`).
//!
//! Format, checked against a real export and Tabularis's own source (`models.rs` ConnectionParams,
//! `pool_manager.rs` TLS parsing):
//! `{ version, groups: [{id, name, ..}], connections: [{ id, name, environment?, group_id?, params }] }`
//! where `params` carries `driver` (postgres | postgresql | mysql | plugin drivers), `host`,
//! `port` (may be null: driver default), `database` (a string, or an array whose first entry is the
//! primary), `username`, `password` (inline, may be empty), `ssl_mode`, `ssl_ca`, `ssl_cert`,
//! `ssl_key`, and tunnel/auth switches (`ssh_enabled`, `k8s_enabled`, `ssm_enabled`, `use_iam_auth`,
//! `enable_cleartext_plugin`). A blank `ssl_mode` means `prefer` for PostgreSQL and `required` for MySQL.
//!
//! Passwords stay in this module: previews only say whether one exists, and the import writes them
//! straight to the Keychain. The source file is only ever read.

use crate::error::{DbError, Res};
use crate::settings::{self, ConnConfig};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    /// Position in the export; stable for a given file.
    pub key: String,
    pub source_name: String,
    /// The name Loupe will use: the source name, or the host when the export has none.
    pub name: String,
    pub driver: String,
    pub engine: Option<String>,
    pub host: String,
    pub port: Option<u16>,
    pub database: String,
    pub user: String,
    pub ssl: Option<String>,
    pub ssl_root_cert: Option<String>,
    pub environment: Option<String>,
    pub group: Option<String>,
    pub has_password: bool,
    /// new | existing | duplicate | unsupported
    pub status: &'static str,
    /// For existing / duplicate: the connection it matches.
    pub matches: Option<String>,
    /// Why it cannot be imported.
    pub blockers: Vec<String>,
    /// Imported, but not exactly as Tabularis had it.
    pub notes: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub file: String,
    pub candidates: Vec<Candidate>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub key: String,
    pub name: String,
    /// imported | skipped | failed
    pub result: &'static str,
    pub message: String,
    pub id: Option<String>,
}

/// Parsed candidate plus the secret that never leaves the backend.
struct Parsed {
    c: Candidate,
    password: Option<String>,
}

fn s<'a>(p: &'a Map<String, Value>, k: &str) -> &'a str {
    p.get(k).and_then(Value::as_str).map(str::trim).unwrap_or("")
}
fn on(p: &Map<String, Value>, k: &str) -> bool {
    p.get(k).and_then(Value::as_bool).unwrap_or(false)
}
/// Set to something other than null / false / "" / [] / {}.
fn set(v: &Value) -> bool {
    match v {
        Value::Null | Value::Bool(false) => false,
        Value::String(s) => !s.trim().is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
        _ => true,
    }
}

/// Tabularis's TLS mode to Loupe's, with Tabularis's blank defaults. None: not a mode Tabularis accepts.
fn tls(engine: &str, raw: &str) -> Option<&'static str> {
    let m = raw.trim().to_ascii_lowercase();
    if engine == "postgres" {
        Some(match m.as_str() {
            "" | "prefer" | "allow" => "prefer", // Tabularis treats allow as prefer
            "disable" => "disable",
            "require" => "require",
            "verify-ca" => "verify-ca",
            "verify-full" => "verify-full",
            _ => return None,
        })
    } else {
        Some(match m.as_str() {
            "disabled" | "disable" => "disable",
            "preferred" | "prefer" => "prefer",
            "" | "required" | "require" => "require",
            "verify_ca" | "verify-ca" => "verify-ca",
            "verify_identity" | "verify-identity" | "verify-full" => "verify-full",
            _ => return None,
        })
    }
}

/// Tabularis's environment label to Loupe's. None: no environment, or one Loupe has no equivalent for.
fn env(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "production" => Some("production"),
        "staging" => Some("staging"),
        "development" | "dev" | "local" => Some("local"),
        _ => None,
    }
}

/// Settings Loupe either honours or that are inert when their switch is off.
const KNOWN: &[&str] = &[
    "driver", "host", "port", "username", "password", "database", "ssl_mode", "ssl_ca", "ssl_cert", "ssl_key",
    "save_in_keychain", "ssh_enabled", "ssh_connection_id", "ssh_host", "ssh_port", "ssh_user", "ssh_password",
    "ssh_key_file", "ssh_key_passphrase", "ssh_allow_passphrase_prompt", "k8s_enabled", "k8s_connection_id",
    "k8s_context", "k8s_namespace", "k8s_resource_type", "k8s_resource_name", "k8s_port", "k8s_kubectl_path",
    "k8s_kubeconfig_path", "ssm_enabled", "ssm_target", "ssm_profile", "ssm_region", "use_iam_auth",
    "enable_cleartext_plugin", "connection_uri", "connectionUri", "connection_uri_in_keychain",
    "connectionUriInKeychain", "startup_script", "pooler_mode", "pipes_as_concat",
];

fn title(s: &str) -> String {
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
}

fn endpoint(engine: &str, host: &str, port: u16, user: &str, database: &str) -> String {
    format!("{engine}|{}|{port}|{user}|{database}", host.to_ascii_lowercase())
}

/// `file` is the export's file name, `text` its contents (read by the caller from the file the user picked).
fn parse(file: &str, text: &str, existing: &[ConnConfig]) -> Res<(String, Vec<Parsed>)> {
    let root: Value = serde_json::from_str(text).map_err(|_| DbError::input("This file is not valid JSON."))?;
    let conns = root.get("connections").and_then(Value::as_array).ok_or_else(|| DbError::input("This is not a Tabularis connections export: it has no \"connections\" list."))?;
    let groups: HashMap<&str, &str> = root
        .get("groups")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|g| Some((g.get("id")?.as_str()?, g.get("name")?.as_str()?)))
        .collect();

    let mut out: Vec<Parsed> = conns
        .iter()
        .enumerate()
        .map(|(i, conn)| {
            let empty = Map::new();
            let p = conn.get("params").and_then(Value::as_object).unwrap_or(&empty);
            let driver = s(p, "driver").to_string();
            let engine = match driver.as_str() {
                "postgres" | "postgresql" => Some("postgres"),
                "mysql" => Some("mysql"),
                _ => None,
            };
            let source_name = conn.get("name").and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();
            let environment = conn.get("environment").and_then(Value::as_str).and_then(env).map(str::to_string);
            let group = conn.get("group_id").and_then(Value::as_str).and_then(|g| groups.get(g)).map(|g| g.to_string());
            let host = s(p, "host").to_string();
            let databases: Vec<String> = match p.get("database") {
                Some(Value::String(d)) => vec![d.trim().to_string()],
                Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(|d| d.trim().to_string()).collect(),
                _ => vec![],
            };
            let database = databases.first().cloned().unwrap_or_default();
            let password = p.get("password").and_then(Value::as_str).filter(|pw| !pw.is_empty()).map(str::to_string);
            let mut blockers = vec![];
            let mut notes = vec![];

            let Some(engine) = engine else {
                blockers.push(format!("{} connections are not supported. Only PostgreSQL and MySQL are.", if driver.is_empty() { "Unknown".into() } else { title(&driver) }));
                return Parsed { c: Candidate { key: i.to_string(), name: source_name.clone(), source_name, driver, engine: None, host, port: p.get("port").and_then(Value::as_u64).map(|n| n as u16), database, user: s(p, "username").to_string(), ssl: None, ssl_root_cert: None, environment, group, has_password: password.is_some(), status: "unsupported", matches: None, blockers, notes }, password: None };
            };

            let port = match p.get("port").and_then(Value::as_u64) {
                Some(n) if (1..=65535).contains(&n) => n as u16,
                Some(n) => {
                    blockers.push(format!("Port {n} is not valid."));
                    0
                }
                None => {
                    let d = if engine == "postgres" { 5432 } else { 3306 };
                    notes.push(format!("No port in the export; using the {} default, {d}.", if engine == "postgres" { "PostgreSQL" } else { "MySQL" }));
                    d
                }
            };
            if host.is_empty() {
                blockers.push("No host.".into());
            }
            let user = s(p, "username").to_string();
            if user.is_empty() {
                blockers.push("No user name.".into());
            }

            // Transports and authentication Loupe cannot reproduce: importing them as a direct
            // connection would reach a different place, or authenticate differently.
            if on(p, "ssh_enabled") {
                blockers.push("Uses an SSH tunnel, which is not supported.".into());
            }
            if on(p, "k8s_enabled") {
                blockers.push("Uses a Kubernetes port-forward, which is not supported.".into());
            }
            if on(p, "ssm_enabled") {
                blockers.push("Uses AWS SSM port forwarding, which is not supported.".into());
            }
            if on(p, "use_iam_auth") {
                blockers.push("Uses AWS IAM authentication, which is not supported.".into());
            }
            if on(p, "enable_cleartext_plugin") {
                blockers.push("Uses the MySQL cleartext authentication plugin, which is not supported.".into());
            }
            if !s(p, "connection_uri").is_empty() || !s(p, "connectionUri").is_empty() {
                blockers.push("Is defined by a connection URI, which is not imported.".into());
            }

            // TLS: never weaker than Tabularis's. An unknown mode is one Tabularis itself refuses.
            let raw_tls = s(p, "ssl_mode");
            let ssl = tls(engine, raw_tls);
            if ssl.is_none() {
                blockers.push(format!("Unknown TLS mode \"{raw_tls}\"."));
            }
            let verifies = matches!(ssl, Some("verify-ca" | "verify-full"));
            if ssl != Some("disable") && (!s(p, "ssl_cert").is_empty() || !s(p, "ssl_key").is_empty()) {
                blockers.push("Uses a client certificate (mutual TLS), which is not supported.".into());
            }
            let ca = s(p, "ssl_ca");
            let ssl_root_cert = (verifies && !ca.is_empty()).then(|| ca.to_string());
            if let Some(ca) = &ssl_root_cert {
                if !Path::new(ca).is_file() {
                    notes.push(format!("CA file {ca} is not on this Mac; connecting will fail until it is."));
                }
            } else if ssl == Some("verify-ca") {
                notes.push("verify-ca without a CA file: the certificate is checked against the macOS trust store.".into());
            }

            if databases.len() > 1 {
                notes.push(format!("Tabularis browses {} databases here; {database} is opened and the others are listed in the database switcher.", databases.len()));
            }
            if !s(p, "startup_script").is_empty() {
                notes.push("The startup script is not imported and is never run.".into());
            }
            if p.get("pooler_mode").is_some_and(set) {
                notes.push("PgBouncer pooler mode is not imported.".into());
            }
            if p.get("pipes_as_concat") == Some(&Value::Bool(false)) {
                notes.push("The pipes_as_concat = false setting is not imported.".into());
            }
            for (k, v) in p {
                if !KNOWN.contains(&k.as_str()) && set(v) {
                    notes.push(format!("The {k} setting is not imported."));
                }
            }
            if password.is_none() {
                notes.push("No password in the export; you are asked for it when you connect.".into());
            }

            let status = if blockers.is_empty() { "new" } else { "unsupported" };
            Parsed {
                c: Candidate { key: i.to_string(), name: source_name.clone(), source_name, driver, engine: Some(engine.into()), host, port: Some(port), database, user, ssl: ssl.map(str::to_string), ssl_root_cert, environment, group, has_password: password.is_some(), status, matches: None, blockers, notes },
                password,
            }
        })
        .collect();

    // Already in Loupe, or repeated earlier in this file: same engine, host, port, user and database.
    let mut seen: HashMap<String, String> = existing.iter().map(|c| (endpoint(&c.engine, &c.host, c.port, &c.user, &c.database), c.name.clone())).collect();
    let in_loupe: HashSet<String> = seen.keys().cloned().collect();
    for p in out.iter_mut().filter(|p| p.c.status == "new") {
        let key = endpoint(p.c.engine.as_deref().unwrap_or(""), &p.c.host, p.c.port.unwrap_or(0), &p.c.user, &p.c.database);
        match seen.get(&key) {
            Some(name) => {
                p.c.status = if in_loupe.contains(&key) { "existing" } else { "duplicate" };
                p.c.matches = Some(name.clone());
            }
            None => {
                seen.insert(key, p.c.source_name.clone());
            }
        }
    }

    // A connection without a name is known by its host. Names are otherwise kept as Tabularis has them:
    // the environment badge tells two connections with one name apart.
    for p in out.iter_mut().filter(|p| p.c.status == "new" && p.c.source_name.is_empty()) {
        p.c.name = p.c.host.clone();
    }

    Ok((file.to_string(), out))
}

pub fn preview(file: &str, text: &str, existing: &[ConnConfig]) -> Res<Preview> {
    let (file, parsed) = parse(file, text, existing)?;
    Ok(Preview { file, candidates: parsed.into_iter().map(|p| p.c).collect() })
}

/// (connection id, password) for each password written to the Keychain.
pub type Written = Vec<(String, String)>;

/// Import the selected candidates; every connection in the file gets an outcome. `environments`, chosen
/// per key in the UI, wins over the export's own. Existing connections and Keychain items are never
/// changed, and nothing connects.
pub fn import(file: &str, text: &str, dir: &Path, keys: &[String], environments: &HashMap<String, String>) -> Res<(Vec<Outcome>, Written)> {
    let mut all = settings::load(dir)?;
    let (_, parsed) = parse(file, text, &all)?;
    let mut outcomes = vec![];
    let mut added: Vec<(String, String)> = vec![]; // (id, password) written to the Keychain
    for Parsed { c, password } in parsed {
        let outcome = |result, message: String, id| Outcome { key: c.key.clone(), name: c.name.clone(), result, message, id };
        if !keys.contains(&c.key) {
            let why = match c.status {
                "existing" => format!("Already saved as {}.", c.matches.as_deref().unwrap_or("")),
                "duplicate" => format!("Same server, user and database as {} earlier in this file.", c.matches.as_deref().unwrap_or("")),
                "unsupported" => c.blockers.join(" "),
                _ => "Not selected.".into(),
            };
            outcomes.push(outcome("skipped", why, None));
            continue;
        }
        if c.status != "new" {
            let why = if c.status == "unsupported" { c.blockers.join(" ") } else { format!("Already saved as {}.", c.matches.as_deref().unwrap_or("")) };
            outcomes.push(outcome("skipped", why, None));
            continue;
        }
        let cfg = ConnConfig {
            id: uuid::Uuid::new_v4().to_string(),
            name: c.name.clone(),
            engine: c.engine.clone().unwrap_or_default(),
            host: c.host.clone(),
            port: c.port.unwrap_or(0),
            database: c.database.clone(),
            user: c.user.clone(),
            ssl: c.ssl.clone().unwrap_or_default(),
            ssl_root_cert: c.ssl_root_cert.clone(),
            ssl_root_cert_pem: None,
            environment: environments.get(&c.key).cloned().or_else(|| c.environment.clone()),
            allow_write: false,
        };
        if let Err(e) = cfg.validate() {
            outcomes.push(outcome("failed", e.message, None));
            continue;
        }
        if let Some(pw) = &password {
            if let Err(e) = settings::write_password(&cfg.id, pw) {
                outcomes.push(outcome("failed", e.message, None));
                continue;
            }
            added.push((cfg.id.clone(), pw.clone()));
        }
        let msg = if password.is_some() { "Imported. Password saved in the Keychain." } else { "Imported without a password; you are asked for it when you connect." };
        outcomes.push(outcome("imported", msg.into(), Some(cfg.id.clone())));
        all.push(cfg);
    }
    if !added.is_empty() || outcomes.iter().any(|o| o.result == "imported") {
        if let Err(e) = settings::store(dir, &all) {
            // Nothing was saved, so take back the Keychain items this import created.
            for (id, _) in &added {
                let _ = settings::delete_password(id);
            }
            for o in outcomes.iter_mut().filter(|o| o.result == "imported") {
                o.result = "failed";
                o.message = e.message.clone();
                o.id = None;
            }
            added.clear();
        }
    }
    Ok((outcomes, added))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_export() {
        let existing = vec![ConnConfig { id: "dev".into(), name: "Local assessments".into(), engine: "postgres".into(), host: "127.0.0.1".into(), port: 55442, database: "assessments".into(), user: "loupe".into(), ssl: "require".into(), ..Default::default() }];
        let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../dev/tabularis-sample.json")).unwrap();
        let p = preview("tabularis-sample.json", &text, &existing).unwrap();
        let row = |name: &str| p.candidates.iter().find(|c| c.source_name == name).unwrap();
        let st = |name: &str| row(name).status;

        // Blank TLS takes Tabularis's per-engine default; MySQL spellings map without weakening.
        assert_eq!(row("Billing").ssl.as_deref(), Some("disable"));
        assert_eq!(row("Storefront admin").ssl.as_deref(), Some("prefer"));
        assert_eq!(p.candidates[0].ssl.as_deref(), Some("prefer"));
        assert_eq!(row("Verified").ssl.as_deref(), Some("verify-full"));
        assert_eq!(row("Verified").ssl_root_cert.as_deref(), Some("/nonexistent/ca.pem"));
        assert_eq!(row("Billing").port, Some(3306));
        assert_eq!(row("Storefront admin").database, "storefront");

        assert_eq!(st("Local assessments copy"), "existing");
        assert_eq!(st("Billing replica entry"), "duplicate"); // host differs only in case
        for blocked in ["Cache", "Behind bastion", "Mutual TLS", "Typo TLS", "RDS IAM"] {
            assert_eq!(st(blocked), "unsupported", "{blocked}");
        }
        assert_eq!(st("Needs password"), "new");
        assert!(!row("Needs password").has_password);

        // Same name in two environments: names stay as Tabularis has them, the environment tells them apart.
        let same: Vec<(&str, Option<&str>)> = p.candidates.iter().filter(|c| c.source_name == "Assessments").map(|c| (c.name.as_str(), c.environment.as_deref())).collect();
        assert_eq!(same, [("Assessments", Some("staging")), ("Assessments", Some("production"))]);
        // The preview never carries a password.
        assert!(!serde_json::to_string(&p).unwrap().contains("sample-password"));
    }

    #[test]
    fn environment_labels() {
        for (raw, want) in [("production", Some("production")), ("Production", Some("production")), ("staging", Some("staging")), ("development", Some("local")), ("Dev", Some("local")), ("local", Some("local")), ("qa", None), ("", None)] {
            assert_eq!(env(raw), want, "{raw}");
        }
    }
}
