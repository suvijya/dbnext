/**
 * Pure parts of the DBNext GitHub Action (action.yml -> run.mjs): input parsing, pull request
 * detection, the Markdown for the job summary and the sticky PR comment, and the few GitHub REST
 * calls that keep that comment up to date. Plain ESM with only Node built-ins and the global fetch,
 * so the action needs nothing installed beyond DBNext's own build. Types: lib.d.mts.
 */

import { posix } from 'node:path';

/** GitHub rejects issue comments longer than this. */
export const COMMENT_LIMIT = 65536;
/** `$GITHUB_STEP_SUMMARY` accepts up to 1 MiB per step; leave room for the lint table. */
export const SUMMARY_DIFF_LIMIT = 900 * 1024;
export const FAIL_ON = /** @type {const} */ (['error', 'warning', 'info', 'never']);
/** Hidden marker that identifies the sticky comment (one per project path). */
export const MARKER = '<!-- dbnext-schema-diff -->';
const PROJECT_URL = 'https://github.com/suvijya/dbnext';

export class InputError extends Error {}

export class ApiError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ── Inputs ────────────────────────────────────────────────────────────────────────────────────────

/**
 * `true` / `false` in any case, like GitHub's own boolean inputs (action.yml compares
 * `inputs.pr-comment == 'true'`, which ignores case too); empty means `fallback`.
 */
export function parseBoolean(value, name, fallback) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return fallback;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new InputError(`Input '${name}' must be true or false, got '${value}'.`);
}

/** The action inputs, passed by action.yml as DBNEXT_* environment variables. */
export function readInputs(env) {
  const str = (/** @type {string} */ key) => String(env[key] ?? '').trim();
  const failOn = (str('DBNEXT_FAIL_ON') || 'error').toLowerCase();
  if (!FAIL_ON.includes(/** @type {any} */ (failOn))) {
    throw new InputError(`Input 'fail-on' must be one of ${FAIL_ON.join(', ')}, got '${env.DBNEXT_FAIL_ON}'.`);
  }
  return {
    path: str('DBNEXT_PATH') || '.',
    lint: parseBoolean(env.DBNEXT_LINT, 'lint', true),
    failOn: /** @type {(typeof FAIL_ON)[number]} */ (failOn),
    // Unset means the default; an empty value turns the SARIF report off.
    sarif: env.DBNEXT_SARIF === undefined ? 'dbnext.sarif' : str('DBNEXT_SARIF'),
    prComment: parseBoolean(env.DBNEXT_PR_COMMENT, 'pr-comment', true),
    dbmap: str('DBNEXT_DBMAP'),
    html: str('DBNEXT_HTML'),
    token: str('DBNEXT_TOKEN'),
  };
}

/**
 * REST base URL (`GITHUB_API_URL`, set by the runner; GitHub Enterprise Server too). The token is
 * only ever sent over https, or plain http to the local machine (tests).
 */
export function apiBaseUrl(value) {
  const raw = String(value || 'https://api.github.com').trim().replace(/\/+$/, '');
  /** @type {URL} */
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new InputError(`GITHUB_API_URL is not a URL: '${raw}'.`);
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new InputError(`GITHUB_API_URL must be an https URL, got '${raw}': the token is never sent over plain http.`);
  }
  if (url.search || url.hash) throw new InputError(`GITHUB_API_URL must not have a query or fragment: '${raw}'.`);
  return raw;
}

/** `owner/name`: owners have no dots, names are not `.` or `..` (safe inside a URL path). */
const REPO = /^[\w-]+\/(?!\.\.?$)[\w.-]+$/;

/**
 * The pull request this run is for, or undefined. `readOnlyToken` is true where GitHub hands the
 * workflow a read-only token: `pull_request` runs for forks and for Dependabot.
 */
export function pullRequestInfo(eventName, event, options = {}) {
  if (eventName !== 'pull_request' && eventName !== 'pull_request_target') return undefined;
  const pr = event && typeof event === 'object' ? event.pull_request : undefined;
  if (!pr || typeof pr !== 'object' || typeof pr.number !== 'number' || typeof pr.base?.sha !== 'string') return undefined;
  const baseRepo = typeof pr.base.repo?.full_name === 'string' ? pr.base.repo.full_name : '';
  const headRepo = typeof pr.head?.repo?.full_name === 'string' ? pr.head.repo.full_name : '';
  const repo = REPO.test(baseRepo) ? baseRepo : REPO.test(options.repository ?? '') ? String(options.repository) : '';
  // A deleted fork has no head repo.
  const fromFork = !headRepo || headRepo.toLowerCase() !== (baseRepo || repo).toLowerCase();
  const actor = String(options.actor ?? event.sender?.login ?? '');
  return {
    number: pr.number,
    repo,
    base: { ref: String(pr.base.ref ?? ''), sha: pr.base.sha },
    head: { ref: String(pr.head?.ref ?? ''), sha: String(pr.head?.sha ?? '') },
    fromFork,
    readOnlyToken: eventName === 'pull_request' && (fromFork || actor === 'dependabot[bot]'),
  };
}

/** `services/api` style path relative to the repository root; `.` for the root itself. */
export function normalizeProjectPath(path) {
  const p = posix.normalize(String(path || '.').replace(/\\/g, '/')).replace(/\/+$/, '');
  return p === '' || p === './' ? '.' : p;
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;
const SERVER = /^https?:\/\/[^/?#\s"'<>`\\]+$/i;

/**
 * `--source-link-base` for the HTML map ("Go to definition" opens the file on GitHub at `sha`), or
 * undefined when something is missing. `path` is the project folder relative to the repository root.
 */
export function sourceLinkBase({ serverUrl, repo, sha, path }) {
  const server = String(serverUrl || 'https://github.com').replace(/\/+$/, '');
  if (path === undefined || !SERVER.test(server) || !REPO.test(String(repo ?? '')) || !SHA.test(String(sha ?? ''))) return undefined;
  const p = normalizeProjectPath(path);
  if (p.startsWith('/') || p.split('/').includes('..')) return undefined;
  const sub = p === '.' ? '' : `/${p.split('/').map(encodeURIComponent).join('/')}`;
  return `${server}/${repo}/blob/${sha}${sub}`;
}

/** Link to the current workflow run (its page shows the job summary), or ''. */
export function workflowRunUrl(env) {
  const server = String(env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  const repo = String(env.GITHUB_REPOSITORY ?? '');
  const id = String(env.GITHUB_RUN_ID ?? '');
  if (!SERVER.test(server) || !REPO.test(repo) || !/^\d+$/.test(id)) return '';
  const attempt = /^\d+$/.test(String(env.GITHUB_RUN_ATTEMPT ?? '')) && Number(env.GITHUB_RUN_ATTEMPT) > 1 ? `/attempts/${env.GITHUB_RUN_ATTEMPT}` : '';
  return `${server}/${repo}/actions/runs/${id}${attempt}`;
}

/** The hidden marker for a project path, so several `path`s in one repository get one comment each. */
export function commentMarker(projectPath) {
  const p = normalizeProjectPath(projectPath);
  if (p === '.') return MARKER;
  // Keep the HTML comment well formed whatever the path contains.
  return `<!-- dbnext-schema-diff path=${p.replace(/-{2,}/g, '-').replace(/[<>]/g, '_')} -->`;
}

// ── Markdown ──────────────────────────────────────────────────────────────────────────────────────

/** Workflow command escaping (`::warning::…`). */
export function escapeData(text) {
  return String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/** A fenced code block whose fence is longer than any backtick run inside `text`. */
export function codeBlock(text, lang = '') {
  let longest = 0;
  for (const m of String(text).matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${String(text).replace(/\s+$/, '')}\n${fence}`;
}

/**
 * Cuts `text` to at most `max` characters at a line break (or mid-line when a single line is
 * longer), never inside a surrogate pair. `omitted` counts the dropped non-empty lines.
 */
export function truncateAtLine(text, max) {
  if (text.length <= max) return { text, omitted: 0 };
  let cut = text.lastIndexOf('\n', Math.max(0, max));
  if (cut <= 0) cut = Math.max(0, max);
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;
  const omitted = text.slice(cut).split('\n').filter((l) => l.trim()).length;
  return { text: text.slice(0, cut).replace(/\s+$/, ''), omitted };
}

/**
 * Splits `dbnext diff --format md` output into its one-line summary and the body, dropping the
 * `# Schema changes: <dirA> -> <dirB>` title (it names temporary folders) and demoting the other
 * headings one level so they sit under the comment's own title.
 */
export function splitDiffMarkdown(markdown) {
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  if (lines[0]?.startsWith('# ')) i++;
  while (i < lines.length && !lines[i].trim()) i++;
  let summary = '';
  const m = /^\*\*(.+)\*\*\s*$/.exec(lines[i] ?? '');
  if (m) {
    summary = m[1];
    i++;
  }
  const body = lines
    .slice(i)
    .map((l) => (/^#{1,5} /.test(l) ? `#${l}` : l))
    .join('\n')
    .trim();
  return { summary, body };
}

/** `PostgreSQL` from the migration header (`-- DBNext migration (up), PostgreSQL`), or ''. */
export function sqlDialectName(sql) {
  const m = /^-- DBNext migration \(up\), (.+)$/m.exec(String(sql));
  return m ? m[1].trim() : '';
}

/** `dbnext diff: warning: …` lines from the CLI's stderr. */
export function migrationWarnings(stderr) {
  const out = [];
  for (const line of String(stderr).split(/\r?\n/)) {
    const m = /^dbnext diff: warning: (.+)$/.exec(line.trim());
    if (m) out.push(m[1]);
  }
  return out;
}

const shortSha = (sha) => (/^[0-9a-f]{7,40}$/i.test(sha ?? '') ? sha.slice(0, 7) : '');
const code = (text) => `\`${String(text).replace(/`/g, "'")}\``;

function compareLine(base, head, projectPath) {
  const side = (/** @type {{ ref?: string, sha?: string }} */ s, /** @type {string} */ fallback) => {
    const sha = shortSha(s?.sha);
    const ref = s?.ref ? code(s.ref) : fallback;
    return sha ? `${ref} (${sha})` : ref;
  };
  const p = normalizeProjectPath(projectPath);
  return `Base ${side(base, 'base')} → head ${side(head, 'head')}${p === '.' ? '' : ` · path ${code(p)}`}`;
}

/**
 * Markdown for the sticky PR comment (and, with `marker: ''` and a larger `limit`, for the job
 * summary). When it would exceed `limit` the migration SQL is shortened first, then left out, then
 * the diff itself is shortened; every cut says so and points to the workflow run.
 *
 * @param {import('./lib.d.mts').CommentOptions} o
 */
export function buildCommentBody(o) {
  const limit = o.limit ?? COMMENT_LIMIT;
  const marker = o.marker ?? MARKER;
  const runLink = o.runUrl ? ` [Workflow run](${o.runUrl}).` : '';
  const head = [...(marker ? [marker] : []), `## ${o.title ?? 'DBNext schema changes'}`, '', compareLine(o.base, o.head, o.path ?? '.'), ''];
  const footer = ['', `<sub>Generated by [DBNext](${PROJECT_URL}) from the code at both commits; no database was contacted.${runLink}</sub>`];
  const finish = (/** @type {string[]} */ lines) => {
    const text = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
    return text.length <= limit ? text : `${truncateAtLine(text, Math.max(0, limit - 1)).text}\n`;
  };
  if (!o.changed) {
    return finish([...head, `**No schema changes.**${o.unchangedNote ? ` ${o.unchangedNote}` : ''}`, ...footer]);
  }

  // Where the cut parts can be read in full.
  const medium = o.medium ?? 'this comment';
  const where = o.seeAlso ?? (o.runUrl ? `the [workflow run](${o.runUrl}) summary` : 'the workflow run summary');
  const wherePlain = where.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/`/g, '');
  const warnings = o.warnings ?? [];
  const warningLines = warnings.length
    ? ['', '**Migration warnings**', '', ...warnings.slice(0, 20).map((w) => `- ${w}`), ...(warnings.length > 20 ? [`- … and ${warnings.length - 20} more`] : []), '']
    : [];
  const summary = o.summary ? [`**${o.summary}**`, ''] : [];
  const sqlTitle = `Migration SQL${o.sqlDialect ? ` (${o.sqlDialect})` : ''}`;
  const render = (/** @type {string} */ diff, /** @type {string} */ sql, /** @type {string[]} */ notes = []) => {
    const details = sql
      ? ['', '<details>', `<summary>${sqlTitle}: review before running; DBNext never runs it</summary>`, '', codeBlock(sql, 'sql'), '', '</details>']
      : [];
    return [...head, ...summary, diff, ...warningLines, ...details, ...notes.map((n) => `\n${n}`), ...footer].join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  };

  const diff = String(o.diff ?? '').trim();
  const sql = String(o.sql ?? '').trim();
  let text = render(diff, sql);
  if (text.length <= limit) return text;

  // 1. Shorten, then drop, the SQL.
  if (sql) {
    const sqlNote = `_${sqlTitle} is too long for ${medium}: see ${where}._`;
    const withoutSql = render(diff, '', [sqlNote]);
    if (withoutSql.length <= limit) {
      const room = limit - render(diff, ' ').length - 200 - wherePlain.length;
      if (room >= 1000) {
        const cut = truncateAtLine(sql, room);
        text = render(diff, `${cut.text}\n-- … ${cut.omitted} more lines: see ${wherePlain} for the full script.`);
        if (text.length <= limit) return text;
      }
      return withoutSql;
    }
  }
  // 2. Shorten the diff (without SQL).
  const notes = sql ? [`_${sqlTitle} left out: too long for ${medium}._`] : [];
  const room = limit - render('', '', notes).length - 200 - where.length;
  const cut = truncateAtLine(diff, Math.max(0, room));
  return finish([render(`${cut.text}\n\n_… ${cut.omitted} more lines not shown: see ${where}._`, '', notes).trimEnd()]);
}

/** `1 error, 2 warnings, 0 infos` (the CLI's wording), or `no problems`. */
export function lintCountsText(summary) {
  const n = (/** @type {unknown} */ v) => (typeof v === 'number' && v > 0 ? v : 0);
  const e = n(summary?.error);
  const w = n(summary?.warning);
  const i = n(summary?.info);
  if (!e && !w && !i) return 'no problems';
  const p = (/** @type {number} */ c, /** @type {string} */ one, /** @type {string} */ many) => `${c} ${c === 1 ? one : many}`;
  return [p(e, 'error', 'errors'), p(w, 'warning', 'warnings'), p(i, 'info', 'infos')].join(', ');
}

const SEVERITY_RANK = { error: 3, warning: 2, info: 1 };
const cell = (text) => String(text ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');

/** One `path:line: severity: message [rule]` line per finding (same as `dbnext lint --format text`). */
export function lintTextLines(report) {
  return (report?.findings ?? []).map((f) => `${f.ref ? `${f.ref.file}:${f.ref.line}: ` : ''}${f.severity}: ${f.message} [${f.rule}]`);
}

/**
 * Job summary section for a `dbnext lint --format json` report: counts, whether the step fails,
 * and a table of findings (most severe first, at most `maxRows`).
 */
export function buildLintSummary(report, options) {
  const findings = [...(report?.findings ?? [])].sort((a, b) => (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0));
  const maxRows = options.maxRows ?? 200;
  const verdict = options.failed ? ` · fails the step (fail-on: ${options.failOn})` : options.failOn === 'never' ? '' : ` · passes (fail-on: ${options.failOn})`;
  const lines = ['## DBNext Schema Doctor', '', `**${lintCountsText(report?.summary)}**${verdict}`, ''];
  if (findings.length) {
    lines.push('| Severity | Where | Finding | Rule |', '| --- | --- | --- | --- |');
    for (const f of findings.slice(0, maxRows)) {
      const where = f.ref ? code(`${f.ref.file}:${f.ref.line}`) : '';
      lines.push(`| ${cell(f.severity)} | ${where} | ${cell(f.message)}${f.hint ? `<br><sub>${cell(f.hint)}</sub>` : ''} | ${code(f.rule)} |`);
    }
    if (findings.length > maxRows) lines.push('', `_… and ${findings.length - maxRows} more${options.sarifFile ? ' (all are in the SARIF report)' : ''}._`);
    lines.push('');
  }
  return lines.join('\n');
}

// ── GitHub REST API ───────────────────────────────────────────────────────────────────────────────

/**
 * A minimal REST client bound to one token. Only used for the sticky comment, and only when
 * `pr-comment` is on.
 */
export function createApi({ apiUrl, token, fetch: fetchImpl = globalThis.fetch }) {
  const base = apiBaseUrl(apiUrl);
  return async function request(method, path, body) {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'dbnext-action',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = '';
      try {
        message = String(JSON.parse(text).message ?? '');
      } catch {
        message = text.slice(0, 200);
      }
      throw new ApiError(res.status, `${method} ${path.replace(/\?.*$/, '')} failed: HTTP ${res.status}${message ? ` ${message}` : ''}`);
    }
    return text ? JSON.parse(text) : undefined;
  };
}

/** The first comment on the issue / PR whose body contains `marker` (pages through all comments). */
export async function findStickyComment(request, { repo, number, marker }) {
  for (let page = 1; page <= 50; page++) {
    const list = await request('GET', `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(list)) return undefined;
    const hit = list.find((c) => c && typeof c.body === 'string' && c.body.includes(marker));
    if (hit) return hit;
    if (list.length < 100) return undefined;
  }
  return undefined;
}

/**
 * Creates or updates the one comment carrying `marker`. With no schema changes an existing comment
 * is rewritten (its earlier diff is out of date) and no new one is created.
 */
export async function upsertStickyComment(request, { repo, number, marker, body, changed }) {
  if (!REPO.test(repo)) throw new InputError(`Not a repository name: '${repo}'.`);
  if (!Number.isInteger(number) || number <= 0) throw new InputError(`Not a pull request number: '${number}'.`);
  const existing = await findStickyComment(request, { repo, number, marker });
  if (!existing) {
    if (!changed) return { action: 'none' };
    const created = await request('POST', `/repos/${repo}/issues/${number}/comments`, { body });
    return { action: 'created', id: created?.id, url: created?.html_url };
  }
  if (existing.body === body) return { action: 'unchanged', id: existing.id, url: existing.html_url };
  const updated = await request('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body });
  return { action: 'updated', id: existing.id, url: updated?.html_url ?? existing.html_url };
}

/** `name=value` lines for `$GITHUB_OUTPUT` (heredoc form for values with line breaks). */
export function formatOutputs(outputs, delimiter = `dbnext_${Date.now().toString(36)}`) {
  let text = '';
  for (const [name, raw] of Object.entries(outputs)) {
    const value = String(raw ?? '');
    text += /[\r\n]/.test(value) ? `${name}<<${delimiter}\n${value}\n${delimiter}\n` : `${name}=${value}\n`;
  }
  return text;
}
