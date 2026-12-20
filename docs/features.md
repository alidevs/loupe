# Features

## Connections

**Connections** (<kbd>⌘0</kbd>) groups your servers by environment: Production, Staging, Local and No environment, with the connected ones first. Production is shown in red on its tab and in history, so it always looks like Production. TLS ranges from `disable` to `verify-full`, with your own CA file, chosen with **Choose…**. Passwords live only in the macOS Keychain. **Import connections…** reads a Tabularis connection export. Loupe reads and writes only files you hand it yourself: one picked in a file dialog, a `.sql` file dropped on the editor, or an export it just saved for you.

## Browse

Open a connection and browse with column profiles (proportions for categories, histograms for numbers and times), filters checked by the server before they apply, references you can follow from row to row, and a record inspector (<kbd>⌘I</kbd>) that lists a row's parents and what references it. The JSON inspector (<kbd>⌘J</kbd>) reads nested documents as a tree, a table or raw text. Values come back exactly as the server renders them, timestamps and decimals included. Edit a cell in place: a confirmation shows exactly what will run, and nothing is written before you confirm. **Refresh tables**, at the top of the sidebar or in its right-click menu, reads the database's tables and columns again and says what is new, gone or changed; open pages, running queries and transactions stay as they are. **Transpose** turns rows into columns, in Browse and in query results, without asking the server again; selection, copying and editing work the same. Export results as TSV, CSV, JSON or JSON Lines.

## SQL

The editor completes tables and columns, formats PostgreSQL and MySQL, and runs one statement or a whole script. A new query page is all editor; results open below once something runs, at a split you can drag. Drop a `.sql` file on the editor to open it: into an empty page, otherwise into a new one, never run.

Reads run read-only, enforced by the server. A change runs in a transaction that waits for you: a bar above the workspace says what is uncommitted and offers Commit or Roll Back, and closing the page, disconnecting or quitting asks first. Production asks once before a change runs and once before it commits. There is one **Run**: what that transaction cannot hold (MySQL schema changes, a script's own savepoints or several transaction blocks, tables without transactions …) runs as written, the way the mysql or psql client would, with its own commits, and its results say what was committed. [How SQL runs](execution.md) describes it in full.

**Query History** (<kbd>⌘Y</kbd>) keeps every statement you ran, and every run of SQL as written under Script runs.

Query pages are saved as you type, each connection's in its own file in Loupe's data folder. Quitting with <kbd>⌘Q</kbd>, the menu, the Dock or by closing the last window waits until the last change is saved. A quit sent by a script or another app (`osascript -e 'quit app "Loupe"'`) ends Loupe without waiting or asking: up to half a second of typing may not be saved, and open transactions are not asked about (the server rolls them back when their connection closes).

## Dashboards

Each chart is a query. Pick from numbers, gauges, lines, areas, bars, combos, waterfalls, donuts, funnels, treemaps, histograms, box plots, scatter plots, heatmaps, calendars, tables and Markdown notes, add typed variables (text, number, yes/no, date, date range, dropdowns, including dropdowns filled by SQL), and refresh on a schedule. Widget queries run read-only and bounded. On Production nothing runs until you ask, and refresh never runs more often than once a minute.

## See how your data fits together

- **Query Plans** read EXPLAIN in plain English and point at what may be slow. **Explain** (<kbd>⌘E</kbd>) never executes the query; **Analyze…** does, after a confirmation.
- **Entity Timeline** rebuilds a record's history from the rows that point at it. Open it with **Timeline** in the record inspector.
- **Schema Drift** (<kbd>⌘5</kbd>) compares two connections of the same engine (tables, columns, indexes, constraints and views, plus enum types and sequences on PostgreSQL) and explains what each difference means for a migration.
- **Relationships** (<kbd>⌘3</kbd>) maps a table's keys in both directions.

## When the database is slow

**Sessions** (<kbd>⌘7</kbd>) shows what the server is doing now: every session with its state, how long its statement and transaction have run, and what it waits for. Blocking chains lead from each waiting session to the one holding it up, including a session sitting idle inside an open transaction. It reads only the server's monitoring views with your own account, says when that account sees less than the whole server, and never kills or cancels anything.

On slow or unreliable networks Loupe keeps working and never sends anything twice; see [How SQL runs](execution.md#slow-and-unreliable-networks).

## Theme Studio

Everything about how Loupe looks lives in **Theme Studio** (Settings → Appearance, or **Theme Studio** in <kbd>⌘P</kbd>).

- **Theme**: Loupe's own palette (Default) in light and dark, plus Rosé Pine, Catppuccin, Vesper and Cyberdream with their variants. Light, Dark or Auto (follow the Mac), and Liquid Glass.
- **Colour** (optional): place colour points on the lens to paint the window, set how strongly with the scale around it, and pick a texture and its strength on the dial. Start from one of Loupe's colours or a palette, and save your own. Original keeps the theme's own colours.
- **Per connection**: give one connection its own colour, so Production never looks like your local database.
- **Material** (Advanced): Satin, Frost or Prism, or set transparency, sheen and reflections yourself; with Liquid Glass, also the blur, saturation and brightness of the desktop behind the window.

Text, SQL highlighting, data and status colours keep the theme's own colours and contrast under any colour or material, and the Production and Staging badges stay distinct.

## Made for the Mac

All set in Geist, with native window chrome, **Go to anything** on <kbd>⌘P</kbd>, a connection switcher on <kbd>⌘K</kbd>, and keyboard shortcuts for almost everything. With Liquid Glass on, Glass contrast (Settings → Appearance) strengthens tints, separators, quiet text and selection.
