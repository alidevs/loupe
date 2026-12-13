# Architecture

A [Tauri 2](https://tauri.app) app: a React and TypeScript interface over a Rust backend that owns every database session. The interface never holds a connection or a password; it asks the backend, which checks what each statement may do before it runs.

```
src/                 React UI: browse, sql, dash, drift, plan, timeline, shell (settings, gallery)
src-tauri/src/
  db.rs              sessions, read-only execution, cancellation, exact values (sqlx)
  tx.rs              write transactions (one per query page) and what may run in them
  script.rs          SQL run as written, with the database's own transactions (run_plan in lib.rs routes it)
  introspect.rs      catalog reading;  plan.rs  EXPLAIN;  drift/  schema comparison
  dash.rs            dashboard queries with bound variables
  mcp/               Loupe MCP: socket server, bridge, tools, permissions, AI Activity
  settings.rs        connections (JSON) and passwords (macOS Keychain)
dev/                 Docker dev databases, synthetic seeds and checks
scripts/             release build, verification, notices, publishing
```

Connections, history and dashboards live in `~/Library/Application Support/io.github.alidevs.loupe/`; passwords live only in your login keychain. `identity.rs` carries an earlier identity's data (`dev.loupe.prototype`, up to 0.15.3) across at launch, before anything else opens it; `helper/identity-migrate.swift` copies its Keychain items.
