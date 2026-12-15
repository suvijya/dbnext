/**
 * Schema history: builds the schema model at each commit that changed it, walking back from HEAD
 * along the first-parent chain (the branch as it was merged, like `git log --first-parent`).
 *
 * Incremental: the walk starts from the parse outcomes of the working tree and, for every step
 * back, only re-reads the files that changed between the two commits; everything else is carried
 * over. File reads go through an `OutcomeCache` keyed by (commit, path), so a second walk (after a
 * new commit, or a refresh) reads almost nothing from git. Git access is injected (`HistoryGit`),
 * which keeps this module free of VS Code / Node APIs and lets the tests use a fake repository.
 */

import { diffSchemas, isEmptyDiff, type SchemaDiff } from './diff';
import type { EngineHint, FileResult, ScanWarning, SchemaModel } from './model';
import { buildModel } from './resolve';
import { decodeText, pathPriority, type FileParseOutcome } from './scan';
import { changeCounts, type ChangeCounts, type HistoryCommit, type HistorySnapshot } from './historyTypes';

/** How a file differs going from an older commit to a newer one. Paths are repository-relative. */
export type PathChange =
  | { kind: 'added' | 'modified' | 'deleted'; path: string }
  /** `oldPath` is the name in the older commit, `path` the name in the newer one. */
  | { kind: 'renamed'; path: string; oldPath: string };

/** The read-only git operations the walk needs. */
export interface HistoryGit {
  /** Commits newest first, starting at HEAD (at most `maxEntries`). */
  log(maxEntries: number): Promise<HistoryCommit[]>;
  /** Metadata of one commit, used when the first-parent chain leaves the `log` window. */
  commit?(hash: string): Promise<HistoryCommit | undefined>;
  /** Files that differ between `older` and `newer`. */
  changes(older: string, newer: string): Promise<PathChange[]>;
  /** Content of `path` at `ref`; `undefined` when the file does not exist there. */
  read(ref: string, path: string): Promise<Uint8Array | undefined>;
}

/** A parsed file: its display (workspace-relative) path and what the parsers found in it. */
export interface FileState {
  rel: string;
  outcome: FileParseOutcome;
}

/** Repository path → parsed file. Files without any parser output are left out. */
export type HistoryState = ReadonlyMap<string, FileState>;

/** Parse outcomes per (commit, path); `null` remembers "missing / nothing to parse". Bounded (oldest entries go first). */
export class OutcomeCache {
  private readonly map = new Map<string, FileState | null>();

  constructor(private readonly limit = 20_000) {}

  get(ref: string, path: string): FileState | null | undefined {
    return this.map.get(`${ref}\0${path}`);
  }

  set(ref: string, path: string, value: FileState | null): void {
    const key = `${ref}\0${path}`;
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.limit) this.map.delete(this.map.keys().next().value as string);
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }
}

export interface HistoryOptions {
  git: HistoryGit;
  /** HEAD commit hash. */
  head: string;
  /** Parsed working-tree files (repository path → file), e.g. from the scanner cache. */
  workingTree: HistoryState;
  /** Working tree compared with HEAD (uncommitted edits; untracked files as `added`). */
  uncommitted: readonly PathChange[];
  /** Whether a repository path is a schema candidate (include patterns minus excludes). */
  wanted(path: string): boolean;
  /** Parses one file; `undefined` when the path cannot be shown (outside the workspace). */
  parse(path: string, text: string): FileState | undefined;
  /** Builds a model from parsed files (see `modelFromFiles`). */
  build(files: HistoryState): SchemaModel;
  /** Stop after this many schema-changing commits. */
  maxCommits: number;
  /** Stop after walking this many commits (default: max(100, 10 × maxCommits)). */
  maxSteps?: number;
  /** Files larger than this are ignored, like the scanner does. */
  maxBytes?: number;
  cache?: OutcomeCache;
  /** Parallel file reads per step. */
  concurrency?: number;
  isCancelled?(): boolean;
  /** Called for every snapshot as soon as it is known (newest first). */
  onSnapshot?(snapshot: HistorySnapshot): void;
  onProgress?(progress: HistoryProgress): void;
  /** Yields between steps so the host stays responsive (default: a macrotask). */
  pause?(): Promise<void>;
}

export interface HistoryProgress {
  walked: number;
  found: number;
  /** Working tree compared with HEAD; sent with the first progress report. */
  uncommitted?: ChangeCounts;
}

export interface HistoryResult {
  snapshots: HistorySnapshot[];
  walked: number;
  /** The walk reached the root commit. */
  complete: boolean;
  cancelled: boolean;
  headModel: SchemaModel;
  uncommitted: SchemaDiff;
}

const EMPTY_STATS = { filesFound: 0, filesRead: 0, filesParsed: 0, durationMs: 0, truncated: false };

/** An empty schema (the state before the first commit). */
export function emptyModel(workspaceName = ''): SchemaModel {
  return { version: 1, generatedAt: '', workspaceName, entities: [], relations: [], enums: [], engines: [], sources: [], warnings: [], stats: { ...EMPTY_STATS } };
}

function isEmptyOutcome(o: FileParseOutcome): boolean {
  return !o.results.length && !o.hints.length && !o.errors.length;
}

/**
 * Builds a model from parsed files in the scanner's order (schema-ish paths first, then by path),
 * so the snapshot at HEAD resolves exactly like the live scan of the same files.
 */
export function modelFromFiles(files: HistoryState, opts: { workspaceName: string; inferRelations: boolean; now?: Date }): SchemaModel {
  const list = [...files.values()].sort((a, b) => pathPriority(b.rel) - pathPriority(a.rel) || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const results: FileResult[] = [];
  const engineHints: { file: string; hint: EngineHint }[] = [];
  const warnings: ScanWarning[] = [];
  let parsed = 0;
  for (const f of list) {
    if (f.outcome.results.length) parsed++;
    results.push(...f.outcome.results);
    for (const hint of f.outcome.hints) engineHints.push({ file: f.rel, hint });
    for (const message of f.outcome.errors) warnings.push({ file: f.rel, message });
  }
  return buildModel({
    workspaceName: opts.workspaceName,
    results,
    engineHints,
    warnings,
    inferRelations: opts.inferRelations,
    now: opts.now,
    stats: { filesFound: list.length, filesRead: list.length, filesParsed: parsed, durationMs: 0, truncated: false },
  });
}

const signature = (f: FileState | undefined): string => (f ? JSON.stringify(f.outcome) : '');

async function pool<T>(items: readonly T[], concurrency: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await run(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
}

/** Reads and parses files at a commit through the cache. */
class Loader {
  constructor(
    private readonly o: HistoryOptions,
    private readonly cache: OutcomeCache,
  ) {}

  async load(ref: string, path: string): Promise<FileState | null> {
    const cached = this.cache.get(ref, path);
    if (cached !== undefined) return cached;
    let bytes: Uint8Array | undefined;
    try {
      bytes = await this.o.git.read(ref, path);
    } catch {
      bytes = undefined; // missing at that commit
    }
    let file: FileState | null = null;
    if (bytes && (this.o.maxBytes === undefined || bytes.byteLength <= this.o.maxBytes)) {
      const text = decodeText(bytes);
      const parsed = text === undefined ? undefined : this.o.parse(path, text);
      if (parsed && !isEmptyOutcome(parsed.outcome)) file = parsed;
    }
    this.cache.set(ref, path, file);
    return file;
  }

  /**
   * Turns the state of a newer commit into the state of `older`, given the files that differ.
   * `changed` is false when no parse outcome actually differs (comment edits, non-schema files).
   */
  async rewind(state: HistoryState, changes: readonly PathChange[], older: string): Promise<{ state: HistoryState; changed: boolean }> {
    const remove = new Set<string>();
    const read = new Set<string>();
    for (const c of changes) {
      if (c.kind === 'renamed') {
        if (this.o.wanted(c.path)) remove.add(c.path);
        if (this.o.wanted(c.oldPath)) read.add(c.oldPath);
      } else if (this.o.wanted(c.path)) {
        // `added` files did not exist in the older commit; modified and deleted ones are read there.
        (c.kind === 'added' ? remove : read).add(c.path);
      }
    }
    for (const p of read) remove.delete(p);
    if (!remove.size && !read.size) return { state, changed: false };

    const next = new Map(state);
    let changed = false;
    for (const p of remove) {
      if (next.delete(p)) changed = true;
    }
    await pool([...read], this.o.concurrency ?? 8, async (p) => {
      const file = await this.load(older, p);
      const before = state.get(p);
      if (file) next.set(p, file);
      else next.delete(p);
      if (signature(before) !== signature(file ?? undefined)) changed = true;
    });
    return { state: next, changed };
  }
}

const hasSchema = (m: SchemaModel): boolean => m.entities.length > 0 || m.enums.length > 0;

const defaultPause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Upper bound of the `log` window read in one go. */
const LOG_WINDOW = 2000;

/**
 * Walks back from HEAD and reports every commit that changed the schema (newest first) with the
 * model at that commit and the diff against the schema before it.
 */
export async function buildHistory(o: HistoryOptions): Promise<HistoryResult> {
  const cancelled = () => o.isCancelled?.() ?? false;
  const pause = o.pause ?? defaultPause;
  const loader = new Loader(o, o.cache ?? new OutcomeCache());
  const maxSteps = Math.max(1, o.maxSteps ?? Math.max(100, o.maxCommits * 10));

  // The working tree, then HEAD: undo the uncommitted edits.
  const working = new Map([...o.workingTree].filter(([p, f]) => o.wanted(p) && !isEmptyOutcome(f.outcome)));
  const nowModel = o.build(working);
  const head = await loader.rewind(working, o.uncommitted, o.head);
  const headModel = head.changed ? o.build(head.state) : nowModel;
  const uncommitted = diffSchemas(headModel, nowModel);
  const snapshots: HistorySnapshot[] = [];
  const result = (walked: number, complete: boolean): HistoryResult => ({ snapshots, walked, complete, cancelled: cancelled(), headModel, uncommitted });
  o.onProgress?.({ walked: 0, found: 0, uncommitted: changeCounts(uncommitted) });

  const commits = await o.git.log(Math.min(LOG_WINDOW, maxSteps + 1));
  const byHash = new Map(commits.map((c) => [c.hash, c]));
  const lookup = async (hash: string) => byHash.get(hash) ?? (o.git.commit ? await o.git.commit(hash).catch(() => undefined) : undefined);
  let current = await lookup(o.head);
  if (!current) return result(0, false);

  const emit = (commit: HistoryCommit, model: SchemaModel, diff: SchemaDiff) => {
    const snapshot: HistorySnapshot = { index: snapshots.length, commit, model, diff, counts: changeCounts(diff) };
    snapshots.push(snapshot);
    o.onSnapshot?.(snapshot);
  };

  let state: HistoryState = head.state;
  let model = headModel;
  let walked = 0;
  while (snapshots.length < o.maxCommits && walked < maxSteps && !cancelled()) {
    const parentHash = current.parents[0];
    if (!parentHash) {
      // Root commit: everything in it was added.
      if (hasSchema(model)) emit(current, model, diffSchemas(emptyModel(model.workspaceName), model));
      return result(walked + 1, true);
    }
    const step = await loader.rewind(state, await o.git.changes(parentHash, current.hash), parentHash);
    walked++;
    let parentModel = model;
    if (step.changed) {
      parentModel = o.build(step.state);
      const diff = diffSchemas(parentModel, model);
      if (!isEmptyDiff(diff)) emit(current, model, diff);
    }
    o.onProgress?.({ walked, found: snapshots.length });
    const parent = await lookup(parentHash);
    if (!parent) break;
    current = parent;
    state = step.state;
    model = parentModel;
    await pause();
  }
  return result(walked, false);
}
