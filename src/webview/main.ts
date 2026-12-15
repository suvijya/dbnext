/**
 * DB Map webview entry point.
 *
 * Wires the toolbar, diagram, side panel and state overlays together, keeps the UI state in
 * vscode.setState so it survives reloads, and speaks the HostMessage / WebviewMessage protocol.
 * Model updates preserve the viewport, the selection and the positions of unchanged nodes.
 */

import './main.css';

import type { HostMessage, Layout } from '../core/protocol';
import type { SchemaModel } from '../core/model';
import { qualifiedName } from '../core/format';
import { emptyNotes, type Notes } from '../core/notes';

import { post, vscode } from './vscode';
import { autoColumnMode, defaultFilters, sanitizeUiState, type ColumnMode, type Direction, type Filters, type UiState } from './types';
import { computeVisibleGraph, schemaKey, type VisibleGraph } from './graphModel';
import { computeLayout, type SizedNode } from './layout';
import { computeCardMetrics, type CardMetrics } from './cardLayout';
import { Measurer, readFonts } from './measure';
import { boundsOf, type Rect } from './geometry';
import { Diagram, type ExportContent, type GraphRenderOptions } from './diagram';
import { Toolbar, type ExportKind, type FilterOption } from './toolbar';
import { svgToPngBase64 } from './png';
import type { SavedView } from '../core/views';
import { SidePanel } from './sidePanel';
import { Overlays } from './overlays';
import { DiffView } from './diffView';
import { buildSearchItems, matchedEntityIds, search, type SearchItem } from './search';
import { QueryModes } from './queryModes';
import { TimeMachine } from './timeline';
import type { LintFinding } from '../core/lint';
import { decorateCards } from './health';
import { RenderGate } from './renderGate';

type ModelMessage = Extract<HostMessage, { type: 'model' }>;

/** The live state kept while a past commit is drawn, restored by "Back to now". */
interface HistoryStash {
  model: SchemaModel | null;
  /** The schema at the commit shown (the drawn model adds the ghosts of what the commit removed). */
  actual: SchemaModel;
  positions: UiState['positions'];
  viewport: UiState['viewport'];
  selection: string | null;
  /**
   * A live model that arrived meanwhile; applied on return. Notes, views and findings that arrive
   * after it are written into it, so the replay does not bring back older ones.
   */
  pending: ModelMessage | null;
  /** Column mode or direction changed: `positions` must be laid out again before they are used. */
  layoutStale: boolean;
  /** The direction changed: the saved viewport shows the old arrangement, fit on return instead. */
  refit: boolean;
}

interface Pos {
  x: number;
  y: number;
}

const LAYOUT_GAP = 56;
const PROGRESS_THRESHOLD = 150; // tables beyond this show a progress chip and defer layout
/** Zoom level at which card text is comfortably readable; focusing / search zoom in to at least this. */
const READABLE_SCALE = 0.8;

class App {
  private readonly state: UiState;
  private model: SchemaModel | null = null;
  private entitiesById = new Map<string, SchemaModel['entities'][number]>();
  private accentBySchema = new Map<string, string>();
  private measurer: Measurer | null = null;
  /** Manual positions (from the host's saved layout + this session's drags). */
  private manual: Layout = {};
  private firstModel = true;
  private notes: Notes = emptyNotes();
  private notesTimer = 0;
  private pendingFocus: string | null = null;

  private searchItems: SearchItem[] = [];
  private searchQuery = '';
  private searchIds: string[] = [];
  private searchIndex = -1;

  private visible: VisibleGraph | null = null;
  /** Schema Doctor findings from the host (empty when linting is off). */
  private lint: readonly LintFinding[] = [];

  private persistTimer = 0;
  private saveLayoutTimer = 0;
  /** Large diagrams render a couple of frames late; only the newest render may run (see renderGate.ts). */
  private readonly renders = new RenderGate((run) => requestAnimationFrame(() => requestAnimationFrame(run)));

  private readonly diagram: Diagram;
  private readonly toolbar: Toolbar;
  private readonly sidePanel: SidePanel;
  private readonly overlays: Overlays;
  /** Join path / delete impact modes. */
  private readonly query: QueryModes;
  private readonly diffView = new DiffView({
    onCopyMarkdown: () => post({ type: 'copyDiffMarkdown' }),
    onCopyMigration: (dialect) => post({ type: 'copyDiffMigration', dialect }),
    onClose: () => this.diffView.hide(),
  });
  private readonly timeMachine: TimeMachine;
  /** Set while a historical snapshot is drawn: the live state to restore ("Back to now"). */
  private historyStash: HistoryStash | null = null;

  constructor(root: HTMLElement) {
    this.state = sanitizeUiState(vscode.getState());
    if (!vscode.getState() && window.innerWidth < 640) this.state.sidePanelOpen = false; // tiny panel: start with the diagram

    this.overlays = new Overlays({
      onRescan: () => post({ type: 'rescan' }),
      onShowLog: () => post({ type: 'showLog' }),
    });

    this.toolbar = new Toolbar(
      { columnMode: this.state.columnMode, direction: this.state.direction, filters: this.state.filters },
      {
        onSearch: (q) => this.onSearch(q),
        onSearchCycle: (d) => this.cycleSearch(d),
        onFit: () => this.diagram.fit(true),
        onZoom: (k) => (k === 'in' ? this.diagram.zoomBy(1.2) : k === 'out' ? this.diagram.zoomBy(1 / 1.2) : this.diagram.resetZoom()),
        onDirection: (dir) => this.setDirection(dir),
        onColumnMode: (mode) => this.setColumnMode(mode),
        onFiltersChange: (f) => this.setFilters(f),
        onRelayout: () => this.relayout(),
        onExport: (kind) => this.onExport(kind),
        onApplyView: (name) => this.setActiveView(name),
        onSaveView: (name) => this.saveView(name),
        onDeleteView: (name) => this.deleteView(name),
        onRescan: () => post({ type: 'rescan' }),
        onTogglePanel: () => this.togglePanel(),
      },
    );

    this.sidePanel = new SidePanel({
      onJump: (id) => this.selectEntity(id, true),
      onOpenRef: (ref) => post({ type: 'openSource', ref }),
      onNotesChange: (notes) => this.onNotesEdited(notes),
      onShowLog: () => post({ type: 'showLog' }),
      onClose: () => this.togglePanel(false),
      entityActions: (id) => this.query.entityActions(id),
    });

    const stage = document.createElement('div');
    stage.className = 'stage';
    const diagramHost = document.createElement('div');
    diagramHost.className = 'diagram-host';
    stage.append(diagramHost, this.overlays.notice, this.overlays.el, this.overlays.busyChip);

    const main = document.createElement('div');
    main.className = 'main';
    main.append(stage, this.sidePanel.el);

    root.append(this.toolbar.el, main, this.overlays.liveRegion, this.diffView.el);

    this.diagram = new Diagram(diagramHost, {
      onSelect: (id) => this.onDiagramSelect(id),
      onOpenSource: (id) => this.openEntitySource(id),
      onViewportChange: (vp) => {
        this.state.viewport = vp;
        this.toolbar.setZoom(vp.scale);
        this.schedulePersist();
      },
      onManualMove: (positions) => this.onManualMove(positions),
      onNodeClick: (id, ev) => this.query.onNodeClick(id, ev),
    });
    this.query = new QueryModes(
      {
        // While a commit is shown the modes work on its schema, not on the drawn one with the ghosts of removed tables / relations.
        getModel: () => (this.historyStash ? this.historyStash.actual : this.model),
        getVisibleIds: () => this.visible?.ids,
        getSelection: () => this.state.selection,
        openPanel: () => this.togglePanel(true),
      },
      this.diagram,
      this.sidePanel,
    );
    this.toolbar.addControl(this.query.toolbarControl);

    this.timeMachine = new TimeMachine(stage, this.diagram, {
      show: (model, actual) => this.showHistory(model, actual),
      livePositions: () => ({ ...this.state.positions, ...this.manual }),
      resized: () => this.diagram.resize(),
    });
    stage.append(this.timeMachine.strip, this.timeMachine.banner);
    this.toolbar.addControl(this.timeMachine.toolbarButton);

    this.applyPanelVisibility();
    this.bindGlobalKeys();
    window.addEventListener('resize', () => this.diagram.resize());
  }

  // ── Messaging ──────────────────────────────────────────────────────────────────────────────────

  handleMessage(m: HostMessage): void {
    const stash = this.historyStash;
    if (stash && m.type === 'model') {
      stash.pending = m; // drawn when the user returns to the live model
      return;
    }
    if (stash?.pending) {
      // Newer than what the deferred model carries: the replay on return must not bring the old ones back.
      if (m.type === 'notes') stash.pending = { ...stash.pending, notes: m.notes };
      else if (m.type === 'views') stash.pending = { ...stash.pending, views: m.views };
      else if (m.type === 'lint') stash.pending = { ...stash.pending, lint: m.findings };
    }
    if (m.type === 'status') {
      this.overlays.update(m.status, m.message, !!this.model);
    } else if (m.type === 'model') {
      this.applyModel(m);
    } else if (m.type === 'views') {
      this.setViews(m.views);
    } else if (m.type === 'applyView') {
      this.setActiveView(m.name ?? null);
    } else if (m.type === 'exportPng') {
      this.exportPng();
    } else if (m.type === 'notes') {
      this.notes = m.notes;
      this.sidePanel.setNotes(this.notes);
      this.refreshNotes();
    } else if (m.type === 'focus') {
      this.focusEntity(m.entityId);
    } else if (m.type === 'diff') {
      this.diffView.show(m.diff, m.base, m.head);
    } else if (m.type === 'history') {
      this.timeMachine.onEvent(m.event);
    } else if (m.type === 'lint') {
      this.lint = m.findings;
      this.sidePanel.setFindings(this.shownFindings());
      decorateCards(this.diagram.svgRoot, this.shownFindings());
      if (this.model && !this.sidePanel.isEditing()) this.sidePanel.render(this.state.selection);
    }
  }

  private applyModel(m: ModelMessage, fit = false): void {
    this.notes = m.notes ?? emptyNotes();
    this.sidePanel.setNotes(this.notes);
    this.views = m.views ?? [];
    if (this.activeView && !this.views.some((v) => v.name === this.activeView)) this.activeView = null;
    this.toolbar.setViews(this.views, this.activeView);
    this.lint = m.lint ?? [];
    this.sidePanel.setFindings(this.lint);
    this.onModel(m.model, m.layout, m.focus, fit);
  }

  /** Schema Doctor findings describe the live schema: none are shown on a past commit. */
  private shownFindings(): readonly LintFinding[] {
    return this.historyStash ? [] : this.lint;
  }

  private onNotesEdited(notes: Notes): void {
    if (this.historyStash) return this.sidePanel.setNotes(this.notes); // read-only while viewing history
    this.notes = notes;
    post({ type: 'saveNotes', notes });
    this.refreshNotes();
  }

  /** Redraws the cards (note markers / tooltips) once the user is not typing in a note field. */
  private refreshNotes(): void {
    window.clearTimeout(this.notesTimer);
    this.notesTimer = window.setTimeout(() => {
      if (this.sidePanel.isEditing()) this.refreshNotes();
      else this.rebuild({ reason: 'layout' });
    }, 300);
  }

  private onModel(model: SchemaModel, layout: Layout, focus: string | undefined, fit = false): void {
    this.model = model;
    this.applyPanelVisibility();
    this.entitiesById = new Map(model.entities.map((e) => [e.id, e]));
    this.manual = { ...layout };
    this.measurer = new Measurer(readFonts(document.body));
    this.searchItems = buildSearchItems(model.entities);

    // Accent colour per non-default schema.
    this.accentBySchema.clear();
    const schemas = [...new Set(model.entities.map((e) => e.schema).filter((s): s is string => !!s))].sort();
    schemas.forEach((s, i) => this.accentBySchema.set(s, `accent-${i % 8}`));

    // Drop persisted positions for entities that no longer exist.
    const ids = new Set(model.entities.map((e) => e.id));
    for (const id of Object.keys(this.state.positions)) if (!ids.has(id)) delete this.state.positions[id];

    // Keep selection only if still present.
    if (this.state.selection && !ids.has(this.state.selection)) this.state.selection = null;

    this.sidePanel.setModel(model);
    this.updateFilterOptions();
    this.pendingFocus = focus ?? this.pendingFocus;

    // Large schemas start with compact cards (key columns / header only) so the structure is
    // readable when zoomed to fit; the toolbar switches back to all columns at any time.
    if (!this.state.columnModeChosen) {
      const mode = autoColumnMode(model.entities.filter((e) => !e.external).length);
      if (mode !== this.state.columnMode) {
        this.state.columnMode = mode;
        this.toolbar.setColumnMode(mode);
      }
    }

    this.rebuild({ reason: 'model', fit });
    this.overlays.update('ready', undefined, true);
  }

  // ── Rebuild pipeline ─────────────────────────────────────────────────────────────────────────

  private rebuild(opts: { reason: 'model' | 'filters' | 'layout' | 'relayout'; fit?: boolean }): void {
    if (!this.model || !this.measurer) return;
    const graph = computeVisibleGraph(this.model, this.state.filters, this.state.selection, this.viewIds());
    this.visible = graph;
    const metrics = this.cardMetrics(graph);

    const existing = this.existingPositions(opts.reason);
    const missing = graph.entities.filter((e) => !existing.has(e.id));
    const stash = this.historyStash;
    // While a commit is shown, a new column mode / direction also lays out the stashed live model.
    const liveCount = stash?.layoutStale ? (stash.model?.entities.length ?? 0) : 0;
    const heavy = (graph.entities.length > PROGRESS_THRESHOLD && missing.length > 0) || liveCount > PROGRESS_THRESHOLD;

    // Skipped when a newer rebuild started before it ran (RenderGate): a deferred render of a
    // commit the user already left would otherwise draw over the live map and be saved as it.
    const finish = (): void => {
      if (stash?.layoutStale) this.layoutLiveWhileInHistory(stash);
      const positions = stash ? this.timeMachine.place(graph, metrics) : this.placePositions(graph, metrics, existing);
      this.diagram.setGraph(graph, metrics, positions, this.renderOptions());
      this.timeMachine.decorate(this.diagram.svgRoot);
      decorateCards(this.diagram.svgRoot, this.shownFindings());
      this.afterRender(opts);
      this.overlays.setBusy(null);
    };

    if (heavy) this.overlays.setBusy(`Laying out ${Math.max(liveCount, graph.entities.length)} tables…`);
    this.renders.run(finish, heavy);
  }

  private cardMetrics(graph: VisibleGraph): Map<string, CardMetrics> {
    const metrics = new Map<string, CardMetrics>();
    if (!this.measurer) return metrics;
    for (const e of graph.entities) {
      metrics.set(e.id, computeCardMetrics(e, this.state.columnMode, this.state.expanded.includes(e.id), this.measurer));
    }
    return metrics;
  }

  private renderOptions(): GraphRenderOptions {
    return {
      accentClassOf: (id) => this.accentOf(id),
      nameOf: (id) => this.nameOf(id),
      notes: this.notes,
    };
  }

  private afterRender(opts: { reason: string; fit?: boolean }): void {
    // Viewport: fit on first model load (unless a usable saved viewport exists) and on explicit relayout/fit.
    // A saved viewport from a different model may leave the diagram off-screen; fit instead then.
    if (opts.fit || opts.reason === 'relayout') {
      this.diagram.fit(opts.reason !== 'model');
    } else if (this.firstModel && this.state.viewport && this.diagram.isInView(this.state.viewport)) {
      this.diagram.setViewport(this.state.viewport);
    } else if (this.firstModel) {
      this.diagram.fit(false);
    }
    this.firstModel = false;
    this.updateNotice();

    // Persist the computed layout so a reload keeps the same arrangement (not a historical one).
    if (!this.historyStash) this.state.positions = this.diagram.allPositions();
    this.toolbar.setZoom(this.diagram.getViewport().scale);

    // Restore / re-apply selection.
    if (this.state.selection) this.diagram.select(this.state.selection, false);
    this.sidePanel.render(this.state.selection);

    // Pending focus (from host) takes priority once rendered.
    if (this.pendingFocus) {
      const target = this.pendingFocus;
      this.pendingFocus = null;
      this.focusEntity(target);
    }

    this.reapplySearch();
    this.query.refresh();
    this.schedulePersist();
  }

  /** Explains an empty diagram: nothing defined, or everything filtered out. */
  private updateNotice(): void {
    const shown = this.visible?.entities.length ?? 0;
    this.diagram.setMinimapVisible(!!this.model && shown > 0);
    if (!this.model || shown > 0) {
      this.overlays.setNotice(null);
      return;
    }
    if (this.model.entities.length === 0) {
      const n = this.model.enums.length;
      this.overlays.setNotice(n ? `This model defines no tables - only ${n} enum${n === 1 ? '' : 's'} (listed in the side panel).` : 'This model defines no tables.');
    } else {
      this.overlays.setNotice('No tables match the current filters.', { label: 'Clear filters', run: () => this.clearFilters() });
    }
  }

  private clearFilters(): void {
    this.setFilters(defaultFilters());
    this.toolbar.setFilters(this.state.filters);
  }

  /** Positions already known for the current nodes (session-persisted + manual overrides). */
  private existingPositions(reason: string): Map<string, Pos> {
    const base = new Map<string, Pos>();
    const useSession = reason === 'model' || reason === 'filters';
    if (useSession) {
      for (const [id, p] of Object.entries(this.state.positions)) base.set(id, p);
    }
    // Manual drags / host-saved layout always win.
    for (const [id, p] of Object.entries(this.manual)) base.set(id, p);
    return base;
  }

  /** Keeps known node positions; lays out only the nodes that do not have one yet. */
  private placePositions(graph: VisibleGraph, metrics: Map<string, CardMetrics>, existing: Map<string, Pos>): Map<string, Pos> {
    const known = new Map<string, Pos>();
    for (const e of graph.entities) {
      const p = existing.get(e.id);
      if (p) known.set(e.id, p);
    }
    const missing = graph.entities.filter((e) => !known.has(e.id));
    if (missing.length === 0) return known;

    const edgePairs = graph.edges.filter((e) => !e.self).map((e) => [e.from, e.to] as [string, string]);

    const t0 = performance.now();
    if (known.size === 0) {
      const nodes: SizedNode[] = graph.entities.map((e) => sized(e.id, metrics));
      const res = computeLayout({ nodes, edges: edgePairs, direction: this.state.direction });
      this.logLayout(nodes.length, performance.now() - t0);
      return res.positions;
    }

    // Lay out just the new nodes among themselves, then drop the block to the right of the rest.
    const missingSet = new Set(missing.map((e) => e.id));
    const subNodes: SizedNode[] = missing.map((e) => sized(e.id, metrics));
    const subEdges = edgePairs.filter(([a, b]) => missingSet.has(a) && missingSet.has(b));
    const res = computeLayout({ nodes: subNodes, edges: subEdges, direction: this.state.direction });
    this.logLayout(subNodes.length, performance.now() - t0);

    const knownRects: Rect[] = [...known].map(([id, p]) => ({ x: p.x, y: p.y, width: metrics.get(id)!.width, height: metrics.get(id)!.height }));
    const kb = boundsOf(knownRects);
    const offX = kb ? kb.x + kb.width + LAYOUT_GAP : 0;
    const offY = kb ? kb.y : 0;
    const out = new Map(known);
    for (const [id, p] of res.positions) out.set(id, { x: p.x + offX, y: p.y + offY });
    return out;
  }

  private logLayout(count: number, ms: number): void {
    // Visible in the preview console; useful for the performance report.
    // eslint-disable-next-line no-console
    console.log(`[dbnext] laid out ${count} nodes in ${ms.toFixed(1)}ms`);
  }

  // ── Selection / focus ────────────────────────────────────────────────────────────────────────

  private onDiagramSelect(id: string | null): void {
    this.state.selection = id;
    this.sidePanel.render(id);
    this.schedulePersist();
    if (this.state.filters.focusHops > 0) this.rebuild({ reason: 'filters' });
  }

  private selectEntity(id: string, center: boolean): void {
    this.diagram.select(id); // triggers onDiagramSelect
    if (center) this.diagram.centerEntity(id, true);
  }

  private focusEntity(id: string): void {
    if (!this.entitiesById.has(id)) return; // unknown id (stale link, entity removed by a rescan)
    if (!this.visible?.ids.has(id)) {
      // The entity is filtered out — reveal it by clearing focus mode so it can be shown.
      if (this.state.filters.focusHops > 0) {
        this.state.filters.focusHops = 0;
        this.toolbar.setFilters(this.state.filters);
      }
    }
    this.state.selection = id;
    this.rebuild({ reason: 'filters' });
    this.diagram.select(id, false);
    this.sidePanel.render(id);
    this.diagram.centerEntity(id, true, READABLE_SCALE);
  }

  private openEntitySource(id: string): void {
    const e = this.entitiesById.get(id);
    if (e?.source) post({ type: 'openSource', ref: e.source });
  }

  // ── Search ───────────────────────────────────────────────────────────────────────────────────

  private onSearch(query: string): void {
    this.searchQuery = query;
    this.reapplySearch();
  }

  private reapplySearch(): void {
    if (!this.searchQuery.trim() || !this.visible) {
      this.searchIds = [];
      this.searchIndex = -1;
      this.diagram.setSearchMatches([]);
      this.toolbar.setSearchStatus(0, 0);
      return;
    }
    const hits = search(this.searchItems, this.searchQuery);
    const visibleIds = this.visible.ids;
    this.searchIds = matchedEntityIds(hits).filter((id) => visibleIds.has(id));
    this.searchIndex = this.searchIds.length ? 0 : -1;
    const current = this.searchIndex >= 0 ? this.searchIds[this.searchIndex] : undefined;
    this.diagram.setSearchMatches(this.searchIds, current);
    this.toolbar.setSearchStatus(this.searchIndex + 1, this.searchIds.length);
  }

  private cycleSearch(dir: 1 | -1): void {
    if (!this.searchIds.length) return;
    this.searchIndex = (this.searchIndex + dir + this.searchIds.length) % this.searchIds.length;
    const id = this.searchIds[this.searchIndex];
    this.diagram.setSearchMatches(this.searchIds, id);
    this.toolbar.setSearchStatus(this.searchIndex + 1, this.searchIds.length);
    this.diagram.centerEntity(id, true, READABLE_SCALE);
    this.selectEntity(id, false);
  }

  // ── Toolbar state ────────────────────────────────────────────────────────────────────────────

  private setDirection(dir: Direction): void {
    this.state.direction = dir;
    this.toolbar.setDirection(dir);
    this.liveLayoutChanged(true);
    this.rebuild({ reason: 'layout', fit: true });
    this.schedulePersist();
  }

  private setColumnMode(mode: ColumnMode): void {
    this.state.columnMode = mode;
    this.state.columnModeChosen = true;
    this.toolbar.setColumnMode(mode);
    this.liveLayoutChanged(false);
    this.rebuild({ reason: 'layout' });
    this.schedulePersist();
  }

  /**
   * Column mode or direction changed while a commit is shown: the stashed live positions were laid
   * out for other card sizes or another direction. The next render lays the live map out again
   * (see layoutLiveWhileInHistory), so the commit keeps tables where they will be "now" and "Back
   * to now" shows the new layout instead of overlapping cards.
   */
  private liveLayoutChanged(direction: boolean): void {
    const stash = this.historyStash;
    if (!stash) return;
    stash.layoutStale = true;
    if (direction) stash.refit = true;
  }

  /** Lays out the stashed live model with the current settings, as the toolbar change does on the live map. */
  private layoutLiveWhileInHistory(stash: HistoryStash): void {
    stash.layoutStale = false;
    if (!stash.model) return;
    const graph = computeVisibleGraph(stash.model, this.state.filters, stash.selection, this.viewIds());
    const metrics = this.cardMetrics(graph);
    const positions = this.placePositions(graph, metrics, this.existingPositions('layout'));
    stash.positions = Object.fromEntries(positions);
    const sizes = new Map([...metrics].map(([id, m]) => [id, { width: m.width, height: m.height }]));
    this.timeMachine.setLiveLayout(positions, sizes);
  }

  private setFilters(filters: Filters): void {
    this.state.filters = filters;
    this.rebuild({ reason: 'filters' });
    this.schedulePersist();
  }

  private relayout(): void {
    if (this.historyStash) return; // the saved layout is not edited while viewing history
    this.manual = {};
    this.state.positions = {};
    this.clearSaveLayout();
    post({ type: 'saveLayout', layout: {} });
    this.rebuild({ reason: 'relayout' });
  }

  private onExport(kind: ExportKind): void {
    if (kind === 'png') return this.exportPng();
    if (kind === 'svg') return post({ type: 'exportSvg', svg: this.buildExportSvg() });
    // The others are built by the extension from the current schema: they would not match a past
    // commit (the toolbar turns them off meanwhile, see Toolbar.setHistoryView).
    if (this.historyStash) return;
    if (kind === 'markdown') post({ type: 'exportMarkdown' });
    else if (kind === 'dbml' || kind === 'plantuml') post({ type: 'copyText', format: kind, ...this.visibleSubset() });
    else if (kind === 'mermaid') post({ type: 'copyMermaid', ...this.visibleSubset() });
    else if (kind === 'html') post({ type: 'exportHtml' });
    else if (kind === 'code') post({ type: 'generateCode', ...this.visibleSubset() });
  }

  /**
   * The diagram as an SVG document. While a commit is shown: that commit's schema where it is drawn,
   * without the ghosts of what it removed and without the change highlighting (screen-only, like
   * the Schema Doctor and query mode badges).
   */
  private buildExportSvg(): string {
    return this.diagram.buildExportSvg(this.historyExportContent());
  }

  private historyExportContent(): ExportContent | undefined {
    const stash = this.historyStash;
    if (!stash) return undefined;
    const graph = computeVisibleGraph(stash.actual, this.state.filters, this.state.selection, this.viewIds());
    const drawn = this.diagram.allPositions();
    const positions = new Map(graph.entities.filter((e) => drawn[e.id]).map((e) => [e.id, drawn[e.id]]));
    return { graph, metrics: this.cardMetrics(graph), positions, opts: this.renderOptions() };
  }

  /** `copyMermaid` wants entityIds only when a subset is shown; omit when all are visible. */
  private viewIds(): Set<string> | null {
    const v = this.activeView ? this.views.find((x) => x.name === this.activeView) : undefined;
    return v ? new Set(v.entities) : null;
  }

  private exportPng(): void {
    const svg = this.buildExportSvg();
    const size = /<svg[^>]*\swidth="(\d+)"[^>]*\sheight="(\d+)"/.exec(svg);
    const w = size ? Number(size[1]) : 800;
    const h = size ? Number(size[2]) : 600;
    svgToPngBase64(svg, w, h).then(
      (data) => post({ type: 'savePng', data }),
      () => this.overlays.setNotice('Could not render the PNG. Try Save SVG instead.'),
    );
  }

  // -- Saved views --

  private activeView: string | null = null;
  private views: SavedView[] = [];

  private setViews(views: SavedView[]): void {
    this.views = views;
    if (this.activeView && !views.some((v) => v.name === this.activeView)) this.setActiveView(null);
    else this.toolbar.setViews(views, this.activeView);
  }

  private setActiveView(name: string | null): void {
    const found = name === null ? undefined : this.views.find((v) => v.name === name);
    this.activeView = found ? found.name : null;
    this.toolbar.setViews(this.views, this.activeView);
    this.rebuild({ reason: 'filters', fit: true });
  }

  private saveView(name: string): void {
    if (!this.model || !this.visible || this.historyStash) return;
    const ids = this.diagram.visibleEntityIds();
    if (!ids.length) return;
    const views = [...this.views.filter((v) => v.name.toLowerCase() !== name.toLowerCase()), { name, entities: ids }];
    this.views = views;
    post({ type: 'saveViews', views });
    this.activeView = name;
    this.toolbar.setViews(views, name);
  }

  private deleteView(name: string): void {
    if (this.historyStash) return;
    const views = this.views.filter((v) => v.name !== name);
    post({ type: 'saveViews', views });
    this.setViews(views);
  }

  private visibleSubset(): { entityIds?: string[] } {
    if (!this.model || !this.visible) return {};
    const all = this.model.entities.length;
    const ids = this.diagram.visibleEntityIds();
    return ids.length === all ? {} : { entityIds: ids };
  }

  private togglePanel(force?: boolean): void {
    this.state.sidePanelOpen = force ?? !this.state.sidePanelOpen;
    this.applyPanelVisibility();
    this.schedulePersist();
  }

  private applyPanelVisibility(): void {
    // Without a model (empty / error / first scan) there is nothing to show in the panel or minimap.
    this.sidePanel.el.classList.toggle('hidden', !this.state.sidePanelOpen || !this.model);
    this.diagram?.setMinimapVisible(!!this.model && (this.visible?.entities.length ?? 1) > 0);
  }

  // ── Manual move / persistence ──────────────────────────────────────────────────────────────────

  private onManualMove(positions: Record<string, Pos>): void {
    if (this.historyStash) return; // moved for a look only; never saved over the live layout
    this.manual = { ...this.manual, ...positions };
    for (const [id, p] of Object.entries(positions)) this.state.positions[id] = p;
    this.scheduleSaveLayout();
    this.schedulePersist();
  }

  private scheduleSaveLayout(): void {
    this.clearSaveLayout();
    this.saveLayoutTimer = window.setTimeout(() => {
      post({ type: 'saveLayout', layout: this.manual });
    }, 500);
  }

  private clearSaveLayout(): void {
    if (this.saveLayoutTimer) {
      clearTimeout(this.saveLayoutTimer);
      this.saveLayoutTimer = 0;
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = 0;
      vscode.setState(this.state);
    }, 300);
  }

  // ── Schema history ───────────────────────────────────────────────────────────────────────────

  /**
   * Draws a historical snapshot (composed by the TimeMachine) instead of the live model, or - with
   * `null` - returns to the live model with its viewport, selection and layout as they were.
   */
  private showHistory(model: SchemaModel | null, actual?: SchemaModel): void {
    if (model) {
      const stash = (this.historyStash ??= {
        model: this.model,
        actual: model,
        positions: { ...this.state.positions },
        viewport: this.diagram.getViewport(),
        selection: this.state.selection,
        pending: null,
        layoutStale: false,
        refit: false,
      });
      stash.actual = actual ?? model;
      this.toolbar.setHistoryView(true);
      this.sidePanel.setFindings([]);
      this.setDisplayModel(model, actual);
      if (this.state.selection && !this.entitiesById.has(this.state.selection)) this.state.selection = null;
      this.rebuild({ reason: 'filters' });
      return;
    }
    const stash = this.historyStash;
    if (!stash) return;
    this.historyStash = null;
    this.toolbar.setHistoryView(false);
    this.sidePanel.setFindings(this.lint);
    // Still stale when no render laid the live map out for a new column mode / direction: lay it
    // out from scratch now (manual positions are kept), as the toolbar change does on the live map.
    this.state.positions = stash.layoutStale ? {} : stash.positions;
    this.state.selection = stash.selection;
    if (stash.pending) this.applyModel(stash.pending, stash.refit);
    else if (stash.model) {
      this.setDisplayModel(stash.model);
      this.rebuild({ reason: stash.layoutStale ? 'layout' : 'filters', fit: stash.refit });
    }
    if (stash.viewport && !stash.refit) {
      this.diagram.setViewport(stash.viewport);
      this.state.viewport = stash.viewport;
      this.toolbar.setZoom(stash.viewport.scale);
    }
  }

  /**
   * Swaps the model everything reads from (diagram, search) without touching saved state. The side
   * panel gets `panelModel` when given, so its counts leave out the ghosts of removed tables.
   */
  private setDisplayModel(model: SchemaModel, panelModel = model): void {
    this.model = model;
    this.entitiesById = new Map(model.entities.map((e) => [e.id, e]));
    this.searchItems = buildSearchItems(model.entities);
    this.sidePanel.setModel(panelModel);
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────────────────────

  private updateFilterOptions(): void {
    if (!this.model) return;
    const schemaSet = new Set<string>();
    const sourceSet = new Set<string>();
    const engineMap = new Map<string, string>();
    for (const e of this.model.entities) {
      schemaSet.add(schemaKey(e));
      for (const s of e.sources) sourceSet.add(s);
      if (e.engine) engineMap.set(e.engine, e.engine);
    }
    const schemas: FilterOption[] = [...schemaSet].sort().map((s) => ({ value: s, label: s }));
    const sources: FilterOption[] = this.model.sources.map((s) => ({ value: s.kind, label: s.label }));
    for (const s of sourceSet) if (!sources.some((o) => o.value === s)) sources.push({ value: s, label: s });
    const engines: FilterOption[] = this.model.engines.map((e) => ({ value: e.id, label: e.label }));
    this.toolbar.setFilterOptions(schemas, sources, engines);
    this.toolbar.setFilters(this.state.filters);
  }

  private accentOf(id: string): string | undefined {
    const e = this.entitiesById.get(id);
    return e?.schema ? this.accentBySchema.get(e.schema) : undefined;
  }

  private nameOf(id: string): string {
    const e = this.entitiesById.get(id);
    if (e) return qualifiedName(e);
    const en = this.model?.enums.find((x) => x.id === id);
    return en ? (en.schema ? `${en.schema}.${en.name}` : en.name) : id;
  }

  private bindGlobalKeys(): void {
    window.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      switch (e.key) {
        case '+':
        case '=':
          this.diagram.zoomBy(1.2);
          break;
        case '-':
        case '_':
          this.diagram.zoomBy(1 / 1.2);
          break;
        case '0':
          this.diagram.fit(true);
          break;
        case 'f':
        case 'F':
          this.diagram.focusSelection();
          break;
        case 'Escape':
          if (this.state.selection) this.selectEntityNull();
          break;
        default:
          return;
      }
    });
  }

  private selectEntityNull(): void {
    this.diagram.select(null);
  }
}

function sized(id: string, metrics: Map<string, CardMetrics>): SizedNode {
  const m = metrics.get(id)!;
  return { id, width: m.width, height: m.height };
}

// ── Boot ─────────────────────────────────────────────────────────────────────────────────────

const root = document.getElementById('app') ?? document.body;
root.classList.add('dbnext-root');
const app = new App(root as HTMLElement);
window.addEventListener('message', (event: MessageEvent<HostMessage>) => app.handleMessage(event.data));
post({ type: 'ready' });
