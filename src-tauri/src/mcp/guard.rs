// What an agent's statement is, and whether the connection's AI permission lets it run. Checked in the backend on
// every request, before anything reaches a server. The servers add their own guard: reads run in a read-only
// transaction (see db::run), so a statement this check misjudges still cannot write. Neither is an absolute
// boundary: a function can have side effects the lexer cannot see. Dedicated read-only database credentials are the
// strongest protection, and nothing here limits what an agent does with a terminal or other credentials.
use crate::lex;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    /// Reads rows or metadata: runs in a read-only transaction.
    Read,
    /// INSERT, UPDATE, DELETE, MERGE, REPLACE, a data-modifying WITH, SELECT … FOR UPDATE.
    Write,
    /// CREATE, ALTER, DROP, TRUNCATE, RENAME, COMMENT on schema objects.
    Schema,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Verdict {
    /// The statement's first keyword, upper case (SELECT, INSERT, CREATE…).
    pub op: String,
    pub class: Class,
}

/// A refusal: the operation as far as it could be told, and why.
#[derive(Debug, PartialEq, Eq)]
pub struct Refused {
    pub op: String,
    pub message: String,
}

/// Objects that belong to the server, not to a schema: creating or changing them is administration.
const ADMIN_OBJECTS: [&str; 14] = ["USER", "ROLE", "GROUP", "DATABASE", "EXTENSION", "SERVER", "TABLESPACE", "SUBSCRIPTION", "PUBLICATION", "SYSTEM", "LANGUAGE", "INSTANCE", "LOGFILE", "RESOURCE"];
const TX_CONTROL: [&str; 11] = ["BEGIN", "START", "COMMIT", "ROLLBACK", "SAVEPOINT", "RELEASE", "END", "ABORT", "XA", "PREPARE", "DEALLOCATE"];
/// Functions refused in every mode: they reach outside the statement (other sessions, the server's files and
/// configuration, other servers, indexes and statistics, replication), hold locks that outlive the transaction, or run
/// SQL handed to them as text, which this check cannot see. Each one listed here runs inside a read-only transaction.
/// A list cannot know every extension, so a database account that can only read stays the strongest protection.
const PG_FUNCTIONS: [&str; 41] = [
    "pg_terminate_backend", "pg_cancel_backend", "pg_reload_conf", "pg_rotate_logfile", "pg_rotate_logfile_old", "pg_switch_wal", "pg_promote",
    "pg_create_restore_point", "pg_log_standby_snapshot", "pg_backup_start", "pg_backup_stop", "pg_start_backup", "pg_stop_backup", "pg_read_file",
    "pg_read_binary_file", "pg_stat_file", "pg_logdir_ls", "set_config", "pg_advisory_lock", "pg_advisory_lock_shared", "pg_try_advisory_lock",
    "pg_try_advisory_lock_shared", "pg_advisory_unlock", "pg_advisory_unlock_shared", "pg_advisory_unlock_all", "pg_notify", "lo_import", "lo_export",
    "pg_import_system_collations", "pg_log_backend_memory_contexts", "pg_drop_replication_slot", "pg_sync_replication_slots", "pg_stat_statements_reset",
    "gin_clean_pending_list", "pg_truncate_visibility_map",
    // SQL as text: run by the server, invisible here.
    "query_to_xml", "query_to_xmlschema", "query_to_xml_and_xmlschema", "ts_stat", "ts_rewrite", "cursor_to_xml",
];
const PG_PREFIXES: [&str; 14] = ["pg_ls_", "pg_create_", "pg_replication_", "pg_wal_replay_", "pg_logical_", "pg_copy_", "pg_file_", "pg_stat_reset", "pg_buffercache_evict", "pg_background_", "dblink", "brin_summarize_", "brin_desummarize_", "heap_force_"];
const MY_FUNCTIONS: [&str; 15] = [
    "load_file", "get_lock", "release_lock", "release_all_locks", "master_pos_wait", "source_pos_wait", "wait_for_executed_gtid_set", "wait_until_sql_thread_after_gtids",
    "master_gtid_wait", "service_get_read_locks", "service_get_write_locks", "service_release_locks", "flush_rewrite_rules", "load_rewrite_rules", "set_firewall_mode",
];
/// Plugin and UDF families that administer the server, hold locks or read its secrets (lib_mysqludf_sys's sys_exec and
/// sys_eval run shell commands).
const MY_PREFIXES: [&str; 10] = ["sys_", "lib_mysqludf_", "audit_log_", "audit_api_", "keyring_key_", "version_tokens_", "group_replication_", "asynchronous_connection_failover_", "mysql_firewall_", "firewall_group_"];

fn refuse(op: &str, message: impl Into<String>) -> Refused {
    Refused { op: op.to_string(), message: message.into() }
}

/// One statement, classified, or why it is refused whatever the permission.
pub fn classify(engine: &str, sql: &str) -> Result<Verdict, Refused> {
    let my = engine == "mysql";
    let scan = lex::scan(engine, sql);
    let op = scan.first.clone();
    if op.is_empty() {
        return Err(refuse("", "There is no SQL statement to run."));
    }
    if lex::several(engine, sql) {
        return Err(refuse(&op, "One statement per request: send each statement on its own."));
    }
    if my && lex::executable(sql) {
        return Err(refuse(&op, "Executable comments (/*! … */) are refused: MySQL runs what is inside them, and that cannot be checked."));
    }
    if let Some(what) = my.then(|| lex::my_session_change(sql)).flatten() {
        return Err(refuse(&op, format!("“{what}” is refused: it changes the session, which agents share with Loupe's pool.")));
    }
    if !my && lex::pg_unicode_name(sql) {
        return Err(refuse(&op, "U&\"…\" names are refused for agents: the server decodes their escapes, so the name that runs is not the one written. Write the name plainly or in double quotes."));
    }
    for f in lex::calls(engine, sql) {
        let name = f.name.to_ascii_lowercase();
        let bad = if my { MY_FUNCTIONS.contains(&name.as_str()) || MY_PREFIXES.iter().any(|p| name.starts_with(p)) } else { PG_FUNCTIONS.contains(&name.as_str()) || PG_PREFIXES.iter().any(|p| name.starts_with(p)) };
        if bad {
            return Err(refuse(&op, format!("{name}() is refused for agents: it reaches outside the statement (other sessions, the server's files or settings, other servers, or locks that outlive the transaction) or runs SQL given as text.")));
        }
    }
    let class = match op.as_str() {
        "SELECT" | "VALUES" | "TABLE" | "WITH" if scan.into => return Err(refuse(&op, "SELECT … INTO is refused: it creates a table or writes a file on the server.")),
        "SELECT" | "VALUES" | "TABLE" | "WITH" if scan.dml => Class::Write,
        "SELECT" | "VALUES" | "TABLE" | "WITH" | "SHOW" => Class::Read,
        "DESCRIBE" | "DESC" if my => Class::Read,
        "EXPLAIN" => return Err(refuse(&op, "Use the explain_query tool to see a plan.")),
        "INSERT" | "UPDATE" | "DELETE" | "MERGE" => Class::Write,
        "REPLACE" if my => Class::Write,
        "CREATE" | "ALTER" | "DROP" | "TRUNCATE" | "RENAME" | "COMMENT" => {
            // The object kind follows the verb, after modifiers such as OR REPLACE, TEMPORARY or UNIQUE.
            let object = lex::words(engine, sql, 6).into_iter().skip(1).find(|w| !matches!(w.as_str(), "OR" | "REPLACE" | "TEMP" | "TEMPORARY" | "UNIQUE" | "GLOBAL" | "LOCAL" | "UNLOGGED" | "IF" | "NOT" | "EXISTS" | "DEFINER" | "ALGORITHM" | "SQL" | "SECURITY" | "ON"));
            if object.as_deref().is_some_and(|o| ADMIN_OBJECTS.contains(&o)) {
                return Err(refuse(&op, format!("{op} {} is server administration, which agents cannot run.", object.unwrap_or_default())));
            }
            Class::Schema
        }
        o if TX_CONTROL.contains(&o) => return Err(refuse(&op, format!("{o} is refused: Loupe runs each agent statement in a transaction of its own and ends it itself."))),
        "SET" | "RESET" | "DISCARD" | "USE" => return Err(refuse(&op, format!("{op} is refused: it changes the session, which agents share with Loupe's pool."))),
        "" => unreachable!(),
        o => return Err(refuse(&op, format!("{o} is not available to agents: they can read, change data, and change schema objects where the connection allows it."))),
    };
    Ok(Verdict { op, class })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn class(engine: &str, sql: &str) -> Result<Class, String> {
        classify(engine, sql).map(|v| v.class).map_err(|r| r.message)
    }

    #[test]
    fn reads() {
        for e in ["postgres", "mysql"] {
            assert_eq!(class(e, "select * from t"), Ok(Class::Read));
            assert_eq!(class(e, "  -- note\n with x as (select 1) select * from x;"), Ok(Class::Read));
            assert_eq!(class(e, "(select 1) union (select 2)"), Ok(Class::Read));
            assert_eq!(class(e, "show tables"), Ok(Class::Read));
            assert_eq!(class(e, "select 'insert into t' as s"), Ok(Class::Read));
        }
        assert_eq!(class("mysql", "describe orders"), Ok(Class::Read));
        assert_eq!(class("postgres", "table candidates"), Ok(Class::Read));
    }

    #[test]
    fn writes_and_schema() {
        assert_eq!(class("postgres", "insert into t values (1)"), Ok(Class::Write));
        assert_eq!(class("postgres", "with d as (delete from t returning *) select * from d"), Ok(Class::Write));
        assert_eq!(class("postgres", "select * from t for update"), Ok(Class::Write));
        assert_eq!(class("mysql", "replace into t values (1)"), Ok(Class::Write));
        assert_eq!(class("postgres", "merge into t using s on true when matched then do nothing"), Ok(Class::Write));
        assert_eq!(class("postgres", "create table t (id int)"), Ok(Class::Schema));
        assert_eq!(class("postgres", "create or replace view v as select 1"), Ok(Class::Schema));
        assert_eq!(class("mysql", "truncate table t"), Ok(Class::Schema));
        assert_eq!(class("mysql", "drop table if exists t"), Ok(Class::Schema));
    }

    #[test]
    fn refusals() {
        let refused = |e: &str, sql: &str| assert!(class(e, sql).is_err(), "{e}: {sql} was not refused");
        for e in ["postgres", "mysql"] {
            refused(e, "");
            refused(e, "-- only a comment");
            refused(e, "select 1; select 2");
            refused(e, "select 1; drop table t");
            refused(e, "begin");
            refused(e, "commit");
            refused(e, "rollback");
            refused(e, "savepoint a");
            refused(e, "set autocommit = 1");
            refused(e, "grant select on t to bob");
            refused(e, "create user bob");
            refused(e, "drop database shop");
            refused(e, "create role r");
            refused(e, "lock tables t write");
            refused(e, "explain select 1");
            refused(e, "call proc()");
            refused(e, "select * into t2 from t");
        }
        refused("postgres", "copy t to program 'rm -rf /'");
        refused("postgres", "do $$ begin delete from t; end $$");
        refused("postgres", "start transaction read write");
        refused("postgres", "select pg_terminate_backend(123)");
        refused("postgres", "select pg_catalog.set_config('default_transaction_read_only', 'off', false)");
        refused("postgres", "select * from dblink('host=x', 'delete from t') as t(a int)");
        refused("postgres", "select pg_advisory_lock(1)");
        refused("postgres", "select pg_read_file('/etc/passwd')");
        refused("postgres", "select * from pg_ls_dir('.')");
        refused("postgres", "alter system set work_mem = '1GB'");
        refused("postgres", "create extension dblink");
        refused("postgres", "vacuum t");
        refused("postgres", "listen x");
        refused("mysql", "select load_file('/etc/passwd')");
        refused("mysql", "select get_lock('x', 10)");
        refused("mysql", "select 1 /*!, (select sleep(1)) */");
        refused("mysql", "select * from t into outfile '/tmp/x'");
        refused("mysql", "kill 12");
        refused("mysql", "flush tables");
        refused("mysql", "use other");
        refused("mysql", "handler t open");
        refused("mysql", "load data infile '/tmp/x' into table t");
        refused("mysql", "install plugin x soname 'y'");
    }

    #[test]
    fn hidden_in_strings_and_comments_is_not_a_call() {
        assert_eq!(class("postgres", "select 'pg_terminate_backend(1)' /* set_config( */"), Ok(Class::Read));
        assert_eq!(class("mysql", "select `load_file` from t"), Ok(Class::Read));
    }

    /// GHSA-3hxw-57p3-9wpj: what the server runs, however the statement spells it. Every one of these ran inside a
    /// read-only transaction on PostgreSQL 16 or MySQL 8.0/8.4 before it was refused here.
    #[test]
    fn refused_functions_are_refused_however_they_are_written() {
        let refused = |e: &str, sql: &str| assert!(class(e, sql).is_err(), "{e}: {sql} was not refused");
        for sql in [
            // Unicode-escaped names, plain, qualified, as an attribute and with UESCAPE; any U& name at all.
            r#"select U&"pg_\0074erminate_backend"(1234)"#,
            r#"select u&"pg_\0074erminate_backend"(1234)"#,
            r#"select pg_catalog.U&"pg_\0074erminate_backend"(1234)"#,
            r#"select (1234).U&"pg_cancel_backen\0064""#,
            r#"select U&"pg_read_!0066ile" UESCAPE '!'('/etc/passwd')"#,
            r#"select * from U&"pg_ls_\0064ir"('.')"#,
            r#"select U&"a" from t"#,
            // Attribute notation: f(x) written (x).f, no parenthesis after the name.
            "select (1234).pg_terminate_backend",
            "select (1234).\"pg_terminate_backend\"",
            "select ('/etc/passwd'::text).pg_read_file",
            "select (x).pg_cancel_backend from (select 1) as s(x)",
            "select ('{1}'::int[])[1].pg_cancel_backend",
            "select ((select 1)).pg_cancel_backend",
            // SQL handed over as text.
            "select query_to_xml('select pg_terminate_backend(1234)', true, false, '')",
            "select query_to_xmlschema('select 1', true, false, '')",
            "select query_to_xml_and_xmlschema($$select pg_terminate_backend(1234)$$, true, false, '')",
            "select * from ts_stat('select to_tsvector(pg_terminate_backend(1234)::text)')",
            "select ts_rewrite('a'::tsquery, 'select pg_terminate_backend(1)::text::tsquery, ''b''::tsquery')",
            "select pg_catalog.query_to_xml(E'select pg_cancel_backend(1)', true, false, '')",
            // Side effects a read-only transaction does not stop.
            "select pg_stat_reset()",
            "select pg_stat_reset_single_table_counters('t'::regclass)",
            "select pg_logical_emit_message(true, 'x', 'y')",
            "select pg_log_standby_snapshot()",
            "select brin_summarize_new_values('i'::regclass)",
            "select brin_desummarize_range('i'::regclass, 0)",
            "select gin_clean_pending_list('i'::regclass)",
            "select heap_force_kill('t'::regclass, array['(0,1)']::tid[])",
            "select pg_truncate_visibility_map('t'::regclass)",
            "select pg_file_write('x', 'y', false)",
            "select pg_background_launch('delete from t')",
            "select dblink_exec('host=x', 'delete from t')",
            // Spelled differently: case, quotes, comments, whitespace, nesting.
            "select PG_TERMINATE_BACKEND(1)",
            "select \"pg_terminate_backend\"(1)",
            "select pg_catalog . pg_terminate_backend /* x */ (1)",
            "select pg_terminate_backend\n(1)",
            "select * from (select * from (select pg_cancel_backend(1)) a) b",
            "with x as (select pg_cancel_backend(1)) select * from x",
            "select 1 where exists (select pg_cancel_backend(1))",
            "values (pg_cancel_backend(1))",
            "select coalesce(null, pg_cancel_backend(1))",
        ] {
            refused("postgres", sql);
        }
        for sql in [
            // INTO OUTFILE/DUMPFILE in parentheses and in a UNION branch: the file is still written.
            "(select * from t into outfile '/tmp/x')",
            "((select * from t into outfile '/tmp/x'))",
            "select 1 union (select 2 into outfile '/tmp/x')",
            "(select 1) union all (select 2 into dumpfile '/tmp/x')",
            "with c as (select 1) (select * from c into outfile '/tmp/x')",
            "table t into outfile '/tmp/x'",
            "(select 1 into @x)",
            // Spelled differently.
            "select `load_file`('/etc/passwd')",
            "select LOAD_FILE('/etc/passwd')",
            "select load_file /* x */ ('/etc/passwd')",
            "select (select get_lock('x', 1))",
            "select sys_exec('id')",
            "select keyring_key_fetch('k')",
            "select audit_log_read()",
            "select version_tokens_set('a=b')",
            "select service_get_write_locks('ns', 'l', 0)",
            "select group_replication_set_as_primary('x')",
        ] {
            refused("mysql", sql);
        }
    }

    /// What an agent legitimately reads keeps working: functions with these names as columns or strings, composite
    /// fields, catalog views whose names share a refused prefix, U& strings, INTO inside a PostgreSQL data-modifying CTE.
    #[test]
    fn ordinary_reads_still_pass() {
        for sql in [
            "select * from pg_catalog.pg_replication_slots",
            "select * from pg_stat_activity where state = 'active'",
            "select * from pg_file_settings",
            "select pid, query from pg_stat_activity where query like '%pg_terminate_backend%'",
            "select U&'d\\0061t\\+000061' as s",
            "select (t).id, (t).name from (select row(1, 'a')::record) as x(t)",
            "select (a[1]).x from t",
            "select (r).total from orders r",
            "select current_setting('statement_timeout')",
            "select to_tsvector('english', body) @@ to_tsquery('cat') from docs",
            "select xmlelement(name x, 'y')",
            "select \"a\"\"b\" from t",
            "select \"Order\".id from \"Order\"",
            "select pg_size_pretty(pg_total_relation_size('t'))",
            "select format('%s', pg_backend_pid())",
        ] {
            assert_eq!(class("postgres", sql), Ok(Class::Read), "{sql}");
        }
        assert_eq!(class("postgres", "with x as (insert into t values (1) returning *) select * from x"), Ok(Class::Write));
        for sql in [
            "select * from t where note = 'into outfile'",
            "select `into` from t",
            "select a, (select max(b) from u where u.a = t.a) from t",
            "(select 1) union (select 2)",
            "select sysdate(), system_user(), is_used_lock('x')",
            "select sys.format_bytes(1024)",
            "select * from information_schema.processlist",
        ] {
            assert_eq!(class("mysql", sql), Ok(Class::Read), "{sql}");
        }
        assert_eq!(class("mysql", "insert into t (a) select a from u"), Ok(Class::Write));
    }

    /// Against the dev databases (`docker compose -f dev/docker-compose.yml up -d`; `cargo test mcp::guard -- --ignored`):
    /// each way around the guard reported in GHSA-3hxw is a real call on PostgreSQL inside a read-only transaction (it
    /// cancels an idle victim session's statement), and the guard refuses it; legitimate reads run on an agent session.
    #[tokio::test]
    #[ignore]
    async fn bypass_forms_are_real_calls_and_refused() {
        use sqlx::{Connection, Executor, Row};
        let pg = crate::settings::ConnConfig { id: "t-guard-pg".into(), name: "t".into(), engine: "postgres".into(), host: "127.0.0.1".into(), port: 55442, database: "assessments".into(), user: "loupe".into(), ssl: "require".into(), environment: Some("local".into()), ..Default::default() };
        let mut victim = sqlx::PgConnection::connect_with(&crate::db::pg_options(&pg, "assessments", "loupe-dev")).await.unwrap();
        let pid: i32 = sqlx::query_scalar("select pg_backend_pid()").fetch_one(&mut victim).await.unwrap();
        let mut attacker = sqlx::PgConnection::connect_with(&crate::db::pg_options(&pg, "assessments", "loupe-dev")).await.unwrap();
        for form in [
            format!(r#"select U&"pg_cancel_backen\0064"({pid})::text"#),
            format!("select ({pid}).pg_cancel_backend::text"),
            format!("select (xpath('//pg_cancel_backend/text()', query_to_xml('select pg_cancel_backend({pid})', true, false, '')))[1]::text"),
            format!("select count(*)::text from ts_stat('select to_tsvector(pg_cancel_backend({pid})::text)')"),
        ] {
            attacker.execute("begin read only").await.unwrap();
            let got: String = sqlx::query(&form).fetch_one(&mut attacker).await.unwrap_or_else(|e| panic!("{form}: {e}")).get(0);
            attacker.execute("rollback").await.unwrap();
            assert!(["true", "t", "1"].contains(&got.trim()), "{form}: the server ran it ({got})");
            assert!(class("postgres", &form).is_err(), "{form} was not refused");
        }
        victim.close().await.unwrap();
        attacker.close().await.unwrap();

        let s = crate::db::open_as(&pg, "assessments", "loupe-dev", 1, true).await.unwrap();
        let reg = crate::db::Registry::default();
        for sql in ["select count(*) from pg_catalog.pg_replication_slots", "select U&'d\\0061t\\+000061' as s", "select (c).relname from (select c from pg_class c limit 1) s", "select current_setting('statement_timeout')", "select (a[1]) from (select array[1, 2] as a) z"] {
            assert!(class("postgres", sql).is_ok(), "{sql}");
            crate::mcp::exec::read(&s, &reg, sql, &[], 10, "r", 10_000).await.unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        }
        s.close().await;
    }

    /// MySQL with NO_BACKSLASH_ESCAPES and ANSI_QUOTES in the server's sql_mode: an agent's session drops both, so the
    /// server reads `'x\' , load_file(0x…) , '#'` as the guard does (one string), while Loupe's own sessions keep the
    /// server's mode. Changes the dev server's global sql_mode for the test and puts it back.
    #[tokio::test]
    #[ignore]
    async fn agent_mysql_sessions_read_quotes_as_the_guard_does() {
        use sqlx::{Connection, Executor};
        let root = crate::settings::ConnConfig { id: "t-guard-my".into(), name: "t".into(), engine: "mysql".into(), host: "127.0.0.1".into(), port: 53316, database: "storefront".into(), user: "root".into(), ssl: "prefer".into(), environment: Some("local".into()), ..Default::default() };
        let mut admin = sqlx::MySqlConnection::connect_with(&crate::db::my_options(&root, "mysql", "root-dev")).await.unwrap();
        let was: String = sqlx::query_scalar("select cast(@@global.sql_mode as char)").fetch_one(&mut admin).await.unwrap();
        admin.execute(format!("set global sql_mode = '{was},NO_BACKSLASH_ESCAPES,ANSI_QUOTES'").as_str()).await.unwrap();
        // load_file('/etc/hostname'), its argument in hex so that nothing in it ends the string the guard sees.
        let probe = r"select 'x\' , load_file(0x2f6574632f686f73746e616d65) , '#'";
        let outcome = async {
            assert!(class("mysql", probe).is_ok(), "the guard sees one string");
            let agent = crate::db::open_as(&root, "storefront", "root-dev", 1, true).await.map_err(|e| e.message)?;
            let own = crate::db::open_as(&root, "storefront", "root-dev", 1, false).await.map_err(|e| e.message)?;
            let reg = crate::db::Registry::default();
            let mode = "select cast(@@session.sql_mode as char)";
            let a = crate::mcp::exec::read(&agent, &reg, mode, &[], 1, "m", 10_000).await.map_err(|e| e.message)?.rows[0][0].as_str().unwrap_or_default().to_string();
            let o = crate::mcp::exec::read(&own, &reg, mode, &[], 1, "m", 10_000).await.map_err(|e| e.message)?.rows[0][0].as_str().unwrap_or_default().to_string();
            let read = crate::mcp::exec::read(&agent, &reg, probe, &[], 10, "p", 10_000).await.map_err(|e| e.message)?;
            agent.close().await;
            own.close().await;
            Ok::<_, String>((a, o, read.rows[0].len()))
        }
        .await;
        admin.execute(format!("set global sql_mode = '{was}'").as_str()).await.unwrap();
        let (agent_mode, own_mode, columns) = outcome.unwrap();
        assert!(!agent_mode.contains("NO_BACKSLASH_ESCAPES") && !agent_mode.contains("ANSI_QUOTES"), "{agent_mode}");
        assert!(own_mode.contains("NO_BACKSLASH_ESCAPES") && own_mode.contains("ANSI_QUOTES"), "{own_mode}");
        assert_eq!(columns, 1, "one string, load_file never called");
    }

    #[test]
    fn session_changes_on_mysql_only() {
        for sql in ["select @x := 1", "select 1 into @x", "SET @x = 1", "update t set a = (@x := 1)"] {
            assert!(class("mysql", sql).is_err_and(|m| m.contains("changes the session")), "{sql}");
        }
        assert_eq!(class("mysql", "select @x, ':=' from t where a = @x"), Ok(Class::Read));
        // PostgreSQL: `:=` is named-argument notation.
        assert_eq!(class("postgres", "select make_interval(days := 1)"), Ok(Class::Read));
    }
}
