import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCHEMA = [
  'CREATE TABLE accounts (id bigint PRIMARY KEY);',
  'CREATE TABLE orders (',
  '  id bigint PRIMARY KEY,',
  '  account_id bigint NOT NULL REFERENCES accounts (id) ON DELETE SET NULL,',
  '  total_price double precision',
  ');',
  'CREATE INDEX orders_account_id_idx ON orders (account_id);',
  '',
].join('\n');

describe('dbnext lint', () => {
  let dir: string;
  let cli: string;
  let project: string;
  let clean: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dbnext-lint-'));
    cli = join(dir, 'cli.js');
    buildSync({ entryPoints: ['src/cli/cli.ts'], outfile: cli, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
    project = join(dir, 'proj');
    mkdirSync(join(project, 'db'), { recursive: true });
    writeFileSync(join(project, 'db', 'schema.sql'), SCHEMA);
    clean = join(dir, 'clean');
    mkdirSync(clean);
    writeFileSync(join(clean, 'schema.sql'), 'CREATE TABLE a (id int PRIMARY KEY);\n');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs the CLI from `cwd` (the temp dir by default) and returns its exit code and output. */
  const run = (args: string[], cwd = dir) => {
    const r = spawnSync(process.execPath, [cli, 'lint', ...args], { cwd, encoding: 'utf8' });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  it('prints text findings relative to the current directory and fails on errors', () => {
    const r = run(['proj']);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('proj/db/schema.sql:4: error: ON DELETE SET NULL on orders → accounts, but account_id is NOT NULL. [set-null-on-required]');
    expect(r.stdout).toContain('proj/db/schema.sql:5: warning: orders.total_price looks like a money amount');
    expect(r.stdout.trimEnd().split('\n').at(-1)).toBe('Schema Doctor: 1 error, 1 warning, 0 infos.');
  });

  it('honours --fail-on and --rule', () => {
    expect(run(['proj', '--fail-on', 'never']).code).toBe(0);
    expect(run(['proj', '--rule', 'set-null-on-required=warning']).code).toBe(0);
    expect(run(['proj', '--rule=set-null-on-required=off', '--fail-on=warning']).code).toBe(1);
    expect(run(['proj', '--rule', 'set-null-on-required=off', '--rule', 'money-float=off', '--fail-on', 'info']).code).toBe(0);
    expect(run(['clean', '--fail-on', 'info'])).toMatchObject({ code: 0, stdout: 'Schema Doctor: no problems.\n' });
  });

  it('reads rule levels from .vscode/settings.json', () => {
    const settings = join(dir, 'proj', '.vscode');
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, 'settings.json'), '{\n  // team defaults\n  "dbnext.lint.rules": { "set-null-on-required": "info", },\n}\n');
    try {
      const r = run(['proj']);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('info: ON DELETE SET NULL');
      expect(run(['proj', '--rule', 'set-null-on-required=error']).code).toBe(1);
    } finally {
      rmSync(settings, { recursive: true, force: true });
    }
  });

  it('writes JSON and SARIF reports', () => {
    const json = JSON.parse(run(['proj', '--format', 'json', '--fail-on', 'never']).stdout);
    expect(json.summary).toEqual({ error: 1, warning: 1, info: 0 });
    expect(json.findings[0]).toMatchObject({ rule: 'set-null-on-required', severity: 'error', ref: { file: 'proj/db/schema.sql', line: 4 } });

    const out = join(dir, 'reports', 'lint.sarif');
    const r = run(['proj', '-f', 'sarif', '--out', out]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('1 error, 1 warning, 0 infos');
    const sarif = JSON.parse(readFileSync(out, 'utf8'));
    expect(sarif.version).toBe('2.1.0');
    const result = sarif.runs[0].results[0];
    expect(result.ruleId).toBe('set-null-on-required');
    expect(result.locations[0].physicalLocation).toEqual({ artifactLocation: { uri: 'proj/db/schema.sql', uriBaseId: '%SRCROOT%' }, region: { startLine: 4 } });
  });

  it('uses paths relative to <dir> when it is outside the current directory', () => {
    const r = run([project, '--fail-on', 'never'], clean);
    expect(r.stdout).toContain('db/schema.sql:4: error:');
    expect(r.stdout).not.toContain('..');
  });

  it('rejects bad arguments with exit code 2', () => {
    expect(run(['proj', '--format', 'xml']).code).toBe(2);
    expect(run(['proj', '--fail-on', 'sometimes']).code).toBe(2);
    expect(run(['proj', '--rule', 'no-such-rule=error']).code).toBe(2);
    expect(run(['proj', '--rule', 'money-float']).code).toBe(2);
    expect(run(['missing-dir']).code).toBe(2);
    expect(run([]).code).toBe(2);
    expect(run(['proj', '--bogus']).code).toBe(2);
  });

  it('prints help and the rule list', () => {
    expect(run(['--help'])).toMatchObject({ code: 0 });
    expect(run(['--help']).stdout).toContain('--fail-on');
    const rules = run(['--list-rules']).stdout;
    expect(rules).toMatch(/^no-primary-key\s+warning\s+Table without a primary key$/m);
    expect(rules).toMatch(/^isolated-table\s+off\s+/m);
  });
});
