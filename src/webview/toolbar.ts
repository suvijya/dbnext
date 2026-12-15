/**
 * The top toolbar: search, fit, zoom, direction, column mode, filters popover, re-layout, export
 * menu, rescan and the side-panel toggle. All controls are real <button>/<input>/<select> with
 * aria-labels so the toolbar is fully keyboard reachable.
 */

import { button, el } from './dom';
import { uiIcon } from './icons';
import type { SavedView } from '../core/views';
import type { ColumnMode, Direction, Filters } from './types';

export interface FilterOption {
  value: string;
  label: string;
}

export interface ToolbarOptions {
  columnMode: ColumnMode;
  direction: Direction;
  filters: Filters;
}

export interface ToolbarCallbacks {
  onSearch(query: string): void;
  onSearchCycle(dir: 1 | -1): void;
  onFit(): void;
  onZoom(kind: 'in' | 'out' | 'reset'): void;
  onDirection(dir: Direction): void;
  onColumnMode(mode: ColumnMode): void;
  onFiltersChange(filters: Filters): void;
  onRelayout(): void;
  onExport(kind: ExportKind): void;
  onApplyView(name: string | null): void;
  onSaveView(name: string): void;
  onDeleteView(name: string): void;
  onRescan(): void;
  onTogglePanel(): void;
}

export type ExportKind = 'markdown' | 'mermaid' | 'svg' | 'png' | 'dbml' | 'plantuml' | 'html' | 'code';

export class Toolbar {
  readonly el: HTMLElement;
  private readonly searchInput: HTMLInputElement;
  private readonly searchCounter: HTMLElement;
  private readonly zoomLabel: HTMLButtonElement;
  private readonly directionBtn: HTMLButtonElement;
  private readonly columnSelect: HTMLSelectElement;
  private readonly filtersBtn: HTMLButtonElement;
  private readonly filtersPopover: HTMLElement;
  private readonly exportBtn: HTMLButtonElement;
  private readonly viewsBtn: HTMLButtonElement;
  private readonly viewsPopover: HTMLElement;
  private views: SavedView[] = [];
  private activeView: string | null = null;
  private readonly exportPopover: HTMLElement;
  /** Export items built from the current schema (see setHistoryView). */
  private readonly liveOnlyExports: HTMLButtonElement[] = [];
  private readonly historyNote = el('p', {
    class: 'tb-menu-note',
    text: 'Showing a past commit: SVG and PNG export it as drawn. The other exports use the current schema; go back to now for them.',
  });

  private filters: Filters;
  private direction: Direction;
  private schemas: FilterOption[] = [];
  private sources: FilterOption[] = [];
  private engines: FilterOption[] = [];

  constructor(opts: ToolbarOptions, private readonly cb: ToolbarCallbacks) {
    this.filters = opts.filters;
    this.direction = opts.direction;
    this.el = el('header', { class: 'toolbar', attrs: { role: 'toolbar', 'aria-label': 'Diagram controls' } });

    // Search
    const searchWrap = el('div', { class: 'tb-group tb-search' });
    this.searchInput = el('input', {
      class: 'tb-input',
      type: 'search',
      attrs: { placeholder: 'Search tables & columns', 'aria-label': 'Search tables and columns', spellcheck: 'false' },
    });
    this.searchInput.addEventListener('input', () => this.cb.onSearch(this.searchInput.value));
    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.cb.onSearchCycle(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape' && this.searchInput.value) {
        e.preventDefault();
        this.searchInput.value = '';
        this.cb.onSearch('');
      }
    });
    this.searchCounter = el('span', { class: 'tb-search-count', attrs: { 'aria-live': 'polite' } });
    searchWrap.append(iconSpan('search'), this.searchInput, this.searchCounter);

    // View controls
    const view = el('div', { class: 'tb-group' });
    const fitBtn = button({ class: 'tb-btn', icon: uiIcon('fit'), title: 'Fit to view (0)', attrs: { 'aria-label': 'Fit to view' }, on: { click: () => this.cb.onFit() } });
    const zoomOut = button({ class: 'tb-btn', icon: uiIcon('minus'), title: 'Zoom out (-)', attrs: { 'aria-label': 'Zoom out' }, on: { click: () => this.cb.onZoom('out') } });
    this.zoomLabel = button({ class: 'tb-btn tb-zoom', label: '100%', title: 'Reset zoom to 100%', attrs: { 'aria-label': 'Reset zoom' }, on: { click: () => this.cb.onZoom('reset') } });
    const zoomIn = button({ class: 'tb-btn', icon: uiIcon('plus'), title: 'Zoom in (+)', attrs: { 'aria-label': 'Zoom in' }, on: { click: () => this.cb.onZoom('in') } });
    view.append(fitBtn, zoomOut, this.zoomLabel, zoomIn);

    // Direction + columns
    const layoutGroup = el('div', { class: 'tb-group' });
    this.directionBtn = button({
      class: 'tb-btn tb-text',
      label: this.directionLabel(),
      title: 'Toggle layout direction',
      attrs: { 'aria-label': 'Toggle layout direction' },
      icon: uiIcon('direction'),
      on: { click: () => this.cb.onDirection(this.direction === 'LR' ? 'TB' : 'LR') },
    });
    this.columnSelect = el('select', { class: 'tb-select', attrs: { 'aria-label': 'Column display mode' } });
    for (const [value, text] of [['all', 'All columns'], ['keys', 'Keys only'], ['none', 'Header only']] as const) {
      const o = el('option', { text, attrs: { value } });
      if (value === opts.columnMode) o.selected = true;
      this.columnSelect.appendChild(o);
    }
    this.columnSelect.addEventListener('change', () => this.cb.onColumnMode(this.columnSelect.value as ColumnMode));
    const colWrap = el('label', { class: 'tb-select-wrap' }, [iconSpan('columns'), this.columnSelect]);
    layoutGroup.append(this.directionBtn, colWrap);

    // Filters
    const filterGroup = el('div', { class: 'tb-group tb-popover-host' });
    this.filtersBtn = button({ class: 'tb-btn tb-text', label: 'Filters', icon: uiIcon('filter'), title: 'Filters', attrs: { 'aria-haspopup': 'true', 'aria-expanded': 'false' }, on: { click: () => this.togglePopover('filters') } });
    this.filtersPopover = el('div', { class: 'tb-popover', attrs: { role: 'dialog', 'aria-label': 'Filters' } });
    this.filtersPopover.hidden = true;
    filterGroup.append(this.filtersBtn, this.filtersPopover);

    // Saved views
    const viewsGroup = el('div', { class: 'tb-group tb-popover-host' });
    this.viewsBtn = button({ class: 'tb-btn tb-text', label: 'Views', icon: uiIcon('columns'), title: 'Saved views', attrs: { 'aria-haspopup': 'true', 'aria-expanded': 'false' }, on: { click: () => this.togglePopover('views') } });
    this.viewsPopover = el('div', { class: 'tb-popover', attrs: { role: 'dialog', 'aria-label': 'Saved views' } });
    this.viewsPopover.hidden = true;
    viewsGroup.append(this.viewsBtn, this.viewsPopover);

    // Re-layout
    const relayoutBtn = button({ class: 'tb-btn tb-text', label: 'Re-layout', icon: uiIcon('relayout'), title: 'Reset node positions and re-layout', attrs: { 'aria-label': 'Re-layout' }, on: { click: () => this.cb.onRelayout() } });

    // Export
    const exportGroup = el('div', { class: 'tb-group tb-popover-host' });
    this.exportBtn = button({ class: 'tb-btn tb-text', label: 'Export', icon: uiIcon('download'), title: 'Export', attrs: { 'aria-haspopup': 'true', 'aria-expanded': 'false' }, on: { click: () => this.togglePopover('export') } });
    this.exportPopover = el('div', { class: 'tb-popover', attrs: { role: 'menu', 'aria-label': 'Export' } });
    this.exportPopover.hidden = true;
    this.historyNote.hidden = true;
    this.exportPopover.append(
      this.historyNote,
      this.menuItem('Export Markdown…', 'file', () => this.pick('markdown'), true, true),
      this.menuItem('Copy Mermaid (visible)', 'copy', () => this.pick('mermaid'), false, true),
      this.menuItem('Save PNG…', 'download', () => this.pick('png')),
      this.menuItem('Copy DBML (visible)', 'copy', () => this.pick('dbml'), false, true),
      this.menuItem('Copy PlantUML (visible)', 'copy', () => this.pick('plantuml'), false, true),
      this.menuItem('Save SVG…', 'download', () => this.pick('svg')),
      this.menuItem('Export Interactive HTML…', 'file', () => this.pick('html'), true, true),
      this.menuItem('Generate code (visible)…', 'file', () => this.pick('code'), true, true),
    );
    exportGroup.append(this.exportBtn, this.exportPopover);

    // Rescan + panel toggle
    const endGroup = el('div', { class: 'tb-group tb-end' });
    const rescanBtn = button({ class: 'tb-btn host-only', icon: uiIcon('refresh'), title: 'Rescan workspace', attrs: { 'aria-label': 'Rescan workspace' }, on: { click: () => this.cb.onRescan() } });
    const panelBtn = button({ class: 'tb-btn', icon: uiIcon('panel'), title: 'Toggle details panel', attrs: { 'aria-label': 'Toggle details panel' }, on: { click: () => this.cb.onTogglePanel() } });
    endGroup.append(rescanBtn, panelBtn);

    this.el.append(searchWrap, view, layoutGroup, filterGroup, viewsGroup, relayoutBtn, exportGroup, endGroup);

    document.addEventListener('pointerdown', (e) => {
      if (!this.el.contains(e.target as Node)) this.closePopovers();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.closePopovers();
    });
  }

  private directionLabel(): string {
    return this.direction === 'LR' ? 'Left→Right' : 'Top→Bottom';
  }

  /**
   * `hostOnly`: needs VS Code, hidden in the standalone HTML page (see host.ts). `liveOnly`: built
   * from the current schema, so turned off while a past commit is shown (see setHistoryView).
   */
  private menuItem(label: string, iconName: Parameters<typeof uiIcon>[0], onClick: () => void, hostOnly = false, liveOnly = false): HTMLElement {
    const item = button({ class: hostOnly ? 'tb-menu-item host-only' : 'tb-menu-item', label, icon: uiIcon(iconName), attrs: { role: 'menuitem' }, on: { click: onClick } });
    if (liveOnly) this.liveOnlyExports.push(item);
    return item;
  }

  /**
   * While a past commit is shown only Save SVG / PNG match the map (they draw that commit); the
   * other exports are built by the extension from the current schema, so they wait for "Back to now".
   */
  setHistoryView(on: boolean): void {
    this.historyNote.hidden = !on;
    for (const item of this.liveOnlyExports) {
      item.disabled = on;
      item.setAttribute('aria-disabled', String(on));
    }
  }

  private pick(kind: ExportKind): void {
    this.closePopovers();
    this.cb.onExport(kind);
  }

  private togglePopover(which: 'filters' | 'export' | 'views'): void {
    const open = which === 'filters' ? this.filtersPopover.hidden : which === 'views' ? this.viewsPopover.hidden : this.exportPopover.hidden;
    this.closePopovers();
    if (which === 'filters' && open) {
      this.renderFilters();
      this.filtersPopover.hidden = false;
      this.filtersBtn.setAttribute('aria-expanded', 'true');
    } else if (which === 'views' && open) {
      this.renderViews();
      this.viewsPopover.hidden = false;
      this.viewsBtn.setAttribute('aria-expanded', 'true');
    } else if (which === 'export' && open) {
      this.exportPopover.hidden = false;
      this.exportBtn.setAttribute('aria-expanded', 'true');
    }
  }

  private closePopovers(): void {
    this.filtersPopover.hidden = true;
    this.exportPopover.hidden = true;
    this.viewsPopover.hidden = true;
    this.viewsBtn.setAttribute('aria-expanded', 'false');
    this.filtersBtn.setAttribute('aria-expanded', 'false');
    this.exportBtn.setAttribute('aria-expanded', 'false');
  }

  // ── Public updates ───────────────────────────────────────────────────────────────────────────

  /** Adds a control owned by another component (e.g. the schema history toggle) before the rescan / panel buttons. */
  addControl(control: HTMLElement): void {
    this.el.insertBefore(control, this.el.querySelector('.tb-end'));
  }

  setZoom(scale: number): void {
    this.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
  }

  setSearchStatus(current: number, total: number): void {
    this.searchCounter.textContent = total > 0 ? `${current} / ${total}` : this.searchInput.value.trim() ? '0 / 0' : '';
  }

  focusSearch(): void {
    this.searchInput.focus();
    this.searchInput.select();
  }

  setColumnMode(mode: ColumnMode): void {
    this.columnSelect.value = mode;
  }

  setDirection(dir: Direction): void {
    this.direction = dir;
    const text = this.directionLabel();
    // keep the icon, replace trailing text node
    const last = this.directionBtn.lastChild;
    if (last && last.nodeType === Node.TEXT_NODE) last.textContent = text;
  }

  setFilterOptions(schemas: FilterOption[], sources: FilterOption[], engines: FilterOption[]): void {
    this.schemas = schemas;
    this.sources = sources;
    this.engines = engines;
  }

  setViews(views: SavedView[], active: string | null): void {
    this.views = views;
    this.activeView = active;
    const label = this.viewsBtn.lastChild;
    if (label && label.nodeType === Node.TEXT_NODE) label.textContent = active ? `Views: ${active}` : 'Views';
    if (!this.viewsPopover.hidden) this.renderViews();
  }

  private renderViews(): void {
    const pop = this.viewsPopover;
    while (pop.firstChild) pop.removeChild(pop.firstChild);
    const pickView = (name: string | null): void => {
      this.closePopovers();
      this.cb.onApplyView(name);
    };
    const all = button({ class: 'tb-menu-item', label: this.activeView === null ? '✓ All tables' : 'All tables', attrs: { role: 'menuitem' }, on: { click: () => pickView(null) } });
    pop.appendChild(all);
    for (const v of this.views) {
      const row = el('div', { class: 'view-row' });
      row.append(
        button({ class: 'tb-menu-item', label: `${v.name === this.activeView ? '✓ ' : ''}${v.name} (${v.entities.length})`, attrs: { role: 'menuitem' }, on: { click: () => pickView(v.name) } }),
        // Views are saved by the extension (.dbnext/views.json): saving and deleting need VS Code.
        button({ class: 'tb-btn host-only', label: '×', title: `Delete view ${v.name}`, attrs: { 'aria-label': `Delete view ${v.name}` }, on: { click: () => this.cb.onDeleteView(v.name) } }),
      );
      pop.appendChild(row);
    }
    const input = el('input', { class: 'tb-input', type: 'text', attrs: { placeholder: 'Name for the visible tables', 'aria-label': 'Saved view name', maxlength: '80' } });
    const save = (): void => {
      const name = input.value.trim();
      if (!name) return;
      this.cb.onSaveView(name);
      input.value = '';
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        save();
      }
    });
    pop.appendChild(el('div', { class: 'view-save host-only' }, [input, button({ class: 'tb-btn tb-text', label: 'Save view', title: 'Save the visible tables as a named view', on: { click: save } })]));
  }

  setFilters(filters: Filters): void {
    this.filters = filters;
    if (!this.filtersPopover.hidden) this.renderFilters();
  }

  private renderFilters(): void {
    const pop = this.filtersPopover;
    while (pop.firstChild) pop.removeChild(pop.firstChild);

    const emit = (): void => this.cb.onFiltersChange({ ...this.filters });

    const checkboxGroup = (title: string, options: FilterOption[], disabled: string[], onToggle: (value: string, checked: boolean) => void): HTMLElement | null => {
      if (!options.length) return null;
      const section = el('section', { class: 'filter-section' }, [el('h4', { class: 'filter-title', text: title })]);
      for (const opt of options) {
        const id = `flt-${title}-${opt.value}`.replace(/\W+/g, '-');
        const input = el('input', { type: 'checkbox', attrs: { id } });
        input.checked = !disabled.includes(opt.value);
        input.addEventListener('change', () => {
          onToggle(opt.value, input.checked);
          emit();
        });
        section.appendChild(el('label', { class: 'filter-row', attrs: { for: id } }, [input, el('span', { text: opt.label })]));
      }
      return section;
    };

    const toggleIn = (list: string[], value: string, checked: boolean): string[] =>
      checked ? list.filter((x) => x !== value) : list.includes(value) ? list : [...list, value];

    const s1 = checkboxGroup('Schemas', this.schemas, this.filters.disabledSchemas, (v, c) => (this.filters.disabledSchemas = toggleIn(this.filters.disabledSchemas, v, c)));
    const s2 = checkboxGroup('Sources', this.sources, this.filters.disabledSources, (v, c) => (this.filters.disabledSources = toggleIn(this.filters.disabledSources, v, c)));
    const s3 = checkboxGroup('Databases', this.engines, this.filters.disabledEngines, (v, c) => (this.filters.disabledEngines = toggleIn(this.filters.disabledEngines, v, c)));
    for (const s of [s1, s2, s3]) if (s) pop.appendChild(s);

    const toggles = el('section', { class: 'filter-section' }, [el('h4', { class: 'filter-title', text: 'Display' })]);
    const boolRow = (label: string, key: 'hideExternal' | 'hideInferred' | 'hideJoinTables'): HTMLElement => {
      const id = `flt-${key}`;
      const input = el('input', { type: 'checkbox', attrs: { id } });
      input.checked = this.filters[key];
      input.addEventListener('change', () => {
        this.filters[key] = input.checked;
        emit();
      });
      return el('label', { class: 'filter-row', attrs: { for: id } }, [input, el('span', { text: label })]);
    };
    toggles.append(boolRow('Hide external tables', 'hideExternal'), boolRow('Hide inferred relations', 'hideInferred'), boolRow('Hide join tables (show ↔ edges)', 'hideJoinTables'));

    const focusRow = el('div', { class: 'filter-row filter-focus' });
    focusRow.appendChild(el('span', { class: 'filter-focus-label', text: 'Focus mode' }));
    const focusSelect = el('select', { class: 'tb-select', attrs: { 'aria-label': 'Focus mode hops' } });
    for (const [value, text] of [['0', 'Off'], ['1', '1 hop'], ['2', '2 hops']] as const) {
      const o = el('option', { text, attrs: { value } });
      if (Number(value) === this.filters.focusHops) o.selected = true;
      focusSelect.appendChild(o);
    }
    focusSelect.addEventListener('change', () => {
      this.filters.focusHops = Number(focusSelect.value) as Filters['focusHops'];
      emit();
    });
    focusRow.appendChild(focusSelect);
    toggles.appendChild(focusRow);
    pop.appendChild(toggles);
  }
}

function iconSpan(name: Parameters<typeof uiIcon>[0]): HTMLElement {
  const span = el('span', { class: 'tb-icon', attrs: { 'aria-hidden': 'true' } });
  span.appendChild(uiIcon(name));
  return span;
}
