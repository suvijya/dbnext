import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SHOP_SQL } from './mcp-fixture';

interface Message {
  id?: number;
  method?: string;
  result?: Record<string, unknown> & { content?: { text: string }[]; contents?: { text: string }[]; structuredContent?: Record<string, unknown> };
  error?: { code: number };
}

/** Drives `dbnext mcp` over real pipes: every stdout line must be a JSON-RPC message. */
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
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        this.messages.push(JSON.parse(line) as Message);
      }
    });
    proc.stderr.on('data', (chunk: Buffer) => (this.stderr += chunk.toString()));
    this.exited = new Promise((resolve) => proc.on('exit', (code) => resolve(code)));
  }

  write(text: string): void {
    this.proc.stdin.write(text);
  }

  async waitFor(test: (m: Message) => boolean, timeoutMs = 15_000): Promise<Message> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.find(test);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`timed out; stderr:\n${this.stderr}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async request(method: string, params?: object): Promise<Message> {
    const id = this.nextId++;
    this.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
    return this.waitFor((m) => m.id === id);
  }
}

describe('dbnext mcp (stdio server)', () => {
  let dir: string;
  let cli: string;
  let project: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dbnext-mcp-'));
    cli = join(dir, 'cli.js');
    buildSync({ entryPoints: ['src/cli/cli.ts'], outfile: cli, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
    project = join(dir, 'shop');
    mkdirSync(join(project, 'db'), { recursive: true });
    mkdirSync(join(project, '.dbnext'));
    writeFileSync(join(project, 'db', 'schema.sql'), SHOP_SQL);
    writeFileSync(join(project, '.dbnext', 'notes.json'), JSON.stringify({ version: 1, tables: { orders: 'Archive, never delete.' }, columns: {} }));
    writeFileSync(join(project, 'db', 'extra.sql'), 'CREATE TABLE logs (message text);\nCREATE TABLE payments (id int PRIMARY KEY, amount float NOT NULL);\n');
    // Workspace settings (JSONC) configure Schema Doctor for `lint_schema`, as for `dbnext lint`.
    mkdirSync(join(project, '.vscode'));
    writeFileSync(join(project, '.vscode', 'settings.json'), '{\n  // money is stored in cents elsewhere\n  "dbnext.lint.rules": { "money-float": "off" },\n}\n');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('answers a full session: initialize, tools, resources, live rescan, clean exit', async () => {
    const client = new Client(spawn(process.execPath, [cli, 'mcp', project], { stdio: ['pipe', 'pipe', 'pipe'] }));
    try {
      // initialize, split mid-line across two writes
      const init = JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vitest', version: '1' } } });
      client.write(init.slice(0, 25));
      await new Promise((r) => setTimeout(r, 50));
      client.write(`${init.slice(25)}\r\n`);
      const initialized = await client.waitFor((m) => m.id === 0);
      expect(initialized.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'dbnext' }, capabilities: { tools: {}, resources: {} } });
      expect(initialized.result?.instructions).toContain('"shop"');
      client.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      const tools = (await client.request('tools/list')).result?.tools as { name: string }[];
      expect(tools.map((t) => t.name)).toEqual([
        'schema_overview',
        'list_tables',
        'describe_table',
        'search_schema',
        'get_relations',
        'find_join_path',
        'delete_impact',
        'lint_schema',
        'get_diagram',
        'generate_code',
        'generate_ddl',
        'generate_seed',
        'rescan',
      ]);
      expect(initialized.result?.instructions).toContain('find_join_path');

      const described = await client.request('tools/call', { name: 'describe_table', arguments: { table: 'orders' } });
      const text = described.result?.content?.[0].text ?? '';
      expect(text).toContain('orders [table] · SQL · PostgreSQL · db/schema.sql:3');
      expect(text).toContain('user_id int NOT NULL -> users.id');
      expect(text).toContain('Note: Archive, never delete.');
      expect(described.result?.structuredContent).toMatchObject({ id: 'orders', file: 'db/schema.sql', line: 3 });

      const joined = await client.request('tools/call', { name: 'find_join_path', arguments: { tables: ['users', 'products'], dialect: 'sqlite' } });
      expect(joined.result?.structuredContent).toMatchObject({ dialect: 'sqlite', connected: true, paths: [{ tables: ['users', 'orders', 'order_items', 'products'] }] });
      expect(joined.result?.content?.[0].text).toContain('SQL (SQLite):');

      const impact = await client.request('tools/call', { name: 'delete_impact', arguments: { table: 'users' } });
      expect(impact.result?.content?.[0].text).toContain('orders: Deleted (cascade) via orders.user_id -> users.id ON DELETE CASCADE');

      const lint = await client.request('tools/call', { name: 'lint_schema', arguments: {} });
      expect(lint.result?.content?.[0].text).toContain('no-primary-key: Table logs has no primary key. · db/extra.sql:1');
      expect(lint.result?.content?.[0].text).not.toContain('money-float');

      const ddl = await client.request('tools/call', { name: 'generate_ddl', arguments: { dialect: 'sqlite', tables: ['users'] } });
      expect(ddl.result?.content?.[0].text).toContain('CREATE TABLE users (');
      const seed = await client.request('tools/call', { name: 'generate_seed', arguments: { tables: ['users'], rows: 3, format: 'json' } });
      expect(seed.result?.content?.[0].text).toContain('Seed data for 1 table, 3 rows (JSON fixtures):');

      const resource = await client.request('resources/read', { uri: 'dbnext://tables/users' });
      expect(resource.result?.contents?.[0].text).toContain('email varchar(255) NOT NULL UNIQUE');
      expect((await client.request('resources/read', { uri: 'dbnext://tables/nope' })).error?.code).toBe(-32002);

      // a schema file appears on disk: the watcher rescans (debounced) and the table list changes
      writeFileSync(join(project, 'db', 'coupons.sql'), 'CREATE TABLE coupons (id int PRIMARY KEY, code text NOT NULL);\n');
      await client.waitFor((m) => m.method === 'notifications/resources/list_changed', 20_000);
      const listed = await client.request('tools/call', { name: 'list_tables', arguments: { filter: 'coupon' } });
      expect(listed.result?.structuredContent).toMatchObject({ total: 1 });

      expect(client.stderr).toContain('[dbnext mcp] serving');
    } finally {
      client.proc.stdin.end();
    }
    expect(await client.exited).toBe(0);
  }, 60_000);

  it('rejects a missing directory', async () => {
    const proc = spawn(process.execPath, [cli, 'mcp', join(dir, 'missing')], { stdio: ['pipe', 'pipe', 'pipe'] });
    const code = await new Promise((resolve) => proc.on('exit', resolve));
    expect(code).toBe(1);
  });
});
