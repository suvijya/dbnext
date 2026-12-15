/**
 * Editor integration suite (CodeLens, hover, go to definition, completion, Go to Table, Find
 * Usages), run inside a real VS Code instance by runTest.mjs against a temporary copy of
 * test/integration/fixture (Prisma models User / Profile / Post, a Mongoose model).
 */
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { DbNextApi } from '../../src/extension/extension';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 30_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await sleep(200);
  }
}

async function step(name: string, fn: () => Promise<void>): Promise<void> {
  const t0 = Date.now();
  await fn();
  console.log(`  ✓ ${name} (${Date.now() - t0} ms)`);
}

function hoverText(hovers: vscode.Hover[]): string {
  return hovers
    .flatMap((h) => h.contents)
    .map((c) => (typeof c === 'string' ? c : 'value' in c ? c.value : ''))
    .join('\n');
}

/** Position of the `|` marker in `text` (removed from the returned content). */
function marked(text: string): { content: string; offset: number } {
  const offset = text.indexOf('|');
  return { content: text.slice(0, offset) + text.slice(offset + 1), offset };
}

async function openWith(language: string, text: string): Promise<{ doc: vscode.TextDocument; pos: vscode.Position }> {
  const { content, offset } = marked(text);
  const doc = await vscode.workspace.openTextDocument({ language, content });
  return { doc, pos: doc.positionAt(offset) };
}

export async function run(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'a workspace folder is open');
  const ext = vscode.extensions.getExtension<DbNextApi>('suvijya.dbnext');
  assert.ok(ext, 'extension is installed');
  let api!: DbNextApi;

  console.log('DBNext editor integration tests');

  await step('activates and scans the workspace', async () => {
    api = ext.isActive ? ext.exports : await ext.activate();
    await until('scan', () => api.status === 'ready' && api.model);
  });

  await step('registers the editor commands', async () => {
    const all = await vscode.commands.getCommands(true);
    for (const c of ['dbnext.goToTable', 'dbnext.findUsages']) assert.ok(all.includes(c), c);
  });

  await step('shows CodeLens above every model of schema.prisma', async () => {
    const uri = vscode.Uri.joinPath(folder.uri, 'prisma', 'schema.prisma');
    await vscode.window.showTextDocument(uri);
    const user = api.model!.entities.find((e) => e.id === 'user')!;
    const lenses = await until('code lenses', async () => {
      const l = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri, 10);
      return l?.some((x) => x.command?.title.startsWith('User ·')) ? l : undefined;
    });
    const titles = lenses.map((l) => l.command?.title ?? '');
    assert.ok(titles.some((t) => /^User · \d+ columns · \d+ out · \d+ in$/.test(t)), titles.join(' | '));
    assert.ok(titles.some((t) => t.startsWith('Post ·')));
    assert.ok(titles.some((t) => t.startsWith('Profile ·')));
    assert.equal(titles.filter((t) => t === 'Show in DB Map').length, 3);
    assert.equal(titles.filter((t) => t === 'Find Usages').length, 3);
    const userLens = lenses.find((l) => l.command?.title.startsWith('User ·'))!;
    assert.equal(userLens.range.start.line, user.source!.line);
  });

  await step('turns CodeLens off with dbnext.codeLens', async () => {
    const uri = vscode.Uri.joinPath(folder.uri, 'prisma', 'schema.prisma');
    await vscode.workspace.getConfiguration('dbnext').update('codeLens', false, vscode.ConfigurationTarget.Workspace);
    await until('no code lenses', async () => {
      const l = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri);
      return !l?.some((x) => x.command?.title === 'Find Usages');
    });
    await vscode.workspace.getConfiguration('dbnext').update('codeLens', undefined, vscode.ConfigurationTarget.Workspace);
  });

  await step('hovers tables and alias.column in SQL files', async () => {
    const { doc, pos } = await openWith('sql', 'SELECT p.title, u.em|ail FROM "User" u JOIN "Post" p ON p."authorId" = u.id;');
    const text = hoverText(await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, pos));
    assert.match(text, /User\\\.email/);
    assert.match(text, /command:dbnext\.revealInMap/);
    const table = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, doc.positionAt(doc.getText().indexOf('"Post"') + 2));
    assert.match(hoverText(table), /\*\*Post\*\* · table/);
  });

  await step('hovers SQL inside string literals of other languages only', async () => {
    const { doc, pos } = await openWith('typescript', "const q = 'SELECT * FROM \"User\" u WHERE u.em|ail = $1';\nconst User = 1;\n");
    assert.match(hoverText(await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, pos)), /User\\\.email/);
    const code = doc.positionAt(doc.getText().lastIndexOf('User') + 1);
    assert.doesNotMatch(hoverText(await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, code)), /Show in DB Map/);
  });

  await step('goes to the definition of a table from SQL', async () => {
    const { doc, pos } = await openWith('sql', 'SELECT * FROM "Us|er" u;');
    const defs = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>('vscode.executeDefinitionProvider', doc.uri, pos);
    const loc = defs.find((d): d is vscode.Location => d instanceof vscode.Location && /prisma\/schema\.prisma$/.test(d.uri.path));
    assert.ok(loc, `definition in schema.prisma: ${JSON.stringify(defs)}`);
    assert.equal(loc.range.start.line, api.model!.entities.find((e) => e.id === 'user')!.source!.line);
  });

  await step('completes tables after FROM and columns after alias.', async () => {
    const label = (i: vscode.CompletionItem) => (typeof i.label === 'string' ? i.label : i.label.label);
    const cols = await openWith('sql', 'SELECT u.| FROM "User" u;');
    const list = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', cols.doc.uri, cols.pos, '.');
    assert.ok(list.items.some((i) => label(i) === 'email'), list.items.map(label).join(','));
    const tables = await openWith('sql', 'SELECT * FROM P|');
    const list2 = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', tables.doc.uri, tables.pos);
    assert.ok(list2.items.some((i) => label(i) === 'Post'), list2.items.map(label).join(','));
  });

  await step('finds usages of a table across the workspace code', async () => {
    const locations = await vscode.commands.executeCommand<vscode.Location[]>('dbnext.findUsages', 'user');
    assert.ok(Array.isArray(locations) && locations.length >= 3, `usages: ${locations?.length}`);
    assert.ok(locations.every((l) => /prisma\/schema\.prisma$/.test(l.uri.path)), locations.map((l) => l.uri.path).join(','));
    // `user` must not match inside `userId`.
    const doc = await vscode.workspace.openTextDocument(locations[0].uri);
    for (const l of locations) assert.match(doc.getText(l.range), /^(User|user|Users|users)$/);
  });

  console.log('All editor integration tests passed.');
}
