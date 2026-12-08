// The local endpoint agents reach: a Unix socket in Loupe's app data directory (mode 0600, no network), and the
// bridge that agents launch to speak to it. Before any MCP message is read, Loupe checks who is on the other end:
//   1. the peer runs as this user (getpeereid);
//   2. the peer is this very executable (the bundled bridge), by its path on disk;
//   3. it names a client Loupe set up and presents that client's secret, which only the Keychain holds;
//   4. the program that launched the bridge is not a different agent than the one the client was set up for.
// The boundary is the user account: (1) keeps other users out, (2) and (3) keep out anything that speaks to the socket
// without the bridge. Any program running as the user can start the bridge, which reads the secret without a prompt,
// so (4) only catches a client set up for the wrong agent; the launcher it finds is recorded, not trusted.
// The audit names the client from (3) and the launcher from (4), never from anything the agent says about itself.
use super::{audit, label, now_ms, tools, AgentSession, Mcp};
use crate::error::{DbError, Res};
use crate::{identity, settings};
use rmcp::ServiceExt;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio_util::sync::CancellationToken;

pub fn socket_path(dir: &Path) -> PathBuf {
    dir.join("mcp.sock")
}

/// The Keychain account holding a client's secret.
pub fn secret_account(client_id: &str) -> String {
    format!("mcp-client.{client_id}")
}

#[derive(Serialize, Deserialize)]
struct Hello {
    client: String,
    secret: String,
}

#[derive(Serialize, Deserialize, Default)]
struct Reply {
    #[serde(skip_serializing_if = "Option::is_none")]
    ok: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

pub async fn listen(m: Mcp, ct: CancellationToken) -> Res<()> {
    let path = m.socket();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| DbError::input(format!("Could not create {}: {e}.", dir.display())))?;
    }
    // A socket left by a Loupe that did not quit cleanly; a live one belongs to another Loupe of this user.
    if UnixStream::connect(&path).await.is_ok() {
        return Err(DbError::input("Another Loupe is already serving agents for this account."));
    }
    let _ = std::fs::remove_file(&path);
    let listener = UnixListener::bind(&path).map_err(|e| DbError::input(format!("Could not listen on {}: {e}.", path.display())))?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).map_err(|e| DbError::input(format!("Could not restrict {}: {e}.", path.display())))?;
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = ct.cancelled() => break,
                a = listener.accept() => match a {
                    Ok((stream, _)) => {
                        let m = m.clone();
                        tokio::spawn(async move { accept(m, stream).await });
                    }
                    Err(e) => {
                        eprintln!("Loupe MCP: accept failed: {e}");
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                },
            }
        }
    });
    Ok(())
}

async fn reply(stream: &mut UnixStream, r: &Reply) {
    let mut line = serde_json::to_vec(r).unwrap_or_default();
    line.push(b'\n');
    let _ = stream.write_all(&line).await;
}

/// One line, byte by byte so nothing after it is consumed: the MCP messages that follow belong to rmcp.
async fn hello_line(stream: &mut UnixStream) -> Option<String> {
    let mut buf = Vec::with_capacity(256);
    let read = async {
        loop {
            let b = stream.read_u8().await.ok()?;
            if b == b'\n' {
                return Some(());
            }
            buf.push(b);
            if buf.len() > 4096 {
                return None;
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(5), read).await.ok()??;
    String::from_utf8(buf).ok()
}

async fn accept(m: Mcp, mut stream: UnixStream) {
    let Ok(cred) = stream.peer_cred() else { return };
    // SAFETY: getuid has no preconditions.
    if cred.uid() != unsafe { libc::getuid() } {
        return;
    }
    let pid = cred.pid().unwrap_or(0);
    let Some(line) = hello_line(&mut stream).await else { return };
    let Ok(hello) = serde_json::from_str::<Hello>(&line) else { return };
    let client = m.policy().clients.into_iter().find(|c| c.id == hello.client);
    let kind = client.as_ref().map(|c| c.kind.clone()).unwrap_or_default();
    let (launcher_kind, launcher) = launcher(pid);
    // Until the peer and the secret check out, the client is only what the caller claims.
    let mut verified = false;
    let verdict: Result<(), String> = (|| {
        if !same_executable(pid) {
            return Err("Only Loupe's own bridge may connect.".into());
        }
        let Some(c) = &client else {
            return Err(NOT_SET_UP.into());
        };
        if !secret_matches(&m, &c.id, &hello.secret) {
            return Err("This agent's secret does not match the one Loupe holds. Set the agent up again in Loupe → Settings → AI Access.".into());
        }
        verified = true;
        if let Some(k) = launcher_kind.filter(|k| *k != c.kind) {
            return Err(format!("This agent entry was set up for {}, but {} started it. Set up {} in Loupe → Settings → AI Access.", label(&c.kind), label(k), label(k)));
        }
        Ok(())
    })();
    let ct = CancellationToken::new();
    let sid = uuid::Uuid::new_v4().to_string();
    // Registered first, then the client looked up again (GHSA-3qqj-cvwm-pxxm). mcp_revoke takes the client out of
    // mcp.json and then ends the client's sessions, so a revocation either ends this session or is seen here.
    let verdict = verdict.and_then(|()| {
        m.sessions.lock().unwrap().insert(sid.clone(), AgentSession { id: sid.clone(), client_id: hello.client.clone(), kind: kind.clone(), launcher: launcher.clone(), pid, started: now_ms(), ct: ct.clone() });
        if m.current(&sid, &hello.client) {
            return Ok(());
        }
        m.sessions.lock().unwrap().remove(&sid);
        Err(NOT_SET_UP.into())
    });
    if let Err(message) = verdict {
        reply(&mut stream, &Reply { error: Some(message.clone()), ..Default::default() }).await;
        let peer = exe_of(pid).and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned())).unwrap_or_default();
        let client_name = if verified { label(&kind).to_string() } else { format!("Unverified ({peer})") };
        m.record(audit::Entry { at: now_ms(), client_id: hello.client, client_name, launcher: Some(launcher).filter(|l| !l.is_empty()), session_id: String::new(), tool: "connect".into(), operation: "connect".into(), status: "blocked", message: Some(message), ..Default::default() }).await;
        return;
    }
    reply(&mut stream, &Reply { ok: Some(true), ..Default::default() }).await;
    m.changed();
    let agent = tools::Agent { m: m.clone(), session_id: sid.clone(), client_id: hello.client, kind, launcher };
    let (r, w) = stream.into_split();
    if let Ok(running) = agent.serve_with_ct((r, w), ct).await {
        let _ = running.waiting().await;
    }
    m.end_session(&sid).await;
}

const NOT_SET_UP: &str = "This agent is not set up in Loupe, or was revoked. Set it up in Loupe → Settings → AI Access.";

fn same_executable(pid: i32) -> bool {
    let mine = std::env::current_exe().and_then(std::fs::canonicalize).ok();
    let theirs = exe_of(pid).and_then(|p| std::fs::canonicalize(p).ok());
    mine.is_some() && mine == theirs
}

fn secret_matches(m: &Mcp, client_id: &str, given: &str) -> bool {
    let known = m.secrets.lock().unwrap().get(client_id).cloned();
    let known = match known {
        Some(s) => Some(s),
        None => settings::read_password(&secret_account(client_id)).ok().flatten().inspect(|s| {
            m.secrets.lock().unwrap().insert(client_id.to_string(), s.clone());
        }),
    };
    // Compared in constant time: the comparison never stops at the first difference.
    known.is_some_and(|k| k.len() == given.len() && k.bytes().zip(given.bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0)
}

/// The executable of a process.
fn exe_of(pid: i32) -> Option<PathBuf> {
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: buf is writable for its whole length, which is what is passed.
    let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    (n > 0).then(|| PathBuf::from(String::from_utf8_lossy(&buf[..n as usize]).into_owned()))
}

fn parent_of(pid: i32) -> Option<i32> {
    // SAFETY: proc_bsdinfo is plain data; proc_pidinfo writes at most `size` bytes into it.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    let n = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size) };
    (n == size && info.pbi_ppid > 1).then_some(info.pbi_ppid as i32)
}

/// Which known agent started the bridge (searching a few processes up, past shells and wrappers, by executable name:
/// a hint for a client set up for the wrong agent, which any program can imitate), and the path of the executable of
/// the bridge's parent process as the system reports it, kept for the user to see.
fn launcher(bridge_pid: i32) -> (Option<&'static str>, String) {
    let mut pid = parent_of(bridge_pid);
    let name = |p: i32| exe_of(p).and_then(|e| e.file_name().map(|n| n.to_string_lossy().into_owned())).unwrap_or_default();
    let direct = pid.and_then(exe_of).map(|p| p.display().to_string()).unwrap_or_default();
    for _ in 0..4 {
        let Some(p) = pid else { break };
        let kind = match name(p).as_str() {
            "claude" => Some("claude-code"),
            "opencode" => Some("opencode"),
            "omp" => Some("omp"),
            _ => None,
        };
        if kind.is_some() {
            return (kind, direct);
        }
        pid = parent_of(p);
    }
    (None, direct)
}

/* The bridge ---------------------------------------------------------------------------------------------------- */

/// `loupe mcp --client <id>`: connect to the running Loupe, prove the client with its Keychain secret, then copy
/// stdin to the socket and the socket to stdout until either side ends. Returns the process exit code.
pub fn bridge(args: &[String]) -> i32 {
    let fail = |m: &str| {
        eprintln!("Loupe MCP: {m}");
        1
    };
    let Some(client) = args.windows(2).find(|w| w[0] == "--client").map(|w| w[1].clone()) else {
        return fail("Usage: loupe mcp --client <id>. Loupe → Settings → AI Access writes this for you.");
    };
    let Some(home) = std::env::var_os("HOME") else { return fail("HOME is not set.") };
    let home = PathBuf::from(home);
    let path = socket_path(&home.join("Library/Application Support").join(identity::ID));
    let secret = match settings::read_password(&secret_account(&client)) {
        Ok(Some(s)) => s,
        Ok(None) if identity::unfinished(&home) => return fail("Loupe has been updated and has not finished moving your settings yet. Open Loupe (quit the earlier version if it is still open), then try again."),
        Ok(None) => return fail("This agent is not set up in Loupe, or was revoked. Set it up in Loupe → Settings → AI Access."),
        Err(e) => return fail(&e.message),
    };
    let Ok(mut sock) = std::os::unix::net::UnixStream::connect(&path) else {
        return fail("Loupe is not running, or Loupe MCP is off. Open Loupe, then turn on Loupe MCP in Settings → AI Access.");
    };
    let mut hello = serde_json::to_vec(&Hello { client, secret }).unwrap_or_default();
    hello.push(b'\n');
    if sock.write_all(&hello).is_err() {
        return fail("Loupe closed the connection before accepting this agent.");
    }
    let mut line = String::new();
    let Ok(read) = sock.try_clone() else { return fail("Could not use the connection to Loupe.") };
    let mut reader = std::io::BufReader::new(read);
    if reader.read_line(&mut line).is_err() || line.is_empty() {
        return fail("Loupe closed the connection without answering.");
    }
    match serde_json::from_str::<Reply>(&line) {
        Ok(Reply { ok: Some(true), .. }) => {}
        Ok(Reply { error: Some(e), .. }) => return fail(&e),
        _ => return fail("Loupe answered something unexpected."),
    }
    // stdin → Loupe on a thread; Loupe → stdout here. Whichever side ends first ends the bridge.
    let Ok(mut up) = sock.try_clone() else { return fail("Could not use the connection to Loupe.") };
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut std::io::stdin().lock(), &mut up);
        let _ = up.shutdown(std::net::Shutdown::Write);
    });
    let mut out = std::io::stdout().lock();
    let mut buf = [0u8; 64 * 1024];
    // What BufReader already holds comes first.
    let held = reader.buffer().to_vec();
    if !held.is_empty() && (out.write_all(&held).is_err() || out.flush().is_err()) {
        return 0;
    }
    let mut down = reader.into_inner();
    loop {
        match down.read(&mut buf) {
            Ok(0) | Err(_) => return 0,
            Ok(n) => {
                if out.write_all(&buf[..n]).is_err() || out.flush().is_err() {
                    return 0;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    //! GHSA-3qqj-cvwm-pxxm: a revocation racing a connection, a reconnecting client, calls waiting or about to run, and
    //! writes about to commit. The peer of a socket pair is this test binary, so server::accept's executable check holds.
    use super::*;
    use crate::mcp::{clients, test_session, Client, Permission};
    use crate::settings::ConnConfig;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};

    const SECRET: &str = "synthetic-secret";

    /// AI Access on, one Read-only connection, client `cid` set up with its secret.
    fn setup() -> (Mcp, PathBuf) {
        let dir = std::env::temp_dir().join(format!("loupe-revoke-{}", uuid::Uuid::new_v4()));
        let m = Mcp::default();
        *m.dir.lock().unwrap() = dir.clone();
        settings::store(&dir, &[ConnConfig { id: "c1".into(), name: "Synthetic".into(), engine: "postgres".into(), host: "127.0.0.1".into(), port: 1, user: "x".into(), ssl: "disable".into(), environment: Some("local".into()), ..Default::default() }]).unwrap();
        m.save(|p| {
            p.enabled = true;
            p.permissions.insert("c1".into(), Permission::Read);
            p.clients.push(Client { id: "cid".into(), kind: "omp".into(), created_at: 1 });
        })
        .unwrap();
        m.secrets.lock().unwrap().insert("cid".into(), SECRET.into());
        (m, dir)
    }

    struct Conn {
        r: BufReader<OwnedReadHalf>,
        w: OwnedWriteHalf,
    }

    /// Start a connection as the bridge does; the hello is sent, the answer not read yet.
    async fn dial(m: &Mcp, client: &str) -> Conn {
        let (cli, srv) = UnixStream::pair().unwrap();
        tokio::spawn(accept(m.clone(), srv));
        let (r, mut w) = cli.into_split();
        w.write_all(format!("{{\"client\":\"{client}\",\"secret\":\"{SECRET}\"}}\n").as_bytes()).await.unwrap();
        Conn { r: BufReader::new(r), w }
    }

    impl Conn {
        /// Loupe's answer to the hello: accepted or not.
        async fn accepted(&mut self) -> bool {
            let mut s = String::new();
            tokio::time::timeout(Duration::from_secs(5), self.r.read_line(&mut s)).await.expect("an answer").unwrap();
            s.contains("\"ok\":true")
        }

        /// Speak MCP and list connections: Some(answer) when a tool answered, None when the connection is gone.
        async fn list_connections(&mut self) -> Option<String> {
            let msgs = [
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}"#,
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
                r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_connections","arguments":{}}}"#,
            ];
            for msg in msgs {
                if self.w.write_all(format!("{msg}\n").as_bytes()).await.is_err() {
                    return None;
                }
            }
            loop {
                let mut s = String::new();
                match tokio::time::timeout(Duration::from_secs(3), self.r.read_line(&mut s)).await {
                    Ok(Ok(n)) if n > 0 && s.contains("\"id\":2") => return Some(s),
                    Ok(Ok(n)) if n > 0 => continue,
                    _ => return None,
                }
            }
        }
    }

    /// Whether a tool answer gave the agent anything: a connection list rather than a refusal.
    fn served(answer: &Option<String>) -> bool {
        answer.as_deref().is_some_and(|a| a.contains("Synthetic"))
    }

    fn sessions_of(m: &Mcp, client: &str) -> usize {
        m.sessions.lock().unwrap().values().filter(|s| s.client_id == client).count()
    }

    /// The race reported: the revocation lands after the connection looked its client up and checked the secret, but
    /// before its session is registered. The session lock is held so that connection waits right there; then the
    /// revocation saves mcp.json before the lock is let go (even rounds), or both go on together from there (odd
    /// rounds). Whichever comes first, no session survives and the agent is served nothing. While the lock is held the
    /// test thread only sleeps (a blocked runtime worker stops timers, so no timer is awaited then).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[allow(clippy::await_holding_lock)] // held across the hello on purpose: it parks the connection in the window
    async fn a_revocation_racing_a_connection_never_leaves_a_working_session() {
        let (mut refused, mut ended) = (0, 0);
        let forget = |m: &Mcp| {
            let m = m.clone();
            tokio::spawn(async move { clients::forget(&m, "cid").await })
        };
        for i in 0..40 {
            let (m, dir) = setup();
            let held = m.sessions.lock().unwrap();
            let mut c = dial(&m, "cid").await;
            std::thread::sleep(Duration::from_millis(20));
            let revoke = if i % 2 == 0 {
                let r = forget(&m);
                std::thread::sleep(Duration::from_millis(5 + i % 4));
                drop(held);
                r
            } else {
                drop(held);
                forget(&m)
            };
            revoke.await.unwrap().unwrap();
            if c.accepted().await {
                ended += 1;
            } else {
                refused += 1;
            }
            assert!(!served(&c.list_connections().await), "round {i}: a revoked client was served");
            assert_eq!(sessions_of(&m, "cid"), 0, "round {i}");
            let _ = std::fs::remove_dir_all(&dir);
        }
        println!("refused at the second look: {refused}, ended by the revocation: {ended}");
    }

    /// Many connections in a loop, as a reconnecting client makes them, while the client is revoked: once the
    /// revocation returns no session is left, none of the connections it let in is served, and no new one gets in.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn reconnecting_clients_lose_everything_at_revocation() {
        let (m, dir) = setup();
        let stop = CancellationToken::new();
        let dialers: Vec<_> = (0..12)
            .map(|_| {
                let (m, stop) = (m.clone(), stop.clone());
                tokio::spawn(async move {
                    let mut kept = vec![];
                    while !stop.is_cancelled() {
                        let mut c = dial(&m, "cid").await;
                        if c.accepted().await {
                            kept.push(c);
                        }
                    }
                    kept
                })
            })
            .collect();
        tokio::time::sleep(Duration::from_millis(150)).await;
        clients::forget(&m, "cid").await.unwrap();
        let mut after = dial(&m, "cid").await;
        assert!(!after.accepted().await, "the revoked client cannot connect again");
        stop.cancel();
        let mut accepted = 0;
        for d in dialers {
            for mut c in d.await.unwrap() {
                accepted += 1;
                assert!(!served(&c.list_connections().await), "a connection from before the revocation was served after it");
            }
        }
        assert!(accepted > 0, "connections got in before the revocation");
        assert_eq!(sessions_of(&m, "cid"), 0);
        // Set up again (a new identity, as Settings does): it connects and is served.
        m.save(|p| p.clients.push(Client { id: "cid2".into(), kind: "omp".into(), created_at: 2 })).unwrap();
        m.secrets.lock().unwrap().insert("cid2".into(), SECRET.into());
        let mut fresh = dial(&m, "cid2").await;
        assert!(fresh.accepted().await);
        assert!(served(&fresh.list_connections().await));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A session whose client left mcp.json by any path (not only a revocation from Settings) is refused at its next
    /// call and ended; with AI Access turned off in the file, calls are refused too.
    #[tokio::test]
    async fn every_call_checks_the_session_and_its_client_again() {
        let (m, dir) = setup();
        let agent = test_session(&m, "cid", "/usr/bin/true");
        assert!(agent.call("list_connections", &Default::default(), CancellationToken::new()).await.is_ok());
        m.save(|p| p.enabled = false).unwrap();
        assert!(agent.call("list_connections", &Default::default(), CancellationToken::new()).await.unwrap_err().contains("Permission denied"));
        m.save(|p| p.enabled = true).unwrap();
        m.save(|p| p.clients.clear()).unwrap();
        assert!(agent.call("list_connections", &Default::default(), CancellationToken::new()).await.unwrap_err().contains("revoked"));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(sessions_of(&m, "cid"), 0, "the session whose client is gone was ended");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A call waiting for a concurrency slot ends as soon as its session does, not when the wait runs out.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn waiting_calls_end_with_their_session() {
        let (m, dir) = setup();
        let agent = test_session(&m, "cid", "");
        let limit = m.policy().limits.concurrent;
        m.slots.lock().unwrap().0 = limit;
        let cfg = settings::load(&dir).unwrap().remove(0);
        let t0 = std::time::Instant::now();
        let waiting = tokio::spawn({
            let (agent, cfg) = (agent.clone(), cfg.clone());
            async move { agent.slot(&cfg).await.map(|_| ()).map_err(|f| f.message) }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        clients::forget(&m, "cid").await.unwrap();
        let r = tokio::time::timeout(Duration::from_secs(2), waiting).await.expect("ended well before the 5 s wait").unwrap();
        assert!(r.unwrap_err().contains("revoked"));
        assert!(t0.elapsed() < Duration::from_secs(2));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Right before a statement runs, the session, its client and the connection's permission are looked at again:
    /// nothing starts after a revocation or a narrower permission (the work below must never be polled).
    #[tokio::test]
    async fn nothing_starts_after_a_revocation_or_a_narrower_permission() {
        async fn never() -> Result<(), DbError> {
            panic!("the statement ran")
        }
        let run = |agent: &tools::Agent, write: bool| {
            let (agent, cfg) = (agent.clone(), settings::load(&agent.m.dir()).unwrap().remove(0));
            async move { agent.tracked::<()>(&cfg, "execute_query", "SELECT", Some("select 1"), write, &CancellationToken::new(), never(), "rid").await.map_err(|f| (f.status, f.message)) }
        };
        let (m, dir) = setup();
        let agent = test_session(&m, "cid", "");
        let (status, message) = run(&agent, true).await.unwrap_err();
        assert_eq!(status, "blocked", "a write on a Read-only connection: {message}");
        m.save(|p| {
            p.permissions.remove("c1");
        })
        .unwrap();
        assert!(run(&agent, false).await.unwrap_err().1.contains("changed before the statement ran"));
        m.save(|p| {
            p.permissions.insert("c1".into(), Permission::Read);
        })
        .unwrap();
        clients::forget(&m, "cid").await.unwrap();
        assert!(run(&agent, false).await.unwrap_err().1.contains("revoked"));
        assert!(m.running.lock().unwrap().is_empty(), "nothing is left listed as running");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Right before COMMIT a write asks again: a revocation (or the session ending) rolls it back.
    #[tokio::test]
    async fn a_write_about_to_commit_rolls_back_after_a_revocation() {
        let (m, dir) = setup();
        m.session_writes.lock().unwrap().insert("c1".into());
        m.save(|p| {
            p.permissions.insert("c1".into(), Permission::Write);
        })
        .unwrap();
        let agent = test_session(&m, "cid", "");
        assert!(agent.may_commit("c1", crate::mcp::guard::Class::Write).is_ok());
        clients::forget(&m, "cid").await.unwrap();
        assert!(agent.may_commit("c1", crate::mcp::guard::Class::Write).unwrap_err().message.contains("rolled back"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
