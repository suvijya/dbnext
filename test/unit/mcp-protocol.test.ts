import { describe, expect, it } from 'vitest';
import { LATEST_PROTOCOL_VERSION, LineSplitter, McpServer, RPC_ERROR, type McpHost } from '../../src/core/mcpProtocol';
import type { SchemaModel } from '../../src/core/model';
import { modelFrom, shopModel } from './mcp-fixture';

interface Message {
  jsonrpc: string;
  id?: string | number | null;
  method?: string;
  result?: Record<string, unknown> & { content?: { text: string }[]; structuredContent?: unknown; isError?: boolean };
  error?: { code: number; message: string; data?: unknown };
}

function setup(host: Partial<McpHost> = {}) {
  const sent: Message[] = [];
  const model = shopModel();
  const server = new McpServer({ name: 'dbnext', version: '9.9.9', workspace: 'shop', send: (m) => sent.push(JSON.parse(m)), host: { model: () => model, ...host } });
  /** Feeds lines and returns what the server sent in response. */
  const feed = async (...lines: (string | object)[]): Promise<Message[]> => {
    const start = sent.length;
    for (const l of lines) await server.handleLine(typeof l === 'string' ? l : JSON.stringify(l));
    return sent.slice(start);
  };
  const request = async (id: number | string, method: string, params?: unknown): Promise<Message> => (await feed({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }))[0];
  return { server, sent, feed, request };
}

const init = (protocolVersion = LATEST_PROTOCOL_VERSION) => ({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } } });

describe('LineSplitter', () => {
  it('reassembles lines split across chunks and accepts CRLF', () => {
    const s = new LineSplitter();
    expect(s.push('{"a":')).toEqual([]);
    expect(s.push('1}\r\n{"b"')).toEqual(['{"a":1}']);
    expect(s.push(':2}\n\n{"c":3}\n{"d"')).toEqual(['{"b":2}', '', '{"c":3}']);
    expect(s.end()).toEqual(['{"d"']);
    expect(s.end()).toEqual([]);
    expect(s.push('x\r')).toEqual([]);
    expect(s.end()).toEqual(['x']);
  });
});

describe('McpServer lifecycle', () => {
  it('initializes with the latest revision and describes itself', async () => {
    const { request, feed, server } = setup();
    const r = await request(1, 'initialize', init().params);
    expect(r).toMatchObject({ jsonrpc: '2.0', id: 1 });
    expect(r.result).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {}, resources: { listChanged: true } },
      serverInfo: { name: 'dbnext', version: '9.9.9' },
    });
    expect(r.result?.instructions).toContain('describe_table');
    for (const tool of ['find_join_path', 'delete_impact', 'lint_schema', 'generate_code', 'generate_ddl', 'generate_seed']) expect(r.result?.instructions).toContain(tool);
    expect(server.initialized).toBe(false);
    expect(await feed({ jsonrpc: '2.0', method: 'notifications/initialized' })).toEqual([]);
    expect(server.initialized).toBe(true);
    expect(await request('p', 'ping')).toEqual({ jsonrpc: '2.0', id: 'p', result: {} });
  });

  it('answers with an older revision the client asks for, and the latest for unknown ones', async () => {
    for (const [asked, answered] of [
      ['2025-03-26', '2025-03-26'],
      ['2024-11-05', '2024-11-05'],
      ['2099-01-01', LATEST_PROTOCOL_VERSION],
    ]) {
      const { request, server } = setup();
      expect((await request(1, 'initialize', init(asked).params)).result?.protocolVersion).toBe(answered);
      expect(server.protocolVersion).toBe(answered);
    }
  });

  it('only sends notifications after the client is initialized', async () => {
    const { server, sent, feed } = setup();
    server.notify('notifications/resources/list_changed');
    expect(sent).toEqual([]);
    await feed(init(), { jsonrpc: '2.0', method: 'notifications/initialized' });
    server.notify('notifications/resources/list_changed');
    expect(sent.at(-1)).toEqual({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
  });
});

describe('McpServer tools and resources', () => {
  it('lists tools with schemas, and strips 2025-06-18 fields for older clients', async () => {
    const { request, feed } = setup();
    await feed(init());
    const tools = (await request(1, 'tools/list')).result?.tools as { name: string; inputSchema: unknown; outputSchema?: unknown; title?: string }[];
    expect(tools.map((t) => t.name)).toContain('describe_table');
    expect(tools.find((t) => t.name === 'describe_table')).toMatchObject({ title: 'Describe a table', outputSchema: { type: 'object' } });

    const old = setup();
    await old.feed(init('2025-03-26'));
    const oldTools = (await old.request(1, 'tools/list')).result?.tools as Record<string, unknown>[];
    expect(oldTools.every((t) => !('outputSchema' in t) && !('title' in t) && 'inputSchema' in t)).toBe(true);
    const call = await old.request(2, 'tools/call', { name: 'describe_table', arguments: { table: 'users' } });
    expect(call.result?.structuredContent).toBeUndefined();
    expect(call.result?.content?.[0].text).toContain('users [table]');
  });

  it('calls tools and returns text plus structured content', async () => {
    const { request, feed } = setup();
    await feed(init());
    const r = await request(7, 'tools/call', { name: 'describe_table', arguments: { table: 'orders' } });
    expect(r.id).toBe(7);
    expect(r.result?.content?.[0].text).toContain('orders [table]');
    expect(r.result?.structuredContent).toMatchObject({ id: 'orders' });
    expect(r.result?.isError).toBeUndefined();
    const noArgs = await request(8, 'tools/call', { name: 'schema_overview' });
    expect(noArgs.result?.content?.[0].text).toContain('"shop"');
  });

  it('reports tool execution errors as isError results', async () => {
    const { request } = setup();
    const r = await request(1, 'tools/call', { name: 'describe_table', arguments: { table: 'nope' } });
    expect(r.error).toBeUndefined();
    expect(r.result?.isError).toBe(true);
    expect(r.result?.content?.[0].text).toContain('No table');

    const failing = setup({
      model: () => {
        throw new Error('EACCES: permission denied');
      },
    });
    const f = await failing.request(2, 'tools/call', { name: 'list_tables', arguments: {} });
    expect(f.result).toMatchObject({ isError: true });
    expect(f.result?.content?.[0].text).toContain('EACCES');
  });

  it('serves resources and the table template', async () => {
    const { request } = setup();
    const list = (await request(1, 'resources/list')).result?.resources as { uri: string }[];
    expect(list.map((r) => r.uri)).toEqual(expect.arrayContaining(['dbnext://schema.json', 'dbnext://schema.mermaid', 'dbnext://schema.dbml', 'dbnext://tables/users']));
    expect((await request(2, 'resources/templates/list')).result?.resourceTemplates).toEqual([expect.objectContaining({ uriTemplate: 'dbnext://tables/{name}' })]);
    const read = await request(3, 'resources/read', { uri: 'dbnext://tables/orders' });
    expect(read.result?.contents).toEqual([{ uri: 'dbnext://tables/orders', mimeType: 'text/plain', text: expect.stringContaining('Columns (4):') }]);
    const json = (await request(4, 'resources/read', { uri: 'dbnext://schema.json' })).result?.contents as { text: string }[];
    expect((JSON.parse(json[0].text) as SchemaModel).entities.length).toBe(5);
  });

  it('runs the rescan tool through the host', async () => {
    let scans = 0;
    const { request } = setup({
      rescan: () => {
        scans++;
        return shopModel();
      },
    });
    const r = await request(1, 'tools/call', { name: 'rescan', arguments: {} });
    expect(scans).toBe(1);
    expect(r.result?.structuredContent).toMatchObject({ changed: false });
  });

  it('applies the Schema Doctor rule levels of the host to lint_schema', async () => {
    const model = modelFrom({ 'db/schema.sql': 'CREATE TABLE logs (message text);' });
    const configured = setup({ model: () => model, lintRules: () => ({ 'no-primary-key': 'error' }) });
    const r = await configured.request(1, 'tools/call', { name: 'lint_schema', arguments: {} });
    expect(r.result?.structuredContent).toMatchObject({ total: 1, findings: [{ rule: 'no-primary-key', severity: 'error' }] });
    const defaults = setup({ model: () => model });
    expect((await defaults.request(1, 'tools/call', { name: 'lint_schema', arguments: {} })).result?.structuredContent).toMatchObject({ findings: [{ severity: 'warning' }] });
  });
});

describe('McpServer JSON-RPC errors', () => {
  it('returns the standard error codes', async () => {
    const { feed, request } = setup();
    const [parse] = await feed('{"jsonrpc":"2.0","id":1,"method":');
    expect(parse).toEqual({ jsonrpc: '2.0', id: null, error: { code: RPC_ERROR.parseError, message: 'Parse error' } });

    expect((await feed({ id: 2, method: 'ping' }))[0]).toMatchObject({ id: 2, error: { code: RPC_ERROR.invalidRequest } });
    expect((await feed({ jsonrpc: '2.0', id: 3, method: 42 }))[0]).toMatchObject({ id: 3, error: { code: RPC_ERROR.invalidRequest } });
    expect((await feed({ jsonrpc: '2.0', id: null, method: 'ping' }))[0]).toMatchObject({ id: null, error: { code: RPC_ERROR.invalidRequest } });
    expect((await feed({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }))[0]).toMatchObject({ id: null, error: { code: RPC_ERROR.invalidRequest } });
    expect((await feed('42'))[0]).toMatchObject({ id: null, error: { code: RPC_ERROR.invalidRequest } });

    expect((await request(4, 'prompts/list')).error).toEqual({ code: RPC_ERROR.methodNotFound, message: 'Method not found: prompts/list' });
    expect((await request(5, 'tools/list', [1, 2])).error?.code).toBe(RPC_ERROR.invalidParams);
    expect((await request(6, 'tools/call', { arguments: {} })).error?.code).toBe(RPC_ERROR.invalidParams);
    expect((await request(7, 'tools/call', { name: 'drop_database' })).error).toMatchObject({ code: RPC_ERROR.invalidParams, message: 'Unknown tool: drop_database' });
    expect((await request(8, 'tools/call', { name: 'describe_table', arguments: 'users' })).error?.code).toBe(RPC_ERROR.invalidParams);
    expect((await request(9, 'resources/read', {})).error?.code).toBe(RPC_ERROR.invalidParams);
    expect((await request(10, 'resources/read', { uri: 'dbnext://nope' })).error).toMatchObject({ code: RPC_ERROR.resourceNotFound, data: { uri: 'dbnext://nope' } });
    expect((await request(11, 'resources/list', { cursor: 'abc' })).error?.code).toBe(RPC_ERROR.invalidParams);
  });

  it('ignores notifications, blank lines and responses, and handles batches', async () => {
    const { feed } = setup();
    expect(await feed('', '   ', { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }, { jsonrpc: '2.0', method: 'unknown/notification' })).toEqual([]);
    expect(await feed({ jsonrpc: '2.0', id: 5, result: {} })).toEqual([]);

    const [batch] = await feed([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'nope' },
    ]);
    expect(batch).toEqual([
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, error: { code: RPC_ERROR.methodNotFound, message: 'Method not found: nope' } },
    ]);
    expect((await feed([]))[0]).toMatchObject({ id: null, error: { code: RPC_ERROR.invalidRequest } });
    expect(await feed([{ jsonrpc: '2.0', method: 'notifications/initialized' }])).toEqual([]);
  });
});
