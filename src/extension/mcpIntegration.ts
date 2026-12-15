import * as vscode from 'vscode';
import { commandShell, mcpClientConfig, type McpClientKind } from '../core/mcpConfig';

/**
 * Node-host-only MCP integration (swapped for mcpIntegrationWeb.ts in the browser build): the
 * `DBNext: Copy MCP Server Config` command, and on VS Code versions with the MCP API a server
 * definition provider that lists the DBNext server (`dist/cli.js mcp <folder>`) for every
 * workspace folder. The provider is opt-in (`dbnext.mcp.registerInVSCode`): inside VS Code the
 * language model tools (`dbnext_*`, see lmTools.ts) already serve agent mode, so listing the server
 * as well would give agents two sets of the same tools.
 */

/** Must match `contributes.mcpServerDefinitionProviders[].id` in package.json. */
const PROVIDER_ID = 'dbnext.mcpServers';
const REGISTER_SETTING = 'dbnext.mcp.registerInVSCode';

function registerInVSCode(): boolean {
  return vscode.workspace.getConfiguration('dbnext.mcp').get<boolean>('registerInVSCode') === true;
}

/** Where problems are reported: the DBNext output channel when the caller passes it. */
export interface McpLog {
  error(message: string, error?: unknown): void;
}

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

export function registerMcpIntegration(context: vscode.ExtensionContext, log?: McpLog): vscode.Disposable[] {
  const disposables = [vscode.commands.registerCommand('dbnext.copyMcpConfig', () => copyMcpConfig(context))];
  const api = mcpApi();
  if (!api) return disposables;
  const changed = new vscode.EventEmitter<void>();
  const version = String(context.extension.packageJSON?.version ?? '');
  const cli = cliPath(context);
  try {
    // Always registered (VS Code waits for the provider it saw in package.json); it lists nothing
    // until the setting is on, and toggling the setting tells VS Code to ask again.
    const registration = api.lm.registerMcpServerDefinitionProvider(PROVIDER_ID, {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions: () => {
        if (!registerInVSCode()) return [];
        const folders = localFolders();
        // process.execPath is VS Code's own runtime; ELECTRON_RUN_AS_NODE makes it plain Node, so no Node install is needed.
        return folders.map(
          (f) => new api.McpStdioServerDefinition(folders.length > 1 ? `DBNext (${f.name})` : 'DBNext', process.execPath, [cli, 'mcp', f.uri.fsPath], { ELECTRON_RUN_AS_NODE: '1' }, version),
        );
      },
    });
    disposables.push(
      registration,
      changed,
      vscode.workspace.onDidChangeWorkspaceFolders(() => changed.fire()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(REGISTER_SETTING)) changed.fire();
      }),
    );
  } catch (e) {
    // An MCP API shape this code does not know: the copy command still works.
    changed.dispose();
    const message = 'Could not register the DBNext MCP server with VS Code ("DBNext: Copy MCP Server Config" still works)';
    if (log) log.error(message, e);
    else console.warn(`DBNext: ${message}:`, e);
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
  const posix = process.platform !== 'win32';
  const items: ClientItem[] = [
    { label: 'Claude Code', description: `claude mcp add … command to run in ${commandShell(posix)}`, client: 'claude' },
    { label: 'Cursor, Windsurf, Claude Desktop, other clients', description: '"mcpServers" JSON block', client: 'json' },
    {
      label: 'VS Code (.vscode/mcp.json)',
      description: '"servers" block',
      detail: !builtIn
        ? undefined
        : registerInVSCode()
          ? 'Not needed in this VS Code: DBNext is already listed in its MCP servers (MCP: List Servers).'
          : `Usually not needed: agent mode already has DBNext's schema tools. To list the server anyway, turn on "${REGISTER_SETTING}".`,
      client: 'vscode',
    },
  ];
  const pick = await vscode.window.showQuickPick(items, { title: 'DBNext: copy the MCP server config for…' });
  if (!pick) return;
  const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
  const launch = {
    cliPath: cliPath(context),
    folder: folder.uri.fsPath,
    folderVariable: multiRoot ? `\${workspaceFolder:${folder.name}}` : '${workspaceFolder}',
    posix,
  };
  let client = pick.client;
  let text = mcpClientConfig(client, launch);
  if (text === undefined) {
    // A path that cannot be pasted into a shell safely (control characters; on Windows % & | < > ^):
    // no command line, but the JSON config, which Claude Code also reads from the project's .mcp.json.
    const copyJson = 'Copy JSON Config';
    const choice = await vscode.window.showWarningMessage(
      `DBNext: the folder or extension path contains characters that are not safe to paste into ${commandShell(posix)}, so no command was copied. Use the JSON config instead: Claude Code reads it from a .mcp.json file in the project folder.`,
      copyJson,
    );
    if (choice !== copyJson) return;
    client = 'json';
    text = mcpClientConfig(client, launch) as string;
  }
  await vscode.env.clipboard.writeText(text);
  const where =
    client === 'claude'
      ? `Run it in ${commandShell(posix)} in the project folder`
      : client === 'vscode'
        ? 'Paste it into .vscode/mcp.json'
        : pick.client === 'claude'
          ? 'Save it as .mcp.json in the project folder'
          : "Paste it into the client's MCP configuration (Cursor: .cursor/mcp.json)";
  void vscode.window.showInformationMessage(
    `DBNext: MCP server config copied. ${where}. It runs "node" (Node.js must be on PATH) and points into this DBNext version's folder, so copy it again after DBNext updates.`,
  );
}
