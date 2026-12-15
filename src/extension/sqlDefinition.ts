import * as vscode from 'vscode';
import type { SchemaContext } from './schemaContext';

/**
 * Go to Definition for table and column names in SQL files: jumps to where the scan found the
 * table (or column) declared, which may be a migration, an ORM model or a schema file.
 */
export class SqlDefinitionProvider implements vscode.DefinitionProvider {
  constructor(private readonly ctx: SchemaContext) {}

  provideDefinition(doc: vscode.TextDocument, position: vscode.Position): vscode.Definition | undefined {
    const target = this.ctx.targetAt(doc, position, false);
    if (!target) return undefined;
    const ref = target.column?.source ?? target.entity.source;
    return ref ? this.ctx.location(ref) : undefined;
  }
}
