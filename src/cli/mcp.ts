/**
 * `dbnext mcp [dir]`: Model Context Protocol server on stdio, so AI coding agents (Claude Code,
 * Cursor, VS Code Copilot, Windsurf…) can ask for the project's database map. Node only.
 *
 * stdout carries protocol messages only (one JSON-RPC message per line); diagnostics go to stderr.
 * The project is scanned at startup, again when schema files change (debounced) and on the
 * `rescan` tool. Nothing is sent over the network: the client talks to this process over stdio.
 */

import { lstatSync, readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { format } from 'node:util';
import { version } from '../../package.json';
import { summaryText } from '../core/format';
import type { RuleId, RuleLevel } from '../core/lint';
import { LineSplitter, McpServer } from '../core/mcpProtocol';
import type { SchemaModel } from '../core/model';
import { NOTES_PATH, emptyNotes, parseNotes, type Notes } from '../core/notes';
import { escapeControlChars } from '../core/sanitize';
import { DEFAULT_EXCLUDES, globToRegExp, includePatterns } from '../core/scan';
import { folderAwareGlobs } from '../core/scanSettings';
import { SETTINGS_PATH, isMissing, readProjectText } from './safeRead';
import { registry } from '../parsers';
import { workspaceRules } from './lint';

export const MCP_USAGE = `Usage: dbnext mcp [dir] [--no-watch]

Starts a Model Context Protocol server on stdio for AI coding agents. It maps the
databases of <dir> (default: the current directory) and answers schema questions.

  --no-watch    Do not rescan when files change (the rescan tool still works)
  --no-workspace-settings
                Ignore <dir>/.vscode/settings.json (dbnext.exclude and the other scan settings)
  --help, -h    Show this help

Claude Code:  claude mcp add dbnext -- node /path/to/dist/cli.js mcp /path/to/project
`;

const DEBOUNCE_MS = 500;
/**
 * Never watched: version control, dependencies, and the data folders of database containers
 * (docker compose volumes such as ./pgdata), whose files change constantly and hold no schema.
 */
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'pgdata',
  'pg_wal',
  'pg_xlog',
  'postgres-data',
  'postgres_data',
  'mysql-data',
  'mysql_data',
  'mariadb-data',
  'mariadb_data',
  'mongo-data',
  'mongo_data',
  'mongodb-data',
  'mongodb_data',
  'redis-data',
  'redis_data',
]);
/** Cap for the per-directory watcher fallback (Linux and others without native recursive watching). */
const MAX_WATCHED_DIRS = 4000;
/** After stdin ends, pending requests get this long to finish before a running scan is abandoned. */
const END_GRACE_MS = 10_000;

function log(message: string): void {
  process.stderr.write(`[dbnext mcp] ${escapeControlChars(message)}\n`);
}

function loadNotes(root: string): Notes {
  const { text, skipped } = readProjectText(root, NOTES_PATH);
  if (skipped) log(skipped);
  return text === undefined ? emptyNotes() : parseNotes(text);
}

function entityIds(model: SchemaModel): string {
  return model.entities.map((e) => e.id).join('\n');
}

/** Every file the model was built from (entities, enums, relations, engine evidence, warnings). */
export function modelFiles(model: SchemaModel): Set<string> {
  const files = new Set<string>();
  for (const e of model.entities) for (const f of e.files) files.add(f);
  for (const x of model.enums) if (x.source) files.add(x.source.file);
  for (const r of model.relations) if (r.source) files.add(r.source.file);
  for (const e of model.engines) for (const ev of e.evidence) files.add(ev.file);
  for (const w of model.warnings) if (w.file) files.add(w.file);
  return files;
}

export interface PathFilterOptions {
  /** Project root: other paths are looked at on disk (folders matter, other files do not). Without it every extension-less path counts. */
  root?: string;
  /** Files of the current model, if there is one: a deleted folder matters only when the model used a file in it. */
  files?: () => ReadonlySet<string> | undefined;
}

/**
 * Paths whose change can alter the model: schema candidates, the notes and settings files, folders
 * that appeared or were renamed (`rename` events: they may hold schema files) and deleted folders
 * that held files of the model. Data files without an extension (database WAL segments, lock
 * files…) are not schema changes, nor `change` events of folders (Windows reports those when a file
 * inside is merely read or written; the file's own event follows).
 */
export function schemaPathFilter(options: PathFilterOptions = {}): (rel: string, event?: string) => boolean {
  const include = globToRegExp(includePatterns(registry));
  const exclude = globToRegExp(folderAwareGlobs(DEFAULT_EXCLUDES));
  return (rel, event) => {
    const path = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    const segments = path.split('/');
    if (segments.some((s) => IGNORED_DIRS.has(s))) return false;
    if (path === NOTES_PATH || path === SETTINGS_PATH) return true;
    if (exclude.test(path)) return false;
    if (include.test(path)) return true;
    if (options.root === undefined) return !segments[segments.length - 1].includes('.');
    try {
      return event !== 'change' && lstatSync(join(options.root, path)).isDirectory();
    } catch (e) {
      if (!isMissing(e)) return false;
      const files = options.files?.();
      if (!files) return true;
      const prefix = `${path}/`;
      for (const f of files) if (f.startsWith(prefix)) return true;
      return false;
    }
  };
}

interface TreeWatcher {
  close(): void;
  /** Picks up directories created since the last call (per-directory fallback only). */
  sync(): void;
}

/**
 * Watches `root` recursively. Windows and macOS have native recursive watching; elsewhere Node
 * would walk node_modules too, so directories are watched one by one, skipping ignored folders.
 */
function watchTree(root: string, onPath: (rel: string | undefined, event: string) => void): TreeWatcher {
  if (process.platform === 'win32' || process.platform === 'darwin') {
    try {
      const w = watch(root, { recursive: true }, (event, file) => onPath(file ? String(file) : undefined, event));
      w.on('error', (e) => log(`file watching stopped: ${e.message}`));
      return { close: () => w.close(), sync: () => undefined };
    } catch (e) {
      log(`recursive watching unavailable (${e instanceof Error ? e.message : String(e)}); watching folders one by one`);
    }
  }
  const exclude = globToRegExp(DEFAULT_EXCLUDES);
  const watchers = new Map<string, FSWatcher>();
  const listDirs = (): Set<string> => {
    const dirs = new Set<string>(['']);
    const visit = (rel: string) => {
      let entries;
      try {
        entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of entries) {
        if (!d.isDirectory() || IGNORED_DIRS.has(d.name) || dirs.size >= MAX_WATCHED_DIRS) continue;
        const child = rel ? `${rel}/${d.name}` : d.name;
        if (exclude.test(`${child}/x`)) continue;
        dirs.add(child);
        visit(child);
      }
    };
    visit('');
    return dirs;
  };
  const sync = () => {
    const dirs = listDirs();
    for (const [rel, w] of watchers) {
      if (!dirs.has(rel)) {
        w.close();
        watchers.delete(rel);
      }
    }
    for (const rel of dirs) {
      if (watchers.has(rel)) continue;
      try {
        const w = watch(rel ? join(root, rel) : root, (event, file) => onPath(file ? (rel ? `${rel}/${String(file)}` : String(file)) : undefined, event));
        w.on('error', () => {
          w.close();
          watchers.delete(rel);
        });
        watchers.set(rel, w);
      } catch {
        // Vanished or unreadable folder: skipped until the next sync.
      }
    }
  };
  sync();
  return {
    close: () => {
      for (const w of watchers.values()) w.close();
      watchers.clear();
    },
    sync,
  };
}

/**
 * The CLI's directory scanner (injected so this module does not import cli.ts, whose top level runs
 * the command line): `report` hears about skipped paths, `cancelled` turning true aborts the scan.
 */
export type McpScan = (root: string, report: (message: string) => void, cancelled: () => boolean) => SchemaModel | Promise<SchemaModel>;

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Runs the server until stdin closes. The scan runs in the background (it yields to the event loop),
 * so `initialize` and `ping` are answered at once even in a large project; tool calls wait for it.
 */
export function runMcp(argv: string[], scan: McpScan): Promise<number> {
  let dir: string | undefined;
  let watchFiles = true;
  for (const a of argv) {
    if (a === '--help' || a === '-h') {
      process.stdout.write(MCP_USAGE);
      return Promise.resolve(0);
    } else if (a === '--no-watch') {
      watchFiles = false;
    } else if (a.startsWith('-')) {
      process.stderr.write(`dbnext mcp: unknown option '${a}'\n\n${MCP_USAGE}`);
      return Promise.resolve(1);
    } else if (dir === undefined) {
      dir = a;
    } else {
      process.stderr.write(`dbnext mcp: unexpected argument '${a}'\n`);
      return Promise.resolve(1);
    }
  }
  const root = resolve(dir ?? process.cwd());
  try {
    if (!statSync(root).isDirectory()) throw new Error('not a directory');
  } catch {
    process.stderr.write(`dbnext mcp: cannot read directory '${dir ?? root}'\n`);
    return Promise.resolve(1);
  }

  // Parsers never print, but a stray console.log would corrupt the protocol stream on stdout.
  console.log = console.info = console.debug = (...args: unknown[]) => void process.stderr.write(`${format(...args)}\n`);

  let model: SchemaModel | undefined;
  let notes: Notes = emptyNotes();
  let lintRules: Partial<Record<RuleId, RuleLevel>> = {};
  let watcher: TreeWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  /** Scans never overlap: one runs, and at most one more waits for it (requests during a scan share it). */
  let running: Promise<SchemaModel> | undefined;
  let queued: Promise<SchemaModel> | undefined;

  const server = new McpServer({
    name: 'dbnext',
    version,
    workspace: basename(root),
    log,
    send: (message) => {
      if (!closed) process.stdout.write(`${message}\n`);
    },
    host: {
      model: () => model ?? running ?? doScan('initial scan'),
      notes: () => notes,
      rescan: () => doScan('rescan requested'),
      lintRules: () => lintRules,
    },
  });

  function doScan(reason: string): Promise<SchemaModel> {
    if (queued) return queued;
    if (!running) return startScan(reason);
    const next = running.catch(() => undefined).then(() => {
      queued = undefined;
      return startScan(reason);
    });
    queued = next;
    return next;
  }

  function startScan(reason: string): Promise<SchemaModel> {
    const run = scanOnce(reason);
    running = run;
    const clear = () => {
      if (running === run) running = undefined;
    };
    run.then(clear, clear);
    return run;
  }

  async function scanOnce(reason: string): Promise<SchemaModel> {
    if (closed) throw new Error('the server is shutting down');
    const before = model;
    notes = loadNotes(root);
    lintRules = workspaceRules(root);
    const next = await scan(root, log, () => closed);
    model = next;
    const files = next.stats.filesParsed;
    log(`${reason}: ${next.entities.length ? summaryText(next) : 'no schema found'} (${files} schema ${files === 1 ? 'file' : 'files'}, ${next.stats.durationMs} ms)`);
    if (before && entityIds(before) !== entityIds(next)) server.notify('notifications/resources/list_changed');
    watcher?.sync();
    return next;
  }

  let known: { model: SchemaModel; files: Set<string> } | undefined;
  const relevant = schemaPathFilter({
    root,
    files: () => {
      if (!model) return undefined;
      if (known?.model !== model) known = { model, files: modelFiles(model) };
      return known.files;
    },
  });
  const onPath = (rel: string | undefined, event?: string) => {
    if (closed || (rel !== undefined && !relevant(rel, event))) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      doScan(`change in ${rel ?? 'the project'}`).catch((e: unknown) => {
        if (!closed) log(`rescan failed: ${messageOf(e)}`);
      });
    }, DEBOUNCE_MS);
  };

  const stop = () => {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    watcher?.close();
    watcher = undefined;
  };

  return new Promise<number>((done) => {
    const splitter = new LineSplitter();
    let queue = Promise.resolve();
    // Messages are handled one at a time so responses keep the order of the requests.
    const enqueue = (lines: string[]) => {
      for (const line of lines) queue = queue.then(() => server.handleLine(line));
    };
    process.stdout.on('error', () => {
      // The client went away (EPIPE): nothing left to answer.
      stop();
      process.stdin.destroy();
      done(0);
    });
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => enqueue(splitter.push(chunk)));
    process.stdin.on('end', () => {
      enqueue(splitter.end());
      // Requests already received are answered; a scan still running after the grace period is
      // abandoned (closed makes it stop at its next step) so the process never outlives its client.
      const grace = setTimeout(() => {
        closed = true;
      }, END_GRACE_MS);
      void queue.then(() => {
        clearTimeout(grace);
        stop();
        done(0);
      });
    });
    log(`serving ${root} (DBNext ${version}, protocol over stdio)`);
    if (watchFiles) {
      try {
        watcher = watchTree(root, onPath);
      } catch (e) {
        log(`file watching unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // Scan right away, after the event loop has had a chance to read a pending `initialize`.
    setImmediate(() => {
      if (model || running || closed) return;
      doScan('initial scan').catch((e: unknown) => {
        if (!closed) log(`scan failed: ${messageOf(e)}`);
      });
    });
  });
}
