// AI Activity: every agent operation (and every refused connection) in `ai-activity.db`, beside the query history
// but apart from it, with its own retention. SQL is kept with its values masked (lex::masked: strings, numbers and
// comments become ? and /* … */), so it says which statement ran, not the data it carried; bound values are never kept.
use crate::error::{DbError, Res};
use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions, SqliteSynchronous};
use sqlx::{QueryBuilder, Row, Sqlite};
use std::path::Path;

#[derive(Debug, Clone, Default)]
pub struct Entry {
    pub at: i64,
    pub client_id: String,
    pub client_name: String,
    /// The executable that started the agent's bridge, as macOS reports it (server::launcher). A record for the user:
    /// any program running as the user can start the bridge, so it says what did, not who was allowed to.
    pub launcher: Option<String>,
    pub session_id: String,
    pub conn_id: Option<String>,
    pub conn_name: Option<String>,
    pub environment: Option<String>,
    pub tool: String,
    /// SELECT, INSERT, CREATE… or the tool's own kind of work (schema, explain).
    pub operation: String,
    pub sql: Option<String>,
    pub ms: u64,
    pub rows: Option<u64>,
    pub affected: Option<u64>,
    /// ok | error | blocked | cancelled
    pub status: &'static str,
    pub message: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Query {
    pub search: Option<String>,
    pub client_id: Option<String>,
    pub conn_id: Option<String>,
    pub status: Option<String>,
    pub tool: Option<String>,
    pub before_id: Option<i64>,
    pub limit: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub id: i64,
    pub at: i64,
    pub client_id: String,
    pub client_name: String,
    pub launcher: Option<String>,
    pub session_id: String,
    pub conn_id: Option<String>,
    pub conn_name: Option<String>,
    pub environment: Option<String>,
    pub tool: String,
    pub operation: String,
    pub sql: Option<String>,
    pub ms: i64,
    pub rows: Option<i64>,
    pub affected: Option<i64>,
    pub status: String,
    pub message: Option<String>,
}

pub async fn open(dir: &Path) -> Res<SqlitePool> {
    std::fs::create_dir_all(dir).map_err(|e| DbError::input(format!("Could not create {}: {e}.", dir.display())))?;
    let o = SqliteConnectOptions::new().filename(dir.join("ai-activity.db")).create_if_missing(true).journal_mode(SqliteJournalMode::Wal).synchronous(SqliteSynchronous::Normal);
    let pool = SqlitePoolOptions::new().max_connections(1).connect_with(o).await?;
    sqlx::raw_sql(
        "CREATE TABLE IF NOT EXISTS activity (
            id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
            client_id TEXT NOT NULL, client_name TEXT NOT NULL, session_id TEXT NOT NULL,
            conn_id TEXT, conn_name TEXT, environment TEXT, tool TEXT NOT NULL, operation TEXT NOT NULL, sql TEXT,
            ms INTEGER NOT NULL, row_count INTEGER, affected INTEGER, status TEXT NOT NULL, message TEXT
        );
        CREATE INDEX IF NOT EXISTS activity_at ON activity (at);",
    )
    .execute(&pool)
    .await?;
    // Added in 0.15.5; earlier entries have none.
    let columns: Vec<String> = sqlx::query_scalar("SELECT name FROM pragma_table_info('activity')").fetch_all(&pool).await?;
    if !columns.iter().any(|c| c == "launcher") {
        sqlx::query("ALTER TABLE activity ADD COLUMN launcher TEXT").execute(&pool).await?;
    }
    Ok(pool)
}

pub async fn insert(pool: &SqlitePool, e: &Entry) -> Res<()> {
    sqlx::query("INSERT INTO activity (at, client_id, client_name, launcher, session_id, conn_id, conn_name, environment, tool, operation, sql, ms, row_count, affected, status, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(e.at)
        .bind(&e.client_id)
        .bind(&e.client_name)
        .bind(&e.launcher)
        .bind(&e.session_id)
        .bind(&e.conn_id)
        .bind(&e.conn_name)
        .bind(&e.environment)
        .bind(&e.tool)
        .bind(&e.operation)
        .bind(&e.sql)
        .bind(e.ms as i64)
        .bind(e.rows.map(|n| n as i64))
        .bind(e.affected.map(|n| n as i64))
        .bind(e.status)
        .bind(&e.message)
        .execute(pool)
        .await?;
    Ok(())
}

pub async fn list(pool: &SqlitePool, q: &Query) -> Res<Vec<Activity>> {
    let mut b: QueryBuilder<Sqlite> = QueryBuilder::new("SELECT id, at, client_id, client_name, session_id, conn_id, conn_name, environment, tool, operation, sql, ms, row_count, affected, status, message, launcher FROM activity WHERE 1 = 1");
    if let Some(s) = q.search.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let like = format!("%{}%", s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"));
        b.push(" AND (sql LIKE ").push_bind(like.clone()).push(" ESCAPE '\\' OR conn_name LIKE ").push_bind(like.clone()).push(" ESCAPE '\\' OR message LIKE ").push_bind(like.clone()).push(" ESCAPE '\\' OR launcher LIKE ").push_bind(like).push(" ESCAPE '\\')");
    }
    if let Some(v) = &q.client_id {
        b.push(" AND client_id = ").push_bind(v.clone());
    }
    if let Some(v) = &q.conn_id {
        b.push(" AND conn_id = ").push_bind(v.clone());
    }
    if let Some(v) = &q.status {
        b.push(" AND status = ").push_bind(v.clone());
    }
    if let Some(v) = &q.tool {
        b.push(" AND tool = ").push_bind(v.clone());
    }
    if let Some(v) = q.before_id {
        b.push(" AND id < ").push_bind(v);
    }
    b.push(" ORDER BY id DESC LIMIT ").push_bind(q.limit.unwrap_or(200).clamp(1, 1000));
    let rows = b.build().fetch_all(pool).await?;
    Ok(rows
        .into_iter()
        .map(|r| Activity {
            id: r.get(0),
            at: r.get(1),
            client_id: r.get(2),
            client_name: r.get(3),
            session_id: r.get(4),
            conn_id: r.get(5),
            conn_name: r.get(6),
            environment: r.get(7),
            tool: r.get(8),
            operation: r.get(9),
            sql: r.get(10),
            ms: r.get(11),
            rows: r.get(12),
            affected: r.get(13),
            status: r.get(14),
            message: r.get(15),
            launcher: r.get(16),
        })
        .collect())
}

/// Delete entries that started before `before_ms` (all when None); returns how many went.
pub async fn clear(pool: &SqlitePool, before_ms: Option<i64>) -> Res<u64> {
    let r = match before_ms {
        Some(t) => sqlx::query("DELETE FROM activity WHERE at < ?").bind(t).execute(pool).await?,
        None => sqlx::query("DELETE FROM activity").execute(pool).await?,
    };
    Ok(r.rows_affected())
}
