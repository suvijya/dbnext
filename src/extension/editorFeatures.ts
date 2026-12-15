import * as vscode from 'vscode';
import { SchemaCodeLensProvider } from './codeLens';
import { findUsages } from './findUsages';
import { goToTable } from './goToTable';
import { SchemaContext, SQL_SELECTOR, type EditorHost } from './schemaContext';
import { SqlCompletionProvider } from './sqlCompletion';
import { SqlDefinitionProvider } from './sqlDefinition';
import { SchemaHoverProvider } from './sqlHover';

/**
 * Brings the schema into the code editor: CodeLens above table definitions, hovers and go to
 * definition for table / column names, SQL completion, `Go to Table…` and `Find Usages of Table`.
 * Everything reads the in-memory model; nothing rescans. Works in the web build and in untrusted
 * workspaces (read-only, `workspace.fs` only).
 */
export function registerEditorFeatures(host: EditorHost): vscode.Disposable[] {
  const ctx = new SchemaContext(host);
  const codeLens = new SchemaCodeLensProvider(ctx);
  return [
    codeLens,
    // Every document: lenses appear only in files the scan read (checked per document).
    vscode.languages.registerCodeLensProvider('*', codeLens),
    // Every language: SQL files, and SQL inside string literals elsewhere.
    vscode.languages.registerHoverProvider('*', new SchemaHoverProvider(ctx)),
    vscode.languages.registerDefinitionProvider(SQL_SELECTOR, new SqlDefinitionProvider(ctx)),
    vscode.languages.registerCompletionItemProvider(SQL_SELECTOR, new SqlCompletionProvider(ctx), '.'),
    vscode.commands.registerCommand('dbnext.goToTable', () => goToTable(ctx)),
    vscode.commands.registerCommand('dbnext.findUsages', (arg?: unknown, anchor?: unknown) => findUsages(ctx, arg, anchor)),
  ];
}
