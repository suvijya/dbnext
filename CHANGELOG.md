# Changelog

## 0.3.0

### Highlights

- AI assistants get the real schema: the `@dbnext` chat participant, 10 language model tools for agent mode, and an MCP server
  (`dbnext mcp`) for Claude Code, Cursor and other agents.
- Schema Doctor: 20 schema design rules, in the Problems panel, on the DB Map and in CI.
- Schema time machine: a timeline of the commits that changed the schema, under the DB Map.
- The map as a query tool: the join path between tables with ready SQL, and what deleting a row cascades to or is blocked by.
- Generators: code for 8 ORMs and type libraries, SQL DDL for 4 dialects, migration SQL from a schema diff, and seed data.
- Interactive HTML export: the whole map as one offline page.
- The schema in the code editor: SQL completion, hovers and Go to Definition, CodeLens, Go to Table and Find Usages.
- 9 new technologies (42 in total): Convex, Gel (EdgeDB), Atlas HCL, Piccolo, Pony ORM, Android Room, Core Data, SwiftData and Drift.
- A GitHub Action: Schema Doctor SARIF, a schema diff comment on pull requests, map exports.

### Added

- Logical column types: every parser's type spelling maps to one neutral type (kind, size, array, enum, auto-increment), so
  types compare and translate across engines and ORMs. The generators and the diff use it.
- MCP server: `dbnext mcp [dir]` serves the scanned schema over stdio with 13 tools (overview, list, describe, search,
  relations, join path, delete impact, lint, Mermaid/DBML diagram, code / DDL / seed generation, rescan) and rescans when
  files change. "DBNext: Copy MCP Server Config" copies the command or JSON for Claude Code, Cursor and `.vscode/mcp.json`;
  `dbnext.mcp.registerInVSCode` (off by default) also lists the server in VS Code's own MCP servers.
- `@dbnext` in Copilot Chat: free questions and `/sql`, `/explain` are answered by the chat model you selected, grounded in the
  relevant tables and their exact join columns; `/diagram`, `/find`, `/impact` and `/lint` are answered locally. 10 language
  model tools (`#dbnextSchema`, `#dbnextTable`, `#dbnextJoinPath`, `#dbnextLint`…) serve agent mode. Long output is cut.
  Both are feature-detected: the model answers and the tools need VS Code 1.95 or later, and older versions work without them.
- Schema Doctor: 20 rules (missing primary keys, foreign key type mismatches and missing indexes, SET NULL on NOT NULL
  columns, NOT NULL foreign key cycles, duplicate indexes, money stored as float, invalid enum defaults, naming…).
  Findings go to the Problems panel ("DBNext: Show Schema Problems"), the map shows badges on cards and a Health section,
  `dbnext.lint.enabled` and `dbnext.lint.rules` turn it off or change rule levels, and `dbnext lint <dir>` reports as text,
  JSON or SARIF with `--fail-on`.
- Join path mode (`P`, the Path button or Ctrl/Cmd+click): the cheapest join chain between two or more tables (declared
  foreign keys first), alternatives, and a SELECT for PostgreSQL, MySQL, SQLite or SQL Server to copy or open in an editor.
- Delete impact mode (`I` or "Delete impact"): every table that references the selected one, layer by layer, coloured by what
  a delete does to it (cascade, blocked, set NULL, no ON DELETE).
- Schema time machine ("DBNext: Show Schema History", History button or `H`): one marker per schema-changing commit; pick
  one to see the schema at that commit with added, changed and removed tables highlighted. Reads the local git history
  only; `dbnext.history.maxCommits` (default 30).
- "DBNext: Generate Code from Schema…" and `dbnext generate <target> <dir>`: Prisma, Drizzle, SQLAlchemy 2.0, Django,
  TypeORM, TypeScript types, Zod and Pydantic v2, from any source technology, with TODOs where information is missing.
- "DBNext: Export Schema as SQL DDL…" and `dbnext sql <dir>`: CREATE statements for PostgreSQL, MySQL, SQLite or SQL Server.
- "DBNext: Generate Migration SQL from Diff", "Copy migration SQL" in the diff view, and `dbnext diff <dirA> <dirB>
  --format md|sql|json [--exit-code]`: up and down scripts with warnings; probable renames are suggested instead of dropping data.
- "DBNext: Generate Seed Data…" and `dbnext seed <dir>`: deterministic, referentially valid INSERT scripts or JSON fixtures
  with fictional values (example.com e-mails, 555-01xx phone numbers).
- "DBNext: Export Interactive HTML…" and `dbnext scan <dir> --format html`: one self-contained page with the interactive map
  (search, filters, focus, saved views, notes), light and dark, `#table=` links, no network requests.
  `dbnext.export.sourceLinkBase` (or `--source-link-base`) turns "Go to definition" into links to your repository.
- Editor features: CodeLens above table definitions (`dbnext.codeLens`), hover cards in SQL files and in SQL strings of any
  language, Go to Definition and completion in SQL files, "DBNext: Go to Table…" (`Ctrl+Alt+D` / `Cmd+Alt+Shift+D`) and
  "DBNext: Find Usages of Table".
- Parsers for Convex `defineSchema`, Gel / EdgeDB SDL, Atlas HCL, Piccolo, Pony ORM, Android Room (Kotlin and Java),
  Core Data models (current model version only), SwiftData `@Model` classes (current `VersionedSchema` only, relations
  across files) and Drift (Dart tables and `.drift` files).
- GitHub Action (`action.yml`, see [docs/github-action.md](docs/github-action.md)): Schema Doctor SARIF and job summary, a
  sticky schema diff comment with migration SQL on pull requests, DBMAP.md and HTML exports.

### Changed

- The extension package now contains `dist/cli.js`, which runs the MCP server. The CLI is still not published to npm.
- The CLI applies the scan settings of `<dir>/.vscode/settings.json` like the extension (exclude, disabled sources,
  inferred relations, file limits, `files.exclude`) and the Schema Doctor rule levels; `--no-workspace-settings` ignores them.
  Unreadable folders and files are skipped with a warning; `lint` and `diff` exit with 2 on errors.
- Restricted Mode support is now "limited": the workspace value of `dbnext.export.sourceLinkBase` is ignored, and the schema
  history and Git comparison need a trusted workspace.
- Git features, the live database comparison and the MCP config command depend on a Node extension host instead of the
  desktop app: they also work in remote windows opened in a browser (Codespaces, Remote Tunnels).

### Fixed

- Rails composite primary keys; Laravel `increments` column types; Ecto `create(index(...))`.
- Django `CompositePrimaryKey`, `Meta` field names, `ArrayField`, and `-` / `F()` in `Meta.indexes` and constraints.
- TypeORM `@PrimaryGeneratedColumn` type option and composite `@JoinColumn`.
- SQL: schema-qualified column types such as `app.order_status`; partial and GIN index details; an unnamed index no longer
  duplicates the same named one.
- JPA no longer reads Android Room entities.

### Security

- The CLI and the MCP server read `.dbnext/notes.json`, `.dbnext/views.json`, `.vscode/settings.json` and scanned files only
  if they are regular files (no symbolic links, pipes or devices), with a size cap.
- Control characters are stripped from every name, comment and message in the model, so a repository cannot put terminal
  escape sequences into CLI output; files and folders with control characters in their names are skipped.
- "Copy MCP Server Config" quotes paths for PowerShell on Windows and offers the JSON config for paths that cannot be pasted
  into a shell safely.
- `@dbnext` escapes Markdown in schema names, so a table name cannot put a live link into a chat reply.

## 0.2.1

- README corrected: the CLI is run from a clone of the repository (`node dist/cli.js scan <dir>`); it is not published to npm.
- Documentation now covers all 33 supported technologies and the 0.2.0 features.
- Refreshed screenshots, including the new schema diff view.
- Prisma models without `@@map` are no longer flagged as 'Name guessed': Prisma maps them to the table of the same name.

## 0.2.0

- New parsers: Hibernate XML mappings (`*.hbm.xml`), Doctrine XML/YAML mappings, GraphQL SDL (types with a
  database directive such as `@model`), ZenStack `schema.zmodel` and MongoDB `createCollection` validators.
- Export: copy DBML and PlantUML, export the diagram as PNG.
- Saved views (`.dbnext/views.json`) and table notes (`.dbnext/notes.json`); exports honour the active view.
- Schema diff against a Git ref, with a diff view in the map and "Copy Schema Diff as Markdown".
- Opt-in, read-only live database comparison for PostgreSQL and MySQL/MariaDB (desktop only, password in SecretStorage).
- Source provenance details, "Get started" walkthrough and accessibility improvements.
- Command line: `dbnext scan <dir> --format md|mermaid|dbml|plantuml|json` (repository only, not in the `.vsix`).
## 0.1.0

First release.

- Scans the workspace automatically and maps database schemas from SQL / migrations, DBML,
  Liquibase, Diesel, Prisma, TypeORM, MikroORM, Drizzle, Sequelize, Mongoose, Knex, Kysely, Django,
  SQLAlchemy / Alembic, SQLModel, Peewee, Tortoise ORM, Rails, Laravel, Doctrine, Ecto, GORM, Ent,
  Bun, SeaORM, JPA / Hibernate, Exposed and Entity Framework Core.
- Detects the databases in use from docker compose files, dependencies and configuration.
- Interactive ER diagram with search, filters, focus mode, minimap and SVG export.
- Schema tree in the sidebar, status bar summary and "Go to Definition".
- Markdown + Mermaid export (`DBMAP.md`) and Copy Mermaid.
