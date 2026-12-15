# DBNext GitHub Action

Run DBNext in CI. The action reads your schema from the code (SQL, migrations and ORM models, the same
parsers as the VS Code extension) and never connects to a database. It can:

- run **Schema Doctor** and write a **SARIF** report for GitHub code scanning, with a findings table
  in the job summary and a configurable failure threshold;
- comment the **schema diff** on pull requests: one sticky comment, updated on every push, listing
  the tables, columns, relations and enums that changed between the PR base and head, with the
  generated migration SQL in a collapsible block;
- export **DBMAP.md** (Markdown with a Mermaid ER diagram) and the self-contained **interactive HTML
  map**, for example to publish on GitHub Pages.

```yaml
- uses: actions/checkout@v4
- uses: suvijya/dbnext@v0.3.0
```

The action builds the DBNext CLI from its own source at the tag you use (`npm ci` and an esbuild
production build in the action's folder). Later runs restore those build dependencies from the
Actions cache instead of installing them again.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `path` | `.` | Project directory to scan, relative to the workspace. |
| `lint` | `true` | Run Schema Doctor. |
| `fail-on` | `error` | Fail the step when a finding of this severity or higher exists: `error`, `warning`, `info` or `never`. The step fails only after the SARIF report, exports, job summary and PR comment have been written. |
| `sarif` | `dbnext.sarif` | Where to write the SARIF report, relative to the workspace. Empty to skip it. Needs `lint`. |
| `pr-comment` | `true` | On `pull_request` events, post or update one comment with the schema diff. The only time the action calls the GitHub API. |
| `dbmap` | | Path to write DBMAP.md, relative to the workspace. |
| `html` | | Path to write the interactive HTML map, relative to the workspace. Its "Go to definition" links open the files on GitHub at the scanned commit. |
| `token` | `${{ github.token }}` | Token for the PR comment (needs `pull-requests: write`). Passed to the action's script only when `pr-comment` is `true`. |
| `node-version` | `22` | Node.js version to set up with `actions/setup-node` (18 or later). It stays on `PATH` for later steps of the job. Empty to use the Node.js already installed. |

## Outputs

| Output | Description |
| --- | --- |
| `findings` | Number of Schema Doctor findings (0 when `lint` is off). |
| `errors` | Number of error findings. |
| `warnings` | Number of warning findings. |
| `schema-changed` | On pull requests `true` when the schema differs between base and head, else `false`; empty when the diff could not be computed. |
| `sarif-file` | Absolute path of the SARIF report, empty when none was written. |

## Network access and permissions

The VS Code extension never uses the network. In CI the action does only this:

- `npm ci` downloads DBNext's own build dependencies (from its `package-lock.json`) into the
  action's folder, unless they are restored from the Actions cache.
- On pull requests, when the checkout does not contain the PR base commit, it fetches that one
  commit with `git fetch --depth=1 origin <sha>`, using the credentials `actions/checkout` left.
- Only when `pr-comment` is `true` and the event is a pull request, it calls the GitHub REST API at
  `GITHUB_API_URL` with `token`, to list the PR's comments and create or update its own one. The
  token is only sent over https, and it is not passed to any other process.

Nothing else is sent anywhere; there is no telemetry. Your schema leaves the runner only as the text
of that PR comment, in your own repository.

Permissions the examples below use:

| Permission | Needed for |
| --- | --- |
| `contents: read` | `actions/checkout` |
| `pull-requests: write` | the schema diff comment (`pr-comment`) |
| `security-events: write` | uploading SARIF with `github/codeql-action/upload-sarif` |
| `pages: write`, `id-token: write` | publishing the HTML map with `actions/deploy-pages` |

**Pull requests from forks** (and Dependabot PRs) run with a read-only token. The action detects
this, skips the comment, writes the schema diff to the job summary instead and does not fail.

## Lint and upload SARIF to code scanning

Findings show up in the Security tab and as annotations on pull requests. Code scanning is free for
public repositories; private ones need GitHub Code Security.

```yaml
name: Schema Doctor

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read
  security-events: write

jobs:
  dbnext:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: suvijya/dbnext@v0.3.0
        with:
          fail-on: error
          pr-comment: false
      # Upload even when the step above failed on findings (that is when the report matters most).
      - uses: github/codeql-action/upload-sarif@v3
        if: ${{ !cancelled() && hashFiles('dbnext.sarif') != '' }}
        with:
          sarif_file: dbnext.sarif
          category: dbnext
```

## Comment the schema diff on pull requests

The comment is identified by a hidden `<!-- dbnext-schema-diff -->` marker. When a later push
removes all schema changes, the existing comment is updated to say so; when a PR never changed the
schema, no comment is created. Keep the default `actions/checkout` settings: on pull requests it
checks out the merge commit, so the diff shows exactly what the PR changes.

```yaml
name: Schema diff

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  dbnext:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: suvijya/dbnext@v0.3.0
        id: dbnext
        with:
          fail-on: never
      - if: steps.dbnext.outputs.schema-changed == 'true'
        run: echo "This pull request changes the database schema."
```

In a monorepo, run the action once per project with different `path`s; each path gets its own
comment.

## Publish the interactive map to GitHub Pages

Set the repository's Pages source to "GitHub Actions" first (Settings > Pages).

```yaml
name: DB map

on:
  push:
    branches: [main]

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: pages
  cancel-in-progress: true

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: suvijya/dbnext@v0.3.0
        with:
          lint: false
          sarif: ''
          pr-comment: false
          html: _site/index.html
          dbmap: _site/DBMAP.md
      - uses: actions/upload-pages-artifact@v3
        with:
          path: _site

  deploy:
    needs: build
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - id: deployment
        uses: actions/deploy-pages@v4
```

## All together

Lint with SARIF, the PR comment, and the map as a downloadable artifact:

```yaml
name: DBNext

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read
  pull-requests: write
  security-events: write

jobs:
  dbnext:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: suvijya/dbnext@v0.3.0
        with:
          path: backend
          fail-on: warning
          html: dbnext-map/index.html
      - uses: github/codeql-action/upload-sarif@v3
        if: ${{ !cancelled() && hashFiles('dbnext.sarif') != '' }}
        with:
          sarif_file: dbnext.sarif
          category: dbnext
      - uses: actions/upload-artifact@v4
        if: ${{ !cancelled() }}
        with:
          name: dbnext-map
          path: dbnext-map
```

## Notes

- Schema Doctor reads rule levels from `dbnext.lint.rules` in `<path>/.vscode/settings.json`, like
  the extension and `dbnext lint`.
- The migration SQL is generated from the schema diff for the dialect DBNext detects; it is a
  starting point to review, not a replacement for your migration tool, and nothing runs it.
- GitHub Enterprise Server works as long as the runner sets `GITHUB_API_URL` (it does).
- The same features are available locally with the CLI (`npm ci && npm run build:prod` in a clone,
  then `node dist/cli.js lint|diff|scan …`).
