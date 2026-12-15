/**
 * `dbnext scan <dir> --format html`: the standalone interactive map (src/core/htmlExport.ts). The page
 * inlines the webview bundle that the build writes next to the CLI (dist/cli.js -> dist/webview/).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildInteractiveHtml } from '../core/htmlExport';
import type { SchemaModel } from '../core/model';
import { NOTES_PATH, parseNotes } from '../core/notes';
import { VIEWS_PATH, parseViews } from '../core/views';
import { readProjectText } from './safeRead';

export interface CliHtmlOptions {
  /** Already validated with normalizeSourceLinkBase. */
  sourceLinkBase?: string;
  /** Scanned folder: its committed `.dbnext/notes.json` and `.dbnext/views.json` are included. */
  root?: string;
  /** Folder holding main.js and main.css (default: `webview` next to the CLI bundle). */
  bundleDir?: string;
  now?: Date;
  /** Hears why an existing notes / views file was not read (symbolic link, special file, too large). */
  warn?: (message: string) => void;
}

/** Thrown when dist/webview is missing; `main` prints the message without a stack trace. */
export class MissingBundleError extends Error {}

function readBundleFile(dir: string, name: string): string {
  const file = join(dir, name);
  try {
    return readFileSync(file, 'utf8');
  } catch {
    throw new MissingBundleError(`the interactive map needs the web page bundle, but ${file} is missing. Run "npm run build" (or reinstall DBNext) and try again.`);
  }
}

/** A project file through the safe reader (see safeRead.ts): never follows links into FIFOs or devices. */
function readOptional(root: string | undefined, path: string, warn?: (message: string) => void): string | undefined {
  if (!root) return undefined;
  const { text, skipped } = readProjectText(root, path);
  if (skipped) warn?.(skipped);
  return text;
}

export function renderInteractiveHtml(model: SchemaModel, options: CliHtmlOptions = {}): string {
  const dir = options.bundleDir ?? join(__dirname, 'webview');
  const notes = readOptional(options.root, NOTES_PATH, options.warn);
  const views = readOptional(options.root, VIEWS_PATH, options.warn);
  return buildInteractiveHtml({
    model,
    notes: notes === undefined ? undefined : parseNotes(notes),
    views: views === undefined ? undefined : parseViews(views),
    webviewJs: readBundleFile(dir, 'main.js'),
    webviewCss: readBundleFile(dir, 'main.css'),
    title: `${model.workspaceName || 'Database'} – DB Map`,
    generatedAt: options.now ?? new Date(),
    sourceLinkBase: options.sourceLinkBase,
  });
}
