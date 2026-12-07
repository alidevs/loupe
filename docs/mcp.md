# Loupe MCP

Claude Code, OpenCode and OMP can query your databases through Loupe instead of holding credentials of their own. Set each one up from **Settings → AI Access**; Loupe writes its entry into the agent's own configuration and keeps the agent's identity in the Keychain.

## Connecting an agent

1. Open **Settings → AI Access** and turn on **Loupe MCP**.
2. Give each connection agents may use **Read-only** (or **Read & write**, which asks for Touch ID or your password and lasts until Loupe quits). Every connection starts **Disabled**.
3. Next to your agent, press **Set up**. Loupe creates an identity for it (its secret stays in the Keychain) and adds a `loupe` server to the agent's own configuration:

   | Agent | Configuration Loupe updates |
   |---|---|
   | Claude Code | `~/.claude.json`, through `claude mcp add-json` |
   | OpenCode | `~/.config/opencode/opencode.json` (or `.jsonc`) |
   | OMP | `~/.omp/agent/mcp.json` |

   **Copy configuration** gives you the same entry to paste anywhere else. It starts Loupe's own executable as a stdio bridge:

   ```json
   { "type": "stdio", "command": "/Applications/Loupe.app/Contents/MacOS/loupe", "args": ["mcp", "--client", "<id>"] }
   ```

The bridge reaches Loupe over a Unix socket in its application support folder (`0600`, your account only), so agents work only while Loupe is open. **Revoke** removes an agent's entry and ends its sessions at once: whatever it was running stops, and a write in progress rolls back.

## What agents can do

- **Opt-in.** The service is off and every connection is Disabled until you enable it. Agents only reach Loupe while it is open, over a local socket.
- **Read-only by default.** Statements are checked before they run and executed in read-only transactions, with time, row and size limits.
- **Writes on request.** Read & write asks for Touch ID or your password and lasts until Loupe quits. On Production it also needs “Let coding agents write here” in the connection's settings, and schema changes are allowed outside Production only.
- **Dashboards, if you allow it.** With “Allow agents to manage dashboards” on, agents build and edit dashboards (queries, charts, variables, layout) on the connections they can read; open dashboards update as they work. It never lets a query write.
- **Exports, if you allow it.** With “Allow agents to export results to files” on, an agent streams a read's whole result to a CSV or JSON Lines file in Loupe's own exports folder (readable by you alone, deleted after 7 days and swept at every launch), within export limits, instead of paging through it. Production needs its own switch (off until you turn it on) and has its own, lower limits that editing `mcp.json` cannot raise. An agent that stops waiting leaves nothing running and no file behind. On PostgreSQL an export's transaction carries settings that let the server end it by itself if Loupe crashes, freezes or loses the network (`statement_timeout`, `idle_in_transaction_session_timeout`, `tcp_user_timeout`, and `transaction_timeout` on 17+). Those act on the server's own connection, so a Production export runs only where that connection is Loupe's: PostgreSQL 12 or later on Linux, reached directly, with the server seeing Loupe's own socket as its client. Production exports through PgBouncer, a tunnel, a proxy or NAT, on older or non-Linux servers, and every Production MySQL export are refused. CSV cells that a spreadsheet would run as formulas are prefixed with `'`.
- **SQL for you to run.** An agent can hand over a statement or a whole script without interrupting you: it waits above the workspace until you open it in a query page, marked as the agent's and showing the connection and whether it is Production, in the database the agent named, else the connection's configured one (the one its queries read). Nothing runs and nothing connects until you do; Smart Run and its confirmations apply as to anything you type.
- **Everything recorded.** AI Activity lists each operation, its SQL, its outcome and the program that started the agent's bridge, separate from your own query history. Values in the SQL (strings, numbers, comments) and in server errors are masked there, so the record shows which statement ran, not the data it carried.

These are guard rails, not a sandbox. A database function can still have side effects, so a database user that can only read is the strongest protection; Loupe cannot control what an agent does with a terminal or with credentials found elsewhere. Any program running as you can start the bridge and use what you granted, as it could start the agent itself; see the [security model](security.md#loupe-mcp).

## Tools

`list_connections`, `list_databases`, `list_tables`, `describe_table`, `sample_rows`, `execute_query` (optionally streaming a whole result to a CSV or JSON Lines file), `explain_query` and `open_in_loupe` (hands SQL to your editor without running it), plus, when you allow agents to manage dashboards, `list_dashboards`, `get_dashboard`, `preview_dashboard_query`, `create_dashboard`, `update_dashboard`, `delete_dashboard`, `add_dashboard_widget`, `update_dashboard_widget`, `remove_dashboard_widget` and `manage_dashboard_variables`.
