/**
 * `dbnext mcp [dir]`: Model Context Protocol server on stdio, so AI coding agents (Claude Code,
 * Cursor, VS Code Copilot, Windsurf…) can ask for the project's database map. Node only.
 *
 * stdout carries protocol messages only (one JSON-RPC message per line); diagnostics go to stderr.
 * The project is scanned at startup, again when schema files change (debounced) and on the
 * `rescan` tool. Nothing is sent over the network: the client talks to this process over stdio.
 */

import { readFileSync, readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { format } from 'node:util';
import { version } from '../../package.json';
import { summaryText } from '../core/format';
import type { RuleId, RuleLevel } from '../core/lint';
import { LineSplitter, McpServer } from '../core/mcpProtocol';
import type { SchemaModel } from '../core/model';
import { NOTES_PATH, emptyNotes, parseNotes, type Notes } from '../core/notes';
import { DEFAULT_EXCLUDES, globToRegExp, includePatterns } from '../core/scan';
import { registry } from '../parsers';
import { workspaceRules } from './lint';

export const MCP_USAGE = `Usage: dbnext mcp [dir] [--no-watch]

Starts a Model Context Protocol server on stdio for AI coding agents. It maps the
databases of <dir> (default: the current directory) and answers schema questions.

  --no-watch    Do not rescan when files change (the rescan tool still works)
  --help, -h    Show this help

Claude Code:  claude mcp add dbnext -- node /path/to/dist/cli.js mcp /path/to/project
`;

const DEBOUNCE_MS = 500;
const IGNORED_DIRS = new Set(['.git', 'node_modules']);
/** Cap for the per-directory watcher fallback (Linux and others without native recursive watching). */
const MAX_WATCHED_DIRS = 4000;

function log(message: string): void {
  process.stderr.write(`[dbnext mcp] ${message}\n`);
}

function loadNotes(root: string): Notes {
  try {
    return parseNotes(readFileSync(join(root, ...NOTES_PATH.split('/')), 'utf8'));
  } catch {
    return emptyNotes();
  }
}

function entityIds(model: SchemaModel): string {
  return model.entities.map((e) => e.id).join('\n');
}

/** Paths whose change can alter the model: schema candidates, the notes file, and directories (moved / deleted folders). */
export function schemaPathFilter(): (rel: string) => boolean {
  const include = globToRegExp(includePatterns(registry));
  const exclude = globToRegExp(DEFAULT_EXCLUDES);
  return (rel) => {
    const path = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    const segments = path.split('/');
    if (segments.some((s) => IGNORED_DIRS.has(s))) return false;
    if (path === NOTES_PATH) return true;
    if (exclude.test(path)) return false;
    return include.test(path) || !segments[segments.length - 1].includes('.');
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
function watchTree(root: string, onPath: (rel: string | undefined) => void): TreeWatcher {
  if (process.platform === 'win32' || process.platform === 'darwin') {
    try {
      const w = watch(root, { recursive: true }, (_event, file) => onPath(file ? String(file) : undefined));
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
        const w = watch(rel ? join(root, rel) : root, (_event, file) => onPath(file ? (rel ? `${rel}/${String(file)}` : String(file)) : undefined));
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
 * Runs the server until stdin closes. `scan` is the CLI's directory scanner (injected so this
 * module does not import cli.ts, whose top level runs the command line).
 */
export function runMcp(argv: string[], scan: (root: string) => SchemaModel): Promise<number> {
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

  const server = new McpServer({
    name: 'dbnext',
    version,
    workspace: basename(root),
    log,
    send: (message) => {
      if (!closed) process.stdout.write(`${message}\n`);
    },
    host: {
      model: () => model ?? doScan('initial scan'),
      notes: () => notes,
      rescan: () => doScan('rescan requested'),
      lintRules: () => lintRules,
    },
  });

  function doScan(reason: string): SchemaModel {
    const before = model;
    notes = loadNotes(root);
    lintRules = workspaceRules(root);
    const next = scan(root);
    model = next;
    const files = next.stats.filesParsed;
    log(`${reason}: ${next.entities.length ? summaryText(next) : 'no schema found'} (${files} schema ${files === 1 ? 'file' : 'files'}, ${next.stats.durationMs} ms)`);
    if (before && entityIds(before) !== entityIds(next)) server.notify('notifications/resources/list_changed');
    watcher?.sync();
    return next;
  }

  const relevant = schemaPathFilter();
  const onPath = (rel: string | undefined) => {
    if (closed || (rel !== undefined && !relevant(rel))) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      try {
        doScan(`change in ${rel ?? 'the project'}`);
      } catch (e) {
        log(`rescan failed: ${e instanceof Error ? e.message : String(e)}`);
      }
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
      void queue.then(() => {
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
      if (model || closed) return;
      try {
        doScan('initial scan');
      } catch (e) {
        log(`scan failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
  });
}
