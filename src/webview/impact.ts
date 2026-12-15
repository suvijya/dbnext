/**
 * "Impact" mode: what deleting a row of the selected table does. Dependents are highlighted and
 * badged with their distance, coloured by delete behaviour (cascade / blocked / set null /
 * undeclared), and listed layer by layer in the side panel under a one-line summary.
 *
 * Model text only ever reaches the DOM through textContent (see dom.ts).
 */

import type { SchemaModel } from '../core/model';
import { qualifiedName } from '../core/format';
import { DELETE_ACTION_LABELS, impactOf, type DeleteAction, type Impact, type ImpactEdge, type ImpactEffect } from '../core/joinPath';
import { button, el } from './dom';
import { uiIcon } from './icons';
import { addClass, emptyHighlight, type Highlight } from './modeHighlight';

export interface ImpactModeCallbacks {
  onJump(entityId: string): void;
  onFit(entityIds: string[]): void;
  onExit(): void;
}

const EFFECT_LABELS: Readonly<Record<ImpactEffect, string>> = {
  cascade: 'Deleted (cascade)',
  blocked: 'Blocks the delete',
  'set null': 'Set to NULL',
  'set default': 'Set to default',
  unknown: 'No ON DELETE declared',
  indirect: 'Not reached',
};

const EFFECT_HINTS: Readonly<Record<ImpactEffect, string>> = {
  cascade: 'Its referencing rows are deleted too.',
  blocked: 'RESTRICT / NO ACTION: the delete fails while rows here still reference it.',
  'set null': 'Its foreign key is set to NULL; the rows stay.',
  'set default': 'Its foreign key is set to its default; the rows stay.',
  unknown: 'No ON DELETE is declared in code: the database default (usually NO ACTION) or ORM logic decides.',
  indirect: 'References it only through rows that survive the delete.',
};

/** CSS-safe suffix: `set null` → `setnull`. */
export function slug(v: ImpactEffect | DeleteAction): string {
  return v.replace(/\s+/g, '');
}

export class ImpactMode {
  private model: SchemaModel | null = null;
  private root: string | null = null;
  private impact: Impact | null = null;

  constructor(private readonly cb: ImpactModeCallbacks) {}

  get rootId(): string | null {
    return this.root;
  }

  setModel(model: SchemaModel | null): void {
    this.model = model;
    if (this.root && !model?.entities.some((e) => e.id === this.root)) this.root = null;
    this.compute();
  }

  setRoot(id: string | null): void {
    this.root = id;
    this.compute();
  }

  private compute(): void {
    this.impact = this.model && this.root ? impactOf(this.model, this.root) : null;
  }

  private nameOf(id: string): string {
    const e = this.model?.entities.find((x) => x.id === id);
    return e ? qualifiedName(e) : id;
  }

  /** Tables to fit: the deleted one and everything its delete reaches. */
  tables(): string[] {
    if (!this.impact) return [];
    return [this.impact.root, ...this.impact.nodes.filter((n) => n.effect !== 'indirect').map((n) => n.id)];
  }

  // ── Diagram ──────────────────────────────────────────────────────────────────────────────────

  highlight(): Highlight {
    const h = emptyHighlight(['qm-mode', 'qm-impact', 'qm-result']);
    const im = this.impact;
    if (!im) return h;
    addClass(h.nodes, im.root, 'qm-on', 'qm-impact-root');
    h.badges.set(im.root, { text: 'delete', cls: 'qm-badge-root', title: `Deleting a row in ${this.nameOf(im.root)}` });
    const effect = new Map(im.nodes.map((n) => [n.id, n.effect]));
    for (const n of im.nodes) {
      addClass(h.nodes, n.id, 'qm-on', `qm-fx-${slug(n.effect)}`);
      h.badges.set(n.id, { text: String(n.distance), cls: `qm-badge-${slug(n.effect)}`, title: `${EFFECT_LABELS[n.effect]} · distance ${n.distance}` });
    }
    for (const e of im.edges) {
      const muted = e.from !== im.root && effect.get(e.from) === 'indirect';
      const cls = ['qm-edge', muted ? 'qm-edge-muted' : `qm-act-${slug(e.action)}`];
      addClass(h.edges, e.manyToMany ? `${e.manyToMany}~m2m` : e.relationId, ...cls);
    }
    return h;
  }

  // ── Side panel ───────────────────────────────────────────────────────────────────────────────

  panel(visible: ReadonlySet<string> | undefined): HTMLElement {
    const box = el('div', { class: 'qm-panel' });
    box.appendChild(
      el('div', { class: 'qm-toolbar' }, [
        button({ class: 'btn', icon: uiIcon('fit'), label: 'Fit', title: 'Zoom to the affected tables', on: { click: () => this.cb.onFit(this.tables()) } }),
        button({ class: 'btn', icon: uiIcon('close'), label: 'Exit', title: 'Leave impact view (Esc)', on: { click: () => this.cb.onExit() } }),
      ]),
    );
    const im = this.impact;
    if (!im) {
      box.appendChild(el('p', { class: 'qm-hint', text: 'Select a table, then press I or use "Delete impact" in its details.' }));
      return box;
    }
    box.appendChild(el('p', { class: 'qm-hint', text: 'Click another table to see its impact. Esc leaves.' }));
    box.appendChild(el('p', { class: 'qm-summary', text: im.summary, attrs: { 'aria-live': 'polite' } }));

    const present = (['cascade', 'blocked', 'set null', 'set default', 'unknown', 'indirect'] as const).filter((fx) => im.counts[fx] > 0);
    if (present.length) {
      box.appendChild(
        el(
          'div',
          { class: 'qm-legend' },
          present.map((fx) => {
            const chip = el('span', { class: `qm-legend-item qm-fx-text-${slug(fx)}` }, [el('span', { class: `qm-dot qm-dot-${slug(fx)}`, attrs: { 'aria-hidden': 'true' } }), `${EFFECT_LABELS[fx]} (${im.counts[fx]})`]);
            chip.title = EFFECT_HINTS[fx];
            return chip;
          }),
        ),
      );
    }
    const hidden = visible ? im.nodes.filter((n) => !visible.has(n.id)).map((n) => this.nameOf(n.id)) : [];
    if (hidden.length) box.appendChild(el('p', { class: 'qm-note', text: `Not drawn with the current filters or view: ${hidden.join(', ')}.` }));

    const rootName = this.nameOf(im.root);
    im.layers.forEach((layer, i) => {
      const d = i + 1;
      box.appendChild(sectionTitle(d === 1 ? `References ${rootName} directly (${layer.length})` : `${d} steps away (${layer.length})`));
      const ul = el('ul', { class: 'side-list qm-impact-list' });
      for (const n of layer) {
        const li = el('li', { class: `qm-impact-item qm-fx-text-${slug(n.effect)}` });
        li.appendChild(el('span', { class: `qm-dot qm-dot-${slug(n.effect)}`, attrs: { 'aria-hidden': 'true' } }));
        li.appendChild(button({ class: 'link-inline', label: this.nameOf(n.id), title: `Show ${this.nameOf(n.id)}`, on: { click: () => this.cb.onJump(n.id) } }));
        li.appendChild(el('span', { class: 'qm-effect', text: EFFECT_LABELS[n.effect] }));
        for (const e of n.via) li.appendChild(el('div', { class: 'qm-via mono', text: this.viaText(e) }));
        li.title = EFFECT_HINTS[n.effect];
        ul.appendChild(li);
      }
      box.appendChild(ul);
    });
    for (const note of im.notes) box.appendChild(el('p', { class: 'qm-note', text: note }));
    return box;
  }

  private viaText(e: ImpactEdge): string {
    const cols = e.fromColumns.length ? `.${e.fromColumns.join(', ')}` : '';
    const action = DELETE_ACTION_LABELS[e.action];
    return `${this.nameOf(e.from)}${cols} → ${this.nameOf(e.to)} · ${e.action === 'unknown' ? 'ON DELETE not declared' : action}${e.kind === 'inferred' ? ' · inferred' : ''}`;
  }
}

function sectionTitle(text: string): HTMLElement {
  return el('h3', { class: 'side-section', text });
}
