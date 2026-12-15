import { describe, expect, it } from 'vitest';
import {
  completionContext,
  identifierAt,
  isPlainIdentifier,
  sqlIdentifier,
  statementAt,
  tableRefs,
  tokenizeSql,
  type SqlCompletion,
} from '../../src/core/sqlContext';

/** Splits `SELECT u.| FROM users u` into the text and the cursor offset (`|`). */
function cursor(s: string): { text: string; offset: number } {
  const offset = s.indexOf('|');
  if (offset < 0) throw new Error('no cursor');
  return { text: s.slice(0, offset) + s.slice(offset + 1), offset };
}

function refsOf(sql: string) {
  return tableRefs(statementAt(sql, 0, 1e6).tokens).map((r) => (r.alias ? `${r.parts.join('.')} ${r.alias}` : r.parts.join('.')));
}

function context(s: string): SqlCompletion {
  const { text, offset } = cursor(s);
  return completionContext(text, offset).context;
}

describe('tokenizeSql', () => {
  it('splits words, quoted identifiers, strings, numbers and punctuation', () => {
    const t = tokenizeSql(`SELECT "User".id, [Order Items].x, \`t\`.y FROM a WHERE s = 'it''s' AND n > 1.5`);
    expect(t.map((x) => `${x.kind}:${x.value}`)).toEqual([
      'word:SELECT', 'quoted:User', 'punct:.', 'word:id', 'punct:,', 'quoted:Order Items', 'punct:.', 'word:x', 'punct:,',
      'quoted:t', 'punct:.', 'word:y', 'word:FROM', 'word:a', 'word:WHERE', 'word:s', 'punct:=', "string:'it''s'", 'word:AND',
      'word:n', 'punct:>', 'number:1.5',
    ]);
  });

  it('keeps comments as tokens and marks line comments and unterminated strings open', () => {
    const t = tokenizeSql("a -- note\n/* block */ 'open");
    expect(t.map((x) => [x.kind, x.open])).toEqual([
      ['word', false],
      ['comment', true],
      ['comment', false],
      ['string', true],
    ]);
  });

  it('treats array brackets and subscripts as punctuation, not identifiers', () => {
    expect(tokenizeSql('int[] a[1]').map((x) => x.kind)).toEqual(['word', 'punct', 'punct', 'word', 'punct', 'number', 'punct']);
  });

  it('never throws on unterminated input', () => {
    for (const s of ['"abc', '`x', "'", '/* x', '[abc', '--']) expect(() => tokenizeSql(s)).not.toThrow();
  });
});

describe('statementAt', () => {
  it('finds the statement around the cursor between semicolons', () => {
    const { text, offset } = cursor('SELECT 1;\nSELECT * FROM us|ers;\nSELECT 2;');
    const s = statementAt(text, offset);
    expect(s.tokens.map((t) => t.text).join(' ')).toBe('SELECT * FROM users');
  });

  it('starts a new statement after a blank line (scratch files without semicolons)', () => {
    const { text, offset } = cursor('SELECT * FROM a x\n\nSELECT * FROM b y WHERE y.|');
    expect(refsOf(text.slice(statementAt(text, offset).start))).toEqual(['b y']);
    const blank = cursor('SELECT * FROM a\n\n|');
    expect(statementAt(blank.text, blank.offset).tokens).toEqual([]);
  });

  it('does not split at blank lines inside parentheses', () => {
    const { text, offset } = cursor('CREATE TABLE t (\n  a int,\n\n  b| int\n)');
    expect(statementAt(text, offset).tokens[0].text).toBe('CREATE');
  });

  it('splits T-SQL batches at GO lines', () => {
    const { text, offset } = cursor('SELECT * FROM a\nGO\nSELECT * FROM b WHERE |');
    expect(statementAt(text, offset).tokens.map((t) => t.text).join(' ')).toBe('SELECT * FROM b WHERE');
  });

  it('reports a cursor inside strings and comments', () => {
    let c = cursor("SELECT 'abc|' FROM t");
    expect(statementAt(c.text, c.offset).inside).toBe('string');
    c = cursor('SELECT 1 -- note|');
    expect(statementAt(c.text, c.offset).inside).toBe('comment');
    c = cursor("SELECT 'abc'| FROM t");
    expect(statementAt(c.text, c.offset).inside).toBeUndefined();
  });

  it('only looks at a window around the cursor in huge texts', () => {
    const big = `${'SELECT 1;\n'.repeat(50_000)}SELECT * FROM users WHERE |`;
    const { text, offset } = cursor(big);
    const t0 = Date.now();
    expect(statementAt(text, offset).tokens.map((t) => t.text).join(' ')).toBe('SELECT * FROM users WHERE');
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe('tableRefs', () => {
  it('reads FROM / JOIN tables with implicit and AS aliases', () => {
    expect(refsOf('SELECT * FROM users u JOIN orders AS o ON o.user_id = u.id LEFT OUTER JOIN items ON true')).toEqual(['users u', 'orders o', 'items']);
  });

  it('reads comma separated FROM lists', () => {
    expect(refsOf('SELECT * FROM users u, orders o, items WHERE 1 = 1')).toEqual(['users u', 'orders o', 'items']);
  });

  it('reads schema-qualified and quoted names', () => {
    expect(refsOf('SELECT * FROM auth.users au JOIN "public"."User" pu ON true JOIN [dbo].[Order Items] oi ON true')).toEqual([
      'auth.users au',
      'public.User pu',
      'dbo.Order Items oi',
    ]);
  });

  it('reads INSERT INTO, UPDATE, DELETE FROM, ALTER / DROP / TRUNCATE TABLE and REFERENCES', () => {
    expect(refsOf('INSERT INTO users (id, name) VALUES (1, 2)')).toEqual(['users']);
    expect(refsOf('UPDATE users u SET name = 1 WHERE u.id = 2')).toEqual(['users u']);
    expect(refsOf('DELETE FROM sessions WHERE expired')).toEqual(['sessions']);
    expect(refsOf('ALTER TABLE ONLY users ADD COLUMN x int')).toEqual(['users']);
    expect(refsOf('DROP TABLE IF EXISTS old_users CASCADE')).toEqual(['old_users']);
    expect(refsOf('TRUNCATE TABLE logs')).toEqual(['logs']);
    expect(refsOf('CREATE TABLE IF NOT EXISTS posts (author_id int REFERENCES users (id) ON DELETE CASCADE ON UPDATE CASCADE)')).toEqual(['posts', 'users']);
  });

  it('accepts tables named like non-reserved keywords', () => {
    expect(refsOf('SELECT * FROM action a JOIN key k ON true JOIN value ON true')).toEqual(['action a', 'key k', 'value']);
    expect(refsOf('CREATE TEMP TABLE t (a int) ON COMMIT DROP')).toEqual(['t']);
  });

  it('does not take keywords for aliases', () => {
    expect(refsOf('SELECT * FROM users WHERE id = 1')).toEqual(['users']);
    expect(refsOf('SELECT * FROM users ORDER BY id LIMIT 1')).toEqual(['users']);
    expect(refsOf('SELECT * FROM a NATURAL JOIN b')).toEqual(['a', 'b']);
    expect(refsOf('SELECT * FROM users FOR UPDATE')).toEqual(['users']);
  });

  it('ignores the false friends of FROM and UPDATE', () => {
    expect(refsOf('SELECT EXTRACT(YEAR FROM created_at), TRIM(BOTH FROM name) FROM events')).toEqual(['events']);
    expect(refsOf('SELECT * FROM a WHERE x IS DISTINCT FROM y')).toEqual(['a']);
    expect(refsOf('INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2')).toEqual(['t']);
    expect(refsOf('INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2')).toEqual(['t']);
  });

  it('keeps sub-query tables and skips the sub-query itself', () => {
    expect(refsOf('SELECT * FROM (SELECT * FROM users) sub JOIN orders o ON o.uid = sub.id WHERE EXISTS (SELECT 1 FROM items i)')).toEqual([
      'users',
      'orders o',
      'items i',
    ]);
  });

  it('reads the table of CREATE INDEX / TRIGGER … ON and GRANT … ON, not join conditions of views', () => {
    expect(refsOf('CREATE UNIQUE INDEX ix ON users (email)')).toEqual(['users']);
    expect(refsOf('CREATE TRIGGER t BEFORE INSERT OR UPDATE ON users FOR EACH ROW EXECUTE FUNCTION f()')).toEqual(['users']);
    expect(refsOf('GRANT SELECT, UPDATE ON accounts TO app')).toEqual(['accounts']);
    expect(refsOf('CREATE VIEW v AS SELECT * FROM a JOIN b ON a.id = b.aid')).toEqual(['a', 'b']);
  });
});

describe('identifierAt', () => {
  const at = (s: string) => {
    const { text, offset } = cursor(s);
    return identifierAt(statementAt(text, offset).tokens, offset);
  };

  it('returns the dotted chain and the part under the cursor', () => {
    expect(at('SELECT u.em|ail FROM users u')).toMatchObject({ parts: ['u', 'email'], index: 1 });
    expect(at('SELECT |u.email FROM users u')).toMatchObject({ parts: ['u', 'email'], index: 0 });
    expect(at('SELECT * FROM auth.us|ers')).toMatchObject({ parts: ['auth', 'users'], index: 1 });
    expect(at('SELECT * FROM "Us|er"')).toMatchObject({ parts: ['User'], index: 0 });
  });

  it('accepts a cursor right after the word (go to definition) and nothing on punctuation', () => {
    expect(at('SELECT * FROM users|')).toMatchObject({ parts: ['users'] });
    expect(at('SELECT * FROM users WHERE a =| 1')).toBeUndefined();
  });

  it('gives the source range of the hovered part', () => {
    const { text, offset } = cursor('SELECT o.tot|al FROM orders o');
    const id = identifierAt(statementAt(text, offset).tokens, offset)!;
    expect(text.slice(id.start, id.end)).toBe('total');
  });
});

describe('completionContext', () => {
  it('offers tables after FROM / JOIN / INTO / UPDATE / TABLE / REFERENCES', () => {
    expect(context('SELECT * FROM |')).toEqual({ kind: 'table', prefix: '' });
    expect(context('SELECT * FROM us|')).toEqual({ kind: 'table', prefix: 'us' });
    expect(context('SELECT * FROM users u JOIN |')).toEqual({ kind: 'table', prefix: '' });
    expect(context('INSERT INTO |')).toEqual({ kind: 'table', prefix: '' });
    expect(context('UPDATE o|')).toEqual({ kind: 'table', prefix: 'o' });
    expect(context('ALTER TABLE |')).toEqual({ kind: 'table', prefix: '' });
    expect(context('DROP TABLE IF EXISTS |')).toEqual({ kind: 'table', prefix: '' });
    expect(context('CREATE TABLE a (b int REFERENCES |')).toEqual({ kind: 'table', prefix: '' });
  });

  it('offers the next table of a FROM list but nothing at the alias position', () => {
    expect(context('SELECT * FROM users u, |')).toEqual({ kind: 'table', prefix: '' });
    expect(context('SELECT * FROM users |')).toEqual({ kind: 'none' });
    expect(context('SELECT a, | FROM users')).toEqual({ kind: 'column', prefix: '' });
  });

  it('offers members after `qualifier.`', () => {
    expect(context('SELECT u.| FROM users u')).toEqual({ kind: 'member', qualifier: ['u'], prefix: '' });
    expect(context('SELECT u.na| FROM users u')).toEqual({ kind: 'member', qualifier: ['u'], prefix: 'na' });
    expect(context('SELECT * FROM auth.|')).toEqual({ kind: 'member', qualifier: ['auth'], prefix: '' });
    expect(context('SELECT public.users.| FROM public.users')).toEqual({ kind: 'member', qualifier: ['public', 'users'], prefix: '' });
    expect(context('SELECT "User".| FROM "User"')).toEqual({ kind: 'member', qualifier: ['User'], prefix: '' });
  });

  it('offers bare columns in SELECT, WHERE, ON, SET, GROUP / ORDER BY, HAVING, RETURNING', () => {
    expect(context('SELECT | FROM users')).toEqual({ kind: 'column', prefix: '' });
    expect(context('SELECT id, na| FROM users')).toEqual({ kind: 'column', prefix: 'na' });
    expect(context('SELECT * FROM users WHERE |')).toEqual({ kind: 'column', prefix: '' });
    expect(context('SELECT * FROM users WHERE id = 1 AND |')).toEqual({ kind: 'column', prefix: '' });
    expect(context('SELECT * FROM a JOIN b ON |')).toEqual({ kind: 'column', prefix: '' });
    expect(context('UPDATE users SET |')).toEqual({ kind: 'column', prefix: '' });
    expect(context('SELECT * FROM users ORDER BY |')).toEqual({ kind: 'column', prefix: '' });
    expect(context('SELECT count(|) FROM users')).toEqual({ kind: 'column', prefix: '' });
    expect(context('DELETE FROM users WHERE id = 1 RETURNING |')).toEqual({ kind: 'column', prefix: '' });
  });

  it('offers the columns of the table of INSERT INTO t (…) and REFERENCES t (…)', () => {
    expect(context('INSERT INTO users (id, |')).toEqual({ kind: 'column', prefix: '', table: ['users'] });
    expect(context('CREATE TABLE a (b int REFERENCES auth.users (|')).toEqual({ kind: 'column', prefix: '', table: ['auth', 'users'] });
  });

  it('offers nothing in strings, comments, VALUES, column definitions or LIMIT', () => {
    expect(context("SELECT * FROM users WHERE name = 'ab|")).toEqual({ kind: 'none' });
    expect(context('SELECT * FROM users -- FROM |')).toEqual({ kind: 'none' });
    expect(context('INSERT INTO users (id) VALUES (|')).toEqual({ kind: 'none' });
    expect(context('CREATE TABLE users (|')).toEqual({ kind: 'none' });
    expect(context('SELECT * FROM users LIMIT |')).toEqual({ kind: 'none' });
    expect(context('|')).toEqual({ kind: 'none' });
  });

  it('returns the statement refs with their aliases for resolution', () => {
    const { text, offset } = cursor('SELECT o.| FROM users u JOIN orders AS o ON o.uid = u.id; SELECT 1 FROM other x');
    const { refs } = completionContext(text, offset);
    expect(refs.map((r) => [r.parts.join('.'), r.alias])).toEqual([
      ['users', 'u'],
      ['orders', 'o'],
    ]);
  });
});

describe('identifiers', () => {
  it('quotes only when needed', () => {
    expect(isPlainIdentifier('order_items')).toBe(true);
    expect(isPlainIdentifier('Order Items')).toBe(false);
    expect(isPlainIdentifier('order')).toBe(false); // reserved word
    expect(sqlIdentifier('users')).toBe('users');
    expect(sqlIdentifier('User', 'postgresql')).toBe('"User"');
    expect(sqlIdentifier('User', 'mysql')).toBe('User');
    expect(sqlIdentifier('order items', 'mysql')).toBe('`order items`');
    expect(sqlIdentifier('we"ird')).toBe('"we""ird"');
    expect(sqlIdentifier('user', 'postgresql')).toBe('"user"');
    expect(sqlIdentifier('user', 'mysql')).toBe('user');
  });
});
