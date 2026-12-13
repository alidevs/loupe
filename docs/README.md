# Loupe documentation

- [Features](features.md): connections, browsing, SQL, dashboards, plans, timeline, drift, sessions.
- [How SQL runs](execution.md): one Run, transactions, SQL that runs as written, cancellation and unknown outcomes.
- [Loupe MCP](mcp.md): connecting coding agents, permissions, exports and tools.
- [Security model](security.md): what Loupe stores, where, and what it enforces.
- [Architecture](architecture.md): how the app is put together.
- [Development](development.md): building, dev databases and checks.
- [Writing the interface](writing.md): voice, terms and accessibility rules for every string Loupe shows.
- [Brand](../brand/README.md): the app icon, mark, wordmark and colours.

## Install

Loupe runs on macOS 13 Ventura or later, on Apple Silicon and Intel Macs.

```sh
brew install --cask alidevs/tap/loupe
```

Update with `brew upgrade --cask loupe`. Or download `Loupe-X.Y.Z.zip` from [Releases](https://github.com/alidevs/loupe/releases), unzip it and move Loupe to Applications. Every release is signed with Developer ID and notarized by Apple; check a download against the `.sha256` file published with it:

```sh
shasum -a 256 -c Loupe-X.Y.Z.zip.sha256
```

Uninstalling (`brew uninstall --cask loupe`) removes only the app. Connections, history and settings stay in `~/Library/Application Support/io.github.alidevs.loupe`, and passwords in your login keychain; `brew uninstall --zap --cask loupe` also removes the settings and history, never the Keychain passwords.

### Going back to 0.15.5 or earlier

Loupe 0.16.0 keeps query pages in files instead of the web view's storage. Its first launch copies your pages across and leaves the earlier copy where it was, so going back to 0.15.5 shows the pages as they were before the upgrade, not what you typed in 0.16.0. Pages you edit in 0.15.5 after going back are not shown when you upgrade again: 0.16.0 shows its own files. Those edits are not deleted; going back to 0.15.5 again shows them.

### Upgrading from 0.15.3 or earlier

Loupe 0.15.4 changed its identity from `dev.loupe.prototype` to `io.github.alidevs.loupe`. The first launch moves everything across by itself: connections, passwords, history, AI Activity, dashboards, tabs, settings and AI Access, including the agents you set up (their configuration is unchanged). If the earlier version is still open, Loupe asks you to quit it first. Nothing has to be re-entered, and no Keychain prompt appears; macOS 15 and later may ask once for Local Network access when you first connect to a server on your network.

The earlier version's data stays where it was, so going back to 0.15.3 finds it as it was before the upgrade (changes made since are not there). A client or permission you revoke in 0.15.4 is revoked there too.
