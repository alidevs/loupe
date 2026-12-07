# Security policy

Loupe holds database credentials and can give coding agents access to databases, so security reports matter to us.

## Reporting a vulnerability

Report privately through GitHub: on [alidevs/loupe](https://github.com/alidevs/loupe), open **Security → Report a
vulnerability**. Please do not open a public issue or pull request for a vulnerability.

Include the Loupe version, your macOS version, the steps to reproduce and what an attacker gains. Loupe is maintained
by one person, so responses are best effort: reports are read and acknowledged as soon as possible, and fixes for
confirmed vulnerabilities take priority over other work. Once a fix is released, the advisory is published with
credit to you unless you prefer otherwise.

## Supported versions

Only the latest release receives security fixes. Update with `brew upgrade --cask loupe`.

## Known dependency advisories

Reviewed for 0.15.2 with `cargo audit` and `npm audit`. These remain, and none is reachable in Loupe:

| Advisory | Crate | Why it does not affect Loupe |
|---|---|---|
| RUSTSEC-2023-0071 (Marvin attack) | `rsa` 0.9, via `sqlx-mysql` 0.8 | A timing attack on RSA private-key operations. MySQL authentication only encrypts the password with the server's public key; Loupe holds no RSA private key. |
| RUSTSEC-2026-0459 (SQLite page cache) | `libsqlite3-sys` 0.30, via `sqlx-sqlite` 0.8 | Needs a crafted database and `-wal` file opened together. Loupe opens only its own History and AI Activity files in its Application Support folder; whoever can write there already controls the account. |
| RUSTSEC-2024-0429 (unsound iterator) | `glib` 0.18, via Tauri's Linux GTK stack | Not compiled into the macOS app. |
| RUSTSEC-2026-0543, RUSTSEC-2024-0370 (unmaintained) | `chrono`, `proc-macro-error` | Notices, not vulnerabilities; `proc-macro-error` is Linux-only. |

The `rsa` and `libsqlite3-sys` fixes need SQLx 0.9, a larger upgrade planned as its own release.

## In scope

- Reading or extracting saved passwords or Loupe MCP client secrets.
- Running a write where Loupe promised a read-only execution, or bypassing a Production confirmation.
- Loupe MCP: an agent reaching a connection it was not granted, writing without a Read & write grant, getting a
  statement Loupe refuses for agents past its checks, keeping access after its client is revoked, or another local
  user using Loupe's socket.
- SQL shown to the user that differs from the SQL that runs.
- Code execution through content Loupe displays (query results, JSON, plans, imported files).

## Out of scope

- What an agent does with a terminal or with credentials it finds elsewhere; side effects of database functions,
  views or extensions that Loupe does not refuse, called by a permitted read. The
  [security model](docs/security.md#loupe-mcp) calls these guard rails, not a sandbox.
- Programs running as your own macOS user. Loupe MCP's boundary is your account: any program you run can start the
  bridge an agent uses, and so has the access you gave your agents while Loupe is open, as it could drive the agent
  itself (see [the security model](docs/security.md#loupe-mcp)).
- Attacks that need administrator access to the Mac or an already compromised user account.
- Vulnerabilities in a database server itself.
