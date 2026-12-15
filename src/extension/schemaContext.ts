import * as vscode from 'vscode';
import { stringLiteralAt } from '../core/embeddedSql';
import type { Entity, SchemaModel, SourceRef } from '../core/model';
import type { Notes } from '../core/notes';
import { resolveIdentifier, SchemaIndex, type ResolvedIdentifier } from '../core/schemaIndex';
import type { CardOptions } from '../core/schemaText';
import { identifierAt, statementAt, tableRefs } from '../core/sqlContext';
import { isSchemaNode } from './treeView';

/** What the editor features need from the extension (implemented by the Controller). */
export interface EditorHost {
  readonly model: SchemaModel | undefined;
  readonly onDidChange: vscode.Event<void>;
  getNotes(): Notes;
  /** Maps a model path (`SourceRef.file`) to the URI of the workspace file. */
  resolveFile(file: string): vscode.Uri | undefined;
  openSource(ref: SourceRef, beside: boolean): Promise<void>;
  openMap(entityId?: string): void;
}

export const NO_SCHEMA = 'DBNext: no database schema has been found in this workspace yet.';

/** Language ids of SQL dialects (built-in `sql` plus the common SQL extensions). */
const SQL_LANGUAGES = ['sql', 'mysql', 'pgsql', 'postgres', 'postgresql', 'plsql', 'oraclesql', 'tsql', 'mssql', 'sqlite', 'snowflake-sql', 'bigquery', 'jinja-sql'];

/** Documents that are SQL files: SQL language modes, and `*.sql` whatever mode they are in. */
export const SQL_SELECTOR: vscode.DocumentSelector = [...SQL_LANGUAGES.map((language) => ({ language })), { pattern: '**/*.sql' }];

export function isSqlDocument(doc: vscode.TextDocument): boolean {
  return SQL_LANGUAGES.includes(doc.languageId) || /\.sql$/i.test(doc.uri.path);
}

/** Lines around the cursor that SQL analysis looks at: a statement never needs more, huge files stay fast. */
const WINDOW_LINES = 400;

function sameUri(a: vscode.Uri, b: vscode.Uri): boolean {
  if (a.toString() === b.toString()) return true;
  // Drive letters and percent-encoding can differ in case between APIs on Windows.
  return a.scheme === b.scheme && a.authority.toLowerCase() === b.authority.toLowerCase() && a.path.toLowerCase() === b.path.toLowerCase();
}

/** A table or column found under the cursor, with the source range of the identifier. */
export interface EditorTarget extends ResolvedIdentifier {
  range: vscode.Range;
}

/** Shared state of the editor features: the index of the current model and document ↔ model mapping. */
export class SchemaContext {
  private indexed: { model: SchemaModel; index: SchemaIndex } | undefined;

  constructor(readonly host: EditorHost) {}

  /** Index of the current model (rebuilt only when the model object changes). */
  index(): SchemaIndex | undefined {
    const model = this.host.model;
    if (!model?.entities.length) return undefined;
    if (this.indexed?.model !== model) this.indexed = { model, index: new SchemaIndex(model) };
    return this.indexed.index;
  }

  cardOptions(index: SchemaIndex, links: boolean): CardOptions {
    return { relations: index.relations, nameOf: (id) => index.nameOf(id), notes: this.host.getNotes(), links };
  }

  /**
   * The model path (`SourceRef.file`) of a document, or undefined when the document is not a
   * scanned workspace file. Uses the scanner's own `asRelativePath` (folder-name prefix in
   * multi-root workspaces) and checks that the path maps back to this very document.
   */
  modelPathOf(doc: vscode.TextDocument): string | undefined {
    const rel = vscode.workspace.asRelativePath(doc.uri);
    const uri = this.host.resolveFile(rel);
    return uri && sameUri(uri, doc.uri) ? rel : undefined;
  }

  location(ref: SourceRef): vscode.Location | undefined {
    const uri = this.host.resolveFile(ref.file);
    return uri ? new vscode.Location(uri, new vscode.Position(Math.max(0, ref.line), 0)) : undefined;
  }

  /** Entity named by a command argument: an id, a tree node, or nothing. */
  entityOf(arg: unknown): Entity | undefined {
    const index = this.index();
    if (!index) return undefined;
    if (typeof arg === 'string') return index.entity(arg);
    if (isSchemaNode(arg) && (arg.type === 'entity' || arg.type === 'column')) return index.entity(arg.entity.id);
    return undefined;
  }

  /**
   * The table or column under the cursor. SQL files resolve leniently (bare column names, any
   * table name); other languages only inside string literals, and only names that the embedded
   * statement introduces with FROM / JOIN / INTO / UPDATE / TABLE / REFERENCES.
   */
  targetAt(doc: vscode.TextDocument, position: vscode.Position, allowEmbedded: boolean): EditorTarget | undefined {
    const index = this.index();
    if (!index) return undefined;
    const word = doc.getWordRangeAtPosition(position, /[\p{L}_@#][\p{L}\p{N}_$@#]*/u);
    if (!word) return undefined;
    if (isSqlDocument(doc)) {
      const first = Math.max(0, position.line - WINDOW_LINES);
      const last = Math.min(doc.lineCount - 1, position.line + WINDOW_LINES);
      const base = doc.offsetAt(new vscode.Position(first, 0));
      const text = doc.getText(new vscode.Range(first, 0, last, doc.lineAt(last).text.length));
      return this.resolveIn(doc, index, text, doc.offsetAt(position) - base, base, false);
    }
    if (!allowEmbedded) return undefined;
    // Cheap pre-check before lexing the file: a table name, or `qualifier.word`.
    const before = word.start.character > 0 ? doc.lineAt(position.line).text[word.start.character - 1] : '';
    if (!index.hasTableName(doc.getText(word)) && before !== '.') return undefined;
    const text = doc.getText();
    const offset = doc.offsetAt(position);
    const literal = stringLiteralAt(text, offset, doc.languageId);
    if (!literal) return undefined;
    return this.resolveIn(doc, index, text.slice(literal.start, literal.end), offset - literal.start, literal.start, true);
  }

  private resolveIn(doc: vscode.TextDocument, index: SchemaIndex, sql: string, offset: number, base: number, strict: boolean): EditorTarget | undefined {
    const statement = statementAt(sql, offset);
    if (statement.inside === 'string' || statement.inside === 'comment') return undefined;
    const ident = identifierAt(statement.tokens, offset);
    if (!ident) return undefined;
    const found = resolveIdentifier(index, statement.tokens, tableRefs(statement.tokens), ident, strict);
    if (!found) return undefined;
    return { ...found, range: new vscode.Range(doc.positionAt(base + ident.start), doc.positionAt(base + ident.end)) };
  }
}
