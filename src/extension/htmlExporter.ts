import * as vscode from 'vscode';
import { buildInteractiveHtml, normalizeSourceLinkBase } from '../core/htmlExport';
import type { SchemaModel } from '../core/model';
import type { Notes } from '../core/notes';
import type { Layout } from '../core/protocol';
import type { SavedView } from '../core/views';
import type { Log } from './log';

export interface HtmlExportInput {
  extensionUri: vscode.Uri;
  model: SchemaModel;
  notes: Notes;
  views: SavedView[];
  layout: Layout;
  log: Log;
}

/**
 * Reads the webview bundle the page inlines. `workspace.fs` (not Node's fs) so this also works in the
 * web build (vscode.dev), where the extension's files are not on a local disk.
 */
async function readWebviewBundle(extensionUri: vscode.Uri): Promise<{ js: string; css: string }> {
  const base = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
  const read = async (name: string) => new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(base, name)));
  const [js, css] = await Promise.all([read('main.js'), read('main.css')]);
  return { js, css };
}

/** The `dbnext.export.sourceLinkBase` setting, or undefined (with a warning when it is set but unusable). */
function sourceLinkBase(log: Log): string | undefined {
  const raw = vscode.workspace.getConfiguration('dbnext').get<unknown>('export.sourceLinkBase');
  const base = normalizeSourceLinkBase(raw);
  if (!base && typeof raw === 'string' && raw.trim()) {
    log.warn(`Ignoring dbnext.export.sourceLinkBase "${raw.slice(0, 200)}": expected an http(s) URL without ? or #.`);
    void vscode.window.showWarningMessage('DBNext: "dbnext.export.sourceLinkBase" is not an http(s) URL; the page will show file paths instead of links.');
  }
  return base;
}

/**
 * `DBNext: Export Interactive HTML…`: asks where to save, then writes one self-contained page with
 * the interactive map (see src/core/htmlExport.ts). Returns the written file, or undefined when cancelled.
 */
export async function exportInteractiveHtml(input: HtmlExportInput): Promise<vscode.Uri | undefined> {
  const linkBase = sourceLinkBase(input.log);
  const folder = vscode.workspace.workspaceFolders?.[0];
  const uri = await vscode.window.showSaveDialog({
    defaultUri: folder ? vscode.Uri.joinPath(folder.uri, 'dbmap.html') : undefined,
    filters: { 'HTML page': ['html', 'htm'] },
    saveLabel: 'Export',
    title: 'Export Interactive HTML',
  });
  if (!uri) return undefined;
  const bundle = await readWebviewBundle(input.extensionUri);
  const name = input.model.workspaceName || vscode.workspace.name || 'Database';
  const html = buildInteractiveHtml({
    model: input.model,
    notes: input.notes,
    views: input.views,
    layout: input.layout,
    webviewJs: bundle.js,
    webviewCss: bundle.css,
    title: `${name} – DB Map`,
    generatedAt: new Date(),
    sourceLinkBase: linkBase,
  });
  await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(html));
  input.log.info(`Exported the interactive map to ${vscode.workspace.asRelativePath(uri)} (${Math.round(html.length / 1024)} KB).`);
  // Only local files can be handed to the browser; in vscode.dev the file lives in the virtual workspace.
  const actions = uri.scheme === 'file' ? ['Open in Browser'] : [];
  // The link base comes from settings (workspace settings only in trusted workspaces): say where links go.
  const links = linkBase ? ` "Go to definition" links open ${linkBase}/… (setting dbnext.export.sourceLinkBase).` : '';
  const pick = await vscode.window.showInformationMessage(`DBNext: interactive map saved to ${vscode.workspace.asRelativePath(uri)}.${links}`, ...actions);
  if (pick === 'Open in Browser') await vscode.env.openExternal(uri);
  return uri;
}
