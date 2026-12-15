/**
 * Strict reader for the YAML subset used by action.yml and GitHub workflow files: block mappings and
 * sequences, plain / quoted scalars, `|` and `>` block scalars, `[a, b]` flow sequences and comments.
 * Throws with a line number on anything else (tabs, bad indentation, duplicate keys, `key: a: b`,
 * unterminated quotes, anchors, tags…), so a file it accepts is well-formed YAML. Scalars stay strings.
 * Test helper only (the repository has no YAML dependency).
 */

export type Yaml = string | null | Yaml[] | { [key: string]: Yaml };

interface Line {
  no: number;
  raw: string;
}

/** Index of a `#` comment in `text` (outside quotes, at the start or after whitespace), or -1. */
function commentStart(text: string): number {
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") i++;
        else quote = '';
      } else if (ch === '\\' && quote === '"') i++;
    } else if ((ch === '"' || ch === "'") && (i === 0 || /[\s:[{,-]/.test(text[i - 1]))) {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return i;
    }
  }
  return -1;
}

function stripComment(text: string): string {
  const at = commentStart(text);
  return (at < 0 ? text : text.slice(0, at)).trimEnd();
}

const indentOf = (raw: string): number => raw.length - raw.trimStart().length;

class Parser {
  private i = 0;
  constructor(private readonly lines: Line[]) {}

  private fail(message: string, line = this.lines[this.i]): never {
    throw new Error(`YAML line ${line?.no ?? 'EOF'}: ${message}`);
  }

  /** Next line with content (skips blank and comment-only lines). */
  private peek(): { indent: number; text: string; line: Line } | undefined {
    while (this.i < this.lines.length) {
      const line = this.lines[this.i];
      const text = stripComment(line.raw).trim();
      if (text) return { indent: indentOf(line.raw), text, line };
      this.i++;
    }
    return undefined;
  }

  parseDocument(): Yaml {
    const first = this.peek();
    if (!first) return null;
    if (first.indent !== 0) this.fail('the document must start at column 0', first.line);
    const value = this.parseBlock(0);
    const rest = this.peek();
    if (rest) this.fail('unexpected content', rest.line);
    return value;
  }

  private parseBlock(minIndent: number): Yaml {
    const next = this.peek();
    if (!next || next.indent < minIndent) return null;
    return next.text === '-' || next.text.startsWith('- ') ? this.parseSequence(next.indent) : this.parseMapping(next.indent);
  }

  private parseMapping(indent: number): { [key: string]: Yaml } {
    const out: { [key: string]: Yaml } = {};
    for (;;) {
      const next = this.peek();
      if (!next || next.indent < indent) return out;
      if (next.indent > indent) this.fail('unexpected indentation');
      if (next.text === '-' || next.text.startsWith('- ')) return out; // a compact sequence ended
      const m = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s'"#&*!|>%@`{[\]},-][^:]*?|-[^\s:][^:]*?)\s*:(?:\s+(.*))?$/.exec(next.text);
      if (!m) this.fail(`expected "key: value", got '${next.text}'`);
      const key = parseScalar(m[1], () => this.fail('bad key'));
      if (typeof key !== 'string') this.fail('keys must be scalars');
      if (Object.prototype.hasOwnProperty.call(out, key)) this.fail(`duplicate key '${key}'`);
      this.i++;
      const rest = m[2]?.trim() ?? '';
      if (!rest) {
        const child = this.peek();
        if (child && child.indent === indent && (child.text === '-' || child.text.startsWith('- '))) out[key] = this.parseSequence(indent);
        else out[key] = this.parseBlock(indent + 1);
      } else if (/^[|>][+-]?$/.test(rest)) {
        out[key] = this.blockScalar(indent, rest);
      } else {
        out[key] = parseScalar(rest, (msg) => this.fail(msg, next.line));
      }
    }
  }

  private parseSequence(indent: number): Yaml[] {
    const out: Yaml[] = [];
    for (;;) {
      const next = this.peek();
      if (!next || next.indent < indent) return out;
      if (next.indent > indent) this.fail('unexpected indentation');
      if (!(next.text === '-' || next.text.startsWith('- '))) return out;
      const item = next.text.slice(1).trim();
      if (!item) {
        this.i++;
        out.push(this.parseBlock(indent + 1));
      } else if (/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s'"#&*!|>%@`{[\]},][^:]*?)\s*:(\s|$)/.test(item)) {
        // `- key: value`: the item is a mapping whose keys line up with `key`.
        const raw = next.line.raw;
        const dash = raw.indexOf('-');
        const column = dash + 1 + (raw.slice(dash + 1).length - raw.slice(dash + 1).trimStart().length);
        this.lines[this.i] = { ...next.line, raw: ' '.repeat(column) + raw.slice(column) };
        out.push(this.parseMapping(column));
      } else {
        this.i++;
        out.push(parseScalar(item, (msg) => this.fail(msg, next.line)));
      }
    }
  }

  /** `|` / `>` block scalar below a key at `parentIndent`. */
  private blockScalar(parentIndent: number, header: string): string {
    const body: string[] = [];
    let indent = -1;
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i].raw;
      if (raw.trim()) {
        const ind = indentOf(raw);
        if (ind <= parentIndent) break;
        if (indent < 0) indent = ind;
        if (ind < indent) this.fail('block scalar line is less indented than the first one');
        body.push(raw.slice(indent));
      } else {
        body.push('');
      }
      this.i++;
    }
    while (body.length && !body[body.length - 1]) body.pop();
    let text = '';
    if (header[0] === '|') {
      text = body.join('\n');
    } else {
      // Folded: lines join with a space; blank and more-indented lines keep their line breaks.
      body.forEach((l, n) => {
        if (n === 0) text = l;
        else if (!l || /^\s/.test(l) || /^\s/.test(body[n - 1]) || !body[n - 1]) text += `\n${l}`;
        else text += ` ${l}`;
      });
    }
    return header.endsWith('-') ? text : `${text}\n`;
  }
}

/** A flow or inline scalar: quoted strings, `[a, b]`, or a plain scalar. */
function parseScalar(text: string, fail: (message: string) => never): Yaml {
  const s = text.trim();
  if (s.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(s)) fail(`unterminated or trailing text after a double-quoted string: ${s}`);
    return JSON.parse(s) as string;
  }
  if (s.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(s)) fail(`unterminated or trailing text after a single-quoted string: ${s}`);
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('[')) {
    if (!s.endsWith(']')) fail(`unterminated flow sequence: ${s}`);
    const inner = s.slice(1, -1).trim();
    return inner ? inner.split(',').map((p) => parseScalar(p, fail)) : [];
  }
  if (/^[{&*!|>%@`]/.test(s)) fail(`unsupported or reserved indicator at the start of '${s}'`);
  if (/:(\s|$)/.test(s)) fail(`"key: value" inside a plain scalar ('${s}'): quote it`);
  if (s === '~' || s === 'null') return null;
  return s;
}

export function parseYaml(source: string): Yaml {
  const lines = source
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((raw, i) => {
      if (/^ *\t/.test(raw) && raw.trim()) throw new Error(`YAML line ${i + 1}: tab in indentation`);
      return { no: i + 1, raw };
    });
  return new Parser(lines).parseDocument();
}

/** Narrowing helpers for assertions. */
export function asMap(value: Yaml | undefined, what: string): { [key: string]: Yaml } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${what} is not a mapping`);
  return value;
}

export function asList(value: Yaml | undefined, what: string): Yaml[] {
  if (!Array.isArray(value)) throw new Error(`${what} is not a sequence`);
  return value;
}
