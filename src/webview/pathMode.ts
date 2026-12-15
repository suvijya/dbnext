/**
 * "Path" mode: pick tables on the diagram and see how to join them. Two tables get the cheapest
 * chain of relations plus alternatives to switch between; three or more get a small connecting
 * tree. The side panel shows the join chain step by step and ready-to-run SQL.
 *
 * Model text only ever reaches the DOM through textContent (see dom.ts).
 */

import type { SchemaModel } from '../core/model';
import { qualifiedName } from '../core/format';
import {
  alternativePaths,
  connectTables,
  defaultDialect,
  describeStep,
  joinKinds,
  SQL_DIALECTS,
  stepTraits,
  toSelectSql,
  type JoinPath,
  type JoinStep,
  type JoinTree,
  type SqlDialect,
} from '../core/joinPath';
import { button, el } from './dom';
import { uiIcon } from './icons';
import { addClass, emptyHighlight, type Highlight } from './modeHighlight';

export interface PathModeCallbacks {
  /** The selection / chosen alternative changed: re-render the panel and highlight. */
  onChange(): void;
  onJump(entityId: string): void;
  onFit(entityIds: string[], onlyIfHidden: boolean): void;
  onOpenSql(sql: string): void;
  onExit(): void;
}

const MAX_ALTERNATIVES = 3;

/** Drawn edge ids that may stand for a step (see graphModel.ts: `<id>` or `<id>~m2m`). */
function edgeIds(s: JoinStep): string[] {
  const ids = [s.relationId, `${s.relationId}~m2m`];
  if (s.manyToMany) ids.push(`${s.manyToMany}~m2m`);
  return ids;
}

/** `orders.user_id -> users.id` with typographic arrows for display. */
function pretty(text: string): string {
  return text.replace(/ <-> /g, ' ↔ ').replace(/ -> /g, ' → ');
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older webviews: fall back to a hidden textarea.
  }
  const ta = el('textarea', { attrs: { 'aria-hidden': 'true' } });
  ta.style.cssText = 'position:fixed;left:-9999px;opacity:0';
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export class PathMode {
  private model: SchemaModel | null = null;
  /** Picked tables in click order. */
  private ids: string[] = [];
  private paths: JoinPath[] = [];
  private tree: JoinTree | undefined;
  private choice = 0;
  /** Dialect picked by the user this session; otherwise derived from the model's engines. */
  private dialect: SqlDialect | null = null;

  constructor(private readonly cb: PathModeCallbacks) {}

  get selected(): readonly string[] {
    return this.ids;
  }

  setModel(model: SchemaModel | null): void {
    this.model = model;
    const known = new Set(model?.entities.map((e) => e.id) ?? []);
    this.ids = this.ids.filter((id) => known.has(id));
    this.compute();
  }

  /** Starts over with `ids` picked. */
  reset(ids: readonly string[]): void {
    this.ids = [...new Set(ids)];
    this.choice = 0;
    this.compute();
  }

  /** Adds a table to the selection, or removes it when already picked. */
  toggle(id: string): void {
    const i = this.ids.indexOf(id);
    if (i >= 0) this.ids.splice(i, 1);
    else this.ids.push(id);
    this.choice = 0;
    this.compute();
    this.cb.onChange();
    this.fit(true);
  }

  /** The join shown: the chosen alternative (two tables) or the connecting tree (three or more). */
  current(): JoinPath | JoinTree | undefined {
    if (this.ids.length === 2) return this.paths[this.choice];
    if (this.ids.length > 2 && this.tree && this.tree.tables.length > 1) return this.tree;
    return undefined;
  }

  private compute(): void {
    this.paths = [];
    this.tree = undefined;
    if (!this.model) return;
    if (this.ids.length === 2) {
      this.paths = alternativePaths(this.model, this.ids[0], this.ids[1], MAX_ALTERNATIVES);
      if (this.choice >= this.paths.length) this.choice = 0;
    } else if (this.ids.length > 2) {
      this.tree = connectTables(this.model, this.ids);
    }
  }

  /** Fits the diagram to the join shown (or the picked tables); `onlyIfHidden` only when some are out of view. */
  fit(onlyIfHidden: boolean): void {
    const cur = this.current();
    const ids = cur ? cur.tables : this.ids;
    if (ids.length && (cur || !onlyIfHidden)) this.cb.onFit([...ids], onlyIfHidden);
  }

  private nameOf(id: string): string {
    const e = this.model?.entities.find((x) => x.id === id);
    return e ? qualifiedName(e) : id;
  }

  private currentDialect(): SqlDialect {
    return this.dialect ?? (this.model ? defaultDialect(this.model) : 'postgresql');
  }

  // ── Diagram ──────────────────────────────────────────────────────────────────────────────────

  highlight(): Highlight {
    const h = emptyHighlight(['qm-mode', 'qm-path']);
    const cur = this.current();
    if (cur?.steps.length) h.root.push('qm-result');
    if (cur && this.model) {
      for (const t of cur.tables) addClass(h.nodes, t, 'qm-on');
      for (const s of cur.steps) for (const id of edgeIds(s)) addClass(h.edges, id, 'qm-edge');
      // With join tables hidden, a many-to-many walked through its join table is drawn as one edge.
      const on = new Set(cur.tables);
      for (const r of this.model.relations) {
        if (r.cardinality === 'many-to-many' && r.through && on.has(r.through) && on.has(r.from) && on.has(r.to)) addClass(h.edges, `${r.id}~m2m`, 'qm-edge');
      }
    }
    this.ids.forEach((id, i) => {
      addClass(h.nodes, id, 'qm-on', 'qm-terminal');
      h.badges.set(id, { text: String(i + 1), cls: 'qm-badge-path', title: `Picked table ${i + 1}` });
    });
    return h;
  }

  // ── Side panel ───────────────────────────────────────────────────────────────────────────────

  panel(visible: ReadonlySet<string> | undefined): HTMLElement {
    const box = el('div', { class: 'qm-panel' });
    box.appendChild(
      el('div', { class: 'qm-toolbar' }, [
        button({ class: 'btn', icon: uiIcon('fit'), label: 'Fit', title: 'Zoom to the path', on: { click: () => this.fit(false) } }),
        ...(this.ids.length ? [button({ class: 'btn', label: 'Clear', title: 'Unpick all tables', on: { click: () => this.clear() } })] : []),
        button({ class: 'btn', icon: uiIcon('close'), label: 'Exit', title: 'Leave path mode (Esc)', on: { click: () => this.cb.onExit() } }),
      ]),
    );
    box.appendChild(el('p', { class: 'qm-hint', text: 'Click tables to add or remove them; Ctrl/Cmd+click adds a table from anywhere on the map. Esc leaves.' }));

    if (this.ids.length) {
      const chips = el('div', { class: 'qm-chips', attrs: { role: 'list', 'aria-label': 'Picked tables' } });
      this.ids.forEach((id, i) => {
        chips.appendChild(
          el('span', { class: 'qm-chip', attrs: { role: 'listitem' } }, [
            el('span', { class: 'qm-chip-n', text: String(i + 1) }),
            button({ class: 'link-inline', label: this.nameOf(id), title: `Show ${this.nameOf(id)}`, on: { click: () => this.cb.onJump(id) } }),
            button({ class: 'qm-chip-x', icon: uiIcon('close'), title: `Remove ${this.nameOf(id)}`, attrs: { 'aria-label': `Remove ${this.nameOf(id)}` }, on: { click: () => this.toggle(id) } }),
          ]),
        );
      });
      box.appendChild(chips);
    }

    const status = el('p', { class: 'qm-summary', attrs: { 'aria-live': 'polite' } });
    box.appendChild(status);
    if (this.ids.length < 2) {
      status.textContent = this.ids.length ? 'Pick one more table to see how to join them.' : 'Pick two or more tables.';
      return box;
    }
    const cur = this.current();
    if (!cur) {
      status.classList.add('qm-warn');
      status.textContent = `No chain of relations connects ${this.ids.map((id) => this.nameOf(id)).join(' and ')}. They may live in different databases, or the link is not declared in code.`;
      return box;
    }
    const inferred = cur.steps.filter((s) => s.kind === 'inferred').length;
    status.textContent = `${cur.steps.length} ${cur.steps.length === 1 ? 'join' : 'joins'} across ${cur.tables.length} tables${inferred ? `, ${inferred} inferred from naming` : ''}.`;

    const unreachable = 'unreachable' in cur ? cur.unreachable : [];
    if (unreachable.length) {
      box.appendChild(el('p', { class: 'qm-note qm-warn', text: `Not connected to the others (left out): ${unreachable.map((id) => this.nameOf(id)).join(', ')}.` }));
    }
    const hidden = visible ? cur.tables.filter((id) => !visible.has(id)) : [];
    if (hidden.length) {
      box.appendChild(el('p', { class: 'qm-note', text: `Not drawn with the current filters or view: ${hidden.map((id) => this.nameOf(id)).join(', ')}.` }));
    }

    if (this.paths.length > 1 && this.ids.length === 2) box.append(...this.alternatives());
    box.append(...this.chain(cur));
    box.append(...this.sql(cur));
    return box;
  }

  private clear(): void {
    this.reset([]);
    this.cb.onChange();
  }

  private alternatives(): HTMLElement[] {
    const list = el('div', { class: 'qm-alts', attrs: { role: 'radiogroup', 'aria-label': 'Alternative paths' } });
    this.paths.forEach((p, i) => {
      const via = p.tables.slice(1, -1).map((id) => this.nameOf(id));
      const label = via.length ? `via ${via.join(', ')}` : pretty(describeStep(p.steps[0], (id) => this.nameOf(id)));
      const extras = [`${p.steps.length} ${p.steps.length === 1 ? 'join' : 'joins'}`];
      const inferred = p.steps.filter((s) => s.kind === 'inferred').length;
      if (inferred) extras.push(`${inferred} inferred`);
      if (p.steps.some((s) => s.guessed)) extras.push('guessed columns');
      const id = `qm-alt-${i}`;
      const input = el('input', { type: 'radio', attrs: { id, name: 'qm-alt' } });
      input.checked = i === this.choice;
      input.addEventListener('change', () => {
        this.choice = i;
        this.cb.onChange();
        this.fit(true);
      });
      list.appendChild(
        el('label', { class: `qm-alt${i === this.choice ? ' is-active' : ''}`, attrs: { for: id } }, [
          input,
          el('span', { class: 'qm-alt-text' }, [el('span', { text: label }), el('span', { class: 'muted', text: ` · ${extras.join(', ')}` })]),
        ]),
      );
    });
    return [sectionTitle(`Alternatives (${this.paths.length})`), list];
  }

  private chain(cur: JoinPath | JoinTree): HTMLElement[] {
    const ol = el('ol', { class: 'qm-chain' });
    const link = (id: string) => button({ class: 'link-inline mono', label: this.nameOf(id), title: `Show ${this.nameOf(id)}`, on: { click: () => this.cb.onJump(id) } });
    ol.appendChild(el('li', {}, [el('span', { class: 'qm-kw', text: 'FROM' }), link(cur.tables[0])]));
    const kinds = joinKinds(cur.steps);
    cur.steps.forEach((s, i) => {
      const on = el('div', { class: 'qm-cond mono', text: pretty(describeStep(s, (id) => this.nameOf(id))) });
      const traits = el('div', { class: `qm-traits${s.kind === 'inferred' || s.guessed ? ' is-uncertain' : ''}`, text: stepTraits(s) });
      ol.appendChild(el('li', {}, [el('span', { class: 'qm-kw', text: kinds[i] }), link(s.to), on, traits]));
    });
    return [sectionTitle('Join chain'), ol];
  }

  private sql(cur: JoinPath | JoinTree): HTMLElement[] {
    const model = this.model!;
    const pre = el('pre', { class: 'qm-sql', attrs: { tabindex: 0, 'aria-label': 'Generated SQL' } });
    const render = () => (pre.textContent = toSelectSql(cur, model, { dialect: this.currentDialect() }));
    render();

    const select = el('select', { class: 'tb-select', attrs: { 'aria-label': 'SQL dialect' } });
    for (const d of SQL_DIALECTS) {
      const o = el('option', { text: d.label, attrs: { value: d.id } });
      if (d.id === this.currentDialect()) o.selected = true;
      select.appendChild(o);
    }
    select.addEventListener('change', () => {
      this.dialect = select.value as SqlDialect;
      render();
    });
    const copy = button({ class: 'btn btn-primary', icon: uiIcon('copy'), label: 'Copy SQL', title: 'Copy the query to the clipboard' });
    copy.addEventListener('click', () => {
      void copyText(pre.textContent ?? '').then((ok) => {
        copy.lastChild!.textContent = ok ? 'Copied' : 'Copy failed';
        window.setTimeout(() => (copy.lastChild!.textContent = 'Copy SQL'), 1500);
      });
    });
    const open = button({ class: 'btn host-only', icon: uiIcon('file'), label: 'Open in Editor', title: 'Open the query in a new untitled SQL editor', on: { click: () => this.cb.onOpenSql(pre.textContent ?? '') } });
    return [sectionTitle('SQL'), el('div', { class: 'qm-sql-bar' }, [select, copy, open]), pre];
  }
}

function sectionTitle(text: string): HTMLElement {
  return el('h3', { class: 'side-section', text });
}
