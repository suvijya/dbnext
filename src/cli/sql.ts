/**
 * `dbnext sql <dir>`: the schema found in a directory as SQL DDL for one dialect (stdout or a file).
 * Also holds the small argument / output helpers shared with `dbnext diff`. Node only.
 */

import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { dialectForModel } from '../core/logicalType';
import type { SchemaModel } from '../core/model';
import { SQL_DIALECTS, isSqlDialect, toDdl, type SqlDialect } from '../core/sqlgen';

/** Scans a directory into a model (`scanDirectory` from cli.ts, passed in to avoid an import cycle). */
export type Scan = (root: string) => SchemaModel;

export const SQL_USAGE = `Usage: dbnext sql <dir> [--dialect postgresql|mysql|sqlite|sqlserver] [--out file]

  Writes the schema found in <dir> as CREATE statements. Nothing is executed.

  --dialect, -d  SQL dialect (default: the one detected from the schema, else postgresql)
  --out, -o      Write to a file instead of stdout
  --help, -h     Show this help
`;

export interface OptionSpec {
  /** Canonical option name (`dialect`) → short alias (`d`) and whether it takes a value. */
  [name: string]: { alias?: string; value: boolean };
}

export interface ParsedArgs {
  positional: string[];
  options: Map<string, string | true>;
}

/** Parses `--name value`, `--name=value`, `-n value` and flags; returns an error message on bad input. */
export function parseArgs(argv: readonly string[], spec: OptionSpec): ParsedArgs | string {
  const out: ParsedArgs = { positional: [], options: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('-') || a === '-') {
      out.positional.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const name = Object.keys(spec).find((n) => flag === `--${n}` || (spec[n].alias && flag === `-${spec[n].alias}`));
    if (!name) return `unknown option '${a}'`;
    if (!spec[name].value) {
      if (eq > 0) return `option '${flag}' takes no value`;
      out.options.set(name, true);
      continue;
    }
    const value = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (value === undefined || value === '') return `${flag} needs a value`;
    out.options.set(name, value);
  }
  return out;
}

/** Absolute path of an existing directory, or undefined. */
export function existingDir(dir: string): string | undefined {
  const root = resolve(dir);
  try {
    return statSync(root).isDirectory() ? root : undefined;
  } catch {
    return undefined;
  }
}

/** `--dialect` value (undefined when not given), or an error message. */
export function dialectOption(value: string | true | undefined): { dialect?: SqlDialect; error?: string } {
  if (value === undefined) return {};
  if (typeof value === 'string' && isSqlDialect(value)) return { dialect: value };
  return { error: `--dialect must be one of ${SQL_DIALECTS.join(', ')}` };
}

/** Writes `text` to `out` (creating folders) or stdout; `summary` goes to stderr when a file is written. */
export function writeOutput(text: string, out: string | undefined, summary: string): void {
  if (!out) {
    process.stdout.write(text);
    return;
  }
  const target = resolve(out);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, 'utf8');
  process.stderr.write(`dbnext: wrote ${summary} to ${out}\n`);
}

export function sqlCommand(argv: readonly string[], scan: Scan): number {
  const args = parseArgs(argv, { dialect: { alias: 'd', value: true }, out: { alias: 'o', value: true }, help: { alias: 'h', value: false } });
  if (typeof args === 'string') {
    process.stderr.write(`dbnext sql: ${args}\n\n${SQL_USAGE}`);
    return 1;
  }
  if (args.options.has('help')) {
    process.stdout.write(SQL_USAGE);
    return 0;
  }
  const { dialect, error } = dialectOption(args.options.get('dialect'));
  if (error) {
    process.stderr.write(`dbnext sql: ${error}\n`);
    return 1;
  }
  if (args.positional.length !== 1) {
    process.stderr.write(`dbnext sql: ${args.positional.length ? 'expected one directory' : 'missing <dir>'}\n\n${SQL_USAGE}`);
    return 1;
  }
  const root = existingDir(args.positional[0]);
  if (!root) {
    process.stderr.write(`dbnext sql: cannot read directory '${args.positional[0]}'\n`);
    return 1;
  }
  const model = scan(root);
  const d = dialect ?? dialectForModel(model);
  const tables = model.entities.filter((e) => e.kind === 'table' && !e.external).length;
  if (!tables) process.stderr.write(`dbnext sql: no SQL tables found in '${args.positional[0]}'\n`);
  const out = args.options.get('out');
  writeOutput(toDdl(model, { dialect: d }), typeof out === 'string' ? out : undefined, `${d} DDL for ${tables} tables`);
  return 0;
}
