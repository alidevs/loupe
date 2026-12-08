# Contributing to Loupe

Thanks for helping. Bug reports, small fixes and focused features are all welcome.

## Before you start

- **Bugs:** open an issue with your macOS version, Loupe version (Loupe → About), the database engine and version,
  what you did, what you expected and what happened. Never paste passwords, connection strings or real data.
- **Features:** open an issue first, so we can agree on the behaviour before you write code.
- **Security problems:** do not open an issue; follow [SECURITY.md](SECURITY.md).

## Setting up

Follow [Development](docs/development.md): `npm install`, the Docker dev databases, then
`npm run tauri dev`. Debug builds keep their data apart from an installed Loupe and run only inside `dev/sandbox.sh`,
so you can work on Loupe without touching your own connections or Keychain.

## Making a change

- Keep a pull request to one change, with the tests that prove it. Behaviour that touches a database comes with a live
  test against the dev databases (`#[ignore]`d tests in `src-tauri/src`, run with `-- --ignored --test-threads=1`).
- Run the checks before you push:

  ```sh
  npx tsc --noEmit -p .
  cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets
  cargo test --manifest-path src-tauri/Cargo.toml --lib
  cargo test --manifest-path src-tauri/Cargo.toml --lib -- --ignored --test-threads=1
  for f in dev/*-check.ts; do bun "$f"; done
  ```

- Match the code around you: the existing formatting, naming and comment style. Comments say why, not what.
- Interface text (labels, menus, tooltips, accessible names, errors, messages to agents) follows
  [Writing Loupe's interface](docs/writing.md).
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org): `fix(sql): …`, `feat(mcp): …`.

## Data in the repository

Fixtures, seeds, screenshots and examples must be **synthetic**: invented names, `.test` / `example.test` domains,
`127.0.0.1` hosts. Never commit real database contents, production schemas or scripts, internal host or project
names, credentials, or screenshots of real connections.

## Safety rules the code keeps

Loupe's promises are enforced in the backend, and changes must keep them:

- Reads run read-only on the server; a change waits in a transaction for the user's Commit or Roll Back.
- Passwords live only in the macOS Keychain, never in files, logs, history or AI Activity.
- Loupe MCP is off until the user turns it on, every connection starts Disabled, and agent writes need the user's
  explicit Read & write grant.

## Licence

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
