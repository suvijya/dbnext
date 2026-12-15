/**
 * Reading files of a scanned project without trusting it. A repository can contain symbolic links
 * to FIFOs, named pipes or devices (`/dev/zero`) and huge files; `readFileSync` follows links and
 * reads until the end, so one planted `.dbnext/notes.json` used to hang `dbnext mcp` forever.
 * Every file the CLI reads from a project goes through `readRegularFile`: regular files only (no
 * symbolic link, FIFO, socket or device), opened without blocking, and never more than a size cap.
 * Node only.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

/** Cap for small configuration files: `.dbnext/notes.json`, `.dbnext/views.json`, `.vscode/settings.json`. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

/** VS Code workspace settings of a scanned folder (`dbnext.*` scan settings and lint rules). */
export const SETTINGS_PATH = '.vscode/settings.json';

/** The path exists but is not something DBNext reads: `reason` says why. */
export class UnsafeFileError extends Error {
  constructor(
    readonly reason: 'link' | 'special' | 'too-large',
    message: string,
    /** Size in bytes, for `too-large`. */
    readonly size?: number,
  ) {
    super(message);
  }
}

// O_NONBLOCK: a FIFO swapped in after the lstat check must not make `open` wait for a writer.
// O_NOFOLLOW: nor may a symbolic link swapped in. Neither exists on Windows (0 there).
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);

function formatLimit(bytes: number): string {
  return bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0 ? `${bytes / 1024 / 1024} MB` : `${Math.round(bytes / 1024)} KB`;
}

/**
 * The bytes of `path` when it is a regular file of at most `maxBytes`. Throws `UnsafeFileError`
 * for symbolic links, special files and larger files, and the file system error otherwise
 * (ENOENT, EACCES…).
 */
export function readRegularFile(path: string, maxBytes: number): Buffer {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) throw new UnsafeFileError('link', 'it is a symbolic link');
  if (!st.isFile()) throw new UnsafeFileError('special', 'it is not a regular file');
  if (st.size > maxBytes) throw new UnsafeFileError('too-large', `it is larger than ${formatLimit(maxBytes)}`, st.size);
  const fd = openSync(path, OPEN_FLAGS);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new UnsafeFileError('special', 'it is not a regular file');
    // One byte more than allowed: a file that grew since the check is rejected, not read whole.
    const buffer = Buffer.alloc(Math.min(opened.size, maxBytes) + 1);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
      if (length === buffer.length) break;
    }
    if (length > maxBytes) throw new UnsafeFileError('too-large', `it is larger than ${formatLimit(maxBytes)}`, length);
    return buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

function errorCode(e: unknown): string | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Short reason for a read failure, for warnings: `it is a symbolic link`, `EACCES`… */
export function readFailure(e: unknown): string {
  if (e instanceof UnsafeFileError) return e.message;
  return errorCode(e) ?? (e instanceof Error ? e.message : String(e));
}

/** The path does not exist (or a parent is not a folder): nothing to report. */
export function isMissing(e: unknown): boolean {
  const code = errorCode(e);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export interface ProjectText {
  /** UTF-8 content without a byte order mark; undefined when the file is missing or was skipped. */
  text?: string;
  /** Why an existing file was not read (symbolic link, not a regular file, too large, unreadable). */
  skipped?: string;
}

/** Reads `<root>/<rel>` (`rel` with forward slashes), a small UTF-8 file such as `.dbnext/notes.json`. */
export function readProjectText(root: string, rel: string, maxBytes = MAX_CONFIG_BYTES): ProjectText {
  try {
    const text = readRegularFile(join(root, ...rel.split('/')), maxBytes).toString('utf8');
    return { text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text };
  } catch (e) {
    return isMissing(e) ? {} : { skipped: `${rel} was ignored: ${readFailure(e)}` };
  }
}
