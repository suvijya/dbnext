/**
 * Query modes coordinator: "Path" (how do I join these tables?) and "Impact" (what breaks if I
 * delete a row here?). Owns the toolbar toggle, the P / I / Esc keys, table clicks while a mode is
 * active and the side panel override, so main.ts only forwards a few events.
 *
 * At most one mode is active. Everything they draw on the diagram is re-applied after each render
 * (see modeHighlight.ts), so filters, focus mode, re-layout and rescans keep working underneath.
 */

import './queryModes.css';

import type { SchemaModel } from '../core/model';
import { qualifiedName } from '../core/format';
import type { Diagram } from './diagram';
import type { SidePanel } from './sidePanel';
import { button, el, keyboardTakenByOverlay } from './dom';
import { icon, uiIcon } from './icons';
import { applyHighlight } from './modeHighlight';
import { ImpactMode } from './impact';
import { PathMode } from './pathMode';
import { post } from './vscode';

export interface QueryModesHost {
  /** The schema the modes work on: the live one, or the one of the commit shown (without the ghosts of what it removed). */
  getModel(): SchemaModel | null;
  /** Entities currently drawn (filters, focus mode and saved views applied). */
  getVisibleIds(): ReadonlySet<string> | undefined;
  getSelection(): string | null;
  openPanel(): void;
}

type Mode = 'path' | 'impact';

/** Zoom used when centring a table picked from the panel lists (matches main.ts). */
const READABLE_SCALE = 0.8;

export function pathIcon(): SVGSVGElement {
  return icon(['M2 2.5h4v3.5H2z', 'M10 10h4v3.5h-4z', 'M6 4.25h2.5v7.5H10']);
}

function isFormField(target: EventTarget | null): boolean {
  const t = target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}

export class QueryModes {
  readonly toolbarControl: HTMLButtonElement;
  private mode: Mode | null = null;
  private model: SchemaModel | null = null;
  private painted = false;
  private readonly path: PathMode;
  private readonly impact: ImpactMode;

  constructor(
    private readonly host: QueryModesHost,
    private readonly diagram: Diagram,
    private readonly sidePanel: SidePanel,
  ) {
    const center = (id: string) => this.diagram.centerEntity(id, true, READABLE_SCALE);
    this.path = new PathMode({
      onChange: () => this.render(true),
      onJump: center,
      onFit: (ids, onlyIfHidden) => this.diagram.fitEntities(ids, { onlyIfHidden }),
      onOpenSql: (sql) => post({ type: 'openSql', sql }),
      onExit: () => this.exit(),
    });
    this.impact = new ImpactMode({
      onJump: center,
      onFit: (ids) => this.diagram.fitEntities(ids),
      onExit: () => this.exit(),
    });
    this.toolbarControl = button({
      class: 'tb-btn tb-text qm-toggle',
      icon: pathIcon(),
      label: 'Path',
      title: 'Join path (P): click tables to see how to join them and get the SQL',
      attrs: { 'aria-pressed': 'false', 'aria-label': 'Join path mode' },
      on: { click: () => this.togglePath() },
    });
    // Capture phase: Esc must leave the mode before main.ts clears the selection on it.
    window.addEventListener('keydown', (e) => this.onKey(e), true);
  }

  get active(): boolean {
    return this.mode !== null;
  }

  /** Diagram hook: a table was clicked (or activated with Enter). True when the mode consumed it. */
  onNodeClick(id: string, ev: MouseEvent | KeyboardEvent): boolean {
    // A table drawn only as the ghost of one a past commit removed is not part of the schema the modes work on.
    const known = !!this.host.getModel()?.entities.some((e) => e.id === id);
    if (this.mode === 'path') {
      if (known) this.path.toggle(id);
      return true;
    }
    if (!known) return false;
    if (ev.ctrlKey || ev.metaKey) {
      const seed = this.mode === 'impact' ? this.impact.rootId : this.host.getSelection();
      this.enterPath(seed && seed !== id ? [seed, id] : [id]);
      return true;
    }
    if (this.mode === 'impact') {
      // The clicked table becomes the one being deleted; the normal selection still happens.
      this.impact.setRoot(id);
      this.render(false);
    }
    return false;
  }

  /** Buttons shown in the side panel details of a table. */
  entityActions(id: string): HTMLElement {
    return el('div', { class: 'qm-actions' }, [
      button({ class: 'btn', icon: uiIcon('warning'), label: 'Delete impact', title: 'What happens to other tables when a row here is deleted (I)', on: { click: () => this.enterImpact(id) } }),
      button({ class: 'btn', icon: pathIcon(), label: 'Join path from here', title: 'Pick tables to join with this one (P, or Ctrl/Cmd+click tables)', on: { click: () => this.enterPath([id]) } }),
    ]);
  }

  /** Called after every diagram render: picks up a new model and re-applies the highlight. */
  refresh(): void {
    if (this.syncModel() && this.mode === 'impact' && !this.impact.rootId) {
      this.exit();
      return;
    }
    if (this.mode) this.render(true);
    else if (this.painted) this.paint();
  }

  togglePath(): void {
    if (this.mode === 'path') {
      this.exit();
      return;
    }
    if (!this.host.getModel()) return;
    const seed = this.mode === 'impact' ? this.impact.rootId : this.host.getSelection();
    this.enterPath(seed ? [seed] : []);
  }

  toggleImpact(): void {
    const sel = this.host.getSelection();
    if (this.mode === 'impact' && (!sel || sel === this.impact.rootId)) {
      this.exit();
      return;
    }
    const picked = this.path.selected;
    const target = sel ?? (this.mode === 'path' ? picked[picked.length - 1] : undefined);
    if (target) this.enterImpact(target);
  }

  enterPath(ids: string[]): void {
    this.syncModel();
    if (!this.model) return;
    this.mode = 'path';
    this.path.reset(ids);
    this.host.openPanel();
    this.render(false);
    this.path.fit(true);
  }

  enterImpact(id: string): void {
    this.syncModel();
    if (!this.model?.entities.some((e) => e.id === id)) return;
    this.mode = 'impact';
    this.impact.setRoot(id);
    this.host.openPanel();
    this.render(false);
    this.diagram.fitEntities(this.impact.tables(), { onlyIfHidden: true });
  }

  exit(): void {
    if (!this.mode) return;
    this.mode = null;
    this.render(false);
  }

  /** True when the model changed since the modes last saw it. */
  private syncModel(): boolean {
    const model = this.host.getModel();
    if (model === this.model) return false;
    this.model = model;
    this.path.setModel(model);
    this.impact.setModel(model);
    return true;
  }

  private render(keepScroll: boolean): void {
    this.toolbarControl.setAttribute('aria-pressed', String(this.mode === 'path'));
    this.toolbarControl.classList.toggle('is-active', this.mode === 'path');
    const body = this.sidePanel.el.querySelector('.side-body');
    const top = body?.scrollTop ?? 0;
    const visible = this.host.getVisibleIds();
    if (this.mode === 'path') {
      this.sidePanel.setOverride({ title: 'Join path', content: this.path.panel(visible) });
    } else if (this.mode === 'impact') {
      const root = this.impact.rootId;
      const e = root ? this.model?.entities.find((x) => x.id === root) : undefined;
      this.sidePanel.setOverride({ title: `Delete impact${e ? `: ${qualifiedName(e)}` : ''}`, content: this.impact.panel(visible) });
    } else {
      this.sidePanel.setOverride(null);
    }
    if (body && keepScroll) body.scrollTop = top;
    this.paint();
  }

  private paint(): void {
    const h = this.mode === 'path' ? this.path.highlight() : this.mode === 'impact' ? this.impact.highlight() : null;
    applyHighlight(this.diagram.svgRoot, h);
    this.painted = !!h;
  }

  private onKey(e: KeyboardEvent): void {
    if (isFormField(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (keyboardTakenByOverlay()) return;
    if (e.key === 'Escape') {
      if (!this.mode) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.exit();
    } else if (e.key === 'p' || e.key === 'P') {
      e.preventDefault();
      this.togglePath();
    } else if (e.key === 'i' || e.key === 'I') {
      e.preventDefault();
      this.toggleImpact();
    }
  }
}
