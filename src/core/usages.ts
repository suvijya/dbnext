/**
 * "Find Usages of Table": the names code uses for a table (its table name, its ORM model names and
 * their snake / camel / Pascal, singular / plural variants) and a matcher that finds them in text.
 *
 * Matching rules (precision over recall, so the results stay useful):
 *  - identifier boundaries: `user` never matches inside `username`, `users_count` or `getUser`;
 *  - lower-case variants (`users`, `order_items`) match in any case, like SQL identifiers
 *    (`USERS`, `Order_Items`); variants with capitals (`OrderItem`, `orderItems`) match exactly;
 *  - variants that are also SQL keywords (`order`, `user`, `group`…) match lower-case only, and
 *    never as `ORDER BY` / `GROUP BY`;
 *  - inside SQL identifier quotes (`"users"`, `` `users` ``, `[users]`) case matters, as it does in
 *    SQL: `"Users"` is matched only when `Users` itself is one of the names.
 *
 * Pure; the extension host does the file IO.
 */

import type { Entity } from './model';
import { camelCase, pascalCase, pluralize, shortName, singularize, snakeCase } from './naming';

export interface UsageTerm {
  text: string;
  caseSensitive: boolean;
}

export interface UsageMatcher {
  readonly terms: readonly UsageTerm[];
  /** Every term, exactly as spelled (for the quoted identifier rule). */
  readonly exact: ReadonlySet<string>;
  readonly sensitive?: RegExp;
  readonly insensitive?: RegExp;
}

export interface UsageMatch {
  /** 0-based line. */
  line: number;
  /** 0-based column (UTF-16 code units, like VS Code positions). */
  character: number;
  length: number;
  /** Matched text. */
  text: string;
  /** The line the match is on, trimmed and shortened for display. */
  preview: string;
}

/** Variants that are SQL keywords too: matched lower-case only so `CREATE USER` or `ORDER BY` stay out. */
const SQL_KEYWORDS = new Set([
  'alter', 'case', 'check', 'column', 'constraint', 'create', 'database', 'default', 'delete', 'drop', 'from', 'function',
  'grant', 'group', 'index', 'insert', 'join', 'key', 'limit', 'offset', 'order', 'primary', 'references', 'schema',
  'select', 'sequence', 'table', 'trigger', 'union', 'update', 'user', 'values', 'view', 'where',
]);

/** Shortest variant worth searching for; the table and model names themselves are always searched. */
const MIN_VARIANT_LENGTH = 3;

/** Names code may use for `entity`, most specific first. */
export function usageTerms(entity: Pick<Entity, 'name' | 'modelNames'>): UsageTerm[] {
  const out = new Map<string, UsageTerm>();
  const add = (raw: string, always: boolean) => {
    const text = raw.trim();
    if (!text || out.has(text)) return;
    if (!always && (text.length < MIN_VARIANT_LENGTH || /^\d+$/.test(text))) return;
    out.set(text, { text, caseSensitive: /[A-Z]/.test(text) || SQL_KEYWORDS.has(text) });
  };
  const names = [entity.name, ...entity.modelNames.map(shortName)].filter((n) => n.trim() !== '');
  for (const n of names) add(n, true);
  for (const n of names) {
    // `ab` → `abs` would mostly find unrelated code: very short names are searched as written only.
    if (n.trim().length < MIN_VARIANT_LENGTH) continue;
    for (const base of [n, snakeCase(n), camelCase(n), pascalCase(n)]) {
      if (!base) continue;
      add(base, false);
      add(pluralize(base), false);
      add(singularize(base), false);
    }
  }
  return [...out.values()];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** Letters, digits and `_` continue an identifier; anything else is a boundary. */
const WORD = '[\\p{L}\\p{N}_]';

function termsRegExp(terms: readonly UsageTerm[], flags: string): RegExp | undefined {
  if (!terms.length) return undefined;
  const alternatives = [...terms].sort((a, b) => b.text.length - a.text.length).map((t) => escapeRegExp(t.text));
  return new RegExp(`(?<!${WORD})(?:${alternatives.join('|')})(?!${WORD})`, flags);
}

export function createUsageMatcher(terms: readonly UsageTerm[]): UsageMatcher {
  return {
    terms,
    exact: new Set(terms.map((t) => t.text)),
    sensitive: termsRegExp(terms.filter((t) => t.caseSensitive), 'gu'),
    insensitive: termsRegExp(terms.filter((t) => !t.caseSensitive), 'giu'),
  };
}

const QUOTE_PAIRS: Readonly<Record<string, string>> = { '"': '"', '`': '`', '[': ']' };

function accept(text: string, index: number, match: string, matcher: UsageMatcher): boolean {
  const before = text[index - 1];
  const close = before !== undefined ? QUOTE_PAIRS[before] : undefined;
  if (close !== undefined && text[index + match.length] === close && !matcher.exact.has(match)) return false;
  const low = match.toLowerCase();
  if ((low === 'order' || low === 'group') && /^\s+by\b/i.test(text.slice(index + match.length, index + match.length + 12))) return false;
  return true;
}

const MAX_PREVIEW = 160;

function preview(text: string, lineStart: number): string {
  let lineEnd = text.indexOf('\n', lineStart);
  if (lineEnd < 0) lineEnd = text.length;
  const line = text.slice(lineStart, Math.min(lineEnd, lineStart + 2000)).trim();
  return line.length > MAX_PREVIEW ? `${line.slice(0, MAX_PREVIEW - 1)}…` : line;
}

/** Usages of the matcher's terms in `text`, in text order, at most `limit`. */
export function findUsagesInText(text: string, matcher: UsageMatcher, limit = Infinity): UsageMatch[] {
  if (limit <= 0) return [];
  const found = new Map<number, string>();
  for (const re of [matcher.sensitive, matcher.insensitive]) {
    if (!re) continue;
    re.lastIndex = 0;
    let n = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      if (!accept(text, m.index, m[0], matcher)) continue;
      const known = found.get(m.index);
      if (known === undefined || known.length < m[0].length) found.set(m.index, m[0]);
      if (++n >= limit) break;
    }
  }
  const indexes = [...found.keys()].sort((a, b) => a - b).slice(0, limit);
  const out: UsageMatch[] = [];
  let line = 0;
  let lineStart = 0;
  let scanned = 0;
  for (const index of indexes) {
    for (let nl = text.indexOf('\n', scanned); nl >= 0 && nl < index; nl = text.indexOf('\n', nl + 1)) {
      line++;
      lineStart = nl + 1;
    }
    scanned = index;
    const match = found.get(index)!;
    out.push({ line, character: index - lineStart, length: match.length, text: match, preview: preview(text, lineStart) });
  }
  return out;
}

/**
 * File extensions searched by Find Usages: source code, SQL and schema files, templates and the
 * XML / YAML mapping formats. Never `.env` files or data files.
 */
export const USAGE_FILE_EXTENSIONS: readonly string[] = [
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'astro',
  'py', 'pyi', 'rb', 'erb', 'rake', 'php', 'go', 'java', 'kt', 'kts', 'scala', 'groovy', 'cs', 'fs', 'vb',
  'rs', 'ex', 'exs', 'heex', 'eex', 'swift', 'dart', 'c', 'cc', 'cpp', 'h', 'hpp', 'm', 'lua', 'clj', 'hs', 'r', 'jl', 'pl', 'pm',
  'sql', 'prisma', 'dbml', 'graphql', 'gql', 'zmodel', 'cql', 'xml', 'yml', 'yaml', 'html', 'twig', 'jinja', 'j2', 'hbs',
];

/** Include glob for `workspace.findFiles`. */
export function usageIncludeGlob(): string {
  return `**/*.{${USAGE_FILE_EXTENSIONS.join(',')}}`;
}
