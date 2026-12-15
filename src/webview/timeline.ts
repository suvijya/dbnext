/**
 * Schema Time Machine: a timeline strip along the bottom of the map with one marker per commit that
 * changed the schema. Selecting a marker (click, ← / →, Play) draws the schema as it was at that
 * commit, with what the commit added / changed / removed highlighted; "Back to now" returns to the
 * live model. The App owns the rendering pipeline; this class decides what to draw (composed
 * snapshot, stable positions) and decorates the rendered SVG.
 *
 * All commit text (messages, author names) is untrusted and only ever set through textContent.
 */

import './timeline.css';

import type { ChangeCounts, HistoryEndStatus, HistoryEvent, HistorySnapshot } from '../core/historyTypes';
import type { DiffCounts, SchemaDiff } from '../core/diff';
import type { SchemaModel } from '../core/model';
import type { CardMetrics } from './cardLayout';
import type { Diagram } from './diagram';
import { button, clear, el, keyboardTakenByOverlay, svg, svgText } from './dom';
import type { VisibleGraph } from './graphModel';
import { placeNodes, type Pos } from './historyLayout';
import {
  composeSnapshot,
  countsText,
  markerRadius,
  markerShares,
  markerTone,
  relativeTime,
  shortDate,
  stepIndex,
  type ComposedSnapshot,
  type Mark,
} from './historyModel';
import { icon } from './icons';
import { post } from './vscode';

export interface TimeMachineHost {
  /**
   * Draws `model` (the snapshot with removed tables and columns kept as ghosts) instead of the live
   * model; `actual` is the schema at that commit, for counts and details. `null` returns to the live
   * model (viewport and selection restored).
   */
  show(model: SchemaModel | null, actual?: SchemaModel): void;
  /** Positions of the live diagram, kept for tables that still exist. */
  livePositions(): Record<string, Pos>;
  /** The stage changed size (timeline opened or closed). */
  resized(): void;
}

const PLAY_INTERVAL_MS = 1100;

const ICONS = {
  history: ['M2.6 8a5.4 5.4 0 1 0 1.6-3.85', 'M2.5 2.6v2.6h2.6', 'M8 5.2v3l2.1 1.3'],
  play: ['M5 3.4v9.2l7.2-4.6z'],
  pause: ['M4.3 3.5h2.6v9H4.3z', 'M9.1 3.5h2.6v9H9.1z'],
  prev: ['M10 3.8L5.8 8l4.2 4.2'],
  next: ['M6 3.8L10.2 8 6 12.2'],
  close: ['M4 4l8 8M12 4l-8 8'],
  refresh: ['M12.5 7a4.5 4.5 0 1 0-.6 3.4', 'M12.5 3.5V7H9'],
  stop: ['M4.5 4.5h7v7h-7z'],
} as const;

function tmIcon(name: keyof typeof ICONS, fill = false): SVGSVGElement {
  return icon([...ICONS[name]], { fill });
}

const SIGN: Record<Mark, string> = { added: '+', removed: '−', changed: '~' };

/** `+1 table`, `~2 columns`… one chip per non-zero count, in added / changed / removed order. */
function summaryChips(diff: SchemaDiff): { kind: Mark; text: string }[] {
  const s = diff.summary;
  const groups: [DiffCounts, string, string][] = [
    [s.entities, 'table', 'tables'],
    [s.columns, 'column', 'columns'],
    [s.relations, 'relation', 'relations'],
    [s.enums, 'enum', 'enums'],
  ];
  const out: { kind: Mark; text: string }[] = [];
  for (const kind of ['added', 'changed', 'removed'] as const) {
    for (const [c, one, many] of groups) if (c[kind]) out.push({ kind, text: `${SIGN[kind]}${c[kind]} ${c[kind] === 1 ? one : many}` });
  }
  return out;
}

function chipList(diff: SchemaDiff, cls: string): HTMLElement {
  const chips = summaryChips(diff);
  return el(
    'span',
    { class: cls },
    chips.length ? chips.map((c) => el('span', { class: `tm-chip ${c.kind}`, text: c.text })) : [el('span', { class: 'tm-chip', text: 'no schema changes' })],
  );
}

function countSpans(c: ChangeCounts): HTMLElement[] {
  const out: HTMLElement[] = [];
  if (c.added) out.push(el('span', { class: 'tm-n added', text: `+${c.added}` }));
  if (c.changed) out.push(el('span', { class: 'tm-n changed', text: `~${c.changed}` }));
  if (c.removed) out.push(el('span', { class: 'tm-n removed', text: `−${c.removed}` }));
  return out;
}

const shortHash = (hash: string) => hash.slice(0, 7);

function isFormField(target: EventTarget | null): boolean {
  const t = target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}

export class TimeMachine {
  /** Toolbar toggle; hidden until the host confirms that git history can be read. */
  readonly toolbarButton: HTMLButtonElement;
  readonly strip: HTMLElement;
  readonly banner: HTMLElement;
  private readonly tooltip: HTMLElement;

  private readonly playBtn: HTMLButtonElement;
  private readonly prevBtn: HTMLButtonElement;
  private readonly nextBtn: HTMLButtonElement;
  private readonly subtitle = el('span', { class: 'tm-sub' });
  private readonly status = el('span', { class: 'tm-status' });
  private readonly stopBtn: HTMLButtonElement;
  private readonly refreshBtn: HTMLButtonElement;
  private readonly scroller = el('div', { class: 'tm-scroller' });
  private readonly track = el('div', { class: 'tm-track', attrs: { role: 'listbox', 'aria-label': 'Commits that changed the schema', 'aria-orientation': 'horizontal' } });

  private available = false;
  private open = false;
  private loading = false;
  private requested = false;
  private branch: string | undefined;
  private maxCommits = 0;
  private walked = 0;
  private end: { status: HistoryEndStatus; complete: boolean; message?: string } | null = null;
  private uncommitted: ChangeCounts | undefined;
  /** Oldest first. */
  private snapshots: HistorySnapshot[] = [];
  /** Hash of the commit being viewed; null = the live model ("Now"). */
  private selected: string | null = null;
  private composed: ComposedSnapshot | null = null;
  private playTimer = 0;

  /** Live layout captured when history viewing started. */
  private livePos = new Map<string, Pos>();
  /** Positions given to tables that do not exist now; kept so they never move between snapshots. */
  private readonly placed = new Map<string, Pos>();
  private readonly sizes = new Map<string, { width: number; height: number }>();

  constructor(
    private readonly stage: HTMLElement,
    private readonly diagram: Diagram,
    private readonly host: TimeMachineHost,
  ) {
    this.toolbarButton = button({
      class: 'tb-btn tb-text tm-toolbar-btn',
      label: 'History',
      icon: tmIcon('history'),
      title: 'Schema history: how the database evolved (H)',
      attrs: { 'aria-pressed': 'false', 'aria-keyshortcuts': 'H' },
      on: { click: () => this.toggle() },
    });
    this.toolbarButton.hidden = true;

    this.playBtn = button({ class: 'tm-btn tm-play', icon: tmIcon('play', true), title: 'Play through history', attrs: { 'aria-label': 'Play through history' }, on: { click: () => this.togglePlay() } });
    this.prevBtn = button({ class: 'tm-btn', icon: tmIcon('prev'), title: 'Older commit (←)', attrs: { 'aria-label': 'Older commit' }, on: { click: () => this.step(-1) } });
    this.nextBtn = button({ class: 'tm-btn', icon: tmIcon('next'), title: 'Newer commit (→)', attrs: { 'aria-label': 'Newer commit' }, on: { click: () => this.step(1) } });
    this.stopBtn = button({ class: 'tm-btn tm-text', icon: tmIcon('stop', true), label: 'Stop', title: 'Stop reading history', on: { click: () => post({ type: 'history', request: { kind: 'cancel' } }) } });
    this.refreshBtn = button({ class: 'tm-btn', icon: tmIcon('refresh'), title: 'Read the history again', attrs: { 'aria-label': 'Read the history again' }, on: { click: () => this.load(true) } });
    const closeBtn = button({ class: 'tm-btn', icon: tmIcon('close'), title: 'Close history (H)', attrs: { 'aria-label': 'Close history' }, on: { click: () => this.setOpen(false) } });

    const legend = el('span', { class: 'tm-legend', attrs: { 'aria-hidden': 'true' } }, [
      el('span', { class: 'tm-key added', text: 'added' }),
      el('span', { class: 'tm-key changed', text: 'changed' }),
      el('span', { class: 'tm-key removed', text: 'removed' }),
    ]);
    const head = el('div', { class: 'tm-head' }, [
      el('div', { class: 'tm-controls' }, [this.playBtn, this.prevBtn, this.nextBtn]),
      el('div', { class: 'tm-heading' }, [el('span', { class: 'tm-title', text: 'Schema history' }), this.subtitle]),
      legend,
      el('div', { class: 'tm-actions' }, [this.status, this.stopBtn, this.refreshBtn, closeBtn]),
    ]);
    this.scroller.appendChild(this.track);
    this.strip = el('section', { class: 'tm-strip', attrs: { 'aria-label': 'Schema history' } }, [head, this.scroller]);
    this.strip.hidden = true;
    this.strip.addEventListener('keydown', (e) => this.onKey(e));
    this.scroller.addEventListener('scroll', () => this.hideTip());

    this.banner = el('div', { class: 'tm-banner', attrs: { role: 'status', 'aria-live': 'polite' } });
    this.banner.hidden = true;
    this.tooltip = el('div', { class: 'tm-tip', attrs: { role: 'tooltip' } });
    this.tooltip.hidden = true;
    document.body.appendChild(this.tooltip);

    window.addEventListener('keydown', (e) => {
      if ((e.key === 'h' || e.key === 'H') && !e.ctrlKey && !e.metaKey && !e.altKey && !isFormField(e.target) && !keyboardTakenByOverlay() && this.available) {
        e.preventDefault();
        this.toggle();
      }
    });
    post({ type: 'history', request: { kind: 'probe' } });
  }

  /** True while an older schema is drawn: layout / notes edits must not be saved. */
  get viewing(): boolean {
    return this.selected !== null;
  }

  // ── Host events ──────────────────────────────────────────────────────────────────────────────

  onEvent(e: HistoryEvent): void {
    switch (e.kind) {
      case 'availability':
        this.available = e.available;
        this.toolbarButton.hidden = !e.available;
        if (!e.available && this.open) this.setOpen(false);
        break;
      case 'open':
        this.setOpen(true, false);
        break;
      case 'start':
        if (this.viewing) this.select(null);
        this.stopPlay();
        this.snapshots = [];
        this.loading = true;
        this.requested = true;
        this.end = null;
        this.walked = 0;
        this.uncommitted = undefined;
        this.branch = e.branch;
        this.maxCommits = e.maxCommits;
        this.render();
        break;
      case 'progress':
        this.walked = e.walked;
        if (e.uncommitted) this.uncommitted = e.uncommitted;
        this.renderStatus();
        if (e.uncommitted) this.renderTrack();
        break;
      case 'snapshot': {
        // Snapshots arrive newest first; keep the list oldest first.
        const at = this.snapshots.findIndex((s) => s.index < e.snapshot.index);
        this.snapshots.splice(at < 0 ? this.snapshots.length : at, 0, e.snapshot);
        this.render(e.snapshot.commit.hash);
        break;
      }
      case 'end':
        this.loading = false;
        this.walked = e.walked;
        this.end = { status: e.status, complete: e.complete, message: e.message };
        this.render();
        break;
    }
  }

  // ── Rendering hooks for the App ──────────────────────────────────────────────────────────────

  /** Positions for a snapshot: live positions for tables that exist now, stable spots for the others. */
  place(graph: VisibleGraph, metrics: Map<string, CardMetrics>): Map<string, Pos> {
    const nodes = graph.entities.map((e) => ({ id: e.id, width: metrics.get(e.id)?.width ?? 180, height: metrics.get(e.id)?.height ?? 60 }));
    const known = new Map(this.livePos);
    for (const [id, p] of this.placed) known.set(id, p);
    const edges = graph.edges.filter((e) => !e.self).map((e) => [e.from, e.to] as [string, string]);
    const out = placeNodes({ nodes, known, knownSizes: this.sizes, edges });
    for (const n of nodes) {
      this.sizes.set(n.id, { width: n.width, height: n.height });
      if (!this.livePos.has(n.id)) this.placed.set(n.id, out.get(n.id)!);
    }
    return out;
  }

  /**
   * The live map was laid out again while a commit is shown (column mode or direction changed):
   * tables that exist now take their new places and the ghosts of removed ones are placed afresh.
   */
  setLiveLayout(positions: ReadonlyMap<string, Pos>, sizes: ReadonlyMap<string, { width: number; height: number }>): void {
    if (!this.viewing) return;
    this.livePos = new Map(positions);
    this.placed.clear();
    this.sizes.clear();
    for (const [id, s] of sizes) this.sizes.set(id, s);
  }

  /** Adds the change highlighting to the freshly rendered diagram (no-op for the live model). */
  decorate(root: SVGSVGElement): void {
    const view = this.composed;
    root.classList.toggle('hist-view', !!view);
    root.classList.toggle('hist-has-changes', !!view && view.marks.entities.size + view.marks.relations.size > 0);
    if (!view) return;
    const { marks } = view;
    for (const g of Array.from(root.querySelectorAll<SVGGElement>('.node[data-id]'))) {
      const id = g.getAttribute('data-id')!;
      const mark = marks.entities.get(id);
      g.classList.add(mark ? `hist-${mark}` : 'hist-same');
      const width = Number(g.querySelector('.card-bg')?.getAttribute('width')) || 160;
      const cols = marks.columns.get(id);
      let added = 0;
      let removed = 0;
      let changed = 0;
      if (cols) {
        for (const row of Array.from(g.querySelectorAll<SVGGElement>('.row[data-col]'))) {
          const m = cols.get((row.getAttribute('data-col') ?? '').toLowerCase());
          if (!m || mark === 'added' || mark === 'removed') continue;
          row.classList.add(`hist-col-${m}`);
          const bg = row.querySelector('.row-bg');
          const y = Number(bg?.getAttribute('y') ?? 0);
          const h = Number(bg?.getAttribute('height') ?? 22);
          row.insertBefore(svg('rect', { class: 'hist-col-bar', x: 1, y: y + 3, width: 3, height: Math.max(4, h - 6), rx: 1.5 }), bg?.nextSibling ?? null);
        }
        for (const m of cols.values()) {
          if (m === 'added') added++;
          else if (m === 'removed') removed++;
          else changed++;
        }
      }
      if (mark) g.appendChild(this.badge(mark, width, mark === 'changed' ? { added, removed, changed, total: added + removed + changed } : undefined));
    }
    for (const g of Array.from(root.querySelectorAll<SVGGElement>('.edge[data-id]'))) {
      const id = (g.getAttribute('data-id') ?? '').replace(/~m2m$/, '');
      const mark = marks.relations.get(id);
      if (!mark) continue;
      g.classList.add(`hist-${mark}`);
      // Normalised length so the CSS can "draw" new relations.
      if (mark === 'added') g.querySelector('.edge-line')?.setAttribute('pathLength', '1');
    }
  }

  private badge(mark: Mark, cardWidth: number, counts?: ChangeCounts): SVGGElement {
    const text = mark === 'added' ? 'NEW' : mark === 'removed' ? 'REMOVED' : counts && counts.total ? countsText(counts) : 'CHANGED';
    const w = Math.round(text.length * 6.6 + 14);
    const g = svg('g', { class: `hist-badge ${mark}`, transform: `translate(${Math.max(4, cardWidth - w - 8)} -9)`, 'aria-hidden': 'true' });
    g.appendChild(svg('rect', { width: w, height: 18, rx: 9, ry: 9 }));
    const t = svgText(text, { x: w / 2, y: 9.5, 'text-anchor': 'middle' });
    t.setAttribute('dominant-baseline', 'central');
    g.appendChild(t);
    return g;
  }

  // ── Opening, loading, selection ──────────────────────────────────────────────────────────────

  toggle(): void {
    this.setOpen(!this.open);
  }

  private setOpen(open: boolean, focus = true): void {
    if (open && !this.available) return;
    if (!open) {
      this.stopPlay();
      if (this.viewing) this.select(null);
      this.hideTip();
    }
    if (this.open !== open) {
      this.open = open;
      this.strip.hidden = !open;
      this.stage.classList.toggle('tm-open', open);
      this.toolbarButton.setAttribute('aria-pressed', String(open));
      this.toolbarButton.classList.toggle('is-active', open);
      this.host.resized();
    }
    if (open) {
      if (!this.requested) this.load(false);
      this.render();
      if (focus) this.focusSelected();
    }
  }

  private load(refresh: boolean): void {
    this.requested = true;
    this.loading = true;
    this.render();
    post({ type: 'history', request: { kind: 'load', ...(refresh ? { refresh: true } : {}) } });
  }

  /** Index of the selection in [...snapshots, Now]. */
  private selectedIndex(): number {
    if (this.selected === null) return this.snapshots.length;
    const i = this.snapshots.findIndex((s) => s.commit.hash === this.selected);
    return i < 0 ? this.snapshots.length : i;
  }

  private step(delta: number): void {
    this.stopPlay();
    this.selectIndex(stepIndex(this.selectedIndex(), delta, this.snapshots.length + 1));
    this.focusSelected();
  }

  private selectIndex(i: number): void {
    const s = this.snapshots[i];
    this.select(s ? s.commit.hash : null);
  }

  /** Shows a commit (or the live model for `null`). */
  private select(hash: string | null): void {
    const i = hash === null ? -1 : this.snapshots.findIndex((s) => s.commit.hash === hash);
    if (i < 0) {
      if (this.selected === null) return this.render();
      this.selected = null;
      this.composed = null;
      document.body.classList.remove('dbn-history-view');
      this.host.show(null);
      this.livePos.clear();
      this.placed.clear();
      this.sizes.clear();
      return this.render();
    }
    if (this.selected === null) this.captureLive();
    const s = this.snapshots[i];
    this.selected = hash;
    this.composed = composeSnapshot(s.model, s.diff, this.snapshots[i - 1]?.model);
    document.body.classList.add('dbn-history-view');
    this.host.show(this.composed.model, s.model);
    this.render();
    this.revealChanges(this.composed.touched);
  }

  /** Remembers the live layout (positions and card sizes) before the first snapshot is drawn. */
  private captureLive(): void {
    this.livePos = new Map(Object.entries(this.host.livePositions()));
    this.placed.clear();
    this.sizes.clear();
    for (const g of Array.from(this.diagram.svgRoot.querySelectorAll('.node[data-id]'))) {
      const bg = g.querySelector('.card-bg');
      const width = Number(bg?.getAttribute('width'));
      const height = Number(bg?.getAttribute('height'));
      if (width > 0 && height > 0) this.sizes.set(g.getAttribute('data-id')!, { width, height });
    }
  }

  /** Brings the changed tables into view when none of them is visible (after the render settles). */
  private revealChanges(ids: string[]): void {
    if (!ids.length) return;
    const check = () => {
      if (!this.viewing) return;
      const box = this.diagram.svgRoot.getBoundingClientRect();
      const visible = ids.some((id) => {
        const g = this.diagram.svgRoot.querySelector(`.node[data-id="${CSS.escape(id)}"]`);
        if (!g) return false;
        const r = g.getBoundingClientRect();
        return r.right > box.left + 20 && r.left < box.right - 20 && r.bottom > box.top + 20 && r.top < box.bottom - 20;
      });
      if (!visible) this.diagram.centerEntity(ids[0], true);
    };
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(check)));
  }

  // ── Playback ─────────────────────────────────────────────────────────────────────────────────

  private togglePlay(): void {
    if (this.playTimer) return this.stopPlay();
    if (!this.snapshots.length) return;
    const atEnd = this.selectedIndex() >= this.snapshots.length;
    this.selectIndex(atEnd ? 0 : this.selectedIndex() + 1);
    this.playTimer = window.setInterval(() => {
      const next = this.selectedIndex() + 1;
      this.selectIndex(next);
      if (next >= this.snapshots.length) this.stopPlay();
    }, PLAY_INTERVAL_MS);
    this.renderControls();
  }

  private stopPlay(): void {
    if (!this.playTimer) return;
    window.clearInterval(this.playTimer);
    this.playTimer = 0;
    this.renderControls();
  }

  // ── Keyboard ─────────────────────────────────────────────────────────────────────────────────

  private onKey(e: KeyboardEvent): void {
    if (isFormField(e.target)) return;
    const count = this.snapshots.length + 1;
    let target = -1;
    if (e.key === 'ArrowLeft') target = stepIndex(this.selectedIndex(), -1, count);
    else if (e.key === 'ArrowRight') target = stepIndex(this.selectedIndex(), 1, count);
    else if (e.key === 'Home') target = 0;
    else if (e.key === 'End') target = count - 1;
    else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (this.viewing) this.select(null);
      else this.setOpen(false);
      return;
    } else return;
    e.preventDefault();
    this.stopPlay();
    this.selectIndex(target);
    this.focusSelected();
  }

  private focusSelected(): void {
    const marker = this.track.querySelector<HTMLElement>('.tm-mark[aria-selected="true"]');
    marker?.focus({ preventScroll: true });
    marker?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // ── DOM ──────────────────────────────────────────────────────────────────────────────────────

  private render(enter?: string): void {
    this.renderControls();
    this.renderStatus();
    this.renderTrack(enter);
    this.renderBanner();
  }

  private renderControls(): void {
    const has = this.snapshots.length > 0;
    clear(this.playBtn);
    this.playBtn.appendChild(tmIcon(this.playTimer ? 'pause' : 'play', true));
    const label = this.playTimer ? 'Pause' : 'Play through history';
    this.playBtn.title = label;
    this.playBtn.setAttribute('aria-label', label);
    this.playBtn.disabled = !has;
    const i = this.selectedIndex();
    this.prevBtn.disabled = !has || i <= 0;
    this.nextBtn.disabled = !has || i >= this.snapshots.length;
  }

  private renderStatus(): void {
    clear(this.status);
    this.stopBtn.hidden = !this.loading;
    this.refreshBtn.hidden = this.loading;
    const n = this.snapshots.length;
    const changes = `${n} schema change${n === 1 ? '' : 's'}`;
    const on = this.branch ? ` on ${this.branch}` : '';
    if (this.loading) {
      this.subtitle.textContent = `${changes}${on}`;
      this.status.append(el('span', { class: 'spinner spinner-sm' }), el('span', { text: this.walked ? `Reading commit ${this.walked}…` : 'Reading history…' }));
      return;
    }
    const scanned = this.walked ? ` · ${this.walked} commit${this.walked === 1 ? '' : 's'} read` : '';
    const reach = this.end?.complete ? ' · back to the first commit' : '';
    this.subtitle.textContent = `${changes}${on}${scanned}${reach}`;
    if (this.end?.status === 'cancelled') this.status.appendChild(el('span', { class: 'tm-note', text: 'Stopped' }));
  }

  private renderTrack(enter?: string): void {
    const scrollRight = this.scroller.scrollWidth - this.scroller.clientWidth - this.scroller.scrollLeft < 4;
    const hadFocus = this.track.contains(document.activeElement);
    clear(this.track);
    this.hideTip();
    const now = Date.now();
    const selIndex = this.selectedIndex();

    if (!this.snapshots.length) {
      const text = this.loading
        ? 'Reading the history of the schema files…'
        : this.end?.status === 'error'
          ? this.end.message ?? 'Could not read the git history.'
          : this.requested
            ? `No schema changes found in the last ${this.walked || this.maxCommits} commits.`
            : '';
      if (text) this.track.appendChild(el('div', { class: `tm-empty${this.loading ? ' is-loading' : ''}`, text }));
    }

    const max = Math.max(1, ...this.snapshots.map((s) => s.counts.total));
    this.snapshots.forEach((s, i) => {
      const marker = this.marker(s.counts, max, shortDate(s.commit.authorDate, now), i, selIndex);
      marker.dataset.hash = s.commit.hash;
      marker.setAttribute('aria-label', `${shortHash(s.commit.hash)}, ${relativeTime(s.commit.authorDate, now)}: ${s.commit.message || '(no message)'}. ${countsText(s.counts)}`);
      if (s.commit.hash === enter) marker.classList.add('tm-enter');
      marker.addEventListener('click', () => {
        this.stopPlay();
        this.select(s.commit.hash);
      });
      marker.addEventListener('pointerenter', () => this.showTip(marker, s));
      marker.addEventListener('pointerleave', () => this.hideTip());
      marker.addEventListener('focus', () => this.showTip(marker, s));
      marker.addEventListener('blur', () => this.hideTip());
      this.track.appendChild(marker);
    });

    const nowCounts = this.uncommitted ?? { added: 0, removed: 0, changed: 0, total: 0 };
    const nowMarker = this.marker(nowCounts, max, 'Now', this.snapshots.length, selIndex);
    nowMarker.classList.add('tm-now');
    nowMarker.setAttribute('aria-label', nowCounts.total ? `Now, with uncommitted schema changes: ${countsText(nowCounts)}` : 'Now: the current schema');
    nowMarker.title = nowCounts.total ? 'Now: the working tree, including uncommitted changes' : 'Now: the current schema';
    nowMarker.addEventListener('click', () => {
      this.stopPlay();
      this.select(null);
    });
    this.track.appendChild(nowMarker);

    if (scrollRight || enter) this.scroller.scrollLeft = this.scroller.scrollWidth;
    if (hadFocus) this.focusSelected();
    else this.track.querySelector('.tm-mark[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  private marker(counts: ChangeCounts, max: number, label: string, index: number, selIndex: number): HTMLButtonElement {
    const selected = index === selIndex;
    const marker = button({
      class: `tm-mark tone-${markerTone(counts)}${index < selIndex ? ' tm-past' : ''}${selected ? ' tm-current' : ''}`,
      attrs: { role: 'option', 'aria-selected': String(selected), tabindex: selected ? '0' : '-1' },
    });
    const dot = el('span', { class: 'tm-dot' });
    const r = markerRadius(counts.total, max);
    const shares = markerShares(counts);
    dot.style.setProperty('--tm-size', `${r * 2}px`);
    dot.style.setProperty('--tm-a', `${shares.added}%`);
    dot.style.setProperty('--tm-c', `${shares.added + shares.changed}%`);
    marker.append(
      el('span', { class: 'tm-counts' }, countSpans(counts)),
      el('span', { class: 'tm-dot-row' }, [dot]),
      el('span', { class: 'tm-date', text: label }),
    );
    return marker;
  }

  private renderBanner(): void {
    clear(this.banner);
    const s = this.selected === null ? undefined : this.snapshots.find((x) => x.commit.hash === this.selected);
    this.banner.hidden = !s;
    if (!s) return;
    const now = Date.now();
    const position = `${this.selectedIndex() + 1} of ${this.snapshots.length}`;
    this.banner.append(
      el('span', { class: 'tm-banner-icon', attrs: { 'aria-hidden': 'true' } }, [tmIcon('history')]),
      el('span', { class: 'tm-banner-text' }, [
        'Viewing ',
        el('code', { class: 'tm-hash', text: shortHash(s.commit.hash) }),
        el('span', { class: 'tm-sep', text: ' · ' }),
        el('span', { text: relativeTime(s.commit.authorDate, now), title: s.commit.authorDate ? new Date(s.commit.authorDate).toLocaleString() : undefined }),
        el('span', { class: 'tm-sep', text: ' · ' }),
        el('span', { class: 'tm-banner-msg', text: s.commit.message || '(no message)', title: s.commit.message }),
      ]),
      chipList(s.diff, 'tm-banner-chips'),
      el('span', { class: 'tm-readonly', text: `${position} · read-only`, title: 'Layout and notes are not saved while viewing history' }),
      button({ class: 'tm-back', label: 'Back to now', title: 'Return to the current schema (Esc in the timeline)', on: { click: () => (this.stopPlay(), this.select(null)) } }),
    );
  }

  private showTip(anchor: HTMLElement, s: HistorySnapshot): void {
    const now = Date.now();
    clear(this.tooltip);
    const meta = [shortHash(s.commit.hash), s.commit.authorName, relativeTime(s.commit.authorDate, now)].filter((x): x is string => !!x);
    this.tooltip.append(
      el('div', { class: 'tm-tip-meta' }, meta.flatMap((m, i) => [i ? el('span', { class: 'tm-sep', text: ' · ' }) : null, el(i === 0 ? 'code' : 'span', { text: m })])),
      el('div', { class: 'tm-tip-msg', text: s.commit.message || '(no message)' }),
      chipList(s.diff, 'tm-tip-chips'),
    );
    if (s.commit.authorDate) this.tooltip.appendChild(el('div', { class: 'tm-tip-date', text: new Date(s.commit.authorDate).toLocaleString() }));
    this.tooltip.hidden = false;
    // Measured at the corner, where it can take its full width, then moved above the marker. Anchored
    // by its bottom edge so it stays on the strip if the panel is resized while it shows.
    Object.assign(this.tooltip.style, { left: '0px', top: '0px', bottom: 'auto' });
    const a = anchor.getBoundingClientRect();
    const t = this.tooltip.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - t.width - 8, a.left + a.width / 2 - t.width / 2));
    const bottom = Math.min(window.innerHeight - t.height - 8, window.innerHeight - a.top + 8);
    Object.assign(this.tooltip.style, { left: `${Math.round(left)}px`, top: 'auto', bottom: `${Math.round(bottom)}px` });
  }

  private hideTip(): void {
    this.tooltip.hidden = true;
  }
}
