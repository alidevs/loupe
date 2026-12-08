// Database discovery: for the connection form, one temporary, metadata-only connection made with the form's
// settings, closed straight after; for agents, the same queries on the connection's open pool. Neither touches a
// saved connection.
use crate::db::{clean_version, my_options, pg_options, Pool, Session};
use crate::error::{DbError, Res};
use crate::settings::ConnConfig;
use serde::Serialize;
use sqlx::{Connection, Executor, MySqlConnection, PgConnection};
use std::time::Instant;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    /// Exactly as the server stores it.
    pub name: String,
    /// PostgreSQL template, or MySQL's own schemas (information_schema, mysql, performance_schema, sys).
    pub system: bool,
    /// PostgreSQL: allows connections and the account holds CONNECT. MySQL: always (it lists only what the account may use).
    pub can_connect: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Discovered {
    pub databases: Vec<Found>,
    /// PostgreSQL: the database Loupe connected to in order to read the list.
    pub via: Option<String>,
    /// MySQL: the account lacks the global SHOW DATABASES privilege, so the server lists only databases it holds privileges on.
    pub limited: bool,
    pub server_version: String,
    pub ms: u64,
}

const PG_VERSION: &str = "select 'PostgreSQL ' || current_setting('server_version')";
const PG_LIST: &str = "select datname::text, datistemplate, datallowconn and has_database_privilege(datname, 'CONNECT') from pg_database order by datname";
const MY_VERSION: &str = "select cast(concat(if(@@version_comment like '%MariaDB%', 'MariaDB ', 'MySQL '), version()) as char)";
const MY_LIST: &str = "select cast(SCHEMA_NAME as char) from information_schema.SCHEMATA order by 1";
const MY_SHOW_ALL: &str = "select count(*) from information_schema.USER_PRIVILEGES where PRIVILEGE_TYPE = 'SHOW DATABASES'";
const MY_SYSTEM: [&str; 4] = ["information_schema", "mysql", "performance_schema", "sys"];

fn pg_found(rows: Vec<(String, bool, bool)>) -> Vec<Found> {
    rows.into_iter().map(|(name, system, can_connect)| Found { name, system, can_connect }).collect()
}
fn my_found(names: Vec<String>) -> Vec<Found> {
    names.into_iter().map(|name| Found { system: MY_SYSTEM.contains(&name.as_str()), can_connect: true, name }).collect()
}

/// The list read on an open session's pool, no new connection.
pub struct Listed {
    pub databases: Vec<Found>,
    /// MySQL: as `Discovered::limited`.
    pub limited: bool,
    /// What the server says is selected (`current_database()`, `DATABASE()`): None when MySQL has none selected.
    pub current: Option<String>,
}

pub async fn on_session(s: &Session) -> Res<Listed> {
    match &s.pool {
        Pool::Pg(p) => Ok(Listed {
            databases: pg_found(sqlx::query_as(PG_LIST).fetch_all(p).await?),
            limited: false,
            current: sqlx::query_scalar("select current_database()::text").fetch_one(p).await?,
        }),
        Pool::My(p) => {
            let names: Vec<String> = sqlx::query_scalar(MY_LIST).fetch_all(p).await?;
            let show_all: i64 = sqlx::query_scalar(MY_SHOW_ALL).fetch_one(p).await?;
            let current: Option<String> = sqlx::query_scalar("select cast(database() as char)").fetch_one(p).await?;
            Ok(Listed { databases: my_found(names), limited: show_all == 0, current })
        }
    }
}

pub async fn discover(cfg: &ConnConfig, password: &str) -> Res<Discovered> {
    let t0 = Instant::now();
    let mut out = if cfg.engine == "postgres" { pg(cfg, password).await? } else { my(cfg, password).await? };
    out.ms = t0.elapsed().as_millis() as u64;
    Ok(out)
}

/// PostgreSQL reads the list from any database: the one in the form first, then the usual maintenance databases.
fn pg_candidates(entered: &str) -> Vec<String> {
    let mut v: Vec<String> = vec![];
    for d in [entered, "postgres", "template1"] {
        if !d.is_empty() && !v.iter().any(|x| x == d) {
            v.push(d.to_string());
        }
    }
    v
}

async fn pg(cfg: &ConnConfig, pw: &str) -> Res<Discovered> {
    let tried = pg_candidates(&cfg.database);
    let mut last: Option<DbError> = None;
    for db in &tried {
        let mut c = match PgConnection::connect_with(&pg_options(cfg, db, pw)).await {
            Ok(c) => c,
            Err(e) => {
                let e = DbError::from(e);
                // That database is missing (3D000) or closed to this account (42501): another may open.
                if matches!(e.code.as_deref(), Some("3D000" | "42501")) {
                    last = Some(e);
                    continue;
                }
                return Err(e);
            }
        };
        let version: String = sqlx::query_scalar(PG_VERSION).fetch_one(&mut c).await?;
        let rows: Vec<(String, bool, bool)> = sqlx::query_as(PG_LIST).fetch_all(&mut c).await?;
        let _ = c.close().await;
        return Ok(Discovered {
            databases: pg_found(rows),
            via: Some(db.clone()),
            limited: false,
            server_version: clean_version(&version),
            ms: 0,
        });
    }
    let last = last.unwrap_or_else(|| DbError::input("No database to connect to."));
    // The last error's code names only one of the databases tried, so it is said in the message, not as the error's own.
    let said = last.message.trim_end_matches('.').to_string() + &last.code.as_deref().map(|c| format!(" ({c})")).unwrap_or_default();
    Err(DbError {
        message: format!("Could not open any of the databases tried to read the list ({}): {said}. Enter a database this account can open in the Database field, then browse again.", tried.join(", ")),
        code: None,
        ..last
    })
}

async fn my(cfg: &ConnConfig, pw: &str) -> Res<Discovered> {
    // No default database: the account may lack access to the one in the form, and listing does not need one.
    let mut c = MySqlConnection::connect_with(&my_options(cfg, "", pw)).await?;
    c.execute("SET SESSION TRANSACTION READ ONLY").await?;
    let version: String = sqlx::query_scalar(MY_VERSION).fetch_one(&mut c).await?;
    let names: Vec<String> = sqlx::query_scalar(MY_LIST).fetch_all(&mut c).await?;
    let show_all: i64 = sqlx::query_scalar(MY_SHOW_ALL).fetch_one(&mut c).await?;
    let _ = c.close().await;
    Ok(Discovered {
        databases: my_found(names),
        via: None,
        limited: show_all == 0,
        server_version: clean_version(&version),
        ms: 0,
    })
}

/// Against the dev databases (`docker compose -f dev/docker-compose.yml up -d`). Run with `cargo test discover:: -- --ignored`.
#[cfg(test)]
mod live {
    use super::*;

    fn cfg(engine: &str, port: u16, database: &str, user: &str) -> ConnConfig {
        ConnConfig { id: "t-discover".into(), name: "t".into(), engine: engine.into(), host: "127.0.0.1".into(), port, database: database.into(), user: user.into(), ssl: "prefer".into(), ..Default::default() }
    }
    fn names(d: &Discovered, f: impl Fn(&Found) -> bool) -> Vec<&str> {
        d.databases.iter().filter(|x| f(x)).map(|x| x.name.as_str()).collect()
    }

    #[test]
    fn candidates() {
        assert_eq!(pg_candidates(""), ["postgres", "template1"]);
        assert_eq!(pg_candidates("Shop"), ["Shop", "postgres", "template1"]);
        assert_eq!(pg_candidates("postgres"), ["postgres", "template1"]);
    }

    #[tokio::test]
    #[ignore]
    async fn postgres() {
        // A missing database in the form still lists, through postgres.
        let d = discover(&cfg("postgres", 55442, "no_such_db", "loupe"), "loupe-dev").await.unwrap();
        assert_eq!(d.via.as_deref(), Some("postgres"));
        let open = names(&d, |x| !x.system && x.can_connect);
        assert!(open.contains(&"drift_prod") && open.contains(&"assessments"), "{open:?}");
        assert!(names(&d, |x| x.system).contains(&"template0"));
        let e = discover(&cfg("postgres", 55442, "", "loupe"), "wrong").await.unwrap_err();
        assert_eq!(e.code.as_deref(), Some("28P01"));
        assert!(!e.message.contains("wrong"));
    }

    #[tokio::test]
    #[ignore]
    async fn mysql() {
        let d = discover(&cfg("mysql", 53316, "", "root"), "root-dev").await.unwrap();
        assert!(!d.limited);
        assert!(names(&d, |x| x.system).contains(&"mysql"));
        // loupe_limited holds SELECT on two drift_prod tables: it sees drift_prod and information_schema, and is told the list is limited.
        let d = discover(&cfg("mysql", 53316, "", "loupe_limited"), "loupe-dev").await.unwrap();
        assert!(d.limited);
        assert_eq!(names(&d, |x| !x.system), ["drift_prod"]);
        let e = discover(&cfg("mysql", 53316, "", "loupe"), "wrong").await.unwrap_err();
        assert_eq!(e.code.as_deref(), Some("1045"));
    }

    #[tokio::test]
    #[ignore]
    async fn unreachable() {
        let e = discover(&cfg("postgres", 1, "", "loupe"), "x").await.unwrap_err();
        assert_eq!(e.kind, "connection");
    }

    fn listed(l: Listed) -> (Discovered, Option<String>) {
        (Discovered { databases: l.databases, via: None, limited: l.limited, server_version: String::new(), ms: 0 }, l.current)
    }

    #[tokio::test]
    #[ignore]
    async fn agents_list_on_the_open_pool() {
        use crate::db::open_as;
        // A database closed to PUBLIC: loupe sees it but may not connect; the admin may. Set up on a plain connection
        // (sessions are read-only).
        let admin_cfg = cfg("postgres", 55442, "postgres", "postgres");
        let mut c = PgConnection::connect("postgres://postgres:postgres-dev@127.0.0.1:55442/postgres?sslmode=require").await.unwrap();
        c.execute("drop database if exists discover_closed with (force)").await.unwrap();
        c.execute("create database discover_closed").await.unwrap();
        c.execute("revoke connect on database discover_closed from public").await.unwrap();
        let admin = open_as(&admin_cfg, "postgres", "postgres-dev", 1, true).await.unwrap();
        let (d, _) = listed(on_session(&admin).await.unwrap());
        assert!(names(&d, |x| x.can_connect).contains(&"discover_closed"));
        admin.close().await;

        let s = open_as(&cfg("postgres", 55442, "assessments", "loupe"), "assessments", "loupe-dev", 1, true).await.unwrap();
        let (d, current) = listed(on_session(&s).await.unwrap());
        assert!(!d.limited);
        assert_eq!(current.as_deref(), Some("assessments"));
        let open = names(&d, |x| !x.system && x.can_connect);
        assert!(open.contains(&"assessments") && open.contains(&"drift_prod") && !open.contains(&"discover_closed"), "{open:?}");
        assert!(names(&d, |x| !x.can_connect).contains(&"discover_closed"));
        assert!(names(&d, |x| x.system).contains(&"template0"));
        s.close().await;
        c.execute("drop database discover_closed").await.unwrap();

        // MySQL with a default database: that one is selected.
        let s = open_as(&cfg("mysql", 53316, "storefront", "root"), "storefront", "root-dev", 1, true).await.unwrap();
        let (d, current) = listed(on_session(&s).await.unwrap());
        assert_eq!(current.as_deref(), Some("storefront"));
        assert!(!d.limited && names(&d, |x| x.system).contains(&"mysql") && names(&d, |x| !x.system).len() > 1);
        // Without one: nothing is selected for agents, however few databases the account sees.
        let s = open_as(&cfg("mysql", 53316, "", "loupe_limited"), "", "loupe-dev", 1, true).await.unwrap();
        assert_eq!(s.database, "");
        let (d, current) = listed(on_session(&s).await.unwrap());
        assert_eq!(current, None);
        assert!(d.limited);
        assert_eq!(names(&d, |x| !x.system), ["drift_prod"]);
        assert!(names(&d, |x| x.system).contains(&"information_schema") && !names(&d, |x| x.system).contains(&"mysql"));
        // Loupe's own tabs still open on the first visible one.
        let ui = crate::db::open(&cfg("mysql", 53316, "", "loupe_limited"), "", "loupe-dev", 1).await.unwrap();
        assert_eq!(ui.database, "drift_prod");
    }
}
