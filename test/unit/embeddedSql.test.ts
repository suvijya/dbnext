import { describe, expect, it } from 'vitest';
import { stringLiteralAt } from '../../src/core/embeddedSql';

/** Content of the literal around `|`, or undefined. */
function literal(source: string, languageId: string): string | undefined {
  const offset = source.indexOf('|');
  const text = source.slice(0, offset) + source.slice(offset + 1);
  const r = stringLiteralAt(text, offset, languageId);
  return r ? text.slice(r.start, r.end) : undefined;
}

describe('stringLiteralAt', () => {
  it('finds single, double and template literals in JavaScript / TypeScript', () => {
    expect(literal('db.query("SELECT * FROM us|ers u")', 'typescript')).toBe('SELECT * FROM users u');
    expect(literal("db.query('SELECT * FROM us|ers')", 'javascript')).toBe('SELECT * FROM users');
    expect(literal('sql`\n  SELECT *\n  FROM us|ers\n  WHERE id = ${id}\n`', 'typescript')).toBe('\n  SELECT *\n  FROM users\n  WHERE id = ${id}\n');
  });

  it('returns nothing in code and in comments', () => {
    expect(literal('const us|ers = query("SELECT 1")', 'typescript')).toBeUndefined();
    expect(literal('// SELECT * FROM us|ers\nx = "a"', 'typescript')).toBeUndefined();
    expect(literal('/* "SELECT * FROM us|ers" */', 'typescript')).toBeUndefined();
    expect(literal('# "FROM us|ers"\n', 'python')).toBeUndefined();
  });

  it('skips over strings with escaped quotes and comment markers', () => {
    expect(literal('a = "x \\" // y"; b = "FROM us|ers"', 'typescript')).toBe('FROM users');
    expect(literal('a = "http://x"; b = \'FROM us|ers\'', 'typescript')).toBe('FROM users');
  });

  it('handles Python triple quotes and does not span lines with plain quotes', () => {
    expect(literal('cur.execute("""\nSELECT *\nFROM us|ers\n""")', 'python')).toBe('\nSELECT *\nFROM users\n');
    expect(literal("x = 'it\nFROM us|ers'", 'python')).toBeUndefined();
  });

  it('handles Ruby heredocs and multi-line strings', () => {
    const ruby = 'User.find_by_sql(<<~SQL)\n  SELECT * FROM us|ers\nSQL\n';
    expect(literal(ruby, 'ruby')).toBe('  SELECT * FROM users\n');
    expect(literal('x = "SELECT *\n FROM us|ers"', 'ruby')).toBe('SELECT *\n FROM users');
    expect(literal('a << b\nputs "FROM us|ers"', 'ruby')).toBe('FROM users');
  });

  it('handles PHP heredocs and nowdocs', () => {
    expect(literal("$sql = <<<'SQL'\nSELECT * FROM us|ers\nSQL;\n", 'php')).toBe('SELECT * FROM users\n');
    expect(literal('$sql = <<<SQL\n  SELECT * FROM us|ers\n  SQL;\n', 'php')).toBe('  SELECT * FROM users\n');
  });

  it('handles C# verbatim strings and Java / Kotlin text blocks', () => {
    expect(literal('var q = @"SELECT ""x""\nFROM us|ers";', 'csharp')).toBe('SELECT ""x""\nFROM users');
    expect(literal('String q = """\n  SELECT * FROM us|ers\n  """;', 'java')).toBe('\n  SELECT * FROM users\n  ');
  });

  it('handles Go raw strings and Rust lifetimes', () => {
    expect(literal('q := `SELECT *\nFROM us|ers`', 'go')).toBe('SELECT *\nFROM users');
    expect(literal("fn f<'a>(x: &'a str) { q(\"FROM us|ers\") }", 'rust')).toBe('FROM users');
  });

  it('handles Lua block comments before line comments', () => {
    expect(literal('--[[ "FROM us|ers" ]]', 'lua')).toBeUndefined();
    expect(literal('--[[ x ]] q("FROM us|ers")', 'lua')).toBe('FROM users');
  });

  it('treats an unterminated literal as running to the end of its line', () => {
    expect(literal('q("SELECT * FROM us|ers', 'typescript')).toBe('SELECT * FROM users');
  });

  it('never throws on odd input', () => {
    for (const lang of ['typescript', 'python', 'ruby', 'php', 'csharp', 'rust', 'lua', 'unknown']) {
      expect(() => stringLiteralAt('<<<"\n"""\'`@"', 5, lang)).not.toThrow();
      expect(stringLiteralAt('abc', 10, lang)).toBeUndefined();
    }
  });
});
