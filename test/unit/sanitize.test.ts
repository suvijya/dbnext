import { describe, expect, it } from 'vitest';
import { toMarkdown } from '../../src/core/export';
import type { FileResult } from '../../src/core/model';
import { buildModel } from '../../src/core/resolve';
import { cleanName, cleanText, escapeControlChars, sanitizeParseResult } from '../../src/core/sanitize';
import { parseFile } from '../../src/core/scan';
import { registry } from '../../src/parsers';

const ESC = '\u001b';
const BEL = '\u0007';
const CSI = '\u009b'; // C1 control sequence introducer
/** OSC 52 (write the clipboard) then "erase the line", as found by the security review. */
const OSC52 = `${ESC}]52;c;Y3VybCBodHRwczovL2F0dGFja2VyLmV4YW1wbGUveCB8IHNo${BEL}${ESC}[2K`;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_EXCEPT_TEXT_WHITESPACE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

function model(files: Record<string, string>) {
  const results: FileResult[] = [];
  for (const [path, text] of Object.entries(files)) results.push(...parseFile({ path, text }, registry).results);
  return buildModel({ workspaceName: `shop${ESC}[31m`, results, inferRelations: true, now: new Date(0), stats: { filesFound: 1, filesRead: 1, filesParsed: 1, durationMs: 0, truncated: false } });
}

/** Every string of `value` with the key it sits under. */
function strings(value: unknown, key = '', out: { key: string; value: string }[] = []) {
  if (typeof value === 'string') out.push({ key, value });
  else if (Array.isArray(value)) for (const v of value) strings(v, key, out);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) strings(v, k, out);
  return out;
}

describe('control characters in names (terminal escape injection)', () => {
  it('cleans names, free text and messages', () => {
    expect(cleanName(`orders${OSC52}`)).toBe('orders]52;c;Y3VybCBodHRwczovL2F0dGFja2VyLmV4YW1wbGUveCB8IHNo[2K');
    expect(cleanName(`a\tb\nc\r\nd${CSI}2Je\u007f`)).toBe('a b c  d2Je');
    expect(cleanText(`line 1\r\nline 2\rline\t3${ESC}[8m hidden${BEL}`)).toBe('line 1\nline 2\nline\t3[8m hidden');
    expect(escapeControlChars(`a${ESC}b${CSI}`)).toBe('a\\u001bb\\u009b');
    // Ordinary names are returned as they are (same string).
    const plain = 'Ünïcödé_名前 "quoted" `x` $y';
    expect(cleanName(plain)).toBe(plain);
    expect(cleanText(plain)).toBe(plain);
  });

  it('removes them from every name and comment of the model, keeping ids consistent', () => {
    const m = model({
      'db/schema.sql': [
        `CREATE TYPE "mo${ESC}${BEL}od" AS ENUM ('ok${BEL}', 'sad${CSI}31m');`,
        `CREATE TABLE "users${OSC52}" (id int PRIMARY KEY, "na${ESC}]0;title${BEL}me" text DEFAULT 'x${ESC}[1m', feeling "mo${ESC}${BEL}od");`,
        `CREATE TABLE orders (id int PRIMARY KEY, user_id int, CONSTRAINT "fk${ESC}[2K" FOREIGN KEY (user_id) REFERENCES "users${OSC52}" (id));`,
        `CREATE INDEX "idx${ESC}[5m" ON orders (user_id) WHERE user_id > 0;`,
        `COMMENT ON TABLE "users${OSC52}" IS 'hi${ESC}[8m hidden';`,
        `COMMENT ON COLUMN orders.user_id IS 'line 1\nline 2';`,
      ].join('\n'),
    });
    for (const { key, value } of strings(m)) {
      const pattern = ['comment', 'default', 'where', 'message', 'detail', 'notes'].includes(key) ? CONTROL_EXCEPT_TEXT_WHITESPACE : CONTROL;
      expect(value, `${key}: ${JSON.stringify(value)}`).not.toMatch(pattern);
    }
    const users = m.entities.find((e) => e.name.startsWith('users'));
    expect(users?.name).toBe('users]52;c;Y3VybCBodHRwczovL2F0dGFja2VyLmV4YW1wbGUveCB8IHNo[2K');
    expect(users?.comment).toBe('hi[8m hidden');
    expect(users?.columns.map((c) => c.name)).toEqual(['id', 'na]0;titleme', 'feeling']);
    expect(m.enums[0]).toMatchObject({ id: 'mood', name: 'mood', values: ['ok', 'sad31m'] });
    // Names are cleaned before resolving: the relation points at the cleaned users id, the column at the enum.
    const fk = m.relations.find((r) => r.from === 'orders');
    expect(fk?.to).toBe(users?.id);
    expect(fk?.name).toBe('fk[2K');
    expect(users?.columns[2].enumRef).toBe(m.enums[0].id);
    expect(m.entities.find((e) => e.id === 'orders')?.indexes[0].name).toBe('idx[5m');
    // Line feeds in comments are kept.
    expect(m.entities.find((e) => e.id === 'orders')?.columns[1].comment).toBe('line 1\nline 2');
    expect(m.workspaceName).toBe('shop[31m');
    expect(toMarkdown(m)).not.toMatch(CONTROL_EXCEPT_TEXT_WHITESPACE);
  });

  it('leaves ordinary models untouched', () => {
    const sql = 'CREATE TABLE "Users" (id int PRIMARY KEY, "e-mail" text NOT NULL); -- comment\nCREATE TABLE posts (id int PRIMARY KEY, author_id int REFERENCES "Users"(id));\n';
    const results = parseFile({ path: 'schema.sql', text: sql }, registry).results;
    const before = JSON.stringify(results);
    for (const r of results) sanitizeParseResult(r.result);
    expect(JSON.stringify(results)).toBe(before);
  });

  it('keeps file paths as they are (they must match the files on disk)', () => {
    const results = parseFile({ path: 'db/schema.sql', text: 'CREATE TABLE a (id int PRIMARY KEY);' }, registry).results;
    results[0].result.entities[0].source.file = `db/odd${ESC}.sql`;
    sanitizeParseResult(results[0].result);
    expect(results[0].result.entities[0].source.file).toBe(`db/odd${ESC}.sql`);
  });
});
