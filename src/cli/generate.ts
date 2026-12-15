/**
 * `dbnext generate <target> <dir> [--out file] [--entities id,id]`: scans `dir` like `dbnext scan`
 * and prints the schema as another technology's code (Prisma, Drizzle, SQLAlchemy, Django,
 * TypeORM, TypeScript, Zod, Pydantic) mapping the same tables and columns. Node only.
 */

import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { CODEGEN_TARGETS, codegenTarget } from '../core/codegen';
import type { SchemaModel } from '../core/model';

export const GENERATE_USAGE = `Usage: dbnext generate <target> <dir> [--out file] [--entities id,id]

Targets:
${CODEGEN_TARGETS.map((t) => `  ${t.id.padEnd(11)} ${t.label}: ${t.description}`).join('\n')}

  --out, -o       Write to a file instead of stdout
  --entities, -e  Only these entity ids (comma separated); relations to other tables become plain columns
  --help, -h      Show this help
`;

/** Runs the `generate` subcommand (`argv` excludes the command name). Returns the exit code. */
export function generateCommand(argv: readonly string[], scan: (root: string) => SchemaModel): number {
  const args = [...argv];
  const positional: string[] = [];
  let out: string | undefined;
  let entities: string[] | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = (): string | undefined => (a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i]);
    if (a === '--help' || a === '-h') {
      process.stdout.write(GENERATE_USAGE);
      return 0;
    } else if (a === '--out' || a === '-o' || a.startsWith('--out=')) {
      out = value();
      if (!out) return fail('--out needs a file path');
    } else if (a === '--entities' || a === '-e' || a.startsWith('--entities=')) {
      const v = value();
      if (!v) return fail('--entities needs a comma separated list of entity ids');
      entities = v.split(',').map((x) => x.trim()).filter(Boolean);
    } else if (a.startsWith('-')) {
      return fail(`unknown option '${a}'`);
    } else {
      positional.push(a);
    }
  }
  const [targetId, dir, extra] = positional;
  if (!targetId || !dir) return fail(`missing ${targetId ? '<dir>' : '<target>'}\n\n${GENERATE_USAGE}`);
  if (extra !== undefined) return fail(`unexpected argument '${extra}'`);
  const target = codegenTarget(targetId);
  if (!target) return fail(`unknown target '${targetId}': use one of ${CODEGEN_TARGETS.map((t) => t.id).join(', ')}`);
  const root = resolve(dir);
  try {
    if (!statSync(root).isDirectory()) throw new Error('not a directory');
  } catch {
    return fail(`cannot read directory '${dir}'`);
  }
  const model = scan(root);
  if (!model.entities.length) return fail(`no database schema found in '${dir}'`);
  if (entities) {
    const known = new Set(model.entities.map((e) => e.id));
    const unknown = entities.filter((id) => !known.has(id));
    if (unknown.length) return fail(`unknown entity ids: ${unknown.join(', ')}`);
  }
  const text = target.generate(model, entities ? { entityIds: entities } : {});
  if (out) {
    const file = resolve(out);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, 'utf8');
    process.stderr.write(`dbnext: wrote ${target.label} code for ${entities?.length ?? model.entities.length} entities to ${out}\n`);
  } else {
    process.stdout.write(text);
  }
  return 0;
}

function fail(message: string): number {
  process.stderr.write(`dbnext: ${message}\n`);
  return 1;
}
