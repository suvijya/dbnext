/**
 * Lightweight SQL text analysis for the editor features (hover, go to definition, completion):
 * a forgiving tokenizer, statement boundaries, table references with their aliases, the
 * identifier under the cursor and the completion context at a cursor.
 *
 * This is deliberately not a SQL parser: it must work on half-typed, invalid and dialect-specific
 * SQL, stay fast on large files (it only looks at a window around the cursor) and never throw.
 * Pure TypeScript, no Node / VS Code APIs.
 */

export type SqlTokenKind = 'word' | 'quoted' | 'string' | 'number' | 'punct' | 'comment';

export interface SqlToken {
  kind: SqlTokenKind;
  /** Source text of the token. */
  text: string;
  /** Identifier value: quotes removed for `quoted`, the text itself otherwise. */
  value: string;
  start: number;
  end: number;
  /** A blank line separates this token from the previous one. */
  blankBefore: boolean;
  /** First token on its line. */
  lineStart: boolean;
  /** Runs to the end of its line or of the text (line comment, unterminated string): a cursor at `end` is still inside. */
  open: boolean;
}

const enum Ch {
  Tab = 9,
  Newline = 10,
  Cr = 13,
  Space = 32,
  Dollar = 36,
  Zero = 48,
  Nine = 57,
  At = 64,
  Hash = 35,
  Underscore = 95,
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === Ch.Underscore || code === Ch.At || code === Ch.Hash || code >= 0xc0;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= Ch.Zero && code <= Ch.Nine) || code === Ch.Dollar;
}

/** End offset of a quoted run starting at `i` (doubled quote = escape). Unterminated runs end at `to`. */
function closeQuote(text: string, i: number, to: number, quote: string): { end: number; open: boolean } {
  let j = i + 1;
  while (j < to) {
    if (text[j] === quote) {
      if (text[j + 1] === quote && j + 1 < to) {
        j += 2;
        continue;
      }
      return { end: j + 1, open: false };
    }
    j++;
  }
  return { end: to, open: true };
}

/**
 * Splits SQL into tokens between `from` and `to`. Comments and string literals are tokens too, so
 * callers can tell whether a cursor is inside one. Never throws, whatever the input.
 */
export function tokenizeSql(text: string, from = 0, to = text.length): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = Math.max(0, from);
  const end = Math.min(text.length, to);
  let newlines = 0;
  let lineStart = true;
  while (i < end) {
    const code = text.charCodeAt(i);
    if (code === Ch.Newline) {
      newlines++;
      lineStart = true;
      i++;
      continue;
    }
    if (code === Ch.Space || code === Ch.Tab || code === Ch.Cr || code === 11 || code === 12 || code === 0xa0 || code === 0xfeff) {
      i++;
      continue;
    }
    const start = i;
    const c = text[i];
    let kind: SqlTokenKind;
    let value: string | undefined;
    let open = false;
    if (c === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i);
      i = nl < 0 || nl > end ? end : nl;
      kind = 'comment';
      open = true;
    } else if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0 || close + 2 > end) {
        i = end;
        open = true;
      } else {
        i = close + 2;
      }
      kind = 'comment';
    } else if (c === "'") {
      const q = closeQuote(text, i, end, "'");
      i = q.end;
      open = q.open;
      kind = 'string';
    } else if (c === '"' || c === '`') {
      const q = closeQuote(text, i, end, c);
      i = q.end;
      open = q.open;
      kind = 'quoted';
      value = text.slice(start + 1, q.open ? i : i - 1).split(c + c).join(c);
    } else if (c === '[') {
      // T-SQL [quoted identifier]; anything else (`int[]`, `arr[1]`) stays punctuation.
      const close = text.indexOf(']', i + 1);
      const inner = close > i + 1 && close < end ? text.slice(i + 1, close) : '';
      if (inner && !/[\n[]/.test(inner) && !/^\d/.test(inner)) {
        i = close + 1;
        kind = 'quoted';
        value = inner;
      } else {
        i++;
        kind = 'punct';
      }
    } else if (isIdentStart(code)) {
      i++;
      while (i < end && isIdentPart(text.charCodeAt(i))) i++;
      kind = 'word';
    } else if (code >= Ch.Zero && code <= Ch.Nine) {
      i++;
      while (i < end && /[0-9a-zA-Z_.]/.test(text[i])) i++;
      kind = 'number';
    } else {
      i++;
      kind = 'punct';
    }
    const tokenText = text.slice(start, i);
    tokens.push({ kind, text: tokenText, value: value ?? tokenText, start, end: i, blankBefore: newlines >= 2, lineStart, open });
    newlines = 0;
    lineStart = false;
  }
  return tokens;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Statements
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface SqlStatement {
  start: number;
  end: number;
  /** Tokens of the statement without comments. */
  tokens: SqlToken[];
  /** What the offset the statement was looked up for is inside of, if it is not plain code. */
  inside?: 'string' | 'comment' | 'quoted';
}

/** Characters before and after the cursor that are analysed: enough for any real statement, bounded for huge files. */
const WINDOW = 20_000;

function isInside(t: SqlToken, offset: number): boolean {
  return t.start < offset && (offset < t.end || (offset === t.end && t.open));
}

/** Offset of the second newline between `from` and `to` (where a blank line starts a new statement). */
function blankLineAt(text: string, from: number, to: number): number | undefined {
  const first = text.indexOf('\n', from);
  if (first < 0 || first >= to) return undefined;
  const second = text.indexOf('\n', first + 1);
  return second >= 0 && second < to && text.slice(first + 1, second).trim() === '' ? second : undefined;
}

/**
 * The statement around `offset`. Statements end at `;`, at a `GO` line (T-SQL batches) and at a
 * blank line outside parentheses, so scratch files with queries separated by empty lines and no
 * semicolons work too.
 */
export function statementAt(text: string, offset: number, window = WINDOW): SqlStatement {
  const pos = Math.max(0, Math.min(offset, text.length));
  let lo = Math.max(0, pos - window);
  if (lo > 0) {
    const nl = text.indexOf('\n', lo);
    lo = nl < 0 || nl >= pos ? lo : nl + 1;
  }
  const hi = Math.min(text.length, pos + window);
  const all = tokenizeSql(text, lo, hi);

  const cuts: [number, number][] = [];
  let depth = 0;
  let prevEnd = lo;
  for (let i = 0; i < all.length; i++) {
    const t = all[i];
    if (t.blankBefore && depth <= 0 && i > 0) {
      const at = blankLineAt(text, prevEnd, t.start);
      if (at !== undefined) cuts.push([at, at]);
    }
    if (t.kind === 'punct') {
      if (t.text === ';') {
        cuts.push([t.start, t.end]);
        depth = 0;
      } else if (t.text === '(') depth++;
      else if (t.text === ')') depth--;
    } else if (t.kind === 'word' && t.lineStart && t.text.toUpperCase() === 'GO' && (i === all.length - 1 || all[i + 1].lineStart)) {
      cuts.push([t.start, t.end]);
      depth = 0;
    }
    prevEnd = t.end;
  }
  // A blank line between the last token and the cursor starts a new statement at the cursor.
  const before = all.filter((t) => t.end <= pos);
  const last = before[before.length - 1];
  if (last) {
    const at = blankLineAt(text, last.end, pos + 1);
    if (at !== undefined && at <= pos) cuts.push([at, at]);
  }

  let start = lo;
  let end = hi;
  for (const [a, b] of cuts) {
    if (b <= pos && b > start) start = b;
    if (a >= pos && b > pos && a < end) end = a;
  }
  const insideToken = all.find((t) => (t.kind === 'string' || t.kind === 'comment' || t.kind === 'quoted') && isInside(t, pos));
  const tokens = all.filter((t) => t.kind !== 'comment' && t.start >= start && t.end <= end);
  const out: SqlStatement = { start, end, tokens };
  if (insideToken) out.inside = insideToken.kind as SqlStatement['inside'];
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Table references
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface TableRef {
  /** Unquoted name parts: `['auth', 'users']`. */
  parts: string[];
  alias?: string;
  /** Source range of the name (first to last part). */
  start: number;
  end: number;
  aliasStart?: number;
  aliasEnd?: number;
  /** Upper-case keyword that introduced the reference (`FROM`, `JOIN`, …), or `,` in a FROM list. */
  keyword: string;
}

/** Keywords followed by a table name. */
export const TABLE_KEYWORDS: ReadonlySet<string> = new Set(['FROM', 'JOIN', 'INTO', 'UPDATE', 'TABLE', 'REFERENCES', 'TRUNCATE', 'USING']);

/** Keywords whose table reference may carry an alias (`FROM users u`, `UPDATE users AS u`). */
const ALIAS_KEYWORDS = new Set(['FROM', 'JOIN', 'INTO', 'UPDATE', 'USING', ',']);

/** Words skipped between a keyword and the table name (`CREATE TABLE IF NOT EXISTS x`, `FROM ONLY x`). */
const SKIP_WORDS = new Set(['IF', 'NOT', 'EXISTS', 'ONLY', 'LATERAL', 'LOW_PRIORITY', 'IGNORE']);

/** Words that can never be a table name or an implicit alias. */
const RESERVED = new Set([
  'ACTION', 'ADD', 'ALL', 'ALTER', 'AND', 'ANY', 'APPLY', 'AS', 'ASOF', 'BY', 'CASCADE', 'CASE', 'CHANGE', 'CHECK', 'COLUMN',
  'CONFLICT', 'CONNECT', 'CONSTRAINT', 'CROSS', 'DEFAULT', 'DELETE', 'DISABLE', 'DO', 'DROP', 'DUPLICATE', 'ELSE', 'ENABLE',
  'END', 'EXCEPT', 'FETCH', 'FOR', 'FORCE', 'FOREIGN', 'FROM', 'FULL', 'GROUP', 'HAVING', 'IN', 'INDEX', 'INNER', 'INSERT',
  'INTERSECT', 'INTO', 'IS', 'JOIN', 'KEY', 'LATERAL', 'LEFT', 'LIMIT', 'LOCK', 'MATCH', 'MATCHED', 'MERGE', 'MINUS', 'MODIFY',
  'NATURAL', 'NO', 'NOT', 'NOWAIT', 'NULL', 'OF', 'OFFSET', 'ON', 'OR', 'ORDER', 'OUTER', 'OUTPUT', 'OVERRIDING', 'OWNER',
  'PARTITION', 'PIVOT', 'PRIMARY', 'QUALIFY', 'REFERENCES', 'RENAME', 'RESTART', 'RESTRICT', 'RETURNING', 'RIGHT', 'SELECT',
  'SET', 'SKIP', 'START', 'STRAIGHT_JOIN', 'TABLE', 'TABLESAMPLE', 'THEN', 'TO', 'TOP', 'UNION', 'UNIQUE', 'UNPIVOT', 'UPDATE',
  'USE', 'USING', 'VALUE', 'VALUES', 'WHEN', 'WHERE', 'WINDOW', 'WITH',
]);

/**
 * Words that can follow a table keyword without being a table (`ON DELETE CASCADE`, `ON COMMIT`,
 * `RETURNS TABLE (`, `INSERT INTO … SELECT`). Deliberately small: tables called `action`, `key`
 * or `value` must still resolve.
 */
const NOT_TABLE = new Set([
  'ALL', 'AS', 'CASCADE', 'COMMIT', 'CONFLICT', 'DEFAULT', 'DELETE', 'DISTINCT', 'EXISTS', 'FROM', 'IF', 'INSERT', 'INTO',
  'JOIN', 'LATERAL', 'NOT', 'NULL', 'ON', 'ONLY', 'RESTRICT', 'SELECT', 'SET', 'TABLE', 'UPDATE', 'USING', 'VALUES', 'WHERE', 'WITH',
]);

const upper = (t: SqlToken | undefined) => (t && t.kind === 'word' ? t.text.toUpperCase() : '');
/** An implicit alias (or any name that must not be a keyword). */
const isName = (t: SqlToken | undefined) => !!t && (t.kind === 'quoted' || (t.kind === 'word' && !RESERVED.has(t.text.toUpperCase())));
const isTableName = (t: SqlToken | undefined) => !!t && (t.kind === 'quoted' || (t.kind === 'word' && !NOT_TABLE.has(t.text.toUpperCase())));
const isPunct = (t: SqlToken | undefined, p: string) => !!t && t.kind === 'punct' && t.text === p;

/** Statement verb: first word of the statement, upper-case. */
function verbOf(tokens: readonly SqlToken[]): string {
  return upper(tokens.find((t) => t.kind === 'word'));
}

/**
 * Whether the keyword at `i` introduces a table here. Filters the common false friends:
 * `ON UPDATE CASCADE`, `FOR UPDATE`, `EXTRACT(YEAR FROM x)`, `IS DISTINCT FROM`, and `ON` outside
 * `CREATE INDEX / TRIGGER / POLICY … ON table` and `GRANT … ON table`.
 */
function introducesTable(tokens: readonly SqlToken[], i: number, funcParen: boolean): boolean {
  const kw = upper(tokens[i]);
  const prev = upper(tokens[i - 1]);
  // `ON UPDATE CASCADE`, `FOR UPDATE`, `DO UPDATE SET`, `DUPLICATE KEY UPDATE`, `BEFORE INSERT OR UPDATE ON t`.
  if (kw === 'UPDATE') return !['ON', 'FOR', 'DO', 'KEY', 'OR', 'BEFORE', 'AFTER'].includes(prev);
  if (kw === 'FROM') return !funcParen && prev !== 'DISTINCT';
  if (kw === 'ON') {
    const verb = verbOf(tokens);
    if (verb === 'GRANT' || verb === 'REVOKE') return true;
    // `CREATE INDEX / TRIGGER / POLICY … ON t`; not the join condition of `CREATE VIEW … AS SELECT … ON`.
    if (verb !== 'CREATE' && verb !== 'DROP' && verb !== 'ALTER') return false;
    for (let j = 0; j < i; j++) {
      const u = upper(tokens[j]);
      if (u === 'SELECT' || u === 'ON') return false;
    }
    return true;
  }
  return TABLE_KEYWORDS.has(kw);
}

/** For every token index: is it inside a function-call parenthesis that has no SELECT of its own? */
function functionParens(tokens: readonly SqlToken[]): boolean[] {
  const out: boolean[] = new Array(tokens.length).fill(false);
  const stack: { func: boolean; select: boolean }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const top = stack[stack.length - 1];
    out[i] = !!top && top.func && !top.select;
    if (t.kind === 'punct' && t.text === '(') {
      const prev = tokens[i - 1];
      stack.push({ func: !!prev && prev.kind === 'word' && !RESERVED.has(prev.text.toUpperCase()) && !TABLE_KEYWORDS.has(prev.text.toUpperCase()), select: false });
    } else if (t.kind === 'punct' && t.text === ')') {
      stack.pop();
    } else if (top && upper(t) === 'SELECT') {
      top.select = true;
    }
  }
  return out;
}

/** Reads `name(.name)*` at `i`; returns the parts and the index after the name. */
function readName(tokens: readonly SqlToken[], i: number): { parts: string[]; next: number } | undefined {
  if (!isTableName(tokens[i])) return undefined;
  const parts = [tokens[i].value];
  let j = i + 1;
  while (isPunct(tokens[j], '.') && (tokens[j + 1]?.kind === 'word' || tokens[j + 1]?.kind === 'quoted') && tokens[j].start === tokens[j - 1].end) {
    parts.push(tokens[j + 1].value);
    j += 2;
  }
  return { parts, next: j };
}

/**
 * Table references of a statement with their aliases: `FROM users u JOIN orders AS o` gives
 * `users` (alias `u`) and `orders` (alias `o`). Sub-queries are not scoped: every reference of
 * the statement is returned.
 */
export function tableRefs(tokens: readonly SqlToken[]): TableRef[] {
  const refs: TableRef[] = [];
  const inFunc = functionParens(tokens);
  for (let i = 0; i < tokens.length; i++) {
    const kw = upper(tokens[i]);
    if (!(TABLE_KEYWORDS.has(kw) || kw === 'ON') || !introducesTable(tokens, i, inFunc[i])) continue;
    let j = i + 1;
    let keyword = kw;
    for (;;) {
      while (SKIP_WORDS.has(upper(tokens[j]))) j++;
      if (isPunct(tokens[j], '(')) break; // sub-query or column list: not a table name
      const name = readName(tokens, j);
      if (!name) break;
      const first = tokens[j];
      const lastPart = tokens[name.next - 1];
      const ref: TableRef = { parts: name.parts, start: first.start, end: lastPart.end, keyword };
      j = name.next;
      if (ALIAS_KEYWORDS.has(keyword)) {
        const explicit = upper(tokens[j]) === 'AS';
        const a = tokens[explicit ? j + 1 : j];
        if (isName(a) && !(a.kind === 'word' && TABLE_KEYWORDS.has(a.text.toUpperCase()))) {
          ref.alias = a.value;
          ref.aliasStart = a.start;
          ref.aliasEnd = a.end;
          j = explicit ? j + 2 : j + 1;
        }
      }
      refs.push(ref);
      // `FROM a, b c` lists several tables; so does `DELETE … USING a, b`.
      const list = keyword === 'FROM' || keyword === ',' || (keyword === 'USING' && verbOf(tokens) === 'DELETE');
      if (!list || !isPunct(tokens[j], ',')) break;
      keyword = ',';
      j++;
    }
  }
  return refs;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Identifier under the cursor (hover / go to definition)
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface IdentifierAt {
  /** Unquoted parts of the dotted chain the offset is in: `['u', 'email']`. */
  parts: string[];
  /** Index in `parts` of the part under the offset. */
  index: number;
  /** Source range of that part (quotes included). */
  start: number;
  end: number;
}

const isIdent = (t: SqlToken | undefined) => !!t && (t.kind === 'word' || t.kind === 'quoted');
const adjacent = (a: SqlToken, b: SqlToken) => a.end === b.start;

/** The identifier (and its dotted chain) at `offset` among the statement tokens. */
export function identifierAt(tokens: readonly SqlToken[], offset: number): IdentifierAt | undefined {
  let k = tokens.findIndex((t) => isIdent(t) && t.start <= offset && offset < t.end);
  if (k < 0) k = tokens.findIndex((t) => isIdent(t) && t.end === offset);
  if (k < 0) return undefined;
  let first = k;
  while (first >= 2 && isPunct(tokens[first - 1], '.') && isIdent(tokens[first - 2]) && adjacent(tokens[first - 2], tokens[first - 1]) && adjacent(tokens[first - 1], tokens[first])) first -= 2;
  let last = k;
  while (isPunct(tokens[last + 1], '.') && isIdent(tokens[last + 2]) && adjacent(tokens[last], tokens[last + 1]) && adjacent(tokens[last + 1], tokens[last + 2])) last += 2;
  const parts: string[] = [];
  for (let i = first; i <= last; i += 2) parts.push(tokens[i].value);
  return { parts, index: (k - first) / 2, start: tokens[k].start, end: tokens[k].end };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Completion context
// ─────────────────────────────────────────────────────────────────────────────────────────────

export type SqlCompletion =
  /** Table names (after FROM / JOIN / INTO / UPDATE / TABLE / REFERENCES, or in a FROM list). */
  | { kind: 'table'; prefix: string }
  /** Members of `qualifier`: columns of a table / alias, or tables of a schema. */
  | { kind: 'member'; qualifier: string[]; prefix: string }
  /** Bare column names of the statement's tables (SELECT list, WHERE, ON, SET, ORDER BY…), or of `table` only (`INSERT INTO t (…)`). */
  | { kind: 'column'; prefix: string; table?: string[] }
  | { kind: 'none' };

/** Clause keywords after which bare column names make sense. */
const COLUMN_CLAUSES = new Set(['SELECT', 'WHERE', 'ON', 'BY', 'HAVING', 'SET', 'RETURNING', 'AND', 'OR', 'NOT', 'WHEN', 'THEN', 'ELSE', 'CASE', 'DISTINCT', 'IN', 'BETWEEN', 'LIKE', 'ILIKE', 'IS']);
/** Clause keywords after which no column (nor table) completion is offered. */
const OTHER_CLAUSES = new Set(['FROM', 'JOIN', 'INTO', 'UPDATE', 'TABLE', 'USING', 'LIMIT', 'OFFSET', 'AS', 'VALUES', 'REFERENCES', 'TRUNCATE', 'CREATE', 'ALTER', 'DROP', 'INDEX', 'WITH', 'COLUMN', 'CONSTRAINT', 'TYPE']);

export interface CompletionAnalysis {
  context: SqlCompletion;
  statement: SqlStatement;
  refs: TableRef[];
}

/** What to complete at `offset` in SQL `text`. */
export function completionContext(text: string, offset: number): CompletionAnalysis {
  const statement = statementAt(text, offset);
  const tokens = statement.tokens;
  const refs = tableRefs(tokens);
  const none = { context: { kind: 'none' } as SqlCompletion, statement, refs };
  if (statement.inside) return none;

  const cur = tokens.find((t) => t.kind === 'word' && t.start < offset && offset <= t.end);
  const prefix = cur ? text.slice(cur.start, offset) : '';
  const before = tokens.filter((t) => t.end <= (cur ? cur.start : offset));
  const last = before[before.length - 1];
  if (!last) return none;

  if (isPunct(last, '.') && (!cur || adjacent(last, cur))) {
    const parts: string[] = [];
    let k = before.length - 2;
    while (k >= 0 && isIdent(before[k]) && adjacent(before[k], before[k + 1])) {
      parts.unshift(before[k].value);
      if (k >= 2 && isPunct(before[k - 1], '.') && adjacent(before[k - 1], before[k])) k -= 2;
      else break;
    }
    return parts.length ? { context: { kind: 'member', qualifier: parts, prefix }, statement, refs } : none;
  }

  // Directly after a table keyword (skipping IF NOT EXISTS, ONLY…).
  let k = before.length - 1;
  while (k > 0 && SKIP_WORDS.has(upper(before[k]))) k--;
  const kw = upper(before[k]);
  if ((TABLE_KEYWORDS.has(kw) || kw === 'ON') && introducesTable(before, k, functionParens(before)[k])) {
    return { context: { kind: 'table', prefix }, statement, refs };
  }
  // Next item of a FROM list: `FROM users u, |`.
  if (isPunct(last, ',')) {
    const prev = before[before.length - 2];
    if (prev && refs.some((r) => (r.keyword === 'FROM' || r.keyword === ',' || r.keyword === 'USING') && (r.aliasEnd ?? r.end) === prev.end)) {
      return { context: { kind: 'table', prefix }, statement, refs };
    }
  }

  // Walk back to the clause keyword at the cursor's nesting level.
  let depth = 0;
  for (let i = before.length - 1; i >= 0; i--) {
    const t = before[i];
    if (isPunct(t, ')')) depth++;
    else if (isPunct(t, '(')) {
      if (depth > 0) {
        depth--;
        continue;
      }
      // Leaving the parenthesis the cursor is in: `INSERT INTO t (…`, `REFERENCES t (…`, `ON t (…`
      // list columns of t; `CREATE TABLE t (…` defines them; `VALUES (…` holds literals.
      const p1 = before[i - 1];
      if (upper(p1) === 'VALUES') return none;
      const ref = p1 ? refs.find((r) => r.end === p1.end) : undefined;
      if (ref && (ref.keyword === 'INTO' || ref.keyword === 'REFERENCES' || ref.keyword === 'ON')) {
        return { context: { kind: 'column', prefix, table: ref.parts }, statement, refs };
      }
      if (ref && ref.keyword === 'TABLE') return none;
      continue;
    } else if (depth === 0 && t.kind === 'word') {
      const u = t.text.toUpperCase();
      if (COLUMN_CLAUSES.has(u)) return { context: { kind: 'column', prefix }, statement, refs };
      if (OTHER_CLAUSES.has(u)) return none;
    }
  }
  return none;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Identifiers
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Whether a name can be written without quotes in SQL (`users`, `order_items`; not `order`). */
export function isPlainIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name) && !RESERVED.has(name.toUpperCase());
}

/**
 * SQL spelling of an identifier: quoted when it is not a plain identifier, or when its case
 * matters (PostgreSQL folds unquoted names to lower case, so Prisma's `"User"` must stay quoted).
 * `user` is quoted outside MySQL: PostgreSQL, SQL Server and Oracle read a bare `user` as the
 * current user, not the table.
 */
export function sqlIdentifier(name: string, engine?: string): string {
  const mysql = engine === 'mysql' || engine === 'mariadb';
  const caseMatters = (engine === 'postgresql' || engine === 'cockroachdb') && name !== name.toLowerCase();
  const currentUser = !mysql && name.toUpperCase() === 'USER';
  if (isPlainIdentifier(name) && !caseMatters && !currentUser) return name;
  return mysql ? `\`${name.replace(/`/g, '``')}\`` : `"${name.replace(/"/g, '""')}"`;
}
