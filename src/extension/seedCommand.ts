/**
 * `DBNext: Generate Seed Data…`: asks for rows per table, format and dialect, then opens the
 * generated INSERT script or JSON fixtures (src/core/seed.ts) in an untitled editor. Nothing is
 * written to disk, sent anywhere or executed: the user decides where the text goes. Uses only
 * editor APIs, so it works in the web build and in untrusted workspaces.
 */

import * as vscode from 'vscode';
import { qualifiedName } from '../core/format';
import { dialectForModel, type SqlDialect } from '../core/logicalType';
import type { SchemaModel } from '../core/model';
import { MAX_SEED_ROWS, generateSeed, type SeedFormat } from '../core/seed';
import type { Log } from './log';
import { isSchemaNode } from './treeView';

/** Larger documents make the editor sluggish: offer the CLI, which writes a file, instead. */
const LARGE_BYTES = 5 * 1024 * 1024;

const DIALECTS: readonly { id: SqlDialect; label: string }[] = [
  { id: 'postgresql', label: 'PostgreSQL' },
  { id: 'mysql', label: 'MySQL / MariaDB' },
  { id: 'sqlite', label: 'SQLite' },
  { id: 'sqlserver', label: 'SQL Server' },
];

/** Entity ids passed by a caller: an id, a list of ids or a tree view entity node. */
function entityIdsOf(arg: unknown, model: SchemaModel): string[] | undefined {
  const known = new Set(model.entities.map((e) => e.id));
  const ids = typeof arg === 'string' ? [arg] : Array.isArray(arg) ? arg.filter((x): x is string => typeof x === 'string') : isSchemaNode(arg) && arg.type === 'entity' ? [arg.entity.id] : [];
  const valid = ids.filter((id) => known.has(id));
  return valid.length ? valid : undefined;
}

async function pickRows(): Promise<number | undefined> {
  const items: (vscode.QuickPickItem & { rows?: number })[] = [
    { label: '10 rows per table', description: 'quick look', rows: 10 },
    { label: '100 rows per table', rows: 100 },
    { label: '1,000 rows per table', description: 'paging and performance checks', rows: 1000 },
    { label: 'Custom…' },
  ];
  const pick = await vscode.window.showQuickPick(items, { title: 'DBNext: Generate Seed Data (1/3)', placeHolder: 'How many rows per table?' });
  if (!pick) return undefined;
  if (pick.rows) return pick.rows;
  const value = await vscode.window.showInputBox({
    title: 'DBNext: rows per table',
    value: '50',
    validateInput: (v) => (/^\d+$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= MAX_SEED_ROWS ? undefined : `Enter a whole number from 1 to ${MAX_SEED_ROWS}.`),
  });
  return value === undefined ? undefined : Number(value.trim());
}

async function pickFormat(): Promise<SeedFormat | undefined> {
  const items: (vscode.QuickPickItem & { format: SeedFormat })[] = [
    { label: 'SQL', description: 'INSERT statements in one transaction', format: 'sql' },
    { label: 'JSON', description: '{ "table": [rows] } fixtures, document collections included', format: 'json' },
  ];
  return (await vscode.window.showQuickPick(items, { title: 'DBNext: Generate Seed Data (2/3)', placeHolder: 'Output format' }))?.format;
}

async function pickDialect(model: SchemaModel): Promise<SqlDialect | undefined> {
  const detected = dialectForModel(model);
  const ordered = [...DIALECTS.filter((d) => d.id === detected), ...DIALECTS.filter((d) => d.id !== detected)];
  const items = ordered.map((d) => ({ label: d.label, description: d.id === detected ? 'detected' : undefined, id: d.id }));
  return (await vscode.window.showQuickPick(items, { title: 'DBNext: Generate Seed Data (3/3)', placeHolder: 'SQL dialect' }))?.id;
}

/** `DBNext: Generate Seed Data…` for the whole schema, or for the entities given in `arg`. */
export async function generateSeedData(model: SchemaModel | undefined, arg: unknown, log: Log): Promise<void> {
  if (!model?.entities.some((e) => !e.external && e.kind !== 'view')) {
    void vscode.window.showInformationMessage('DBNext: no database schema has been found in this workspace yet.');
    return;
  }
  const entityIds = entityIdsOf(arg, model);
  const rows = await pickRows();
  if (rows === undefined) return;
  const format = await pickFormat();
  if (!format) return;
  const dialect = format === 'sql' ? await pickDialect(model) : dialectForModel(model);
  if (!dialect) return;

  try {
    const result = generateSeed(model, { rows, format, dialect, entityIds });
    for (const w of result.warnings) log.warn(`Seed data: ${w}`);
    if (!result.tables.length) {
      void vscode.window.showWarningMessage('DBNext: there is no table to seed (views, external tables and, in SQL, document collections are skipped).');
      return;
    }
    const total = result.tables.reduce((n, t) => n + t.rows, 0);
    const scope = entityIds ? ` --tables ${entityIds.map((id) => qualifiedName(model.entities.find((e) => e.id === id) ?? { name: id })).join(',')}` : '';
    const cli = `dbnext seed . --rows ${rows} --format ${format}${format === 'sql' ? ` --dialect ${dialect}` : ''}${scope} --out seed.${format}`;
    log.info(`Generated seed data: ${total} rows in ${result.tables.length} tables (${format === 'sql' ? dialect : 'JSON'}). CLI equivalent: ${cli}`);
    if (result.text.length > LARGE_BYTES) {
      const mb = (result.text.length / 1024 / 1024).toFixed(1);
      const pick = await vscode.window.showWarningMessage(
        `DBNext: the seed data is ${mb} MB, which is slow to open in an editor. The command line writes it straight to a file: ${cli}`,
        { modal: true },
        'Open Anyway',
        'Copy CLI Command',
      );
      if (pick === 'Copy CLI Command') await vscode.env.clipboard.writeText(cli);
      if (pick !== 'Open Anyway') return;
    }
    const doc = await vscode.workspace.openTextDocument({ language: format === 'json' ? 'json' : 'sql', content: result.text });
    await vscode.window.showTextDocument(doc, { preview: false });
    const where = format === 'sql' ? 'the header and the log' : 'the log';
    const notes = result.warnings.length ? ` ${result.warnings.length} ${result.warnings.length === 1 ? 'note' : 'notes'} in ${where}.` : '';
    void vscode.window.showInformationMessage(`DBNext: generated ${total} rows for ${result.tables.length} tables. Fictional data for local development only.${notes}`);
  } catch (e) {
    log.error('Seed data generation failed', e);
    void vscode.window.showErrorMessage(`DBNext: could not generate seed data (${e instanceof Error ? e.message : String(e)}).`);
  }
}
