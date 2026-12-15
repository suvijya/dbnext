/**
 * `dbnext seed <dir>`: realistic, referentially valid sample data for the schema found in <dir>,
 * as SQL INSERT statements or JSON fixtures (see src/core/seed.ts). Nothing is executed and nothing
 * connects to a database: the output is text for the user to load with their own client.
 *
 * Node only. The scanner is passed in by cli.ts so this module never imports cli.ts (which runs
 * `main` when loaded).
 */

import { closeSync, mkdirSync, openSync, statSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { qualifiedName } from '../core/format';
import type { SqlDialect } from '../core/logicalType';
import type { SchemaModel } from '../core/model';
import { MAX_SEED_ROWS, writeSeed, type SeedFormat } from '../core/seed';

const DIALECTS: readonly SqlDialect[] = ['postgresql', 'mysql', 'sqlite', 'sqlserver'];
const FORMATS: readonly SeedFormat[] = ['sql', 'json'];

export const SEED_USAGE = `Usage: dbnext seed <dir> [--rows 10] [--seed 1] [--dialect postgresql|mysql|sqlite|sqlserver]
                   [--format sql|json] [--tables a,b] [--out file]

  --rows, -n     Rows per table (default 10). Per table: --rows 20,users=100,orders=500
  --seed, -s     Random seed: the same seed and schema always give the same data (default 1)
  --dialect, -d  SQL dialect (default: detected from the project)
  --format, -f   sql: one INSERT script in a transaction (default); json: { "<table>": [rows] }
  --tables, -t   Only these tables, plus the tables their NOT NULL foreign keys need
  --out, -o      Write to a file instead of stdout
  --help, -h     Show this help

Values are fictional (example.com e-mails, 555-01xx phone numbers) and meant for a local
development database. DBNext never runs the script: load it with psql, mysql, sqlite3 or sqlcmd.
`;

/** Parses `--rows 50`, `--rows users=200,orders=1000` or a mix (`20,users=100`). */
export function parseRows(value: string): number | Record<string, number> | string {
  const map: Record<string, number> = {};
  let plain: number | undefined;
  for (const part of value.split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^(?:([^=]+)=)?(\d+)$/.exec(part);
    const n = m ? Number(m[2]) : NaN;
    if (!m || n > MAX_SEED_ROWS) return `--rows expects whole numbers up to ${MAX_SEED_ROWS} (e.g. 50 or users=200,orders=1000), got '${part}'`;
    if (m[1] === undefined) plain = n;
    else map[m[1].trim()] = n;
  }
  if (!Object.keys(map).length) return plain ?? `--rows needs a number`;
  if (plain !== undefined) map['*'] = plain;
  return map;
}

/** Runs `dbnext seed …` (`argv` without the `seed` word). Returns the process exit code. */
export function seedCommand(argv: string[], scan: (root: string) => SchemaModel): number {
  const fail = (message: string) => {
    process.stderr.write(`dbnext: ${message}\n`);
    return 1;
  };
  let dir: string | undefined;
  let rows: number | Record<string, number> = 10;
  let seed = 1;
  let dialect: SqlDialect | undefined;
  let format: SeedFormat = 'sql';
  let tables: string[] | undefined;
  let out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const value = () => (eq > 0 ? a.slice(eq + 1) : argv[++i]);
    if (flag === '--help' || flag === '-h') {
      process.stdout.write(SEED_USAGE);
      return 0;
    } else if (flag === '--rows' || flag === '-n') {
      const parsed = parseRows(value() ?? '');
      if (typeof parsed === 'string') return fail(parsed);
      rows = parsed;
    } else if (flag === '--seed' || flag === '-s') {
      const v = value();
      if (!v || !/^-?\d+$/.test(v)) return fail('--seed must be an integer');
      seed = Number(v);
    } else if (flag === '--dialect' || flag === '-d') {
      const v = value()?.toLowerCase();
      const known = v === 'postgres' || v === 'pg' ? 'postgresql' : v === 'mssql' ? 'sqlserver' : v === 'mariadb' ? 'mysql' : v;
      if (!known || !(DIALECTS as readonly string[]).includes(known)) return fail(`--dialect must be one of ${DIALECTS.join(', ')}`);
      dialect = known as SqlDialect;
    } else if (flag === '--format' || flag === '-f') {
      const v = value();
      if (!v || !(FORMATS as readonly string[]).includes(v)) return fail(`--format must be one of ${FORMATS.join(', ')}`);
      format = v as SeedFormat;
    } else if (flag === '--tables' || flag === '-t') {
      tables = (value() ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!tables.length) return fail('--tables needs table names');
    } else if (flag === '--out' || flag === '-o') {
      out = value();
      if (!out) return fail('--out needs a file path');
    } else if (a.startsWith('-')) {
      return fail(`unknown option '${a}'\n\n${SEED_USAGE}`);
    } else if (dir === undefined) {
      dir = a;
    } else {
      return fail(`unexpected argument '${a}'`);
    }
  }
  if (!dir) return fail(`missing <dir>\n\n${SEED_USAGE}`);
  const root = resolve(dir);
  try {
    if (!statSync(root).isDirectory()) throw new Error('not a directory');
  } catch {
    return fail(`cannot read directory '${dir}'`);
  }

  const model = scan(root);
  let entityIds: string[] | undefined;
  if (tables) {
    const lookup = new Map<string, string>();
    for (const e of model.entities) for (const n of [e.id, e.name, qualifiedName(e)]) lookup.set(n.toLowerCase(), e.id);
    const missing = tables.filter((t) => !lookup.has(t.toLowerCase()));
    if (missing.length) return fail(`unknown table${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}`);
    entityIds = tables.map((t) => lookup.get(t.toLowerCase()) as string);
  }
  // Streamed in chunks: large seeds never become one string (V8 caps strings at about 512 MB).
  const target = out ? resolve(out) : undefined;
  let fd: number | undefined;
  let buffer = '';
  const flush = () => {
    if (!buffer) return;
    if (target) {
      if (fd === undefined) {
        mkdirSync(dirname(target), { recursive: true });
        fd = openSync(target, 'w');
      }
      writeSync(fd, buffer);
    } else process.stdout.write(buffer);
    buffer = '';
  };
  let result: ReturnType<typeof writeSeed>;
  try {
    result = writeSeed(model, { rows, seed, dialect, format, entityIds }, (line) => {
      buffer += `${line}\n`;
      if (buffer.length >= CHUNK) flush();
    });
    for (const w of result.warnings) process.stderr.write(`dbnext: note: ${w}\n`);
    if (!result.tables.length) {
      buffer = '';
      return fail(`no tables to seed in '${dir}'`);
    }
    flush();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }

  if (target) {
    const total = result.tables.reduce((n, t) => n + t.rows, 0);
    const what = format === 'json' ? 'JSON' : result.dialect;
    process.stderr.write(`dbnext: wrote ${total} rows in ${result.tables.length} tables (${what}, seed ${seed}) to ${out}\n`);
  }
  return 0;
}

/** Bytes written at a time. */
const CHUNK = 1 << 20;
