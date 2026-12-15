# DBNext – Database Map & ER Diagram

**Open any repository and instantly see its databases.** DBNext scans the project, finds every
schema definition (SQL, migrations and ORM models in 42 technologies), and draws an interactive
entity-relationship map. You don't need a database connection or any configuration. It also checks
the schema's design, shows how it changed in git, and gives Copilot and other AI agents the real
tables and join columns.

![DB Map of a Prisma shop schema: the selected table's side panel shows notes, columns and how each relation was derived, with an inferred relation drawn dashed](media/screenshot.png)

## Features

- **Automatic.** Every workspace is scanned when it opens. The status bar shows what was found and
  the map opens the first time a schema is detected.
- **Works across stacks.** One map for the SQL migrations, the ORM models and the MongoDB
  collections of a repository, merged into a single schema.
- **Interactive ER diagram.** Pan, zoom and drag tables. Search tables and columns, filter by schema,
  source or database, and switch to "focus mode" to see one table and its neighbours.
  Double-click a table to jump to its definition.
- **Relations.** Foreign keys, ORM associations, many-to-many join tables and relations inferred
  from naming conventions (`user_id` → `users.id`, drawn dashed).
- **Databases detected.** PostgreSQL, MySQL, SQLite, SQL Server, MongoDB, Redis and more, found
  through docker compose files, dependencies and example config such as `.env.example`. Only image,
  package and URL-scheme names are shown, never hosts, usernames or passwords, and real `.env` files
  are never opened.
- **Sidebar tree.** Databases, tables, columns, relations and enums, with "Go to Definition".
- **Shows its work.** For every table, column and relation the side panel and tooltips show how DBNext derived it (declared foreign key, ORM association, inferred from naming, guessed table name) and which files and lines it came from. Uncertain items are badged so you know what to double-check.
- **Schema diff.** Compare the current schema with any branch, tag or commit and see added, removed and changed tables, columns and relations, then generate the migration SQL.
- **Notes.** Add your own notes to tables and columns; they are saved in `.dbnext/notes.json` so the team can share them.
- **Export.** Write a `DBMAP.md` with a Mermaid ER diagram that GitHub and GitLab render, copy the
  Mermaid, DBML or PlantUML source, save the diagram as SVG or PNG, or export an interactive HTML page.
- **Live.** Edit a model or add a migration and the map updates.
- **Large schemas.** 300+ tables lay out in well under a second; big schemas start with compact
  cards.

![The 100-table cal.com Prisma schema focused on the Booking table](media/screenshot-large.png)

![Schema diff view: added, removed and changed tables, columns, relations and enums](media/screenshot-diff.png)

## Schema Doctor

After every scan the Schema Doctor checks the schema with 20 rules: tables without a primary key,
foreign keys whose type differs from the key they reference or that have no index, `ON DELETE SET NULL`
on a NOT NULL column, cycles of NOT NULL foreign keys, duplicate indexes, money stored as floating
point, enum defaults that are not enum values, reserved words as names and more. A rule only fires
when the sources really state the facts it relies on.

Findings appear in the Problems panel (**DBNext: Show Schema Problems**), as badges on the map's
cards and in the selected table's Health section, each with a suggested fix and a link to the line.
Change a rule's level or turn it off with `dbnext.lint.rules`; `dbnext lint` runs the same checks in CI.

![Schema Doctor: warning and error badges on the map's cards, and the order_items table's Health section listing a foreign key type mismatch, money stored as double precision and an unindexed foreign key](media/screenshot-doctor.png)

## Join paths and delete impact

The map doubles as a query tool:

- **Join path** (`P`, the **Path** button, or Ctrl/Cmd+click a second table): click two or more tables
  to see the cheapest chain of joins between them (declared foreign keys first, then ORM associations,
  then inferred relations), the alternatives, and a ready `SELECT` for PostgreSQL, MySQL, SQLite or
  SQL Server. Copy it or open it in an editor; DBNext never runs it.
- **Delete impact** (`I`, or **Delete impact** in the side panel): every table that references the
  selected one, layer by layer, coloured by what deleting a row does to it: cascade, blocked by
  `RESTRICT` / `NO ACTION`, set to NULL, or no `ON DELETE` declared.

![Join path mode: categories to orders through products, product_variants and order_items, with the join chain and the generated PostgreSQL query in the side panel](media/screenshot-path.png)

![Delete impact of customers: cascading, blocking and set-NULL tables coloured on the map and listed layer by layer in the side panel](media/screenshot-impact.png)

## Schema time machine

**DBNext: Show Schema History** (the **History** button, or `H` in the map) opens a timeline under the
map with one marker per commit that changed the schema. Pick a commit (or use the arrow keys, or
**Play**) to see the schema as it was then: added and changed tables are highlighted, removed ones
shown as ghosts, and **Back to now** returns to the working tree. DBNext reads the local git history
through VS Code's Git extension (the last `dbnext.history.maxCommits` schema changes, 30 by default)
and never fetches anything. It needs a trusted workspace.

![Schema time machine: the timeline under the map, a commit that added coupons, changed orders and dropped wishlists, with new, changed and removed tables highlighted](media/screenshot-history.png)

## AI assistants

DBNext hands AI assistants the schema it found, so they write queries and code against tables,
columns and join keys that exist:

- **`@dbnext` in Copilot Chat.** Ask about the data model, or use `/sql` (a query with the real join
  columns), `/explain <table>`, `/diagram`, `/find`, `/impact <table>` and `/lint`. The last four
  answer locally, without a model call.
- **Agent mode tools.** Ten language model tools (schema overview, describe tables, search, relations,
  join paths, delete impact, Schema Doctor, and code / DDL / seed generation) that Copilot's agent
  mode calls by itself, or that you reference with `#dbnextSchema`, `#dbnextTable`, `#dbnextJoinPath`…
- **MCP server for other agents.** **DBNext: Copy MCP Server Config** copies the setup for Claude
  Code (a `claude mcp add` command), Cursor, Windsurf, Claude Desktop or `.vscode/mcp.json`. The
  server (`dbnext mcp`, needs Node.js on `PATH`) runs locally over stdio with 13 tools and rescans
  when files change; copy the config again after DBNext updates. Inside VS Code, agent mode already
  has the tools; `dbnext.mcp.registerInVSCode` lists the server there too.

Nothing connects to your database. The answers come from the scanned code, and long results (large
schemas, generated code) are cut to keep the model's context small. The chat participant and tools
need VS Code 1.95 or later with a chat model provider such as GitHub Copilot.

## Generate code, SQL and sample data

From any of the supported technologies:

- **Code** (**DBNext: Generate Code from Schema…**, or Export > Generate code (visible) in the map):
  Prisma, Drizzle, SQLAlchemy 2.0, Django, TypeORM, TypeScript types, Zod or Pydantic v2 models for
  the same tables and columns, with TODOs where the sources don't say enough.
- **SQL DDL** (**DBNext: Export Schema as SQL DDL…**): `CREATE` statements for PostgreSQL, MySQL,
  SQLite or SQL Server.
- **Migration SQL** (**DBNext: Generate Migration SQL from Diff**, or **Copy migration SQL** in the diff
  view): up and down scripts for the changes in a schema diff, with warnings; a probable rename is
  suggested instead of dropping data.
- **Seed data** (**DBNext: Generate Seed Data…**): realistic INSERT scripts or JSON fixtures that respect
  foreign keys, unique columns and enums. Values are fictional, with reserved domains and numbers such
  as `example.com` e-mails and 555-01xx phone numbers. The same schema always gives the same data.

The results open in a new editor tab (or go to the clipboard) and nothing is ever executed.
Generated code and SQL are a starting point: review them before you use them.

## Interactive HTML export

**DBNext: Export Interactive HTML…** writes the whole map into one self-contained `.html` file: pan,
zoom, search, filters, focus mode, saved views, notes and the side panel, in light or dark. It works
offline and makes no network requests, so you can attach it to a ticket or publish it on GitHub
Pages. Link to a table with `#table=<name>`. Set `dbnext.export.sourceLinkBase` (for example
`https://github.com/org/repo/blob/main`) to turn "Go to definition" into links to your repository.

![The exported HTML page in a browser, light theme, with the orders table selected](media/screenshot-html.png)

## In the editor

- **CodeLens** above every table or model definition: `users · 12 columns · 3 out · 5 in | Show in
  DB Map | Find Usages` (`dbnext.codeLens`).
- **SQL files**: completion of tables and columns, hover cards and Go to Definition for tables,
  `table.column` and `alias.column`, jumping to the migration or model that defines them.
- **SQL in strings**: hover cards for the tables in SQL inside string literals of any language.
- **DBNext: Go to Table…** (`Ctrl+Alt+D`, macOS `Cmd+Alt+Shift+D`): fuzzy search over tables and columns.
- **DBNext: Find Usages of Table** (also in the CodeLens and the tree's context menu): where the code
  mentions a table or its model, in a references peek.

## Supported technologies

| Ecosystem | Sources |
|---|---|
| SQL | `CREATE`/`ALTER` DDL for PostgreSQL, MySQL/MariaDB, SQLite, SQL Server, Oracle, CockroachDB, ClickHouse, BigQuery, Cassandra CQL; migration folders (Flyway, Prisma, Supabase, goose, dbmate, golang-migrate…), schema dumps |
| Schema languages | DBML, Liquibase (XML / YAML / JSON), Diesel `schema.rs`, Atlas HCL, Gel / EdgeDB SDL (`.gel`, `.esdl`) |
| JavaScript / TypeScript | Prisma, TypeORM, MikroORM, Drizzle, Sequelize (incl. sequelize-typescript & migrations), Mongoose (incl. NestJS), Knex (+ Objection), Kysely, Convex (`schema.ts`) |
| Python | Django, SQLAlchemy (incl. Flask-SQLAlchemy & Alembic), SQLModel, Peewee, Tortoise ORM, Piccolo, Pony ORM |
| Ruby / PHP / Elixir | Rails (`schema.rb`, migrations, models), Laravel (migrations & Eloquent), Doctrine, Ecto |
| Go / Rust | GORM, Ent, Bun, SeaORM |
| Mappings & API schemas | Hibernate XML (*.hbm.xml), Doctrine XML/YAML, GraphQL SDL (only types with a database directive such as @model), ZenStack schema.zmodel, MongoDB `$jsonSchema` validators in `createCollection` |
| JVM / .NET | JPA / Hibernate (Java & Kotlin), Exposed, Entity Framework Core (models, DbContext, migrations, snapshots) |
| Mobile | Android Room (Kotlin & Java), Core Data (`.xcdatamodeld`, current version), SwiftData `@Model`, Drift (Dart tables & `.drift` files) |

## Commands

| Command | |
|---|---|
| `DBNext: Open DB Map` | Open the interactive diagram |
| `DBNext: Rescan Workspace` | Scan again from scratch |
| `DBNext: Go to Table…` | Jump to a table or column (`Ctrl+Alt+D` / `Cmd+Alt+Shift+D`) |
| `DBNext: Find Usages of Table` | Find where the code uses a table |
| `DBNext: Show Schema Problems` | Schema Doctor findings in the Problems panel |
| `DBNext: Show Schema History` | Timeline of schema changes in git |
| `DBNext: Export DB Map to Markdown (Mermaid)` | Write `DBMAP.md` (path configurable) |
| `DBNext: Copy Mermaid ER Diagram` | Copy an `erDiagram` to the clipboard |
| `DBNext: Copy DBML` / `Copy PlantUML ER Diagram` | Copy the schema as DBML or PlantUML |
| `DBNext: Export DB Map as PNG` | Save the diagram as a PNG image |
| `DBNext: Export Interactive HTML…` | Save the map as a self-contained HTML page |
| `DBNext: Export Schema as SQL DDL…` | `CREATE` statements for PostgreSQL, MySQL, SQLite or SQL Server |
| `DBNext: Generate Code from Schema…` | Prisma, Drizzle, SQLAlchemy, Django, TypeORM, TypeScript, Zod or Pydantic code |
| `DBNext: Generate Seed Data…` | Sample rows as INSERT statements or JSON |
| `DBNext: Select Saved View` | Show only a named subset of tables (see below) |
| `DBNext: Compare with Git Ref…` / `Copy Schema Diff as Markdown` | Diff the current schema against a branch, tag or commit; copy the diff as Markdown |
| `DBNext: Generate Migration SQL from Diff` | Up and down SQL for the last diff |
| `DBNext: Compare with Live Database (read-only)` / `Forget Live Database Password` | Opt-in (see below) |
| `DBNext: Copy MCP Server Config` | Set up the MCP server for Claude Code, Cursor and other agents |
| `DBNext: Show Scan Log` | What was scanned, found and skipped |

### Saved views

In the map, arrange the filters/search so only the tables you care about are visible, open **Views**, type a name
(for example "billing") and press **Save view**. Views are stored in `.dbnext/views.json` (commit it to share them) and
are selectable from the toolbar or `DBNext: Select Saved View`. Export > Copy Mermaid/DBML/PlantUML honour the active view.

### Notes

Select a table in the map to add a note. Notes are stored in `.dbnext/notes.json` and included in exports.

### Live database comparison (opt-in)

Set `dbnext.liveDatabase.enabled` (machine scope, off by default) plus engine (PostgreSQL or MySQL/MariaDB), host, port, database and user. `DBNext: Compare with Live Database` runs read-only catalog queries and shows the differences from the code-derived model. The password is kept in VS Code SecretStorage, never in settings. Use a read-only account. It needs desktop VS Code or a remote window (also one opened in a browser), not VS Code for the Web on its own.

### Keyboard shortcuts in the map

`+` / `-` zoom, `0` fit, `F` focus the selection, `Esc` clear (or leave a mode), `Enter` / `Shift+Enter` cycle through
search results, arrow keys move between connected tables. `P` join path mode, `I` delete impact mode, `H` schema
history (then `←` / `→`, `Home` / `End` step through commits).

## Command line

The same scanner runs as a CLI, e.g. to keep `DBMAP.md` up to date or lint the schema in CI.

The CLI is not published to npm (the `dbnext` package name on npm belongs to an unrelated project, so do not run `npx dbnext`). Build it from a clone of this repository (Node.js 18 or later):

```sh
git clone https://github.com/suvijya/dbnext && cd dbnext
npm ci && npm run build:prod
node dist/cli.js scan /path/to/project --out DBMAP.md                # --format md (default) | mermaid | dbml | plantuml | json | html
node dist/cli.js lint /path/to/project --format sarif --out dbnext.sarif   # text | json | sarif; --fail-on error|warning|info|never
node dist/cli.js diff /path/to/old-checkout /path/to/project --format sql  # md | sql | json; --exit-code like git diff
node dist/cli.js sql /path/to/project --dialect mysql               # postgresql | mysql | sqlite | sqlserver
node dist/cli.js generate drizzle /path/to/project --out schema.ts  # dbnext generate --help lists the 8 targets
node dist/cli.js seed /path/to/project --rows 20 --out seed.sql     # --format sql|json, --dialect, --tables
node dist/cli.js mcp /path/to/project                               # MCP server on stdio
```

Every command applies the scan settings and Schema Doctor rule levels in the project's
`.vscode/settings.json`, like the extension; add `--no-workspace-settings` to ignore them. Each
command has `--help`. The extension package also contains `dist/cli.js`, which runs the MCP server.

## GitHub Action

`uses: suvijya/dbnext@v0.3.0` runs DBNext in a workflow: Schema Doctor findings as SARIF for code
scanning and in the job summary, one sticky comment with the schema diff (and its migration SQL) on
pull requests, and optional `DBMAP.md` and interactive HTML exports, e.g. for GitHub Pages. It reads
the code and never connects to a database; the only GitHub API call is the pull request comment.
Inputs, permissions and example workflows: [docs/github-action.md](docs/github-action.md).

## Settings

| Setting | Default | |
|---|---|---|
| `dbnext.autoOpen` | `firstTime` | Open the map automatically: `firstTime`, `always` or `never` |
| `dbnext.inferRelations` | `true` | Infer relations from column names |
| `dbnext.exclude` | `[]` | Extra glob patterns to skip (dependencies, build output and tests are skipped already) |
| `dbnext.disabledSources` | `[]` | Technologies to ignore, e.g. `["mongoose"]` |
| `dbnext.maxFiles` | `5000` | Maximum files read per scan (schema-looking files are read first) |
| `dbnext.maxFileSizeKB` | `2048` | Skip larger files |
| `dbnext.watch` | `true` | Update when schema files change |
| `dbnext.statusBar` | `true` | Show the status bar summary |
| `dbnext.codeLens` | `true` | CodeLens above table and model definitions |
| `dbnext.lint.enabled` | `true` | Run the Schema Doctor after every scan |
| `dbnext.lint.rules` | `{}` | Level per rule (`off`, `info`, `warning`, `error`), e.g. `{ "fk-not-indexed": "off" }` |
| `dbnext.history.maxCommits` | `30` | Schema-changing commits shown by the time machine (2–200) |
| `dbnext.mcp.registerInVSCode` | `false` | Also list the MCP server in VS Code's MCP servers (agent mode has the tools already) |
| `dbnext.export.path` | `DBMAP.md` | Workspace-relative Markdown export path |
| `dbnext.export.autoUpdate` | `false` | Rewrite the exported file after each scan (only when it already exists) |
| `dbnext.export.sourceLinkBase` | `""` | Repository URL for "Go to definition" links in HTML exports (the workspace value is ignored in Restricted Mode) |
| `dbnext.liveDatabase.enabled` | `false` | Allow the read-only live database comparison (machine scope) |
| `dbnext.liveDatabase.engine` / `.host` / `.port` / `.database` / `.user` | `postgresql` / `localhost` / `0` / `""` / `""` | Connection for the comparison (port `0` = engine default) |

## How it works

DBNext reads source files and, unless you enable the opt-in live database comparison, never connects to a database. Each file is parsed by a lightweight
parser for its technology. The results are merged: migrations are replayed in order, current model
definitions win over the migration history, and ORM naming conventions decide the real table and
column names.

Since DBNext reads code instead of a live database, a schema that is assembled dynamically at
runtime may come out incomplete. The sidebar tree and the map's side panel show where each table is
defined, and **DBNext: Show Scan Log** lists what was scanned, the technologies found and any
warnings. Issues and sample repositories that map incorrectly are welcome on
[GitHub](https://github.com/suvijya/dbnext/issues).

In Restricted Mode DBNext maps the workspace as usual; the schema history and Git comparison need a
trusted workspace. A web build for vscode.dev / github.dev is included (not yet tested there); the
git features, the live database comparison and the MCP server need desktop VS Code or a remote
window, including one opened in a browser such as GitHub Codespaces.

## Privacy

- Everything runs locally and the extension itself sends nothing over the network; the only
  connection it ever opens is to your own database, if you turn on the live database comparison.
  There is no telemetry.
- The MCP server is a local process that talks to your agent over stdio; it opens no network port.
- When you ask `@dbnext` or an agent uses DBNext's tools, the relevant part of the schema becomes
  part of the conversation with the chat model you chose, like any other chat context.
- The GitHub Action calls the GitHub API only to post its pull request comment (see
  [docs/github-action.md](docs/github-action.md)).

## License

[MIT](LICENSE)
