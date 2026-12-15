import { describe, expect, it } from 'vitest';
import { buildHistory, emptyModel, modelFromFiles, OutcomeCache, type FileState, type HistoryGit, type HistoryOptions, type PathChange } from '../../src/core/history';
import type { HistoryCommit, HistorySnapshot } from '../../src/core/historyTypes';
import { parseFile } from '../../src/core/scan';
import { registry } from '../../src/parsers';

interface FakeCommit {
  hash: string;
  message: string;
  parents: string[];
  files: Record<string, string>;
}

/** An in-memory repository: every commit stores its full file set; reads are recorded. */
function fakeRepo(commits: FakeCommit[], opts: { logWindow?: number } = {}) {
  const byHash = new Map(commits.map((c) => [c.hash, c]));
  const reads: string[] = [];
  const diffs: string[] = [];
  const meta = (c: FakeCommit): HistoryCommit => ({ hash: c.hash, message: c.message, parents: c.parents, authorName: 'Ada', authorDate: 1_700_000_000_000 });
  const encoder = new TextEncoder();
  const git: HistoryGit = {
    // Newest first, like `git log`: the fixture lists commits oldest first.
    log: async (n) => [...commits].reverse().slice(0, Math.min(n, opts.logWindow ?? Infinity)).map(meta),
    commit: async (hash) => {
      const c = byHash.get(hash);
      return c && meta(c);
    },
    changes: async (older, newer) => {
      diffs.push(`${older}..${newer}`);
      const a = byHash.get(older)!.files;
      const b = byHash.get(newer)!.files;
      const out: PathChange[] = [];
      for (const p of Object.keys(b)) {
        if (!(p in a)) out.push({ kind: 'added', path: p });
        else if (a[p] !== b[p]) out.push({ kind: 'modified', path: p });
      }
      for (const p of Object.keys(a)) if (!(p in b)) out.push({ kind: 'deleted', path: p });
      return out;
    },
    read: async (ref, path) => {
      reads.push(`${ref}:${path}`);
      const text = byHash.get(ref)?.files[path];
      return text === undefined ? undefined : encoder.encode(text);
    },
  };
  return { git, reads, diffs };
}

const parse = (path: string, text: string): FileState => ({ rel: path, outcome: parseFile({ path, text }, registry) });

function state(files: Record<string, string>): Map<string, FileState> {
  return new Map(Object.entries(files).map(([p, t]) => [p, parse(p, t)]));
}

function options(git: HistoryGit, head: FakeCommit, extra: Partial<HistoryOptions> = {}): HistoryOptions {
  return {
    git,
    head: head.hash,
    workingTree: state(head.files),
    uncommitted: [],
    wanted: (p) => p.endsWith('.sql'),
    parse,
    build: (files) => modelFromFiles(files, { workspaceName: 'w', inferRelations: false, now: new Date(0) }),
    maxCommits: 30,
    pause: async () => {},
    ...extra,
  };
}

const USERS = 'CREATE TABLE users (id INT PRIMARY KEY, email VARCHAR(100));\n';
const USERS2 = 'CREATE TABLE users (id INT PRIMARY KEY, email VARCHAR(100), avatar_url TEXT);\n';
const POSTS = 'CREATE TABLE posts (id INT PRIMARY KEY, user_id INT REFERENCES users(id), title TEXT);\n';
const TAGS = 'CREATE TABLE tags (id INT PRIMARY KEY, label TEXT);\n';

/** c1 users · c2 README only · c3 posts (FK) · c4 users.avatar_url · c5 drop posts. Plus a tags file that never changes. */
function linear(): FakeCommit[] {
  const c1 = { hash: 'c1', message: 'Initial schema', parents: [], files: { 'db/users.sql': USERS, 'db/tags.sql': TAGS } };
  const c2 = { hash: 'c2', message: 'Docs', parents: ['c1'], files: { ...c1.files, 'README.md': '# hi' } };
  const c3 = { hash: 'c3', message: 'Add posts', parents: ['c2'], files: { ...c2.files, 'db/posts.sql': POSTS } };
  const c4 = { hash: 'c4', message: 'Add avatar', parents: ['c3'], files: { ...c3.files, 'db/users.sql': USERS2 } };
  const { 'db/posts.sql': _gone, ...rest } = c4.files;
  const c5 = { hash: 'c5', message: 'Drop posts', parents: ['c4'], files: rest };
  return [c1, c2, c3, c4, c5];
}

const ids = (s: HistorySnapshot) => s.model.entities.map((e) => e.id).sort();

describe('buildHistory', () => {
  it('reports one snapshot per schema-changing commit, newest first, with the model at that commit', async () => {
    const commits = linear();
    const { git } = fakeRepo(commits);
    const streamed: string[] = [];
    const r = await buildHistory(options(git, commits[4], { onSnapshot: (s) => streamed.push(s.commit.hash) }));

    expect(r.snapshots.map((s) => s.commit.hash)).toEqual(['c5', 'c4', 'c3', 'c1']); // c2 changed no schema
    expect(streamed).toEqual(['c5', 'c4', 'c3', 'c1']);
    expect(r.snapshots.map((s) => s.index)).toEqual([0, 1, 2, 3]);
    expect(r.complete).toBe(true);
    expect(r.cancelled).toBe(false);

    const [c5, c4, c3, c1] = r.snapshots;
    expect(ids(c5)).toEqual(['tags', 'users']);
    expect(c5.diff.entities).toMatchObject([{ id: 'posts', kind: 'removed' }]);
    expect(c5.counts).toMatchObject({ removed: 2, added: 0 }); // the table and its relation

    expect(ids(c4)).toEqual(['posts', 'tags', 'users']);
    expect(c4.diff.entities).toMatchObject([{ id: 'users', kind: 'changed', columns: [{ name: 'avatar_url', kind: 'added' }] }]);

    expect(c3.diff.entities.map((e) => [e.id, e.kind])).toEqual([['posts', 'added']]);
    expect(c3.diff.relations).toMatchObject([{ kind: 'added' }]);

    // Root commit: everything in it was added.
    expect(c1.diff.entities.map((e) => [e.id, e.kind])).toEqual([
      ['tags', 'added'],
      ['users', 'added'],
    ]);
    expect(c1.commit).toMatchObject({ message: 'Initial schema', authorName: 'Ada' });
  });

  it('only reads files that changed between consecutive commits', async () => {
    const commits = linear();
    const { git, reads } = fakeRepo(commits);
    await buildHistory(options(git, commits[4]));
    // tags.sql never changes and README.md is not a schema file: neither is ever read from git.
    expect(reads.some((r) => r.endsWith('tags.sql') || r.endsWith('README.md'))).toBe(false);
    // c5→c4 restores posts.sql, c4→c3 the older users.sql; c3→c2 drops posts.sql without reading (it was added in c3).
    expect(reads.sort()).toEqual(['c3:db/users.sql', 'c4:db/posts.sql']);
  });

  it('reuses cached parse results per (commit, path) on the next walk', async () => {
    const commits = linear();
    const cache = new OutcomeCache();
    const first = fakeRepo(commits);
    await buildHistory(options(first.git, commits[4], { cache }));
    const second = fakeRepo(commits);
    const r = await buildHistory(options(second.git, commits[4], { cache }));
    expect(second.reads).toEqual([]);
    expect(r.snapshots).toHaveLength(4);
  });

  it('stops after maxCommits snapshots and after maxSteps commits', async () => {
    const commits = linear();
    const a = await buildHistory(options(fakeRepo(commits).git, commits[4], { maxCommits: 2 }));
    expect(a.snapshots.map((s) => s.commit.hash)).toEqual(['c5', 'c4']);
    expect(a.complete).toBe(false);

    const b = await buildHistory(options(fakeRepo(commits).git, commits[4], { maxSteps: 1 }));
    expect(b.walked).toBe(1);
    expect(b.snapshots.map((s) => s.commit.hash)).toEqual(['c5']);
  });

  it('separates uncommitted working-tree changes from HEAD', async () => {
    const commits = linear();
    const head = commits[4];
    const working = { ...head.files, 'db/invoices.sql': 'CREATE TABLE invoices (id INT PRIMARY KEY);\n' };
    const progress: unknown[] = [];
    const r = await buildHistory(
      options(fakeRepo(commits).git, head, {
        workingTree: state(working),
        uncommitted: [{ kind: 'added', path: 'db/invoices.sql' }],
        onProgress: (p) => progress.push(p),
      }),
    );
    expect(r.headModel.entities.map((e) => e.id).sort()).toEqual(['tags', 'users']);
    expect(r.uncommitted.entities).toMatchObject([{ id: 'invoices', kind: 'added' }]);
    expect(progress[0]).toMatchObject({ walked: 0, found: 0, uncommitted: { added: 1, total: 1 } });
    expect(ids(r.snapshots[0])).toEqual(['tags', 'users']); // the HEAD snapshot does not contain the uncommitted table
  });

  it('reads the old name of a renamed file and ignores renames that change nothing', async () => {
    const c1 = { hash: 'a', message: 'one', parents: [], files: { 'db/old.sql': USERS } };
    const c2 = { hash: 'b', message: 'rename', parents: ['a'], files: { 'db/new.sql': USERS } };
    const { git, reads } = fakeRepo([c1, c2]);
    git.changes = async () => [{ kind: 'renamed', path: 'db/new.sql', oldPath: 'db/old.sql' }];
    const r = await buildHistory(options(git, c2));
    expect(reads).toEqual(['a:db/old.sql']);
    // The rename changes no table: only the root commit (which created users) is reported.
    expect(r.snapshots.map((s) => s.commit.hash)).toEqual(['a']);
  });

  it('follows the first parent through merges', async () => {
    const base = { hash: 'm0', message: 'base', parents: [], files: { 'db/users.sql': USERS } };
    const feature = { hash: 'f1', message: 'feature: posts', parents: ['m0'], files: { ...base.files, 'db/posts.sql': POSTS } };
    const main = { hash: 'm1', message: 'main: tags', parents: ['m0'], files: { ...base.files, 'db/tags.sql': TAGS } };
    const merge = { hash: 'm2', message: 'Merge feature', parents: ['m1', 'f1'], files: { ...main.files, 'db/posts.sql': POSTS } };
    const { git, diffs } = fakeRepo([base, feature, main, merge]);
    const r = await buildHistory(options(git, merge));
    expect(r.snapshots.map((s) => s.commit.hash)).toEqual(['m2', 'm1', 'm0']);
    expect(r.snapshots[0].diff.entities.map((e) => e.id)).toEqual(['posts']);
    expect(diffs).toEqual(['m1..m2', 'm0..m1']);
  });

  it('continues past the log window through commit lookups', async () => {
    const commits = linear();
    const r = await buildHistory(options(fakeRepo(commits, { logWindow: 2 }).git, commits[4]));
    expect(r.snapshots.map((s) => s.commit.hash)).toEqual(['c5', 'c4', 'c3', 'c1']);
  });

  it('can be cancelled and keeps what it found so far', async () => {
    const commits = linear();
    let found = 0;
    const r = await buildHistory(options(fakeRepo(commits).git, commits[4], { onSnapshot: () => found++, isCancelled: () => found >= 1 }));
    expect(r.cancelled).toBe(true);
    expect(r.snapshots.map((s) => s.commit.hash)).toEqual(['c5']);
  });

  it('ignores files that are too large, missing or not schema candidates', async () => {
    const c1 = { hash: 'a', message: 'one', parents: [], files: { 'db/users.sql': USERS } };
    const c2 = { hash: 'b', message: 'big', parents: ['a'], files: { 'db/users.sql': USERS, 'db/huge.sql': `${POSTS}-- ${'x'.repeat(5000)}` } };
    const r = await buildHistory(options(fakeRepo([c1, c2]).git, c2, { maxBytes: 1000, workingTree: state(c1.files) }));
    expect(r.snapshots.map((s) => s.commit.hash)).toEqual(['a']);
  });
});

describe('modelFromFiles', () => {
  it('builds a model from parsed files and an empty model from none', () => {
    const m = modelFromFiles(state({ 'db/users.sql': USERS, 'db/posts.sql': POSTS }), { workspaceName: 'w', inferRelations: false });
    expect(m.entities.map((e) => e.id).sort()).toEqual(['posts', 'users']);
    expect(m.relations).toHaveLength(1);
    expect(m.stats.filesParsed).toBe(2);
    expect(modelFromFiles(new Map(), { workspaceName: 'w', inferRelations: false }).entities).toEqual([]);
    expect(emptyModel('w')).toMatchObject({ workspaceName: 'w', entities: [], relations: [] });
  });
});

describe('OutcomeCache', () => {
  it('evicts the oldest entries beyond its limit', () => {
    const c = new OutcomeCache(2);
    c.set('a', 'x', null);
    c.set('b', 'x', null);
    c.set('c', 'x', null);
    expect(c.size).toBe(2);
    expect(c.get('a', 'x')).toBeUndefined();
    expect(c.get('c', 'x')).toBeNull();
  });
});
