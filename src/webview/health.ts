/**
 * Schema Doctor in the DB Map: the "Health" section of the side panel and the small warning badge
 * on cards. The findings are computed by the extension host (which applies the user's rule
 * settings) and arrive with the model, so the webview only displays them.
 */

import type { LintFinding, LintSeverity } from '../core/lint';
import type { SourceRef } from '../core/model';
import { button, el, svg, svgText } from './dom';
import { uiIcon } from './icons';

const RANK: Readonly<Record<LintSeverity, number>> = { error: 3, warning: 2, info: 1 };
const LABEL: Readonly<Record<LintSeverity, string>> = { error: 'Error', warning: 'Warning', info: 'Info' };

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** The side panel section listing the findings of one table, or null when it has none. */
export function healthSection(findings: readonly LintFinding[], entityId: string, onOpenRef: (ref: SourceRef) => void): HTMLElement | null {
  const mine = findings.filter((f) => f.entityId === entityId).sort((a, b) => RANK[b.severity] - RANK[a.severity]);
  if (!mine.length) return null;
  const list = el('ul', { class: 'health-list' });
  for (const f of mine) {
    const item = el('li', { class: `health-item sev-${f.severity}` }, [
      el('div', { class: 'health-head' }, [el('span', { class: 'health-sev', text: LABEL[f.severity] }), el('span', { class: 'health-msg', text: f.message })]),
    ]);
    if (f.hint) item.appendChild(el('div', { class: 'health-hint', text: f.hint }));
    const meta = el('div', { class: 'health-meta' }, [el('code', { class: 'health-rule', text: f.rule })]);
    const ref = f.ref;
    if (ref) {
      meta.appendChild(
        button({ class: 'link-btn', icon: uiIcon('goto'), label: `${ref.file}:${ref.line + 1}`, title: 'Open source', on: { click: () => onOpenRef(ref) } }),
      );
    }
    item.appendChild(meta);
    list.appendChild(item);
  }
  return el('div', { class: 'side-health' }, [el('h3', { class: 'side-section', text: `Health (${mine.length})` }), list]);
}

/**
 * Adds a badge to the cards of tables with warning or error findings (infos are only listed in
 * the side panel, to keep large diagrams calm). Safe to call again: old badges are replaced.
 * The badge sits on the top-right corner: the top-left one carries the join path / delete impact
 * badges (modeHighlight.ts).
 */
export function decorateCards(root: SVGSVGElement, findings: readonly LintFinding[]): void {
  for (const old of Array.from(root.querySelectorAll('.card-health'))) old.remove();
  const worst = new Map<string, { severity: LintSeverity; count: number }>();
  for (const f of findings) {
    if (!f.entityId || f.severity === 'info') continue;
    const w = worst.get(f.entityId);
    if (!w) worst.set(f.entityId, { severity: f.severity, count: 1 });
    else {
      w.count++;
      if (RANK[f.severity] > RANK[w.severity]) w.severity = f.severity;
    }
  }
  if (!worst.size) return;
  for (const card of Array.from(root.querySelectorAll<SVGGElement>('g.node[data-id]'))) {
    const w = worst.get(card.getAttribute('data-id') ?? '');
    if (!w) continue;
    const text = svgText('!', { class: 'card-health-text', x: 0, y: 0.5, 'text-anchor': 'middle' });
    text.setAttribute('dominant-baseline', 'central');
    const width = Number(card.querySelector('.card-bg')?.getAttribute('width')) || 0;
    // Just outside the corner, clear of the note marker drawn inside it (cards.ts).
    const badge = svg('g', { class: `card-health sev-${w.severity}`, transform: `translate(${width + 1} -1)` }, [
      svg('title', {}, [`Schema Doctor: ${plural(w.count, 'problem')} (select the table to see them)`]),
      svg('circle', { class: 'card-health-dot', cx: 0, cy: 0, r: 7 }),
      text,
    ]);
    card.appendChild(badge);
  }
}
