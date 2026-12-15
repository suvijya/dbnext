/**
 * `dbnext` command line: scans a directory for database schemas (same parsers and defaults as the
 * extension) and prints / writes the result. Node only; never imported by the extension bundles.
 *
 *   dbnext scan <dir> [--format md|mermaid|dbml|plantuml|json|html] [--source-link-base URL] [--out file]
 *   dbnext mcp [dir]   (Model Context Protocol server on stdio, see mcp.ts)
 *   dbnext lint <dir> …   (Schema Doctor, see lint.ts)
 *   dbnext seed <dir> …   (sample data, see seed.ts)
 *   dbnext generate <target> <dir> …   (Prisma, Drizzle, SQLAlchemy…, see generate.ts)
 *   dbnext sql <dir> [--dialect …] [--out file]                      (src/cli/sql.ts)
 *   dbnext diff <dirA> <dirB> [--format md|sql|json] [--exit-code]   (src/cli/diff.ts)
 */

import { mkdirSync, readdirSync, statSync, writeFileSync, type Dirent } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { toMarkdown, toMermaid } from '../core/export';
import { toDbml, toPlantUml } from '../core/exportDiagrams';
import { normalizeSourceLinkBase } from '../core/htmlExport';
import type { EngineHint, FileResult, ScanWarning, SchemaModel, SourceKind } from '../core/model';
import { buildModel } from '../core/resolve';
import { CONTROL_CHAR, escapeControlChars } from '../core/sanitize';
import { DEFAULT_EXCLUDES, decodeText, expandBraces, globToRegExp, includePatterns, parseFile, pathPriority } from '../core/scan';
import { enabledGlobs, folderAwareGlobs, scanSettings } from '../core/scanSettings';
import { registry } from '../parsers';
import { MissingBundleError, renderInteractiveHtml } from './html';
import { runMcp } from './mcp';
import { disableWorkspaceSettings, readWorkspaceSettings, runLint } from './lint';
import { UnsafeFileError, isMissing, readFailure, readRegularFile } from './safeRead';
import { seedCommand } from './seed';
import { generateCommand } from './generate';
import { diffCommand } from './diff';
import { sqlCommand } from './sql';

const FORMATS = ['md', 'mermaid', 'dbml', 'plantuml', 'json', 'html'] as const;
type Format = (typeof FORMATS)[number];

const SKIP_DIRS = new Set(['.git', 'node_modules']);
const NO_WORKSPACE_SETTINGS = '--no-workspace-settings';
const USAGE = `Usage: dbnext scan <dir> [--format md|mermaid|dbml|plantuml|json|html] [--out file]
       dbnext mcp [dir]    MCP server on stdio for AI coding agents (dbnext mcp --help)
       dbnext lint <dir> [--format text|json|sarif] [--fail-on error|warning|info|never] [--out file]
       dbnext seed <dir> [--rows n] [--seed n] [--dialect d] [--format sql|json] [--out file]  (see dbnext seed --help)
       dbnext generate <target> <dir> [--out file]   (dbnext generate --help lists targets)
       dbnext sql <dir> [--dialect postgresql|mysql|sqlite|sqlserver] [--out file]
       dbnext diff <dirA> <dirB> [--format md|sql|json] [--dialect …] [--exit-code] [--out file]

  --format, -f  Output format (default: md); html is a self-contained interactive map
  --out, -o     Write to a file instead of stdout
  --source-link-base URL
                html: link "Go to definition" to URL/<file>#L<line>
                (e.g. https://github.com/org/repo/blob/main)
  --help, -h    Show this help

Every command applies the scan settings of <dir>/.vscode/settings.json like the extension does
(dbnext.exclude, dbnext.disabledSources, dbnext.inferRelations, dbnext.maxFiles,
dbnext.maxFileSizeKB, files.exclude) and lint uses its dbnext.lint.rules; add
${NO_WORKSPACE_SETTINGS} to any command to ignore that file.
`;

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}

/**
 * Folders that an exclude glob ending in `/**` removes entirely (`**∕dist/**` matches `a/dist`):
 * the walk does not descend into them (build output, virtual environments, excluded folders).
 */
function prunedFolders(patterns: readonly string[]): RegExp {
  return globToRegExp(patterns.flatMap((p) => expandBraces(p.trim())).filter((p) => p.endsWith('/**')).map((p) => p.slice(0, -3)));
}

/**
 * Collects the files below `root` (sorted relative paths), yielding after each folder. A folder
 * that cannot be listed (EACCES, e.g. a database volume owned by another user) is reported and
 * skipped: only the root itself is fatal. Symbolic links and special files are never followed or
 * listed, nor folders whose names contain control characters.
 */
function* walk(root: string, pruned: RegExp, files: string[], problem: (w: ScanWarning) => void): Generator<void, void> {
  const pending = [''];
  while (pending.length) {
    const rel = pending.pop() as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true });
    } catch (e) {
      if (!rel) throw e;
      if (!isMissing(e)) problem({ file: rel, message: `Skipped: this folder cannot be read (${readFailure(e)}).` });
      continue;
    }
    for (const d of entries) {
      const path = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name) || pruned.test(path)) continue;
        if (CONTROL_CHAR.test(d.name)) problem({ message: `Skipped the folder "${escapeControlChars(path)}": control characters in its name.` });
        else pending.push(path);
      } else if (d.isFile()) {
        files.push(path);
      }
    }
    yield;
  }
  files.sort();
}

/** Scan settings of `root` from its `.vscode/settings.json` (validated like the extension's, see core/scanSettings.ts). */
function settingsOf(root: string, problem: (w: ScanWarning) => void) {
  const raw = readWorkspaceSettings(root, (message) => problem({ message: `${message}; scanned with the default settings.` }));
  const settings = scanSettings((key) => raw[`dbnext.${key}`]);
  return { ...settings, exclude: [...settings.exclude, ...enabledGlobs(raw['files.exclude'])] };
}

/**
 * The scan as steps (one per folder listed and per file read): `scanDirectory` runs them in one
 * go, `scanDirectoryAsync` yields to the event loop in between. Mirrors the extension's scanner
 * (src/extension/scanner.ts): same globs and settings, the most relevant files when there are more
 * than `dbnext.maxFiles`, a warning for skipped large schema files. Nothing in the folder aborts
 * it: unreadable folders and files, symbolic links and special files are skipped with a warning,
 * which `report` also hears (the CLI prints it on stderr).
 */
function* scanSteps(root: string, name: string, report?: (message: string) => void): Generator<void, SchemaModel> {
  const started = Date.now();
  const warnings: ScanWarning[] = [];
  const problem = (w: ScanWarning) => {
    warnings.push(w);
    report?.(escapeControlChars(w.file ? `${w.file}: ${w.message}` : w.message));
  };
  const settings = settingsOf(root, problem);
  const excludeGlobs = folderAwareGlobs([...DEFAULT_EXCLUDES, ...settings.exclude]);
  const include = globToRegExp(includePatterns(registry));
  const exclude = globToRegExp(excludeGlobs);
  const files: string[] = [];
  yield* walk(root, prunedFolders(excludeGlobs), files, problem);
  const candidates = files.filter((p) => include.test(p) && !exclude.test(p));
  let selected = candidates;
  const truncated = candidates.length > settings.maxFiles;
  if (truncated) {
    const priority = new Map(candidates.map((p) => [p, pathPriority(p)]));
    const rank = (p: string) => priority.get(p) ?? 0;
    const keep = new Set([...candidates].sort((a, b) => rank(b) - rank(a) || (a < b ? -1 : a > b ? 1 : 0)).slice(0, settings.maxFiles));
    selected = candidates.filter((p) => keep.has(p));
    warnings.push({
      message: `The project has more than ${settings.maxFiles} candidate files; only the ${settings.maxFiles} most relevant were scanned. Raise "dbnext.maxFiles" to scan more.`,
    });
  }
  const disabled = new Set<SourceKind>(settings.disabledSources);
  const maxBytes = settings.maxFileSizeKB * 1024;
  const results: FileResult[] = [];
  const engineHints: { file: string; hint: EngineHint }[] = [];
  let filesRead = 0;
  let filesParsed = 0;
  for (const rel of selected) {
    // Such a name could carry terminal escape sequences into every output that prints file paths.
    if (CONTROL_CHAR.test(rel)) {
      problem({ message: `Skipped "${escapeControlChars(rel)}": control characters in the file name.` });
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = readRegularFile(join(root, rel), maxBytes);
    } catch (e) {
      if (e instanceof UnsafeFileError && e.reason === 'too-large') {
        if (pathPriority(rel) > 0) {
          warnings.push({
            file: rel,
            message: `Skipped: larger than the ${settings.maxFileSizeKB} KB limit (${formatSize(e.size ?? 0)}). Raise "dbnext.maxFileSizeKB" to include it.`,
          });
        }
      } else if (!isMissing(e)) {
        problem({ file: rel, message: `Skipped: ${readFailure(e)}.` });
      }
      continue;
    }
    const text = decodeText(bytes);
    if (text !== undefined) {
      filesRead++;
      const o = parseFile({ path: rel, text }, registry, disabled);
      if (o.results.length) filesParsed++;
      results.push(...o.results);
      for (const hint of o.hints) engineHints.push({ file: rel, hint });
      for (const message of o.errors) warnings.push({ file: rel, message });
    }
    yield;
  }
  return buildModel({
    workspaceName: name,
    results,
    engineHints,
    warnings,
    inferRelations: settings.inferRelations,
    now: new Date(),
    stats: { filesFound: candidates.length, filesRead, filesParsed, durationMs: Date.now() - started, truncated },
  });
}

/** Scans `root` like the extension; `report` hears about skipped paths (unreadable, unsafe). */
export function scanDirectory(root: string, report?: (message: string) => void): SchemaModel {
  const steps = scanSteps(root, basename(root), report);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Thrown by `scanDirectoryAsync` once `cancelled()` returns true. */
export class ScanCancelled extends Error {}

/**
 * `scanDirectory` for the MCP server: yields to the event loop every few milliseconds, so
 * `initialize`, `ping` and the end of stdin are handled while a large project is being scanned.
 */
export async function scanDirectoryAsync(root: string, report?: (message: string) => void, cancelled: () => boolean = () => false): Promise<SchemaModel> {
  const steps = scanSteps(root, basename(root), report);
  let last = Date.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (Date.now() - last >= 15) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (cancelled()) throw new ScanCancelled('scan cancelled');
      last = Date.now();
    }
  }
}

export function render(model: SchemaModel, format: Format, options: { sourceLinkBase?: string; root?: string; warn?: (message: string) => void } = {}): string {
  switch (format) {
    case 'html':
      return renderInteractiveHtml(model, options);
    case 'md':
      return toMarkdown(model, { generatorUrl: 'https://github.com/suvijya/dbnext' });
    case 'mermaid':
      return `${toMermaid(model)}\n`;
    case 'dbml':
      return toDbml(model);
    case 'plantuml':
      return toPlantUml(model);
    case 'json':
      return `${JSON.stringify(model, null, 2)}\n`;
  }
}

/** Returns the exit code; long-running subcommands (mcp) return a promise of it. */
export function main(argv: string[]): number | Promise<number> {
  // Accepted anywhere on the command line, by every command.
  const args = argv.filter((a) => a !== NO_WORKSPACE_SETTINGS);
  if (args.length !== argv.length) disableWorkspaceSettings();
  const cmd = args.shift();
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(USAGE);
    return cmd ? 0 : 1;
  }
  if (cmd === 'mcp') return runMcp(args, scanDirectoryAsync);
  // Skipped paths are reported on stderr; stdout carries only the command's output.
  const scan = (root: string) => scanDirectory(root, (message) => process.stderr.write(`dbnext: warning: ${message}\n`));
  if (cmd === 'lint') return runLint(args, scan);
  if (cmd === 'seed') return seedCommand(args, scan);
  if (cmd === 'generate') return generateCommand(args, scan);
  if (cmd === 'sql') return sqlCommand(args, scan);
  if (cmd === 'diff') return diffCommand(args, scan);
  if (cmd !== 'scan') {
    process.stderr.write(`dbnext: unknown command '${cmd}'\n\n${USAGE}`);
    return 1;
  }
  let dir: string | undefined;
  let format: Format = 'md';
  let out: string | undefined;
  let sourceLinkBase: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') {
      process.stdout.write(USAGE);
      return 0;
    } else if (a === '--format' || a === '-f' || a.startsWith('--format=')) {
      const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
      if (!v || !(FORMATS as readonly string[]).includes(v)) {
        process.stderr.write(`dbnext: --format must be one of ${FORMATS.join(', ')}\n`);
        return 1;
      }
      format = v as Format;
    } else if (a === '--out' || a === '-o' || a.startsWith('--out=')) {
      out = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
      if (!out) {
        process.stderr.write('dbnext: --out needs a file path\n');
        return 1;
      }
    } else if (a === '--source-link-base' || a.startsWith('--source-link-base=')) {
      const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
      sourceLinkBase = normalizeSourceLinkBase(v);
      if (!sourceLinkBase) {
        process.stderr.write('dbnext: --source-link-base must be an http(s) URL without ? or #, e.g. https://github.com/org/repo/blob/main\n');
        return 1;
      }
    } else if (a.startsWith('-')) {
      process.stderr.write(`dbnext: unknown option '${a}'\n`);
      return 1;
    } else if (dir === undefined) {
      dir = a;
    } else {
      process.stderr.write(`dbnext: unexpected argument '${a}'\n`);
      return 1;
    }
  }
  if (!dir) {
    process.stderr.write(`dbnext: missing <dir>\n\n${USAGE}`);
    return 1;
  }
  const root = resolve(dir);
  try {
    if (!statSync(root).isDirectory()) throw new Error('not a directory');
  } catch {
    process.stderr.write(`dbnext: cannot read directory '${dir}'\n`);
    return 1;
  }
  const model = scan(root);
  let text: string;
  try {
    text = render(model, format, { sourceLinkBase, root, warn: (message) => process.stderr.write(`dbnext: warning: ${message}\n`) });
  } catch (e) {
    if (!(e instanceof MissingBundleError)) throw e;
    process.stderr.write(`dbnext: ${e.message}\n`);
    return 1;
  }
  if (out) {
    const target = resolve(out);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text, 'utf8');
    process.stderr.write(`dbnext: wrote ${model.entities.length} tables, ${model.relations.length} relations to ${out}\n`);
  } else {
    process.stdout.write(text);
  }
  return 0;
}

/**
 * Exit code for an unexpected failure (an I/O error writing --out, a bug…). `lint` and `diff` use 1
 * for "findings" / "the schemas differ" and document 2 for errors; the other commands use 1.
 */
export function errorExitCode(argv: readonly string[]): number {
  const cmd = argv.find((a) => a !== NO_WORKSPACE_SETTINGS);
  return cmd === 'lint' || cmd === 'diff' ? 2 : 1;
}

const argv = process.argv.slice(2);
// `new Promise` also turns a synchronous throw in `main` into a rejection.
void new Promise<number>((resolve) => resolve(main(argv))).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(`dbnext: ${escapeControlChars(e instanceof Error ? e.message : String(e))}\n`);
    process.exitCode = errorExitCode(argv);
  },
);
