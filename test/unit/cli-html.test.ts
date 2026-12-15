import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StandaloneData } from '../../src/core/htmlExport';

describe('dbnext CLI --format html', () => {
  let dir: string;
  let cli: string;
  let project: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dbnext-cli-html-'));
    cli = join(dir, 'cli.js');
    buildSync({ entryPoints: ['src/cli/cli.ts'], outfile: cli, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
    project = join(dir, 'proj');
    mkdirSync(join(project, '.dbnext'), { recursive: true });
    writeFileSync(join(project, 'schema.sql'), 'CREATE TABLE a (id int PRIMARY KEY);\nCREATE TABLE b (id int PRIMARY KEY, a_id int REFERENCES a(id));\n');
    writeFileSync(join(project, '.dbnext', 'notes.json'), JSON.stringify({ version: 1, tables: { a: 'Table A note' }, columns: {} }));
    writeFileSync(join(project, '.dbnext', 'views.json'), JSON.stringify({ version: 1, views: [{ name: 'Only b', entities: ['b'] }] }));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (...args: string[]): string => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const stderrOf = (...args: string[]): string => {
    try {
      run(...args);
    } catch (e) {
      return String((e as { stderr?: string }).stderr);
    }
    throw new Error('expected the command to fail');
  };

  it('explains a missing web page bundle', () => {
    const err = stderrOf('scan', project, '--format', 'html');
    expect(err).toContain('web page bundle');
    expect(err).toContain('npm run build');
    expect(err).not.toMatch(/\n\s+at /); // no stack trace
  });

  it('writes a self-contained page with the bundle next to the CLI, notes, views and source links', () => {
    // dist/cli.js reads dist/webview/: mirror that layout.
    buildSync({ entryPoints: ['src/webview/main.ts'], outfile: join(dir, 'webview', 'main.js'), bundle: true, platform: 'browser', format: 'iife', loader: { '.css': 'css' }, logLevel: 'silent' });
    const out = join(dir, 'site', 'index.html');
    run('scan', project, '--format', 'html', '--source-link-base', 'https://github.com/o/r/blob/main/', '--out', out);
    const html = readFileSync(out, 'utf8');
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<title>proj – DB Map</title>');
    const data = JSON.parse(/<script type="application\/json" id="dbnext-data">([\s\S]*?)<\/script>/.exec(html)![1]) as StandaloneData;
    expect(data.model.entities.map((e) => e.id).sort()).toEqual(['a', 'b']);
    expect(data.sourceLinkBase).toBe('https://github.com/o/r/blob/main');
    expect(data.notes.tables).toEqual({ a: 'Table A note' });
    expect(data.views).toEqual([{ name: 'Only b', entities: ['b'] }]);
    expect(data.exports.map((x) => x.ids)).toEqual([undefined, ['b']]);
    expect(html).toContain('acquireVsCodeApi');
  });

  it('rejects an unusable --source-link-base', () => {
    expect(stderrOf('scan', project, '--format', 'html', '--source-link-base', 'javascript:alert(1)')).toContain('--source-link-base');
    expect(stderrOf('scan', project, '--format', 'html', '--source-link-base')).toContain('--source-link-base');
  });
});
