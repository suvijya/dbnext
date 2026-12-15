/**
 * Renderings of Schema Doctor findings for the CLI and CI: plain text, JSON and SARIF 2.1.0 (GitHub
 * code scanning). Pure: callers decide how file paths are shown through `pathOf`.
 */

import { RULES, severityRank, type LintFinding, type LintSeverity, type RuleLevel } from './lint';

/** `--fail-on` threshold: the lowest severity that fails the run, or `never`. */
export type FailOn = LintSeverity | 'never';

export const FAIL_ON_VALUES: readonly FailOn[] = ['error', 'warning', 'info', 'never'];

export interface ReportOptions {
  /** Maps a model path (workspace-relative, forward slashes) to the path to print. Defaults to identity. */
  pathOf?: (file: string) => string;
}

export function lintCounts(findings: readonly LintFinding[]): Record<LintSeverity, number> {
  const counts: Record<LintSeverity, number> = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return counts;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** `2 errors, 5 warnings, 1 info`, or `no problems`. */
export function lintSummary(findings: readonly LintFinding[]): string {
  if (!findings.length) return 'no problems';
  const c = lintCounts(findings);
  return [plural(c.error, 'error'), plural(c.warning, 'warning'), plural(c.info, 'info', 'infos')].join(', ');
}

/** True when a finding is at or above the threshold. */
export function shouldFail(findings: readonly LintFinding[], failOn: FailOn): boolean {
  if (failOn === 'never') return false;
  const min = severityRank(failOn);
  return findings.some((f) => severityRank(f.severity) >= min);
}

/** One line per finding (`path:line: severity: message [rule]`) and a summary line. */
export function lintToText(findings: readonly LintFinding[], options: ReportOptions = {}): string {
  const pathOf = options.pathOf ?? ((f: string) => f);
  const lines = findings.map((f) => {
    const where = f.ref ? `${pathOf(f.ref.file)}:${f.ref.line + 1}: ` : '';
    return `${where}${f.severity}: ${f.message} [${f.rule}]`;
  });
  lines.push(`${lines.length ? '\n' : ''}Schema Doctor: ${lintSummary(findings)}.`);
  return `${lines.join('\n')}\n`;
}

/** Stable JSON document (`--format json`). */
export function lintToJson(findings: readonly LintFinding[], options: ReportOptions = {}): string {
  const pathOf = options.pathOf ?? ((f: string) => f);
  const doc = {
    tool: 'dbnext',
    summary: lintCounts(findings),
    findings: findings.map((f) => (f.ref ? { ...f, ref: { file: pathOf(f.ref.file), line: f.ref.line + 1 } } : f)),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

const SARIF_LEVEL: Readonly<Record<LintSeverity, 'error' | 'warning' | 'note'>> = { error: 'error', warning: 'warning', info: 'note' };

function sarifDefault(level: RuleLevel): { level: 'error' | 'warning' | 'note'; enabled?: false } {
  return level === 'off' ? { level: 'note', enabled: false } : { level: SARIF_LEVEL[level] };
}

/** `fk-not-indexed` → `FkNotIndexed` (SARIF `reportingDescriptor.name`). */
function ruleName(id: string): string {
  return id.replace(/(^|-)([a-z])/g, (_m, _d: string, c: string) => c.toUpperCase());
}

/** Percent-encodes each path segment so names with spaces or `#` stay valid URI references. */
function toUri(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** cyrb53: small, stable string hash for SARIF fingerprints (no crypto API needed). */
function hash53(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

export interface SarifOptions extends ReportOptions {
  /** Tool version shown by code scanning. */
  version?: string;
}

/**
 * SARIF 2.1.0 log for GitHub code scanning: `tool.driver.rules` is the full rule catalogue and every
 * result has a physical location with a 1-based `startLine`. Findings without a source location
 * cannot be shown by code scanning and are left out.
 */
export function lintToSarif(findings: readonly LintFinding[], options: SarifOptions = {}): object {
  const pathOf = options.pathOf ?? ((f: string) => f);
  const ruleIndex = new Map(RULES.map((r, i) => [r.id, i]));
  const rules = RULES.map((r) => ({
    id: r.id,
    name: ruleName(r.id),
    shortDescription: { text: r.title },
    fullDescription: { text: r.description },
    help: { text: r.description },
    defaultConfiguration: sarifDefault(r.severity),
    properties: { tags: ['database', 'schema'] },
  }));
  const results = findings
    .filter((f): f is LintFinding & { ref: NonNullable<LintFinding['ref']> } => !!f.ref)
    .map((f) => ({
      ruleId: f.rule,
      ruleIndex: ruleIndex.get(f.rule) ?? 0,
      level: SARIF_LEVEL[f.severity],
      message: { text: f.hint ? `${f.message} ${f.hint}` : f.message },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: toUri(pathOf(f.ref.file)), uriBaseId: '%SRCROOT%' },
            region: { startLine: Math.max(1, Math.floor(f.ref.line) + 1) },
          },
        },
      ],
      // Independent of the line number, so moving a declaration does not open a new alert.
      partialFingerprints: { 'dbnextFinding/v1': hash53([f.rule, f.entityId ?? '', f.column ?? '', f.relationId ?? '', f.message].join('\0')) },
    }));
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'DBNext Schema Doctor',
            informationUri: 'https://github.com/suvijya/dbnext',
            ...(options.version ? { version: options.version } : {}),
            rules,
          },
        },
        columnKind: 'utf16CodeUnits',
        results,
      },
    ],
  };
}
