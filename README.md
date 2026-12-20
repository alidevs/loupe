<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/icon-dark.png">
    <img src=".github/assets/icon.png" width="112" alt="Loupe app icon">
  </picture>
</p>

<h1 align="center">Loupe</h1>

<p align="center">
  A native Mac client for PostgreSQL and MySQL.<br>
  Reads run read-only on the server, and every change waits for your Commit.
</p>

```sh
brew install --cask alidevs/tap/loupe
```

macOS 13 or later, Apple Silicon and Intel. Signed and notarized. [Other ways to install](docs/README.md#install).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-dark.webp">
  <img src=".github/assets/hero-light.webp" alt="Loupe browsing a PostgreSQL table, with column profiles and a record inspector open">
</picture>

## Features

- **Browse** with column profiles, foreign keys you can follow, and a record and JSON inspector.
- **Write SQL safely.** Changes run in a transaction that waits for Commit or Roll Back. Production asks before a change runs and again before it commits.
- **Build dashboards** from plain SQL, with typed variables and scheduled refresh.
- **Investigate** with plain-English query plans, a record's history rebuilt from related rows, schema drift between two databases, and live server activity with blocking chains.
- **Make it yours** in Theme Studio: paint the window on the lens, add a texture, choose a material, and give each connection its own colour.
- **Keep passwords in the Keychain.** Loupe stores them nowhere else.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/studio-dark.webp">
  <img src=".github/assets/studio-light.webp" alt="Theme Studio beside a table: a lens with colour points, a texture dial, colour palettes and the theme list">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/sql-dark.webp">
  <img src=".github/assets/sql-light.webp" alt="A query page with two updates waiting in an open transaction, with Roll Back and Commit buttons">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/dashboard-dark.webp">
  <img src=".github/assets/dashboard-light.webp" alt="A dashboard with revenue KPIs, weekly revenue, orders by status, revenue by brand and a traffic heatmap">
</picture>

## Loupe MCP

Claude Code, OpenCode and OMP can query your databases through Loupe, with no credentials of their own. Loupe MCP is off until you turn it on, and each connection starts Disabled. Read & write asks for Touch ID or your password. AI Activity records every operation. [Set it up](docs/mcp.md).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/mcp-access-dark.webp">
    <img src=".github/assets/mcp-access-light.webp" width="600" alt="Settings, AI Access: Loupe MCP on, with per-connection Disabled, Read-only and Read & write permissions">
  </picture>
</p>

## Documentation

[Features](docs/features.md) · [How SQL runs](docs/execution.md) · [Loupe MCP](docs/mcp.md) · [Security model](docs/security.md) · [Architecture](docs/architecture.md) · [Development](docs/development.md)

[Contributing](CONTRIBUTING.md) · [Reporting a vulnerability](SECURITY.md) · [MIT License](LICENSE)
