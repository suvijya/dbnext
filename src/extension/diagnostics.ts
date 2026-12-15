import * as vscode from 'vscode';
import { lintSchema, sanitizeRuleLevels, severityRank, type LintFinding, type LintSeverity, type RuleId, type RuleLevel } from '../core/lint';
import { lintSummary } from '../core/lintReport';
import type { SchemaModel, SourceRef } from '../core/model';

/** What the Schema Doctor needs from the extension (implemented by the Controller). */
export interface DoctorHost {
  getModel(): SchemaModel | undefined;
  /** Fires after every scan (and for notes / views changes, which are ignored here). */
  readonly onDidChange: vscode.Event<void>;
  resolveFile(file: string): vscode.Uri | undefined;
  openSource(ref: SourceRef): Promise<void>;
  /** Lets the views pick up new findings when only the lint settings changed. */
  refresh(): void;
}

const SEVERITY: Readonly<Record<LintSeverity, vscode.DiagnosticSeverity>> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
};

const ICON: Readonly<Record<LintSeverity, string>> = { error: '$(error)', warning: '$(warning)', info: '$(info)' };

/** Shared empty result, so "disabled" does not look like a change on every refresh. */
const NONE: readonly LintFinding[] = Object.freeze([]);

/**
 * Schema Doctor in the editor: lints each new model, publishes the findings as diagnostics on the
 * schema sources (Problems panel, squiggles) and backs the "Show Schema Problems" command.
 * Only VS Code APIs, so it works in the web extension host and in untrusted workspaces too.
 */
export class SchemaDoctor implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection('dbnext');
  private readonly disposables: vscode.Disposable[];
  private enabled = true;
  private levels: Partial<Record<RuleId, RuleLevel>> = {};
  /** Findings of the last linted model; reset when the settings change. */
  private cache: { model: SchemaModel; findings: readonly LintFinding[] } | undefined;
  /** Model whose findings are currently published as diagnostics. */
  private published: SchemaModel | undefined;

  constructor(private readonly host: DoctorHost) {
    this.readSettings();
    this.disposables = [
      this.collection,
      host.onDidChange(() => this.publish()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('dbnext.lint')) return;
        this.readSettings();
        this.cache = undefined;
        this.published = undefined;
        this.collection.clear();
        this.publish();
        host.refresh();
      }),
      vscode.commands.registerCommand('dbnext.showSchemaProblems', () => this.showProblems()),
    ];
  }

  dispose(): void {
    for (const d of this.disposables.splice(0)) d.dispose();
  }

  /** Findings for the current model (memoized per model); empty when linting is disabled. */
  findings(): readonly LintFinding[] {
    const model = this.host.getModel();
    if (!this.enabled || !model) return NONE;
    if (this.cache?.model !== model) this.cache = { model, findings: lintSchema(model, { rules: this.levels }) };
    return this.cache.findings;
  }

  private readSettings(): void {
    const c = vscode.workspace.getConfiguration('dbnext.lint');
    this.enabled = c.get<boolean>('enabled') !== false;
    this.levels = sanitizeRuleLevels(c.get('rules'));
  }

  private publish(): void {
    const model = this.enabled ? this.host.getModel() : undefined;
    if (model === this.published) return;
    this.published = model;
    this.collection.clear();
    if (!model) return;
    const byFile = new Map<string, { uri: vscode.Uri; list: vscode.Diagnostic[] }>();
    for (const f of this.findings()) {
      if (!f.ref) continue;
      let entry = byFile.get(f.ref.file);
      if (!entry) {
        const uri = this.host.resolveFile(f.ref.file);
        if (!uri) continue;
        entry = { uri, list: [] };
        byFile.set(f.ref.file, entry);
      }
      entry.list.push(diagnostic(f, f.ref));
    }
    for (const { uri, list } of byFile.values()) this.collection.set(uri, list);
  }

  private async showProblems(): Promise<void> {
    if (!this.enabled) {
      const open = await vscode.window.showInformationMessage('DBNext: the Schema Doctor is turned off (setting "dbnext.lint.enabled").', 'Open Settings');
      if (open) void vscode.commands.executeCommand('workbench.action.openSettings', 'dbnext.lint');
      return;
    }
    if (!this.host.getModel()?.entities.length) {
      void vscode.window.showInformationMessage('DBNext: no database schema found in this workspace yet.');
      return;
    }
    const findings = this.findings();
    if (!findings.length) {
      void vscode.window.showInformationMessage('DBNext: the Schema Doctor found no problems.');
      return;
    }
    const items = [...findings]
      .sort((a, b) => severityRank(b.severity) - severityRank(a.severity))
      .map((f) => ({
        label: `${ICON[f.severity]} ${f.message}`,
        description: f.rule,
        detail: [f.ref ? `${f.ref.file}:${f.ref.line + 1}` : undefined, f.hint].filter(Boolean).join('  ·  '),
        finding: f,
      }));
    const pick = await vscode.window.showQuickPick(items, {
      title: `Schema Doctor: ${lintSummary(findings)}`,
      placeHolder: 'Select a problem to open its source',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (pick?.finding.ref) await this.host.openSource(pick.finding.ref);
  }
}

function diagnostic(f: LintFinding, ref: SourceRef): vscode.Diagnostic {
  const line = Math.max(0, Math.floor(ref.line) || 0);
  // The whole line: positions past its end are clamped by the editor.
  const range = new vscode.Range(line, 0, line, 10_000);
  const d = new vscode.Diagnostic(range, f.hint ? `${f.message}\n${f.hint}` : f.message, SEVERITY[f.severity]);
  d.source = 'DBNext';
  d.code = f.rule;
  return d;
}
