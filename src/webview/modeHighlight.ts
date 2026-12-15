/**
 * Diagram highlighting for the query modes (join path, delete impact).
 *
 * The modes do not own the cards / edges (diagram.ts rebuilds them on every render), so they
 * describe the highlight as data and re-apply it after each render. Everything they add is
 * namespaced `qm-` so it can be removed without touching the selection / search classes.
 */

import { svg, svgText } from './dom';

export interface Badge {
  text: string;
  /** Extra class for colour, e.g. `qm-badge-cascade`. */
  cls: string;
  title?: string;
}

export interface Highlight {
  /** Classes for the diagram root, e.g. `qm-path qm-result`. */
  root: string[];
  /** Entity id → classes. */
  nodes: Map<string, string[]>;
  /** Drawn edge id (relation id, or `<id>~m2m` for direct many-to-many edges) → classes. */
  edges: Map<string, string[]>;
  /** Entity id → small pill drawn over the card's top-left corner. */
  badges: Map<string, Badge>;
}

export function emptyHighlight(root: string[] = []): Highlight {
  return { root, nodes: new Map(), edges: new Map(), badges: new Map() };
}

export function addClass(map: Map<string, string[]>, id: string, ...classes: string[]): void {
  const list = map.get(id);
  if (list) list.push(...classes);
  else map.set(id, [...classes]);
}

function stripModeClasses(el: Element): void {
  const stale = Array.from(el.classList).filter((c) => c.startsWith('qm-'));
  if (stale.length) el.classList.remove(...stale);
}

const BADGE_H = 18;

function drawBadge(group: Element, b: Badge): void {
  const width = Math.max(BADGE_H, 10 + b.text.length * 7);
  const g = svg('g', { class: `qm-badge ${b.cls}`, transform: `translate(-8 ${-BADGE_H / 2 - 2})`, 'aria-hidden': 'true' });
  g.appendChild(svg('rect', { x: 0, y: 0, width, height: BADGE_H, rx: BADGE_H / 2, ry: BADGE_H / 2 }));
  const t = svgText(b.text, { x: width / 2, y: BADGE_H / 2, 'text-anchor': 'middle' });
  t.setAttribute('dominant-baseline', 'central');
  g.appendChild(t);
  if (b.title) g.appendChild(svg('title', {}, [b.title]));
  group.appendChild(g);
}

/** Replaces the current mode highlight with `h` (null clears it). */
export function applyHighlight(root: SVGSVGElement, h: Highlight | null): void {
  stripModeClasses(root);
  for (const old of Array.from(root.querySelectorAll('.qm-badge'))) old.remove();
  for (const node of Array.from(root.querySelectorAll('.node'))) {
    stripModeClasses(node);
    const id = node.getAttribute('data-id');
    if (!h || id === null) continue;
    const cls = h.nodes.get(id);
    if (cls?.length) node.classList.add(...cls);
    const badge = h.badges.get(id);
    if (badge) drawBadge(node, badge);
  }
  for (const edge of Array.from(root.querySelectorAll('.edge'))) {
    stripModeClasses(edge);
    const id = edge.getAttribute('data-id');
    if (!h || id === null) continue;
    const cls = h.edges.get(id);
    if (cls?.length) {
      edge.classList.add(...cls);
      // Highlighted edges are drawn above the others.
      edge.parentNode?.appendChild(edge);
    }
  }
  if (h?.root.length) root.classList.add(...h.root);
}
