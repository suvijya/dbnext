/** Web build replacement for mcpIntegration.ts: the MCP server is a local Node.js process, which a browser cannot start. */
import * as vscode from 'vscode';

export function registerMcpIntegration(_context: vscode.ExtensionContext, _log?: { error(message: string, error?: unknown): void }): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('dbnext.copyMcpConfig', () => {
      void vscode.window.showInformationMessage(
        'DBNext: the MCP server for AI coding agents runs as a local Node.js process, so it is only available in desktop VS Code (or with `node dist/cli.js mcp <folder>`), not in the browser.',
      );
    }),
  ];
}
