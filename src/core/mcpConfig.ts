/**
 * Client configuration snippets for the DBNext MCP server (`DBNext: Copy MCP Server Config`).
 * Pure string building so it can be unit-tested; the extension supplies the paths.
 */

export type McpClientKind = 'claude' | 'json' | 'vscode';

export interface McpLaunch {
  /** Absolute path of the bundled `dist/cli.js`. */
  cliPath: string;
  /** Absolute path of the folder to map. */
  folder: string;
  /** What `.vscode/mcp.json` should use for the folder, e.g. `${workspaceFolder}`. Defaults to `folder`. */
  folderVariable?: string;
  /** Quote for POSIX shells (macOS, Linux) rather than Windows. */
  posix: boolean;
}

export const MCP_SERVER_NAME = 'dbnext';

/**
 * Quotes a path for a shell command line. Double quotes as long as nothing inside them would be
 * expanded; POSIX paths with `$`, backticks, `\`, `"` or `!` get single quotes instead.
 */
export function shellQuote(arg: string, posix: boolean): string {
  if (!posix) return `"${arg.replace(/"/g, '')}"`;
  if (!/[$`\\"!]/.test(arg)) return `"${arg}"`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The text to paste into a client's configuration (or run, for Claude Code). */
export function mcpClientConfig(kind: McpClientKind, launch: McpLaunch): string {
  const args = (folder: string) => [launch.cliPath, 'mcp', folder];
  switch (kind) {
    case 'claude':
      return `claude mcp add ${MCP_SERVER_NAME} -- node ${shellQuote(launch.cliPath, launch.posix)} mcp ${shellQuote(launch.folder, launch.posix)}`;
    case 'json':
      return JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { command: 'node', args: args(launch.folder) } } }, null, 2);
    case 'vscode':
      return JSON.stringify({ servers: { [MCP_SERVER_NAME]: { type: 'stdio', command: 'node', args: args(launch.folderVariable ?? launch.folder) } } }, null, 2);
  }
}
