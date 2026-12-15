/**
 * Schema history ("time machine") data exchanged between the extension host and the webview.
 * Types and tiny pure helpers only, so the webview bundle can import it without pulling in the
 * resolver (the incremental snapshot builder lives in `history.ts`).
 */

import type { SchemaDiff } from './diff';
import type { SchemaModel } from './model';

/** A commit as shown on the timeline. */
export interface HistoryCommit {
  hash: string;
  /** First line of the commit message (at most 200 characters). */
  message: string;
  parents: string[];
  authorName?: string;
  /** Author date in milliseconds since the epoch. */
  authorDate?: number;
}

/** Number of schema differences of one commit (`total` = added + removed + changed). */
export interface ChangeCounts {
  added: number;
  removed: number;
  changed: number;
  total: number;
}

/** The schema as it was at a commit that changed it. */
export interface HistorySnapshot {
  /** 0 for the newest schema-changing commit, counting backwards in history. */
  index: number;
  commit: HistoryCommit;
  model: SchemaModel;
  /** What this commit changed compared with the schema before it. */
  diff: SchemaDiff;
  counts: ChangeCounts;
}

export type HistoryEndStatus = 'done' | 'cancelled' | 'error';

/** Extension host → webview, carried by the `history` host message. */
export type HistoryEvent =
  /** Answer to a `probe`: whether git history can be read here (Node extension host, trusted workspace, Git enabled). */
  | { kind: 'availability'; available: boolean }
  /** Opens the timeline (e.g. from the `Show Schema History` command); data follows. */
  | { kind: 'open' }
  /** A new history read started; previous snapshots are discarded. */
  | { kind: 'start'; repo: string; branch?: string; maxCommits: number }
  /** `uncommitted` compares the working tree with HEAD (the "Now" marker). */
  | { kind: 'progress'; walked: number; found: number; uncommitted?: ChangeCounts }
  | { kind: 'snapshot'; snapshot: HistorySnapshot }
  /** `complete`: the walk reached the first commit, so the oldest snapshot is where the schema began. */
  | { kind: 'end'; status: HistoryEndStatus; walked: number; found: number; complete: boolean; message?: string };

/** Webview → extension host, carried by the `history` webview message. */
export type HistoryRequest = { kind: 'probe' } | { kind: 'load'; refresh?: boolean } | { kind: 'cancel' };

/** Counts differences the way the diff summary does: tables, columns, relations and enums. */
export function changeCounts(diff: SchemaDiff): ChangeCounts {
  const s = diff.summary;
  const parts = [s.entities, s.columns, s.relations, s.enums];
  const added = parts.reduce((n, c) => n + c.added, 0);
  const removed = parts.reduce((n, c) => n + c.removed, 0);
  const changed = parts.reduce((n, c) => n + c.changed, 0);
  return { added, removed, changed, total: added + removed + changed };
}

/** First line of a commit message, trimmed and capped (commit bodies can be huge). */
export function firstLine(message: string, max = 200): string {
  const line = (message.split(/\r?\n/, 1)[0] ?? '').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Drops what the timeline never shows (scan warnings, provenance) so that streaming dozens of
 * snapshots to the webview stays cheap. Provenance is optional in the model by contract.
 */
export function compactModel(model: SchemaModel): SchemaModel {
  return {
    ...model,
    warnings: [],
    entities: model.entities.map(({ provenance: _p, ...e }) => ({ ...e, columns: e.columns.map(({ provenance: _c, ...c }) => c) })),
    relations: model.relations.map(({ provenance: _r, ...r }) => r),
  };
}
