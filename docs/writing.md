# Writing Loupe's interface

Loupe is used by developers and database administrators, often on production data. Its interface text is **precise, minimal, professional and calm**. Every string helps someone decide or act; none of it sells, reassures or apologises.

Read this before adding or changing any text a person (or an agent, through Loupe MCP) reads: labels, buttons, menus, tooltips, accessible names, confirmations, notifications, empty states and errors, in TypeScript and in Rust.

## Voice

| Principle | Write | Not |
|---|---|---|
| Say what happened, what did not, and what to do next. | Nothing ran; your open transaction is unchanged. Fix the statement, or choose Run Script in the Run menu. | Run failed. |
| Keep an uncertain outcome uncertain. | Outcome unknown: COMMIT was sent, but its outcome could not be confirmed. The changes may or may not have been committed. Check the data before running anything again. | Failed. / Rolled back. |
| Name the risk plainly. | Always encrypt; the certificate is not checked. | Secure connection. |
| Name the object, the effects and whether it can be undone. | Delete “orders-prod”? Its session closes and its tab goes away. The saved password is removed from the Keychain. This cannot be undone. | Delete? |
| Lead with Loupe's headline, then the server's own words. | Could not reach db.internal:5432. Connection refused (os error 61). | Connection error. |
| State only what Loupe knows. A guessed cause is labelled as one, never replaces the server's message. | The server refused the sign-in. no pg_hba.conf entry for host … | The user name or password is wrong. (for every refusal) |
| No filler. | Saved. | Your changes have been saved successfully! |

### Transactions and outcomes

These claims are made only when Loupe knows them:

- **Committed**: the server answered COMMIT.
- **Rolled back**: the server answered ROLLBACK, or rolled back itself before answering (a failed statement inside a transaction).
- **Not committed**: Loupe never sent COMMIT, but could not confirm a rollback (the connection was lost). Add that the server discards the transaction when it notices the connection closed.
- **Outcome unknown** (a change) / **No answer** (a statement): it was sent and no answer came. It may have run.

Never suggest running a write again when its outcome is unknown. Say: “Check the data before running anything again.”

Production warnings are never softened, shortened into a hint, or hidden behind a hover.

### Agents (Loupe MCP)

Text about agents never understates what an agent can do. Any program running as you can use access you grant while Loupe is open; say so where access is granted. Messages returned to an agent say what ran or committed, and who can fix a refusal (“Ask the user to …”).

## Mechanics

- **English**: American spelling (canceled, labeled, summarize, color).
- **Case**: menus (the menu bar and every context menu) use title case: “Close Page”, “Pin to Sidebar”, “Edit Connection…”. Everything inside the window uses sentence case: buttons, headings, labels, tabs, badges, tooltips. Loupe's command and feature names keep their capitals anywhere: Commit, Roll Back, Smart Run, Run Script, Explain, Analyze…, Production, AI Access, AI Activity, Loupe MCP, Liquid Glass.
- **Command names in prose**: capitalised when they mean the control (“choose Commit or Roll Back”), lowercase as plain verbs (“the transaction was rolled back”).
- **Ellipsis**: the single character “…”, and only on a command that asks for more before it acts (“Delete…”, “Analyze…”, “Import connections…”). Progress text ends in “…” too (“Loading…”).
- **Failures**: “Could not …”. “Cannot” states a rule or a capability (“Views cannot be edited.”). No contractions in errors, warnings or transaction text; neutral labels may use them (“Can't tell”).
- **Sentences end with a period**, Rust messages included. Fragments (labels, badges, tooltips that name a control) do not.
- **Counts**: `plural()` from `src/lib/format.ts`: “1 row”, “2,048 rows”. Never “1 rows”.
- **Durations**: `duration()` and `took()`: “512 ms”, “1.50 s”, “3 min 5 s”, “2 h 14 min”.
- **Dates and times** in the interface follow the Mac's region format: `clock()`, `clockShort()`, `dateTime()`, `dateTimeShort()`, `dayDate()` from `src/lib/format.ts`. Never hard-code a locale. Database values are data, not interface text: they keep their stored form.
- **Copy confirmations**: “Copied {thing}”: “Copied SQL”, “Copied value”. Never a bare “Copied”.
- **Keys**: “Esc”, “Return”, “⌘↵”. A tooltip that names a shortcut reads `Label  ⌘X`; it never repeats a shortcut the control already shows.
- **Quotes**: curly (“ ” ‘ ’) in text; straight quotes only inside code and SQL.
- **Destructive confirmations**: the action button names the action (“Delete”, “Roll Back and Quit”); the safe button is **Cancel**, and it is the default.
- **Diagnostics**: keep the server's message, SQLSTATE or error code, and the operating system's error (“os error 13”). Never include a password, secret or token.
- **Other products**: commands, titles and labels stay vendor-neutral (“Import connections…”). Name a third-party tool only where the user needs it to act: choosing a file format (“Tabularis export”), describing what an import keeps or drops, or setting up an agent integration (Claude Code, OpenCode, OMP).

## Accessibility

- Every interactive element has an accessible name. A tooltip (`data-tip`) is not one: an icon-only button needs `aria-label`.
- Repeated controls carry their object: “Remove element 3”, “Open “Backfill cities” from Claude Code”.
- Status is never colour alone: a dot or icon that carries state has `role="img"` and an `aria-label`.
- A disabled control's reason is reachable without hovering (visible text, or `aria-describedby`).
- Results of commits, rollbacks and other notifications are announced (`role="status"`); blocking errors use `role="alert"`.
- Everything the mouse can do, the keyboard can do.

## Terms

| Concept | Use | Not |
|---|---|---|
| A saved server definition | connection | server (that is the remote process), database |
| A login on the server | session | connection |
| The role you sign in as | this account | this user, this connection |
| The strip of open views in a connection | page, query page | workspace tab, query tab |
| The strip of connections at the top | tab | |
| Production, Staging, Local, none | Production, Staging, Local, No environment | Unassigned, prod |
| A new SQL page | New query | New SQL Query, SQL editor |
| Rows of a table | Browse rows | Open in Browser |
| Make permanent / undo | Commit / Roll Back | Rollback, Revert |
| Smart Run's ways to run (Run menu items) | Current Statement, Selected SQL, Checked Statements, Entire Script | Run All, Run Checked |
| A statement that was not executed | Not run | Skipped (unless it was), Handled |
| BEGIN or COMMIT that Loupe holds back | Not sent | Handled by Loupe |
| SQL NULL | NULL | Null, empty value, unset |
| A zero-length string | empty string | empty, empty value, empty text |
| Constraints | unique constraint, CHECK constraint, foreign key | uniqueness rule |
| Transport security | TLS, TLS mode | SSL (except in PostgreSQL's own parameter names) |
| Try again | Reconnect (a lost session), Try again (anything else) | Retry, Read again |
| The server's sessions view (⌘7) | Sessions | Activity |
| The agent settings / the switch / the log | AI Access / Loupe MCP / AI Activity | AI access, client (in the interface) |
| Agent permissions | Disabled, Read-only, Read & write | read-write |
| Plan measurement | Explain (never runs), Analyze… (runs the query) | “Run Analyze” without saying it runs the query |
| Schema comparison | Only in {source}, Only in {target}, Differs, Can't tell | Added, Removed, Uncertain |
