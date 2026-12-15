// Types for lib.mjs (plain ESM so the action runs without a build step; checked through the tests).

export declare const COMMENT_LIMIT: number;
export declare const SUMMARY_DIFF_LIMIT: number;
export declare const FAIL_ON: readonly ['error', 'warning', 'info', 'never'];
export declare const MARKER: string;

export type FailOn = (typeof FAIL_ON)[number];
export type Env = Record<string, string | undefined>;

export declare class InputError extends Error {}
export declare class ApiError extends Error {
  constructor(status: number, message: string);
  status: number;
}

export interface Inputs {
  path: string;
  lint: boolean;
  failOn: FailOn;
  /** '' when the SARIF report is off. */
  sarif: string;
  prComment: boolean;
  dbmap: string;
  html: string;
  token: string;
}

export declare function parseBoolean(value: string | undefined, name: string, fallback: boolean): boolean;
export declare function readInputs(env: Env): Inputs;
export declare function apiBaseUrl(value: string | undefined): string;

export interface PullRequestInfo {
  number: number;
  /** `owner/name` of the base repository ('' when unknown). */
  repo: string;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
  fromFork: boolean;
  readOnlyToken: boolean;
}

export declare function pullRequestInfo(eventName: string, event: unknown, options?: { repository?: string; actor?: string }): PullRequestInfo | undefined;
export declare function normalizeProjectPath(path: string): string;
export declare function sourceLinkBase(options: { serverUrl?: string; repo?: string; sha?: string; path?: string }): string | undefined;
export declare function workflowRunUrl(env: Env): string;
export declare function commentMarker(projectPath: string): string;
export declare function escapeData(text: string): string;
export declare function codeBlock(text: string, lang?: string): string;
export declare function truncateAtLine(text: string, max: number): { text: string; omitted: number };
export declare function splitDiffMarkdown(markdown: string): { summary: string; body: string };
export declare function sqlDialectName(sql: string): string;
export declare function migrationWarnings(stderr: string): string[];

export interface CommentOptions {
  /** Hidden marker on the first line; '' for none (job summary). Default: MARKER. */
  marker?: string;
  title?: string;
  base: { ref?: string; sha?: string };
  head: { ref?: string; sha?: string };
  /** Project path relative to the repository root. */
  path?: string;
  changed: boolean;
  /** One-line summary, e.g. `1 table added`. */
  summary?: string;
  /** Diff body (splitDiffMarkdown().body). */
  diff?: string;
  /** Migration script (`dbnext diff --format sql`). */
  sql?: string;
  sqlDialect?: string;
  warnings?: string[];
  runUrl?: string;
  /** Extra sentence after "No schema changes." */
  unchangedNote?: string;
  /** Maximum length in UTF-16 code units (default COMMENT_LIMIT). */
  limit?: number;
  /** Names the document in overflow notes (default 'this comment'). */
  medium?: string;
  /** Markdown naming where the full output is (default: the workflow run summary, linked). */
  seeAlso?: string;
}

export declare function buildCommentBody(options: CommentOptions): string;

export interface LintReport {
  tool?: string;
  summary: { error: number; warning: number; info: number };
  findings: { rule: string; severity: 'error' | 'warning' | 'info'; message: string; hint?: string; ref?: { file: string; line: number } }[];
}

export declare function lintCountsText(summary: Partial<LintReport['summary']> | undefined): string;
export declare function lintTextLines(report: LintReport): string[];
export declare function buildLintSummary(report: LintReport, options: { failOn: FailOn; failed: boolean; maxRows?: number; sarifFile?: string }): string;

export type Request = (method: string, path: string, body?: unknown) => Promise<any>;
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export declare function createApi(options: { apiUrl: string | undefined; token: string; fetch?: FetchLike }): Request;

export interface Comment {
  id: number;
  body?: string;
  html_url?: string;
}

export declare function findStickyComment(request: Request, target: { repo: string; number: number; marker: string }): Promise<Comment | undefined>;
export declare function upsertStickyComment(
  request: Request,
  target: { repo: string; number: number; marker: string; body: string; changed: boolean },
): Promise<{ action: 'created' | 'updated' | 'unchanged' | 'none'; id?: number; url?: string }>;
export declare function formatOutputs(outputs: Record<string, string | number | boolean | undefined>, delimiter?: string): string;
