import { describe, expect, it } from 'vitest';
import {
  ApiError,
  COMMENT_LIMIT,
  InputError,
  MARKER,
  apiBaseUrl,
  buildCommentBody,
  buildLintSummary,
  codeBlock,
  commentMarker,
  createApi,
  escapeData,
  findStickyComment,
  formatOutputs,
  lintCountsText,
  lintTextLines,
  migrationWarnings,
  normalizeProjectPath,
  parseBoolean,
  pullRequestInfo,
  readInputs,
  sourceLinkBase,
  splitDiffMarkdown,
  sqlDialectName,
  truncateAtLine,
  upsertStickyComment,
  workflowRunUrl,
  type FetchLike,
  type LintReport,
} from '../../../scripts/action/lib.mjs';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);

/** Trimmed copy of a real `pull_request` event payload. */
function prEvent(headRepo: string | null = 'acme/shop', extra: Record<string, unknown> = {}) {
  return {
    action: 'synchronize',
    number: 7,
    pull_request: {
      number: 7,
      base: { ref: 'main', sha: BASE_SHA, repo: { full_name: 'acme/shop', fork: false } },
      head: { ref: 'feature/orders', sha: HEAD_SHA, label: 'acme:feature/orders', repo: headRepo === null ? null : { full_name: headRepo, fork: headRepo !== 'acme/shop' } },
    },
    repository: { full_name: 'acme/shop' },
    sender: { login: 'octocat' },
    ...extra,
  };
}

describe('inputs', () => {
  it('reads defaults and values', () => {
    expect(readInputs({})).toEqual({ path: '.', lint: true, failOn: 'error', sarif: 'dbnext.sarif', prComment: true, dbmap: '', html: '', token: '' });
    expect(
      readInputs({
        DBNEXT_PATH: ' services/api ',
        DBNEXT_LINT: 'False',
        DBNEXT_FAIL_ON: 'WARNING',
        DBNEXT_SARIF: '',
        DBNEXT_PR_COMMENT: 'TRUE',
        DBNEXT_DBMAP: 'docs/DBMAP.md',
        DBNEXT_HTML: '_site/index.html',
        DBNEXT_TOKEN: 'ghs_x',
      }),
    ).toEqual({ path: 'services/api', lint: false, failOn: 'warning', sarif: '', prComment: true, dbmap: 'docs/DBMAP.md', html: '_site/index.html', token: 'ghs_x' });
  });

  it('rejects bad values with the input name', () => {
    expect(() => readInputs({ DBNEXT_FAIL_ON: 'sometimes' })).toThrow(InputError);
    expect(() => readInputs({ DBNEXT_FAIL_ON: 'sometimes' })).toThrow(/fail-on.*error, warning, info, never/);
    expect(() => readInputs({ DBNEXT_LINT: 'yes' })).toThrow(/'lint' must be true or false/);
    expect(parseBoolean('', 'x', false)).toBe(false);
    expect(parseBoolean(undefined, 'x', true)).toBe(true);
  });

  it('only sends the token over https (or http to this machine)', () => {
    expect(apiBaseUrl(undefined)).toBe('https://api.github.com');
    expect(apiBaseUrl('https://ghe.example.com/api/v3/')).toBe('https://ghe.example.com/api/v3');
    expect(apiBaseUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(() => apiBaseUrl('http://api.example.com')).toThrow(/https/);
    expect(() => apiBaseUrl('not a url')).toThrow(InputError);
  });
});

describe('pull request detection', () => {
  it('reads a same-repository pull request', () => {
    expect(pullRequestInfo('pull_request', prEvent())).toEqual({
      number: 7,
      repo: 'acme/shop',
      base: { ref: 'main', sha: BASE_SHA },
      head: { ref: 'feature/orders', sha: HEAD_SHA },
      fromFork: false,
      readOnlyToken: false,
    });
  });

  it('detects forks, deleted forks and Dependabot (read-only token)', () => {
    expect(pullRequestInfo('pull_request', prEvent('someone/shop'))).toMatchObject({ fromFork: true, readOnlyToken: true });
    expect(pullRequestInfo('pull_request', prEvent(null))).toMatchObject({ fromFork: true, readOnlyToken: true });
    expect(pullRequestInfo('pull_request', prEvent('ACME/Shop'))).toMatchObject({ fromFork: false, readOnlyToken: false });
    expect(pullRequestInfo('pull_request', prEvent('acme/shop', { sender: { login: 'dependabot[bot]' } }))).toMatchObject({ fromFork: false, readOnlyToken: true });
    expect(pullRequestInfo('pull_request', prEvent(), { actor: 'dependabot[bot]' })).toMatchObject({ readOnlyToken: true });
    // pull_request_target runs with the base repository's token, which can write.
    expect(pullRequestInfo('pull_request_target', prEvent('someone/shop'))).toMatchObject({ fromFork: true, readOnlyToken: false });
  });

  it('ignores other events and malformed payloads', () => {
    expect(pullRequestInfo('push', prEvent())).toBeUndefined();
    expect(pullRequestInfo('pull_request', {})).toBeUndefined();
    expect(pullRequestInfo('pull_request', null)).toBeUndefined();
    expect(pullRequestInfo('pull_request', { pull_request: { number: '7', base: { sha: BASE_SHA } } })).toBeUndefined();
    // Falls back to GITHUB_REPOSITORY when the payload has no base repository.
    const noRepo = { pull_request: { number: 3, base: { sha: BASE_SHA }, head: { sha: HEAD_SHA, repo: { full_name: 'acme/shop' } } } };
    expect(pullRequestInfo('pull_request', noRepo, { repository: 'acme/shop' })).toMatchObject({ repo: 'acme/shop', fromFork: false });
  });
});

describe('markers, paths and links', () => {
  it('normalizes project paths and gives each one its own marker', () => {
    for (const p of ['.', './', '', '.\\']) expect(normalizeProjectPath(p)).toBe('.');
    expect(normalizeProjectPath('services\\api\\')).toBe('services/api');
    expect(normalizeProjectPath('./services/./api')).toBe('services/api');
    expect(commentMarker('.')).toBe(MARKER);
    expect(commentMarker('./services/api/')).toBe('<!-- dbnext-schema-diff path=services/api -->');
    expect(commentMarker('services/api')).not.toContain(MARKER);
    expect(commentMarker('a-->b<c')).toBe('<!-- dbnext-schema-diff path=a-_b_c -->');
  });

  it('links the HTML map to the project folder at the commit', () => {
    expect(sourceLinkBase({ repo: 'acme/shop', sha: HEAD_SHA, path: '.' })).toBe(`https://github.com/acme/shop/blob/${HEAD_SHA}`);
    expect(sourceLinkBase({ serverUrl: 'https://ghe.example.com/', repo: 'acme/shop', sha: HEAD_SHA, path: 'apps/my api' })).toBe(
      `https://ghe.example.com/acme/shop/blob/${HEAD_SHA}/apps/my%20api`,
    );
    expect(sourceLinkBase({ repo: 'acme/shop', sha: 'main', path: '.' })).toBeUndefined();
    expect(sourceLinkBase({ repo: 'acme/shop', sha: HEAD_SHA, path: undefined })).toBeUndefined();
    expect(sourceLinkBase({ repo: 'acme/shop', sha: HEAD_SHA, path: '../elsewhere' })).toBeUndefined();
    expect(sourceLinkBase({ repo: 'not a repo', sha: HEAD_SHA, path: '.' })).toBeUndefined();
  });

  it('links to the workflow run', () => {
    expect(workflowRunUrl({ GITHUB_REPOSITORY: 'acme/shop', GITHUB_RUN_ID: '42' })).toBe('https://github.com/acme/shop/actions/runs/42');
    expect(workflowRunUrl({ GITHUB_SERVER_URL: 'https://ghe.example.com', GITHUB_REPOSITORY: 'acme/shop', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2' })).toBe(
      'https://ghe.example.com/acme/shop/actions/runs/42/attempts/2',
    );
    expect(workflowRunUrl({ GITHUB_REPOSITORY: 'acme/shop' })).toBe('');
  });
});

describe('markdown helpers', () => {
  it('fences code that contains backticks', () => {
    expect(codeBlock('SELECT 1;\n', 'sql')).toBe('```sql\nSELECT 1;\n```');
    expect(codeBlock('a ```` b')).toBe('`````\na ```` b\n`````');
  });

  it('truncates at a line break and counts what was left out', () => {
    expect(truncateAtLine('short', 10)).toEqual({ text: 'short', omitted: 0 });
    expect(truncateAtLine('line 1\nline 2\nline 3\n', 10)).toEqual({ text: 'line 1', omitted: 2 });
    expect(truncateAtLine('x'.repeat(50), 10).text).toBe('x'.repeat(10));
    // Never splits a surrogate pair.
    const cut = truncateAtLine('😀'.repeat(20), 9).text;
    expect(cut).toBe('😀'.repeat(4));
  });

  it('splits the CLI diff into summary and body', () => {
    const md = '# Schema changes: /tmp/x/base -> /work/repo\n\n**1 table added**\n\n## Added\n\n### Tables\n\n#### items\n\n- + `id` `int`\n';
    expect(splitDiffMarkdown(md)).toEqual({ summary: '1 table added', body: '### Added\n\n#### Tables\n\n##### items\n\n- + `id` `int`' });
    expect(splitDiffMarkdown('# Schema changes: a -> b\r\n\r\n**No schema changes**\r\n')).toEqual({ summary: 'No schema changes', body: '' });
  });

  it('reads the dialect and warnings of a migration', () => {
    expect(sqlDialectName('-- DBNext migration (up), PostgreSQL\n-- From: a\n')).toBe('PostgreSQL');
    expect(sqlDialectName('BEGIN;')).toBe('');
    expect(migrationWarnings('dbnext diff: warning: a is NOT NULL\nother\ndbnext diff: warning: b\n')).toEqual(['a is NOT NULL', 'b']);
  });

  it('escapes workflow command data and writes outputs', () => {
    expect(escapeData('50% done\r\nnext')).toBe('50%25 done%0D%0Anext');
    expect(formatOutputs({ a: 1, b: 'x y', c: true })).toBe('a=1\nb=x y\nc=true\n');
    expect(formatOutputs({ m: 'one\ntwo' }, 'EOF_1')).toBe('m<<EOF_1\none\ntwo\nEOF_1\n');
  });
});

describe('comment body', () => {
  const base = { ref: 'main', sha: BASE_SHA };
  const head = { ref: 'feature/orders', sha: HEAD_SHA };
  const diff = '### Added\n\n#### Tables\n\n##### items\n\n- + `id` `serial`';
  const sql = '-- DBNext migration (up), PostgreSQL\nBEGIN;\nCREATE TABLE items (id serial PRIMARY KEY);\nCOMMIT;\n';
  const runUrl = 'https://github.com/acme/shop/actions/runs/42';

  it('puts the marker first and the SQL in a collapsible block', () => {
    const body = buildCommentBody({ base, head, path: '.', changed: true, summary: '1 table added', diff, sql, sqlDialect: 'PostgreSQL', warnings: ['items has no index'], runUrl });
    expect(body.split('\n')[0]).toBe(MARKER);
    expect(body).toContain('## DBNext schema changes');
    expect(body).toContain('Base `main` (aaaaaaa) → head `feature/orders` (bbbbbbb)');
    expect(body).toContain('**1 table added**');
    expect(body).toContain('##### items');
    expect(body).toContain('- items has no index');
    expect(body).toMatch(/<details>\n<summary>Migration SQL \(PostgreSQL\)[^\n]*<\/summary>\n\n```sql\n-- DBNext migration[\s\S]*COMMIT;\n```\n\n<\/details>/);
    expect(body).toContain(`[Workflow run](${runUrl})`);
    expect(body).not.toContain('path `');
    expect(buildCommentBody({ base, head, path: 'services/api', changed: true, diff, marker: commentMarker('services/api') })).toContain('· path `services/api`');
  });

  it('says when nothing changed', () => {
    const body = buildCommentBody({ base, head, changed: false, unchangedNote: 'Earlier changes were reverted.' });
    expect(body.startsWith(`${MARKER}\n`)).toBe(true);
    expect(body).toContain('**No schema changes.** Earlier changes were reverted.');
    expect(body).not.toContain('<details>');
    expect(buildCommentBody({ base, head, changed: false, marker: '' }).startsWith('## DBNext schema changes')).toBe(true);
  });

  const hugeSql = (lines: number) => ['-- DBNext migration (up), PostgreSQL', ...Array.from({ length: lines }, (_, i) => `ALTER TABLE t${i} ADD COLUMN c${i} integer NOT NULL DEFAULT 0;`)].join('\n');
  const hugeDiff = (tables: number) => Array.from({ length: tables }, (_, i) => `##### table_${i}\n\n- + \`column_${i}\` \`varchar(255)\``).join('\n\n');

  it('shortens the SQL first to stay under 65,536 characters', () => {
    const body = buildCommentBody({ base, head, changed: true, summary: 'many', diff, sql: hugeSql(5000), sqlDialect: 'PostgreSQL', runUrl });
    expect(body.length).toBeLessThanOrEqual(COMMENT_LIMIT);
    expect(body.length).toBeGreaterThan(COMMENT_LIMIT - 2000);
    expect(body).toContain('##### items');
    expect(body).toMatch(/-- … \d+ more lines: see the workflow run summary for the full script\.\n```\n\n<\/details>/);
  });

  it('words the cuts for the job summary when it renders that', () => {
    const body = buildCommentBody({ base, head, changed: true, diff: hugeDiff(4000), sql: hugeSql(5000), marker: '', medium: 'the job summary', seeAlso: '`dbnext diff` run locally', limit: 50000 });
    expect(body.length).toBeLessThanOrEqual(50000);
    expect(body).toContain('Migration SQL left out: too long for the job summary.');
    expect(body).toMatch(/_… \d+ more lines not shown: see `dbnext diff` run locally\._/);
    expect(body).not.toContain('this comment');
  });

  it('drops the SQL, then shortens the diff, for very large changes', () => {
    const body = buildCommentBody({ base, head, changed: true, summary: 'many', diff: hugeDiff(4000), sql: hugeSql(5000), sqlDialect: 'PostgreSQL', runUrl });
    expect(body.length).toBeLessThanOrEqual(COMMENT_LIMIT);
    expect(body.startsWith(MARKER)).toBe(true);
    expect(body).not.toContain('<details>');
    expect(body).toContain('Migration SQL (PostgreSQL) left out: too long for this comment.');
    expect(body).toMatch(/_… \d+ more lines not shown: see the \[workflow run\]\(https:[^)]+\) summary\._/);
    expect(body.trimEnd().endsWith('</sub>')).toBe(true);
  });

  it('never exceeds the limit, whatever the sizes and characters', () => {
    for (const limit of [3000, 20000, COMMENT_LIMIT]) {
      for (const [d, s] of [
        [hugeDiff(10), hugeSql(10)],
        [hugeDiff(10), hugeSql(3000)],
        [hugeDiff(3000), ''],
        ['😀'.repeat(40000), '`'.repeat(70000)],
        ['x'.repeat(200000), ''],
      ]) {
        const body = buildCommentBody({ base, head, changed: true, summary: 's', diff: d, sql: s, runUrl, limit });
        expect(body.length).toBeLessThanOrEqual(limit);
        expect(body.startsWith(MARKER)).toBe(true);
      }
    }
  });
});

describe('lint summary', () => {
  const report: LintReport = {
    tool: 'dbnext',
    summary: { error: 1, warning: 1, info: 1 },
    findings: [
      { rule: 'fk-not-indexed', severity: 'info', message: 'Foreign key a.b_id has no index.', ref: { file: 'db/schema.sql', line: 3 } },
      { rule: 'money-float', severity: 'warning', message: 'price | total looks like money', hint: 'Use numeric.', ref: { file: 'db/schema.sql', line: 2 } },
      { rule: 'set-null-on-required', severity: 'error', message: 'ON DELETE SET NULL\non a NOT NULL column.' },
    ],
  };

  it('counts like the CLI', () => {
    expect(lintCountsText(report.summary)).toBe('1 error, 1 warning, 1 info');
    expect(lintCountsText({ error: 0, warning: 2, info: 3 })).toBe('0 errors, 2 warnings, 3 infos');
    expect(lintCountsText({ error: 0, warning: 0, info: 0 })).toBe('no problems');
    expect(lintTextLines(report)[1]).toBe('db/schema.sql:2: warning: price | total looks like money [money-float]');
  });

  it('builds a findings table, most severe first', () => {
    const md = buildLintSummary(report, { failOn: 'error', failed: true });
    expect(md).toContain('**1 error, 1 warning, 1 info** · fails the step (fail-on: error)');
    const rows = md.split('\n').filter((l) => /^\| (error|warning|info) /.test(l));
    expect(rows.map((r) => r.split(' | ')[0])).toEqual(['| error', '| warning', '| info']);
    expect(rows[0]).toContain('ON DELETE SET NULL on a NOT NULL column.');
    expect(rows[1]).toContain('price \\| total looks like money<br><sub>Use numeric.</sub>');
    expect(rows[1]).toContain('`db/schema.sql:2`');
    expect(buildLintSummary(report, { failOn: 'never', failed: false })).not.toContain('fail-on');
    const capped = buildLintSummary(report, { failOn: 'warning', failed: true, maxRows: 1, sarifFile: '/w/dbnext.sarif' });
    expect(capped).toContain('_… and 2 more (all are in the SARIF report)._');
    expect(buildLintSummary({ summary: { error: 0, warning: 0, info: 0 }, findings: [] }, { failOn: 'error', failed: false })).toContain('**no problems** · passes (fail-on: error)');
  });
});

describe('sticky comment over the REST API', () => {
  interface Call {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: unknown;
  }

  /** A fetch double serving `comments` for PR #7 of acme/shop. */
  function mockGitHub(comments: { id: number; body: string }[], options: { failWith?: number } = {}) {
    const calls: Call[] = [];
    const fetch: FetchLike = async (url, init) => {
      const body = init.body === undefined ? undefined : JSON.parse(init.body);
      calls.push({ url, method: init.method, headers: init.headers, body });
      const reply = (status: number, json: unknown) => ({ ok: status < 300, status, text: async () => JSON.stringify(json) });
      if (options.failWith && init.method !== 'GET') return reply(options.failWith, { message: 'Resource not accessible by integration' });
      const u = new URL(url);
      if (init.method === 'GET' && u.pathname === '/repos/acme/shop/issues/7/comments') {
        const page = Number(u.searchParams.get('page'));
        const size = Number(u.searchParams.get('per_page'));
        return reply(200, comments.slice((page - 1) * size, page * size));
      }
      if (init.method === 'POST' && u.pathname === '/repos/acme/shop/issues/7/comments') {
        const c = { id: 1000 + comments.length, body: (body as { body: string }).body, html_url: 'https://github.com/acme/shop/pull/7#c' };
        comments.push(c);
        return reply(201, c);
      }
      const m = /^\/repos\/acme\/shop\/issues\/comments\/(\d+)$/.exec(u.pathname);
      if (init.method === 'PATCH' && m) {
        const c = comments.find((x) => x.id === Number(m[1]));
        if (!c) return reply(404, { message: 'Not Found' });
        c.body = (body as { body: string }).body;
        return reply(200, { ...c, html_url: `https://github.com/acme/shop/pull/7#issuecomment-${c.id}` });
      }
      return reply(404, { message: 'Not Found' });
    };
    return { calls, fetch, request: createApi({ apiUrl: 'https://api.github.com', token: 'ghs_secret', fetch }) };
  }

  const target = { repo: 'acme/shop', number: 7, marker: MARKER };
  const others = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, body: `comment ${i + 1}` }));

  it('creates the comment when there is none, with the token and API version headers', async () => {
    const comments = others(3);
    const gh = mockGitHub(comments);
    const result = await upsertStickyComment(gh.request, { ...target, body: `${MARKER}\nnew`, changed: true });
    expect(result).toMatchObject({ action: 'created', id: 1003 });
    expect(gh.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET https://api.github.com/repos/acme/shop/issues/7/comments?per_page=100&page=1',
      'POST https://api.github.com/repos/acme/shop/issues/7/comments',
    ]);
    expect(gh.calls[1].headers).toMatchObject({ Authorization: 'Bearer ghs_secret', 'X-GitHub-Api-Version': '2022-11-28', Accept: 'application/vnd.github+json' });
    expect(gh.calls[1].body).toEqual({ body: `${MARKER}\nnew` });
    expect(comments).toHaveLength(4);
  });

  it('finds the comment on a later page and updates it in place', async () => {
    const comments = [...others(150), { id: 500, body: `${MARKER}\nold` }];
    const gh = mockGitHub(comments);
    expect(await findStickyComment(gh.request, target)).toMatchObject({ id: 500 });
    const result = await upsertStickyComment(gh.request, { ...target, body: `${MARKER}\nnew`, changed: true });
    expect(result).toMatchObject({ action: 'updated', id: 500 });
    expect(gh.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.url}`)).toEqual(['PATCH https://api.github.com/repos/acme/shop/issues/comments/500']);
    expect(comments.at(-1)?.body).toBe(`${MARKER}\nnew`);
    expect(comments).toHaveLength(151);
  });

  it('leaves an identical comment alone and keeps markers of other paths apart', async () => {
    const other = commentMarker('services/api');
    const gh = mockGitHub([{ id: 1, body: `${other}\nother project` }, { id: 2, body: `${MARKER}\nsame` }]);
    expect(await upsertStickyComment(gh.request, { ...target, body: `${MARKER}\nsame`, changed: true })).toMatchObject({ action: 'unchanged', id: 2 });
    expect(await upsertStickyComment(gh.request, { ...target, marker: other, body: `${other}\nupdated`, changed: true })).toMatchObject({ action: 'updated', id: 1 });
  });

  it('without schema changes: updates an existing comment, creates none', async () => {
    const none = mockGitHub(others(2));
    expect(await upsertStickyComment(none.request, { ...target, body: `${MARKER}\nNo schema changes`, changed: false })).toEqual({ action: 'none' });
    expect(none.calls.every((c) => c.method === 'GET')).toBe(true);

    const comments = [{ id: 9, body: `${MARKER}\n2 tables added` }];
    const existing = mockGitHub(comments);
    expect(await upsertStickyComment(existing.request, { ...target, body: `${MARKER}\nNo schema changes`, changed: false })).toMatchObject({ action: 'updated', id: 9 });
    expect(comments[0].body).toContain('No schema changes');
  });

  it('reports API errors with their status', async () => {
    const gh = mockGitHub([], { failWith: 403 });
    const error = await upsertStickyComment(gh.request, { ...target, body: 'x', changed: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 403 });
    expect((error as Error).message).toBe('POST /repos/acme/shop/issues/7/comments failed: HTTP 403 Resource not accessible by integration');
  });

  it('refuses bad targets before calling the API', async () => {
    const gh = mockGitHub([]);
    await expect(upsertStickyComment(gh.request, { ...target, repo: '../x', body: 'x', changed: true })).rejects.toThrow(InputError);
    await expect(upsertStickyComment(gh.request, { ...target, number: 0, body: 'x', changed: true })).rejects.toThrow(InputError);
    expect(gh.calls).toHaveLength(0);
    expect(() => createApi({ apiUrl: 'http://api.example.com', token: 't', fetch: gh.fetch })).toThrow(/https/);
  });
});
