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
  /** Quote for POSIX shells (macOS, Linux) rather than Windows PowerShell. */
  posix: boolean;
}

export const MCP_SERVER_NAME = 'dbnext';

/**
 * Characters that make a path unsafe to paste into a terminal at all. Control characters (a line
 * feed runs the line). On Windows also cmd.exe's `%VAR%` expansion and its operators: the command
 * is written for PowerShell, but pasted into cmd.exe, where single quotes do not quote, `&`, `|`,
 * `<`, `>` and `^` would run or redirect commands.
 */
const UNSAFE_POSIX = /[\u0000-\u001f\u007f-\u009f]/;
const UNSAFE_WINDOWS = /[\u0000-\u001f\u007f-\u009f%&|<>^]/;

/** PowerShell treats the typographic single quotes like `'`: every one of them is doubled inside '…'. */
const POWERSHELL_QUOTES = /['‘’‚‛]/g;

/**
 * Quotes a path for the shell the command is pasted into, or returns undefined when the path cannot
 * be pasted safely (see UNSAFE_*): then offer the JSON config instead.
 *  - POSIX shells (bash, zsh): double quotes when nothing inside them would be expanded, otherwise
 *    single quotes (`'` written as `'\''`), in which nothing is expanded.
 *  - Windows: PowerShell (VS Code's default terminal) expands `$(…)`, `$var` and backticks inside
 *    double quotes, so the path is single-quoted with quotes doubled; nothing is expanded in it.
 */
export function shellQuote(arg: string, posix: boolean): string | undefined {
  if ((posix ? UNSAFE_POSIX : UNSAFE_WINDOWS).test(arg)) return undefined;
  if (!posix) return `'${arg.replace(POWERSHELL_QUOTES, (q) => q + q)}'`;
  if (!/[$`\\"!]/.test(arg)) return `"${arg}"`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The shell the `claude` command is written for, for messages. */
export function commandShell(posix: boolean): string {
  return posix ? 'a terminal (bash or zsh)' : 'PowerShell';
}

/**
 * The text to paste into a client's configuration (or run, for Claude Code). Undefined only for
 * `claude` when a path cannot be written safely for the shell (see `shellQuote`): the JSON variants
 * (JSON-escaped by JSON.stringify) work for every path.
 */
export function mcpClientConfig(kind: McpClientKind, launch: McpLaunch): string | undefined {
  const args = (folder: string) => [launch.cliPath, 'mcp', folder];
  switch (kind) {
    case 'claude': {
      const cli = shellQuote(launch.cliPath, launch.posix);
      const folder = shellQuote(launch.folder, launch.posix);
      return cli && folder ? `claude mcp add ${MCP_SERVER_NAME} -- node ${cli} mcp ${folder}` : undefined;
    }
    case 'json':
      return JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { command: 'node', args: args(launch.folder) } } }, null, 2);
    case 'vscode':
      return JSON.stringify({ servers: { [MCP_SERVER_NAME]: { type: 'stdio', command: 'node', args: args(launch.folderVariable ?? launch.folder) } } }, null, 2);
  }
}
