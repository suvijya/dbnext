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

import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { toMarkdown, toMermaid } from '../core/export';
import { toDbml, toPlantUml } from '../core/exportDiagrams';
import { normalizeSourceLinkBase } from '../core/htmlExport';
import type { EngineHint, FileResult, SchemaModel } from '../core/model';
import { buildModel } from '../core/resolve';
import { DEFAULT_EXCLUDES, decodeText, globToRegExp, includePatterns, parseFile } from '../core/scan';
import { registry } from '../parsers';
import { MissingBundleError, renderInteractiveHtml } from './html';
import { runMcp } from './mcp';
import { runLint } from './lint';
import { seedCommand } from './seed';
import { generateCommand } from './generate';
import { diffCommand } from './diff';
import { sqlCommand } from './sql';

const FORMATS = ['md', 'mermaid', 'dbml', 'plantuml', 'json', 'html'] as const;
type Format = (typeof FORMATS)[number];

const MAX_FILE_BYTES = 2048 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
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
`;

function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string, rel: string): void => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const path = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (!SKIP_DIRS.has(d.name)) visit(join(dir, d.name), path);
      } else if (d.isFile()) {
        out.push(path);
      }
    }
  };
  visit(root, '');
  return out.sort();
}

export function scanDirectory(root: string, name = basename(root)): SchemaModel {
  const started = Date.now();
  const include = globToRegExp(includePatterns(registry));
  const exclude = globToRegExp(DEFAULT_EXCLUDES);
  const candidates = walk(root).filter((p) => include.test(p) && !exclude.test(p));
  const results: FileResult[] = [];
  const engineHints: { file: string; hint: EngineHint }[] = [];
  const warnings: { file: string; message: string }[] = [];
  let filesRead = 0;
  let filesParsed = 0;
  for (const rel of candidates) {
    const abs = join(root, rel);
    if (statSync(abs).size > MAX_FILE_BYTES) continue;
    const text = decodeText(readFileSync(abs));
    if (text === undefined) continue;
    filesRead++;
    const o = parseFile({ path: rel, text }, registry);
    if (o.results.length) filesParsed++;
    results.push(...o.results);
    for (const hint of o.hints) engineHints.push({ file: rel, hint });
    for (const message of o.errors) warnings.push({ file: rel, message });
  }
  return buildModel({
    workspaceName: name,
    results,
    engineHints,
    warnings,
    inferRelations: true,
    now: new Date(),
    stats: { filesFound: candidates.length, filesRead, filesParsed, durationMs: Date.now() - started, truncated: false },
  });
}

export function render(model: SchemaModel, format: Format, options: { sourceLinkBase?: string; root?: string } = {}): string {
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
  const args = [...argv];
  const cmd = args.shift();
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(USAGE);
    return cmd ? 0 : 1;
  }
  if (cmd === 'mcp') return runMcp(args, (root) => scanDirectory(root));
  if (cmd === 'lint') return runLint(args, (root) => scanDirectory(root));
  if (cmd === 'seed') return seedCommand(args, (root) => scanDirectory(root));
  if (cmd === 'generate') return generateCommand(args, (root) => scanDirectory(root));
  if (cmd === 'sql') return sqlCommand(args, scanDirectory);
  if (cmd === 'diff') return diffCommand(args, scanDirectory);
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
  const model = scanDirectory(root);
  let text: string;
  try {
    text = render(model, format, { sourceLinkBase, root });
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

void Promise.resolve(main(process.argv.slice(2))).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(`dbnext: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  },
);
