import * as vscode from 'vscode';
import type { SourceKind } from '../core/model';
import { sanitizeExportPath } from '../core/scan';
import { enabledGlobs, scanSettings } from '../core/scanSettings';

export type AutoOpen = 'firstTime' | 'always' | 'never';

/** Validated snapshot of the `dbnext.*` settings. */
export interface DbNextConfig {
  autoOpen: AutoOpen;
  inferRelations: boolean;
  /** `dbnext.exclude` plus the enabled entries of `files.exclude`. */
  exclude: string[];
  disabledSources: SourceKind[];
  maxFiles: number;
  maxFileSizeKB: number;
  watch: boolean;
  statusBar: boolean;
  /** Workspace-relative, sanitized path of the Markdown export. */
  exportPath: string;
  exportAutoUpdate: boolean;
}

/** Settings whose change requires a new scan. */
export const SCAN_SETTINGS: readonly string[] = [
  'dbnext.inferRelations',
  'dbnext.exclude',
  'dbnext.disabledSources',
  'dbnext.maxFiles',
  'dbnext.maxFileSizeKB',
  'files.exclude',
];

/** Settings whose change invalidates cached parse results. */
export const CACHE_SETTINGS: readonly string[] = ['dbnext.disabledSources', 'dbnext.maxFileSizeKB'];

function filesExclude(): string[] {
  return enabledGlobs(vscode.workspace.getConfiguration('files').get<Record<string, unknown>>('exclude'));
}

export function readConfig(): DbNextConfig {
  const c = vscode.workspace.getConfiguration('dbnext');
  const autoOpen = c.get<string>('autoOpen');
  // Validated in core/scanSettings.ts, shared with the CLI (which reads .vscode/settings.json).
  const scan = scanSettings((key) => c.get(key));
  return {
    autoOpen: autoOpen === 'always' || autoOpen === 'never' ? autoOpen : 'firstTime',
    inferRelations: scan.inferRelations,
    exclude: [...scan.exclude, ...filesExclude()],
    disabledSources: scan.disabledSources,
    maxFiles: scan.maxFiles,
    maxFileSizeKB: scan.maxFileSizeKB,
    watch: c.get<boolean>('watch') !== false,
    statusBar: c.get<boolean>('statusBar') !== false,
    exportPath: sanitizeExportPath(c.get('export.path')),
    exportAutoUpdate: c.get<boolean>('export.autoUpdate') === true,
  };
}
