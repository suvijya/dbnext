/**
 * Schema history: stable node positions across snapshots. Tables that exist now keep their place
 * in the live diagram; tables that only existed in the past are put next to the tables they relate
 * to (or in a row under the diagram when they relate to nothing), on a free spot. Callers keep the
 * returned positions and pass them back as `known` so that a table never moves between snapshots,
 * which keeps playback calm. Pure: no DOM.
 */

import type { Rect } from './geometry';

export interface Pos {
  x: number;
  y: number;
}

export interface PlaceNode {
  id: string;
  width: number;
  height: number;
}

export interface PlaceInput {
  /** Nodes to draw. */
  nodes: readonly PlaceNode[];
  /** Positions to keep (live layout + earlier placements). Entries for nodes not drawn still block their spot. */
  known: ReadonlyMap<string, Pos>;
  /** Sizes of known nodes that are not drawn now (so their reserved spots keep their size). */
  knownSizes?: ReadonlyMap<string, { width: number; height: number }>;
  /** Undirected relations between drawn nodes. */
  edges: readonly [string, string][];
}

const GAP = 28;
const DEFAULT_SIZE = { width: 180, height: 120 };
const MAX_RINGS = 14;

function overlaps(a: Rect, b: Rect, gap: number): boolean {
  return a.x < b.x + b.width + gap && b.x < a.x + a.width + gap && a.y < b.y + b.height + gap && b.y < a.y + a.height + gap;
}

/**
 * Positions for every node of `input.nodes`: known ones unchanged, the others placed near their
 * already placed neighbours. Deterministic for the same input.
 */
export function placeNodes(input: PlaceInput): Map<string, Pos> {
  const sizes = new Map<string, { width: number; height: number }>();
  for (const [id, s] of input.knownSizes ?? []) sizes.set(id, s);
  for (const n of input.nodes) sizes.set(n.id, { width: n.width, height: n.height });
  const sizeOf = (id: string) => sizes.get(id) ?? DEFAULT_SIZE;

  const out = new Map<string, Pos>();
  const occupied: Rect[] = [];
  for (const [id, p] of input.known) occupied.push({ x: p.x, y: p.y, ...sizeOf(id) });
  for (const n of input.nodes) {
    const p = input.known.get(n.id);
    if (p) out.set(n.id, p);
  }

  const neighbors = new Map<string, Set<string>>();
  for (const [a, b] of input.edges) {
    if (a === b) continue;
    if (!neighbors.has(a)) neighbors.set(a, new Set());
    if (!neighbors.has(b)) neighbors.set(b, new Set());
    neighbors.get(a)!.add(b);
    neighbors.get(b)!.add(a);
  }

  const free = (r: Rect) => !occupied.some((o) => overlaps(r, o, GAP));
  const place = (node: PlaceNode, pos: Pos) => {
    out.set(node.id, pos);
    occupied.push({ ...pos, width: node.width, height: node.height });
  };
  const row = rowCursor(occupied);
  let pending = [...input.nodes.filter((n) => !out.has(n.id))].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // Nodes touching placed ones go first (most anchors first), so groups of new tables grow outwards.
  // When nothing touches a placed node, the best connected remaining node seeds a new group in a
  // row under the diagram and its neighbours gather around it.
  while (pending.length) {
    let best = -1;
    let bestAnchors: string[] = [];
    pending.forEach((n, i) => {
      const anchors = [...(neighbors.get(n.id) ?? [])].filter((id) => out.has(id)).sort();
      if (anchors.length > bestAnchors.length) {
        best = i;
        bestAnchors = anchors;
      }
    });
    if (best < 0) {
      best = 0;
      pending.forEach((n, i) => {
        if ((neighbors.get(n.id)?.size ?? 0) > (neighbors.get(pending[best].id)?.size ?? 0)) best = i;
      });
      const seed = pending[best];
      pending = pending.filter((_, i) => i !== best);
      let pos = row(seed);
      for (let guard = 0; guard < 500 && !free({ ...pos, width: seed.width, height: seed.height }); guard++) pos = row(seed);
      place(seed, pos);
      continue;
    }
    const node = pending[best];
    pending = pending.filter((_, i) => i !== best);
    place(node, nearAnchors(node, bestAnchors.map((id) => ({ ...out.get(id)!, ...sizeOf(id) })), free));
  }
  return out;
}

/** Hands out spots in rows below everything placed so far (left to right, wrapping). */
function rowCursor(occupied: Rect[]): (node: PlaceNode) => Pos {
  let started = false;
  let left = 0;
  let maxWidth = 1200;
  let x = 0;
  let y = 0;
  let rowH = 0;
  return (node) => {
    if (!started) {
      // Below what is there when the first seed is needed (groups placed later grow from their seeds).
      started = true;
      left = occupied.length ? Math.min(...occupied.map((r) => r.x)) : 0;
      maxWidth = occupied.length ? Math.max(1200, Math.max(...occupied.map((r) => r.x + r.width)) - left) : 1200;
      x = left;
      y = occupied.length ? Math.max(...occupied.map((r) => r.y + r.height)) + GAP * 3 : 0;
    }
    if (x > left && x + node.width - left > maxWidth) {
      x = left;
      y += rowH + GAP * 3;
      rowH = 0;
    }
    const pos = { x, y };
    // Leave room on the right for the seed's neighbours.
    x += node.width + GAP + Math.round(node.width * 1.2);
    rowH = Math.max(rowH, node.height);
    return pos;
  };
}

/**
 * Searches outwards from the anchors (rings of a grid around the first anchor) for the free spot
 * closest to the anchors' centroid.
 */
function nearAnchors(node: PlaceNode, anchors: Rect[], free: (r: Rect) => boolean): Pos {
  const cx = anchors.reduce((s, a) => s + a.x + a.width / 2, 0) / anchors.length;
  const cy = anchors.reduce((s, a) => s + a.y + a.height / 2, 0) / anchors.length;
  const base = anchors[0];
  const stepX = Math.max(60, Math.round((node.width + GAP) / 2));
  const stepY = Math.max(40, Math.round((node.height + GAP) / 2));
  // Start right of the first anchor (the natural reading direction of the diagram).
  const ox = base.x + base.width + GAP;
  const oy = base.y;
  for (let ring = 0; ring <= MAX_RINGS; ring++) {
    let best: Pos | undefined;
    let bestD = Infinity;
    for (let i = -ring; i <= ring; i++) {
      for (let j = -ring; j <= ring; j++) {
        if (Math.max(Math.abs(i), Math.abs(j)) !== ring) continue;
        const r: Rect = { x: ox + i * stepX, y: oy + j * stepY, width: node.width, height: node.height };
        if (!free(r)) continue;
        const d = Math.hypot(r.x + r.width / 2 - cx, r.y + r.height / 2 - cy);
        if (d < bestD) {
          bestD = d;
          best = { x: r.x, y: r.y };
        }
      }
    }
    if (best) return best;
  }
  // Crowded neighbourhood: fall back below the anchor, far enough to be free of it.
  return { x: base.x, y: base.y + base.height + GAP + (MAX_RINGS + 1) * stepY };
}
