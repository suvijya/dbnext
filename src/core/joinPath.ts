/**
 * Join paths and delete impact: the map as a query tool.
 *
 *  - `findJoinPath` / `alternativePaths`: "How do I join orders to categories?" The cheapest chain
 *    of relations between two tables (declared foreign keys are preferred over ORM associations,
 *    which are preferred over relations inferred from naming), and the next best ones (Yen's k
 *    shortest simple paths).
 *  - `connectTables`: a small tree joining three or more tables (greedy Steiner approximation).
 *  - `toSelectSql`: a readable `SELECT … FROM a JOIN b ON …` statement for a path or a tree.
 *  - `impactOf`: "What breaks if I delete a user?" Every table that transitively references a
 *    table, layered by distance, with the ON DELETE behaviour of each reference.
 *
 * Pure functions over the resolved model (no Node / VS Code / DOM APIs) so the webview, the
 * extension host and the CLI can all use them.
 */

import type { Cardinality, Entity, Relation, RelationKind, SchemaModel } from './model';
import { qualifiedName } from './format';
import { singularize, words } from './naming';

type ModelLike = Pick<SchemaModel, 'entities' | 'relations'>;

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Cost of one join per relation kind. Integers so path costs compare exactly. Two declared foreign
 * keys (4) beat one inferred relation (5): a guess is only taken when it saves real detours.
 */
export const JOIN_WEIGHTS: Readonly<Record<RelationKind, number>> = { 'foreign-key': 2, orm: 3, inferred: 5 };

/** Extra cost of a many-to-many relation whose join table is not in the model (its columns are guessed). */
const HIDDEN_JOIN_TABLE_COST = 1;

export interface JoinOptions {
  /** Relation kinds that must not be used (e.g. `['inferred']`). */
  excludeKinds?: readonly RelationKind[];
  /** Entity ids never routed through (they can still be endpoints). External placeholders are always avoided. */
  avoid?: Iterable<string>;
}

/** One JOIN: adds `to` to a query that already contains `from`. */
export interface JoinStep {
  /** Table already joined. */
  from: string;
  /** Table added by this step. */
  to: string;
  /** `from.fromColumns[i] = to.toColumns[i]`. Empty when no column is known. */
  fromColumns: string[];
  toColumns: string[];
  /** Relation used (for a leg of a many-to-many relation: the many-to-many relation). */
  relationId: string;
  kind: RelationKind;
  cardinality: Cardinality;
  /** `forward`: `from` holds the foreign key (child to parent); `backward`: `to` holds it. */
  direction: 'forward' | 'backward';
  /** The foreign key is nullable. */
  optional: boolean;
  /** Set when this step is a leg of a many-to-many relation expanded through its join table. */
  manyToMany?: string;
  /**
   * Many-to-many relation whose join table is not part of the model. `fromColumns` / `toColumns`
   * are then the key columns of `from` / `to`, and the SQL goes through the join table `name`
   * (when declared) with these (guessed) foreign key columns.
   */
  hiddenJoinTable?: { name?: string; fromColumns: string[]; toColumns: string[] };
  /** Some column names were guessed from naming conventions. */
  guessed?: boolean;
}

/** A chain of joins between two tables. */
export interface JoinPath {
  /** Entity ids in order: `tables[0]` goes in FROM, `tables[i + 1]` is added by `steps[i]`. */
  tables: string[];
  steps: JoinStep[];
  /** Sum of the join costs (see JOIN_WEIGHTS). */
  weight: number;
}

/** Joins connecting several tables. */
export interface JoinTree {
  /** Entity ids in join order: `tables[0]` goes in FROM and every step's `from` precedes its `to`. */
  tables: string[];
  steps: JoinStep[];
  weight: number;
  /** The tables asked for (existing ones, de-duplicated, in the given order). */
  terminals: string[];
  /** Requested tables that no relation path connects to the others (left out of `tables`). */
  unreachable: string[];
}

export type SqlDialect = 'postgresql' | 'mysql' | 'sqlite' | 'sqlserver';

export const SQL_DIALECTS: readonly { id: SqlDialect; label: string }[] = [
  { id: 'postgresql', label: 'PostgreSQL' },
  { id: 'mysql', label: 'MySQL' },
  { id: 'sqlite', label: 'SQLite' },
  { id: 'sqlserver', label: 'SQL Server' },
];

export interface SelectSqlOptions {
  dialect: SqlDialect;
  /** Row limit appended to the query (`LIMIT n` / `TOP (n)`); 0 for none. Default 100. */
  limit?: number;
}

/** ON DELETE behaviour of a reference, normalised across SQL and ORMs. */
export type DeleteAction = 'cascade' | 'set null' | 'set default' | 'restrict' | 'no action' | 'unknown';

/**
 * What deleting a row of the root does to a dependent table:
 *  - `cascade`: its referencing rows are deleted too
 *  - `set null` / `set default`: its referencing rows are updated
 *  - `blocked`: RESTRICT / NO ACTION, the delete fails while referencing rows exist
 *  - `unknown`: no ON DELETE declared on the way (the database default is usually NO ACTION)
 *  - `indirect`: references the root only through tables whose rows survive the delete
 */
export type ImpactEffect = 'cascade' | 'set null' | 'set default' | 'blocked' | 'unknown' | 'indirect';

/** A reference (foreign key) inside the blast radius: `from` rows point at `to` rows. */
export interface ImpactEdge {
  relationId: string;
  from: string;
  fromColumns: string[];
  to: string;
  toColumns: string[];
  action: DeleteAction;
  /** The ON DELETE text as declared in the source. */
  declared?: string;
  kind: RelationKind;
  /** Leg of a many-to-many relation (its join table holds the reference). */
  manyToMany?: string;
}

export interface ImpactNode {
  id: string;
  /** Number of references between this table and the deleted one (1 = references it directly). */
  distance: number;
  effect: ImpactEffect;
  /** References from this table to tables one step closer to the deleted one. */
  via: ImpactEdge[];
}

export interface Impact {
  root: string;
  /** Dependents ordered by distance, then by severity, then by name. */
  nodes: ImpactNode[];
  /** `layers[d - 1]` holds the dependents at distance `d`. */
  layers: ImpactNode[][];
  /** Every reference between tables of the blast radius (cycles and self references included). */
  edges: ImpactEdge[];
  /** References of the root table to itself. */
  selfReferences: ImpactEdge[];
  counts: Record<ImpactEffect, number>;
  /** "Deleting a row in users cascades to 4 tables, is blocked by 2 (RESTRICT / NO ACTION), sets NULL in 1." */
  summary: string;
  /** Extra remarks (e.g. many-to-many links stored in a join table that is not in the model). */
  notes: string[];
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Join graph
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** An undirected edge for traversal that remembers its direction: `holder` holds the foreign key. */
interface Edge {
  /** Unique key (relation id, or `<m2m id>#<side>` for a synthesised join table leg). */
  key: string;
  relation: Relation;
  holder: string;
  holderColumns: string[];
  target: string;
  targetColumns: string[];
  kind: RelationKind;
  weight: number;
  optional: boolean;
  manyToMany?: string;
  /** Direct many-to-many edge (join table not in the model): its join table columns, holder side first. */
  hidden?: { name?: string; holderColumns: string[]; targetColumns: string[] };
  guessed: boolean;
}

interface Graph {
  entities: Map<string, Entity>;
  adj: Map<string, Edge[]>;
  /** May a path pass through this entity (not only start or end there)? */
  canPass(id: string): boolean;
}

function findColumn(e: Entity, name: string): string | undefined {
  const lower = name.toLowerCase();
  return e.columns.find((c) => c.name.toLowerCase() === lower)?.name;
}

/** Primary key columns, else an `id` column, else a guessed `id`. */
function keyColumns(e: Entity): { columns: string[]; guessed: boolean } {
  const pk = e.columns.filter((c) => c.primaryKey).map((c) => c.name);
  if (pk.length) return { columns: pk, guessed: false };
  const id = e.columns.find((c) => /^_?id$/i.test(c.name));
  return id ? { columns: [id.name], guessed: false } : { columns: ['id'], guessed: true };
}

function snakeWords(name: string): string[] {
  return words(singularize(name)).map((w) => w.toLowerCase());
}

/**
 * Foreign key columns of `holder` pointing at `target`'s `targetKey`, when the relation does not
 * say: columns whose resolved reference says so, then naming conventions (`order_item_id`,
 * `orderItemId`), then a guess.
 */
function guessForeignKey(holder: Entity, target: Entity, targetKey: readonly string[]): { columns: string[]; guessed: boolean } {
  const refs = holder.columns.filter((c) => c.references?.entity === target.id);
  if (refs.length >= targetKey.length) {
    const left = [...refs];
    const cols = targetKey.map((k) => {
      const i = Math.max(0, left.findIndex((c) => c.references?.column?.toLowerCase() === k.toLowerCase()));
      return left.splice(i, 1)[0].name;
    });
    return { columns: cols, guessed: false };
  }
  const ws = snakeWords(target.name);
  const snake = ws.join('_') || 'ref';
  const camel = ws.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w)).join('');
  let guessed = false;
  const cols = targetKey.map((k) => {
    for (const c of [`${snake}_${k}`, `${camel}${k[0]?.toUpperCase() ?? ''}${k.slice(1)}`, `${snake}_id`]) {
      const hit = findColumn(holder, c);
      if (hit) return hit;
    }
    guessed = true;
    return `${snake}_${k}`;
  });
  return { columns: cols, guessed };
}

/** Prisma implicit many-to-many tables (`_CategoryToPost`) use columns `A` / `B`, A pointing at the model whose name sorts first. */
function prismaLegColumn(jt: Entity, side: Entity, other: Entity): string | undefined {
  const names = jt.columns.map((c) => c.name).sort();
  if (names.length !== 2 || names[0] !== 'A' || names[1] !== 'B') return undefined;
  const label = (e: Entity) => e.modelNames[0] ?? e.name;
  return label(side) <= label(other) ? 'A' : 'B';
}

function edgeFromRelation(r: Relation, holder: Entity, target: Entity): Edge {
  let guessed = false;
  let targetCols = r.toColumns;
  if (!targetCols.length) {
    const k = keyColumns(target);
    targetCols = k.columns;
    guessed ||= k.guessed;
  }
  let holderCols = r.fromColumns;
  if (!holderCols.length) {
    const g = guessForeignKey(holder, target, targetCols);
    holderCols = g.columns;
    guessed ||= g.guessed;
  }
  if (holderCols.length !== targetCols.length) {
    const n = Math.min(holderCols.length, targetCols.length);
    holderCols = holderCols.slice(0, n);
    targetCols = targetCols.slice(0, n);
    guessed = true;
  }
  return {
    key: r.id,
    relation: r,
    holder: holder.id,
    holderColumns: [...holderCols],
    target: target.id,
    targetColumns: [...targetCols],
    kind: r.kind,
    weight: JOIN_WEIGHTS[r.kind],
    optional: r.optional,
    guessed,
  };
}

/** Builds the traversal graph: one edge per relation, many-to-many relations expanded through their join table. */
function buildGraph(model: ModelLike, options: JoinOptions = {}): Graph {
  const entities = new Map(model.entities.map((e) => [e.id, e]));
  const excluded = new Set(options.excludeKinds ?? []);
  const avoid = new Set(options.avoid ?? []);
  const usable = model.relations.filter((r) => !excluded.has(r.kind) && entities.has(r.from) && entities.has(r.to) && r.from !== r.to);
  const plainPairs = new Set(usable.filter((r) => r.cardinality !== 'many-to-many').map((r) => `${r.from}\0${r.to}`));

  const edges: Edge[] = [];
  for (const r of usable) {
    const a = entities.get(r.from)!;
    const b = entities.get(r.to)!;
    if (r.cardinality !== 'many-to-many') {
      edges.push(edgeFromRelation(r, a, b));
      continue;
    }
    const jt = r.through ? entities.get(r.through) : undefined;
    if (jt && jt.id !== a.id && jt.id !== b.id) {
      // The join table's own foreign keys usually exist as relations already: only add the missing legs.
      for (const [side, other, sideKey] of [[a, b, r.fromColumns], [b, a, r.toColumns]] as const) {
        if (plainPairs.has(`${jt.id}\0${side.id}`)) continue;
        const k = sideKey.length && sideKey.every((c) => findColumn(side, c)) ? { columns: [...sideKey], guessed: false } : keyColumns(side);
        const prisma = k.columns.length === 1 ? prismaLegColumn(jt, side, other) : undefined;
        const g = prisma ? { columns: [prisma], guessed: false } : guessForeignKey(jt, side, k.columns);
        edges.push({
          key: `${r.id}#${side.id}`,
          relation: r,
          holder: jt.id,
          holderColumns: g.columns,
          target: side.id,
          targetColumns: k.columns,
          kind: r.kind,
          weight: JOIN_WEIGHTS[r.kind],
          optional: false,
          manyToMany: r.id,
          guessed: k.guessed || g.guessed,
        });
      }
      continue;
    }
    // Join table unknown: one direct edge that stands for two joins.
    const ka = keyColumns(a);
    const kb = keyColumns(b);
    const ja = ka.columns.map((k) => `${snakeWords(a.name).join('_') || 'a'}_${k}`);
    const jb = kb.columns.map((k) => `${snakeWords(b.name).join('_') || 'b'}_${k}`);
    edges.push({
      key: r.id,
      relation: r,
      holder: a.id,
      holderColumns: ka.columns,
      target: b.id,
      targetColumns: kb.columns,
      kind: r.kind,
      weight: 2 * JOIN_WEIGHTS[r.kind] + HIDDEN_JOIN_TABLE_COST,
      optional: false,
      hidden: { name: r.throughName, holderColumns: ja, targetColumns: jb },
      guessed: true,
    });
  }

  const adj = new Map<string, Edge[]>();
  const link = (id: string, e: Edge) => {
    const list = adj.get(id);
    if (list) list.push(e);
    else adj.set(id, [e]);
  };
  for (const e of edges) {
    link(e.holder, e);
    link(e.target, e);
  }
  return {
    entities,
    adj,
    canPass: (id) => !avoid.has(id) && !entities.get(id)?.external,
  };
}

function toStep(e: Edge, from: string): JoinStep {
  const forward = e.holder === from;
  const step: JoinStep = {
    from,
    to: forward ? e.target : e.holder,
    fromColumns: forward ? e.holderColumns : e.targetColumns,
    toColumns: forward ? e.targetColumns : e.holderColumns,
    relationId: e.relation.id,
    kind: e.kind,
    cardinality: e.relation.cardinality,
    direction: forward ? 'forward' : 'backward',
    optional: e.optional,
  };
  if (e.manyToMany) step.manyToMany = e.manyToMany;
  if (e.hidden) {
    step.hiddenJoinTable = {
      ...(e.hidden.name ? { name: e.hidden.name } : {}),
      fromColumns: forward ? e.hidden.holderColumns : e.hidden.targetColumns,
      toColumns: forward ? e.hidden.targetColumns : e.hidden.holderColumns,
    };
  }
  if (e.guessed) step.guessed = true;
  return step;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Shortest paths
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface Hop {
  edge: Edge;
  from: string;
  to: string;
}

interface Found {
  start: string;
  hops: Hop[];
  weight: number;
}

type HeapItem = [weight: number, hops: number, seq: number, node: string];

/** Minimal binary heap ordered by (weight, hops, insertion order): deterministic tie-breaking. */
class Heap {
  private readonly items: HeapItem[] = [];

  get size(): number {
    return this.items.length;
  }

  private static less(a: HeapItem, b: HeapItem): boolean {
    return a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2];
  }

  push(item: HeapItem): void {
    const h = this.items;
    h.push(item);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!Heap.less(h[i], h[p])) break;
      [h[i], h[p]] = [h[p], h[i]];
      i = p;
    }
  }

  pop(): HeapItem | undefined {
    const h = this.items;
    if (!h.length) return undefined;
    const top = h[0];
    const last = h.pop()!;
    if (h.length) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && Heap.less(h[l], h[m])) m = l;
        if (r < h.length && Heap.less(h[r], h[m])) m = r;
        if (m === i) break;
        [h[i], h[m]] = [h[m], h[i]];
        i = m;
      }
    }
    return top;
  }
}

/**
 * Dijkstra over (weight, hops) from any of `sources` to the first node accepted by `isTarget`.
 * Targets may always be entered; other nodes only when `graph.canPass` allows it.
 */
function search(
  graph: Graph,
  sources: readonly string[],
  isTarget: (id: string) => boolean,
  blockedEdges?: ReadonlySet<string>,
  blockedNodes?: ReadonlySet<string>,
): Found | undefined {
  const best = new Map<string, { w: number; h: number }>();
  const back = new Map<string, Hop>();
  const done = new Set<string>();
  const sourceSet = new Set(sources);
  const heap = new Heap();
  let seq = 0;
  for (const s of sources) {
    best.set(s, { w: 0, h: 0 });
    heap.push([0, 0, seq++, s]);
  }
  while (heap.size) {
    const [w, h, , node] = heap.pop()!;
    if (done.has(node)) continue;
    done.add(node);
    if (!sourceSet.has(node) && isTarget(node)) {
      const hops: Hop[] = [];
      let cur = node;
      while (!sourceSet.has(cur)) {
        const hop = back.get(cur)!;
        hops.push(hop);
        cur = hop.from;
      }
      hops.reverse();
      return { start: cur, hops, weight: w };
    }
    for (const e of graph.adj.get(node) ?? []) {
      if (blockedEdges?.has(e.key)) continue;
      const next = e.holder === node ? e.target : e.holder;
      if (done.has(next) || blockedNodes?.has(next)) continue;
      if (!isTarget(next) && !graph.canPass(next)) continue;
      const nw = w + e.weight;
      const nh = h + 1;
      const cur = best.get(next);
      if (cur && (cur.w < nw || (cur.w === nw && cur.h <= nh))) continue;
      best.set(next, { w: nw, h: nh });
      back.set(next, { edge: e, from: node, to: next });
      heap.push([nw, nh, seq++, next]);
    }
  }
  return undefined;
}

function toPath(f: Found): JoinPath {
  return {
    tables: [f.start, ...f.hops.map((h) => h.to)],
    steps: f.hops.map((h) => toStep(h.edge, h.from)),
    weight: f.weight,
  };
}

/**
 * Cheapest way to join `fromId` to `toId`: lowest total weight (see JOIN_WEIGHTS), ties broken by
 * fewer joins. Never passes through external placeholder tables. `undefined` when the tables are
 * unknown or not connected.
 */
export function findJoinPath(model: ModelLike, fromId: string, toId: string, options: JoinOptions = {}): JoinPath | undefined {
  const graph = buildGraph(model, options);
  if (!graph.entities.has(fromId) || !graph.entities.has(toId)) return undefined;
  if (fromId === toId) return { tables: [fromId], steps: [], weight: 0 };
  const f = search(graph, [fromId], (id) => id === toId);
  return f && toPath(f);
}

/**
 * Up to `k` cheapest simple paths (no table twice) from `fromId` to `toId`, best first (Yen's
 * algorithm). Parallel relations between the same tables (e.g. `billing_address_id` and
 * `shipping_address_id`) count as different paths.
 */
export function alternativePaths(model: ModelLike, fromId: string, toId: string, k = 3, options: JoinOptions = {}): JoinPath[] {
  const graph = buildGraph(model, options);
  if (k < 1 || !graph.entities.has(fromId) || !graph.entities.has(toId)) return [];
  if (fromId === toId) return [{ tables: [fromId], steps: [], weight: 0 }];
  const first = search(graph, [fromId], (id) => id === toId);
  if (!first) return [];

  interface Candidate {
    hops: Hop[];
    weight: number;
    seq: number;
  }
  const signature = (hops: readonly Hop[]) => hops.map((h) => `${h.edge.key}>${h.to}`).join('|');
  const accepted: Candidate[] = [{ hops: first.hops, weight: first.weight, seq: 0 }];
  const seen = new Set([signature(first.hops)]);
  const pending: Candidate[] = [];
  let seq = 1;

  while (accepted.length < k) {
    const prev = accepted[accepted.length - 1].hops;
    const nodes = [fromId, ...prev.map((h) => h.to)];
    for (let j = 0; j < prev.length; j++) {
      const spur = nodes[j];
      const root = prev.slice(0, j);
      const rootSig = signature(root);
      const blockedEdges = new Set<string>();
      for (const p of accepted) {
        if (p.hops.length > j && signature(p.hops.slice(0, j)) === rootSig) blockedEdges.add(p.hops[j].edge.key);
      }
      const blockedNodes = new Set(nodes.slice(0, j));
      const tail = search(graph, [spur], (id) => id === toId, blockedEdges, blockedNodes);
      if (!tail) continue;
      const hops = [...root, ...tail.hops];
      const sig = signature(hops);
      if (seen.has(sig)) continue;
      seen.add(sig);
      pending.push({ hops, weight: hops.reduce((s, h) => s + h.edge.weight, 0), seq: seq++ });
    }
    if (!pending.length) break;
    pending.sort((a, b) => a.weight - b.weight || a.hops.length - b.hops.length || a.seq - b.seq);
    accepted.push(pending.shift()!);
  }
  return accepted.map((c) => toPath({ start: fromId, hops: c.hops, weight: c.weight }));
}

/** Grows a tree from `start`, repeatedly attaching the closest remaining terminal. */
function growTree(graph: Graph, start: string, terminals: readonly string[]): JoinTree {
  const inTree = new Set([start]);
  const tables = [start];
  const steps: JoinStep[] = [];
  let weight = 0;
  let remaining = terminals.filter((t) => t !== start);
  while (remaining.length) {
    const wanted = new Set(remaining);
    const f = search(graph, tables, (id) => wanted.has(id));
    if (!f) break;
    for (const h of f.hops) {
      steps.push(toStep(h.edge, h.from));
      if (!inTree.has(h.to)) {
        inTree.add(h.to);
        tables.push(h.to);
      }
    }
    weight += f.weight;
    remaining = remaining.filter((t) => !inTree.has(t));
  }
  return { tables, steps, weight, terminals: [...terminals], unreachable: remaining };
}

/**
 * A small tree of joins connecting every table in `ids` (greedy Steiner tree: grow from one table,
 * attach the closest remaining table each time; every start is tried and the cheapest tree that
 * reaches the most tables wins). `undefined` when none of the ids exists.
 */
export function connectTables(model: ModelLike, ids: readonly string[], options: JoinOptions = {}): JoinTree | undefined {
  const graph = buildGraph(model, options);
  const terminals = [...new Set(ids)].filter((id) => graph.entities.has(id));
  if (!terminals.length) return undefined;
  let best: JoinTree | undefined;
  for (const start of terminals) {
    const t = growTree(graph, start, terminals);
    if (!best || t.unreachable.length < best.unreachable.length || (t.unreachable.length === best.unreachable.length && t.weight < best.weight)) best = t;
  }
  return best;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// SQL
// ─────────────────────────────────────────────────────────────────────────────────────────────

const COMMON_RESERVED = [
  'all', 'alter', 'and', 'any', 'as', 'asc', 'between', 'by', 'case', 'check', 'column', 'constraint', 'create',
  'cross', 'current_date', 'current_time', 'current_timestamp', 'default', 'delete', 'desc', 'distinct', 'drop',
  'else', 'end', 'except', 'exists', 'false', 'for', 'foreign', 'from', 'full', 'group', 'having', 'in', 'inner',
  'insert', 'intersect', 'into', 'is', 'join', 'left', 'like', 'natural', 'not', 'null', 'on', 'or', 'order',
  'outer', 'primary', 'references', 'right', 'select', 'set', 'table', 'then', 'to', 'true', 'union', 'unique',
  'update', 'using', 'values', 'when', 'where', 'with',
];

/** Words that must be quoted when used as identifiers, per dialect (the commonly hit subset). */
const RESERVED: Readonly<Record<SqlDialect, ReadonlySet<string>>> = {
  postgresql: new Set([
    ...COMMON_RESERVED, 'analyse', 'analyze', 'array', 'asymmetric', 'authorization', 'binary', 'both', 'cast',
    'collate', 'collation', 'concurrently', 'current_catalog', 'current_role', 'current_schema', 'current_user',
    'deferrable', 'do', 'fetch', 'freeze', 'grant', 'ilike', 'initially', 'isnull', 'lateral', 'leading', 'limit',
    'localtime', 'localtimestamp', 'notnull', 'offset', 'only', 'overlaps', 'placing', 'returning', 'session_user',
    'similar', 'some', 'symmetric', 'tablesample', 'trailing', 'user', 'variadic', 'verbose', 'window',
  ]),
  mysql: new Set([
    ...COMMON_RESERVED, 'add', 'before', 'change', 'condition', 'cume_dist', 'database', 'databases', 'dense_rank',
    'describe', 'div', 'dual', 'elseif', 'explain', 'fetch', 'first_value', 'force', 'fulltext', 'function', 'grant',
    'groups', 'if', 'ignore', 'index', 'interval', 'key', 'keys', 'kill', 'lag', 'last_value', 'lateral', 'lead',
    'leading', 'limit', 'lines', 'load', 'lock', 'long', 'match', 'mod', 'nth_value', 'ntile', 'of', 'option', 'out',
    'over', 'partition', 'percent_rank', 'procedure', 'purge', 'range', 'rank', 'read', 'recursive', 'release',
    'rename', 'repeat', 'replace', 'require', 'restrict', 'return', 'revoke', 'rlike', 'row', 'row_number', 'rows',
    'schema', 'separator', 'show', 'spatial', 'sql', 'system', 'trigger', 'undo', 'unlock', 'unsigned', 'usage',
    'use', 'while', 'window', 'write', 'xor', 'zerofill',
  ]),
  sqlite: new Set([
    ...COMMON_RESERVED, 'add', 'autoincrement', 'collate', 'commit', 'deferrable', 'escape', 'if', 'index', 'isnull',
    'limit', 'notnull', 'returning', 'transaction',
  ]),
  sqlserver: new Set([
    ...COMMON_RESERVED, 'add', 'authorization', 'backup', 'begin', 'break', 'browse', 'bulk', 'cascade', 'checkpoint',
    'close', 'clustered', 'coalesce', 'collate', 'commit', 'compute', 'contains', 'continue', 'convert', 'current',
    'current_user', 'cursor', 'database', 'dbcc', 'deallocate', 'declare', 'deny', 'disk', 'distributed', 'double',
    'dump', 'errlvl', 'escape', 'exec', 'execute', 'exit', 'external', 'fetch', 'file', 'fillfactor', 'freetext',
    'function', 'goto', 'grant', 'holdlock', 'identity', 'if', 'index', 'key', 'kill', 'lineno', 'load', 'merge',
    'national', 'nocheck', 'nonclustered', 'nullif', 'of', 'off', 'offsets', 'open', 'option', 'over', 'percent',
    'pivot', 'plan', 'precision', 'print', 'proc', 'procedure', 'public', 'raiserror', 'read', 'readtext',
    'reconfigure', 'replication', 'restore', 'restrict', 'return', 'revert', 'revoke', 'rollback', 'rowcount',
    'rowguidcol', 'rule', 'save', 'schema', 'session_user', 'setuser', 'shutdown', 'some', 'statistics',
    'system_user', 'tablesample', 'textsize', 'top', 'tran', 'transaction', 'trigger', 'truncate', 'unpivot',
    'updatetext', 'use', 'user', 'varying', 'view', 'waitfor', 'while', 'writetext',
  ]),
};

/** Aliases avoid the reserved words of every dialect so they stay the same when the dialect changes. */
const ANY_RESERVED: ReadonlySet<string> = new Set(Object.values(RESERVED).flatMap((s) => [...s]));

const PLAIN_IDENTIFIER: Readonly<Record<SqlDialect, RegExp>> = {
  // Unquoted PostgreSQL identifiers fold to lower case: mixed case must be quoted to survive.
  postgresql: /^[a-z_][a-z0-9_$]*$/,
  mysql: /^[A-Za-z_][A-Za-z0-9_$]*$/,
  sqlite: /^[A-Za-z_][A-Za-z0-9_]*$/,
  sqlserver: /^[A-Za-z_][A-Za-z0-9_@#$]*$/,
};

/** Quotes an identifier for `dialect` only when needed (reserved word, special characters, mixed case on PostgreSQL). */
export function quoteIdentifier(name: string, dialect: SqlDialect): string {
  if (PLAIN_IDENTIFIER[dialect].test(name) && !RESERVED[dialect].has(name.toLowerCase())) return name;
  if (dialect === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
  if (dialect === 'sqlserver') return `[${name.replace(/\]/g, ']]')}]`;
  return `"${name.replace(/"/g, '""')}"`;
}

/** Short alias from a table name (`order_items` → `oi`, `users` → `u`), unique among `used`. */
function makeAlias(name: string, used: ReadonlySet<string>): string {
  const ws = words(name)
    .map((w) => w.toLowerCase())
    .filter((w) => /^[a-z]/.test(w));
  const ok = (a: string) => !used.has(a) && !ANY_RESERVED.has(a);
  const candidates: string[] = [];
  if (ws.length > 1) candidates.push(ws.map((w) => w[0]).join(''));
  const head = ws[0] ?? 't';
  for (let n = 1; n <= Math.min(3, head.length); n++) candidates.push(head.slice(0, n));
  for (const c of candidates) if (ok(c)) return c;
  for (let i = 2; ; i++) if (ok(`${candidates[0]}${i}`)) return `${candidates[0]}${i}`;
}

/** Column names that usually describe a row, best first (compared without `_` and case). */
const DESCRIPTIVE = [
  'name', 'title', 'fullname', 'displayname', 'username', 'email', 'label', 'firstname', 'lastname', 'code', 'slug',
  'sku', 'subject', 'status', 'state', 'type', 'kind', 'amount', 'total', 'price', 'quantity', 'description',
  'createdat',
];

/** Key column(s) plus up to two descriptive columns, in table order. */
function selectColumns(e: Entity): string[] {
  if (!e.columns.length) return [];
  const keys = new Set(e.columns.filter((c) => c.primaryKey).map((c) => c.name));
  if (!keys.size) {
    const id = e.columns.find((c) => /^_?id$/i.test(c.name));
    if (id) keys.add(id.name);
  }
  const rank = (name: string) => DESCRIPTIVE.indexOf(name.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const candidates = e.columns.filter((c) => !keys.has(c.name) && !c.references);
  let picked = candidates
    .filter((c) => rank(c.name) >= 0)
    .sort((a, b) => rank(a.name) - rank(b.name))
    .slice(0, 2)
    .map((c) => c.name);
  if (!picked.length && candidates.length) picked = [candidates[0].name];
  const chosen = new Set([...keys, ...picked]);
  return e.columns.filter((c) => chosen.has(c.name)).map((c) => c.name);
}

function oneLine(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ');
}

const KIND_TEXT: Readonly<Record<RelationKind, string>> = { 'foreign-key': 'foreign key', orm: 'ORM association', inferred: 'inferred' };

/** `orders.customer_id -> customers.id`, composite keys in parentheses. Holder (foreign key) side first. */
export function describeStep(step: JoinStep, nameOf: (id: string) => string): string {
  const cols = (cs: readonly string[]) => (cs.length === 1 ? cs[0] : `(${cs.join(', ')})`);
  if (step.hiddenJoinTable) {
    return `${nameOf(step.from)} <-> ${nameOf(step.to)}${step.hiddenJoinTable.name ? ` via ${step.hiddenJoinTable.name}` : ''}`;
  }
  const [holder, holderCols, target, targetCols] =
    step.direction === 'forward' ? [step.from, step.fromColumns, step.to, step.toColumns] : [step.to, step.toColumns, step.from, step.fromColumns];
  if (!holderCols.length) return `${nameOf(holder)} -> ${nameOf(target)}`;
  return `${nameOf(holder)}.${cols(holderCols)} -> ${nameOf(target)}.${cols(targetCols)}`;
}

/** `foreign key`, `ORM association, many-to-many`, `inferred, optional, columns guessed`… */
export function stepTraits(step: JoinStep): string {
  const traits = [KIND_TEXT[step.kind]];
  if (step.manyToMany || step.hiddenJoinTable) traits.push('many-to-many');
  if (step.optional) traits.push('optional');
  if (step.hiddenJoinTable) traits.push('join table not in the model');
  if (step.guessed) traits.push('columns guessed');
  return traits.join(', ');
}

/**
 * JOIN or LEFT JOIN per step: following a nullable foreign key from its holder keeps the rows
 * without a match (LEFT JOIN), and every join below a LEFT JOIN must be LEFT too, or it would drop
 * those rows again.
 */
export function joinKinds(steps: readonly JoinStep[]): ('JOIN' | 'LEFT JOIN')[] {
  const outer = new Set<string>();
  return steps.map((s) => {
    const left = outer.has(s.from) || (s.direction === 'forward' && s.optional && !s.manyToMany && !s.hiddenJoinTable);
    if (left) outer.add(s.to);
    return left ? 'LEFT JOIN' : 'JOIN';
  });
}

/** The SQL dialect matching the engines detected in the model (PostgreSQL when none is relational). */
export function defaultDialect(model: Pick<SchemaModel, 'engines' | 'entities'>): SqlDialect {
  const map: Partial<Record<string, SqlDialect>> = {
    postgresql: 'postgresql',
    cockroachdb: 'postgresql',
    mysql: 'mysql',
    mariadb: 'mysql',
    sqlite: 'sqlite',
    sqlserver: 'sqlserver',
  };
  for (const e of model.engines) if (map[e.id]) return map[e.id]!;
  for (const e of model.entities) if (e.engine && map[e.engine]) return map[e.engine]!;
  return 'postgresql';
}

/**
 * `SELECT … FROM a JOIN b ON …` for a join path or tree: short unique aliases, composite keys,
 * LEFT JOIN where a nullable foreign key is followed (and below it), identifiers quoted only when
 * needed, one comment per join naming the relation it uses.
 */
export function toSelectSql(join: Pick<JoinTree, 'tables' | 'steps'> & { unreachable?: readonly string[] }, model: ModelLike, options: SelectSqlOptions): string {
  const { dialect } = options;
  const limit = Math.max(0, Math.floor(options.limit ?? 100));
  const byId = new Map(model.entities.map((e) => [e.id, e]));
  const q = (name: string) => quoteIdentifier(name, dialect);
  const nameOf = (id: string) => {
    const e = byId.get(id);
    return e ? qualifiedName(e) : id;
  };
  const tableRef = (id: string) => {
    const e = byId.get(id);
    if (!e) return q(id);
    return e.schema ? `${q(e.schema)}.${q(e.name)}` : q(e.name);
  };

  const used = new Set<string>();
  const alias = new Map<string, string>();
  const take = (key: string, name: string) => {
    const a = makeAlias(name, used);
    used.add(a);
    alias.set(key, a);
  };
  for (const id of join.tables) take(id, byId.get(id)?.name ?? id);
  join.steps.forEach((s, i) => {
    if (s.hiddenJoinTable?.name) take(`~${i}`, s.hiddenJoinTable.name);
  });

  const lines: string[] = [];
  const chain = join.steps.every((s, i) => s.from === join.tables[i] && s.to === join.tables[i + 1]);
  lines.push(oneLine(`-- ${chain ? join.tables.map(nameOf).join(' -> ') : `Joins ${join.tables.map(nameOf).join(', ')}`}`));
  if (join.unreachable?.length) lines.push(oneLine(`-- Not connected by any relation (left out): ${join.unreachable.map(nameOf).join(', ')}`));
  lines.push('-- Generated by DBNext from the schema in your code: review the join conditions before running.');

  // Select list: keys + a few descriptive columns per table; join tables add nothing of their own.
  const shown = join.tables.filter((id) => !byId.get(id)?.joinTable);
  const items: { expr: string; column?: string; table: string }[] = [];
  for (const id of shown.length ? shown : join.tables) {
    const e = byId.get(id);
    const cols = e ? selectColumns(e) : [];
    if (!cols.length) items.push({ expr: `${alias.get(id)}.*`, table: id });
    for (const c of cols) items.push({ expr: `${alias.get(id)}.${q(c)}`, column: c, table: id });
  }
  const count = new Map<string, number>();
  for (const it of items) if (it.column) count.set(it.column.toLowerCase(), (count.get(it.column.toLowerCase()) ?? 0) + 1);
  const outNames = new Set(items.filter((it) => it.column && count.get(it.column.toLowerCase()) === 1).map((it) => it.column!.toLowerCase()));
  const select = items.map((it) => {
    if (!it.column || count.get(it.column.toLowerCase()) === 1) return it.expr;
    const base = [...snakeWords(byId.get(it.table)?.name ?? it.table), ...words(it.column).map((w) => w.toLowerCase())].join('_') || 'col';
    let name = base;
    for (let i = 2; outNames.has(name); i++) name = `${base}_${i}`;
    outNames.add(name);
    return `${it.expr} AS ${q(name)}`;
  });
  lines.push(limit && dialect === 'sqlserver' ? `SELECT TOP (${limit})` : 'SELECT');
  lines.push(select.map((s, i) => `  ${s}${i < select.length - 1 ? ',' : ''}`).join('\n'));

  const first = join.tables[0];
  lines.push(`FROM ${tableRef(first)} AS ${alias.get(first)}`);

  const on = (toAlias: string, toCols: readonly string[], fromAlias: string, fromCols: readonly string[]) => {
    const n = Math.min(toCols.length, fromCols.length);
    if (!n) return '1 = 1 /* join columns unknown */';
    return Array.from({ length: n }, (_, i) => `${toAlias}.${q(toCols[i])} = ${fromAlias}.${q(fromCols[i])}`).join('\n    AND ');
  };

  const kinds = joinKinds(join.steps);
  join.steps.forEach((s, i) => {
    const kw = kinds[i];
    const fromAlias = alias.get(s.from)!;
    const toAlias = alias.get(s.to)!;
    lines.push(oneLine(`  -- ${describeStep(s, nameOf)} (${stepTraits(s)})`));
    const hj = s.hiddenJoinTable;
    if (hj && hj.name) {
      const jAlias = alias.get(`~${i}`)!;
      lines.push(`  ${kw} ${q(hj.name)} AS ${jAlias} ON ${on(jAlias, hj.fromColumns, fromAlias, s.fromColumns)}`);
      lines.push(`  ${kw} ${tableRef(s.to)} AS ${toAlias} ON ${on(toAlias, s.toColumns, jAlias, hj.toColumns)}`);
    } else if (hj) {
      lines.push(`  ${kw} ${tableRef(s.to)} AS ${toAlias} ON 1 = 1 /* many-to-many without a known join table */`);
    } else {
      lines.push(`  ${kw} ${tableRef(s.to)} AS ${toAlias} ON ${on(toAlias, s.toColumns, fromAlias, s.fromColumns)}`);
    }
  });
  if (limit && dialect !== 'sqlserver') lines.push(`LIMIT ${limit};`);
  else lines[lines.length - 1] += ';';
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Delete impact
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Normalises an ON DELETE declaration across SQL, Django (`models.PROTECT`), Rails (`:nullify`),
 * Ecto (`:delete_all`), EF Core (`DeleteBehavior.ClientSetNull`), Prisma (`SetNull`)…
 */
export function deleteAction(onDelete: string | undefined): DeleteAction {
  if (!onDelete) return 'unknown';
  const k = onDelete
    .trim()
    .replace(/^.*[.:]/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_\-\s]+/g, ' ')
    .toLowerCase()
    .replace(/^client /, '');
  if (/^(cascade|delete( all)?|destroy( async)?)$/.test(k)) return 'cascade';
  if (/^(set ?null|nullify|nilify( all)?)$/.test(k)) return 'set null';
  if (/^set ?default$/.test(k)) return 'set default';
  if (/^(restrict|protect|restrict with (exception|error))$/.test(k)) return 'restrict';
  if (/^(no ?action|do nothing|nothing)$/.test(k)) return 'no action';
  return 'unknown';
}

export const DELETE_ACTION_LABELS: Readonly<Record<DeleteAction, string>> = {
  cascade: 'CASCADE',
  'set null': 'SET NULL',
  'set default': 'SET DEFAULT',
  restrict: 'RESTRICT',
  'no action': 'NO ACTION',
  unknown: 'not declared',
};

/** Short label of each effect: the map's impact mode, MCP, the language model tools and chat all use the same words. */
export const IMPACT_EFFECT_LABELS: Readonly<Record<ImpactEffect, string>> = {
  cascade: 'Deleted (cascade)',
  blocked: 'Blocks the delete',
  'set null': 'Set to NULL',
  'set default': 'Set to default',
  unknown: 'No ON DELETE declared',
  indirect: 'Not reached',
};

/** One-sentence explanation of each effect. */
export const IMPACT_EFFECT_HINTS: Readonly<Record<ImpactEffect, string>> = {
  cascade: 'Its referencing rows are deleted too.',
  blocked: 'RESTRICT / NO ACTION: the delete fails while rows here still reference it.',
  'set null': 'Its foreign key is set to NULL; the rows stay.',
  'set default': 'Its foreign key is set to its default; the rows stay.',
  unknown: 'No ON DELETE is declared in code: the database default (usually NO ACTION) or ORM logic decides.',
  indirect: 'References it only through rows that survive the delete.',
};

/** Most severe first: one effect is shown per table. */
const EFFECT_ORDER: readonly ImpactEffect[] = ['blocked', 'cascade', 'set null', 'set default', 'unknown', 'indirect'];

/** Effect on the referencing table of a reference whose referenced rows are deleted. */
function directEffect(action: DeleteAction): ImpactEffect {
  if (action === 'restrict' || action === 'no action') return 'blocked';
  return action;
}

/** Every reference (child holds the foreign key) with many-to-many relations expanded through their join table. */
function referenceEdges(model: ModelLike, entities: ReadonlyMap<string, Entity>): { edges: ImpactEdge[]; hiddenLinks: Relation[] } {
  const edges: ImpactEdge[] = [];
  const hiddenLinks: Relation[] = [];
  const plainPairs = new Set(model.relations.filter((r) => r.cardinality !== 'many-to-many').map((r) => `${r.from}\0${r.to}`));
  for (const r of model.relations) {
    const a = entities.get(r.from);
    const b = entities.get(r.to);
    if (!a || !b) continue;
    if (r.cardinality !== 'many-to-many') {
      edges.push({
        relationId: r.id,
        from: r.from,
        fromColumns: [...r.fromColumns],
        to: r.to,
        toColumns: [...r.toColumns],
        action: deleteAction(r.onDelete),
        ...(r.onDelete ? { declared: r.onDelete } : {}),
        kind: r.kind,
      });
      continue;
    }
    const jt = r.through ? entities.get(r.through) : undefined;
    if (!jt || jt.id === a.id || jt.id === b.id) {
      hiddenLinks.push(r);
      continue;
    }
    for (const side of a === b ? [a] : [a, b]) {
      if (plainPairs.has(`${jt.id}\0${side.id}`)) continue;
      const key = keyColumns(side).columns;
      edges.push({
        relationId: r.id,
        from: jt.id,
        fromColumns: guessForeignKey(jt, side, key).columns,
        to: side.id,
        toColumns: key,
        action: deleteAction(r.onDelete),
        ...(r.onDelete ? { declared: r.onDelete } : {}),
        kind: r.kind,
        manyToMany: r.id,
      });
    }
  }
  return { edges, hiddenLinks };
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Blast radius of deleting a row of `entityId`: every table that references it, directly or
 * through other tables, layered by distance, with what the delete does to each (cascades, is
 * blocked, sets NULL…). Cycles and self references are handled; ON DELETE effects only propagate
 * through rows that are actually deleted (CASCADE).
 */
export function impactOf(model: ModelLike, entityId: string): Impact {
  const entities = new Map(model.entities.map((e) => [e.id, e]));
  const counts: Record<ImpactEffect, number> = { cascade: 0, 'set null': 0, 'set default': 0, blocked: 0, unknown: 0, indirect: 0 };
  const root = entities.get(entityId);
  if (!root) {
    return { root: entityId, nodes: [], layers: [], edges: [], selfReferences: [], counts, summary: `Unknown table "${entityId}".`, notes: [] };
  }
  const nameOf = (id: string) => {
    const e = entities.get(id);
    return e ? qualifiedName(e) : id;
  };
  const { edges: all, hiddenLinks } = referenceEdges(model, entities);
  const incoming = new Map<string, ImpactEdge[]>();
  for (const e of all) {
    if (e.from === e.to) continue;
    const list = incoming.get(e.to);
    if (list) list.push(e);
    else incoming.set(e.to, [e]);
  }

  // Distance: breadth-first over "is referenced by".
  const distance = new Map<string, number>([[entityId, 0]]);
  let frontier = [entityId];
  for (let d = 1; frontier.length; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const e of incoming.get(id) ?? []) {
        if (distance.has(e.from)) continue;
        distance.set(e.from, d);
        next.push(e.from);
      }
    }
    frontier = next;
  }

  // Rows certainly deleted (reached through CASCADE only), then rows that may be (an undeclared action on the way).
  const spread = (seeds: Iterable<string>, through: (a: DeleteAction) => boolean, skip: ReadonlySet<string>): Set<string> => {
    const out = new Set(seeds);
    const queue = [...out];
    while (queue.length) {
      const id = queue.pop()!;
      for (const e of incoming.get(id) ?? []) {
        if (!through(e.action) || out.has(e.from) || skip.has(e.from)) continue;
        out.add(e.from);
        queue.push(e.from);
      }
    }
    return out;
  };
  const deleted = spread([entityId], (a) => a === 'cascade', new Set());
  const maybe = spread(deleted, (a) => a === 'cascade' || a === 'unknown', new Set());
  for (const id of deleted) maybe.delete(id);

  const effect = new Map<string, ImpactEffect>();
  const blockedBy = new Set<DeleteAction>();
  const better = (a: ImpactEffect, b: ImpactEffect | undefined) => !b || EFFECT_ORDER.indexOf(a) < EFFECT_ORDER.indexOf(b);
  const inRadius = (id: string) => distance.has(id);
  const edges: ImpactEdge[] = [];
  for (const e of all) {
    if (!inRadius(e.to) || !inRadius(e.from)) continue;
    edges.push(e);
    if (e.from === e.to || e.from === entityId) continue;
    const contribution: ImpactEffect = deleted.has(e.to) ? directEffect(e.action) : maybe.has(e.to) ? 'unknown' : 'indirect';
    if (contribution === 'blocked') blockedBy.add(e.action);
    if (better(contribution, effect.get(e.from))) effect.set(e.from, contribution);
  }

  const severity = (id: string) => EFFECT_ORDER.indexOf(effect.get(id) ?? 'indirect');
  const ids = [...distance.keys()].filter((id) => id !== entityId);
  ids.sort((a, b) => distance.get(a)! - distance.get(b)! || severity(a) - severity(b) || nameOf(a).localeCompare(nameOf(b)));
  const byHolder = new Map<string, ImpactEdge[]>();
  for (const e of edges) {
    const list = byHolder.get(e.from);
    if (list) list.push(e);
    else byHolder.set(e.from, [e]);
  }
  const nodes: ImpactNode[] = ids.map((id) => ({
    id,
    distance: distance.get(id)!,
    effect: effect.get(id) ?? 'indirect',
    via: (byHolder.get(id) ?? []).filter((e) => e.to !== id && distance.get(e.to) === distance.get(id)! - 1),
  }));
  const layers: ImpactNode[][] = [];
  for (const n of nodes) (layers[n.distance - 1] ??= []).push(n);
  for (const n of nodes) counts[n.effect]++;

  const selfReferences = all.filter((e) => e.from === entityId && e.to === entityId);
  const name = nameOf(entityId);
  const parts: string[] = [];
  if (counts.cascade) parts.push(`cascades to ${plural(counts.cascade, 'table')}`);
  if (counts.blocked) {
    const why = (['restrict', 'no action'] as const).filter((a) => blockedBy.has(a)).map((a) => DELETE_ACTION_LABELS[a]);
    parts.push(`is blocked by ${counts.blocked} (${why.join(' / ')})`);
  }
  if (counts['set null']) parts.push(`sets NULL in ${counts['set null']}`);
  if (counts['set default']) parts.push(`sets DEFAULT in ${counts['set default']}`);
  if (counts.unknown) parts.push(`has no declared ON DELETE for ${counts.unknown}`);
  let summary = parts.length ? `Deleting a row in ${name} ${parts.join(', ')}.` : `Nothing references ${name}: deleting a row affects no other table.`;
  if (counts.indirect) summary += ` ${plural(counts.indirect, 'more table references', 'more tables reference')} it only through rows that survive.`;
  for (const s of selfReferences) {
    const cols = s.fromColumns.length ? `.${s.fromColumns.join(', ')}` : '';
    summary += ` ${name}${cols} references ${name} itself (${DELETE_ACTION_LABELS[s.action]}).`;
  }

  const notes = hiddenLinks
    .filter((r) => r.from === entityId || r.to === entityId)
    .map((r) => {
      const other = nameOf(r.from === entityId ? r.to : r.from);
      return `Many-to-many with ${other}${r.throughName ? ` via ${r.throughName}` : ''}: its link rows live in a join table that is not in the model; most ORMs delete them with the row.`;
    });

  return { root: entityId, nodes, layers, edges, selfReferences, counts, summary, notes };
}
