/**
 * Finds the string literal around a cursor in source code of any language, so SQL embedded in
 * strings (`db.query("SELECT … FROM users u")`, Python `"""…"""`, Ruby `<<~SQL` heredocs, C#
 * `@"…"`, JS template literals, Go raw strings…) can get schema hovers.
 *
 * A small per-language lexer that only knows comments and string delimiters; it is approximate by
 * design (no interpolation nesting, no raw-string hash counts) and never throws. Pure.
 */

interface Syntax {
  lineComments: readonly string[];
  blockComments: readonly (readonly [string, string])[];
  /** `'…'` is a string (false for Rust, where `'a` is a lifetime). */
  singleQuotes: boolean;
  /** `'…'` and `"…"` may span lines (Ruby, PHP, Rust, Elixir, shell…). */
  multiline: boolean;
  /** `"""…"""` / `'''…'''` (Python, Kotlin, Scala, Java text blocks, Swift, C# raw strings…). */
  triple: boolean;
  /** `` `…` `` strings (JS template literals, Go raw strings). */
  backticks: boolean;
  /** `<<~SQL` (Ruby), `<<<SQL` (PHP), `<<'EOF'` (shell, Perl) heredocs. */
  heredocs: boolean;
  /** C# verbatim strings `@"…"` (doubled quotes, no backslash escapes). */
  verbatim: boolean;
}

const C_LIKE: Syntax = {
  lineComments: ['//'],
  blockComments: [['/*', '*/']],
  singleQuotes: true,
  multiline: false,
  triple: false,
  backticks: false,
  heredocs: false,
  verbatim: false,
};

const HASH: Syntax = { ...C_LIKE, lineComments: ['#'], blockComments: [] };

function syntaxFor(languageId: string): Syntax {
  switch (languageId) {
    case 'javascript':
    case 'javascriptreact':
    case 'typescript':
    case 'typescriptreact':
    case 'vue':
    case 'svelte':
    case 'astro':
    case 'go':
      return { ...C_LIKE, backticks: true };
    case 'python':
      return { ...HASH, triple: true };
    case 'ruby':
      return { ...HASH, blockComments: [['=begin', '=end']], multiline: true, heredocs: true };
    case 'php':
      return { ...C_LIKE, lineComments: ['//', '#'], multiline: true, heredocs: true };
    case 'shellscript':
    case 'perl':
      return { ...HASH, multiline: true, heredocs: true };
    case 'elixir':
      return { ...HASH, multiline: true, triple: true };
    case 'java':
    case 'kotlin':
    case 'scala':
    case 'groovy':
    case 'swift':
    case 'dart':
    case 'julia':
      return { ...C_LIKE, triple: true };
    case 'csharp':
      return { ...C_LIKE, triple: true, verbatim: true };
    case 'rust':
      return { ...C_LIKE, singleQuotes: false, multiline: true };
    case 'lua':
      return { ...C_LIKE, lineComments: ['--'], blockComments: [['--[[', ']]']] };
    default:
      return { ...C_LIKE, backticks: true };
  }
}

export interface LiteralRange {
  /** Offset of the first character of the string content (after the opening delimiter). */
  start: number;
  /** Offset after the last character of the content (before the closing delimiter). */
  end: number;
}

/** Files bigger than this are lexed from a line this far before the cursor only. */
const MAX_SCAN = 200_000;

interface Opened {
  contentStart: number;
  /** Finds the end of the content and the offset after the closing delimiter. */
  close(text: string): { contentEnd: number; next: number };
}

function closeSimple(text: string, from: number, quote: string, opts: { escapes: boolean; doubled: boolean; multiline: boolean }) {
  let j = from;
  while (j < text.length) {
    const c = text[j];
    if (opts.escapes && c === '\\') {
      j += 2;
      continue;
    }
    if (c === quote) {
      if (opts.doubled && text[j + 1] === quote) {
        j += 2;
        continue;
      }
      return { contentEnd: j, next: j + 1 };
    }
    if (c === '\n' && !opts.multiline) return { contentEnd: j, next: j };
    j++;
  }
  return { contentEnd: text.length, next: text.length };
}

const HEREDOC = /^(?:<<<[ \t]*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1|<<([~-]?)(["'`]?)([A-Z_][A-Z0-9_]*)\4)/;

function openAt(text: string, i: number, s: Syntax): Opened | undefined {
  const c = text[i];
  if (s.verbatim && (c === '@' || c === '$')) {
    const m = /^(?:@\$?|\$@)"/.exec(text.slice(i, i + 3));
    if (m) {
      const start = i + m[0].length;
      return { contentStart: start, close: (t) => closeSimple(t, start, '"', { escapes: false, doubled: true, multiline: true }) };
    }
  }
  if (s.triple && (c === '"' || c === "'") && text[i + 1] === c && text[i + 2] === c) {
    const delim = c + c + c;
    const start = i + 3;
    return {
      contentStart: start,
      close: (t) => {
        const e = t.indexOf(delim, start);
        return e < 0 ? { contentEnd: t.length, next: t.length } : { contentEnd: e, next: e + 3 };
      },
    };
  }
  if (s.heredocs && c === '<' && text[i + 1] === '<') {
    const m = HEREDOC.exec(text.slice(i, i + 80));
    if (m) {
      const id = m[2] ?? m[5];
      const nl = text.indexOf('\n', i);
      if (nl < 0) return undefined;
      const start = nl + 1;
      const terminator = new RegExp(`^[ \\t]*${id}\\b[;,)]?[ \\t]*\\r?$`, 'm');
      return {
        contentStart: start,
        close: (t) => {
          terminator.lastIndex = 0;
          const rest = t.slice(start);
          const e = terminator.exec(rest);
          return e ? { contentEnd: start + e.index, next: start + e.index + e[0].length } : { contentEnd: t.length, next: t.length };
        },
      };
    }
  }
  if (c === '"' || (c === "'" && s.singleQuotes)) {
    const start = i + 1;
    return { contentStart: start, close: (t) => closeSimple(t, start, c, { escapes: true, doubled: false, multiline: s.multiline }) };
  }
  if (c === '`' && s.backticks) {
    const start = i + 1;
    return { contentStart: start, close: (t) => closeSimple(t, start, '`', { escapes: true, doubled: false, multiline: true }) };
  }
  return undefined;
}

/**
 * The content range of the string literal that contains `offset`, or undefined when the offset is
 * in code or in a comment. `languageId` is a VS Code language id; unknown languages get a C-like
 * syntax with backtick strings.
 */
export function stringLiteralAt(text: string, offset: number, languageId: string): LiteralRange | undefined {
  if (offset < 0 || offset > text.length) return undefined;
  const s = syntaxFor(languageId);
  let i = 0;
  if (offset > MAX_SCAN) {
    const nl = text.indexOf('\n', offset - MAX_SCAN);
    i = nl < 0 ? 0 : nl + 1;
  }
  while (i < text.length && i <= offset) {
    // Block comments first: Lua's `--[[` starts with the line comment `--`.
    const block = s.blockComments.find(([open]) => text.startsWith(open, i));
    const line = block ? undefined : s.lineComments.find((p) => text.startsWith(p, i));
    if (block) {
      const close = text.indexOf(block[1], i + block[0].length);
      const end = close < 0 ? text.length : close + block[1].length;
      if (offset < end) return undefined;
      i = end;
      continue;
    }
    if (line) {
      const nl = text.indexOf('\n', i);
      const end = nl < 0 ? text.length : nl;
      if (offset <= end) return undefined;
      i = end;
      continue;
    }
    const opened = openAt(text, i, s);
    if (opened) {
      const { contentEnd, next } = opened.close(text);
      if (offset >= opened.contentStart && offset <= contentEnd) return { start: opened.contentStart, end: contentEnd };
      if (offset < opened.contentStart) return undefined; // on the opening delimiter
      i = Math.max(next, i + 1);
      continue;
    }
    i++;
  }
  return undefined;
}
