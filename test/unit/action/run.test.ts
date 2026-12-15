/**
 * End-to-end run of scripts/action/run.mjs the way action.yml calls it: a git checkout of a pull
 * request's head (shallow, so the base commit has to be fetched), fake GITHUB_EVENT_PATH /
 * GITHUB_OUTPUT / GITHUB_STEP_SUMMARY files, and a local HTTP server standing in for the REST API.
 */

import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MARKER } from '../../../scripts/action/lib.mjs';

const SCRIPT = join(__dirname, '..', '..', '..', 'scripts', 'action', 'run.mjs');

const BASE_SCHEMA = ['CREATE TABLE accounts (id bigint PRIMARY KEY);', 'CREATE TABLE orders (id bigint PRIMARY KEY, account_id bigint NOT NULL REFERENCES accounts (id));', ''].join('\n');
const HEAD_SCHEMA = [
  'CREATE TABLE accounts (id bigint PRIMARY KEY, email text NOT NULL);',
  'CREATE TABLE orders (id bigint PRIMARY KEY, account_id bigint NOT NULL REFERENCES accounts (id) ON DELETE SET NULL, total_price double precision);',
  'CREATE TABLE items (id bigint PRIMARY KEY, order_id bigint REFERENCES orders (id));',
  '',
].join('\n');

interface Recorded {
  method: string;
  url: string;
  auth: string | undefined;
  body?: { body: string };
}

describe('GitHub Action end to end', () => {
  let dir: string;
  let cli: string;
  let workspace: string;
  let baseSha: string;
  let headSha: string;
  let server: Server;
  let apiUrl: string;
  let comments: { id: number; body: string }[];
  let requests: Recorded[];
  let failWrites: number | undefined;
  let runs = 0;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=DBNext', '-c', 'user.email=dbnext@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dbnext-action-'));
    cli = join(dir, 'cli', 'cli.js');
    buildSync({ entryPoints: ['src/cli/cli.ts'], outfile: cli, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
    // The HTML export inlines the webview bundle that sits next to the CLI; a stub is enough here.
    mkdirSync(join(dir, 'cli', 'webview'));
    writeFileSync(join(dir, 'cli', 'webview', 'main.js'), 'void 0;');
    writeFileSync(join(dir, 'cli', 'webview', 'main.css'), 'body{}');

    // "origin": main has the base schema, feature (the PR head) the new one.
    const origin = join(dir, 'origin');
    mkdirSync(join(origin, 'db'), { recursive: true });
    git(origin, 'init', '-q');
    git(origin, 'checkout', '-q', '-b', 'main');
    git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    writeFileSync(join(origin, 'db', 'schema.sql'), BASE_SCHEMA);
    writeFileSync(join(origin, 'README.md'), 'shop\n');
    git(origin, 'add', '.');
    git(origin, 'commit', '-q', '-m', 'base');
    baseSha = git(origin, 'rev-parse', 'HEAD');
    git(origin, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(origin, 'db', 'schema.sql'), HEAD_SCHEMA);
    git(origin, 'commit', '-q', '-am', 'head');
    headSha = git(origin, 'rev-parse', 'HEAD');

    // The workflow's checkout: depth 1, so the base commit is missing until the action fetches it.
    workspace = join(dir, 'workspace');
    git(dir, 'clone', '-q', '--depth', '1', '--branch', 'feature', pathToFileURL(origin).href, workspace);

    server = createServer((req, res) => {
      let data = '';
      req.on('data', (c: Buffer) => (data += c.toString('utf8')));
      req.on('end', () => {
        const body = data ? (JSON.parse(data) as { body: string }) : undefined;
        requests.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });
        const reply = (status: number, json: unknown) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(json));
        };
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (req.method !== 'GET' && failWrites) return reply(failWrites, { message: 'Resource not accessible by integration' });
        if (req.method === 'GET' && url.pathname === '/repos/acme/shop/issues/7/comments') return reply(200, url.searchParams.get('page') === '1' ? comments : []);
        if (req.method === 'POST' && url.pathname === '/repos/acme/shop/issues/7/comments' && body) {
          const c = { id: 100 + comments.length, body: body.body, html_url: 'https://github.com/acme/shop/pull/7#issuecomment-1' };
          comments.push(c);
          return reply(201, c);
        }
        const m = /^\/repos\/acme\/shop\/issues\/comments\/(\d+)$/.exec(url.pathname);
        const existing = m && comments.find((c) => c.id === Number(m[1]));
        if (req.method === 'PATCH' && existing && body) {
          existing.body = body.body;
          return reply(200, existing);
        }
        return reply(404, { message: 'Not Found' });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server?.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    requests = [];
    failWrites = undefined;
  });

  function event(options: { base?: string; headRepo?: string } = {}) {
    return {
      action: 'synchronize',
      number: 7,
      pull_request: {
        number: 7,
        base: { ref: 'main', sha: options.base ?? baseSha, repo: { full_name: 'acme/shop' } },
        head: { ref: 'feature', sha: headSha, repo: { full_name: options.headRepo ?? 'acme/shop' } },
      },
      sender: { login: 'octocat' },
    };
  }

  /** Runs the action script asynchronously (the mock API lives in this process). */
  async function runAction(inputs: Record<string, string>, options: { eventName?: string; payload?: unknown } = {}) {
    const n = ++runs;
    const files = { event: join(dir, `event-${n}.json`), output: join(dir, `output-${n}.txt`), summary: join(dir, `summary-${n}.md`) };
    writeFileSync(files.event, JSON.stringify(options.payload ?? event()));
    writeFileSync(files.output, '');
    writeFileSync(files.summary, '');
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(GITHUB_|RUNNER_|DBNEXT_|INPUT_)/i.test(k)) env[k] = v;
    Object.assign(env, {
      GITHUB_EVENT_NAME: options.eventName ?? 'pull_request',
      GITHUB_EVENT_PATH: files.event,
      GITHUB_OUTPUT: files.output,
      GITHUB_STEP_SUMMARY: files.summary,
      GITHUB_WORKSPACE: workspace,
      GITHUB_REPOSITORY: 'acme/shop',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_API_URL: apiUrl,
      GITHUB_RUN_ID: '42',
      GITHUB_SHA: headSha,
      GITHUB_ACTOR: 'octocat',
      RUNNER_TEMP: dir,
      DBNEXT_CLI: cli,
      // The defaults action.yml passes.
      DBNEXT_PATH: '.',
      DBNEXT_LINT: 'true',
      DBNEXT_FAIL_ON: 'error',
      DBNEXT_SARIF: 'dbnext.sarif',
      DBNEXT_PR_COMMENT: 'true',
      DBNEXT_DBMAP: '',
      DBNEXT_HTML: '',
      DBNEXT_TOKEN: 'ghs_test_token',
      ...inputs,
    });
    const { code, stdout, stderr } = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, [SCRIPT], { cwd: workspace, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (error, out, err) => {
        resolve({ code: error ? Number((error as { code?: unknown }).code ?? 1) : 0, stdout: out, stderr: err });
      });
    });
    const outputs = Object.fromEntries(
      readFileSync(files.output, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    return { code, stdout, stderr, outputs, summary: readFileSync(files.summary, 'utf8') };
  }

  it('lints, diffs the PR against its fetched base and posts one sticky comment', async () => {
    comments = [{ id: 1, body: 'Looks good to me' }];
    const r = await runAction({ DBNEXT_DBMAP: 'out/DBMAP.md', DBNEXT_HTML: 'out/map.html' });

    // Fails on the error finding, but only after writing everything else.
    expect(r.code, r.stdout + r.stderr).toBe(1);
    expect(r.stdout.trimEnd().split('\n').at(-1)).toBe('::error title=DBNext::Schema Doctor: 1 error, 1 warning, 2 infos (fail-on: error).');
    expect(r.stdout).toContain('Fetching the base commit');
    expect(r.outputs).toEqual({ findings: '4', errors: '1', warnings: '1', 'schema-changed': 'true', 'sarif-file': join(workspace, 'dbnext.sarif') });

    const sarif = JSON.parse(readFileSync(join(workspace, 'dbnext.sarif'), 'utf8')) as { version: string; runs: { results: { locations: { physicalLocation: { artifactLocation: { uri: string } } }[] }[] }[] };
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe('db/schema.sql');
    expect(readFileSync(join(workspace, 'out', 'DBMAP.md'), 'utf8')).toContain('erDiagram');
    expect(readFileSync(join(workspace, 'out', 'map.html'), 'utf8')).toContain(`https://github.com/acme/shop/blob/${headSha}`);

    // Job summary: findings table, then the diff with the migration.
    expect(r.summary).toContain('## DBNext Schema Doctor');
    expect(r.summary).toContain('| error | `db/schema.sql:2` | ON DELETE SET NULL on orders → accounts, but account_id is NOT NULL.');
    expect(r.summary).toContain('## DBNext schema changes');
    expect(r.summary).toContain('**1 table added, 2 tables changed, 2 columns added, 1 relation added, 1 relation changed**');
    expect(r.summary).toContain('<summary>Migration SQL (PostgreSQL)');
    expect(r.summary).toContain(`-- From: main (${baseSha.slice(0, 7)})`);
    expect(r.summary).toContain(`-- To:   feature (${headSha.slice(0, 7)})`);
    expect(r.summary).not.toContain(dir);

    // API: list, then create, with the token.
    expect(requests.map((q) => `${q.method} ${q.url}`)).toEqual(['GET /repos/acme/shop/issues/7/comments?per_page=100&page=1', 'POST /repos/acme/shop/issues/7/comments']);
    expect(requests.every((q) => q.auth === 'Bearer ghs_test_token')).toBe(true);
    expect(comments).toHaveLength(2);
    const body = comments[1].body;
    expect(body.split('\n')[0]).toBe(MARKER);
    expect(body).toContain(`Base \`main\` (${baseSha.slice(0, 7)}) → head \`feature\` (${headSha.slice(0, 7)})`);
    expect(body).toContain('#### Tables');
    expect(body).toContain('- accounts.email is added as NOT NULL without a default: this fails if accounts has rows.');
    expect(body).toMatch(/<details>[\s\S]*```sql\n-- DBNext migration \(up\), PostgreSQL[\s\S]*ALTER TABLE accounts ADD COLUMN email text NOT NULL;[\s\S]*```\n\n<\/details>/);
    expect(body).toContain('[Workflow run](https://github.com/acme/shop/actions/runs/42)');

    // The temporary worktree is gone and the token never reached the log.
    expect(git(workspace, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(r.stdout + r.stderr).not.toContain('ghs_test_token');
  });

  it('updates the same comment on the next run, and leaves it alone when nothing differs', async () => {
    const same = await runAction({ DBNEXT_FAIL_ON: 'never' });
    expect(same.code, same.stdout).toBe(0);
    expect(same.stdout).not.toContain('Fetching the base commit');
    expect(same.stdout).toContain('The schema diff comment is up to date');
    expect(requests.map((q) => q.method)).toEqual(['GET']);

    requests = [];
    const next = await runAction({ DBNEXT_FAIL_ON: 'never', GITHUB_RUN_ID: '43' });
    expect(next.code, next.stdout).toBe(0);
    expect(requests.map((q) => `${q.method} ${q.url}`)).toEqual(['GET /repos/acme/shop/issues/7/comments?per_page=100&page=1', 'PATCH /repos/acme/shop/issues/comments/101']);
    expect(comments).toHaveLength(2);
    expect(comments[1].body).toContain('[Workflow run](https://github.com/acme/shop/actions/runs/43)');
  });

  it('rewrites the comment when the schema changes are gone, and creates none otherwise', async () => {
    const same = event({ base: headSha });
    const r = await runAction({ DBNEXT_FAIL_ON: 'never' }, { payload: same });
    expect(r.code).toBe(0);
    expect(r.outputs['schema-changed']).toBe('false');
    expect(requests.map((q) => q.method)).toEqual(['GET', 'PATCH']);
    expect(comments[1].body).toContain('**No schema changes.** An earlier version of this comment listed changes');
    expect(comments[1].body).not.toContain('<details>');
    expect(r.summary).toContain('**No schema changes.**');

    comments = [];
    requests = [];
    await runAction({ DBNEXT_FAIL_ON: 'never' }, { payload: same });
    expect(requests.map((q) => q.method)).toEqual(['GET']);
    expect(comments).toHaveLength(0);
  });

  it('fork pull requests: no API calls, the diff goes to the job summary, the step does not fail on it', async () => {
    comments = [];
    const r = await runAction({ DBNEXT_FAIL_ON: 'never' }, { payload: event({ headRepo: 'someone/shop' }) });
    expect(r.code, r.stdout).toBe(0);
    expect(requests).toHaveLength(0);
    expect(r.stdout).toContain('::notice title=DBNext::This pull request comes from a fork, so the workflow token is read-only');
    expect(r.summary).toContain('**1 table added, 2 tables changed');
    expect(r.summary).toContain('_This pull request comes from a fork, so the workflow token is read-only: DBNext did not comment on it._');
    expect(r.outputs['schema-changed']).toBe('true');
  });

  it('never calls the API with pr-comment off, or outside pull requests', async () => {
    const off = await runAction({ DBNEXT_PR_COMMENT: 'false', DBNEXT_FAIL_ON: 'never' });
    expect(off.code).toBe(0);
    expect(off.outputs['schema-changed']).toBe('true');
    expect(off.summary).toContain('## DBNext schema changes');

    const push = await runAction({ DBNEXT_FAIL_ON: 'never' }, { eventName: 'push', payload: { ref: 'refs/heads/main' } });
    expect(push.code).toBe(0);
    expect(push.outputs['schema-changed']).toBe('false');
    expect(push.summary).toContain('## DBNext Schema Doctor');
    expect(push.summary).not.toContain('schema changes');
    expect(requests).toHaveLength(0);
  });

  it('turns API errors into a warning and keeps the lint result as the exit code', async () => {
    comments = [];
    failWrites = 403;
    const r = await runAction({ DBNEXT_FAIL_ON: 'never', DBNEXT_SARIF: '' });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('::warning title=DBNext::Could not write the PR comment: POST /repos/acme/shop/issues/7/comments failed: HTTP 403 Resource not accessible by integration.');
    expect(r.stdout).toContain('pull-requests: write');
    expect(r.summary).toContain('_DBNext could not write the PR comment');
    expect(r.outputs['sarif-file']).toBe('');

    const failing = await runAction({ DBNEXT_FAIL_ON: 'warning', DBNEXT_SARIF: '' });
    expect(failing.code).toBe(1);
  });

  it('reports bad inputs as errors but still writes the outputs', async () => {
    const bad = await runAction({ DBNEXT_FAIL_ON: 'sometimes' });
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain("::error title=DBNext::Input 'fail-on' must be one of error, warning, info, never");
    expect(bad.outputs).toMatchObject({ findings: '0', 'schema-changed': 'false', 'sarif-file': '' });

    const missing = await runAction({ DBNEXT_PATH: 'no/such/dir' });
    expect(missing.code).toBe(1);
    expect(missing.stdout).toContain("::error title=DBNext::Input 'path' is not a directory: 'no/such/dir'");
    expect(requests).toHaveLength(0);
  });

  it('never hands the token to child processes', async () => {
    const fake = join(dir, 'fake-cli.js');
    const dump = join(dir, 'child-env.json');
    writeFileSync(fake, `require('fs').writeFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env)); process.exit(3);\n`);
    const r = await runAction({ DBNEXT_CLI: fake, GITHUB_TOKEN: 'ghs_test_token', INPUT_TOKEN: 'ghs_test_token' });
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('::error title=DBNext::dbnext lint failed (exit code 3)');
    const childEnv = JSON.parse(readFileSync(dump, 'utf8')) as Record<string, string>;
    for (const key of ['DBNEXT_TOKEN', 'GITHUB_TOKEN', 'INPUT_TOKEN']) expect(childEnv).not.toHaveProperty(key);
    expect(JSON.stringify(childEnv)).not.toContain('ghs_test_token');
    expect(childEnv.GIT_TERMINAL_PROMPT).toBe('0');
    expect(requests).toHaveLength(0);
  });

  it('scans a sub-project and gives it its own comment marker', async () => {
    comments = [{ id: 5, body: `${MARKER}\nthe root project's comment` }];
    const r = await runAction({ DBNEXT_PATH: 'db', DBNEXT_FAIL_ON: 'never', DBNEXT_SARIF: '' });
    expect(r.code, r.stdout).toBe(0);
    expect(r.outputs['schema-changed']).toBe('true');
    expect(requests.map((q) => q.method)).toEqual(['GET', 'POST']);
    expect(comments).toHaveLength(2);
    expect(comments[0].body).toBe(`${MARKER}\nthe root project's comment`);
    expect(comments[1].body.split('\n')[0]).toBe('<!-- dbnext-schema-diff path=db -->');
    expect(comments[1].body).toContain('· path `db`');
  });
});
