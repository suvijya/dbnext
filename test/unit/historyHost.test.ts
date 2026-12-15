/**
 * The extension-host side of the schema history (src/extension/history.ts) against a fake `vscode`
 * module, a fake Git extension and a fake DB Map panel: cache invalidation, the pending auto-open
 * after "Show Schema History", and where git is considered available.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => import('./vscodeFake'));
vi.mock('../../src/extension/mapPanel', () => ({ MapPanel: { show: vi.fn() } }));
vi.mock('../../src/extension/hostEnv', () => ({ nodeExtensionHost: vi.fn(() => true) }));

import type { HistoryEvent } from '../../src/core/historyTypes';
import type { HostMessage } from '../../src/core/protocol';
import { getGit, registerHostContext } from '../../src/extension/gitRef';
import { historyAvailable, SchemaHistory } from '../../src/extension/history';
import { nodeExtensionHost } from '../../src/extension/hostEnv';
import { MapPanel, type MapHost } from '../../src/extension/mapPanel';
import type { Scanner } from '../../src/extension/scanner';
import { registry } from '../../src/parsers';
import * as fake from './vscodeFake';

const ROOT = '/repo';
const enc = new TextEncoder();

/** c1 has table `t` and Prisma model A; c2 adds model B. The working tree is c2. */
const COMMITS: Record<string, Record<string, string>> = {
  c1: { 'prisma/schema.prisma': 'model A {\n  id Int @id\n}\n', 'db/schema.sql': 'CREATE TABLE t (id int primary key);\n' },
  c2: { 'prisma/schema.prisma': 'model A {\n  id Int @id\n}\nmodel B {\n  id Int @id\n}\n', 'db/schema.sql': 'CREATE TABLE t (id int primary key);\n' },
};
const LOG = [
  { hash: 'c2', message: 'add B', parents: ['c1'] },
  { hash: 'c1', message: 'init', parents: [] },
];

/** A DB Map panel as far as the history sees it: records what it is sent. */
class FakePanel {
  isDisposed = false;
  readonly sent: HostMessage[] = [];
  send(message: HostMessage): void {
    if (!this.isDisposed) this.sent.push(message);
  }
  events(): HistoryEvent[] {
    return this.sent.flatMap((m) => (m.type === 'history' ? [m.event] : []));
  }
  kinds(): string[] {
    return this.events().map((e) => e.kind);
  }
  /** Tables per snapshot of the latest walk, newest first (`hash{tables}`). */
  lastTimeline(): string[] {
    const events = this.events();
    const start = events.map((e) => e.kind).lastIndexOf('start');
    return events.slice(start).flatMap((e) =>
      e.kind === 'snapshot' ? [`${e.snapshot.commit.hash}{${e.snapshot.model.entities.map((x) => x.name).sort().join(',')}}`] : [],
    );
  }
  get asPanel(): MapPanel {
    return this as unknown as MapPanel;
  }
}

function fakeGit() {
  const calls = { getAPI: 0, buffer: 0 };
  const repo = {
    rootUri: fake.Uri.file(ROOT),
    state: { HEAD: { name: 'main', commit: 'c2' }, workingTreeChanges: [], untrackedChanges: [] },
    getRefs: async () => [],
    buffer: async (ref: string, path: string) => {
      calls.buffer++;
      const text = COMMITS[ref]?.[path.slice(ROOT.length + 1)];
      if (text === undefined) throw new Error(`${path} does not exist at ${ref}`);
      return enc.encode(text);
    },
    diffWith: async () => [],
    diffBetween: async (older: string, newer: string) => {
      const a = COMMITS[older];
      const b = COMMITS[newer];
      return Object.keys(b)
        .filter((p) => a[p] !== b[p])
        .map((p) => ({ uri: fake.Uri.file(`${ROOT}/${p}`), originalUri: fake.Uri.file(`${ROOT}/${p}`), status: 5 }));
    },
    getCommit: async (hash: string) => LOG.find((c) => c.hash === hash)!,
    log: async (options?: { maxEntries?: number }) => LOG.slice(0, options?.maxEntries ?? LOG.length),
  };
  const api = {
    // Like the real Git extension: a new wrapper object on every access.
    get repositories() {
      return [{ ...repo }];
    },
  };
  fake.state.extensions.set('vscode.git', {
    isActive: true,
    exports: {
      getAPI: () => {
        calls.getAPI++;
        return api;
      },
    },
  });
  return calls;
}

const scanner = {
  findCandidates: async () => ({ candidates: Object.keys(COMMITS.c2).map((rel) => ({ uri: fake.Uri.file(`${ROOT}/${rel}`), rel })), hitCap: false }),
  cachedOutcome: () => undefined,
} as unknown as Scanner;

const histories: SchemaHistory[] = [];
function createHistory(): SchemaHistory {
  const history = new SchemaHistory({ host: {} as MapHost, scanner, registry, log: { info() {}, error() {} }, refreshDelayMs: 0 });
  histories.push(history);
  return history;
}

const ended = (panel: FakePanel, walks: number) => vi.waitFor(() => expect(panel.kinds().filter((k) => k === 'end')).toHaveLength(walks), { timeout: 10_000 });
const load = (history: SchemaHistory, panel: FakePanel) => history.handle({ type: 'history', request: { kind: 'load' } }, panel.asPanel);
const probe = (history: SchemaHistory, panel: FakePanel) => history.handle({ type: 'history', request: { kind: 'probe' } }, panel.asPanel);

beforeEach(() => {
  fake.reset();
  fake.setFolders([ROOT]);
  for (const [rel, text] of Object.entries(COMMITS.c2)) fake.state.files.set(`${ROOT}/${rel}`, enc.encode(text));
  vi.mocked(nodeExtensionHost).mockReturnValue(true);
  vi.mocked(MapPanel.show).mockReset();
});

afterEach(() => {
  for (const h of histories.splice(0)) h.dispose();
});

describe('schema history parse cache', () => {
  it('is reused while nothing changes', async () => {
    const calls = fakeGit();
    const history = createHistory();
    const panel = new FakePanel();
    load(history, panel);
    await ended(panel, 1);
    expect(panel.lastTimeline()).toEqual(['c2{A,B,t}', 'c1{A,t}']);
    const reads = calls.buffer;
    expect(reads).toBeGreaterThan(0);
    load(history, panel);
    await ended(panel, 2);
    expect(calls.buffer).toBe(reads);
    expect(panel.lastTimeline()).toEqual(['c2{A,B,t}', 'c1{A,t}']);
  });

  it('is dropped when a scan setting changes, and an open timeline is read again with the new settings', async () => {
    const calls = fakeGit();
    const history = createHistory();
    const panel = new FakePanel();
    load(history, panel);
    await ended(panel, 1);
    expect(panel.lastTimeline()).toEqual(['c2{A,B,t}', 'c1{A,t}']);
    const reads = calls.buffer;

    // No Prisma any more: neither the commit that added B nor model A may remain in the timeline.
    fake.setSetting('dbnext.disabledSources', ['prisma']);
    await ended(panel, 2);
    expect(calls.buffer).toBeGreaterThan(reads);
    expect(panel.lastTimeline()).toEqual(['c1{t}']);
    expect(panel.kinds().filter((k) => k === 'start')).toHaveLength(2);
  });

  it('ignores settings that do not affect parsing', async () => {
    fakeGit();
    const history = createHistory();
    const panel = new FakePanel();
    load(history, panel);
    await ended(panel, 1);
    fake.setSetting('dbnext.statusBar', false);
    fake.setSetting('dbnext.history.maxCommits', 5);
    await new Promise((r) => setTimeout(r, 50));
    expect(panel.kinds().filter((k) => k === 'start')).toHaveLength(1);
  });

  it('is dropped when the workspace folders change, without reading git by itself', async () => {
    const calls = fakeGit();
    const history = createHistory();
    const panel = new FakePanel();
    load(history, panel);
    await ended(panel, 1);
    const reads = calls.buffer;

    fake.setFolders([ROOT, '/other']);
    await new Promise((r) => setTimeout(r, 50));
    expect(panel.kinds().filter((k) => k === 'start')).toHaveLength(1);
    expect(calls.buffer).toBe(reads);

    load(history, panel);
    await ended(panel, 2);
    expect(calls.buffer).toBeGreaterThan(reads);
  });

  it('does not refresh a timeline whose DB Map was closed', async () => {
    fakeGit();
    const history = createHistory();
    const panel = new FakePanel();
    load(history, panel);
    await ended(panel, 1);
    panel.isDisposed = true;
    const sent = panel.sent.length;
    fake.setSetting('dbnext.exclude', ['**/legacy/**']);
    await new Promise((r) => setTimeout(r, 50));
    expect(panel.sent).toHaveLength(sent);
  });
});

describe('Show Schema History before the DB Map has loaded', () => {
  it('opens the timeline when that DB Map loads', async () => {
    const calls = fakeGit();
    const history = createHistory();
    const panel = new FakePanel();
    vi.mocked(MapPanel.show).mockReturnValue(panel.asPanel);
    history.show();
    expect(calls.getAPI).toBe(0);
    probe(history, panel);
    expect(panel.kinds().slice(0, 2)).toEqual(['availability', 'open']);
    await ended(panel, 1);
    expect(calls.getAPI).toBeGreaterThan(0);
  });

  it('does not open the timeline, or read git, in a later DB Map when that one was closed first', async () => {
    const calls = fakeGit();
    const history = createHistory();
    const closed = new FakePanel();
    vi.mocked(MapPanel.show).mockReturnValue(closed.asPanel);
    history.show();
    closed.isDisposed = true; // closed before its webview probed

    const next = new FakePanel(); // opened later, e.g. with "DBNext: Open DB Map"
    probe(history, next);
    await new Promise((r) => setTimeout(r, 50));
    expect(next.kinds()).toEqual(['availability']);
    expect(calls.getAPI).toBe(0);

    // A webview reload of the same new panel must not open it either.
    probe(history, next);
    expect(next.kinds()).toEqual(['availability', 'availability']);
  });

  it('opens the timeline right away when the DB Map is already loaded', async () => {
    fakeGit();
    const history = createHistory();
    const panel = new FakePanel();
    probe(history, panel);
    vi.mocked(MapPanel.show).mockReturnValue(panel.asPanel);
    history.show();
    expect(panel.kinds().slice(0, 2)).toEqual(['availability', 'open']);
    await ended(panel, 1);
  });
});

describe('where the history is available', () => {
  it('is available in a remote window opened in a browser: the extension host is Node', () => {
    fakeGit();
    fake.env.uiKind = fake.UIKind.Web;
    try {
      expect(historyAvailable()).toBe(true);
    } finally {
      fake.env.uiKind = fake.UIKind.Desktop;
    }
  });

  it('hides itself in the browser extension host (vscode.dev, github.dev)', async () => {
    const calls = fakeGit();
    vi.mocked(nodeExtensionHost).mockReturnValue(false);
    expect(historyAvailable()).toBe(false);
    const history = createHistory();
    const panel = new FakePanel();
    vi.mocked(MapPanel.show).mockReturnValue(panel.asPanel);
    probe(history, panel);
    expect(panel.events()).toEqual([{ kind: 'availability', available: false }]);
    history.show();
    expect(fake.state.messages).toHaveLength(1);
    expect(fake.state.messages[0]).toMatch(/desktop VS Code or a remote window/);
    expect(MapPanel.show).not.toHaveBeenCalled();
    await expect(getGit()).rejects.toThrow(/cannot run git/);
    expect(calls.getAPI).toBe(0);
  });

  it('is not available in Restricted Mode, and git is not started there', async () => {
    const calls = fakeGit();
    fake.state.trusted = false;
    expect(historyAvailable()).toBe(false);
    await expect(getGit()).rejects.toThrow(/trusted workspace/);
    expect(calls.getAPI).toBe(0);
  });

  it('needs the built-in Git extension', () => {
    expect(historyAvailable()).toBe(false);
  });

  it('sets the context keys used by the package.json when clauses', () => {
    const d = registerHostContext();
    expect(fake.state.contextKeys.get('dbnext.nodeHost')).toBe(true);
    expect(fake.state.contextKeys.get('dbnext.gitAvailable')).toBe(false);
    d.dispose();
    fakeGit();
    vi.mocked(nodeExtensionHost).mockReturnValue(false);
    registerHostContext().dispose();
    expect(fake.state.contextKeys.get('dbnext.nodeHost')).toBe(false);
    expect(fake.state.contextKeys.get('dbnext.gitAvailable')).toBe(false);
  });
});
