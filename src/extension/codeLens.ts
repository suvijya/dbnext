import * as vscode from 'vscode';
import type { Entity } from '../core/model';
import { shortName } from '../core/naming';
import { codeLensTitle } from '../core/schemaText';
import { createUsageMatcher, findUsagesInText } from '../core/usages';
import type { SchemaContext } from './schemaContext';

function enabled(): boolean {
  return vscode.workspace.getConfiguration('dbnext').get<boolean>('codeLens') !== false;
}

/**
 * Line of the first mention of a table / model name, for files that contribute to a table but
 * whose declaration line is not recorded (provenance keeps at most 12 declaration sites).
 */
function firstMention(doc: vscode.TextDocument, e: Entity): number {
  const names = [e.name, ...e.modelNames.map(shortName)];
  const matcher = createUsageMatcher([...new Set(names)].map((text) => ({ text, caseSensitive: true })));
  const hit = findUsagesInText(doc.getText(), matcher, 1)[0];
  return hit ? hit.line : 0;
}

/**
 * `users · 12 columns · 3 out · 5 in | Show in DB Map | Find Usages` above every table / model
 * declaration of the scanned model in the shown document. Computed from the in-memory model (no
 * rescans); refreshed when the model or the `dbnext.codeLens` setting changes.
 */
export class SchemaCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly ctx: SchemaContext) {
    this.disposables = [
      this.emitter,
      ctx.host.onDidChange(() => this.emitter.fire()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('dbnext.codeLens')) this.emitter.fire();
      }),
    ];
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    if (!enabled()) return [];
    const index = this.ctx.index();
    if (!index) return [];
    const file = this.ctx.modelPathOf(doc);
    if (!file) return [];
    const lenses: vscode.CodeLens[] = [];
    const last = Math.max(0, doc.lineCount - 1);
    for (const site of index.sitesInFile(file)) {
      const e = site.entity;
      const line = Math.min(last, site.line ?? firstMention(doc, e));
      const range = new vscode.Range(line, 0, line, 0);
      const anchor = new vscode.Location(doc.uri, new vscode.Position(line, doc.lineAt(line).firstNonWhitespaceCharacterIndex));
      lenses.push(
        new vscode.CodeLens(range, {
          title: codeLensTitle(e, index.relations.get(e.id)),
          tooltip: 'Reveal this table in the DBNext sidebar',
          command: 'dbnext.revealEntity',
          arguments: [e.id],
        }),
        new vscode.CodeLens(range, { title: 'Show in DB Map', tooltip: 'Select this table in the DB Map', command: 'dbnext.revealInMap', arguments: [e.id] }),
        new vscode.CodeLens(range, {
          title: 'Find Usages',
          tooltip: 'Search the workspace code for this table and its model names',
          command: 'dbnext.findUsages',
          arguments: [e.id, anchor],
        }),
      );
    }
    return lenses;
  }

  dispose(): void {
    for (const d of this.disposables.splice(0)) d.dispose();
  }
}
