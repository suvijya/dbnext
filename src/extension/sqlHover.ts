import * as vscode from 'vscode';
import { CARD_COMMANDS, columnCard, tableCard } from '../core/schemaText';
import type { SchemaContext } from './schemaContext';

/**
 * Schema card on hover: tables and `table.column` / `alias.column` in SQL files, and in SQL
 * embedded in string literals of any language (names introduced by FROM / JOIN / INTO / UPDATE /
 * TABLE / REFERENCES only). The Markdown is trusted for the card's own two commands only.
 */
export class SchemaHoverProvider implements vscode.HoverProvider {
  constructor(private readonly ctx: SchemaContext) {}

  provideHover(doc: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    if (doc.uri.scheme === 'output') return undefined;
    const target = this.ctx.targetAt(doc, position, true);
    const index = this.ctx.index();
    if (!target || !index) return undefined;
    const options = this.ctx.cardOptions(index, true);
    const md = new vscode.MarkdownString(target.column ? columnCard(target.entity, target.column, options) : tableCard(target.entity, options));
    md.isTrusted = { enabledCommands: [...CARD_COMMANDS] };
    return new vscode.Hover(md, target.range);
  }
}
