#!/usr/bin/env node
/**
 * Entry point of the DBNext GitHub Action (action.yml at the repository root; docs/github-action.md).
 * Runs the CLI that action.yml built from this repository (dist/cli.js):
 *
 *   1. Schema Doctor: SARIF report + findings table in the job summary; the exit code follows
 *      `fail-on`, but only after every other output has been written.
 *   2. Optional DBMAP.md and interactive HTML map.
 *   3. On pull requests: the schema diff between the PR base commit (checked out into a temporary
 *      `git worktree`) and the checked-out head, plus the migration SQL, in the job summary and in one
 *      sticky PR comment.
 *
 * Network use: `git fetch --depth=1 origin <base sha>` when the checkout lacks the PR base commit,
 * and, only when `pr-comment` is on and the event is a pull request, GitHub REST calls to
 * GITHUB_API_URL with the given token to list, create and update that pull request's comments.
 * Nothing else: no telemetry, and the token is never handed to child processes.
 *
 * Inputs come from DBNEXT_* environment variables (see lib.mjs readInputs). For tests, DBNEXT_CLI
 * points at another CLI build and GITHUB_API_URL at a local server.
 */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ApiError,
  InputError,
  SUMMARY_DIFF_LIMIT,
  buildCommentBody,
  buildLintSummary,
  commentMarker,
  createApi,
  escapeData,
  formatOutputs,
  lintCountsText,
  lintTextLines,
  migrationWarnings,
  normalizeProjectPath,
  pullRequestInfo,
  readInputs,
  sourceLinkBase,
  splitDiffMarkdown,
  sqlDialectName,
  upsertStickyComment,
  workflowRunUrl,
} from './lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

const write = (text) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
const log = {
  info: write,
  notice: (m) => write(`::notice title=DBNext::${escapeData(m)}`),
  warning: (m) => write(`::warning title=DBNext::${escapeData(m)}`),
  error: (m) => write(`::error title=DBNext::${escapeData(m)}`),
  group: (name) => write(`::group::${name}`),
  endGroup: () => write('::endgroup::'),
};

/** Prints text that comes from the scanned code with workflow commands switched off. */
function printUntrusted(text) {
  if (!text.trim()) return;
  const token = `dbnext-${randomUUID()}`;
  write(`::stop-commands::${token}\n${text.replace(/\s+$/, '')}\n::${token}::`);
}

/** Environment for child processes: no token, git never prompts and never downloads LFS files. */
function childEnv(env) {
  const out = { ...env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' };
  for (const key of Object.keys(out)) if (/^(DBNEXT_TOKEN|INPUT_TOKEN|GITHUB_TOKEN)$/i.test(key)) delete out[key];
  return out;
}

function real(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function makeCli(cliPath, env) {
  return (args, cwd) => {
    const r = spawnSync(process.execPath, [cliPath, ...args], { cwd, env: childEnv(env), encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, windowsHide: true });
    if (r.error) throw r.error;
    return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
}

function makeGit(env) {
  return (args, cwd) => {
    const r = spawnSync('git', args, { cwd, env: childEnv(env), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    return { ok: !r.error && r.status === 0, stdout: String(r.stdout ?? '').trim(), stderr: String(r.stderr ?? '').trim() || String(r.error?.message ?? '') };
  };
}

const cliError = (what, r) => new Error(`${what} failed (exit code ${r.code}): ${(r.stderr || r.stdout).trim().split('\n').slice(-5).join(' ')}`);

/**
 * Checks the PR base commit out into a temporary worktree and diffs the project folder there with
 * the one in the workspace. Always removes the worktree again.
 */
function schemaDiff({ git, cli, repoRoot, projectDir, relProject, base, headLabel, tmpRoot }) {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(base.sha)) throw new Error(`unexpected base commit '${base.sha}'`);
  const short = base.sha.slice(0, 7);
  if (!git(['cat-file', '-e', `${base.sha}^{commit}`], repoRoot).ok) {
    log.info(`Fetching the base commit ${short} (depth 1)…`);
    const f = git(['fetch', '--no-tags', '--no-recurse-submodules', '--depth=1', 'origin', base.sha], repoRoot);
    if (!f.ok) throw new Error(`could not fetch the base commit ${short} from origin: ${f.stderr.split('\n').slice(-3).join(' ')}`);
  }
  const holder = mkdtempSync(join(tmpRoot, 'dbnext-base-'));
  const worktree = join(holder, 'base');
  const add = git(['worktree', 'add', '--detach', '--force', worktree, base.sha], repoRoot);
  if (!add.ok) {
    rmSync(holder, { recursive: true, force: true });
    throw new Error(`git worktree add failed: ${add.stderr}`);
  }
  try {
    let baseDir = relProject ? join(worktree, relProject) : worktree;
    if (!existsSync(baseDir)) {
      // The project folder is new in this pull request: compare with nothing.
      baseDir = join(holder, 'empty');
      mkdirSync(baseDir);
    }
    const md = cli(['diff', baseDir, projectDir, '--format', 'md', '--exit-code'], repoRoot);
    if (md.code !== 0 && md.code !== 1) throw cliError('dbnext diff', md);
    const changed = md.code === 1;
    const { summary, body } = splitDiffMarkdown(md.stdout);
    const result = { changed, summary, body, sql: '', dialect: '', warnings: [] };
    if (changed) {
      const s = cli(['diff', baseDir, projectDir, '--format', 'sql'], repoRoot);
      if (s.code === 0) {
        // The script's header names the folders it compared: use the commits instead.
        const baseLabel = base.ref ? `${base.ref} (${short})` : short;
        result.sql = s.stdout
          .replace(`the schema of ${basename(baseDir)} into the schema of ${basename(projectDir)}.`, `the schema of ${baseLabel} into the schema of ${headLabel}.`)
          .split(baseDir)
          .join(baseLabel)
          .split(projectDir)
          .join(headLabel);
        result.dialect = sqlDialectName(result.sql);
        result.warnings = migrationWarnings(s.stderr);
      } else {
        log.warning(cliError('dbnext diff --format sql', s).message);
      }
    }
    return result;
  } finally {
    const removed = git(['worktree', 'remove', '--force', worktree], repoRoot);
    rmSync(holder, { recursive: true, force: true });
    if (!removed.ok) git(['worktree', 'prune'], repoRoot);
  }
}

function readEvent(path) {
  if (!path) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

async function postComment({ env, inputs, pr, marker, body, changed, notes }) {
  if (pr.readOnlyToken) {
    const why = pr.fromFork ? 'comes from a fork' : 'was opened by Dependabot';
    log.notice(`This pull request ${why}, so the workflow token is read-only: the schema diff is in the job summary instead of a PR comment.`);
    notes.push(`_This pull request ${why}, so the workflow token is read-only: DBNext did not comment on it._`);
    return;
  }
  if (!inputs.token) {
    log.warning('pr-comment is on but no token was given: the schema diff is only in the job summary.');
    return;
  }
  if (!pr.repo) {
    log.warning('Could not tell the repository of this pull request: the schema diff is only in the job summary.');
    return;
  }
  try {
    const request = createApi({ apiUrl: env.GITHUB_API_URL, token: inputs.token });
    const result = await upsertStickyComment(request, { repo: pr.repo, number: pr.number, marker, body, changed });
    const what = { created: 'Posted the schema diff comment', updated: 'Updated the schema diff comment', unchanged: 'The schema diff comment is up to date', none: 'No schema changes: no comment needed' }[result.action];
    log.info(`${what}${result.url ? `: ${result.url}` : '.'}`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const hint =
      e instanceof ApiError && (e.status === 403 || e.status === 404)
        ? ' Give the job `permissions: pull-requests: write` (or set pr-comment: false).'
        : '';
    log.warning(`Could not write the PR comment: ${message}.${hint} The schema diff is in the job summary.`);
    notes.push(`_DBNext could not write the PR comment: ${message.replace(/[\r\n]+/g, ' ')}._`);
  }
}

/** Runs the action; returns the process exit code. Outputs and the job summary are always written. */
async function main(env) {
  const outputs = { findings: '0', errors: '0', warnings: '0', 'schema-changed': 'false', 'sarif-file': '' };
  const summary = [];
  let exitCode = 0;
  let lintFailure = '';
  let openGroup = false;
  try {
    const inputs = readInputs(env);
    const cli = makeCli(env.DBNEXT_CLI ? resolve(env.DBNEXT_CLI) : join(HERE, '..', '..', 'dist', 'cli.js'), env);
    const git = makeGit(env);
    const workspace = real(resolve(env.GITHUB_WORKSPACE || process.cwd()));
    const projectDir = real(resolve(workspace, inputs.path));
    let isDir = false;
    try {
      isDir = statSync(projectDir).isDirectory();
    } catch {
      // reported below
    }
    if (!isDir) throw new InputError(`Input 'path' is not a directory: '${inputs.path}' (resolved to ${projectDir}).`);
    const top = git(['rev-parse', '--show-toplevel'], projectDir);
    const repoRoot = top.ok && top.stdout ? real(top.stdout) : workspace;
    const rel = relative(repoRoot, projectDir);
    /** Project folder relative to the repository root ('' for the root), undefined outside a checkout. */
    const relProject = top.ok && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : undefined;
    const displayPath = normalizeProjectPath(relProject === undefined ? inputs.path : relProject.split(sep).join('/'));
    const outPath = (p) => resolve(workspace, p);
    const pr = pullRequestInfo(env.GITHUB_EVENT_NAME ?? '', readEvent(env.GITHUB_EVENT_PATH), { repository: env.GITHUB_REPOSITORY, actor: env.GITHUB_ACTOR });

    // 1. Schema Doctor. Paths in the reports are relative to the repository root (the CLI's cwd).
    if (inputs.lint) {
      log.group('DBNext Schema Doctor');
      openGroup = true;
      const r = cli(['lint', projectDir, '--format', 'json', '--fail-on', inputs.failOn], repoRoot);
      if (r.code !== 0 && r.code !== 1) throw cliError('dbnext lint', r);
      let report;
      try {
        report = JSON.parse(r.stdout);
      } catch {
        throw new Error('dbnext lint did not print a JSON report.');
      }
      outputs.findings = String(report.findings?.length ?? 0);
      outputs.errors = String(report.summary?.error ?? 0);
      outputs.warnings = String(report.summary?.warning ?? 0);
      printUntrusted(lintTextLines(report).join('\n'));
      log.info(`Schema Doctor: ${lintCountsText(report.summary)}.`);
      if (r.code === 1) lintFailure = `Schema Doctor: ${lintCountsText(report.summary)} (fail-on: ${inputs.failOn}).`;
      if (inputs.sarif) {
        const target = outPath(inputs.sarif);
        const s = cli(['lint', projectDir, '--format', 'sarif', '--fail-on', 'never', '--out', target], repoRoot);
        if (s.code !== 0) throw cliError('dbnext lint --format sarif', s);
        outputs['sarif-file'] = target;
        log.info(`SARIF report: ${target}`);
      }
      summary.push(buildLintSummary(report, { failOn: inputs.failOn, failed: r.code === 1, sarifFile: outputs['sarif-file'] }));
      log.endGroup();
      openGroup = false;
    }

    // 2. Exports.
    if (inputs.dbmap) {
      const r = cli(['scan', projectDir, '--format', 'md', '--out', outPath(inputs.dbmap)], repoRoot);
      if (r.code !== 0) throw cliError('dbnext scan --format md', r);
      log.info(r.stderr.trim());
    }
    if (inputs.html) {
      const args = ['scan', projectDir, '--format', 'html', '--out', outPath(inputs.html)];
      const link = sourceLinkBase({ serverUrl: env.GITHUB_SERVER_URL, repo: pr?.repo || env.GITHUB_REPOSITORY, sha: pr?.head.sha || env.GITHUB_SHA, path: relProject === undefined ? undefined : displayPath });
      if (link) args.push('--source-link-base', link);
      const r = cli(args, repoRoot);
      if (r.code !== 0) throw cliError('dbnext scan --format html', r);
      log.info(r.stderr.trim());
    }

    // 3. Pull requests: schema diff, job summary and sticky comment.
    if (pr) {
      log.group('DBNext schema diff');
      const notes = [];
      try {
        if (relProject === undefined) throw new Error(`'${inputs.path}' is not inside a git checkout`);
        const headSha = pr.head.sha || env.GITHUB_SHA || '';
        const headLabel = pr.head.ref ? `${pr.head.ref}${headSha ? ` (${headSha.slice(0, 7)})` : ''}` : headSha.slice(0, 7) || 'head';
        const tmpRoot = env.RUNNER_TEMP && existsSync(env.RUNNER_TEMP) ? env.RUNNER_TEMP : tmpdir();
        const d = schemaDiff({ git, cli, repoRoot, projectDir, relProject, base: pr.base, headLabel, tmpRoot });
        outputs['schema-changed'] = String(d.changed);
        printUntrusted(d.changed ? `${d.summary}\n\n${d.body}` : 'No schema changes.');
        const content = {
          base: pr.base,
          head: { ref: pr.head.ref, sha: headSha },
          path: displayPath,
          changed: d.changed,
          summary: d.summary,
          diff: d.body,
          sql: d.sql,
          sqlDialect: d.dialect,
          warnings: d.warnings,
          runUrl: workflowRunUrl(env),
        };
        if (inputs.prComment) {
          const marker = commentMarker(displayPath);
          await postComment({
            env,
            inputs,
            pr,
            marker,
            body: buildCommentBody({ ...content, marker, unchangedNote: 'An earlier version of this comment listed changes that are no longer in the pull request.' }),
            changed: d.changed,
            notes,
          });
        }
        // The job summary limit counts bytes; a UTF-16 code unit is at most 3 bytes of UTF-8.
        const summaryOptions = { ...content, marker: '', medium: 'the job summary', seeAlso: '`dbnext diff` run locally' };
        let forSummary = buildCommentBody({ ...summaryOptions, limit: SUMMARY_DIFF_LIMIT });
        if (Buffer.byteLength(forSummary) > SUMMARY_DIFF_LIMIT) forSummary = buildCommentBody({ ...summaryOptions, limit: Math.floor(SUMMARY_DIFF_LIMIT / 3) });
        summary.push(forSummary, ...notes);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        outputs['schema-changed'] = '';
        log.warning(`Schema diff skipped: ${message}`);
        summary.push(`## DBNext schema changes\n\n_Skipped: ${message.replace(/[\r\n]+/g, ' ')}_\n`, ...notes);
      }
      log.endGroup();
    }
  } catch (e) {
    exitCode = 1;
    if (openGroup) log.endGroup();
    log.error(e instanceof Error ? e.message : String(e));
    if (!(e instanceof InputError) && e instanceof Error && e.stack) log.info(e.stack);
  }

  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, formatOutputs(outputs), 'utf8');
  if (env.GITHUB_STEP_SUMMARY && summary.length) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary.join('\n\n').trim()}\n`, 'utf8');
  if (lintFailure) {
    log.error(lintFailure);
    exitCode = 1;
  }
  return exitCode;
}

process.exitCode = await main(process.env);
