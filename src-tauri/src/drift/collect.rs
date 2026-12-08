// Metadata snapshots for the Schema Drift Explorer. Catalog queries only (never application rows), a fixed handful per
// engine for all requested schemas at once (never one per table), each run through db::execute: read-only
// transaction, time limit, cancellable by request id, logged to the history as internal "introspection".
use super::{ColumnSnap, ConstraintSnap, EnumSnap, FkRef, Generated, IndexKey, IndexSnap, Prop, SchemaSnap, SeqSnap, Snapshot, Step, TableSnap, ViewSnap};
use crate::db::{self, Registry, Session};
use crate::error::{DbError, Res};
use crate::history;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

type Strs = Vec<Option<String>>;

/// Runs catalog statements one after another, checking for a stop between them and reporting progress.
struct Reader<'a> {
    sess: &'a Session,
    reg: &'a Registry,
    rid: &'a str,
    timeout_ms: u64,
    stop: &'a AtomicBool,
    progress: &'a (dyn Fn(Step) + Send + Sync),
    done: u32,
    total: u32,
}

impl Reader<'_> {
    async fn rows(&mut self, label: &'static str, sql: &str) -> Res<Vec<Strs>> {
        if self.stop.load(Ordering::SeqCst) {
            return Err(DbError::new("cancelled", "The comparison was canceled."));
        }
        let e = db::execute(self.sess, self.reg, sql, self.rid, self.timeout_ms, 1_000_000, "introspection").await?;
        // A cut-short catalog read would look like missing objects: refuse it instead.
        if e.truncated {
            return Err(DbError::new("db", format!("The {label} metadata exceeded a million rows; only metadata that can be read whole is compared.")));
        }
        self.done += 1;
        (self.progress)(Step { done: self.done, total: self.total, label });
        Ok(e.rows.into_iter().map(|r| r.into_iter().map(text).collect()).collect())
    }
}

fn text(v: Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::String(s) => Some(s),
        other => Some(other.to_string()),
    }
}
fn s(r: &Strs, i: usize) -> String {
    r[i].clone().unwrap_or_default()
}
fn o(r: &Strs, i: usize) -> Option<String> {
    r[i].clone().filter(|v| !v.is_empty())
}
fn yes(r: &Strs, i: usize) -> bool {
    matches!(r[i].as_deref(), Some("true" | "1" | "t" | "YES"))
}
fn strs(r: &Strs, i: usize) -> Vec<String> {
    r[i].as_deref().and_then(|j| serde_json::from_str::<Vec<String>>(j).ok()).unwrap_or_default()
}
fn prop(key: &str, value: impl Into<String>) -> Prop {
    Prop { key: key.into(), value: value.into(), info: false }
}

/// A SQL string literal list for `in (...)`. MySQL also treats backslash as an escape inside literals.
fn list(names: &[String], mysql: bool) -> String {
    let lit = |n: &String| {
        let n = if mysql { n.replace('\\', "\\\\") } else { n.clone() };
        format!("'{}'", n.replace('\'', "''"))
    };
    names.iter().map(lit).collect::<Vec<_>>().join(", ")
}

/// "PostgreSQL 16.14" → (16, 14, 0); "MySQL 8.0.28" → (8, 0, 28).
pub fn version(v: &str) -> (u32, u32, u32) {
    let mut it = v.split(|c: char| !c.is_ascii_digit()).filter(|x| !x.is_empty()).map(|x| x.parse().unwrap_or(0));
    (it.next().unwrap_or(0), it.next().unwrap_or(0), it.next().unwrap_or(0))
}

/// Collect `schemas` from `sess`. Each statement runs under request id `rid`; `stop` is checked between statements
/// (a cancel arriving between two statements stops the next one from starting). `progress` hears after each step.
pub async fn snapshot(sess: &Session, reg: &Registry, rid: &str, schemas: &[String], timeout_ms: u64, stop: &AtomicBool, progress: &(dyn Fn(Step) + Send + Sync)) -> Res<Snapshot> {
    let started_ms = history::now_ms();
    let mysql = sess.engine() == "mysql";
    let mut r = Reader { sess, reg, rid, timeout_ms, stop, progress, done: 0, total: if mysql { 7 } else { 8 } };
    let v = version(&sess.server_version);
    let schemas_snap = if mysql { my(&mut r, schemas, v).await? } else { pg(&mut r, schemas, v).await? };
    Ok(Snapshot { engine: sess.engine(), server_version: sess.server_version.clone(), version: v, database: sess.database.clone(), started_ms, finished_ms: history::now_ms(), schemas: schemas_snap })
}

/* PostgreSQL ------------------------------------------------------------------------------------------------------ */

fn action(c: &str) -> String {
    match c {
        "r" => "RESTRICT",
        "c" => "CASCADE",
        "n" => "SET NULL",
        "d" => "SET DEFAULT",
        _ => "NO ACTION",
    }
    .into()
}

/// The table or view a row belongs to, by relation oid.
enum Rel {
    Table(usize, usize),
    View(usize, usize),
}

async fn pg(r: &mut Reader<'_>, names: &[String], v: (u32, u32, u32)) -> Res<Vec<SchemaSnap>> {
    let inn = list(names, false);
    let gen = if v.0 >= 12 { "a.attgenerated::text" } else { "''" };
    let nnd = if v.0 >= 15 { "i.indnullsnotdistinct::text" } else { "'false'" };
    let con_nnd = if v.0 >= 15 { "(select x.indnullsnotdistinct::text from pg_index x where x.indexrelid = con.conindid)" } else { "'false'" };
    // Catalogs show every object's metadata whatever the user's privileges, so nothing is filtered by them.
    let found = r.rows("schemas", &format!("select nspname::text from pg_namespace where nspname in ({inn})")).await?;
    let db = r.rows("database", "select pg_encoding_to_char(encoding)::text, datcollate::text, datctype::text from pg_database where datname = current_database()").await?;
    let rels = r
        .rows(
            "tables",
            &format!(
                r#"select c.oid::text, n.nspname::text, c.relname::text, c.relkind::text, c.relpersistence::text,
                  case when c.relkind = 'p' then pg_get_partkeydef(c.oid) end,
                  case when c.relispartition then (select quote_ident(pn.nspname) || '.' || quote_ident(pc.relname) from pg_inherits i join pg_class pc on pc.oid = i.inhparent join pg_namespace pn on pn.oid = pc.relnamespace where i.inhrelid = c.oid limit 1) || ' ' || pg_get_expr(c.relpartbound, c.oid) end,
                  c.relrowsecurity::text, am.amname::text,
                  case when c.relkind in ('v', 'm') then pg_get_viewdef(c.oid) end,
                  array_to_string(c.reloptions, ', ')
                from pg_class c join pg_namespace n on n.oid = c.relnamespace left join pg_am am on am.oid = c.relam
                where n.nspname in ({inn}) and c.relkind in ('r', 'p', 'f', 'v', 'm')
                order by 2, 3"#
            ),
        )
        .await?;
    let cols = r
        .rows(
            "columns",
            &format!(
                r#"select a.attrelid::text, a.attname::text, format_type(a.atttypid, a.atttypmod), a.attnotnull::text, pg_get_expr(d.adbin, d.adrelid),
                  a.attidentity::text, {gen},
                  case when a.attcollation <> 0 and a.attcollation <> t.typcollation then case when cn.nspname = 'pg_catalog' then quote_ident(co.collname) else quote_ident(cn.nspname) || '.' || quote_ident(co.collname) end end,
                  case when et.typtype = 'e' then format_type(et.oid, null) end
                from pg_attribute a
                join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
                join pg_type t on t.oid = a.atttypid
                left join pg_type et on et.oid = case when t.typtype = 'e' then t.oid when t.typelem <> 0 then t.typelem end
                left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
                left join pg_collation co on co.oid = a.attcollation left join pg_namespace cn on cn.oid = co.collnamespace
                where n.nspname in ({inn}) and c.relkind in ('r', 'p', 'f', 'v', 'm') and a.attnum > 0 and not a.attisdropped
                order by a.attrelid, a.attnum"#
            ),
        )
        .await?;
    // Indexes that back a primary key, unique or exclusion constraint are reported with the constraint.
    let idx = r
        .rows(
            "indexes",
            &format!(
                r#"select i.indrelid::text, ic.relname::text, i.indisunique::text, am.amname::text, i.indnkeyatts::text, pg_get_expr(i.indpred, i.indrelid),
                  (select json_agg(json_build_array(pg_get_indexdef(i.indexrelid, k, true), (i.indkey[k - 1] <> 0)::text, coalesce(i.indoption[k - 1], 0)::text,
                       case when oc.oid is not null and not oc.opcdefault then oc.opcname::text end,
                       case when co.oid is not null and co.oid <> coalesce(att.attcollation, 100) then case when cn.nspname = 'pg_catalog' then quote_ident(co.collname) else quote_ident(cn.nspname) || '.' || quote_ident(co.collname) end end) order by k)::text
                   from generate_series(1, i.indnatts) k
                   left join pg_opclass oc on oc.oid = i.indclass[k - 1]
                   left join pg_attribute att on att.attrelid = i.indrelid and att.attnum = i.indkey[k - 1]
                   left join pg_collation co on co.oid = i.indcollation[k - 1] left join pg_namespace cn on cn.oid = co.collnamespace),
                  pg_get_indexdef(i.indexrelid), {nnd}
                from pg_index i
                join pg_class ic on ic.oid = i.indexrelid join pg_am am on am.oid = ic.relam
                join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
                where n.nspname in ({inn}) and not exists (select 1 from pg_constraint x where x.conindid = i.indexrelid and x.conrelid = i.indrelid and x.contype in ('p', 'u', 'x'))
                order by 1, 2"#
            ),
        )
        .await?;
    let cons = r
        .rows(
            "constraints",
            &format!(
                r#"select con.conrelid::text, con.conname::text, con.contype::text, pg_get_constraintdef(con.oid),
                  (select json_agg(a.attname::text order by k.o)::text from unnest(con.conkey) with ordinality k(n, o) join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.n),
                  fn.nspname::text, fc.relname::text,
                  (select json_agg(a.attname::text order by k.o)::text from unnest(con.confkey) with ordinality k(n, o) join pg_attribute a on a.attrelid = con.confrelid and a.attnum = k.n),
                  con.confupdtype::text, con.confdeltype::text, con.confmatchtype::text, con.condeferrable::text, con.condeferred::text, con.convalidated::text,
                  case when con.contype = 'c' then pg_get_expr(con.conbin, con.conrelid) end,
                  case when con.contype = 'u' then {con_nnd} end
                from pg_constraint con
                join pg_class c on c.oid = con.conrelid join pg_namespace n on n.oid = c.relnamespace
                left join pg_class fc on fc.oid = con.confrelid left join pg_namespace fn on fn.oid = fc.relnamespace
                where n.nspname in ({inn}) and con.contype in ('p', 'u', 'f', 'c', 'x')
                order by 1, 2"#
            ),
        )
        .await?;
    let enums = r
        .rows(
            "types",
            &format!("select n.nspname::text, t.typname::text, json_agg(e.enumlabel::text order by e.enumsortorder)::text from pg_type t join pg_namespace n on n.oid = t.typnamespace join pg_enum e on e.enumtypid = t.oid where n.nspname in ({inn}) group by 1, 2 order by 1, 2"),
        )
        .await?;
    let seqs = r
        .rows(
            "sequences",
            &format!(
                r#"select n.nspname::text, c.relname::text, format_type(s.seqtypid, null), s.seqstart::text, s.seqincrement::text, s.seqmin::text, s.seqmax::text, s.seqcache::text, s.seqcycle::text,
                  (select tc.relname::text || '.' || a.attname::text from pg_depend d join pg_class tc on tc.oid = d.refobjid join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
                   where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i') limit 1),
                  exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'i')::text
                from pg_sequence s join pg_class c on c.oid = s.seqrelid join pg_namespace n on n.oid = c.relnamespace
                where n.nspname in ({inn}) order by 1, 2"#
            ),
        )
        .await?;

    let exists: Vec<String> = found.iter().map(|r| s(r, 0)).collect();
    let db_props: Vec<Prop> = db.first().map(|d| vec![prop("Encoding", s(d, 0)), prop("Collation", s(d, 1)), prop("Ctype", s(d, 2))]).unwrap_or_default();
    let mut out: Vec<SchemaSnap> = names
        .iter()
        .map(|n| SchemaSnap { name: n.clone(), exists: exists.contains(n), complete: true, reason: None, props: db_props.clone(), ..Default::default() })
        .collect();
    let at: HashMap<String, usize> = names.iter().enumerate().map(|(i, n)| (n.clone(), i)).collect();

    let mut rel: HashMap<String, Rel> = HashMap::new();
    for x in &rels {
        let Some(&si) = at.get(&s(x, 1)) else { continue };
        let sc = &mut out[si];
        match s(x, 3).as_str() {
            k @ ("v" | "m") => {
                let mut props = vec![];
                if let Some(opts) = o(x, 10) {
                    props.push(prop("Options", opts));
                }
                sc.views.push(ViewSnap { name: s(x, 2), materialized: k == "m", definition: o(x, 9), columns: vec![], props });
                rel.insert(s(x, 0), Rel::View(si, sc.views.len() - 1));
            }
            k => {
                let mut props = vec![];
                if s(x, 4) == "u" {
                    props.push(prop("Persistence", "unlogged"));
                }
                if let Some(p) = o(x, 5) {
                    props.push(prop("Partition key", p));
                }
                if let Some(p) = o(x, 6) {
                    props.push(prop("Partition of", p));
                }
                if yes(x, 7) {
                    props.push(prop("Row-level security", "on"));
                }
                if let Some(am) = o(x, 8).filter(|a| a != "heap") {
                    props.push(prop("Access method", am));
                }
                if let Some(opts) = o(x, 10) {
                    props.push(prop("Storage options", opts));
                }
                let kind = match k {
                    "p" => "partitioned table",
                    "f" => "foreign table",
                    _ => "table",
                };
                sc.tables.push(TableSnap { name: s(x, 2), kind, props, ..Default::default() });
                rel.insert(s(x, 0), Rel::Table(si, sc.tables.len() - 1));
            }
        }
    }
    for x in &cols {
        match rel.get(&s(x, 0)) {
            Some(&Rel::View(si, vi)) => out[si].views[vi].columns.push(s(x, 1)),
            Some(&Rel::Table(si, ti)) => {
                let t = &mut out[si].tables[ti];
                let generated = s(x, 6);
                let expr = o(x, 4);
                t.columns.push(ColumnSnap {
                    name: s(x, 1),
                    position: t.columns.len() as u32 + 1,
                    data_type: s(x, 2),
                    nullable: !yes(x, 3),
                    default: if generated.is_empty() { expr.clone() } else { None },
                    identity: match s(x, 5).as_str() {
                        "a" => Some("ALWAYS".into()),
                        "d" => Some("BY DEFAULT".into()),
                        _ => None,
                    },
                    generated: if generated.is_empty() { None } else { Some(Generated { expr: expr.unwrap_or_default(), stored: generated == "s" }) },
                    collation: o(x, 7),
                    charset: None,
                    extra: vec![],
                    enum_type: o(x, 8),
                });
            }
            None => {}
        }
    }
    for x in &idx {
        let Some(&Rel::Table(si, ti)) = rel.get(&s(x, 0)) else { continue };
        let nkey: usize = s(x, 4).parse().unwrap_or(0);
        let parts: Vec<Vec<Option<String>>> = x[6].as_deref().and_then(|j| serde_json::from_str(j).ok()).unwrap_or_default();
        let mut keys = vec![];
        let mut include = vec![];
        for (k, p) in parts.iter().enumerate() {
            let expr = p.first().cloned().flatten().unwrap_or_default();
            if k >= nkey {
                include.push(expr);
                continue;
            }
            let opt: i32 = p.get(2).cloned().flatten().and_then(|v| v.parse().ok()).unwrap_or(0);
            let (desc, nf) = (opt & 1 != 0, opt & 2 != 0);
            keys.push(IndexKey {
                column: p.get(1).cloned().flatten().as_deref() == Some("true"),
                expr,
                desc,
                // ASC puts NULLs last and DESC first by default: only the other choice is recorded.
                nulls_first: (nf != desc).then_some(nf),
                prefix: None,
                opclass: p.get(3).cloned().flatten(),
                collation: p.get(4).cloned().flatten(),
            });
        }
        out[si].tables[ti].indexes.push(IndexSnap { name: s(x, 1), unique: yes(x, 2), method: s(x, 3).to_lowercase(), keys, include, predicate: o(x, 5), nulls_not_distinct: yes(x, 8), visible: true, definition: s(x, 7) });
    }
    for x in &cons {
        let Some(&Rel::Table(si, ti)) = rel.get(&s(x, 0)) else { continue };
        let kind = match s(x, 2).as_str() {
            "p" => "primary key",
            "u" => "unique",
            "f" => "foreign key",
            "x" => "exclusion",
            _ => "check",
        };
        let references = (kind == "foreign key").then(|| FkRef {
            schema: s(x, 5),
            table: s(x, 6),
            columns: strs(x, 7),
            on_update: action(&s(x, 8)),
            on_delete: action(&s(x, 9)),
            match_type: match s(x, 10).as_str() {
                "f" => "FULL",
                "p" => "PARTIAL",
                _ => "SIMPLE",
            }
            .into(),
        });
        out[si].tables[ti].constraints.push(ConstraintSnap {
            name: s(x, 1),
            kind,
            columns: strs(x, 4),
            definition: s(x, 3),
            references,
            check: o(x, 14),
            validated: yes(x, 13),
            enforced: true,
            deferrable: yes(x, 11).then(|| if yes(x, 12) { "DEFERRABLE INITIALLY DEFERRED" } else { "DEFERRABLE INITIALLY IMMEDIATE" }.into()),
            nulls_not_distinct: yes(x, 15),
        });
    }
    for x in &enums {
        if let Some(&si) = at.get(&s(x, 0)) {
            out[si].enums.push(EnumSnap { name: s(x, 1), values: strs(x, 2) });
        }
    }
    for x in &seqs {
        if let Some(&si) = at.get(&s(x, 0)) {
            out[si].sequences.push(SeqSnap { name: s(x, 1), data_type: s(x, 2), start: s(x, 3), increment: s(x, 4), min: s(x, 5), max: s(x, 6), cache: s(x, 7), cycle: yes(x, 8), owned_by: o(x, 9), identity: yes(x, 10) });
        }
    }
    Ok(out)
}

/* MySQL ----------------------------------------------------------------------------------------------------------- */

fn bq(n: &str) -> String {
    format!("`{}`", n.replace('`', "``"))
}

/// Types whose COLUMN_DEFAULT is a number or bit literal: kept bare. Others are string literals and get quotes.
const MY_BARE: [&str; 11] = ["tinyint", "smallint", "mediumint", "int", "bigint", "decimal", "float", "double", "bit", "year", "boolean"];

async fn my(r: &mut Reader<'_>, names: &[String], v: (u32, u32, u32)) -> Res<Vec<SchemaSnap>> {
    if r.sess.server_version.starts_with("MariaDB") {
        return Err(DbError::input(format!("Schema comparison needs MySQL 8.0 or later. This server is {}.", r.sess.server_version)));
    }
    if v.0 < 8 {
        return Err(DbError::input(format!("Schema comparison needs MySQL 8.0 or later; this server is {}.", r.sess.server_version)));
    }
    let inn = list(names, true);
    let checks = v >= (8, 0, 16);
    let expression = if v >= (8, 0, 13) { "cast(EXPRESSION as char)" } else { "null" };
    // information_schema shows only objects this user holds some privilege on. A schema is complete when a global
    // privilege or a schema-wide one proves every object in it is visible.
    let privs = r
        .rows(
            "privileges",
            &format!(
                "select 'global', cast(PRIVILEGE_TYPE as char) from information_schema.USER_PRIVILEGES union all select cast(TABLE_SCHEMA as char), cast(PRIVILEGE_TYPE as char) from information_schema.SCHEMA_PRIVILEGES where TABLE_SCHEMA in ({inn}) union all select 'role', cast(current_role() as char)"
            ),
        )
        .await?;
    let found = r.rows("schemas", &format!("select cast(SCHEMA_NAME as char), cast(DEFAULT_CHARACTER_SET_NAME as char), cast(DEFAULT_COLLATION_NAME as char) from information_schema.SCHEMATA where SCHEMA_NAME in ({inn})")).await?;
    let rels = r
        .rows(
            "tables",
            &format!("select cast(TABLE_SCHEMA as char), cast(TABLE_NAME as char), cast(TABLE_TYPE as char), cast(ENGINE as char), cast(TABLE_COLLATION as char), cast(ROW_FORMAT as char), cast(CREATE_OPTIONS as char) from information_schema.TABLES where TABLE_SCHEMA in ({inn}) order by 1, 2"),
        )
        .await?;
    let cols = r
        .rows(
            "columns",
            &format!(
                "select cast(TABLE_SCHEMA as char), cast(TABLE_NAME as char), cast(COLUMN_NAME as char), cast(COLUMN_TYPE as char), cast(DATA_TYPE as char), cast(IS_NULLABLE as char), cast(COLUMN_DEFAULT as char), cast(EXTRA as char), cast(CHARACTER_SET_NAME as char), cast(COLLATION_NAME as char), cast(GENERATION_EXPRESSION as char) from information_schema.COLUMNS where TABLE_SCHEMA in ({inn}) order by 1, 2, ORDINAL_POSITION"
            ),
        )
        .await?;
    let stats = r
        .rows(
            "indexes",
            &format!(
                "select cast(TABLE_SCHEMA as char), cast(TABLE_NAME as char), cast(INDEX_NAME as char), cast(NON_UNIQUE as char), cast(COLUMN_NAME as char), cast(SUB_PART as char), cast(COLLATION as char), cast(INDEX_TYPE as char), cast(IS_VISIBLE as char), {expression} from information_schema.STATISTICS where TABLE_SCHEMA in ({inn}) and INDEX_NAME <> 'PRIMARY' order by 1, 2, 3, SEQ_IN_INDEX"
            ),
        )
        .await?;
    let (enforced, clause, check_join) = if checks {
        ("cast(tc.ENFORCED as char)", "cast(cc.CHECK_CLAUSE as char)", "left join information_schema.CHECK_CONSTRAINTS cc on cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA and cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME")
    } else {
        ("'YES'", "null", "")
    };
    let cons = r
        .rows(
            "constraints",
            &format!(
                "select cast(tc.TABLE_SCHEMA as char), cast(tc.TABLE_NAME as char), cast(tc.CONSTRAINT_NAME as char), cast(tc.CONSTRAINT_TYPE as char), {enforced},
                   cast(k.COLUMN_NAME as char), cast(k.REFERENCED_TABLE_SCHEMA as char), cast(k.REFERENCED_TABLE_NAME as char), cast(k.REFERENCED_COLUMN_NAME as char),
                   cast(rc.UPDATE_RULE as char), cast(rc.DELETE_RULE as char), cast(rc.MATCH_OPTION as char), {clause}
                 from information_schema.TABLE_CONSTRAINTS tc
                 left join information_schema.KEY_COLUMN_USAGE k on k.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA and k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME and k.TABLE_NAME = tc.TABLE_NAME
                 left join information_schema.REFERENTIAL_CONSTRAINTS rc on rc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA and rc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME and rc.TABLE_NAME = tc.TABLE_NAME
                 {check_join}
                 where tc.TABLE_SCHEMA in ({inn}) and tc.CONSTRAINT_TYPE in ('PRIMARY KEY', 'FOREIGN KEY', 'CHECK')
                 order by 1, 2, 3, k.ORDINAL_POSITION"
            ),
        )
        .await?;
    let views = r
        .rows(
            "views",
            &format!("select cast(TABLE_SCHEMA as char), cast(TABLE_NAME as char), cast(VIEW_DEFINITION as char), cast(CHECK_OPTION as char), cast(SECURITY_TYPE as char), cast(DEFINER as char) from information_schema.VIEWS where TABLE_SCHEMA in ({inn}) order by 1, 2"),
        )
        .await?;

    let global = privs.iter().any(|p| s(p, 0) == "global" && s(p, 1) != "USAGE");
    let role = privs.iter().find(|p| s(p, 0) == "role").map(|p| s(p, 1)).filter(|r| !r.is_empty() && r != "NONE");
    let mut out: Vec<SchemaSnap> = names
        .iter()
        .map(|n| {
            let schema_wide = privs.iter().any(|p| &s(p, 0) == n);
            let complete = global || schema_wide;
            let reason = (!complete).then(|| match &role {
                Some(r) => format!("This account's privileges on `{n}` come from roles ({r}) or individual tables, and MySQL lists only the tables an account holds privileges on. Some objects may be hidden."),
                None => format!("This account has no schema-wide privilege on `{n}`, and MySQL lists only the tables an account holds privileges on. Some objects may be hidden."),
            });
            let row = found.iter().find(|f| &s(f, 0) == n);
            let props = row.map(|f| vec![prop("Default charset", s(f, 1)), prop("Default collation", s(f, 2))]).unwrap_or_default();
            SchemaSnap { name: n.clone(), exists: row.is_some(), complete, reason, props, ..Default::default() }
        })
        .collect();
    let at: HashMap<String, usize> = names.iter().enumerate().map(|(i, n)| (n.clone(), i)).collect();
    let mut tab: HashMap<(usize, String), usize> = HashMap::new();
    let mut vw: HashMap<(usize, String), usize> = HashMap::new();
    for x in &rels {
        let Some(&si) = at.get(&s(x, 0)) else { continue };
        if s(x, 2) == "VIEW" {
            continue; // from VIEWS below
        }
        let mut props = vec![];
        for (k, i) in [("Engine", 3), ("Collation", 4), ("Row format", 5), ("Create options", 6)] {
            if let Some(v) = o(x, i) {
                props.push(prop(k, v));
            }
        }
        out[si].tables.push(TableSnap { name: s(x, 1), kind: "table", props, ..Default::default() });
        tab.insert((si, s(x, 1)), out[si].tables.len() - 1);
    }
    for x in &views {
        let Some(&si) = at.get(&s(x, 0)) else { continue };
        let mut props = vec![prop("Check option", s(x, 3)), prop("Security", s(x, 4))];
        props.push(Prop { key: "Definer".into(), value: s(x, 5), info: true });
        // An empty definition means this user may not see it (no SHOW VIEW), not that the view is empty.
        out[si].views.push(ViewSnap { name: s(x, 1), materialized: false, definition: o(x, 2), columns: vec![], props });
        vw.insert((si, s(x, 1)), out[si].views.len() - 1);
    }
    for x in &cols {
        let Some(&si) = at.get(&s(x, 0)) else { continue };
        if let Some(&vi) = vw.get(&(si, s(x, 1))) {
            out[si].views[vi].columns.push(s(x, 2));
            continue;
        }
        let Some(&ti) = tab.get(&(si, s(x, 1))) else { continue };
        let extra_raw = s(x, 7);
        let mut extra = vec![];
        let mut generated = None;
        let mut expr_default = false;
        for part in [("VIRTUAL GENERATED", false), ("STORED GENERATED", true)] {
            if extra_raw.contains(part.0) {
                generated = Some(Generated { expr: s(x, 10), stored: part.1 });
            }
        }
        if extra_raw.contains("DEFAULT_GENERATED") {
            expr_default = true;
        }
        let lower = extra_raw.to_lowercase();
        if lower.contains("auto_increment") {
            extra.push("auto_increment".to_string());
        }
        if let Some(i) = lower.find("on update ") {
            extra.push(format!("on update {}", extra_raw[i + 10..].split_whitespace().next().unwrap_or("")));
        }
        if extra_raw.contains("INVISIBLE") {
            extra.push("INVISIBLE".into());
        }
        extra.sort();
        let data_type = s(x, 4).to_lowercase();
        let default = if generated.is_some() {
            None
        } else {
            x[6].clone().map(|d| if expr_default || MY_BARE.contains(&data_type.as_str()) { d } else { format!("'{}'", d.replace('\\', "\\\\").replace('\'', "''")) })
        };
        let t = &mut out[si].tables[ti];
        t.columns.push(ColumnSnap {
            name: s(x, 2),
            position: t.columns.len() as u32 + 1,
            data_type: s(x, 3),
            nullable: s(x, 5) == "YES",
            default,
            identity: None,
            generated,
            collation: o(x, 9),
            charset: o(x, 8),
            extra,
            enum_type: None,
        });
    }
    for x in &stats {
        let Some(&si) = at.get(&s(x, 0)) else { continue };
        let Some(&ti) = tab.get(&(si, s(x, 1))) else { continue };
        let t = &mut out[si].tables[ti];
        let name = s(x, 2);
        let key = match o(x, 4) {
            Some(c) => IndexKey { expr: c, column: true, desc: s(x, 6) == "D", prefix: o(x, 5).and_then(|p| p.parse().ok()), ..Default::default() },
            None => IndexKey { expr: s(x, 9), column: false, desc: s(x, 6) == "D", ..Default::default() },
        };
        match t.indexes.iter_mut().find(|i| i.name == name) {
            Some(i) => i.keys.push(key),
            None => t.indexes.push(IndexSnap { name, unique: s(x, 3) == "0", method: s(x, 7).to_lowercase(), keys: vec![key], visible: s(x, 8) != "NO", ..Default::default() }),
        }
    }
    for (si, sc) in out.iter_mut().enumerate() {
        let _ = si;
        for t in &mut sc.tables {
            for i in &mut t.indexes {
                let kind = match i.method.as_str() {
                    "fulltext" => "FULLTEXT ",
                    "spatial" => "SPATIAL ",
                    _ if i.unique => "UNIQUE ",
                    _ => "",
                };
                let keys: Vec<String> = i
                    .keys
                    .iter()
                    .map(|k| {
                        let base = if k.column { format!("{}{}", bq(&k.expr), k.prefix.map(|p| format!("({p})")).unwrap_or_default()) } else { format!("({})", k.expr) };
                        if k.desc {
                            format!("{base} DESC")
                        } else {
                            base
                        }
                    })
                    .collect();
                i.definition = format!("CREATE {kind}INDEX {} ON {} ({}){}", bq(&i.name), bq(&t.name), keys.join(", "), if i.visible { "" } else { " INVISIBLE" });
            }
        }
    }
    for x in &cons {
        let Some(&si) = at.get(&s(x, 0)) else { continue };
        let Some(&ti) = tab.get(&(si, s(x, 1))) else { continue };
        let t = &mut out[si].tables[ti];
        let name = s(x, 2);
        let kind = match s(x, 3).as_str() {
            "PRIMARY KEY" => "primary key",
            "FOREIGN KEY" => "foreign key",
            _ => "check",
        };
        let pos = match t.constraints.iter().position(|c| c.name == name && c.kind == kind) {
            Some(p) => p,
            None => {
                t.constraints.push(ConstraintSnap {
                    name: name.clone(),
                    kind,
                    enforced: s(x, 4) != "NO",
                    validated: true,
                    check: if kind == "check" { o(x, 12) } else { None },
                    references: (kind == "foreign key").then(|| FkRef { schema: s(x, 6), table: s(x, 7), on_update: s(x, 9), on_delete: s(x, 10), match_type: s(x, 11), ..Default::default() }),
                    ..Default::default()
                });
                t.constraints.len() - 1
            }
        };
        let c = &mut t.constraints[pos];
        if let Some(col) = o(x, 5) {
            c.columns.push(col);
        }
        if let (Some(f), Some(rc)) = (c.references.as_mut(), o(x, 8)) {
            f.columns.push(rc);
        }
    }
    for sc in &mut out {
        for t in &mut sc.tables {
            for c in &mut t.constraints {
                let cols = c.columns.iter().map(|x| bq(x)).collect::<Vec<_>>().join(", ");
                c.definition = match (c.kind, &c.references) {
                    ("primary key", _) => format!("PRIMARY KEY ({cols})"),
                    ("foreign key", Some(f)) => format!("FOREIGN KEY ({cols}) REFERENCES {}.{} ({}) ON DELETE {} ON UPDATE {}", bq(&f.schema), bq(&f.table), f.columns.iter().map(|x| bq(x)).collect::<Vec<_>>().join(", "), f.on_delete, f.on_update),
                    _ => format!("CHECK {}{}", c.check.clone().unwrap_or_default(), if c.enforced { "" } else { " NOT ENFORCED" }),
                };
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literals_and_versions() {
        assert_eq!(list(&["a'b".into(), "c\\d".into()], true), r"'a''b', 'c\\d'");
        assert_eq!(list(&["c\\d".into()], false), r"'c\d'");
        assert_eq!(version("PostgreSQL 16.14"), (16, 14, 0));
        assert_eq!(version("MySQL 8.0.28"), (8, 0, 28));
    }
}

/// Against the drift fixtures (dev/seed/drift.*.sql). Run with `cargo test drift::collect::live -- --ignored --test-threads=1`.
#[cfg(test)]
pub(crate) mod live {
    use super::*;
    use crate::settings::ConnConfig;

    pub(crate) async fn open(engine: &str, port: u16, db: &str, user: &str) -> Session {
        let cfg = ConnConfig { id: format!("t-drift-{port}-{db}"), name: db.into(), engine: engine.into(), host: "127.0.0.1".into(), port, database: db.into(), user: user.into(), ssl: "prefer".into(), environment: Some("local".into()), ..Default::default() };
        db::open(&cfg, db, if user == "root" { "root-dev" } else { "loupe-dev" }, 2).await.unwrap()
    }

    pub(crate) async fn snap(s: &Session, schemas: &[&str]) -> Res<Snapshot> {
        let names: Vec<String> = schemas.iter().map(|x| x.to_string()).collect();
        snapshot(s, &Registry::default(), "t", &names, 30_000, &AtomicBool::new(false), &|_| {}).await
    }

    fn table<'a>(s: &'a Snapshot, schema: &str, t: &str) -> &'a TableSnap {
        s.schemas.iter().find(|x| x.name == schema).unwrap().tables.iter().find(|x| x.name == t).unwrap_or_else(|| panic!("{schema}.{t}"))
    }
    fn col<'a>(t: &'a TableSnap, c: &str) -> &'a ColumnSnap {
        t.columns.iter().find(|x| x.name == c).unwrap()
    }
    fn idx<'a>(t: &'a TableSnap, i: &str) -> &'a IndexSnap {
        t.indexes.iter().find(|x| x.name == i).unwrap_or_else(|| panic!("{i}"))
    }

    #[tokio::test]
    #[ignore]
    async fn postgres() {
        let s = open("postgres", 55442, "drift_staging", "loupe").await;
        let steps = std::sync::Mutex::new(0);
        let a = snapshot(&s, &Registry::default(), "t", &["public".into(), "billing".into()], 30_000, &AtomicBool::new(false), &|_| *steps.lock().unwrap() += 1).await.unwrap();
        // A fixed number of statements however many tables there are.
        assert_eq!(*steps.lock().unwrap(), 8);
        let u = table(&a, "public", "users");
        assert_eq!((col(u, "id").identity.as_deref(), col(u, "email").data_type.as_str(), col(u, "email").nullable), (Some("BY DEFAULT"), "character varying(320)", false));
        assert_eq!(col(u, "status").default.as_deref(), Some("'active'::text"));
        assert_eq!((col(u, "country").collation.as_deref(), col(u, "mood").enum_type.as_deref()), (Some("\"C\""), Some("mood")));
        let created = idx(u, "users_created_idx");
        assert_eq!((created.keys[0].desc, created.keys[0].nulls_first), (true, Some(false)));
        let lower = idx(u, "users_email_lower_key");
        assert_eq!((lower.unique, lower.keys[0].column, lower.keys[0].expr.as_str()), (true, false, "lower(email::text)"));
        assert_eq!(idx(u, "users_live_status_idx").predicate.as_deref(), Some("(deleted_at IS NULL)"));
        assert_eq!(idx(u, "users_country_created_idx").include, ["email"]);
        assert!(u.indexes.iter().all(|i| i.name != "users_pkey" && i.name != "users_username_key"), "constraint indexes are reported as constraints");
        let inv = table(&a, "public", "invoices");
        assert_eq!(col(inv, "total").generated, Some(Generated { expr: "(amount * 1.15)".into(), stored: true }));
        assert!(inv.constraints.iter().any(|c| c.name == "invoices_ref_key" && c.kind == "unique" && c.nulls_not_distinct));
        let m = table(&a, "public", "memberships");
        let fk = m.constraints.iter().find(|c| c.columns == ["org_id", "org_region"]).unwrap();
        assert_eq!(fk.references.as_ref().map(|f| (f.table.as_str(), f.columns.clone(), f.on_delete.as_str())), Some(("orgs", vec!["id".to_string(), "region".to_string()], "CASCADE")));
        let sch = a.schemas.iter().find(|x| x.name == "public").unwrap();
        assert_eq!(sch.enums.iter().find(|e| e.name == "mood").unwrap().values, ["sad", "ok", "happy", "ecstatic"]);
        assert!(sch.views.iter().any(|v| v.name == "org_counts" && v.materialized));
        assert!(sch.sequences.iter().any(|q| q.name == "users_id_seq" && q.identity && q.owned_by.as_deref() == Some("users.id")));
        assert!(a.schemas.iter().all(|x| x.exists && x.complete));
        s.close().await;

        let p = open("postgres", 55442, "drift_prod", "loupe").await;
        let b = snap(&p, &["public", "billing"]).await.unwrap();
        assert!(!b.schemas.iter().find(|x| x.name == "billing").unwrap().exists);
        let u = table(&b, "public", "users");
        assert_eq!((col(u, "id").identity.as_deref(), col(u, "id").default.as_deref()), (None, Some("nextval('users_id_seq'::regclass)")));
        assert_eq!(table(&b, "public", "invoices").constraints.iter().find(|c| c.name == "invoices_amount_check").map(|c| c.validated), Some(false));
        assert_eq!(b.schemas[0].sequences.iter().find(|q| q.name == "invoice_numbers").map(|q| q.increment.as_str()), Some("10"));
        // Stopping before a statement starts.
        let e = snapshot(&p, &Registry::default(), "t", &["public".into()], 30_000, &AtomicBool::new(true), &|_| {}).await.unwrap_err();
        assert_eq!(e.kind, "cancelled");
        p.close().await;

        let old = open("postgres", 55443, "drift_prod", "loupe").await;
        let c = snap(&old, &["public"]).await.unwrap();
        assert_eq!(c.version.0, 14);
        assert_eq!(col(table(&c, "public", "invoices"), "total").generated.as_ref().map(|g| g.stored), Some(true));
        old.close().await;
    }

    #[tokio::test]
    #[ignore]
    async fn mysql() {
        let s = open("mysql", 53316, "drift_staging", "loupe").await;
        let a = snap(&s, &["drift_staging"]).await.unwrap();
        assert!(a.schemas[0].complete && a.schemas[0].exists);
        let u = table(&a, "drift_staging", "users");
        assert_eq!((col(u, "id").data_type.as_str(), col(u, "id").extra.clone()), ("bigint unsigned", vec!["auto_increment".to_string()]));
        assert_eq!(col(u, "status").default.as_deref(), Some("'active'"));
        assert_eq!(col(u, "created_at").default.as_deref(), Some("CURRENT_TIMESTAMP(3)"));
        assert!(col(u, "updated_at").extra.iter().any(|e| e.starts_with("on update")));
        assert_eq!(col(u, "email_domain").generated.as_ref().map(|g| g.stored), Some(false));
        assert_eq!((col(u, "bio").charset.as_deref(), col(u, "bio").collation.as_deref()), (Some("utf8mb4"), Some("utf8mb4_unicode_ci")));
        assert_eq!(idx(u, "users_email_prefix_idx").keys[0].prefix, Some(20));
        assert!(idx(u, "users_created_idx").keys[0].desc);
        assert!(!idx(u, "users_score_idx").visible);
        assert!(!idx(u, "users_lower_username_idx").keys[0].column);
        assert!(idx(u, "users_username_key").unique);
        let o = table(&a, "drift_staging", "orders");
        let fk = o.constraints.iter().find(|c| c.kind == "foreign key").unwrap();
        assert_eq!(fk.references.as_ref().map(|f| (f.table.as_str(), f.on_delete.as_str(), f.columns.clone())), Some(("users", "CASCADE", vec!["id".to_string()])));
        assert_eq!(o.constraints.iter().filter(|c| c.kind == "check").count(), 2);
        assert!(a.schemas[0].views.iter().any(|v| v.name == "order_totals" && v.definition.is_some()));
        s.close().await;

        let p = open("mysql", 53316, "drift_prod", "loupe").await;
        let b = snap(&p, &["drift_prod"]).await.unwrap();
        assert!(table(&b, "drift_prod", "notes").props.iter().any(|x| x.key == "Engine" && x.value == "MyISAM"));
        p.close().await;

        // A user with table grants only: the schema reads as incomplete, views are hidden, nothing reads as removed.
        let l = open("mysql", 53316, "drift_prod", "loupe_limited").await;
        let c = snap(&l, &["drift_prod"]).await.unwrap();
        assert!(!c.schemas[0].complete && c.schemas[0].reason.is_some());
        assert_eq!(c.schemas[0].tables.len(), 2);
        l.close().await;

        let old = open("mysql", 53317, "drift_prod", "root").await;
        let d = snap(&old, &["drift_prod"]).await.unwrap();
        assert_eq!(d.version, (8, 0, 28));
        assert!(d.schemas[0].complete);
        assert!(idx(table(&d, "drift_prod", "users"), "lower_username").keys[0].expr.contains("lower"));
        old.close().await;
    }
}
