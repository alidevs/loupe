// Execution plans for the SQL workspace's Explain and Analyze. The backend only asks the server for its plan, in the
// engine's own structured form (PostgreSQL JSON, MySQL TREE); src/plan/ reads it. Both run like every statement Loupe
// sends: in a read-only transaction that is rolled back, under the time limit, cancellable by request id.
use crate::db::{self, Registry, Session};
use crate::error::{DbError, Res};
use crate::lex;
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Explained {
    /// "pg-json" or "mysql-tree".
    pub format: &'static str,
    /// The plan exactly as the server returned it.
    pub raw: String,
    /// The statement that ran, EXPLAIN included.
    pub statement: String,
    /// The query was executed to measure it.
    pub analyzed: bool,
    pub ms: u64,
}

/// MySQL's version as (major, minor, patch); None for MariaDB or an unreadable version.
fn mysql_version(v: &str) -> Option<(u32, u32, u32)> {
    let n = v.strip_prefix("MySQL ")?;
    let mut it = n.split(|c: char| !c.is_ascii_digit()).filter(|s| !s.is_empty()).map(|s| s.parse::<u32>().ok());
    Some((it.next()??, it.next()??, it.next().flatten().unwrap_or(0)))
}

/// The EXPLAIN statement for `sql`, or why it cannot be explained (or measured) here.
pub fn statement(engine: &str, server_version: &str, sql: &str, analyze: bool) -> Res<String> {
    let scan = lex::scan(engine, sql);
    let body = sql[..scan.end].trim();
    if body.is_empty() {
        return Err(DbError::input("There is no SQL to explain."));
    }
    if matches!(scan.first.as_str(), "EXPLAIN" | "ANALYZE" | "ANALYSE" | "DESCRIBE" | "DESC") {
        return Err(DbError::input("Remove EXPLAIN from the statement: Explain and Analyze add it themselves."));
    }
    if analyze {
        // Only a statement that reads may run, and only one Loupe can tell writes nothing at the top level.
        if !scan.cursor_ok() {
            return Err(DbError::input("Analyze runs only SELECT, WITH, VALUES and TABLE statements that write nothing. Use Explain to see the plan without running it."));
        }
    }
    if engine == "postgres" {
        return Ok(if analyze { format!("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {body}") } else { format!("EXPLAIN (FORMAT JSON) {body}") });
    }
    let v = mysql_version(server_version).ok_or_else(|| DbError::input(format!("Plans need MySQL 8.0.16 or later; this server is {server_version}.")))?;
    if v < (8, 0, 16) {
        return Err(DbError::input(format!("Plans need MySQL 8.0.16 or later; this server is {server_version}.")));
    }
    if analyze && v < (8, 0, 18) {
        return Err(DbError::input(format!("Analyze needs MySQL 8.0.18 or later; this server is {server_version}.")));
    }
    Ok(if analyze { format!("EXPLAIN ANALYZE {body}") } else { format!("EXPLAIN FORMAT=TREE {body}") })
}

/// Asks the server for the plan of one statement. Analyze executes the statement (read-only, rolled back), on every
/// connection whatever its environment: the read-only transaction, not the label, is what keeps it from writing.
pub async fn explain(sess: &Session, reg: &Registry, sql: &str, rid: &str, timeout_ms: u64, analyze: bool, origin: &str) -> Res<Explained> {
    let stmt = statement(sess.engine(), &sess.server_version, sql, analyze)?;
    let e = db::execute(sess, reg, &stmt, rid, timeout_ms, 10, origin).await?;
    // PostgreSQL's JSON plan is one value; MySQL's TREE is one text cell.
    let raw = e
        .rows
        .iter()
        .filter_map(|r| r.first())
        .map(|v| match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        })
        .collect::<Vec<_>>()
        .join("\n");
    if raw.trim().is_empty() {
        return Err(DbError::new("db", "The server returned no plan."));
    }
    Ok(Explained { format: if sess.engine() == "postgres" { "pg-json" } else { "mysql-tree" }, raw, statement: stmt, analyzed: analyze, ms: e.ms })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statements() {
        let pg = |sql: &str, a: bool| statement("postgres", "PostgreSQL 16.4", sql, a);
        assert_eq!(pg("select 1;  -- done", false).unwrap(), "EXPLAIN (FORMAT JSON) select 1");
        assert_eq!(pg("select 1", true).unwrap(), "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) select 1");
        // Plans of writes may be looked at; measuring them is refused before anything is sent.
        assert!(pg("update t set a = 1", false).is_ok());
        for sql in ["update t set a = 1", "delete from t", "with x as (delete from t returning *) select * from x", "select * into u from t", "select * from t for update", "insert into t select 1", "call p()", "do $$ begin end $$"] {
            assert_eq!(pg(sql, true).unwrap_err().kind, "input", "{sql}");
        }
        assert_eq!(pg("explain select 1", false).unwrap_err().kind, "input");
        assert_eq!(pg("  ", false).unwrap_err().kind, "input");
        let my = |v: &str, a: bool| statement("mysql", v, "select 1", a);
        assert_eq!(my("MySQL 8.4.11", false).unwrap(), "EXPLAIN FORMAT=TREE select 1");
        assert_eq!(my("MySQL 8.0.18", true).unwrap(), "EXPLAIN ANALYZE select 1");
        assert!(my("MySQL 8.0.17", true).is_err());
        assert!(my("MySQL 5.7.44", false).is_err());
        assert!(my("MariaDB 11.4.2-MariaDB", false).is_err());
    }
}

/// Against the dev databases (`docker compose -f dev/docker-compose.yml up -d`). Run with `cargo test plan:: -- --ignored`.
#[cfg(test)]
mod live {
    use super::*;
    use crate::settings::ConnConfig;

    fn conn(engine: &str, user: &str, environment: &str) -> ConnConfig {
        let (port, db) = if engine == "postgres" { (55442, "assessments") } else { (53316, "storefront") };
        ConnConfig { id: "t-plan".into(), name: "t-plan".into(), engine: engine.into(), host: "127.0.0.1".into(), port, database: db.into(), user: user.into(), ssl: "require".into(), ssl_root_cert: None, ssl_root_cert_pem: None, environment: Some(environment.into()), allow_write: false }
    }

    async fn explain(s: &Session, reg: &Registry, sql: &str, rid: &str, timeout_ms: u64, analyze: bool) -> Res<Explained> {
        super::explain(s, reg, sql, rid, timeout_ms, analyze, "query").await
    }

    /// Explain plans without running; Analyze measures, inside the read-only transaction: even an administrator's
    /// session cannot write through it, and a statement that writes is refused before it is sent. The same holds on
    /// every environment: these sessions are labelled Production.
    #[tokio::test]
    #[ignore]
    async fn explains_and_measures_read_only() {
        let reg = Registry::default();
        let c = conn("postgres", "postgres", "production");
        let s = db::open(&c, &c.database, "postgres-dev", 2).await.unwrap();
        let e = explain(&s, &reg, "select * from playground.edit_lab where id = 1", "p", 10_000, false).await.unwrap();
        assert!(e.raw.trim_start().starts_with('[') && e.raw.contains("\"Plan Rows\"") && !e.raw.contains("Actual Rows"), "{}", e.raw);
        let a = explain(&s, &reg, "select count(*) from audit.request_log", "p", 30_000, true).await.unwrap();
        assert!(a.analyzed && a.raw.contains("\"Actual Rows\"") && a.raw.contains("\"Actual Total Time\"") && a.raw.contains("\"Execution Time\""), "{}", a.raw);
        // A write hidden in a function call still meets the read-only transaction.
        let pool = match &s.pool {
            db::Pool::Pg(p) => p.clone(),
            _ => unreachable!(),
        };
        let before: i64 = sqlx::query_scalar("select last_value from playground.edit_lab_id_seq").fetch_one(&pool).await.unwrap();
        let e = explain(&s, &reg, "select nextval('playground.edit_lab_id_seq')", "p", 10_000, true).await.unwrap_err();
        assert_eq!(e.code.as_deref(), Some("25006"), "{}", e.message);
        let after: i64 = sqlx::query_scalar("select last_value from playground.edit_lab_id_seq").fetch_one(&pool).await.unwrap();
        assert_eq!(before, after);
        assert_eq!(explain(&s, &reg, "update playground.edit_lab set qty = 1", "p", 10_000, true).await.unwrap_err().kind, "input");
        // Explain of a write plans it and changes nothing.
        assert!(explain(&s, &reg, "delete from playground.edit_lab", "p", 10_000, false).await.unwrap().raw.contains("ModifyTable"));
        // The time limit applies as to any statement.
        assert_eq!(explain(&s, &reg, "select pg_sleep(5)", "p", 1_000, true).await.unwrap_err().kind, "timeout");
        s.close().await;

        let c = conn("mysql", "root", "production");
        let m = db::open(&c, &c.database, "root-dev", 2).await.unwrap();
        let e = explain(&m, &reg, "select * from orders where customer_id = 10401", "m", 10_000, false).await.unwrap();
        assert!(e.raw.starts_with("-> ") && !e.raw.contains("actual time"), "{}", e.raw);
        let a = explain(&m, &reg, "select count(*) from orders", "m", 10_000, true).await.unwrap();
        assert!(a.analyzed && a.raw.contains("actual time") && a.raw.contains("rows="), "{}", a.raw);
        assert_eq!(explain(&m, &reg, "delete from orders", "m", 10_000, true).await.unwrap_err().kind, "input");
        assert_eq!(explain(&m, &reg, "select sleep(5)", "m", 1_000, true).await.unwrap_err().kind, "timeout");
        m.close().await;
    }
}
