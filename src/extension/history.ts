import * as vscode from 'vscode';
import {
  buildHistory,
  modelFromFiles,
  OutcomeCache,
  type FileState,
  type HistoryGit,
  type HistoryOptions,
  type HistoryState,
  type PathChange,
} from '../core/history';
import { compactModel, firstLine, type HistoryCommit, type HistoryEvent } from '../core/historyTypes';
import type { SourceKind } from '../core/model';
import { decodeText, globToRegExp, includePatterns, parseFile, type ParserRegistry } from '../core/scan';
import { readConfig, type DbNextConfig } from './config';
import { getGit, pickRepository, relativeToRepo, type GitApi, type GitChange, type GitCommit, type GitRepository } from './gitRef';
import type { Log } from './log';
import { MapPanel, type MapHost } from './mapPanel';
import { excludeMatcher, type Scanner } from './scanner';

/** `Status` values of the git extension API that mean "not in the older version". */
const STATUS_INDEX_ADDED = 1;
const STATUS_INDEX_RENAMED = 3;
const STATUS_UNTRACKED = 7;
const STATUS_INTENT_TO_ADD = 9;

const PROGRESS_INTERVAL_MS = 150;
const CHANGE_CACHE_LIMIT = 5000;

export interface SchemaHistoryDeps {
  host: MapHost;
  scanner: Scanner;
  registry: ParserRegistry;
  log: Log;
}

/** `dbnext.history.maxCommits`: how many schema-changing commits the timeline shows (2-200, default 30). */
export function readMaxCommits(): number {
  const value = vscode.workspace.getConfiguration('dbnext.history').get<number>('maxCommits', 30);
  return Number.isFinite(value) ? Math.max(2, Math.min(200, Math.floor(value))) : 30;
}

/**
 * Git history needs the desktop host, the built-in Git extension and a trusted workspace (git runs
 * repository hooks and config); elsewhere the feature hides itself.
 */
export function historyAvailable(): boolean {
  return vscode.env.uiKind !== vscode.UIKind.Web && vscode.workspace.isTrusted && !!vscode.extensions.getExtension('vscode.git');
}

function toMillis(date: unknown): number | undefined {
  const ms = date instanceof Date ? date.getTime() : typeof date === 'string' || typeof date === 'number' ? new Date(date).getTime() : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

function toCommit(c: GitCommit): HistoryCommit {
  return { hash: c.hash, message: firstLine(c.message ?? ''), parents: [...(c.parents ?? [])], authorName: c.authorName, authorDate: toMillis(c.authorDate) };
}

/** Converts git extension changes to repository-relative path changes. */
function toPathChanges(repo: GitRepository, changes: readonly GitChange[], workingTree: boolean): PathChange[] {
  const out: PathChange[] = [];
  for (const c of changes) {
    const path = relativeToRepo(repo, c.uri);
    if (path === undefined) continue;
    if (c.status === STATUS_INDEX_RENAMED) {
      const oldPath = relativeToRepo(repo, c.originalUri);
      if (oldPath !== undefined && oldPath !== path) {
        out.push({ kind: 'renamed', path, oldPath });
        continue;
      }
    }
    const added = c.status === STATUS_INDEX_ADDED || (workingTree && (c.status === STATUS_UNTRACKED || c.status === STATUS_INTENT_TO_ADD));
    out.push({ kind: added ? 'added' : 'modified', path });
  }
  return out;
}

/**
 * `DBNext: Show Schema History`: reads the schema at the last commits that changed it and streams
 * the snapshots to the DB Map's timeline. Read-only and local: blobs and diffs come from the
 * built-in Git extension; nothing is fetched. Parse results and commit diffs are cached for the
 * session (commits never change), so reopening the history after a new commit is quick.
 */
export class SchemaHistory implements vscode.Disposable {
  private readonly outcomes = new OutcomeCache();
  private readonly changeCache = new Map<string, PathChange[]>();
  private cts: vscode.CancellationTokenSource | undefined;
  private runId = 0;
  /** The panel whose webview last asked whether history is available (its timeline exists). */
  private probed: MapPanel | undefined;
  private openWhenReady = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly deps: SchemaHistoryDeps) {
    this.disposables.push(vscode.workspace.onDidGrantWorkspaceTrust(() => this.sendAvailability()));
  }

  dispose(): void {
    this.cts?.cancel();
    for (const d of this.disposables.splice(0)) d.dispose();
  }

  /** The command: opens the DB Map with the timeline and (re)reads the history. */
  show(): void {
    if (!historyAvailable()) {
      void vscode.window.showInformationMessage(
        vscode.env.uiKind === vscode.UIKind.Web
          ? 'DBNext: the schema history needs the desktop version of VS Code.'
          : !vscode.workspace.isTrusted
            ? 'DBNext: the schema history reads git history, which is only available in a trusted workspace.'
            : 'DBNext: the schema history needs the built-in Git extension.',
      );
      return;
    }
    const panel = MapPanel.show(this.deps.host);
    if (this.probed === panel && !panel.isDisposed) {
      panel.send({ type: 'history', event: { kind: 'open' } });
      void this.run(panel);
    } else {
      this.openWhenReady = true; // the webview probes as soon as it has loaded
    }
  }

  /** Webview → host `history` messages (unvalidated). */
  handle(message: { type?: unknown; [key: string]: unknown }, panel: MapPanel): void {
    if (message.type !== 'history') return;
    const request = message.request as { kind?: unknown } | undefined;
    switch (request?.kind) {
      case 'probe': {
        this.probed = panel;
        const available = historyAvailable();
        panel.send({ type: 'history', event: { kind: 'availability', available } });
        if (this.openWhenReady && available) {
          this.openWhenReady = false;
          panel.send({ type: 'history', event: { kind: 'open' } });
          void this.run(panel);
        }
        break;
      }
      case 'load':
        if (historyAvailable()) void this.run(panel);
        break;
      case 'cancel':
        this.cts?.cancel();
        break;
    }
  }

  private sendAvailability(): void {
    const panel = this.probed;
    if (panel && !panel.isDisposed) panel.send({ type: 'history', event: { kind: 'availability', available: historyAvailable() } });
  }

  private async run(panel: MapPanel): Promise<void> {
    const runId = ++this.runId;
    this.cts?.cancel();
    const cts = new vscode.CancellationTokenSource();
    this.cts = cts;
    const send = (event: HistoryEvent) => {
      if (this.runId === runId && !panel.isDisposed) panel.send({ type: 'history', event });
    };
    const started = Date.now();
    try {
      const repo = await this.repository(await getGit());
      if (!repo) {
        send({ kind: 'end', status: 'cancelled', walked: 0, found: 0, complete: false, message: 'No repository selected.' });
        return;
      }
      if (!repo.diffBetween) throw new Error("this version of VS Code's Git extension cannot compare commits");
      const head = repo.state?.HEAD?.commit ?? (await repo.log({ maxEntries: 1 }))[0]?.hash;
      if (!head) throw new Error('the repository has no commits yet');
      const maxCommits = readMaxCommits();
      const root = repo.rootUri.path.split('/').filter(Boolean).pop() ?? 'repository';
      send({ kind: 'start', repo: root, branch: repo.state?.HEAD?.name, maxCommits });

      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'DBNext: reading the schema history', cancellable: true },
        async (progress, token) => {
          token.onCancellationRequested(() => cts.cancel());
          let lastPost = 0;
          const result = await this.walk(repo, head, maxCommits, cts.token, () => panel.isDisposed || this.runId !== runId, {
            onSnapshot: (snapshot) => send({ kind: 'snapshot', snapshot: { ...snapshot, model: compactModel(snapshot.model) } }),
            onProgress: (p) => {
              progress.report({ message: `${p.walked} commit${p.walked === 1 ? '' : 's'} read, ${p.found} schema change${p.found === 1 ? '' : 's'} found` });
              const now = Date.now();
              if (p.uncommitted || now - lastPost >= PROGRESS_INTERVAL_MS) {
                lastPost = now;
                send({ kind: 'progress', ...p });
              }
            },
          });
          if (!result) {
            send({ kind: 'end', status: 'cancelled', walked: 0, found: 0, complete: false });
            return;
          }
          const found = result.snapshots.length;
          send({ kind: 'end', status: result.cancelled ? 'cancelled' : 'done', walked: result.walked, found, complete: result.complete });
          this.deps.log.info(
            `Schema history: ${found} schema change${found === 1 ? '' : 's'} in ${result.walked} commits of ${root}` +
              `${result.cancelled ? ' (stopped)' : ''} in ${Date.now() - started} ms.`,
          );
        },
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.deps.log.error('Reading the schema history failed', e);
      send({ kind: 'end', status: 'error', walked: 0, found: 0, complete: false, message: `Could not read the git history: ${message}.` });
    } finally {
      if (this.cts === cts) this.cts = undefined;
      cts.dispose();
    }
  }

  /** The repository to read: the only one, or the user's pick. Waits briefly for Git to discover repositories at startup. */
  private async repository(git: GitApi): Promise<GitRepository | undefined> {
    for (let i = 0; i < 10 && !git.repositories.length; i++) await new Promise((r) => setTimeout(r, 300));
    return pickRepository(git);
  }

  private async walk(
    repo: GitRepository,
    head: string,
    maxCommits: number,
    token: vscode.CancellationToken,
    detached: () => boolean,
    callbacks: Pick<HistoryOptions, 'onSnapshot' | 'onProgress'>,
  ) {
    const config = readConfig();
    const { registry } = this.deps;
    const include = globToRegExp(includePatterns(registry));
    const excluded = excludeMatcher(config);
    const disabled = new Set<SourceKind>(config.disabledSources);
    const uriOf = (path: string) => vscode.Uri.joinPath(repo.rootUri, ...path.split('/'));

    // Repository path → display path (workspace-relative, like the live scan), or null when not a schema candidate.
    const display = new Map<string, string | null>();
    const displayPath = (path: string): string | null => {
      let rel = display.get(path);
      if (rel === undefined) {
        const uri = uriOf(path);
        const inside = !!vscode.workspace.getWorkspaceFolder(uri);
        const local = vscode.workspace.asRelativePath(uri, false);
        rel = inside && include.test(local) && !excluded.test(local) ? vscode.workspace.asRelativePath(uri) : null;
        display.set(path, rel);
      }
      return rel;
    };

    const workingTree = await this.workingTree(repo, config, token);
    if (!workingTree) return undefined;
    const tracked = await repo.diffWith('HEAD').catch(() => [] as GitChange[]);
    const untracked = [...(repo.state?.workingTreeChanges ?? []).filter((c) => c.status === STATUS_UNTRACKED), ...(repo.state?.untrackedChanges ?? [])];

    const git: HistoryGit = {
      log: async (n) => (await repo.log({ maxEntries: n })).map(toCommit),
      commit: repo.getCommit ? async (hash) => toCommit(await repo.getCommit!(hash)) : undefined,
      changes: async (older, newer) => {
        const key = `${older}..${newer}`;
        let list = this.changeCache.get(key);
        if (!list) {
          list = toPathChanges(repo, await repo.diffBetween!(older, newer), false);
          if (this.changeCache.size >= CHANGE_CACHE_LIMIT) this.changeCache.delete(this.changeCache.keys().next().value as string);
          this.changeCache.set(key, list);
        }
        return list;
      },
      // An absolute path works with every version of the Git extension (older ones resolve relative paths against the process cwd).
      read: async (ref, path) => repo.buffer(ref, uriOf(path).fsPath).catch(() => undefined),
    };

    return buildHistory({
      git,
      head,
      workingTree,
      uncommitted: toPathChanges(repo, [...tracked, ...untracked], true),
      wanted: (path) => displayPath(path) !== null,
      parse: (path, text): FileState | undefined => {
        const rel = displayPath(path);
        return rel === null ? undefined : { rel, outcome: parseFile({ path: rel, text }, registry, disabled) };
      },
      build: (files) => modelFromFiles(files, { workspaceName: vscode.workspace.name ?? 'workspace', inferRelations: config.inferRelations }),
      maxCommits,
      maxBytes: config.maxFileSizeKB * 1024,
      cache: this.outcomes,
      isCancelled: () => token.isCancellationRequested || detached(),
      ...callbacks,
    });
  }

  /**
   * Parse outcomes of the working tree, keyed by repository path: taken from the scanner's cache
   * (so this is nearly free after a scan), read from disk only for files the cache does not hold.
   */
  private async workingTree(repo: GitRepository, config: DbNextConfig, token: vscode.CancellationToken): Promise<HistoryState | undefined> {
    const found = await this.deps.scanner.findCandidates(config, token);
    if (!found || token.isCancellationRequested) return undefined;
    const selected = found.candidates.slice(0, config.maxFiles);
    const disabled = new Set<SourceKind>(config.disabledSources);
    const maxBytes = config.maxFileSizeKB * 1024;
    const out = new Map<string, FileState>();
    let next = 0;
    const worker = async () => {
      while (next < selected.length && !token.isCancellationRequested) {
        const c = selected[next++];
        const path = relativeToRepo(repo, c.uri);
        if (path === undefined) continue;
        const cached = this.deps.scanner.cachedOutcome(c.uri);
        let outcome = cached && cached.rel === c.rel ? cached.outcome : undefined;
        if (!outcome) {
          try {
            const bytes = await vscode.workspace.fs.readFile(c.uri);
            const text = bytes.byteLength <= maxBytes ? decodeText(bytes) : undefined;
            if (text === undefined) continue;
            outcome = parseFile({ path: c.rel, text }, this.deps.registry, disabled);
          } catch {
            continue; // deleted since the search
          }
        }
        out.set(path, { rel: c.rel, outcome });
      }
    };
    await Promise.all(Array.from({ length: Math.min(16, selected.length) }, worker));
    return token.isCancellationRequested ? undefined : out;
  }
}
