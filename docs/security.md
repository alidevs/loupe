# Security model

What Loupe stores, where it keeps it, and what it enforces. To report a vulnerability, follow [SECURITY.md](../SECURITY.md).

## What Loupe stores

- **Passwords** live only in your login keychain, never in files, logs, history or AI Activity. Loupe MCP client secrets and Read & write grants are kept in the Keychain too.
- **Connections, history and dashboards** live in `~/Library/Application Support/io.github.alidevs.loupe/`. Query history and AI Activity are separate SQLite files there.
- **Upgrades from 0.15.3 or earlier** copy the earlier identity's data and Keychain items across once. The Keychain items are copied by a helper inside the app, signed with the earlier identifier so the earlier items open to it without a prompt; the copies open to Loupe and that helper only, never to an earlier Loupe. The helper takes no arguments, never changes or deletes an item, and never copies an item Loupe already has, saved or removed itself, or no longer refers to. The earlier items stay unchanged for going back.
- **Debug builds** refuse to run outside `dev/sandbox.sh`, with their own home directory and keychain file, so development never opens your real connections or Keychain.

## What Loupe enforces

- **Reads run read-only on the server**: PostgreSQL sessions start with `default_transaction_read_only` and reads run in `BEGIN READ ONLY`; MySQL reads run in read-only transactions.
- **Changes run on a connection of their own**, opened for them and closed after; shared connections only ever run reads. A change waits in a transaction for your Commit or Roll Back.
- **Production asks first**: before a change runs and again before it commits; SQL that runs as written, with its own commits, asks once, with **Confirm & Run**.
- **Statements that would leave state behind** on a shared connection (session settings, session locks, prepared statements) are refused before they are sent, and a connection a stored function left changed is closed instead of reused. [How SQL runs](execution.md#shared-connections) lists exactly what is and is not detected.
- **A write whose outcome is unknown** is reported as unknown, never as committed or rolled back, and Loupe offers no way to send it again.

## Loupe MCP

- Off until you turn it on; every connection starts **Disabled**.
- **Read & write** asks for Touch ID or your account password and lasts until Loupe quits. On Production it also needs "Let coding agents write here" in the connection's settings.
- Agents reach Loupe only while it is open, through a bridge that talks to a Unix socket in its Application Support folder (mode `0600`, your account only). Loupe accepts only its own bridge, presenting the secret of a client you set up.
- **Revoking a client** ends its sessions at once: calls waiting or about to run are refused, statements on the server are stopped and writes roll back. Every call checks again that its client is still set up, and a write checks again right before it commits.
- AI Activity records every operation with the values in its SQL and in server errors masked, and the program that started the agent's bridge.
- Running SQL as written, with its own commits, is never available to agents.

**Your account is the boundary.** The bridge is Loupe's own executable and reads its client's secret from the Keychain without asking, so any program running as you can start it and use the access you gave your agents while Loupe is open, just as it could start the agent itself. Loupe records which program started each bridge (AI Activity, "Started by") but does not treat that as proof of anything: a program's name is easy to imitate. Keep agent access to what you would let any program you run have, and turn AI Access off when you are not using it.

These are guard rails, not a sandbox. Loupe refuses statements and functions that reach outside the read (other sessions, server files and settings, other servers, SQL passed as text) however they are written, but a database function, view or extension can still have side effects it cannot see, so a database user that can only read, and is not the one your applications use, is the strongest protection; Loupe cannot control what an agent does with a terminal or with credentials found elsewhere. See [Loupe MCP](mcp.md#what-agents-can-do) for exports and dashboards.

## Releases

Every release is signed with Developer ID, notarized by Apple and published with a `.sha256` file; see [Install](README.md#install) to check a download.
