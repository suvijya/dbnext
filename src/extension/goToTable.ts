import * as vscode from 'vscode';
import type { Entity } from '../core/model';
import { tableEntries, type TableEntry } from '../core/schemaText';
import { NO_SCHEMA, type SchemaContext } from './schemaContext';
import { createEntrySearch, entryKey } from './tableSearch';

interface EntryItem extends vscode.QuickPickItem {
  entry?: TableEntry;
}

const GO_TO_DEFINITION: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('go-to-file'), tooltip: 'Go to Definition' };

function item(entry: TableEntry): EntryItem {
  return { label: entry.label, description: entry.description, entry, ...(entry.source ? { buttons: [GO_TO_DEFINITION] } : {}) };
}

/**
 * `DBNext: Go to Table…`: quick pick of every table, then every column, with fuzzy matching.
 * Enter shows the table in the DB Map; the item button opens its definition.
 */
export function goToTable(ctx: SchemaContext): void {
  const index = ctx.index();
  if (!index) {
    void vscode.window.showInformationMessage(NO_SCHEMA);
    return;
  }
  const { tables, columns } = tableEntries(index.entities);
  const all = [...tables, ...columns].map(item);
  const byKey = new Map(all.map((i) => [entryKey(i.entry!), i]));
  const base: EntryItem[] = [
    ...all.slice(0, tables.length),
    ...(columns.length ? [{ label: 'Columns', kind: vscode.QuickPickItemKind.Separator }, ...all.slice(tables.length)] : []),
  ];
  const rank = createEntrySearch([...tables, ...columns]);

  const qp = vscode.window.createQuickPick<EntryItem>();
  qp.title = 'DBNext: Go to Table';
  qp.placeholder = 'Table or column name. Enter shows it in the DB Map; the button opens its definition.';
  qp.matchOnDescription = false;
  qp.matchOnDetail = false;
  qp.items = base;
  qp.onDidChangeValue((value) => {
    if (!value.trim()) {
      qp.items = base;
      return;
    }
    // Fuzzy hits first and always shown; VS Code still filters (and highlights) the rest itself.
    const hits = rank(value).flatMap((e) => {
      const found = byKey.get(entryKey(e));
      return found ? [{ ...found, alwaysShow: true }] : [];
    });
    const shown = new Set(hits.map((h) => entryKey(h.entry!)));
    qp.items = [...hits, ...all.filter((i) => !shown.has(entryKey(i.entry!)))];
  });
  qp.onDidAccept(() => {
    const entry = (qp.selectedItems[0] ?? qp.activeItems[0])?.entry;
    qp.hide();
    if (entry) ctx.host.openMap(entry.entityId);
  });
  qp.onDidTriggerItemButton((e) => {
    const source = e.item.entry?.source;
    qp.hide();
    if (source) void ctx.host.openSource(source, false);
  });
  qp.onDidHide(() => qp.dispose());
  qp.show();
}

/** Table picker used by commands run from the Command Palette. */
export async function pickEntity(ctx: SchemaContext, title: string): Promise<Entity | undefined> {
  const index = ctx.index();
  if (!index) return undefined;
  const { tables } = tableEntries(index.entities, 0);
  const picked = await vscode.window.showQuickPick(
    tables.map((t) => ({ label: t.label, description: t.description, id: t.entityId })),
    { title, placeHolder: 'Table name', matchOnDescription: false },
  );
  return picked ? index.entity(picked.id) : undefined;
}
