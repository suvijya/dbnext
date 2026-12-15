/**
 * `dbnext diff <dirA> <dirB>`: compares the schemas found in two directories (for example two
 * checkouts of a repository). A is the old state, B the new one; `--format sql` prints the migration
 * that turns A into B. With `--exit-code` it exits with 1 when the schemas differ, like `git diff`.
 * Node only.
 */

import { basename } from 'node:path';
import { diffSchemas, diffSummaryText, diffToMarkdown, isEmptyDiff } from '../core/diff';
import { dialectForModel } from '../core/logicalType';
import { diffToMigration } from '../core/migrationSql';
import { dialectOption, existingDir, parseArgs, writeOutput, type Scan } from './sql';

const FORMATS = ['md', 'sql', 'json'] as const;
type Format = (typeof FORMATS)[number];

/** Exit code for usage errors and unreadable directories (1 means "the schemas differ" with --exit-code). */
const ERROR = 2;

export const DIFF_USAGE = `Usage: dbnext diff <dirA> <dirB> [--format md|sql|json] [--dialect postgresql|mysql|sqlite|sqlserver] [--exit-code] [--out file]

  Compares the schemas found in two directories, e.g. two checkouts: A is the old state, B the new one.

  --format, -f   md: changelog (default); sql: migration script turning A into B; json: the diff
  --dialect, -d  SQL dialect for --format sql (default: the one detected from B)
  --down         With --format sql: print the rollback script (B back to A) instead
  --exit-code    Exit with 1 when the schemas differ and 0 when they do not, like git diff
  --out, -o      Write to a file instead of stdout
  --help, -h     Show this help

  Errors exit with ${ERROR}. Nothing is executed against any database.
`;

export function diffCommand(argv: readonly string[], scan: Scan): number {
  const args = parseArgs(argv, {
    format: { alias: 'f', value: true },
    dialect: { alias: 'd', value: true },
    down: { value: false },
    'exit-code': { value: false },
    out: { alias: 'o', value: true },
    help: { alias: 'h', value: false },
  });
  if (typeof args === 'string') {
    process.stderr.write(`dbnext diff: ${args}\n\n${DIFF_USAGE}`);
    return ERROR;
  }
  if (args.options.has('help')) {
    process.stdout.write(DIFF_USAGE);
    return 0;
  }
  const format = args.options.get('format') ?? 'md';
  if (typeof format !== 'string' || !(FORMATS as readonly string[]).includes(format)) {
    process.stderr.write(`dbnext diff: --format must be one of ${FORMATS.join(', ')}\n`);
    return ERROR;
  }
  const { dialect, error } = dialectOption(args.options.get('dialect'));
  if (error) {
    process.stderr.write(`dbnext diff: ${error}\n`);
    return ERROR;
  }
  if (args.positional.length !== 2) {
    process.stderr.write(`dbnext diff: expected two directories\n\n${DIFF_USAGE}`);
    return ERROR;
  }
  const [a, b] = args.positional;
  const rootA = existingDir(a);
  const rootB = existingDir(b);
  if (!rootA || !rootB) {
    process.stderr.write(`dbnext diff: cannot read directory '${rootA ? b : a}'\n`);
    return ERROR;
  }

  const before = scan(rootA);
  const after = scan(rootB);
  const diff = diffSchemas(before, after);
  const labels = { base: a, head: b };
  let text: string;
  switch (format as Format) {
    case 'md':
      text = diffToMarkdown(diff, labels);
      break;
    case 'json':
      text = `${JSON.stringify({ base: a, head: b, ...diff }, null, 2)}\n`;
      break;
    case 'sql': {
      const d = dialect ?? dialectForModel(after.entities.length ? after : before);
      const m = diffToMigration(diff, before, after, { dialect: d, labels, purpose: `Turns the schema of ${basename(rootA)} into the schema of ${basename(rootB)}.` });
      text = args.options.has('down') ? m.down : m.up;
      for (const w of args.options.has('down') ? [] : m.warnings) process.stderr.write(`dbnext diff: warning: ${w}\n`);
      break;
    }
  }
  const out = args.options.get('out');
  writeOutput(text, typeof out === 'string' ? out : undefined, `the ${format} diff (${diffSummaryText(diff)})`);
  return args.options.has('exit-code') && !isEmptyDiff(diff) ? 1 : 0;
}
