/**
 * Control characters in names read from a repository. A table declared as
 * `CREATE TABLE "orders\x1b]52;c;…\x07"` would otherwise reach terminals verbatim through
 * `dbnext lint`, `dbnext scan --format md`, `dbnext seed` and MCP clients, where escape sequences
 * can rewrite the clipboard (OSC 52), erase lines or hide text. `buildModel` cleans every parse
 * result here, once, before resolving, so ids stay consistent and every consumer is covered.
 *
 * Rules (C0 = U+0000–U+001F, DEL = U+007F, C1 = U+0080–U+009F):
 *  - names, types and other identifiers: tab, line feed, vertical tab, form feed and carriage
 *    return become a space (no identifier contains them); every other control character is removed;
 *  - free text (comments, defaults, index predicates, warning messages, engine evidence): tab and
 *    line feed are kept, `\r\n` and a lone `\r` become `\n`, every other control character is removed;
 *  - file paths (`file` fields) are left alone: they must keep matching the files on disk (the CLI
 *    skips files whose names contain control characters).
 *
 * Pure TypeScript, no Node APIs.
 */

import type { ParseResult } from './model';

/** Matches any C0 / DEL / C1 control character. */
export const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const WHITESPACE_CONTROLS = /[\t\n\v\f\r]/g;
const TEXT_DROPPED = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/** A name or identifier without control characters (whitespace controls become spaces). */
export function cleanName(value: string): string {
  if (!CONTROL_CHAR.test(value)) return value;
  return value.replace(WHITESPACE_CONTROLS, ' ').replace(CONTROL_CHARS, '');
}

/** Free text without control characters other than tab and line feed. */
export function cleanText(value: string): string {
  if (!CONTROL_CHAR.test(value)) return value;
  return value.replace(/\r\n?/g, '\n').replace(TEXT_DROPPED, '');
}

/** `value` with control characters written as `\u001b` escapes, for messages that quote a raw name. */
export function escapeControlChars(value: string): string {
  return value.replace(CONTROL_CHARS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Keys whose string values are free text rather than names. */
const TEXT_KEYS = new Set(['comment', 'default', 'where', 'message', 'detail']);
/** Keys whose string values are paths on disk and stay as they are. */
const PATH_KEYS = new Set(['file']);

function cleanValue(value: unknown, key: string | undefined, seen: Set<object>): unknown {
  if (typeof value === 'string') {
    if (key !== undefined && PATH_KEYS.has(key)) return value;
    return key !== undefined && TEXT_KEYS.has(key) ? cleanText(value) : cleanName(value);
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const v = value[i];
      const next = cleanValue(v, key, seen);
      if (next !== v) value[i] = next;
    }
  } else {
    const record = value as Record<string, unknown>;
    for (const k of Object.keys(record)) {
      const v = record[k];
      const next = cleanValue(v, k, seen);
      if (next !== v) record[k] = next;
    }
  }
  return value;
}

/**
 * Removes control characters from every string of a parse result, in place (idempotent, so
 * results cached by the extension's scanner can go through it again). Array items inherit the
 * key of their array (`values` of an enum are names, `warnings[].message` is text).
 */
export function sanitizeParseResult(result: ParseResult): void {
  cleanValue(result, undefined, new Set());
}
