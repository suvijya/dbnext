import * as vscode from 'vscode';
import { diffSchemas, diffSummaryText, diffToMarkdown, type SchemaDiff } from '../core/diff';
import { toMermaid } from '../core/export';
import { summaryText } from '../core/format';
import type { SchemaModel, SourceRef } from '../core/model';
import { sanitizeLayout, type Layout, type MapStatus } from '../core/protocol';
import { globGroup, includePatterns, type ParserRegistry } from '../core/scan';
import { CACHE_SETTINGS, SCAN_SETTINGS, readConfig, type DbNextConfig } from './config';
import { SchemaDoctor } from './diagnostics';
import type { LintFinding } from '../core/lint';
import { savePngFile, saveSvgFile, writeMarkdown } from './exporter';
import { exportInteractiveHtml } from './htmlExporter';
import { WORKING_TREE, pickComparison, registerHostContext, scanAtRef } from './gitRef';
import { SchemaHistory } from './history';
import { Log } from './log';
import { NotesStore } from './notesStore';
import { ViewsStore } from './viewsStore';
import { serializeViews, type SavedView } from '../core/views';
import { toDbml, toPlantUml } from '../core/exportDiagrams';
import { emptyNotes, serializeNotes, type Notes } from '../core/notes';
import { introspectToModel } from '../core/introspect';
import { generateCodeCommand } from './codegen';
import { MapPanel, type MapHost } from './mapPanel';
import { generateSeedData } from './seedCommand';
import { Scanner, excludeMatcher, type ScanOutput } from './scanner';
import { StatusBar } from './statusBar';
import { copyMigration, exportSchemaDdl, openMigration, type DiffContext } from './sqlCommands';
import { SchemaTreeProvider, isSchemaNode, sourceOf, type SchemaNode } from './treeView';
import { registerChatFeatures } from './ai';

const LAYOUT_KEY = 'dbnext.layout';
const AUTO_OPENED_KEY = 'dbnext.autoOpened';
const EXPORTED_KEY = 'dbnext.exported';
const NO_SCHEMA = 'DBNext: no database schema has been found in this workspace yet.';

interface ScanRequest {
  delay?: number;
  /** Started by the user: show progress and report problems. */
  manual?: boolean;
  clearCache?: boolean;
}

function isSourceRef(value: unknown): value is SourceRef {
  const v = value as SourceRef | undefined;
  return !!v && typeof v === 'object' && typeof v.file === 'string' && typeof v.line === 'number';
}

function entityIdOf(arg: unknown): string | undefined {
  if (typeof arg === 'string') return arg;
  return isSchemaNode(arg) && arg.type === 'entity' ? arg.entity.id : undefined;
}

function signature(m: SchemaModel): string {
  return JSON.stringify([m.entities, m.relations, m.enums, m.engines, m.sources, m.warnings]);
}

/** Owns the current schema model and keeps every view in sync with the workspace. */
export class Controller implements MapHost, vscode.Disposable {
  readonly log = new Log();
  model: SchemaModel | undefined;
  status: MapStatus = 'scanning';
  statusMessage: string | undefined;
  readonly onDidChange: vscode.Event<void>;

  private lastDiff: (DiffContext & { diff: SchemaDiff }) | undefined;
  private uris = new Map<string, vscode.Uri>();
  private modelSignature = '';
  private notes: Notes = emptyNotes();
  private readonly notesStore = new NotesStore(() => void this.reloadNotes());
  private views: SavedView[] = [];
  private readonly viewsStore = new ViewsStore(() => void this.reloadViews());
  private config: DbNextConfig;
  private excluded: RegExp;
  private readonly scanner: Scanner;
  private readonly tree = new SchemaTreeProvider();
  private readonly treeView: vscode.TreeView<SchemaNode>;
  private readonly statusBar = new StatusBar();
  private readonly changed = new vscode.EventEmitter<void>();
  private readonly doctor: SchemaDoctor;
  private cts: vscode.CancellationTokenSource | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private manualPending = false;
  private visibleBusy = false;
  private watcher: vscode.FileSystemWatcher | undefined;
  private watcherGlob = '';
  private initialDone = false;
  private readonly history: SchemaHistory;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly registry: ParserRegistry,
  ) {
    this.onDidChange = this.changed.event;
    this.config = readConfig();
    this.excluded = excludeMatcher(this.config);
    this.scanner = new Scanner(registry, this.log);
    this.treeView = vscode.window.createTreeView('dbnext.schema', { treeDataProvider: this.tree, showCollapseAll: true });
    this.history = new SchemaHistory({ host: this, scanner: this.scanner, registry, log: this.log });
    this.doctor = new SchemaDoctor({
      getModel: () => this.model,
      onDidChange: this.onDidChange,
      resolveFile: (file) => this.resolveFile(file),
      openSource: (ref) => this.openSource(ref, false),
      refresh: () => this.changed.fire(),
    });
    this.disposables.push(
      this.history,
      this.doctor,
      this.log,
      this.tree,
      this.treeView,
      this.statusBar,
      this.notesStore,
      this.viewsStore,
      this.changed,
      vscode.window.registerWebviewPanelSerializer(MapPanel.viewType, {
        deserializeWebviewPanel: async (panel) => {
          MapPanel.revive(panel, this);
        },
      }),
      vscode.workspace.onDidChangeConfiguration((e) => this.onConfigChange(e)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.requestScan({ delay: 300, clearCache: true })),
      registerHostContext(),
      ...this.registerCommands(),
      registerChatFeatures({ schema: () => this.model, status: () => this.status, notes: () => this.notes, resolveFile: (file) => this.resolveFile(file), extensionUri: context.extensionUri, error: (m, e) => this.log.error(m, e) }),
    );
  }

  get extensionUri(): vscode.Uri {
    return this.context.extensionUri;
  }

  start(): void {
    const version = String(this.context.extension.packageJSON?.version ?? '');
    this.log.info(`DBNext ${version} started; ${this.registry.parsers.length} schema parsers available.`);
    this.refreshChrome();
    this.updateWatcher();
    this.notesStore.watch();
    void this.reloadNotes();
    this.viewsStore.watch();
    void this.reloadViews();
    this.requestScan();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    const cts = this.cts;
    this.cts = undefined;
    cts?.cancel();
    this.watcher?.dispose();
    for (const d of this.disposables.splice(0)) d.dispose();
  }

  // ── commands ──

  private registerCommands(): vscode.Disposable[] {
    const reg = vscode.commands.registerCommand;
    return [
      reg('dbnext.openMap', (arg?: unknown) => this.openMap(entityIdOf(arg))),
      reg('dbnext.revealInMap', (arg?: unknown) => this.openMap(entityIdOf(arg))),
      reg('dbnext.rescan', () => this.requestScan({ manual: true, clearCache: true })),
      reg('dbnext.exportMarkdown', () => this.exportMarkdown()),
      reg('dbnext.copyMermaid', () => this.copyMermaid()),
      reg('dbnext.copyDbml', () => this.copyText('dbml')),
      reg('dbnext.copyPlantUml', () => this.copyText('plantuml')),
      reg('dbnext.exportPng', () => this.exportPng()),
      reg('dbnext.exportHtml', () => this.exportHtml()),
      reg('dbnext.selectView', () => this.selectView()),
      reg('dbnext.openSource', (arg?: unknown) => this.openSourceArg(arg)),
      reg('dbnext.diffWithLiveDatabase', () => this.diffWithLiveDatabase()),
      reg('dbnext.clearLiveDatabasePassword', () => this.clearLiveDatabasePassword()),
      reg('dbnext.showLog', () => this.log.show()),
      reg('dbnext.compareWithRef', () => this.compareWithRef()),
      reg('dbnext.copyDiffMarkdown', () => this.copyDiffMarkdown()),
      reg('dbnext.revealEntity', (id?: unknown) => this.revealEntity(id)),
      reg('dbnext.showHistory', () => this.history.show()),
      reg('dbnext.generateSeed', (arg?: unknown) => generateSeedData(this.model, arg, this.log)),
      reg('dbnext.generateCode', () => this.generateCode()),
      reg('dbnext.exportSqlDdl', () => exportSchemaDdl(this.model)),
      reg('dbnext.generateMigrationSql', () => this.generateMigrationSql()),
    ];
  }

  /** MapHost: webview messages the panel does not route itself (schema history). */
  receiveOther(message: { type?: unknown; [key: string]: unknown }, panel: MapPanel): void {
    this.history.handle(message, panel);
  }

  openMap(entityId?: string): void {
    MapPanel.show(this, { focus: entityId });
  }

  private async openSourceArg(arg: unknown): Promise<void> {
    const ref = isSchemaNode(arg) ? sourceOf(arg) : isSourceRef(arg) ? arg : undefined;
    if (ref) await this.openSource(ref, false);
  }

  private async revealEntity(id: unknown): Promise<void> {
    if (typeof id !== 'string') return;
    const node = this.tree.nodeForEntity(id);
    if (node) await this.treeView.reveal(node, { select: true, focus: true, expand: true });
  }

  async exportMarkdown(): Promise<void> {
    const model = this.model;
    if (!model?.entities.length) {
      void vscode.window.showInformationMessage(NO_SCHEMA);
      return;
    }
    try {
      const result = await writeMarkdown(this.markdownTarget(model, this.config));
      if (!result) {
        void vscode.window.showWarningMessage('DBNext: open a folder to export the database map.');
        return;
      }
      await this.context.workspaceState.update(EXPORTED_KEY, true);
      const rel = vscode.workspace.asRelativePath(result.uri);
      this.log.info(`Exported the database map to ${rel}.`);
      const pick = await vscode.window.showInformationMessage(`DBNext: database map written to ${rel}.`, 'Open Preview', 'Open File');
      if (pick === 'Open Preview') await vscode.commands.executeCommand('markdown.showPreview', result.uri);
      else if (pick === 'Open File') await vscode.window.showTextDocument(result.uri);
    } catch (e) {
      this.log.error('Markdown export failed', e);
      void vscode.window.showErrorMessage(`DBNext: could not write the Markdown file (${e instanceof Error ? e.message : String(e)}).`);
    }
  }

  /** `DBNext: Export Interactive HTML…` - one self-contained page with the interactive map (see htmlExporter.ts). */
  async exportHtml(): Promise<void> {
    const model = this.model;
    if (!model?.entities.length) {
      void vscode.window.showInformationMessage(NO_SCHEMA);
      return;
    }
    try {
      await exportInteractiveHtml({ extensionUri: this.extensionUri, model, notes: this.notes, views: this.views, layout: this.getLayout(), log: this.log });
    } catch (e) {
      this.log.error('Interactive HTML export failed', e);
      void vscode.window.showErrorMessage(`DBNext: could not export the interactive HTML page (${e instanceof Error ? e.message : String(e)}).`);
    }
  }

  // ── schema diff ──

  /** `DBNext: Compare with Git Ref…` - diffs the schema at a git ref against another ref or the working tree. */
  async compareWithRef(): Promise<void> {
    try {
      const picked = await pickComparison();
      if (!picked) return;
      const config = readConfig();
      const name = vscode.workspace.name ?? 'workspace';
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `DBNext: comparing the schema of ${picked.base} with ${picked.head}`, cancellable: true },
        async (_progress, token) => {
          const scan = (ref: string) => scanAtRef(picked.repo, ref, this.scanner, this.registry, config, token, name);
          const base = await scan(picked.base);
          if (!base) return undefined;
          const head = picked.head === WORKING_TREE ? this.model : await scan(picked.head);
          return head ? { base, head } : undefined;
        },
      );
      if (!result) return;
      const diff = diffSchemas(result.base, result.head);
      this.setLastDiff({ diff, base: picked.base, head: picked.head, before: result.base, after: result.head, purpose: `Applies the schema changes from ${picked.base} to ${picked.head}.` });
      this.log.info(`Schema diff ${picked.base} -> ${picked.head}: ${diffSummaryText(diff)}.`);
      MapPanel.show(this).showDiff(diff, picked.base, picked.head);
    } catch (e) {
      this.log.error('Schema comparison failed', e);
      void vscode.window.showErrorMessage(`DBNext: could not compare with a git ref (${e instanceof Error ? e.message : String(e)}).`);
    }
  }

  /** `DBNext: Compare with Live Database` - read-only catalog introspection (opt-in), diffed against the code-derived model. */
  async diffWithLiveDatabase(): Promise<void> {
    try {
      if (vscode.workspace.getConfiguration('dbnext.liveDatabase').get<boolean>('enabled') !== true) {
        void vscode.window.showInformationMessage('DBNext: enable the "dbnext.liveDatabase.enabled" setting to compare with a live database.');
        return;
      }
      const live = await import('./liveDb');
      const conn = live.readLiveConnection();
      if (!conn || !this.model) {
        void vscode.window.showWarningMessage(this.model ? 'DBNext: set dbnext.liveDatabase.database and dbnext.liveDatabase.user first.' : 'DBNext: no schema has been scanned yet.');
        return;
      }
      const model = this.model;
      const rows = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'DBNext: reading the live database catalog' }, () => live.fetchCatalog(this.context.secrets, conn));
      if (!rows) return;
      const liveModel = introspectToModel({ ...rows, engine: conn.engine, workspaceName: conn.database });
      const diff = diffSchemas(liveModel, model);
      const label = `live database ${conn.database}`;
      // Base = the database as it is, head = the code: the migration makes the database match the code.
      this.setLastDiff({ diff, base: label, head: 'code', before: liveModel, after: model, dialect: conn.engine, purpose: `Makes ${label} match the schema defined in the code.` });
      this.log.info(`Schema diff ${label} -> code: ${diffSummaryText(diff)}.`);
      MapPanel.show(this).showDiff(diff, label, 'code');
    } catch (e) {
      // Only the message is logged: never connection details or passwords.
      const message = e instanceof Error ? e.message : String(e);
      this.log.error(`Live database comparison failed: ${message}`);
      void vscode.window.showErrorMessage(`DBNext: could not read the live database (${message}).`);
    }
  }

  /** Remembers the last comparison; `dbnext.hasSchemaDiff` shows the diff commands in the palette even where git is unavailable (after a live database comparison). */
  private setLastDiff(last: DiffContext & { diff: SchemaDiff }): void {
    this.lastDiff = last;
    void vscode.commands.executeCommand('setContext', 'dbnext.hasSchemaDiff', true);
  }

  /** `DBNext: Forget Live Database Password`. */
  async clearLiveDatabasePassword(): Promise<void> {
    const live = await import('./liveDb');
    const conn = live.readLiveConnection();
    if (conn) await live.clearPassword(this.context.secrets, conn);
    void vscode.window.showInformationMessage('DBNext: stored live database password removed.');
  }
  /** `DBNext: Copy Schema Diff as Markdown` - copies the changelog of the last comparison (runs one first when there is none). */
  async copyDiffMarkdown(): Promise<void> {
    if (!this.lastDiff) await this.compareWithRef();
    const last = this.lastDiff;
    if (!last) return;
    await vscode.env.clipboard.writeText(diffToMarkdown(last.diff, { base: last.base, head: last.head }));
    void vscode.window.showInformationMessage(`DBNext: copied the schema changelog (${diffSummaryText(last.diff)}).`);
  }

  /** `DBNext: Generate Migration SQL from Diff` - migration of the last comparison (runs one first when there is none). */
  async generateMigrationSql(): Promise<void> {
    if (!this.lastDiff) await this.compareWithRef();
    if (this.lastDiff) await openMigration(this.lastDiff);
  }

  /** Diff view "Copy migration SQL": up script of the last comparison in the chosen dialect. */
  async copyDiffMigration(dialect: unknown): Promise<void> {
    if (this.lastDiff) await copyMigration(this.lastDiff, dialect);
  }

  // ── MapHost ──

  async copyMermaid(entityIds?: string[]): Promise<void> {
    const model = this.model;
    if (!model?.entities.length) {
      void vscode.window.showInformationMessage(NO_SCHEMA);
      return;
    }
    const known = new Set(model.entities.map((e) => e.id));
    const ids = entityIds?.filter((id) => known.has(id));
    const subset = ids?.length ? ids : undefined;
    await vscode.env.clipboard.writeText(toMermaid(model, { entityIds: subset }));
    const n = subset?.length ?? model.entities.length;
    void vscode.window.showInformationMessage(
      `DBNext: copied a Mermaid ER diagram of ${n} ${n === 1 ? 'table' : 'tables'}. Paste it into any Markdown file; GitHub and GitLab render it.`,
    );
  }

  async copyText(format: 'dbml' | 'plantuml', entityIds?: string[]): Promise<void> {
    const model = this.model;
    if (!model?.entities.length) {
      void vscode.window.showInformationMessage(NO_SCHEMA);
      return;
    }
    const known = new Set(model.entities.map((e) => e.id));
    const ids = entityIds?.filter((id) => known.has(id));
    const subset = ids?.length ? ids : undefined;
    const text = format === 'dbml' ? toDbml(model, { entityIds: subset }) : toPlantUml(model, { entityIds: subset });
    await vscode.env.clipboard.writeText(text);
    const n = subset?.length ?? model.entities.length;
    void vscode.window.showInformationMessage(`DBNext: copied ${format === 'dbml' ? 'DBML' : 'PlantUML'} for ${n} ${n === 1 ? 'table' : 'tables'}.`);
  }

  /** `DBNext: Generate Code from Schema…` (all tables, or the map's visible tables). */
  async generateCode(entityIds?: string[]): Promise<void> {
    await generateCodeCommand(this.model, entityIds);
  }

  private exportPng(): void {
    MapPanel.show(this).requestPng();
  }

  async savePng(base64: string): Promise<void> {
    try {
      const uri = await savePngFile(base64);
      if (!uri) return;
      const pick = await vscode.window.showInformationMessage(`DBNext: diagram saved to ${vscode.workspace.asRelativePath(uri)}.`, 'Open');
      if (pick) await vscode.commands.executeCommand('vscode.open', uri);
    } catch (e) {
      this.log.error('PNG export failed', e);
      void vscode.window.showErrorMessage('DBNext: could not save the PNG file. See the log for details.');
    }
  }

  private async selectView(): Promise<void> {
    const items = [{ label: 'All tables', name: undefined as string | undefined }, ...this.views.map((v) => ({ label: v.name, description: `${v.entities.length} tables`, name: v.name as string | undefined }))];
    const pick = await vscode.window.showQuickPick(items, { title: 'DBNext: select a saved view' });
    if (pick) MapPanel.show(this).applyView(pick.name);
  }

  getViews(): SavedView[] {
    return this.views;
  }

  saveViews(views: SavedView[]): void {
    this.views = views;
    void this.viewsStore.save(views).catch((e) => {
      this.log.error('Could not save views', e);
      void vscode.window.showErrorMessage('DBNext: could not save .dbnext/views.json.');
    });
  }

  private async reloadViews(): Promise<void> {
    const loaded = await this.viewsStore.load();
    if (serializeViews(loaded) === serializeViews(this.views)) return;
    this.views = loaded;
    this.changed.fire();
  }

  async saveSvg(svg: string): Promise<void> {
    try {
      const uri = await saveSvgFile(svg);
      if (!uri) return;
      const pick = await vscode.window.showInformationMessage(`DBNext: diagram saved to ${vscode.workspace.asRelativePath(uri)}.`, 'Open');
      if (pick) await vscode.commands.executeCommand('vscode.open', uri);
    } catch (e) {
      this.log.error('SVG export failed', e);
      void vscode.window.showErrorMessage('DBNext: could not save the SVG file. See the log for details.');
    }
  }

  /** Opens SQL generated by the map (join path) in an untitled editor: nothing is written to disk or run. */
  async openSql(sql: string): Promise<void> {
    try {
      const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: sql });
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: false });
    } catch (e) {
      this.log.error('Could not open the generated SQL', e);
      void vscode.window.showErrorMessage('DBNext: could not open the generated SQL in an editor.');
    }
  }

  runCommand(command: 'dbnext.rescan' | 'dbnext.exportMarkdown' | 'dbnext.showLog'): void {
    void vscode.commands.executeCommand(command);
  }

  getLayout(): Layout {
    return sanitizeLayout(this.context.workspaceState.get(LAYOUT_KEY)) ?? {};
  }

  getNotes(): Notes {
    return this.notes;
  }

  getLintFindings(): readonly LintFinding[] {
    return this.doctor.findings();
  }

  saveNotes(notes: Notes): void {
    this.notes = notes;
    void this.notesStore.save(notes).catch((e) => {
      this.log.error('Could not save notes', e);
      void vscode.window.showErrorMessage('DBNext: could not save .dbnext/notes.json.');
    });
  }

  private async reloadNotes(): Promise<void> {
    const loaded = await this.notesStore.load();
    if (serializeNotes(loaded) === serializeNotes(this.notes)) return;
    this.notes = loaded;
    this.changed.fire();
  }

  saveLayout(layout: Layout): void {
    void this.context.workspaceState.update(LAYOUT_KEY, layout);
  }

  async openSource(ref: SourceRef, beside: boolean): Promise<void> {
    const uri = this.resolveFile(ref.file);
    if (!uri) {
      void vscode.window.showWarningMessage(`DBNext: "${ref.file}" is not part of the workspace.`);
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      const line = Math.max(0, Math.min(doc.lineCount - 1, Math.floor(ref.line) || 0));
      const pos = new vscode.Position(line, doc.lineAt(line).firstNonWhitespaceCharacterIndex);
      await vscode.window.showTextDocument(doc, {
        selection: new vscode.Range(pos, pos),
        viewColumn: beside ? vscode.ViewColumn.Beside : undefined,
        preview: true,
      });
    } catch (e) {
      this.log.error(`Could not open ${ref.file}`, e);
      void vscode.window.showErrorMessage(`DBNext: could not open "${ref.file}".`);
    }
  }

  /** Maps a workspace-relative path from the model back to a URI inside a workspace folder. */
  resolveFile(file: string): vscode.Uri | undefined {
    const known = this.uris.get(file);
    if (known) return known;
    const segments = file.split('/');
    if (!file || segments.some((s) => s === '' || s === '.' || s === '..')) return undefined;
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 1) return vscode.Uri.joinPath(folders[0].uri, ...segments);
    const folder = folders.find((f) => f.name === segments[0]);
    return folder && segments.length > 1 ? vscode.Uri.joinPath(folder.uri, ...segments.slice(1)) : undefined;
  }

  private markdownTarget(model: SchemaModel, config: DbNextConfig) {
    return { model, notes: this.notes, resolve: (file: string) => this.resolveFile(file), exportPath: config.exportPath };
  }

  // ── scanning ──

  requestScan(request: ScanRequest = {}): void {
    if (request.clearCache) this.scanner.clearCache();
    if (request.manual) this.manualPending = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runScan();
    }, request.delay ?? 0);
  }

  private async runScan(): Promise<void> {
    this.cts?.cancel();
    const cts = new vscode.CancellationTokenSource();
    this.cts = cts;
    const manual = this.manualPending;
    this.manualPending = false;
    const config = (this.config = readConfig());
    this.excluded = excludeMatcher(config);
    const visible = manual || !this.model;
    if (visible) {
      this.visibleBusy = true;
      this.status = 'scanning';
      this.statusMessage = undefined;
      this.refreshChrome();
      this.changed.fire();
    }

    let out: ScanOutput | undefined;
    let failure: unknown;
    try {
      out = await vscode.window.withProgress({ location: { viewId: 'dbnext.schema' } }, () => this.scanner.scan(config, cts.token));
    } catch (e) {
      failure = e ?? new Error('Unknown error');
    }
    cts.dispose();
    if (this.cts !== cts) return; // superseded by a newer scan, or disposed
    this.cts = undefined;
    this.visibleBusy = false;

    if (out) {
      const sig = signature(out.model);
      const same = !!this.model && sig === this.modelSignature;
      this.uris = out.uris;
      if (!same) {
        this.model = out.model;
        this.modelSignature = sig;
      }
      this.status = out.model.entities.length ? 'ready' : 'empty';
      this.statusMessage = undefined;
      if (visible || !same) this.logScan(out.model, visible);
      if (same && !visible) return; // background rescan without visible changes
    } else if (failure !== undefined) {
      this.log.error('Scan failed', failure);
      if (this.model) {
        this.status = this.model.entities.length ? 'ready' : 'empty';
        if (manual) {
          void vscode.window.showWarningMessage('DBNext: the rescan failed. See the log for details.', 'Show Log').then((pick) => {
            if (pick) this.log.show();
          });
        }
      } else {
        this.status = 'error';
        this.statusMessage = failure instanceof Error ? failure.message : String(failure);
      }
    } else {
      return;
    }

    this.tree.setModel(this.model);
    this.refreshChrome();
    this.changed.fire();
    await this.afterScan(config);
  }

  private logScan(model: SchemaModel, detailed: boolean): void {
    const s = model.stats;
    this.log.info(
      `Scan finished in ${s.durationMs} ms: ${summaryText(model)}. Read ${s.filesRead} of ${s.filesFound} candidate files; ` +
        `${s.filesParsed} contain schema definitions${s.truncated ? ' (file limit reached)' : ''}.`,
    );
    if (!detailed) return;
    if (model.sources.length) {
      this.log.info(`Detected from: ${model.sources.map((x) => `${x.label} (${x.files} files, ${x.entities} entities)`).join(', ')}.`);
    }
    if (model.engines.length) this.log.info(`Databases: ${model.engines.map((e) => e.label).join(', ')}.`);
    for (const w of model.warnings.slice(0, 200)) {
      const where = w.file ? `${w.file}${w.line !== undefined ? `:${w.line + 1}` : ''}: ` : '';
      const message = w.message.length > 500 ? `${w.message.slice(0, 499)}…` : w.message;
      this.log.warn(`${where}${message}`);
    }
  }

  private async afterScan(config: DbNextConfig): Promise<void> {
    if (!this.initialDone) {
      this.initialDone = true;
      this.maybeAutoOpen(config);
    }
    const model = this.model;
    if (!config.exportAutoUpdate || !model?.entities.length) return;
    try {
      const exported = this.context.workspaceState.get<boolean>(EXPORTED_KEY) === true;
      const result = await writeMarkdown(this.markdownTarget(model, config), { onlyIfChanged: true, onlyIfExists: !exported });
      if (result?.written) this.log.info(`Updated ${vscode.workspace.asRelativePath(result.uri)}.`);
    } catch (e) {
      this.log.error('Automatic Markdown export failed', e);
    }
  }

  private maybeAutoOpen(config: DbNextConfig): void {
    if (config.autoOpen === 'never' || MapPanel.current) return;
    if (!this.model?.entities.some((e) => !e.external)) return;
    if (config.autoOpen === 'firstTime') {
      if (this.context.workspaceState.get<boolean>(AUTO_OPENED_KEY)) return;
      void this.context.workspaceState.update(AUTO_OPENED_KEY, true);
    }
    this.log.info('Opening the DB Map automatically (setting "dbnext.autoOpen").');
    MapPanel.show(this, { preserveFocus: true });
  }

  private refreshChrome(): void {
    const model = this.model;
    const hasEntities = !!model?.entities.length;
    const state = hasEntities ? 'ready' : this.status === 'scanning' ? 'scanning' : this.status === 'error' ? 'error' : 'empty';
    void vscode.commands.executeCommand('setContext', 'dbnext.state', state);
    this.statusBar.update({ model, status: this.status, busy: this.visibleBusy, enabled: this.config.statusBar });
    this.treeView.description = model && hasEntities ? summaryText(model) : undefined;
  }

  // ── settings and file watching ──

  private onConfigChange(e: vscode.ConfigurationChangeEvent): void {
    if (!e.affectsConfiguration('dbnext') && !e.affectsConfiguration('files.exclude')) return;
    this.config = readConfig();
    this.excluded = excludeMatcher(this.config);
    if (CACHE_SETTINGS.some((s) => e.affectsConfiguration(s))) this.scanner.clearCache();
    if (SCAN_SETTINGS.some((s) => e.affectsConfiguration(s))) this.requestScan({ delay: 400 });
    if (e.affectsConfiguration('dbnext.watch')) this.updateWatcher();
    if (e.affectsConfiguration('dbnext.statusBar')) this.refreshChrome();
  }

  private updateWatcher(): void {
    if (!this.config.watch) {
      this.watcher?.dispose();
      this.watcher = undefined;
      this.watcherGlob = '';
      return;
    }
    const glob = globGroup(includePatterns(this.registry));
    if (!glob || (this.watcher && glob === this.watcherGlob)) return;
    this.watcher?.dispose();
    const watcher = vscode.workspace.createFileSystemWatcher(glob);
    const onEvent = (uri: vscode.Uri) => this.onFileEvent(uri);
    watcher.onDidCreate(onEvent);
    watcher.onDidChange(onEvent);
    watcher.onDidDelete(onEvent);
    this.watcher = watcher;
    this.watcherGlob = glob;
  }

  private onFileEvent(uri: vscode.Uri): void {
    if (this.excluded.test(vscode.workspace.asRelativePath(uri, false))) return;
    this.scanner.invalidate(uri);
    this.requestScan({ delay: 1000 });
  }
}
