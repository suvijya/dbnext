import { describe, expect, it } from 'vitest';
import { RULES, type LintFinding } from '../../src/core/lint';
import { lintCounts, lintSummary, lintToJson, lintToSarif, lintToText, shouldFail } from '../../src/core/lintReport';
import { stripJsonc } from '../../src/cli/lint';

const FINDINGS: LintFinding[] = [
  {
    rule: 'set-null-on-required',
    severity: 'error',
    message: 'ON DELETE SET NULL on orders → accounts, but account_id is NOT NULL.',
    hint: 'Make the column nullable.',
    entityId: 'orders',
    column: 'account_id',
    ref: { file: 'db/my schema.sql', line: 0 },
  },
  { rule: 'money-float', severity: 'warning', message: 'orders.total looks like money.', entityId: 'orders', column: 'total', ref: { file: 'db/schéma.sql', line: 11 } },
  { rule: 'external-reference', severity: 'info', message: 'tasks references people.', entityId: 'tasks' },
];

interface SarifLog {
  $schema: string;
  version: string;
  runs: {
    tool: { driver: { name: string; version?: string; rules: { id: string; name: string; defaultConfiguration: { level: string; enabled?: boolean } }[] } };
    results: {
      ruleId: string;
      ruleIndex: number;
      level: string;
      message: { text: string };
      locations: { physicalLocation: { artifactLocation: { uri: string; uriBaseId: string }; region: { startLine: number } } }[];
      partialFingerprints: Record<string, string>;
    }[];
  }[];
}

describe('lint reports', () => {
  it('counts and summarises', () => {
    expect(lintCounts(FINDINGS)).toEqual({ error: 1, warning: 1, info: 1 });
    expect(lintSummary(FINDINGS)).toBe('1 error, 1 warning, 1 info');
    expect(lintSummary([FINDINGS[1], FINDINGS[1]])).toBe('0 errors, 2 warnings, 0 infos');
    expect(lintSummary([])).toBe('no problems');
  });

  it('applies the --fail-on threshold', () => {
    expect(shouldFail(FINDINGS, 'error')).toBe(true);
    expect(shouldFail(FINDINGS.slice(1), 'error')).toBe(false);
    expect(shouldFail(FINDINGS.slice(1), 'warning')).toBe(true);
    expect(shouldFail(FINDINGS.slice(2), 'warning')).toBe(false);
    expect(shouldFail(FINDINGS.slice(2), 'info')).toBe(true);
    expect(shouldFail(FINDINGS, 'never')).toBe(false);
    expect(shouldFail([], 'info')).toBe(false);
  });

  it('renders text with 1-based lines', () => {
    const text = lintToText(FINDINGS, { pathOf: (f) => `app/${f}` });
    expect(text.split('\n')).toEqual([
      'app/db/my schema.sql:1: error: ON DELETE SET NULL on orders → accounts, but account_id is NOT NULL. [set-null-on-required]',
      'app/db/schéma.sql:12: warning: orders.total looks like money. [money-float]',
      'info: tasks references people. [external-reference]',
      '',
      'Schema Doctor: 1 error, 1 warning, 1 info.',
      '',
    ]);
    expect(lintToText([])).toBe('Schema Doctor: no problems.\n');
  });

  it('renders JSON with 1-based lines', () => {
    const doc = JSON.parse(lintToJson(FINDINGS));
    expect(doc.tool).toBe('dbnext');
    expect(doc.summary).toEqual({ error: 1, warning: 1, info: 1 });
    expect(doc.findings[0].ref).toEqual({ file: 'db/my schema.sql', line: 1 });
    expect(doc.findings[2].ref).toBeUndefined();
  });

  it('produces a valid SARIF 2.1.0 log for code scanning', () => {
    const log = lintToSarif(FINDINGS, { version: '1.2.3' }) as SarifLog;
    expect(log.version).toBe('2.1.0');
    expect(log.$schema).toMatch(/sarif-2\.1\.0/);
    expect(log.runs).toHaveLength(1);
    const { driver } = log.runs[0].tool;
    expect(driver.name).toBe('DBNext Schema Doctor');
    expect(driver.version).toBe('1.2.3');
    expect(driver.rules.map((r) => r.id)).toEqual(RULES.map((r) => r.id));
    for (const r of driver.rules) {
      expect(r.name).toMatch(/^[A-Z][A-Za-z]+$/);
      expect(['error', 'warning', 'note']).toContain(r.defaultConfiguration.level);
    }
    expect(driver.rules.find((r) => r.id === 'isolated-table')?.defaultConfiguration).toEqual({ level: 'note', enabled: false });

    // The finding without a location cannot be shown by code scanning.
    const results = log.runs[0].results;
    expect(results.map((r) => [r.ruleId, r.level])).toEqual([
      ['set-null-on-required', 'error'],
      ['money-float', 'warning'],
    ]);
    for (const r of results) {
      expect(driver.rules[r.ruleIndex].id).toBe(r.ruleId);
      expect(r.locations[0].physicalLocation.region.startLine).toBeGreaterThanOrEqual(1);
      expect(r.locations[0].physicalLocation.artifactLocation.uriBaseId).toBe('%SRCROOT%');
      expect(r.partialFingerprints['dbnextFinding/v1']).toMatch(/^[0-9a-f]{14}$/);
    }
    expect(results[0].locations[0].physicalLocation.artifactLocation.uri).toBe('db/my%20schema.sql');
    expect(results[1].locations[0].physicalLocation.artifactLocation.uri).toBe('db/sch%C3%A9ma.sql');
    expect(results[0].locations[0].physicalLocation.region.startLine).toBe(1);
    expect(results[1].locations[0].physicalLocation.region.startLine).toBe(12);
    expect(results[0].message.text).toContain('Make the column nullable.');
  });

  it('keeps fingerprints stable when a declaration moves', () => {
    const moved = { ...FINDINGS[1], ref: { file: 'db/schéma.sql', line: 40 } };
    const a = (lintToSarif([FINDINGS[1]]) as SarifLog).runs[0].results[0].partialFingerprints;
    const b = (lintToSarif([moved]) as SarifLog).runs[0].results[0].partialFingerprints;
    const c = (lintToSarif([{ ...FINDINGS[1], column: 'subtotal' }]) as SarifLog).runs[0].results[0].partialFingerprints;
    expect(b).toEqual(a);
    expect(c).not.toEqual(a);
  });
});

describe('stripJsonc (.vscode/settings.json)', () => {
  it('removes comments and trailing commas outside strings', () => {
    const text = `{
      // the linter
      "dbnext.lint.rules": { "money-float": "error", /* inline */ "wide-table": "off", },
      "url": "https://example.com/a//b /* not a comment */",
      "quote": "say \\"hi\\" // still a string",
    }`;
    expect(JSON.parse(stripJsonc(text))).toEqual({
      'dbnext.lint.rules': { 'money-float': 'error', 'wide-table': 'off' },
      url: 'https://example.com/a//b /* not a comment */',
      quote: 'say "hi" // still a string',
    });
  });
});
