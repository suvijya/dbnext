import * as vscode from 'vscode';
import { mcpClientConfig, type McpClientKind } from '../core/mcpConfig';

/**
 * Desktop-only MCP integration (swapped for mcpIntegrationWeb.ts in the browser build): the
 * `DBNext: Copy MCP Server Config` command, and on VS Code versions with the MCP API a server
 * definition provider, so the DBNext server shows up in VS Code's MCP server list for every
 * workspace folder without any configuration. The server is `dist/cli.js mcp <folder>`.
 */

/** Must match `contributes.mcpServerDefinitionProviders[].id` in package.json. */
const PROVIDER_ID = 'dbnext.mcpServers';

// Narrow local view of the MCP API (VS Code 1.101+). @types/vscode is pinned to 1.80 because
// engines.vscode is ^1.80.0, so the API is feature-detected at runtime instead of typed.
type McpEnv = Record<string, string | number | null>;

interface McpServerDefinitionProvider {
  readonly onDidChangeMcpServerDefinitions?: vscode.Event<void>;
  provideMcpServerDefinitions(token: vscode.CancellationToken): object[];
}

interface McpApi {
  lm: { registerMcpServerDefinitionProvider(id: string, provider: McpServerDefinitionProvider): vscode.Disposable };
  McpStdioServerDefinition: new (label: string, command: string, args?: string[], env?: McpEnv, version?: string) => object;
}

function mcpApi(): McpApi | undefined {
  const api = vscode as unknown as { lm?: { registerMcpServerDefinitionProvider?: unknown }; McpStdioServerDefinition?: unknown };
  if (typeof api.lm?.registerMcpServerDefinitionProvider !== 'function' || typeof api.McpStdioServerDefinition !== 'function') return undefined;
  return api as unknown as McpApi;
}

function cliPath(context: vscode.ExtensionContext): string {
  return vscode.Uri.joinPath(context.extensionUri, 'dist', 'cli.js').fsPath;
}

function localFolders(): vscode.WorkspaceFolder[] {
  return (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
}

export function registerMcpIntegration(context: vscode.ExtensionContext): vscode.Disposable[] {
  const disposables = [vscode.commands.registerCommand('dbnext.copyMcpConfig', () => copyMcpConfig(context))];
  const api = mcpApi();
  if (!api) return disposables;
  const changed = new vscode.EventEmitter<void>();
  const version = String(context.extension.packageJSON?.version ?? '');
  const cli = cliPath(context);
  try {
    const registration = api.lm.registerMcpServerDefinitionProvider(PROVIDER_ID, {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions: () => {
        const folders = localFolders();
        // process.execPath is VS Code's own runtime; ELECTRON_RUN_AS_NODE makes it plain Node, so no Node install is needed.
        return folders.map(
          (f) => new api.McpStdioServerDefinition(folders.length > 1 ? `DBNext (${f.name})` : 'DBNext', process.execPath, [cli, 'mcp', f.uri.fsPath], { ELECTRON_RUN_AS_NODE: '1' }, version),
        );
      },
    });
    disposables.push(registration, changed, vscode.workspace.onDidChangeWorkspaceFolders(() => changed.fire()));
  } catch {
    // An MCP API shape this code does not know: the copy command still works.
    changed.dispose();
  }
  return disposables;
}

interface ClientItem extends vscode.QuickPickItem {
  client: McpClientKind;
}

async function copyMcpConfig(context: vscode.ExtensionContext): Promise<void> {
  const folders = localFolders();
  if (!folders.length) {
    void vscode.window.showWarningMessage('DBNext: open a local folder first. The MCP server maps a folder on this machine.');
    return;
  }
  const folder = folders.length === 1 ? folders[0] : await vscode.window.showQuickPick(
    folders.map((f) => ({ label: f.name, description: f.uri.fsPath, folder: f })),
    { title: 'DBNext: which folder should the MCP server map?' },
  ).then((p) => p?.folder);
  if (!folder) return;
  const builtIn = !!mcpApi();
  const items: ClientItem[] = [
    { label: 'Claude Code', description: 'claude mcp add … command to run in a terminal', client: 'claude' },
    { label: 'Cursor, Windsurf, Claude Desktop, other clients', description: '"mcpServers" JSON block', client: 'json' },
    {
      label: 'VS Code (.vscode/mcp.json)',
      description: '"servers" block',
      detail: builtIn ? 'Not needed in this VS Code: DBNext is already listed in its MCP servers (MCP: List Servers).' : undefined,
      client: 'vscode',
    },
  ];
  const pick = await vscode.window.showQuickPick(items, { title: 'DBNext: copy the MCP server config for…' });
  if (!pick) return;
  const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
  const text = mcpClientConfig(pick.client, {
    cliPath: cliPath(context),
    folder: folder.uri.fsPath,
    folderVariable: multiRoot ? `\${workspaceFolder:${folder.name}}` : '${workspaceFolder}',
    posix: process.platform !== 'win32',
  });
  await vscode.env.clipboard.writeText(text);
  const where =
    pick.client === 'claude' ? 'Run it in a terminal in the project folder' : pick.client === 'vscode' ? 'Paste it into .vscode/mcp.json' : "Paste it into the client's MCP configuration (Cursor: .cursor/mcp.json)";
  void vscode.window.showInformationMessage(
    `DBNext: MCP server config copied. ${where}. It runs "node" (Node.js must be on PATH) and points into this DBNext version's folder, so copy it again after DBNext updates.`,
  );
}
