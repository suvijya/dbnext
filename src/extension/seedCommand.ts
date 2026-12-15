/**
 * `DBNext: Generate Seed Data…`: asks for rows per table, format and dialect, then opens the
 * generated INSERT script or JSON fixtures (src/core/seed.ts) in an untitled editor. Nothing is
 * written to disk, sent anywhere or executed: the user decides where the text goes. Uses only
 * editor APIs, so it works in the web build and in untrusted workspaces.
 *
 * Generation is synchronous and runs in the extension host: the size is estimated from the schema
 * before anything is generated, and anything beyond INTERACTIVE_SEED_LIMITS (rows in total and
 * estimated text) is refused with the CLI command, which streams any size to a file.
 */

import * as vscode from 'vscode';
import { qualifiedName } from '../core/format';
import { dialectForModel, type SqlDialect } from '../core/logicalType';
import type { SchemaModel } from '../core/model';
import { INTERACTIVE_SEED_LIMITS, estimateSeed, generateSeed, maxSeedRowsPerTable, type SeedFormat } from '../core/seed';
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

/** `node …/dist/cli.js seed …`: the CLI is built from a clone of the DBNext repository (see the README). */
function cliCommand(model: SchemaModel, rows: number, format: SeedFormat, dialect: SqlDialect, entityIds: string[] | undefined): string {
  const scope = entityIds ? ` --tables ${entityIds.map((id) => qualifiedName(model.entities.find((e) => e.id === id) ?? { name: id })).join(',')}` : '';
  return `node path/to/dbnext/dist/cli.js seed . --rows ${rows} --format ${format}${format === 'sql' ? ` --dialect ${dialect}` : ''}${scope} --out seed.${format}`;
}

/** `1,234` */
const count = (n: number) => n.toLocaleString('en-US');

async function pickRows(limit: number, tables: number): Promise<number | undefined> {
  const presets: [number, string?][] = [
    [10, 'quick look'],
    [100],
    [1000, 'paging and performance checks'],
  ];
  const items: (vscode.QuickPickItem & { rows?: number })[] = presets.map(([rows, what]) => ({
    label: `${count(rows)} rows per table`,
    description: rows > limit ? `${count(rows * tables)} rows: too many for VS Code, use the command line` : what,
    rows,
  }));
  items.push({ label: 'Custom…', description: `up to ${count(limit)} per table here` });
  const pick = await vscode.window.showQuickPick(items, { title: 'DBNext: Generate Seed Data (1/3)', placeHolder: 'How many rows per table?' });
  if (!pick) return undefined;
  if (pick.rows) return pick.rows;
  const value = await vscode.window.showInputBox({
    title: 'DBNext: rows per table',
    value: String(Math.min(50, limit)),
    validateInput: (v) => {
      const n = Number(v.trim());
      if (!/^\d+$/.test(v.trim()) || n < 1) return 'Enter a whole number of rows per table.';
      return n > limit
        ? `At most ${count(limit)} rows per table for ${count(tables)} ${tables === 1 ? 'table' : 'tables'} inside VS Code: the command line (node dist/cli.js seed … --out) writes larger seeds to a file.`
        : undefined;
    },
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
  const tables = estimateSeed(model, { rows: 1, entityIds }).tables;
  let rows = await pickRows(maxSeedRowsPerTable(model, { entityIds, format: 'sql' }), tables);
  if (rows === undefined) return;
  const format = await pickFormat();
  if (!format) return;
  const dialect = format === 'sql' ? await pickDialect(model) : dialectForModel(model);
  if (!dialect) return;

  // Refused before generating: a seed too large for the extension host freezes it, or runs it out of memory.
  const limit = maxSeedRowsPerTable(model, { entityIds, format, dialect });
  if (rows > limit) {
    const estimate = estimateSeed(model, { rows, entityIds, format, dialect });
    const cli = cliCommand(model, rows, format, dialect, entityIds);
    const smaller = limit > 0 ? `Generate ${count(limit)} per Table` : undefined;
    const pick = await vscode.window.showWarningMessage(
      `DBNext: ${count(rows)} rows per table is about ${count(estimate.rows)} rows (${(estimate.bytes / 1024 / 1024).toFixed(1)} MB) for ${count(estimate.tables)} tables, ` +
        `more than DBNext generates inside VS Code (${count(INTERACTIVE_SEED_LIMITS.rows)} rows). The command line streams any size to a file: ${cli}`,
      { modal: true },
      ...(smaller ? [smaller] : []),
      'Copy CLI Command',
    );
    if (pick === 'Copy CLI Command') await vscode.env.clipboard.writeText(cli);
    if (!smaller || pick !== smaller) return;
    rows = limit;
  }

  try {
    const options = { rows, format, dialect, entityIds };
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'DBNext: generating seed data…' }, async () => {
      await new Promise((done) => setTimeout(done, 0)); // let the notification show before the synchronous work
      return generateSeed(model, options);
    });
    for (const w of result.warnings) log.warn(`Seed data: ${w}`);
    if (!result.tables.length) {
      void vscode.window.showWarningMessage('DBNext: there is no table to seed (views, external tables and, in SQL, document collections are skipped).');
      return;
    }
    const total = result.tables.reduce((n, t) => n + t.rows, 0);
    const cli = cliCommand(model, rows, format, dialect, entityIds);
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
