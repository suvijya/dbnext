/**
 * SQL generation commands: `DBNext: Export Schema as SQL DDL…`, `DBNext: Generate Migration SQL from
 * Diff` and the diff view's "Copy migration SQL" button. The SQL itself comes from the pure
 * generators in src/core (sqlgen.ts, migrationSql.ts); this module only asks for the dialect and
 * shows the result in an untitled editor or the clipboard. Nothing is written to disk and nothing is
 * ever executed, so the commands work in untrusted and virtual workspaces and on vscode.dev.
 */

import * as vscode from 'vscode';
import type { SchemaDiff } from '../core/diff';
import { dialectForModel } from '../core/logicalType';
import { diffToMigration, type MigrationScript } from '../core/migrationSql';
import type { SchemaModel } from '../core/model';
import { SQL_DIALECTS, SQL_DIALECT_LABELS, isSqlDialect, toDdl, type SqlDialect } from '../core/sqlgen';

/** The last comparison shown in the diff view, with both models so a migration can be generated. */
export interface DiffContext {
  diff: SchemaDiff;
  /** Label of the starting point (`main`, `live database shop`). */
  base: string;
  /** Label of the target (`Working tree`, `code`). */
  head: string;
  before?: SchemaModel;
  after?: SchemaModel;
  /** Dialect to offer first (the live database's engine). */
  dialect?: SqlDialect;
  /** What running the up script achieves, for its header. */
  purpose?: string;
}

/** Quick pick of the four dialects, `preferred` first. */
export async function pickDialect(preferred: SqlDialect, title: string): Promise<SqlDialect | undefined> {
  const items = [preferred, ...SQL_DIALECTS.filter((d) => d !== preferred)].map((d) => ({
    label: SQL_DIALECT_LABELS[d],
    description: d === preferred ? 'detected' : undefined,
    dialect: d,
  }));
  return (await vscode.window.showQuickPick(items, { title, placeHolder: 'SQL dialect' }))?.dialect;
}

async function openSql(content: string): Promise<void> {
  const doc = await vscode.workspace.openTextDocument({ language: 'sql', content });
  await vscode.window.showTextDocument(doc, { preview: false });
}

/** `DBNext: Export Schema as SQL DDL…`: the whole model as CREATE statements in an untitled SQL editor. */
export async function exportSchemaDdl(model: SchemaModel | undefined): Promise<void> {
  if (!model?.entities.some((e) => e.kind === 'table' && !e.external)) {
    void vscode.window.showInformationMessage('DBNext: no SQL tables have been found in this workspace yet.');
    return;
  }
  const dialect = await pickDialect(dialectForModel(model), 'DBNext: export the schema as SQL DDL');
  if (!dialect) return;
  await openSql(toDdl(model, { dialect }));
}

/** Migration of the last comparison; undefined when the models are not available. */
export function migrationOf(last: DiffContext, dialect: SqlDialect): MigrationScript | undefined {
  if (!last.before || !last.after) return undefined;
  return diffToMigration(last.diff, last.before, last.after, { dialect, labels: { base: last.base, head: last.head }, purpose: last.purpose });
}

function defaultDialect(last: DiffContext): SqlDialect {
  return last.dialect ?? dialectForModel(last.after ?? last.before ?? emptyModel());
}

function emptyModel(): SchemaModel {
  return {
    version: 1,
    generatedAt: '',
    workspaceName: '',
    entities: [],
    relations: [],
    enums: [],
    engines: [],
    sources: [],
    warnings: [],
    stats: { filesFound: 0, filesRead: 0, filesParsed: 0, durationMs: 0, truncated: false },
  };
}

function warningSuffix(m: MigrationScript): string {
  const n = m.warnings.length;
  return n ? ` ${n} ${n === 1 ? 'warning needs' : 'warnings need'} review (listed in the script header).` : '';
}

/** `DBNext: Generate Migration SQL from Diff`: up script in an untitled editor, rollback on request. */
export async function openMigration(last: DiffContext): Promise<void> {
  const dialect = await pickDialect(defaultDialect(last), `DBNext: migration SQL for ${last.base} -> ${last.head}`);
  if (!dialect) return;
  const m = migrationOf(last, dialect);
  if (!m) {
    void vscode.window.showWarningMessage('DBNext: this comparison has no schema models to generate SQL from. Run the comparison again.');
    return;
  }
  await openSql(m.up);
  const pick = await vscode.window.showInformationMessage(`DBNext: migration from ${last.base} to ${last.head} generated. Review it before running.${warningSuffix(m)}`, 'Open Rollback Script');
  if (pick) await openSql(m.down);
}

/** Diff view button: copies the up script (dialect `auto` picks the detected one). */
export async function copyMigration(last: DiffContext, dialect: unknown): Promise<void> {
  const d = isSqlDialect(dialect) ? dialect : defaultDialect(last);
  const m = migrationOf(last, d);
  if (!m) {
    void vscode.window.showWarningMessage('DBNext: this comparison has no schema models to generate SQL from. Run the comparison again.');
    return;
  }
  await vscode.env.clipboard.writeText(m.up);
  const pick = await vscode.window.showInformationMessage(`DBNext: copied the ${SQL_DIALECT_LABELS[d]} migration (${last.base} -> ${last.head}).${warningSuffix(m)}`, 'Copy Rollback Script');
  if (pick) await vscode.env.clipboard.writeText(m.down);
}
