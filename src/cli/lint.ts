/**
 * `dbnext lint <dir>`: runs Schema Doctor over a directory and prints the findings as text, JSON or
 * SARIF 2.1.0 (GitHub code scanning). Exit code 1 when a finding at or above `--fail-on` exists
 * (default: error), 2 for usage errors. Node only; dispatched from cli.ts, which passes its scanner
 * in so this module does not import cli.ts (that one runs `main` when loaded).
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { RULES, isRuleId, lintSchema, parseRuleLevel, sanitizeRuleLevels, type RuleId, type RuleLevel } from '../core/lint';
import { FAIL_ON_VALUES, lintSummary, lintToJson, lintToSarif, lintToText, shouldFail, type FailOn } from '../core/lintReport';
import type { SchemaModel } from '../core/model';
import { SETTINGS_PATH, readProjectText } from './safeRead';

const FORMATS = ['text', 'json', 'sarif'] as const;
type Format = (typeof FORMATS)[number];

export const LINT_USAGE = `Usage: dbnext lint <dir> [--format text|json|sarif] [--fail-on error|warning|info|never] [--out file]

  --format, -f     Output format (default: text)
  --fail-on        Exit with code 1 when a finding of this severity or higher exists (default: error)
  --rule id=level  Set a rule's level (off|info|warning|error); repeatable
  --out, -o        Write the report to a file instead of stdout
  --list-rules     Print the rules and their default levels
  --help, -h       Show this help

Rule levels from "dbnext.lint.rules" in <dir>/.vscode/settings.json apply too; --rule wins.
--no-workspace-settings ignores that file (and the scan settings in it).
`;

/** Index just past a comment starting at `i`, or `i` when there is none. */
function skipComment(text: string, i: number): number {
  if (text[i] !== '/') return i;
  if (text[i + 1] === '/') {
    const end = text.indexOf('\n', i);
    return end < 0 ? text.length : end;
  }
  if (text[i + 1] === '*') {
    const end = text.indexOf('*/', i + 2);
    return end < 0 ? text.length : end + 2;
  }
  return i;
}

/** Removes comments and trailing commas from VS Code's JSONC settings files (strings are kept as is). */
export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    const after = skipComment(text, i);
    if (after !== i) {
      i = after;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      for (;;) {
        while (j < text.length && /\s/.test(text[j])) j++;
        const k = skipComment(text, j);
        if (k === j) break;
        j = k;
      }
      if (text[j] === '}' || text[j] === ']') {
        i++; // trailing comma
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** `dbnext.lint.rules` from the workspace settings, if the folder has any (also used by `dbnext mcp`). */
export function workspaceRules(root: string): Partial<Record<RuleId, RuleLevel>> {
  try {
    const settings = readWorkspaceSettings(root);
    return sanitizeRuleLevels(settings['dbnext.lint.rules']);
  } catch {
    return {};
  }
}

let workspaceSettingsEnabled = true;

/** `--no-workspace-settings`: every subcommand then ignores `<dir>/.vscode/settings.json`. */
export function disableWorkspaceSettings(): void {
  workspaceSettingsEnabled = false;
}

/**
 * `<root>/.vscode/settings.json` as an object: JSONC (comments, trailing commas) with or without a
 * byte order mark, read with the CLI's safe reader (regular file, at most 1 MB). `{}` when the file
 * is missing, unreadable or invalid, or after `disableWorkspaceSettings()`; `warn` hears why an
 * existing file was ignored.
 */
export function readWorkspaceSettings(root: string, warn?: (message: string) => void): Record<string, unknown> {
  if (!workspaceSettingsEnabled) return {};
  const { text, skipped } = readProjectText(root, SETTINGS_PATH);
  if (skipped) warn?.(skipped);
  if (text === undefined || !text.trim()) return {};
  try {
    const value: unknown = JSON.parse(stripJsonc(text));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Reported below like any other unusable content.
  }
  warn?.(`${SETTINGS_PATH} was ignored: it is not a JSON object`);
  return {};
}

function toolVersion(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
    return pkg.name === 'dbnext' && typeof pkg.version === 'string' ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

function fail(message: string): number {
  process.stderr.write(`dbnext lint: ${message}\n`);
  return 2;
}

export function runLint(argv: readonly string[], scan: (root: string) => SchemaModel): number {
  const args = [...argv];
  let dir: string | undefined;
  let format: Format = 'text';
  let failOn: FailOn = 'error';
  let out: string | undefined;
  const overrides: Partial<Record<RuleId, RuleLevel>> = {};
  const value = (a: string, i: number): string | undefined => (a.includes('=') && a.startsWith('--') ? a.slice(a.indexOf('=') + 1) : args[i + 1]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const inline = a.startsWith('--') && a.includes('=');
    const name = inline ? a.slice(0, a.indexOf('=')) : a;
    if (name === '--help' || name === '-h') {
      process.stdout.write(LINT_USAGE);
      return 0;
    } else if (name === '--list-rules') {
      process.stdout.write(RULES.map((r) => `${r.id.padEnd(26)} ${r.severity.padEnd(8)} ${r.title}`).join('\n') + '\n');
      return 0;
    } else if (name === '--format' || name === '-f') {
      const v = value(a, i);
      if (!inline) i++;
      if (!v || !(FORMATS as readonly string[]).includes(v)) return fail(`--format must be one of ${FORMATS.join(', ')}`);
      format = v as Format;
    } else if (name === '--fail-on') {
      const v = value(a, i);
      if (!inline) i++;
      if (!v || !(FAIL_ON_VALUES as readonly string[]).includes(v)) return fail(`--fail-on must be one of ${FAIL_ON_VALUES.join(', ')}`);
      failOn = v as FailOn;
    } else if (name === '--rule') {
      const v = value(a, i);
      if (!inline) i++;
      const m = v ? /^([\w-]+)[=:](\w+)$/.exec(v.trim()) : null;
      const level = m ? parseRuleLevel(m[2]) : undefined;
      if (!m || !isRuleId(m[1]) || !level) return fail(`--rule expects <rule>=<off|info|warning|error> with a known rule (see --list-rules), got '${v ?? ''}'`);
      overrides[m[1]] = level;
    } else if (name === '--out' || name === '-o') {
      out = value(a, i);
      if (!inline) i++;
      if (!out) return fail('--out needs a file path');
    } else if (a.startsWith('-')) {
      return fail(`unknown option '${a}'\n\n${LINT_USAGE}`);
    } else if (dir === undefined) {
      dir = a;
    } else {
      return fail(`unexpected argument '${a}'`);
    }
  }
  if (!dir) return fail(`missing <dir>\n\n${LINT_USAGE}`);
  const root = resolve(dir);
  try {
    if (!statSync(root).isDirectory()) throw new Error('not a directory');
  } catch {
    return fail(`cannot read directory '${dir}'`);
  }

  const model = scan(root);
  const findings = lintSchema(model, { rules: { ...workspaceRules(root), ...overrides } });

  // Paths relative to the current directory (the repository root in CI), so SARIF locations and
  // terminal links resolve; files outside it keep their path relative to <dir>.
  const cwd = process.cwd();
  const pathOf = (file: string): string => {
    const rel = relative(cwd, join(root, ...file.split('/')));
    return !rel || rel.startsWith('..') || isAbsolute(rel) ? file : rel.split(sep).join('/');
  };
  const text =
    format === 'json'
      ? lintToJson(findings, { pathOf })
      : format === 'sarif'
        ? `${JSON.stringify(lintToSarif(findings, { pathOf, version: toolVersion() }), null, 2)}\n`
        : lintToText(findings, { pathOf });

  const summary = `dbnext lint: ${lintSummary(findings)} in ${model.entities.filter((e) => !e.external).length} tables.\n`;
  if (out) {
    const target = resolve(out);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text, 'utf8');
    process.stderr.write(summary.replace(/\.\n$/, ` (written to ${out}).\n`));
  } else {
    process.stdout.write(text);
    if (format !== 'text') process.stderr.write(summary);
  }
  return shouldFail(findings, failOn) ? 1 : 0;
}
