// Running one agent statement. Reads go through the same read-only path as the SQL workspace (db::run: a read-only
// transaction with a server-side time limit, cancellable, bounded on the server). Writes get a connection of their
// own, opened for the one statement and closed after it: BEGIN, the statement, COMMIT, and on any failure ROLLBACK.
// The permission is asked again just before COMMIT, so a downgrade while the statement ran rolls it back.
use crate::dash::{self, ParamIn};
use crate::db::{self, Assist, Cut, Exec, Param, Pool, Registry, ResultColumn, Session, Sink};
use crate::error::{DbError, Res};
use crate::export::{self, Format, Out};
use crate::lex;
use crate::settings::ConnConfig;
use crate::tx;
use serde_json::Value;
use sqlx::{Connection, Executor, MySqlConnection, PgConnection};
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

/// A read: `cap` rows at most, values bound by the driver.
pub async fn read(sess: &Session, reg: &Registry, sql: &str, params: &[ParamIn], cap: usize, rid: &str, timeout_ms: u64) -> Res<Exec> {
    read_into(sess, reg, sql, params, cap, rid, timeout_ms, None).await
}

#[allow(clippy::too_many_arguments)] // read's arguments, and where the rows go
async fn read_into(sess: &Session, reg: &Registry, sql: &str, params: &[ParamIn], cap: usize, rid: &str, timeout_ms: u64, sink: Option<Sink<'_>>) -> Res<Exec> {
    let scan = lex::scan(sess.engine(), sql);
    let p = dash::plan(sess, &sql[..scan.end], params, timeout_ms).await?;
    let assist = match &sess.pool {
        Pool::Pg(_) if scan.cursor_ok() => Assist::Cursor(format!("{}{}", db::DECLARE, p.sql)),
        Pool::Pg(_) if !p.binds.is_empty() => return Err(DbError::input("Parameters are bound in SELECT, WITH, VALUES and TABLE statements.")),
        Pool::My(_) if !scan.limit && matches!(scan.first.as_str(), "SELECT" | "WITH") => Assist::SelectLimit,
        _ => Assist::None,
    };
    db::run(sess, reg, &p.sql, rid, timeout_ms, Cut { max_rows: cap, assist, binds: p.binds, sink }).await.map_err(|mut e| {
        e.position = e.position.map(|pos| dash::remap(pos, &p.spans));
        e
    })
}

/// What an agent's export wrote.
pub struct Exported {
    pub path: PathBuf,
    pub rows: u64,
    pub bytes: u64,
    pub columns: Vec<ResultColumn>,
    /// The first rows, as execute_query returns them.
    pub preview: Vec<Vec<Value>>,
    /// Why the file ends before the result did: "rows" (the row limit) or "bytes" (the size limit). None: every row.
    pub cut: Option<&'static str>,
    /// CSV cells the formula guard changed.
    pub guarded: u64,
}

/// Rows returned with an export, to check its shape.
const PREVIEW: usize = 10;
/// Exports older than this are deleted at launch and when the next one starts: they hold database rows, so they do not
/// pile up. ponytail: fixed; a setting when someone needs them kept longer.
const KEEP: Duration = Duration::from_secs(7 * 86_400);
/// A `.partial` file this old belongs to no export still running (the longest export limit is an hour).
const STALE_PARTIAL: Duration = Duration::from_secs(2 * 3600);

/// Deletes a file when dropped: an unfinished export goes even when the export itself is dropped part-way. Once the
/// export completes, its `.partial` has been renamed, so there is nothing left to delete.
struct Unfinished(PathBuf);

impl Drop for Unfinished {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// A read's whole result, streamed into a new file `stem.<ext>` in `dir` (Loupe's own exports directory): one row in
/// memory at a time, through the same read-only run as execute_query (values bound by the driver, a read-only
/// transaction, the time limit and cancellation). At most `max_rows` rows and `max_bytes` bytes, cut at a row. The text
/// goes to a `.partial` file that becomes the export only when complete; on any failure, cancel, time limit or full
/// disk it is deleted. CSV is guarded against formula injection (see export::formula); JSON Lines keeps every value's type.
#[allow(clippy::too_many_arguments)] // one export's whole context
pub async fn export(sess: &Session, reg: &Registry, sql: &str, params: &[ParamIn], format: Format, dir: &Path, stem: &str, max_rows: usize, max_bytes: u64, rid: &str, timeout_ms: u64) -> Res<Exported> {
    sweep(dir, false);
    let path = dir.join(format!("{stem}.{}", format.ext()));
    let partial = export::partial_of(&path);
    let file = new_file(dir, &partial)?;
    let _unfinished = Unfinished(partial.clone());
    struct State {
        out: Out<fn(u64, u64)>,
        preview: Vec<Vec<Value>>,
        cut: Option<&'static str>,
        err: Option<DbError>,
        taken: u64,
    }
    let state = Mutex::new(State { out: Out::new(file, format, true, format == Format::Csv, max_bytes, (|_, _| {}) as fn(u64, u64)), preview: vec![], cut: None, err: None, taken: 0 });
    let names = |cols: &[ResultColumn]| cols.iter().map(|c| (c.name.clone(), c.category)).collect::<Vec<_>>();
    // Runs for each row as it is read; false stops the read (the size limit, the file could not be written, or a stop was
    // asked: the run then reports the cancel or time limit, and drops the connection mid-result, which ends the statement).
    let take = |cols: &[ResultColumn], row: Vec<Value>| {
        let mut guard = state.lock().unwrap();
        let s = &mut *guard;
        s.taken += 1;
        if s.taken.is_multiple_of(1024) && reg.stopped(rid) {
            return false;
        }
        if !s.out.begun() {
            if let Err(e) = s.out.begin(&names(cols)) {
                s.err = Some(e);
                return false;
            }
        }
        match s.out.push(&row) {
            Ok(true) => {
                if s.preview.len() < PREVIEW {
                    s.preview.push(row);
                }
                true
            }
            Ok(false) => {
                s.cut = Some("bytes");
                false
            }
            Err(e) => {
                s.err = Some(e);
                false
            }
        }
    };
    let ran = read_into(sess, reg, sql, params, max_rows, rid, timeout_ms, Some(Sink::Rows(&take))).await;
    let s = state.into_inner().unwrap_or_else(|p| p.into_inner());
    let written = (|| {
        let e = ran?;
        if let Some(err) = s.err {
            return Err(err);
        }
        if e.columns.is_empty() {
            return Err(DbError::input("That statement returns no rows, so there is nothing to export."));
        }
        let mut out = s.out;
        if !out.begun() {
            out.begin(&names(&e.columns))?;
        }
        let guarded = out.guarded();
        let (rows, bytes) = out.finish()?;
        std::fs::rename(&partial, &path).map_err(|e| DbError::input(format!("Could not finish the export: {e}.")))?;
        Ok(Exported { path: path.clone(), rows, bytes, columns: e.columns, preview: s.preview, cut: s.cut.or(e.truncated.then_some("rows")), guarded })
    })();
    // On failure the unfinished file goes with `_unfinished`, as this returns.
    written.map_err(|mut e| {
        // Stopped part-way (cancel, time limit, lost connection, a file that could not be written): say what became of it.
        if matches!(e.kind, "cancelled" | "timeout" | "connection") || e.message.starts_with("Could not") {
            e.message.push_str(" Nothing was kept: the unfinished file was deleted.");
        }
        e
    })
}

/// `dir`, Loupe's exports directory, readable by the user alone (0700), and a new file in it that only the user can
/// read (0600). Never through a link: the directory must be a real one, and the file must not exist yet.
fn new_file(dir: &Path, path: &Path) -> Res<File> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
    let fail = |e: std::io::Error| DbError::input(format!("Could not create the export in {}: {e}.", dir.display()));
    match std::fs::symlink_metadata(dir) {
        Ok(m) if !m.is_dir() => return Err(DbError::input(format!("{} is not a folder (it may be a link), so Loupe writes no export there.", dir.display()))),
        Ok(_) => std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(fail)?,
        Err(_) => std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(fail)?,
    }
    OpenOptions::new().write(true).create_new(true).mode(0o600).open(path).map_err(fail)
}

/// Delete exports older than KEEP, and `.partial` files no export is writing any more: at launch (`startup`) every one,
/// since no export runs yet; otherwise those older than any export can run.
pub(crate) fn sweep(dir: &Path, startup: bool) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let now = SystemTime::now();
    for e in entries.flatten() {
        let Ok(m) = e.metadata() else { continue };
        let age = m.modified().ok().and_then(|t| now.duration_since(t).ok()).unwrap_or_default();
        let partial = e.file_name().to_string_lossy().ends_with(".partial");
        if m.is_file() && (age > KEEP || (partial && (startup || age > STALE_PARTIAL))) {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Local time as 20261125-143005, for export file names.
pub fn stamp() -> String {
    // SAFETY: localtime_r writes only into the tm it is given.
    let tm = unsafe {
        let t = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&t, &mut tm);
        tm
    };
    format!("{:04}{:02}{:02}-{:02}{:02}{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec)
}

/// A change, committed when it succeeds and the permission still holds (`allowed` is asked right before COMMIT).
/// `schema` marks CREATE, ALTER, DROP and the like: MySQL commits those by itself, so they cannot be rolled back there.
#[allow(clippy::too_many_arguments)] // one statement's whole context
pub async fn write(cfg: &ConnConfig, sess: &Session, password: &str, reg: &Registry, sql: &str, params: &[ParamIn], schema: bool, cap: usize, rid: &str, timeout_ms: u64, allowed: impl Fn() -> Res<()>) -> Res<Exec> {
    let timeout_ms = timeout_ms.clamp(500, 3_600_000);
    let started = Instant::now();
    let end = lex::scan(sess.engine(), sql).end;
    // PostgreSQL: each value is set as a transaction-local setting by a bound statement of its own, and the
    // statement reads it back with current_setting, so its rows still come back over the text protocol.
    let p = dash::plan_with(sess, &sql[..end], params, timeout_ms, |k, ty| format!("CAST(current_setting('loupe.p{k}', true) AS {ty})")).await?;
    let guard = Duration::from_millis(timeout_ms + 10_000);
    match cfg.engine.as_str() {
        "postgres" => {
            let mut c = PgConnection::connect_with(&db::pg_options(cfg, &sess.database, password)).await?;
            c.execute("BEGIN READ WRITE").await?;
            c.execute(format!("SET LOCAL statement_timeout = {timeout_ms}").as_str()).await?;
            let pid: i32 = sqlx::query_scalar("select pg_backend_pid()").fetch_one(&mut c).await?;
            let reason = reg.add(rid, sess.control.clone(), pid as i64, timeout_ms + 250);
            let work = async {
                for (k, b) in p.binds.iter().enumerate() {
                    let v = match b {
                        Param::Null => continue,
                        Param::Text(s) | Param::Dec(s) => s.clone(),
                        Param::Int(n) => n.to_string(),
                        Param::Bool(v) => v.to_string(),
                    };
                    sqlx::query("select set_config($1, $2, true)").bind(format!("loupe.p{}", k + 1)).bind(v).execute(&mut c).await?;
                }
                let ran = db::pg_fetch(sess, &mut c, &p.sql, &Cut { max_rows: cap, assist: Assist::Drain, binds: vec![], sink: None }, "").await?;
                allowed()?;
                Ok::<_, DbError>(ran.exec)
            };
            let out = tokio::time::timeout(guard, work).await;
            reg.remove(rid).await;
            let why = *reason.lock().unwrap();
            let out = match out {
                Ok(r) => r.map_err(|e| db::classify(e, why, timeout_ms, started)),
                Err(_) => {
                    db::stop(&sess.control, pid as i64, ());
                    Err(db::classify(DbError::new("timeout", ""), Some(why.unwrap_or("timeout")), timeout_ms, started))
                }
            };
            // COMMIT on its own, so an answer that never comes is said as such (db::commit), never as a failure the
            // agent could safely repeat. Anything before it rolls back; closing rolls back too.
            let out = match out {
                Ok(e) => db::commit(c.execute("COMMIT")).await.into_res().map(|_| e),
                Err(e) => {
                    let _ = tokio::time::timeout(Duration::from_secs(5), c.execute("ROLLBACK")).await;
                    Err(e)
                }
            };
            let _ = tokio::time::timeout(Duration::from_secs(5), c.close()).await;
            out.map_err(|e| shift(e, &p.spans))
        }
        _ => {
            let mut c = MySqlConnection::connect_with(&db::my_options(cfg, &sess.database, password)).await?;
            // Quotes read the way guard::classify read them (see db::my_plain_quotes).
            db::my_plain_quotes(&mut c).await?;
            let pid: u64 = sqlx::query_scalar("select connection_id()").fetch_one(&mut c).await?;
            let reason = reg.add(rid, sess.control.clone(), pid as i64, timeout_ms);
            // Set once a schema change is on its way to the server: from then on only the server's own error answer
            // says it was not applied.
            let sent = std::sync::atomic::AtomicBool::new(false);
            let work = async {
                if !schema {
                    c.execute("START TRANSACTION READ WRITE").await?;
                    // MySQL only rolls back what its storage engine logs: prove the change is undoable first.
                    tx::my_guard(&mut c, &sql[..end], true, Some(&sess.database), None).await.map_err(|e| match e.kind {
                        "input" => DbError::input(format!("Not run: {} An agent's change runs only where Roll Back can undo it. Ask the user to run it in Loupe: open_in_loupe hands it over.", e.message)),
                        _ => e,
                    })?;
                }
                if schema {
                    allowed()?;
                    sent.store(true, std::sync::atomic::Ordering::Relaxed);
                }
                let ran = db::my_fetch(&mut c, &p.sql, &Cut { max_rows: cap, assist: Assist::Drain, binds: p.binds.clone(), sink: None }, "").await?;
                if !schema {
                    allowed()?;
                }
                Ok::<_, DbError>(ran.exec)
            };
            let out = tokio::time::timeout(guard, work).await;
            reg.remove(rid).await;
            let why = *reason.lock().unwrap();
            let sent = sent.load(std::sync::atomic::Ordering::Relaxed);
            // A schema change commits by itself: one sent without an answer of the server's own may have been applied.
            let applied = |e: DbError| DbError {
                kind: db::UNKNOWN,
                message: format!("Outcome unknown: the statement was sent, but the server did not answer ({}). MySQL commits schema changes by itself, so it may have been applied. Check the schema before running anything again.", e.message),
                ..e
            };
            let out = match out {
                Ok(Err(e)) if sent && (e.kind == "connection" || e.code.is_none()) => Err(applied(e)),
                Ok(r) => r.map_err(|e| db::classify(e, why, timeout_ms, started)),
                Err(_) => {
                    db::stop(&sess.control, pid as i64, ());
                    let e = DbError::new("timeout", format!("no answer within {} s", guard.as_secs()));
                    Err(if sent { applied(e) } else { db::classify(e, Some(why.unwrap_or("timeout")), timeout_ms, started) })
                }
            };
            let out = match out {
                Ok(e) if !schema => db::commit(c.execute("COMMIT")).await.into_res().map(|_| e),
                Ok(e) => Ok(e),
                Err(e) => {
                    let _ = tokio::time::timeout(Duration::from_secs(5), c.execute("ROLLBACK")).await;
                    Err(e)
                }
            };
            let _ = tokio::time::timeout(Duration::from_secs(5), c.close()).await;
            out.map_err(|e| shift(e, &p.spans))
        }
    }
}

fn shift(mut e: DbError, spans: &[(usize, usize, usize, usize)]) -> DbError {
    e.position = e.position.map(|pos| dash::remap(pos, spans));
    e
}

#[cfg(test)]
mod tests {
    /// At launch every unfinished export goes (none can be running yet) and finished ones stay until KEEP; before an
    /// export, an unfinished file as young as a running export's is left alone.
    #[test]
    fn sweep_at_launch_takes_every_unfinished_export() {
        let dir = std::env::temp_dir().join(format!("loupe-sweep-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (done, partial) = (dir.join("a.csv"), dir.join("b.csv.partial"));
        std::fs::write(&done, "x").unwrap();
        std::fs::write(&partial, "x").unwrap();
        super::sweep(&dir, false);
        assert!(done.exists() && partial.exists());
        super::sweep(&dir, true);
        assert!(done.exists() && !partial.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// What lifetime_on_the_server starts in a process of its own: an agent's Production export of a result that never
    /// ends by itself, which the driver then kills, freezes or cuts off from the server.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn lifetime_victim() {
        let Ok(port) = std::env::var("LOUPE_VICTIM_PORT") else { return };
        let mark = std::env::var("LOUPE_VICTIM_MARK").unwrap();
        let host = std::env::var("LOUPE_VICTIM_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let cfg = crate::settings::ConnConfig { id: "v".into(), name: "v".into(), engine: "postgres".into(), host, port: port.parse().unwrap(), database: "postgres".into(), user: "postgres".into(), ssl: "disable".into(), environment: Some("production".into()), ..Default::default() };
        let s = crate::db::open_as(&cfg, "postgres", "lifetime", 2, true).await.unwrap();
        let dir = std::env::temp_dir().join(format!("loupe-victim-{mark}"));
        let reg = crate::db::Registry::default();
        if let Some(ms) = std::env::var("LOUPE_VICTIM_CANCEL_MS").ok().and_then(|v| v.parse().ok()) {
            let reg = reg.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                reg.cancel("v", "cancelled").await;
            });
        }
        // generate_series in the select list streams its rows (in FROM it would first write them all to a temporary file).
        // An agent's whole export of 1M rows of 1 KB: the server builds the FETCH's result, then sends it (about 1 GB).
        let sql = format!("select g, repeat('x', 1000), '{mark}' from (select generate_series(1, 2000000000) as g) s");
        let limit = crate::mcp::PRODUCTION_EXPORT.timeout_s as u64 * 1000;
        let r = super::export(&s, &reg, &sql, &[], crate::export::Format::Csv, &dir, "v", 1_000_000, 1 << 31, "v", limit).await;
        let _ = std::fs::remove_dir_all(&dir);
        match r {
            Ok(x) => println!("VICTIM ok {} rows cut {:?}", x.rows, x.cut),
            Err(e) => println!("VICTIM {} {}", e.kind, e.message),
        }
    }

    /// An agent's Production export must not outlive Loupe on the server: after a crash (SIGKILL), a frozen client
    /// (SIGSTOP: the connection stays open, nothing is read) and a network cut (the server's interface goes down, so
    /// nothing it sends is acknowledged), the statement and its transaction must be gone within BOUND, enforced by the
    /// server alone (the Loupe process is dead or frozen). A cancel must clean up at once. These run on the path where a
    /// Production export is allowed: straight to the container's address, where the server sees Loupe's own socket. Where
    /// that cannot hold, it must be refused: PostgreSQL 11, the published port (Docker's forwarder stands between), and
    /// PgBouncer. Needs Docker and throwaway servers, e.g.
    ///   docker run -d --name loupe-life-pg16 -e POSTGRES_PASSWORD=lifetime -p 127.0.0.1:56416:5432 postgres:16
    /// listed in LOUPE_PG_LIFETIME as name:published-port,…, and PgBouncer in front of one of them in LOUPE_PGBOUNCER as
    /// name:port; run with `cargo test mcp::exec::tests::lifetime -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn lifetime_on_the_server() {
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};
        // The longest a Production export may run (its statement time limit), and a few seconds to notice it ended.
        const BOUND: Duration = Duration::from_secs(crate::mcp::PRODUCTION_EXPORT.timeout_s as u64 + 15);
        let targets = std::env::var("LOUPE_PG_LIFETIME").unwrap_or_else(|_| "loupe-life-pg11:56411,loupe-life-pg14:56414,loupe-life-pg16:56416,loupe-life-pg17:56417,loupe-life-pg18:56418".into());
        let psql = |name: &str, sql: &str| {
            let o = Command::new("docker").args(["exec", name, "psql", "-U", "postgres", "-Atc", sql]).output().unwrap();
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        };
        // Loupe's statement still running, Loupe's sessions inside a transaction (an aborted one shows no xact_start), and
        // what each Loupe session is doing.
        let probe = |name: &str, mark: &str| {
            let q = format!("select count(*) filter (where state = 'active' and query like '%' || '{mark}' || '%'), count(*) filter (where xact_start is not null or state like 'idle in transaction%'), coalesce(string_agg(state || '/' || coalesce(wait_event, '-'), ' '), '') from pg_stat_activity where application_name = 'Loupe'");
            let out = psql(name, &q);
            let mut f = out.splitn(3, '|');
            (f.next().unwrap_or("0").parse::<u32>().unwrap_or(0), f.next().unwrap_or("0").parse::<u32>().unwrap_or(0), f.next().unwrap_or("").to_string())
        };
        let psql_state = |name: &str| {
            let o = Command::new("docker").args(["exec", name, "cat", "/sys/class/net/eth0/operstate"]).output().unwrap();
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        };
        // The server's interface up or down (as a lost network: nothing it sends is acknowledged). Detached, as `docker run`
        // takes long to return once the container's network changes; done when the interface says so.
        let link = |name: &str, up: bool| {
            Command::new("docker").args(["run", "-d", "--rm", "--net", &format!("container:{name}"), "--cap-add", "NET_ADMIN", "--entrypoint", "ip", "postgres:17-alpine", "link", "set", "eth0", if up { "up" } else { "down" }]).output().unwrap();
            let want = if up { "up" } else { "down" };
            let t0 = Instant::now();
            while psql_state(name) != want && t0.elapsed() < Duration::from_secs(20) {
                std::thread::sleep(Duration::from_millis(100));
            }
        };
        let failures = std::sync::Mutex::new(vec![]);
        let address = |name: &str| {
            let o = Command::new("docker").args(["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name]).output().unwrap();
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        };
        let start = |host: &str, port: &str, mark: &str, cancel: bool| {
            Command::new(std::env::current_exe().unwrap())
                .args(["--ignored", "--exact", "mcp::exec::tests::lifetime_victim", "--nocapture", "--test-threads=1"])
                .env("LOUPE_VICTIM_HOST", host)
                .env("LOUPE_VICTIM_PORT", port)
                .env("LOUPE_VICTIM_MARK", mark)
                .envs(cancel.then_some(("LOUPE_VICTIM_CANCEL_MS", "1500")))
                .stdout(Stdio::piped())
                // A file, not a pipe nobody reads: a victim that panics (a sign-in that fails) says why there.
                .stderr(std::fs::File::create(std::env::temp_dir().join(format!("loupe-victim-{mark}.err"))).map(Stdio::from).unwrap_or_else(|_| Stdio::null()))
                .spawn()
                .unwrap()
        };
        // What an ended victim said (libtest may print "test … ... " before it on the same line); without a VICTIM line,
        // the end of what it wrote to stderr (a panic), so a failure says why.
        let said = |child: &mut std::process::Child, mark: &str| {
            let _ = child.wait();
            let out = String::from_utf8_lossy(&std::io::Read::bytes(child.stdout.take().unwrap()).map(|b| b.unwrap()).collect::<Vec<u8>>()).to_string();
            let err_file = std::env::temp_dir().join(format!("loupe-victim-{mark}.err"));
            let err = std::fs::read_to_string(&err_file).unwrap_or_default();
            let _ = std::fs::remove_file(&err_file);
            out.lines().find_map(|l| l.find("VICTIM").map(|i| l[i..].to_string())).unwrap_or_else(|| format!("VICTIM (nothing) stderr: {}", err.lines().filter(|l| !l.trim().is_empty()).rev().take(3).collect::<Vec<_>>().join(" | ")))
        };
        // A Production export through an intermediary: refused before it reads anything.
        let refused = |what: &str, host: &str, port: &str, want: &str| {
            let mark = format!("refused{}", uuid::Uuid::new_v4().simple());
            let s = said(&mut start(host, port, &mark, false), &mark);
            println!("{what} ({host}:{port}): {s}");
            if !(s.contains("Production exports are refused") && s.contains(want)) {
                failures.lock().unwrap().push(format!("{what}: {s}"));
            }
        };
        if let Some((name, port)) = std::env::var("LOUPE_PGBOUNCER").unwrap_or_else(|_| "loupe-life-pgbouncer:5432".into()).split_once(':') {
            refused("PgBouncer", &address(name), port, "PgBouncer");
        }
        // One thread per server: each has its own container, so the scenarios of different servers do not meet.
        let server = |t: &str| {
            let (name, published) = t.split_once(':').unwrap();
            let version: u32 = psql(name, "show server_version_num").parse().unwrap();
            let direct = address(name);
            refused(&format!("{name} through Docker's port forwarder"), "127.0.0.1", published, if version < 120000 { "PostgreSQL 12" } else { "PgBouncer" });
            for scenario in ["cancel", "crash", "frozen", "network"] {
                let mark = format!("lifetime{}", uuid::Uuid::new_v4().simple());
                let mut child = start(&direct, "5432", &mark, scenario == "cancel");
                // Until rows reach the victim's file (the server is sending), or the victim ends without them (refused).
                let file = std::env::temp_dir().join(format!("loupe-victim-{mark}"));
                let receiving = || std::fs::read_dir(&file).map(|d| d.flatten().any(|e| e.metadata().is_ok_and(|m| m.len() > 0))).unwrap_or(false);
                let t0 = Instant::now();
                while !receiving() && child.try_wait().unwrap().is_none() && t0.elapsed() < Duration::from_secs(60) {
                    std::thread::sleep(Duration::from_millis(20));
                }
                if child.try_wait().unwrap().is_some() {
                    let said = said(&mut child, &mark);
                    println!("{name} {version} {scenario}: ended: {said}");
                    // Refused (Production on a server without the bound), or the cancel that is the scenario.
                    let fine = if version < 120000 { said.contains("Production exports are refused") } else { scenario == "cancel" && said.contains("cancelled") && matches!(probe(name, &mark), (0, 0, _)) };
                    if !fine {
                        failures.lock().unwrap().push(format!("{name} {scenario}: {said}"));
                    }
                    let _ = std::fs::remove_dir_all(&file);
                    continue;
                }
                println!("{name} {scenario} +{:.1} s: rows arriving", t0.elapsed().as_secs_f64());
                let pid = child.id() as i32;
                match scenario {
                    // SAFETY: signals to the child this test started.
                    "crash" => unsafe { libc::kill(pid, libc::SIGKILL); },
                    "frozen" => unsafe { libc::kill(pid, libc::SIGSTOP); },
                    "network" => link(name, false),
                    _ => {}
                }
                // From the moment the client is gone (the interface takes a few seconds to go down).
                let acted = Instant::now();
                let (mut gone, mut last, mut seen) = (None, String::new(), String::new());
                while acted.elapsed() < Duration::from_secs(180) {
                    let (active, in_tx, detail) = probe(name, &mark);
                    last = format!("{active} running, {in_tx} in a transaction [{detail}]");
                    if detail != seen {
                        println!("{name} {scenario} +{:.1} s: {detail}", acted.elapsed().as_secs_f64());
                        seen = detail;
                    }
                    if active == 0 && in_tx == 0 {
                        gone = Some(acted.elapsed());
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(500));
                }
                if scenario == "network" {
                    link(name, true);
                }
                // SAFETY: as above; SIGKILL also ends a stopped process.
                unsafe { libc::kill(pid, libc::SIGKILL) };
                let _ = child.wait();
                let _ = std::fs::remove_dir_all(&file);
                let _ = std::fs::remove_file(std::env::temp_dir().join(format!("loupe-victim-{mark}.err")));
                psql(name, "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'Loupe'");
                match gone {
                    Some(d) => println!("{name} {version} {scenario}: gone from the server after {:.1} s", d.as_secs_f64()),
                    None => println!("{name} {version} {scenario}: STILL THERE after 180 s: {last}"),
                }
                // A cancel is Loupe's own and immediate: the statement goes within seconds, however much is left to send.
                let bound = if scenario == "cancel" { Duration::from_secs(5) } else { BOUND };
                if version < 120000 || gone.is_none_or(|d| d > bound) {
                    failures.lock().unwrap().push(format!("{name} {scenario}: {gone:?} {last}"));
                }
            }
        };
        let server = &server;
        std::thread::scope(|sc| {
            for t in targets.split(',') {
                sc.spawn(move || server(t));
            }
        });
        let failures = failures.into_inner().unwrap();
        assert!(failures.is_empty(), "{failures:#?}");
    }
}
