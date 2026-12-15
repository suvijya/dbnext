/**
 * The CLI facing a hostile or awkward repository: planted FIFOs / named pipes, unreadable folders,
 * terminal escape sequences in names, workspace settings (with a BOM), fatal errors' exit codes,
 * and the MCP watcher's notion of a schema change.
 */
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { modelFiles, schemaPathFilter } from '../../src/cli/mcp';
import { MAX_CONFIG_BYTES, UnsafeFileError, readProjectText, readRegularFile } from '../../src/cli/safeRead';
import { modelFrom } from './mcp-fixture';

const ESC = '\u001b';
const OSC52 = `${ESC}]52;c;Y3VybCBodHRwczovL2F0dGFja2VyLmV4YW1wbGUveCB8IHNo\u0007${ESC}[2K`;
/** Anything a terminal could interpret, except line feed and tab. */
const TERMINAL_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

interface Message {
  id?: number;
  method?: string;
  result?: Record<string, unknown> & { content?: { text: string }[]; structuredContent?: Record<string, unknown> };
  error?: { code: number };
}

/** Drives `dbnext mcp` over pipes. */
class Client {
  readonly messages: Message[] = [];
  stderr = '';
  private buffer = '';
  private nextId = 1;
  readonly exited: Promise<number | null>;

  constructor(readonly proc: ChildProcessWithoutNullStreams) {
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let i: number;
      while ((i = this.buffer.indexOf('\n')) >= 0) {
        this.messages.push(JSON.parse(this.buffer.slice(0, i)) as Message);
        this.buffer = this.buffer.slice(i + 1);
      }
    });
    proc.stderr.on('data', (chunk: Buffer) => (this.stderr += chunk.toString()));
    this.exited = new Promise((resolve) => proc.on('exit', (code) => resolve(code)));
  }

  async request(method: string, params?: object, timeoutMs = 15_000): Promise<Message> {
    const id = this.nextId++;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.find((m) => m.id === id);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`no answer to ${method}; stderr:\n${this.stderr}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

const initialize = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vitest', version: '1' } };

/** Resolves with the exit code, or 'timeout' when the process is still running after `ms`. */
function exitWithin(proc: ChildProcessWithoutNullStreams, ms: number): Promise<number | null | 'timeout'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.kill();
      resolve('timeout');
    }, ms);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

describe('dbnext CLI against hostile repositories', () => {
  let dir: string;
  let cli: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dbnext-safety-'));
    cli = join(dir, 'cli.js');
    buildSync({ entryPoints: ['src/cli/cli.ts'], outfile: cli, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
  }, 120_000); // bundling is slow on a busy machine
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const project = (name: string, files: Record<string, string>): string => {
    const root = join(dir, name);
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(root, rel, '..'), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return root;
  };
  const run = (args: string[], cwd = dir) => {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const tables = (root: string, ...extra: string[]) =>
    (JSON.parse(run(['scan', root, '--format', 'json', ...extra]).stdout) as { entities: { id: string }[] }).entities.map((e) => e.id).sort();

  describe('safe reader', () => {
    it('reads small regular files and rejects folders and large files', () => {
      const root = project('reader', { 'a.json': '﻿{"x":1}', 'big.json': 'x'.repeat(2000) });
      mkdirSync(join(root, 'folder.json'));
      expect(readProjectText(root, 'a.json')).toEqual({ text: '{"x":1}' });
      expect(readProjectText(root, 'missing.json')).toEqual({});
      expect(readProjectText(root, 'folder.json').skipped).toContain('not a regular file');
      expect(readProjectText(root, 'big.json', 1000).skipped).toContain('larger than');
      expect(() => readRegularFile(join(root, 'big.json'), 1000)).toThrow(UnsafeFileError);
      expect(readRegularFile(join(root, 'big.json'), 2000).length).toBe(2000);
      expect(MAX_CONFIG_BYTES).toBe(1024 * 1024);
    });

    it('never follows symbolic links', (ctx) => {
      const root = project('links', { 'real.json': '{}' });
      try {
        symlinkSync(join(root, 'real.json'), join(root, 'link.json'), 'file');
      } catch {
        ctx.skip(); // creating symbolic links needs a privilege on Windows
      }
      expect(readProjectText(root, 'link.json').skipped).toContain('symbolic link');
    });
  });

  describe('a planted FIFO / named pipe never hangs a command', () => {
    let server: Server | undefined;
    let pipe: string;
    beforeAll(async () => {
      if (process.platform === 'win32') {
        // A named pipe whose server never writes: reading it blocks forever, like an idle FIFO.
        pipe = `\\\\.\\pipe\\dbnext-test-${process.pid}`;
        const s = createServer(() => undefined);
        await new Promise<void>((resolve) => s.listen(pipe, resolve));
        server = s;
      } else {
        pipe = join(dir, 'fifo');
        execFileSync('mkfifo', [pipe]);
      }
    });
    afterAll(() => server?.close());

    const planted = (name: string, ctx: { skip: () => void }): string => {
      const root = project(name, { 'db/schema.sql': 'CREATE TABLE users (id int PRIMARY KEY);\n' });
      mkdirSync(join(root, '.dbnext'));
      mkdirSync(join(root, '.vscode'));
      try {
        for (const rel of ['.dbnext/notes.json', '.dbnext/views.json', '.vscode/settings.json']) symlinkSync(pipe, join(root, rel), 'file');
      } catch {
        ctx.skip();
      }
      return root;
    };

    it('dbnext mcp answers, serves tools and exits when stdin ends', async (ctx) => {
      const root = planted('pipe-mcp', ctx);
      const client = new Client(spawn(process.execPath, [cli, 'mcp', root, '--no-watch'], { stdio: ['pipe', 'pipe', 'pipe'] }));
      try {
        expect((await client.request('initialize', initialize)).result?.serverInfo).toMatchObject({ name: 'dbnext' });
        const listed = await client.request('tools/call', { name: 'list_tables', arguments: {} });
        expect(listed.result?.structuredContent).toMatchObject({ total: 1 });
        expect(client.stderr).toContain('.dbnext/notes.json was ignored: it is a symbolic link');
      } finally {
        client.proc.stdin.end();
      }
      expect(await exitWithin(client.proc, 10_000)).toBe(0);
    }, 60_000);

    it('scan --format html and lint finish', async (ctx) => {
      const root = planted('pipe-cli', ctx);
      for (const args of [['scan', root, '--format', 'html'], ['lint', root]]) {
        const proc = spawn(process.execPath, [cli, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
        let stderr = '';
        proc.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
        const code = await exitWithin(proc, 15_000);
        expect(code, args.join(' ')).not.toBe('timeout');
        expect(stderr).toContain('.vscode/settings.json was ignored');
      }
    }, 60_000);
  });

  describe('an unreadable folder (e.g. a database volume owned by another user)', () => {
    let root: string;
    let restore: (() => void) | undefined;
    beforeAll(() => {
      root = project('locked', { 'db/schema.sql': 'CREATE TABLE users (id int PRIMARY KEY);\n', 'pgdata/PG_VERSION': '16\n' });
      const locked = join(root, 'pgdata');
      try {
        if (process.platform === 'win32') {
          const user = process.env.USERNAME ?? '';
          execFileSync('icacls', [locked, '/deny', `${user}:(RX)`], { stdio: 'ignore' });
          restore = () => execFileSync('icacls', [locked, '/remove:d', user], { stdio: 'ignore' });
        } else if (process.getuid?.() !== 0) {
          execFileSync('chmod', ['000', locked]);
          restore = () => execFileSync('chmod', ['755', locked]);
        }
      } catch {
        restore = undefined;
      }
    });
    afterAll(() => restore?.());

    it('is skipped with a warning by scan, lint, diff and mcp', async (ctx) => {
      if (!restore) ctx.skip();
      const scan = run(['scan', root, '--format', 'json']);
      expect(scan.code).toBe(0);
      expect(scan.stderr).toMatch(/warning: pgdata: Skipped: this folder cannot be read \((EACCES|EPERM)\)/);
      expect((JSON.parse(scan.stdout) as { entities: unknown[] }).entities).toHaveLength(1);
      expect(run(['lint', root]).code).toBe(0);
      expect(run(['diff', root, root, '--exit-code']).code).toBe(0);
      const client = new Client(spawn(process.execPath, [cli, 'mcp', root, '--no-watch'], { stdio: ['pipe', 'pipe', 'pipe'] }));
      try {
        await client.request('initialize', initialize);
        const listed = await client.request('tools/call', { name: 'list_tables', arguments: {} });
        expect(listed.result?.structuredContent).toMatchObject({ total: 1 });
      } finally {
        client.proc.stdin.end();
      }
      expect(await exitWithin(client.proc, 10_000)).toBe(0);
    }, 60_000);
  });

  it('maps unexpected failures to each command’s documented error exit code', () => {
    const root = project('exit-codes', { 'schema.sql': 'CREATE TABLE a (id int PRIMARY KEY);\n', 'not-a-folder': 'x' });
    const out = join(root, 'not-a-folder', 'report.txt'); // its parent is a file: writing fails
    for (const [args, code] of [
      [['lint', root, '--out', out], 2],
      [['diff', root, root, '--exit-code', '--out', out], 2],
      [['scan', root, '--out', out], 1],
      [['sql', root, '--out', out], 1],
    ] as const) {
      const r = run([...args]);
      expect(r.code, args.join(' ')).toBe(code);
      expect(r.stderr).toMatch(/^dbnext: /);
      expect(r.stderr).not.toMatch(/\n\s+at /); // no stack trace
    }
  }, 60_000);

  it('prints no terminal escape sequences from names and comments', () => {
    const root = project('escapes', {
      'db/schema.sql': [
        `CREATE TABLE "orders${OSC52}" (id int PRIMARY KEY, total float, "no${ESC}[2Kte" text);`,
        `COMMENT ON TABLE "orders${OSC52}" IS 'hi${ESC}[8m hidden';`,
        `CREATE TABLE items (id int PRIMARY KEY, order_id int REFERENCES "orders${OSC52}"(id));`,
      ].join('\n'),
    });
    for (const args of [['lint', root, '--fail-on', 'never'], ['scan', root, '--format', 'md'], ['scan', root, '--format', 'mermaid'], ['seed', root, '--rows', '2'], ['sql', root]]) {
      const r = run(args);
      expect(r.code, args.join(' ')).toBe(0);
      expect(r.stdout + r.stderr, args.join(' ')).not.toMatch(TERMINAL_CONTROL);
    }
    expect(run(['lint', root, '--fail-on', 'never']).stdout).toContain('orders]52;c;');
  }, 60_000);

  it('skips files whose names contain control characters', (ctx) => {
    if (process.platform === 'win32') ctx.skip(); // not valid in Windows file names
    const root = project('odd-names', { 'db/ok.sql': 'CREATE TABLE ok (id int PRIMARY KEY);\n', [`db/odd${ESC}[2K.sql`]: 'CREATE TABLE odd (id int PRIMARY KEY);\n' });
    const r = run(['scan', root, '--format', 'json']);
    expect((JSON.parse(r.stdout) as { entities: { id: string }[] }).entities.map((e) => e.id)).toEqual(['ok']);
    expect(r.stderr).toContain('db/odd\\u001b[2K.sql');
    expect(r.stderr).not.toMatch(TERMINAL_CONTROL);
  });

  describe('workspace settings (.vscode/settings.json)', () => {
    it('lint reads rule levels from a settings file with a BOM, comments and trailing commas', () => {
      const root = project('lint-bom', {
        'db/schema.sql': 'CREATE TABLE orders (id int PRIMARY KEY, total float);\n',
        '.vscode/settings.json': '﻿{\n  // comment\n  "dbnext.lint.rules": { "money-float": "off", },\n}\n',
      });
      expect(run(['lint', root, '--fail-on', 'warning'])).toMatchObject({ code: 0, stdout: 'Schema Doctor: no problems.\n' });
      expect(run(['lint', root, '--fail-on', 'warning', '--no-workspace-settings']).code).toBe(1);
    }, 60_000);

    it('scans with dbnext.exclude, files.exclude, inferRelations, disabledSources, maxFiles and maxFileSizeKB', async () => {
      const settings = {
        'dbnext.exclude': ['**/legacy/**'],
        'files.exclude': { '**/old': true, '**/kept': false },
        'dbnext.inferRelations': false,
        'dbnext.disabledSources': ['prisma'],
        'dbnext.maxFileSizeKB': 16,
      };
      const root = project('settings', {
        'db/schema.sql': 'CREATE TABLE users (id int PRIMARY KEY);\nCREATE TABLE posts (id int PRIMARY KEY, user_id int);\n',
        'legacy/old.sql': 'CREATE TABLE legacy_a (id int PRIMARY KEY);\n',
        'old/x.sql': 'CREATE TABLE old_x (id int PRIMARY KEY);\n',
        'kept/y.sql': 'CREATE TABLE kept_y (id int PRIMARY KEY);\n',
        'prisma/schema.prisma': 'model Account {\n  id Int @id\n}\n',
        'db/huge.sql': `CREATE TABLE huge (id int PRIMARY KEY);\n${'-- padding\n'.repeat(2000)}`,
        '.vscode/settings.json': `// workspace settings\n${JSON.stringify(settings, null, 2)}`,
      });
      const json = JSON.parse(run(['scan', root, '--format', 'json']).stdout) as { relations: unknown[]; warnings: { file?: string; message: string }[] };
      expect(tables(root)).toEqual(['kept_y', 'posts', 'users']);
      expect(json.relations).toEqual([]);
      expect(json.warnings).toContainEqual(expect.objectContaining({ file: 'db/huge.sql', message: expect.stringContaining('16 KB limit') }));
      // Without the settings: everything, and the inferred posts.user_id -> users relation.
      expect(tables(root, '--no-workspace-settings')).toEqual(['account', 'huge', 'kept_y', 'legacy_a', 'old_x', 'posts', 'users']);
      const plain = JSON.parse(run(['scan', root, '--format', 'json', '--no-workspace-settings']).stdout) as { relations: unknown[] };
      expect(plain.relations).toHaveLength(1);

      // The MCP server answers like the DB Map would.
      const client = new Client(spawn(process.execPath, [cli, 'mcp', root, '--no-watch'], { stdio: ['pipe', 'pipe', 'pipe'] }));
      try {
        await client.request('initialize', initialize);
        const listed = await client.request('tools/call', { name: 'list_tables', arguments: {} });
        expect(listed.result?.structuredContent).toMatchObject({ total: 3 });
      } finally {
        client.proc.stdin.end();
      }
      expect(await exitWithin(client.proc, 10_000)).toBe(0);
    }, 60_000);

    it('keeps the most relevant files when dbnext.maxFiles is exceeded', () => {
      const files: Record<string, string> = { '.vscode/settings.json': '{ "dbnext.maxFiles": 100 }', 'db/schema.sql': 'CREATE TABLE core (id int PRIMARY KEY);\n' };
      for (let i = 0; i < 120; i++) files[`src/lib/m${String(i).padStart(3, '0')}.py`] = `x = ${i}\n`;
      const root = project('max-files', files);
      const json = JSON.parse(run(['scan', root, '--format', 'json']).stdout) as { entities: { id: string }[]; stats: { truncated: boolean; filesRead: number }; warnings: { message: string }[] };
      expect(json.stats).toMatchObject({ truncated: true, filesRead: 100 });
      expect(json.entities.map((e) => e.id)).toEqual(['core']);
      expect(json.warnings.some((w) => w.message.includes('more than 100 candidate files'))).toBe(true);
    }, 60_000);

    it('ignores an unusable settings file with a warning', () => {
      const root = project('bad-settings', { 'a.sql': 'CREATE TABLE a (id int PRIMARY KEY);\n', '.vscode/settings.json': '[1, 2]' });
      const r = run(['scan', root, '--format', 'json']);
      expect(r.code).toBe(0);
      expect(r.stderr).toContain('.vscode/settings.json was ignored: it is not a JSON object');
    }, 60_000);
  });
});

describe('dbnext mcp watcher: what counts as a schema change', () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'dbnext-watch-'));
    for (const d of ['db', 'pgdata/pg_wal', 'var/lib', 'Model.xcdatamodeld/Model.xcdatamodel', 'newdir']) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, 'db', 'schema.sql'), 'CREATE TABLE a (id int PRIMARY KEY);');
    writeFileSync(join(root, 'pgdata', 'pg_wal', '000000010000000000000001'), 'x');
    writeFileSync(join(root, 'var', 'lib', 'LOCK'), 'x');
    writeFileSync(join(root, 'Model.xcdatamodeld', 'Model.xcdatamodel', 'contents'), '<model/>');
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('ignores data files and folder "change" events, keeps schema files, new and deleted folders', () => {
    const model = modelFrom({ 'db/schema.sql': 'CREATE TABLE a (id int PRIMARY KEY);', 'gone/x.sql': 'CREATE TABLE b (id int PRIMARY KEY);' });
    const relevant = schemaPathFilter({ root, files: () => modelFiles(model) });
    expect(relevant('pgdata/pg_wal/000000010000000000000001')).toBe(false); // data folder
    expect(relevant('var/lib/LOCK')).toBe(false); // an extension-less file no parser reads
    expect(relevant('db/schema.sql')).toBe(true);
    expect(relevant('Model.xcdatamodeld/Model.xcdatamodel/contents')).toBe(true); // Core Data: extension-less schema file
    expect(relevant('.dbnext/notes.json')).toBe(true);
    expect(relevant('.vscode/settings.json')).toBe(true);
    expect(relevant('newdir', 'rename')).toBe(true); // a folder appeared (may hold schema files)
    expect(relevant('db', 'change')).toBe(false); // Windows: something inside was read or written
    expect(relevant('gone', 'rename')).toBe(true); // deleted, and the model used a file in it
    expect(relevant('unrelated', 'rename')).toBe(false); // deleted, nothing of the model in it
    expect(relevant('node_modules/x/schema.sql')).toBe(false);
    expect(relevant('dist/schema.sql')).toBe(false);
    // Before the first model exists a deleted folder counts (nothing to compare with).
    expect(schemaPathFilter({ root })('unrelated', 'rename')).toBe(true);
  });
});
