// Explore column: what one column of a table holds, read on the server over the rows the Browse filter matches.
// Every statement reads at most `sample` rows of them (the first the server returns, not a random sample) unless the
// user asks for all; the answer says which. Identifiers come from the catalog and are quoted; the filter-bar
// condition is the one Browse applies, checked the same way; nothing the user typed is a value inside the SQL text.
// Read-only, under the connection's time limit, cancellable, logged to the history as "explore".
use crate::db::{check_cond, from_sql, ident, where_sql, Registry, Session};
use crate::error::{DbError, Res};
use crate::history;
use crate::introspect::ColumnMeta;
use crate::relations::read;
use crate::{lost, App};
use serde::{Deserialize, Serialize};
use std::time::Instant;
use tauri::State;

/// Buckets of a number or time histogram.
const BUCKETS: u32 = 24;
/// Most frequent values listed.
const TOP: u32 = 12;
/// JSON keys listed.
const KEYS: u32 = 20;
/// The most rows one exploration may read when it is not asked to read them all.
const MAX_SAMPLE: u64 = 1_000_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub schema: String,
    pub table: String,
    pub column: String,
    /// The Browse filter-bar condition, as applied there.
    pub cond: Option<String>,
    /// Read at most this many of the matching rows; null: all of them.
    pub sample: Option<u64>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Freq {
    pub value: Option<String>,
    pub n: u64,
}

/// A histogram bucket: how many values fell in it, and the smallest and largest of them (as the server prints them).
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Bin {
    pub n: u64,
    pub lo: String,
    pub hi: String,
}

/// Quartiles by rank (NTILE over the values read) and the values outside the 1.5 × IQR fences.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Spread {
    pub q1: Option<String>,
    pub median: Option<String>,
    pub q3: Option<String>,
    pub outliers: u64,
    pub low_fence: Option<String>,
    pub high_fence: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Explored {
    /// number, time, bool, json, category or opaque (binary and types without equality: counts only).
    pub shape: &'static str,
    /// Rows read.
    pub rows: u64,
    /// The rows read stopped at the sample size: there may be more.
    pub sampled: bool,
    pub sample: Option<u64>,
    /// The order a sample's rows were taken in: the primary key's columns (empty: the server's own order).
    pub sample_order: Vec<String>,
    pub nulls: u64,
    pub distinct: u64,
    pub min: Option<String>,
    pub max: Option<String>,
    pub avg: Option<String>,
    pub top: Vec<Freq>,
    pub bins: Vec<Bin>,
    pub spread: Option<Spread>,
    pub json_types: Vec<Freq>,
    pub json_keys: Vec<Freq>,
    pub ms: u64,
}

fn shape(c: &ColumnMeta) -> &'static str {
    match c.category {
        "int" | "num" | "money" => "number",
        "time" | "date" => "time",
        "bool" => "bool",
        "json" => "json",
        "text" | "enum" | "uuid" | "inet" | "array" => "category",
        _ => "opaque",
    }
}

/// The statements of one exploration, in the order they run, each selecting text only (see relations::read).
#[derive(Debug, PartialEq)]
struct Plan {
    summary: String,
    top: Option<String>,
    hist: Option<String>,
    spread: Option<String>,
    json_types: Option<String>,
    json_keys: Option<String>,
}

fn plan(engine: &str, t: &crate::introspect::TableMeta, c: &ColumnMeta, cond: Option<&str>, sample: Option<u64>) -> Res<Plan> {
    let pg = engine == "postgres";
    let sh = shape(c);
    let txt = |e: &str| if pg { format!("({e})::text") } else { format!("CAST({e} AS CHAR)") };
    let null = if pg { "NULL::text" } else { "CAST(NULL AS CHAR)" };
    // A value as text; MySQL keeps booleans as 0/1, which read as true/false here as they do in the grid.
    let vt = |e: &str| if sh == "bool" && !pg { format!("CASE WHEN {e} THEN 'true' ELSE 'false' END") } else { txt(e) };
    // Bucketing only needs a monotone number: doubles for numbers, seconds since 1970 for times (no zone involved).
    let dbl = |e: &str| match (sh, pg) {
        ("time", true) => format!("extract(epoch from {e})"),
        ("time", false) => format!("TIMESTAMPDIFF(SECOND, '1970-01-01 00:00:00', {e})"),
        (_, true) => format!("({e})::numeric::float8"),
        (_, false) => format!("({e} + 0E0)"),
    };
    // A sample is the first rows in primary-key order: left to itself the server may read them through any index, and
    // the first rows of an index on this very column all hold its smallest value.
    let order = if sample.is_some() && !t.primary_key.is_empty() { format!(" ORDER BY {}", t.primary_key.iter().map(|k| ident(engine, k)).collect::<Vec<_>>().join(", ")) } else { String::new() };
    let limit = sample.map(|n| format!(" LIMIT {}", n.clamp(1, MAX_SAMPLE))).unwrap_or_default();
    let cte = format!("WITH s AS (SELECT {} AS v FROM {}{}{order}{limit})", ident(engine, &c.name), from_sql(engine, t), where_sql(engine, t, &[], cond)?);
    // PostgreSQL's json and types without equality are told apart by their text.
    let distinct = if pg && matches!(c.category, "json" | "other") { "count(DISTINCT v::text)".to_string() } else { "count(DISTINCT v)".to_string() };
    let ordered = matches!(sh, "number" | "time");
    let (min, max) = if ordered { (txt("min(v)"), txt("max(v)")) } else { (null.into(), null.into()) };
    let avg = if sh == "number" { txt(if pg { "avg(v::numeric)" } else { "avg(v)" }) } else { null.into() };
    let summary = format!("{cte} SELECT {}, {}, {}, {min}, {max}, {avg} FROM s", txt("count(*)"), txt("count(v)"), txt(&distinct));

    let top = (matches!(sh, "category" | "bool") || matches!(c.category, "int" | "enum")).then(|| {
        format!("{cte} SELECT {}, {} FROM (SELECT v, count(*) AS n FROM s WHERE v IS NOT NULL GROUP BY v ORDER BY count(*) DESC, v LIMIT {TOP}) t ORDER BY t.n DESC, t.v", vt("t.v"), txt("t.n"))
    });
    let hist = ordered.then(|| {
        format!(
            "{cte}, r AS (SELECT min({d}) AS lo, max({d}) AS hi FROM s) SELECT {}, {}, {}, {} FROM (SELECT s.v, CASE WHEN r.hi = r.lo THEN 0 ELSE LEAST({}, FLOOR(({ds} - r.lo) * {BUCKETS} / (r.hi - r.lo))) END AS b FROM s CROSS JOIN r WHERE s.v IS NOT NULL) x GROUP BY x.b ORDER BY x.b",
            txt("x.b"),
            txt("count(*)"),
            txt("min(x.v)"),
            txt("max(x.v)"),
            BUCKETS - 1,
            d = dbl("v"),
            ds = dbl("s.v"),
        )
    });
    let spread = (sh == "number").then(|| {
        format!(
            "{cte}, q AS (SELECT v, {} AS d, ntile(4) OVER (ORDER BY v) AS n FROM s WHERE v IS NOT NULL), f AS (SELECT max(CASE WHEN n = 1 THEN d END) AS q1, max(CASE WHEN n = 3 THEN d END) AS q3 FROM q) SELECT {}, {}, {}, {}, {}, {} FROM q CROSS JOIN f",
            dbl("v"),
            txt("max(CASE WHEN q.n = 1 THEN q.v END)"),
            txt("max(CASE WHEN q.n = 2 THEN q.v END)"),
            txt("max(CASE WHEN q.n = 3 THEN q.v END)"),
            txt("sum(CASE WHEN q.d < f.q1 - 1.5 * (f.q3 - f.q1) OR q.d > f.q3 + 1.5 * (f.q3 - f.q1) THEN 1 ELSE 0 END)"),
            txt("max(f.q1 - 1.5 * (f.q3 - f.q1))"),
            txt("max(f.q3 + 1.5 * (f.q3 - f.q1))"),
        )
    });
    let (json_types, json_keys) = if sh == "json" {
        let (ty, keys) = if pg {
            (
                "SELECT jsonb_typeof(v::jsonb) AS k, count(*) AS n FROM s WHERE v IS NOT NULL GROUP BY 1".to_string(),
                format!("SELECT k, count(*) AS n FROM s CROSS JOIN LATERAL jsonb_object_keys(CASE WHEN jsonb_typeof(s.v::jsonb) = 'object' THEN s.v::jsonb END) AS k GROUP BY k ORDER BY count(*) DESC, k LIMIT {KEYS}"),
            )
        } else {
            (
                "SELECT JSON_TYPE(v) AS k, count(*) AS n FROM s WHERE v IS NOT NULL GROUP BY k".to_string(),
                format!("SELECT j.k, count(*) AS n FROM s, JSON_TABLE(JSON_KEYS(s.v), '$[*]' COLUMNS (k VARCHAR(512) PATH '$')) AS j GROUP BY j.k ORDER BY count(*) DESC, j.k LIMIT {KEYS}"),
            )
        };
        let wrap = |inner: String| format!("{cte} SELECT {}, {} FROM ({inner}) x ORDER BY x.n DESC, x.k", txt("x.k"), txt("x.n"));
        (Some(wrap(ty)), Some(wrap(keys)))
    } else {
        (None, None)
    };
    Ok(Plan { summary, top, hist, spread, json_types, json_keys })
}

fn num(v: &Option<String>) -> Res<u64> {
    // Sums and counts come back as text; PostgreSQL may print a whole float sum as "3".
    v.as_deref().and_then(|s| s.split('.').next()).and_then(|s| s.parse().ok()).ok_or_else(|| DbError::new("db", "The server returned no count."))
}

fn freqs(rows: Vec<Vec<Option<String>>>) -> Res<Vec<Freq>> {
    rows.into_iter().map(|r| Ok(Freq { n: num(&r[1])?, value: r[0].clone() })).collect()
}

pub async fn explore(sess: &Session, reg: &Registry, ask: &Ask, rid: &str, timeout_ms: u64) -> Res<Explored> {
    let engine = sess.engine();
    if let Some(c) = &ask.cond {
        check_cond(engine, c)?;
    }
    let cat = sess.catalog().await?;
    let t = cat.table(&ask.schema, &ask.table).ok_or_else(|| DbError::input(format!("{}.{} is not in the catalog. Refresh the connection.", ask.schema, ask.table)))?;
    let c = t.columns.iter().find(|c| c.name == ask.column).ok_or_else(|| DbError::input(format!("{}.{} has no column {}.", t.schema, t.name, ask.column)))?;
    let p = plan(engine, t, c, ask.cond.as_deref().filter(|s| !s.trim().is_empty()), ask.sample)?;
    let t0 = Instant::now();
    let run = |sql: String| async move {
        let (at, t1) = (history::now_ms(), Instant::now());
        let out = read(sess, reg, rid, &sql, &[], timeout_ms).await;
        history::log(sess, "explore", &sql, None, at, t1.elapsed().as_millis() as u64, out.as_ref().map(|r| (Some(r.len() as u64), None)));
        out
    };
    let s = run(p.summary).await?;
    let row = s.into_iter().next().ok_or_else(|| DbError::new("db", "The server returned no summary."))?;
    let (rows, present) = (num(&row[0])?, num(&row[1])?);
    let sample = ask.sample.map(|n| n.clamp(1, MAX_SAMPLE));
    let mut out = Explored { shape: shape(c), rows, sampled: sample.is_some_and(|n| rows >= n), sample, sample_order: if sample.is_some() { t.primary_key.clone() } else { vec![] }, nulls: rows - present, distinct: num(&row[2])?, min: row[3].clone(), max: row[4].clone(), avg: row[5].clone(), top: vec![], bins: vec![], spread: None, json_types: vec![], json_keys: vec![], ms: 0 };
    // Nothing but NULLs (or no rows): the rest would only say so again.
    if present > 0 {
        if let Some(sql) = p.top {
            out.top = freqs(run(sql).await?)?;
        }
        if let Some(sql) = p.hist {
            out.bins = run(sql).await?.into_iter().map(|r| Ok(Bin { n: num(&r[1])?, lo: r[2].clone().unwrap_or_default(), hi: r[3].clone().unwrap_or_default() })).collect::<Res<_>>()?;
        }
        if let Some(sql) = p.spread {
            if let Some(r) = run(sql).await?.into_iter().next() {
                out.spread = Some(Spread { q1: r[0].clone(), median: r[1].clone(), q3: r[2].clone(), outliers: num(&r[3]).unwrap_or(0), low_fence: r[4].clone(), high_fence: r[5].clone() });
            }
        }
        if let Some(sql) = p.json_types {
            out.json_types = freqs(run(sql).await?)?;
        }
        if let Some(sql) = p.json_keys {
            out.json_keys = freqs(run(sql).await?)?;
        }
    }
    out.ms = t0.elapsed().as_millis() as u64;
    Ok(out)
}

/// Explore one column of a table (see `Ask`). Production runs get Production's shorter time limit.
#[tauri::command]
pub async fn explore_column(app: State<'_, App>, h: tauri::AppHandle, id: String, ask: Ask, request_id: String, timeout_ms: u64) -> Res<Explored> {
    let cfg = app.config(&id)?;
    let s = app.session(&id).await?;
    let timeout_ms = crate::dash::timeout_for(cfg.environment.as_deref(), timeout_ms);
    lost(&h, &id, explore(&s, &app.running, &ask, &request_id, timeout_ms).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::introspect::TableMeta;

    fn col(name: &str, ty: &str, category: &'static str) -> ColumnMeta {
        ColumnMeta { name: name.into(), ty: ty.into(), category, nullable: true, default: None, comment: None, enum_values: None, elem: None }
    }

    fn table() -> TableMeta {
        TableMeta {
            schema: "sales".into(),
            name: "or\"ders".into(),
            kind: "table",
            comment: None,
            estimate: None,
            size_bytes: None,
            primary_key: vec!["id".into()],
            columns: vec![col("id", "bigint", "int"), col("total`", "numeric(10,2)", "num"), col("placed_at", "timestamptz", "time"), col("meta", "jsonb", "json"), col("note", "text", "text"), col("blob", "bytea", "binary")],
            foreign_keys: vec![],
            indexes: vec![],
            constraints: vec![],
        }
    }

    #[test]
    fn statements_by_shape() {
        let t = table();
        let c = |n: &str| t.columns.iter().find(|c| c.name == n).unwrap().clone();
        let p = plan("postgres", &t, &c("total`"), Some("status = 'paid'"), Some(500)).unwrap();
        assert!(p.summary.starts_with("WITH s AS (SELECT \"total`\" AS v FROM \"sales\".\"or\"\"ders\" WHERE (\nstatus = 'paid'\n) ORDER BY \"id\" LIMIT 500)"), "{}", p.summary);
        assert!(p.hist.is_some() && p.spread.is_some() && p.top.is_none() && p.json_keys.is_none());
        let all = plan("mysql", &t, &c("total`"), None, None).unwrap();
        assert!(all.summary.starts_with("WITH s AS (SELECT `total``` AS v FROM `sales`.`or\"ders`)"), "{}", all.summary);
        assert!(plan("mysql", &t, &c("placed_at"), None, Some(10)).unwrap().hist.unwrap().contains("TIMESTAMPDIFF(SECOND"));
        let j = plan("postgres", &t, &c("meta"), None, Some(10)).unwrap();
        assert!(j.json_keys.is_some() && j.hist.is_none() && j.top.is_none());
        assert!(j.summary.contains("count(DISTINCT v::text)"), "PostgreSQL's json has no equality: told apart by text");
        let txt = plan("postgres", &t, &c("note"), None, Some(10)).unwrap();
        assert!(txt.top.is_some() && txt.hist.is_none());
        let b = plan("postgres", &t, &c("blob"), None, Some(10)).unwrap();
        assert!(b.top.is_none() && b.hist.is_none(), "binary: counts only");
        assert!(plan("postgres", &t, &c("id"), None, Some(0)).unwrap().summary.contains(" LIMIT 1)"), "a sample of at least one row");
        // The condition goes through the filter bar's own checks.
        assert!(plan("postgres", &t, &c("id"), Some("1=1; drop table x"), Some(10)).is_err());
    }
}

/// Against the dev databases (dev/seed). Run with `cargo test --manifest-path src-tauri/Cargo.toml explore:: -- --include-ignored`.
#[cfg(test)]
mod live {
    use super::*;
    use crate::db;
    use crate::settings::ConnConfig;

    async fn open(engine: &str) -> Session {
        history::init(std::env::temp_dir().join(format!("loupe-live-{}", std::process::id())));
        let (port, database) = if engine == "postgres" { (55442, "assessments") } else { (53316, "storefront") };
        let cfg = ConnConfig { id: format!("t-ex-{engine}"), name: "x".into(), engine: engine.into(), host: "127.0.0.1".into(), port, database: database.into(), user: "loupe".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        db::open(&cfg, database, "loupe-dev", 4).await.unwrap()
    }

    fn ask(schema: &str, table: &str, column: &str, cond: Option<&str>, sample: Option<u64>) -> Ask {
        Ask { schema: schema.into(), table: table.into(), column: column.into(), cond: cond.map(Into::into), sample }
    }

    #[tokio::test]
    #[ignore]
    async fn mysql_explore() {
        let s = open("mysql").await;
        let reg = Registry::default();
        // A category: the counts add up to the rows read, NULLs apart.
        let e = explore(&s, &reg, &ask("storefront", "orders", "status", None, None), "a", 10_000).await.unwrap();
        assert_eq!((e.shape, e.sampled), ("category", false));
        assert_eq!(e.top.iter().map(|f| f.n).sum::<u64>() + e.nulls, e.rows);
        // A number: buckets add up, quartiles in order, the filter applies.
        let n = explore(&s, &reg, &ask("storefront", "orders", "total", Some("status = 'paid'"), None), "b", 10_000).await.unwrap();
        assert_eq!(n.bins.iter().map(|b| b.n).sum::<u64>(), n.rows - n.nulls);
        let sp = n.spread.as_ref().unwrap();
        let f = |v: &Option<String>| v.as_deref().unwrap().parse::<f64>().unwrap();
        assert!(f(&sp.q1) <= f(&sp.median) && f(&sp.median) <= f(&sp.q3));
        // A large table read as a sample: it says so.
        let big = explore(&s, &reg, &ask("storefront", "page_views", "device", None, Some(5000)), "c", 10_000).await.unwrap();
        assert_eq!((big.rows, big.sampled, big.sample_order.clone()), (5000, true, vec!["id".to_string()]));
        // The sample follows the primary key, never an index on the column itself (whose first rows all share its smallest value).
        let path = explore(&s, &reg, &ask("storefront", "page_views", "path", None, Some(20_000)), "c2", 10_000).await.unwrap();
        assert!(path.distinct > 1, "{path:?}");
        // Time, boolean and JSON.
        let t = explore(&s, &reg, &ask("storefront", "page_views", "viewed_at", None, Some(5000)), "d", 10_000).await.unwrap();
        assert!(!t.bins.is_empty() && t.min.is_some() && t.max.is_some());
        let b = explore(&s, &reg, &ask("storefront", "customers", "marketing_opt_in", None, None), "e", 10_000).await.unwrap();
        assert!(b.top.iter().all(|f| matches!(f.value.as_deref(), Some("true") | Some("false"))), "{:?}", b.top);
        let j = explore(&s, &reg, &ask("storefront", "orders", "meta", None, None), "f", 10_000).await.unwrap();
        assert!(!j.json_types.is_empty(), "{j:?}");
        // A bad condition is refused before anything runs.
        assert!(explore(&s, &reg, &ask("storefront", "orders", "status", Some("1; delete from orders"), None), "g", 10_000).await.is_err());
    }

    #[tokio::test]
    #[ignore]
    async fn postgres_explore() {
        let s = open("postgres").await;
        let reg = Registry::default();
        let e = explore(&s, &reg, &ask("public", "attempts", "status", None, None), "a", 10_000).await.unwrap();
        assert_eq!(e.top.iter().map(|f| f.n).sum::<u64>() + e.nulls, e.rows);
        let n = explore(&s, &reg, &ask("public", "attempts", "score", None, None), "b", 10_000).await.unwrap();
        assert_eq!(n.bins.iter().map(|b| b.n).sum::<u64>(), n.rows - n.nulls);
        assert!(n.avg.is_some() && n.spread.is_some());
        let t = explore(&s, &reg, &ask("public", "attempts", "started_at", Some("status = 'graded'"), Some(50)), "c", 10_000).await.unwrap();
        assert!(t.rows <= 50 && !t.bins.is_empty());
        let j = explore(&s, &reg, &ask("public", "attempts", "integrity", None, None), "d", 10_000).await.unwrap();
        assert!(!j.json_types.is_empty() && !j.json_keys.is_empty(), "{j:?}");
        let id = explore(&s, &reg, &ask("public", "attempts", "id", None, None), "e", 10_000).await.unwrap();
        assert_eq!(id.distinct, id.rows, "uuid keys are all distinct");
    }
}
