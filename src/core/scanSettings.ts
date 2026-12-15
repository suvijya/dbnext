/**
 * The `dbnext.*` settings that shape a scan, validated the same way for the extension (from
 * `workspace.getConfiguration`) and the CLI (from `<dir>/.vscode/settings.json`), so the MCP server
 * and `dbnext lint` see the same tables as the DB Map. Pure TypeScript, no Node or VS Code APIs.
 */

import { SOURCE_KINDS, type SourceKind } from './model';

export interface ScanSettings {
  inferRelations: boolean;
  /** `dbnext.exclude` globs, on top of the built-in DEFAULT_EXCLUDES (`files.exclude` is added by the caller). */
  exclude: string[];
  disabledSources: SourceKind[];
  maxFiles: number;
  maxFileSizeKB: number;
}

export const DEFAULT_MAX_FILES = 5000;
export const DEFAULT_MAX_FILE_SIZE_KB = 2048;

export function settingStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim());
}

function int(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

/** Reads the scan settings through `get('inferRelations')`, `get('exclude')`… (keys without the `dbnext.` prefix). */
export function scanSettings(get: (key: string) => unknown): ScanSettings {
  const known = new Set<string>(SOURCE_KINDS);
  return {
    inferRelations: get('inferRelations') !== false,
    exclude: settingStrings(get('exclude')),
    disabledSources: settingStrings(get('disabledSources')).filter((s): s is SourceKind => known.has(s)),
    maxFiles: int(get('maxFiles'), 100, 200_000, DEFAULT_MAX_FILES),
    maxFileSizeKB: int(get('maxFileSizeKB'), 16, 1_048_576, DEFAULT_MAX_FILE_SIZE_KB),
  };
}

/** Globs of a `files.exclude` object that are switched on (`{ "**∕tmp": true }`). */
export function enabledGlobs(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>)
    .filter(([, enabled]) => enabled === true)
    .map(([glob]) => glob);
}

/**
 * Exclude globs as a path matcher that also covers everything below a matching folder, the way
 * `workspace.findFiles` treats an exclude such as `**∕legacy`.
 */
export function folderAwareGlobs(patterns: readonly string[]): string[] {
  return patterns.flatMap((p) => (p.endsWith('/**') ? [p] : [p, `${p}/**`]));
}
