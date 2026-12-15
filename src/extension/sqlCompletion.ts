import * as vscode from 'vscode';
import { sqlCompletions, type SqlCandidate } from '../core/sqlCompletion';
import { columnCard, tableCard } from '../core/schemaText';
import type { SchemaContext } from './schemaContext';

const KINDS: Readonly<Record<SqlCandidate['kind'], vscode.CompletionItemKind>> = {
  table: vscode.CompletionItemKind.Struct,
  view: vscode.CompletionItemKind.Interface,
  collection: vscode.CompletionItemKind.Module,
  column: vscode.CompletionItemKind.Field,
};

/** Lines before and after the cursor handed to the (window-based) SQL analysis. */
const WINDOW_LINES = 400;

/**
 * Schema-aware completion in SQL files: table names after FROM / JOIN / INTO / UPDATE / TABLE,
 * columns after `table.` / `alias.`, and bare column names of the statement's tables. The card
 * shown as documentation is rendered lazily in `resolveCompletionItem`.
 */
export class SqlCompletionProvider implements vscode.CompletionItemProvider {
  private readonly candidates = new WeakMap<vscode.CompletionItem, SqlCandidate>();

  constructor(private readonly ctx: SchemaContext) {}

  provideCompletionItems(doc: vscode.TextDocument, position: vscode.Position): vscode.CompletionItem[] | undefined {
    const index = this.ctx.index();
    if (!index) return undefined;
    const first = Math.max(0, position.line - WINDOW_LINES);
    const last = Math.min(doc.lineCount - 1, position.line + WINDOW_LINES);
    const base = doc.offsetAt(new vscode.Position(first, 0));
    const text = doc.getText(new vscode.Range(first, 0, last, doc.lineAt(last).text.length));
    const list = sqlCompletions(index, text, doc.offsetAt(position) - base);
    if (!list?.length) return undefined;
    return list.map((c) => {
      const item = new vscode.CompletionItem(c.description ? { label: c.label, description: c.description } : c.label, KINDS[c.kind]);
      item.detail = c.detail;
      item.insertText = c.insertText;
      item.filterText = c.filterText;
      item.sortText = c.sortText;
      this.candidates.set(item, c);
      return item;
    });
  }

  resolveCompletionItem(item: vscode.CompletionItem): vscode.CompletionItem {
    const c = this.candidates.get(item);
    const index = this.ctx.index();
    if (c && index) {
      const options = this.ctx.cardOptions(index, false);
      item.documentation = new vscode.MarkdownString(c.column ? columnCard(c.entity, c.column, options) : tableCard(c.entity, options));
    }
    return item;
  }
}
