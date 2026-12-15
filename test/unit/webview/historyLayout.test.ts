import { describe, expect, it } from 'vitest';
import { placeNodes, type PlaceNode, type Pos } from '../../../src/webview/historyLayout';

const node = (id: string, width = 160, height = 100): PlaceNode => ({ id, width, height });

function rects(nodes: PlaceNode[], pos: Map<string, Pos>) {
  return nodes.map((n) => ({ id: n.id, ...pos.get(n.id)!, width: n.width, height: n.height }));
}

function overlapping(list: ReturnType<typeof rects>): string[] {
  const out: string[] = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height) out.push(`${a.id}/${b.id}`);
    }
  }
  return out;
}

describe('placeNodes', () => {
  it('keeps known positions untouched', () => {
    const known = new Map([['users', { x: 10, y: 20 }], ['posts', { x: 400, y: 20 }]]);
    const out = placeNodes({ nodes: [node('users'), node('posts')], known, edges: [['posts', 'users']] });
    expect(out.get('users')).toEqual({ x: 10, y: 20 });
    expect(out.get('posts')).toEqual({ x: 400, y: 20 });
  });

  it('places a historical table next to the table it relates to, without overlaps', () => {
    const known = new Map([['users', { x: 0, y: 0 }], ['posts', { x: 260, y: 0 }], ['far', { x: 3000, y: 3000 }]]);
    const nodes = [node('users'), node('posts'), node('far'), node('sessions')];
    const out = placeNodes({ nodes, known, edges: [['sessions', 'users']] });
    const s = out.get('sessions')!;
    const distance = Math.hypot(s.x - 0, s.y - 0);
    expect(distance).toBeLessThan(700); // near users, not next to the unrelated far table
    expect(overlapping(rects(nodes, out))).toEqual([]);
  });

  it('respects reserved spots of known tables that are not drawn', () => {
    const known = new Map([['users', { x: 0, y: 0 }], ['hidden', { x: 188, y: 0 }]]);
    const knownSizes = new Map([['hidden', { width: 160, height: 100 }]]);
    const out = placeNodes({ nodes: [node('users'), node('audit')], known, knownSizes, edges: [['audit', 'users']] });
    const a = out.get('audit')!;
    const hit = a.x < 188 + 160 && 188 < a.x + 160 && a.y < 100 && 0 < a.y + 100;
    expect(hit).toBe(false);
  });

  it('is stable: feeding placements back as known keeps every table in place', () => {
    const known = new Map([['users', { x: 0, y: 0 }]]);
    const nodes = [node('users'), node('a'), node('b'), node('c')];
    const edges: [string, string][] = [['a', 'users'], ['b', 'a'], ['c', 'users']];
    const first = placeNodes({ nodes, known, edges });
    const second = placeNodes({ nodes: nodes.slice(0, 2), known: first, edges });
    expect(second.get('a')).toEqual(first.get('a'));
    expect(placeNodes({ nodes, known, edges })).toEqual(first); // deterministic
  });

  it('groups unrelated historical tables below the diagram, around their own seed', () => {
    const known = new Map([['users', { x: 0, y: 0 }], ['posts', { x: 300, y: 0 }]]);
    const nodes = [node('users'), node('posts'), node('legacy_a'), node('legacy_b'), node('lonely')];
    const out = placeNodes({ nodes, known, edges: [['legacy_a', 'legacy_b']] });
    for (const id of ['legacy_a', 'legacy_b', 'lonely']) expect(out.get(id)!.y).toBeGreaterThanOrEqual(100);
    const a = out.get('legacy_a')!;
    const b = out.get('legacy_b')!;
    expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(500);
    expect(overlapping(rects(nodes, out))).toEqual([]);
  });

  it('never overlaps when many tables are placed at once', () => {
    const known = new Map([['hub', { x: 0, y: 0 }]]);
    const nodes = [node('hub'), ...Array.from({ length: 40 }, (_, i) => node(`t${i}`, 140 + (i % 3) * 30, 60 + (i % 4) * 30))];
    const edges = nodes.slice(1).map((n, i) => [n.id, i % 5 === 0 ? 'hub' : `t${i - 1}`] as [string, string]);
    const out = placeNodes({ nodes, known, edges });
    expect(out.size).toBe(nodes.length);
    expect(overlapping(rects(nodes, out))).toEqual([]);
  });

  it('lays out from scratch when nothing is known', () => {
    const nodes = [node('a'), node('b')];
    const out = placeNodes({ nodes, known: new Map(), edges: [['a', 'b']] });
    expect(out.size).toBe(2);
    expect(overlapping(rects(nodes, out))).toEqual([]);
  });
});
