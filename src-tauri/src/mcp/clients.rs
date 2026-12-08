// Setting up agents: Claude Code, OpenCode and OMP each get one Loupe entry, named "loupe", in their own user-level
// configuration and documented format. The entry runs this executable as the bridge with the client's id; the secret
// that proves the client stays in the Keychain. Nothing else in those files is touched: edits splice the one entry
// into the text, so comments, order and every other server stay as they were.
use super::{now_ms, server, Client, Mcp};
use crate::error::{DbError, Res};
use crate::settings;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::Manager;

pub const KINDS: [&str; 3] = ["claude-code", "opencode", "omp"];
const NAME: &str = "loupe";

pub fn bridge_path() -> String {
    std::env::current_exe().and_then(std::fs::canonicalize).map(|p| p.display().to_string()).unwrap_or_default()
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

/// Where each client keeps its user-level MCP servers, and under which key.
fn config_file(kind: &str) -> (PathBuf, &'static str) {
    let h = home();
    match kind {
        "claude-code" => (h.join(".claude.json"), "mcpServers"),
        "opencode" => {
            let dir = h.join(".config/opencode");
            let jsonc = dir.join("opencode.jsonc");
            (if jsonc.exists() { jsonc } else { dir.join("opencode.json") }, "mcp")
        }
        _ => (h.join(".omp/agent/mcp.json"), "mcpServers"),
    }
}

/// The client's program, where installers put it (a Mac app does not see the shell's PATH).
fn program(kind: &str) -> Option<PathBuf> {
    let h = home();
    let name = match kind {
        "claude-code" => "claude",
        "opencode" => "opencode",
        _ => "omp",
    };
    let mut dirs = vec![h.join(".local/bin"), PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin"), h.join(".bun/bin")];
    match kind {
        "claude-code" => dirs.push(h.join(".claude/local")),
        "opencode" => dirs.push(h.join(".opencode/bin")),
        _ => {}
    }
    dirs.into_iter().map(|d| d.join(name)).find(|p| p.is_file())
}

/// The server entry for one client, in its own format.
fn entry(kind: &str, client_id: &str) -> Value {
    let exe = bridge_path();
    let args = ["mcp", "--client", client_id];
    match kind {
        "opencode" => json!({ "type": "local", "command": [exe, args[0], args[1], args[2]], "enabled": true }),
        _ => json!({ "type": "stdio", "command": exe, "args": args }),
    }
}

fn reconnect(kind: &str) -> &'static str {
    match kind {
        "claude-code" => "Start a new Claude Code session, or run /mcp in a running one to reconnect.",
        "opencode" => "Restart OpenCode to load the change.",
        _ => "Run /mcp reload in a running OMP session, or start a new one.",
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    kind: &'static str,
    label: &'static str,
    /// The client's program was found on this Mac.
    installed: bool,
    config_path: String,
    /// missing | current | outdated | foreign | unreadable
    configured: &'static str,
    /// Set up in Loupe (an identity and its Keychain secret exist).
    client_id: Option<String>,
    created_at: Option<i64>,
    connected: usize,
    /// The entry to paste, when the client is set up in Loupe.
    snippet: Option<String>,
    reconnect: &'static str,
    note: Option<String>,
}

/// The "loupe" entry as the file has it now: Ok(None) when there is none, Err when the file cannot be read as JSON.
fn current(kind: &str) -> Result<Option<Value>, String> {
    let (path, section) = config_file(kind);
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Could not read {}: {e}.", path.display())),
    };
    let v: Value = serde_json::from_str(&jsonc::plain(&text)).map_err(|e| format!("Could not read {}: it is not valid JSON ({e}).", path.display()))?;
    Ok(v.get(section).and_then(|s| s.get(NAME)).cloned())
}

/// Is an entry Loupe's bridge, and for which client id.
fn ours(kind: &str, v: &Value) -> Option<(String, String)> {
    let (cmd, args): (String, Vec<String>) = match kind {
        "opencode" => {
            let all: Vec<String> = v.get("command")?.as_array()?.iter().filter_map(|x| x.as_str().map(String::from)).collect();
            (all.first()?.clone(), all[1..].to_vec())
        }
        _ => (v.get("command")?.as_str()?.to_string(), v.get("args")?.as_array()?.iter().filter_map(|x| x.as_str().map(String::from)).collect()),
    };
    (args.len() == 3 && args[0] == "mcp" && args[1] == "--client").then(|| (cmd, args[2].clone()))
}

fn status(m: &Mcp, kind: &'static str) -> Status {
    let p = m.policy();
    let client = p.clients.iter().find(|c| c.kind == kind);
    let (path, section) = config_file(kind);
    let mut note = None;
    let configured = match current(kind) {
        Err(e) => {
            note = Some(e);
            "unreadable"
        }
        Ok(None) => "missing",
        Ok(Some(v)) => match ours(kind, &v) {
            None => "foreign",
            Some((cmd, id)) if client.is_some_and(|c| c.id == id) && cmd == bridge_path() => "current",
            Some(_) => "outdated",
        },
    };
    let connected = client.map_or(0, |c| m.sessions.lock().unwrap().values().filter(|s| s.client_id == c.id).count());
    let snippet = client.map(|c| serde_json::to_string_pretty(&json!({ section: { NAME: entry(kind, &c.id) } })).unwrap_or_default());
    Status {
        kind,
        label: super::label(kind),
        installed: program(kind).is_some(),
        config_path: path.display().to_string(),
        configured,
        client_id: client.map(|c| c.id.clone()),
        created_at: client.map(|c| c.created_at),
        connected,
        snippet,
        reconnect: reconnect(kind),
        note,
    }
}

fn statuses(m: &Mcp) -> Vec<Status> {
    KINDS.iter().map(|k| status(m, k)).collect()
}

fn known(kind: &str) -> Res<&'static str> {
    KINDS.iter().copied().find(|k| *k == kind).ok_or_else(|| DbError::input(format!("Unknown client {kind}.")))
}

/// The client's identity, created (with a new Keychain secret) when it has none.
fn provision(m: &Mcp, kind: &str) -> Res<Client> {
    if let Some(c) = m.policy().clients.into_iter().find(|c| c.kind == kind) {
        return Ok(c);
    }
    let c = Client { id: uuid::Uuid::new_v4().to_string(), kind: kind.into(), created_at: now_ms() };
    let secret = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    settings::write_password(&server::secret_account(&c.id), &secret)?;
    m.secrets.lock().unwrap().insert(c.id.clone(), secret);
    m.save(|p| p.clients.push(c.clone()))?;
    Ok(c)
}

/// Write the entry: Claude Code through its own command line (it owns ~/.claude.json and rewrites it while running);
/// OpenCode and OMP by splicing their file.
fn install(kind: &str, client_id: &str) -> Res<()> {
    let value = entry(kind, client_id);
    if kind == "claude-code" {
        let claude = program(kind).ok_or_else(|| DbError::input("Loupe did not find the claude command in the usual folders, so it cannot add itself to Claude Code. Use Copy configuration and add it yourself."))?;
        let _ = std::process::Command::new(&claude).args(["mcp", "remove", NAME, "--scope", "user"]).output();
        let out = std::process::Command::new(&claude).args(["mcp", "add-json", NAME, &value.to_string(), "--scope", "user"]).output().map_err(|e| DbError::input(format!("Could not run claude: {e}.")))?;
        if !out.status.success() {
            let why = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(DbError::input(format!("claude mcp add-json failed{}", if why.is_empty() { ".".to_string() } else { format!(": {why}") })));
        }
        return Ok(());
    }
    let (path, section) = config_file(kind);
    let next = match std::fs::read_to_string(&path) {
        Ok(text) => jsonc::upsert(&text, section, NAME, &value).map_err(|e| DbError::input(format!("Could not update {}: {e}.", path.display())))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let schema = if kind == "omp" { "https://raw.githubusercontent.com/can1357/oh-my-pi/main/packages/coding-agent/src/config/mcp-schema.json" } else { "https://opencode.ai/config.json" };
            serde_json::to_string_pretty(&json!({ "$schema": schema, section: { NAME: value } })).unwrap_or_default() + "\n"
        }
        Err(e) => return Err(DbError::input(format!("Could not read {}: {e}.", path.display()))),
    };
    replace(&path, &next)
}

fn uninstall(kind: &str, client_id: &str) -> Res<()> {
    // Only Loupe's own entry for this client: anything else named "loupe" is left alone.
    if !matches!(current(kind), Ok(Some(v)) if ours(kind, &v).is_some_and(|(_, id)| id == client_id)) {
        return Ok(());
    }
    if kind == "claude-code" {
        if let Some(claude) = program(kind) {
            let _ = std::process::Command::new(claude).args(["mcp", "remove", NAME, "--scope", "user"]).output();
        }
        return Ok(());
    }
    let (path, section) = config_file(kind);
    let text = std::fs::read_to_string(&path).map_err(|e| DbError::input(format!("Could not read {}: {e}.", path.display())))?;
    let next = jsonc::remove(&text, section, NAME).map_err(|e| DbError::input(format!("Could not update {}: {e}.", path.display())))?;
    replace(&path, &next)
}

/// Write a new file and rename it into place, keeping the old file's permissions.
fn replace(path: &Path, text: &str) -> Res<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir).map_err(|e| DbError::input(format!("Could not create {}: {e}.", dir.display())))?;
    let tmp = dir.join(format!(".{}.loupe-{}", path.file_name().and_then(|n| n.to_str()).unwrap_or("config"), uuid::Uuid::new_v4().simple()));
    let r = std::fs::write(&tmp, text)
        .and_then(|_| match std::fs::metadata(path) {
            Ok(meta) => std::fs::set_permissions(&tmp, meta.permissions()),
            Err(_) => Ok(()),
        })
        .and_then(|_| std::fs::rename(&tmp, path));
    r.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        DbError::input(format!("Could not save {}: {e}.", path.display()))
    })
}

fn mcp(h: &tauri::AppHandle) -> Mcp {
    h.state::<crate::App>().mcp.clone()
}

#[tauri::command]
pub async fn mcp_clients(h: tauri::AppHandle) -> Vec<Status> {
    let m = mcp(&h);
    // Reads three configuration files (~/.claude.json can be large): off the main thread.
    tauri::async_runtime::spawn_blocking(move || statuses(&m)).await.unwrap_or_default()
}

/// Set the client up in Loupe (if needed) and write its entry. Blocking: it may run the client's command line.
#[tauri::command]
pub async fn mcp_configure(h: tauri::AppHandle, kind: String) -> Res<Vec<Status>> {
    let m = mcp(&h);
    let kind = known(&kind)?;
    if matches!(&current(kind), Ok(Some(v)) if ours(kind, v).is_none()) {
        return Err(DbError::input(format!("{} already has a server named “loupe” that is not Loupe's. Rename or remove it there, or copy the configuration instead.", super::label(kind))));
    }
    let c = provision(&m, kind)?;
    let id = c.id.clone();
    tauri::async_runtime::spawn_blocking(move || install(kind, &id)).await.map_err(|e| DbError::input(e.to_string()))??;
    Ok(statuses(&m))
}

/// Set the client up in Loupe (if needed) and return the entry to paste.
#[tauri::command]
pub fn mcp_client_snippet(h: tauri::AppHandle, kind: String) -> Res<String> {
    let m = mcp(&h);
    let kind = known(&kind)?;
    provision(&m, kind)?;
    status(&m, kind).snippet.ok_or_else(|| DbError::input("Could not set this agent up."))
}

/// Forget the client: its sessions end, its secret leaves the Keychain, and Loupe's entry leaves its configuration.
#[tauri::command]
pub async fn mcp_revoke(h: tauri::AppHandle, kind: String) -> Res<Vec<Status>> {
    let m = mcp(&h);
    let kind = known(&kind)?;
    let Some(c) = m.policy().clients.into_iter().find(|c| c.kind == kind) else { return Ok(statuses(&m)) };
    forget(&m, &c.id).await?;
    // The identity is already gone from mcp.json, so the client cannot connect whatever happens here; a secret the
    // Keychain refuses to delete (an item made by an earlier build) is left behind unused.
    if let Err(e) = settings::delete_password(&server::secret_account(&c.id)) {
        eprintln!("Loupe MCP: {}", e.message);
    }
    crate::identity::abort_point("revoke-secret");
    let id = c.id.clone();
    // The client is already revoked here: a failure now only leaves its entry in the configuration, and the message says so.
    tauri::async_runtime::spawn_blocking(move || uninstall(kind, &id)).await.map_err(|e| DbError::input(e.to_string()))?.map_err(|e| DbError::input(format!("Revoked: {} can no longer connect, but its “loupe” entry is still in its configuration. {} Delete the entry yourself.", super::label(kind), e.message)))?;
    Ok(statuses(&m))
}

/// The part of a revocation agents can race: the client leaves mcp.json first, then every session it has is ended (their
/// statements cancelled, writes rolled back). A session registering meanwhile looks the client up again after it is
/// registered (server::accept), so it is either ended here or refused there.
pub(super) async fn forget(m: &Mcp, id: &str) -> Res<()> {
    m.save(|p| p.clients.retain(|x| x.id != id))?;
    m.secrets.lock().unwrap().remove(id);
    let sessions: Vec<String> = m.sessions.lock().unwrap().values().filter(|s| s.client_id == id).map(|s| s.id.clone()).collect();
    for s in sessions {
        m.end_session(&s).await;
    }
    Ok(())
}

/// Just enough JSON-with-comments handling to read these files and to replace one member without disturbing the rest.
mod jsonc {
    use serde_json::Value;

    #[derive(Clone, Copy, PartialEq, Debug)]
    enum T {
        Open,
        Close,
        OpenArr,
        CloseArr,
        Colon,
        Comma,
        Str,
        Lit,
    }

    /// Significant tokens with their byte spans; comments and whitespace are skipped.
    fn tokens(s: &str) -> Result<Vec<(T, usize, usize)>, String> {
        let b = s.as_bytes();
        let (mut out, mut i) = (vec![], 0);
        while i < b.len() {
            let c = b[i];
            match c {
                b' ' | b'\t' | b'\r' | b'\n' => i += 1,
                b'/' if b.get(i + 1) == Some(&b'/') => i = s[i..].find('\n').map_or(b.len(), |n| i + n),
                b'/' if b.get(i + 1) == Some(&b'*') => i = s[i + 2..].find("*/").map(|n| i + 2 + n + 2).ok_or("unclosed comment")?,
                b'"' => {
                    let mut j = i + 1;
                    while j < b.len() && b[j] != b'"' {
                        j += if b[j] == b'\\' { 2 } else { 1 };
                    }
                    if j >= b.len() {
                        return Err("unclosed string".into());
                    }
                    out.push((T::Str, i, j + 1));
                    i = j + 1;
                }
                b'{' | b'}' | b'[' | b']' | b':' | b',' => {
                    out.push((
                        match c {
                            b'{' => T::Open,
                            b'}' => T::Close,
                            b'[' => T::OpenArr,
                            b']' => T::CloseArr,
                            b':' => T::Colon,
                            _ => T::Comma,
                        },
                        i,
                        i + 1,
                    ));
                    i += 1;
                }
                _ => {
                    let s0 = i;
                    while i < b.len() && !b" \t\r\n{}[]:,\"/".contains(&b[i]) {
                        i += 1;
                    }
                    out.push((T::Lit, s0, i));
                }
            }
        }
        Ok(out)
    }

    /// The text as plain JSON: comments blanked, trailing commas dropped.
    pub fn plain(s: &str) -> String {
        let Ok(t) = tokens(s) else { return s.to_string() };
        let mut out = String::with_capacity(s.len());
        for (k, &(kind, a, z)) in t.iter().enumerate() {
            if kind == T::Comma && matches!(t.get(k + 1), Some((T::Close | T::CloseArr, ..))) {
                continue;
            }
            out.push_str(&s[a..z]);
            out.push(' ');
        }
        out
    }

    /// Index of the token closing the value that starts at token `k`.
    fn value_end(t: &[(T, usize, usize)], k: usize) -> Result<usize, String> {
        match t.get(k).map(|x| x.0) {
            Some(T::Open | T::OpenArr) => {
                let mut depth = 0i32;
                for (j, x) in t.iter().enumerate().skip(k) {
                    match x.0 {
                        T::Open | T::OpenArr => depth += 1,
                        T::Close | T::CloseArr => {
                            depth -= 1;
                            if depth == 0 {
                                return Ok(j);
                            }
                        }
                        _ => {}
                    }
                }
                Err("unbalanced brackets".into())
            }
            Some(T::Str | T::Lit) => Ok(k),
            _ => Err("expected a value".into()),
        }
    }

    /// One member of an object: its name, and its key, value start and value end tokens.
    type Member = (String, usize, usize, usize);

    /// Members of the object opening at token `open`.
    fn members(s: &str, t: &[(T, usize, usize)], open: usize) -> Result<Vec<Member>, String> {
        let mut out = vec![];
        let mut k = open + 1;
        loop {
            match t.get(k).map(|x| x.0) {
                Some(T::Close) => return Ok(out),
                Some(T::Comma) => k += 1,
                Some(T::Str) => {
                    let key: String = serde_json::from_str(&s[t[k].1..t[k].2]).map_err(|e| e.to_string())?;
                    if t.get(k + 1).map(|x| x.0) != Some(T::Colon) {
                        return Err("expected ':'".into());
                    }
                    let end = value_end(t, k + 2)?;
                    out.push((key, k, k + 2, end));
                    k = end + 1;
                }
                _ => return Err("expected a member name".into()),
            }
        }
    }

    /// The file's own indentation step (a tab, or its first run of spaces); two spaces when it has none.
    fn unit(s: &str) -> &str {
        s.split('\n').skip(1).map(|l| &l[..l.len() - l.trim_start_matches([' ', '\t']).len()]).find(|w| !w.is_empty()).unwrap_or("  ")
    }

    /// `v` as pretty JSON indented with `unit`, its inner lines starting `depth` steps in.
    fn pretty(v: &Value, unit: &str, depth: usize) -> String {
        let mut out = Vec::new();
        let mut ser = serde_json::Serializer::with_formatter(&mut out, serde_json::ser::PrettyFormatter::with_indent(unit.as_bytes()));
        serde::Serialize::serialize(v, &mut ser).expect("JSON value serializes");
        String::from_utf8(out).unwrap_or_default().replace('\n', &format!("\n{}", unit.repeat(depth)))
    }

    /// Set `section.name` to `value`, adding the section if it is missing. Everything else keeps its exact text.
    pub fn upsert(s: &str, section: &str, name: &str, value: &Value) -> Result<String, String> {
        let t = tokens(s)?;
        if t.first().map(|x| x.0) != Some(T::Open) {
            return Err("the file is not a JSON object".into());
        }
        let u = unit(s);
        let top = members(s, &t, 0)?;
        let Some(&(_, _, vs, _)) = top.iter().find(|m| m.0 == section) else {
            let rest = if top.is_empty() { "" } else { "," };
            let block = format!("\n{u}{}: {{\n{u}{u}{}: {}\n{u}}}{rest}", json(section), json(name), pretty(value, u, 2));
            return Ok(format!("{}{block}{}", &s[..t[0].2], &s[t[0].2..]));
        };
        if t[vs].0 != T::Open {
            return Err(format!("\"{section}\" is not an object"));
        }
        let inner = members(s, &t, vs)?;
        if let Some(&(_, _, a, z)) = inner.iter().find(|m| m.0 == name) {
            return Ok(format!("{}{}{}", &s[..t[a].1], pretty(value, u, 2), &s[t[z].2..]));
        }
        let rest = if inner.is_empty() { "" } else { "," };
        Ok(format!("{}\n{u}{u}{}: {}{rest}{}", &s[..t[vs].2], json(name), pretty(value, u, 2), &s[t[vs].2..]))
    }

    /// Remove `section.name`, with the comma that separated it.
    pub fn remove(s: &str, section: &str, name: &str) -> Result<String, String> {
        let t = tokens(s)?;
        if t.first().map(|x| x.0) != Some(T::Open) {
            return Err("the file is not a JSON object".into());
        }
        let top = members(s, &t, 0)?;
        let Some(&(_, _, vs, _)) = top.iter().find(|m| m.0 == section) else { return Ok(s.to_string()) };
        if t[vs].0 != T::Open {
            return Ok(s.to_string());
        }
        let inner = members(s, &t, vs)?;
        let Some(&(_, key, _, z)) = inner.iter().find(|m| m.0 == name) else { return Ok(s.to_string()) };
        // Take the comma after it; for the last member, the one before it (start of the text after the previous member).
        let (from, to) = if t.get(z + 1).map(|x| x.0) == Some(T::Comma) {
            (t[key].1, t[z + 1].2)
        } else if t[key - 1].0 == T::Comma {
            (t[key - 1].1, t[z].2)
        } else {
            (t[key].1, t[z].2)
        };
        // Also the whitespace before the member, so no blank line is left behind.
        let from = s[..from].trim_end_matches([' ', '\t']).trim_end_matches('\n').len().max(t[vs].2);
        Ok(format!("{}{}", &s[..from], &s[to..]))
    }

    fn json(s: &str) -> String {
        serde_json::to_string(s).unwrap_or_default()
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use serde_json::json;

        fn parse(s: &str) -> Value {
            serde_json::from_str(&plain(s)).unwrap()
        }

        #[test]
        fn adds_replaces_and_removes_one_member_only() {
            let doc = "{\n  // keep me\n  \"theme\": \"x\",\n  \"mcp\": {\n    \"jira\": { \"type\": \"local\", \"command\": [\"npx\"] }, /* and me */\n  },\n}\n";
            let v = json!({ "type": "local", "command": ["/a/loupe", "mcp"] });
            let added = upsert(doc, "mcp", "loupe", &v).unwrap();
            assert!(added.contains("// keep me") && added.contains("/* and me */"));
            assert_eq!(parse(&added)["mcp"]["loupe"], v);
            assert_eq!(parse(&added)["mcp"]["jira"]["command"][0], "npx");
            assert_eq!(parse(&added)["theme"], "x");
            let v2 = json!({ "type": "local", "command": ["/b/loupe"] });
            let replaced = upsert(&added, "mcp", "loupe", &v2).unwrap();
            assert_eq!(parse(&replaced)["mcp"]["loupe"], v2);
            assert_eq!(replaced.matches("\"loupe\"").count(), 1);
            let removed = remove(&replaced, "mcp", "loupe").unwrap();
            assert_eq!(parse(&removed), parse(doc));
            assert!(removed.contains("// keep me") && removed.contains("/* and me */"));
        }

        #[test]
        fn creates_the_section_and_handles_edges() {
            let v = json!({ "command": "x" });
            assert_eq!(parse(&upsert("{}", "mcpServers", "loupe", &v).unwrap())["mcpServers"]["loupe"], v);
            assert_eq!(parse(&upsert("{\"a\": 1}", "mcpServers", "loupe", &v).unwrap())["a"], 1);
            assert_eq!(parse(&upsert("{\"mcpServers\": {}}", "mcpServers", "loupe", &v).unwrap())["mcpServers"]["loupe"], v);
            // Last member removed: the comma before it goes, the JSON stays strict.
            let two = "{\"mcpServers\": {\"a\": 1, \"loupe\": {\"x\": [1, {\"y\": \"}\"}]}}}";
            let gone = remove(two, "mcpServers", "loupe").unwrap();
            assert_eq!(serde_json::from_str::<Value>(&gone).unwrap(), json!({ "mcpServers": { "a": 1 } }));
            let only = remove("{\"mcpServers\": {\"loupe\": 1}}", "mcpServers", "loupe").unwrap();
            assert_eq!(serde_json::from_str::<Value>(&only).unwrap(), json!({ "mcpServers": {} }));
            // A tab-indented file (OMP writes one) stays tab-indented.
            let tabbed = upsert("{\n\t\"$schema\": \"x\"\n}\n", "mcpServers", "loupe", &v).unwrap();
            assert!(tabbed.contains("\n\t\"mcpServers\": {\n\t\t\"loupe\": {\n\t\t\t\"command\"") && !tabbed.contains("  "), "{tabbed}");
            assert!(upsert("[1]", "mcp", "loupe", &v).is_err());
            assert!(upsert("{\"mcp\": 3}", "mcp", "loupe", &v).is_err());
            assert_eq!(remove("{\"x\": 1}", "mcp", "loupe").unwrap(), "{\"x\": 1}");
        }
    }
}
