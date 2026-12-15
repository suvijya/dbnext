import * as vscode from 'vscode';
import { qualifiedName } from '../core/format';
import type { Entity } from '../core/model';
import { decodeText, globGroup } from '../core/scan';
import { createUsageMatcher, findUsagesInText, usageIncludeGlob, usageTerms, type UsageMatch, type UsageMatcher } from '../core/usages';
import { readConfig, type DbNextConfig } from './config';
import { pickEntity } from './goToTable';
import { NO_SCHEMA, type SchemaContext } from './schemaContext';
import { excludePatterns } from './scanner';

/** Results shown at most: the references peek gets slow and unhelpful beyond this. */
export const MAX_USAGES = 500;
/** Files searched at most. */
const MAX_FILES = 20_000;
const CONCURRENCY = 16;

interface Hit {
  uri: vscode.Uri;
  match: UsageMatch;
}

interface SearchResult {
  hits: Hit[];
  files: number;
  truncated: boolean;
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Text of a file: the open editor's (possibly unsaved) text, else the file on disk; undefined for binary or too large files. */
async function readText(uri: vscode.Uri, open: ReadonlyMap<string, vscode.TextDocument>, maxBytes: number): Promise<string | undefined> {
  const doc = open.get(uri.toString());
  if (doc) return doc.getText();
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.type & vscode.FileType.Directory || stat.size > maxBytes) return undefined;
    return decodeText(await vscode.workspace.fs.readFile(uri));
  } catch {
    return undefined; // deleted or unreadable since the search
  }
}

/** Searches the workspace's code files (dbnext.exclude and the scanner's default excludes apply). */
async function searchWorkspace(
  matcher: UsageMatcher,
  config: DbNextConfig,
  token: vscode.CancellationToken,
  progress: vscode.Progress<{ message?: string }>,
): Promise<SearchResult | undefined> {
  const exclude = globGroup(excludePatterns(config));
  const uris = await vscode.workspace.findFiles(usageIncludeGlob(), exclude || undefined, MAX_FILES, token);
  if (token.isCancellationRequested) return undefined;
  uris.sort((a, b) => (a.toString() < b.toString() ? -1 : a.toString() > b.toString() ? 1 : 0));
  const open = new Map(vscode.workspace.textDocuments.map((d) => [d.uri.toString(), d] as const));
  const maxBytes = config.maxFileSizeKB * 1024;
  const perFile: Hit[][] = new Array(uris.length);
  let next = 0;
  let total = 0;
  let searched = 0;
  let lastYield = Date.now();

  const worker = async () => {
    while (next < uris.length && total < MAX_USAGES && !token.isCancellationRequested) {
      const i = next++;
      const uri = uris[i];
      const text = await readText(uri, open, maxBytes);
      searched++;
      if (text !== undefined) {
        const matches = findUsagesInText(text, matcher, MAX_USAGES + 1);
        if (matches.length) {
          perFile[i] = matches.map((match) => ({ uri, match }));
          total += matches.length;
        }
      }
      if (searched % 200 === 0) progress.report({ message: `${searched} of ${uris.length} files, ${total} usages` });
      if (Date.now() - lastYield > 25) {
        await yieldToEventLoop(); // keep the extension host responsive
        lastYield = Date.now();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, uris.length) }, worker));
  if (token.isCancellationRequested) return undefined;
  // Workers take files in order, so every file before the last one taken has been searched:
  // the first MAX_USAGES hits in path order are exact.
  const hits = perFile.flatMap((list) => list ?? []);
  return { hits: hits.slice(0, MAX_USAGES), files: searched, truncated: hits.length > MAX_USAGES || (total >= MAX_USAGES && next < uris.length) };
}

function toLocation(hit: Hit): vscode.Location {
  const { line, character, length } = hit.match;
  return new vscode.Location(hit.uri, new vscode.Range(line, character, line, character + length));
}

function isLocation(value: unknown): value is vscode.Location {
  return value instanceof vscode.Location;
}

/** Quick pick of the results, for when no editor is open to host the references peek. */
async function showPick(name: string, hits: readonly Hit[]): Promise<void> {
  const items = hits.map((hit) => ({
    label: `$(references) ${vscode.workspace.asRelativePath(hit.uri)}:${hit.match.line + 1}`,
    description: hit.match.preview.replace(/\$\(/g, '$​('),
    hit,
  }));
  const picked = await vscode.window.showQuickPick(items, { title: `DBNext: usages of ${name}`, matchOnDescription: true });
  if (!picked) return;
  const location = toLocation(picked.hit);
  await vscode.window.showTextDocument(location.uri, { selection: location.range, preview: true });
}

/**
 * `DBNext: Find Usages of Table`. `arg` is an entity id (CodeLens), a sidebar tree node, or
 * nothing (a table picker opens). `anchor` is where the references peek opens; by default the
 * cursor of the active editor, and a quick pick replaces the peek when no editor is open.
 * Resolves to the locations found (undefined when cancelled).
 */
export async function findUsages(ctx: SchemaContext, arg?: unknown, anchor?: unknown): Promise<vscode.Location[] | undefined> {
  if (!ctx.index()) {
    void vscode.window.showInformationMessage(NO_SCHEMA);
    return undefined;
  }
  const entity: Entity | undefined = ctx.entityOf(arg) ?? (await pickEntity(ctx, 'DBNext: find usages of a table'));
  if (!entity) return undefined;
  const name = qualifiedName(entity);
  const terms = usageTerms(entity);
  const matcher = createUsageMatcher(terms);
  const config = readConfig();
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `DBNext: finding usages of ${name}`, cancellable: true },
    (progress, token) => searchWorkspace(matcher, config, token, progress),
  );
  if (!result) return undefined;
  const locations = result.hits.map(toLocation);
  const searchedFor = terms.slice(0, 6).map((t) => t.text).join(', ');
  if (!locations.length) {
    void vscode.window.showInformationMessage(`DBNext: no usages of ${name} (${searchedFor}) found in ${result.files} files.`);
    return locations;
  }
  if (result.truncated) {
    void vscode.window.showInformationMessage(`DBNext: showing the first ${MAX_USAGES} usages of ${name}.`);
  }
  const editor = vscode.window.activeTextEditor;
  const at = isLocation(anchor) ? anchor : editor ? new vscode.Location(editor.document.uri, editor.selection.active) : undefined;
  if (at) {
    await vscode.commands.executeCommand('editor.action.showReferences', at.uri, at.range.start, locations);
  } else {
    void showPick(name, result.hits);
  }
  return locations;
}
