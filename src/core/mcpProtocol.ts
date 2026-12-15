/**
 * Minimal Model Context Protocol server: newline-delimited JSON-RPC 2.0 (the MCP stdio transport)
 * dispatching to the tools and resources of `mcpTools.ts`. Hand-written instead of using the MCP
 * SDK to stay dependency-free; it implements only what DBNext needs: the lifecycle (`initialize`,
 * `notifications/initialized`, `ping`), tools and resources. Pure TypeScript with no Node APIs:
 * the transport (`src/cli/mcp.ts`) feeds it lines and writes what `send` receives.
 */

import { MCP_RESOURCE_TEMPLATES, MCP_TOOLS, ToolError, callTool, findTool, listResources, mcpInstructions, readResource, type McpTool, type McpToolContext, type McpToolResult } from './mcpTools';
import type { RuleId, RuleLevel } from './lint';
import type { SchemaModel } from './model';
import type { Notes } from './notes';

/** Newest revision first; an older one is answered when the client asks for it. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

/** `outputSchema`, `structuredContent` and `title` exist since this revision. */
const STRUCTURED_SINCE = '2025-06-18';

export const RPC_ERROR = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  /** MCP: `resources/read` of an unknown URI. */
  resourceNotFound: -32002,
} as const;

type RequestId = string | number;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: RequestId | null;
  result?: unknown;
  error?: JsonRpcError;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export interface McpHost {
  /** The current model; may scan on first use. A failure is reported to the client. */
  model(): SchemaModel | Promise<SchemaModel>;
  notes?(): Notes | undefined;
  /** Scans again and returns the new model (the `rescan` tool). */
  rescan?(): SchemaModel | Promise<SchemaModel>;
  /** Schema Doctor rule levels configured for the project (`dbnext.lint.rules`), for `lint_schema`. */
  lintRules?(): Partial<Record<RuleId, RuleLevel>> | undefined;
}

export interface McpServerOptions {
  name: string;
  version: string;
  /** Project name shown in the `initialize` instructions. */
  workspace: string;
  host: McpHost;
  /** Writes one serialized message; the transport adds the newline. */
  send: (message: string) => void;
  /** Diagnostics (stderr in the CLI); never sent to the client. */
  log?: (message: string) => void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function errorResponse(id: RequestId | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Splits a byte stream decoded to text into lines. Keeps a partial last line until the next chunk,
 * accepts `\r\n` and ignores nothing else: blank lines are returned and skipped by the server.
 * (MCP messages never contain raw newlines: JSON escapes them inside strings.)
 */
export class LineSplitter {
  private buffer = '';

  push(chunk: string): string[] {
    if (!chunk.includes('\n')) {
      this.buffer += chunk;
      return [];
    }
    const parts = (this.buffer + chunk).split('\n');
    this.buffer = parts.pop() ?? '';
    return parts.map((p) => (p.endsWith('\r') ? p.slice(0, -1) : p));
  }

  /** The unterminated last line at end of input, if any. */
  end(): string[] {
    const rest = this.buffer.replace(/\r$/, '');
    this.buffer = '';
    return rest.trim() ? [rest] : [];
  }
}

export class McpServer {
  private version = LATEST_PROTOCOL_VERSION;
  private ready = false;

  constructor(private readonly options: McpServerOptions) {}

  /** Protocol revision agreed with the client during `initialize`. */
  get protocolVersion(): string {
    return this.version;
  }

  /** The client sent `notifications/initialized`. */
  get initialized(): boolean {
    return this.ready;
  }

  /** Handles one input line and sends the response, if any. Never throws. */
  async handleLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      this.write(errorResponse(null, RPC_ERROR.parseError, 'Parse error'));
      return;
    }
    try {
      const response = await this.handleMessage(value);
      if (response !== undefined) this.write(response);
    } catch (e) {
      this.options.log?.(`unexpected failure: ${messageOf(e)}`);
    }
  }

  /** Handles a parsed message or batch; returns the response(s) (none for notifications). */
  async handleMessage(value: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | undefined> {
    if (!Array.isArray(value)) return this.handleOne(value);
    if (!value.length) return errorResponse(null, RPC_ERROR.invalidRequest, 'Invalid Request: empty batch');
    const out: JsonRpcResponse[] = [];
    for (const item of value) {
      const r = await this.handleOne(item);
      if (r) out.push(r);
    }
    return out.length ? out : undefined;
  }

  /** Sends a notification to the client (only once the session is initialized). */
  notify(method: string, params?: Record<string, unknown>): void {
    if (this.ready) this.write(params ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method });
  }

  private write(message: unknown): void {
    this.options.send(JSON.stringify(message));
  }

  private async handleOne(msg: unknown): Promise<JsonRpcResponse | undefined> {
    if (!isObject(msg)) return errorResponse(null, RPC_ERROR.invalidRequest, 'Invalid Request: expected an object');
    const hasId = 'id' in msg;
    const id = isRequestId(msg.id) ? msg.id : null;
    const method = msg.method;
    const params = msg.params;
    if (msg.jsonrpc !== '2.0') return errorResponse(id, RPC_ERROR.invalidRequest, 'Invalid Request: jsonrpc must be "2.0"');
    if (typeof method !== 'string') {
      // A response to a server-to-client request: this server sends none, so there is nothing to match.
      if (hasId && ('result' in msg || 'error' in msg)) return undefined;
      return errorResponse(id, RPC_ERROR.invalidRequest, 'Invalid Request: method must be a string');
    }
    if (!hasId) {
      this.onNotification(method);
      return undefined;
    }
    if (id === null) return errorResponse(null, RPC_ERROR.invalidRequest, 'Invalid Request: id must be a string or a number');
    if (params !== undefined && !isObject(params)) return errorResponse(id, RPC_ERROR.invalidParams, 'Invalid params: params must be an object');
    try {
      return { jsonrpc: '2.0', id, result: await this.onRequest(method, params ?? {}) };
    } catch (e) {
      if (e instanceof RpcError) return errorResponse(id, e.code, e.message, e.data);
      this.options.log?.(`${method} failed: ${messageOf(e)}`);
      return errorResponse(id, RPC_ERROR.internalError, `Internal error: ${messageOf(e)}`);
    }
  }

  private onNotification(method: string): void {
    if (method === 'notifications/initialized') this.ready = true;
    // Everything else (notifications/cancelled, roots/list_changed…) needs no action: requests run to completion quickly.
  }

  private async onRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: MCP_TOOLS.map((t) => this.toolForClient(t)) };
      case 'tools/call':
        return this.callTool(params);
      case 'resources/list':
        return this.listResources(params);
      case 'resources/templates/list':
        return { resourceTemplates: MCP_RESOURCE_TEMPLATES };
      case 'resources/read':
        return this.readResource(params);
      default:
        throw new RpcError(RPC_ERROR.methodNotFound, `Method not found: ${method}`);
    }
  }

  private initialize(params: Record<string, unknown>): unknown {
    const requested = params.protocolVersion;
    this.version = typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
    return {
      protocolVersion: this.version,
      capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: true } },
      serverInfo: { name: this.options.name, title: 'DBNext database map', version: this.options.version },
      instructions: mcpInstructions(this.options.workspace),
    };
  }

  /** Clients of older revisions get the fields they know (they would ignore the rest, but it costs tokens). */
  private get legacy(): boolean {
    return this.version < STRUCTURED_SINCE;
  }

  private toolForClient(tool: McpTool): Record<string, unknown> {
    if (!this.legacy) return { ...tool };
    const { title: _title, outputSchema: _outputSchema, ...rest } = tool;
    return rest;
  }

  private async context(): Promise<McpToolContext> {
    const host = this.options.host;
    const model = await host.model();
    return { model, notes: host.notes?.(), rescan: host.rescan ? () => host.rescan!() : undefined, lintRules: host.lintRules?.() };
  }

  private async callTool(params: Record<string, unknown>): Promise<McpToolResult> {
    const name = params.name;
    if (typeof name !== 'string') throw new RpcError(RPC_ERROR.invalidParams, 'Invalid params: "name" must be a string');
    if (!findTool(name)) throw new RpcError(RPC_ERROR.invalidParams, `Unknown tool: ${name}`, { tools: MCP_TOOLS.map((t) => t.name) });
    const args = params.arguments;
    if (args !== undefined && args !== null && !isObject(args)) throw new RpcError(RPC_ERROR.invalidParams, 'Invalid params: "arguments" must be an object');
    let result: McpToolResult;
    try {
      result = await callTool(await this.context(), name, args ?? {});
    } catch (e) {
      // The model itself could not be produced (e.g. the scan failed): a tool execution error.
      result = { content: [{ type: 'text', text: `DBNext could not scan the project: ${messageOf(e)}` }], isError: true };
    }
    if (!this.legacy || !result.structuredContent) return result;
    const { structuredContent: _structured, ...rest } = result;
    return rest;
  }

  private async listResources(params: Record<string, unknown>): Promise<unknown> {
    const cursor = params.cursor;
    if (cursor !== undefined && typeof cursor !== 'string') throw new RpcError(RPC_ERROR.invalidParams, 'Invalid params: "cursor" must be a string');
    const { model } = await this.context();
    try {
      return listResources(model, cursor);
    } catch (e) {
      if (e instanceof ToolError) throw new RpcError(RPC_ERROR.invalidParams, `Invalid params: ${e.message}`);
      throw e;
    }
  }

  private async readResource(params: Record<string, unknown>): Promise<unknown> {
    const uri = params.uri;
    if (typeof uri !== 'string' || !uri) throw new RpcError(RPC_ERROR.invalidParams, 'Invalid params: "uri" must be a string');
    const contents = readResource(await this.context(), uri);
    if (!contents) throw new RpcError(RPC_ERROR.resourceNotFound, `Resource not found: ${uri}`, { uri });
    return { contents: [contents] };
  }
}
