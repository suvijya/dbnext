import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RULES,
  isRuleId,
  lintSchema,
  parseRuleLevel,
  sanitizeRuleLevels,
  severityRank,
  typeFamily,
  type LintFinding,
  type RuleId,
} from '../../src/core/lint';
import type { EngineHint, FileResult, SchemaModel } from '../../src/core/model';
import { buildModel } from '../../src/core/resolve';
import { parseFile } from '../../src/core/scan';
import { registry } from '../../src/parsers';

const FIXTURES = join(__dirname, 'fixtures', 'lint');

function modelOf(files: Record<string, string>): SchemaModel {
  const results: FileResult[] = [];
  const engineHints: { file: string; hint: EngineHint }[] = [];
  for (const [path, text] of Object.entries(files)) {
    const o = parseFile({ path, text }, registry);
    results.push(...o.results);
    for (const hint of o.hints) engineHints.push({ file: path, hint });
  }
  return buildModel({
    workspaceName: 't',
    results,
    engineHints,
    inferRelations: true,
    now: new Date(0),
    stats: { filesFound: 0, filesRead: 0, filesParsed: 0, durationMs: 0, truncated: false },
  });
}

/** Every file of a fixture project, keyed by its project-relative path. */
function fixture(name: string): Record<string, string> {
  const root = join(FIXTURES, name);
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const abs = join(dir, entry);
      if (statSync(abs).isDirectory()) walk(abs);
      else files[relative(root, abs).split('\\').join('/')] = readFileSync(abs, 'utf8');
    }
  };
  walk(root);
  return files;
}

/** Compact, order-independent view of findings: `rule entity[.column]`. */
function keys(findings: readonly LintFinding[]): string[] {
  return findings.map((f) => `${f.rule} ${f.entityId ?? ''}${f.column ? `.${f.column}` : ''}`).sort();
}

const lintSql = (sql: string, rules?: Partial<Record<RuleId, 'off' | 'info' | 'warning' | 'error'>>) =>
  lintSchema(modelOf({ 'db/schema.sql': sql }), rules ? { rules } : {});

describe('rule catalogue', () => {
  it('has unique ids, valid defaults and a description for every rule', () => {
    const ids = RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(RULES.length).toBeGreaterThanOrEqual(15);
    for (const r of RULES) {
      expect(r.id).toMatch(/^[a-z]+(-[a-z]+)*$/);
      expect(['off', 'info', 'warning', 'error']).toContain(r.severity);
      expect(r.title.length).toBeGreaterThan(5);
      expect(r.description.length).toBeGreaterThan(20);
    }
  });

  it('matches the dbnext.lint.rules settings schema in package.json', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
    const setting = pkg.contributes.configuration.properties['dbnext.lint.rules'];
    expect(Object.keys(setting.properties)).toEqual(RULES.map((r) => r.id));
    for (const r of RULES) {
      expect(setting.properties[r.id].default).toBe(r.severity);
      expect(setting.properties[r.id].enum).toEqual(['off', 'info', 'warning', 'error']);
    }
    expect(pkg.contributes.configuration.properties['dbnext.lint.enabled'].default).toBe(true);
    expect(pkg.contributes.commands.some((c: { command: string }) => c.command === 'dbnext.showSchemaProblems')).toBe(true);
  });
});

describe('settings helpers', () => {
  it('parses levels leniently and drops unknown rules', () => {
    expect(parseRuleLevel('warn')).toBe('warning');
    expect(parseRuleLevel('ERROR')).toBe('error');
    expect(parseRuleLevel('none')).toBe('off');
    expect(parseRuleLevel('note')).toBe('info');
    expect(parseRuleLevel('loud')).toBeUndefined();
    expect(parseRuleLevel(3)).toBeUndefined();
    expect(sanitizeRuleLevels({ 'money-float': 'error', 'no-such-rule': 'off', 'wide-table': 'bogus' })).toEqual({ 'money-float': 'error' });
    expect(sanitizeRuleLevels(['money-float'])).toEqual({});
    expect(sanitizeRuleLevels(null)).toEqual({});
    expect(isRuleId('fk-not-indexed')).toBe(true);
    expect(isRuleId('constructor')).toBe(false);
    expect(severityRank('error')).toBeGreaterThan(severityRank('warning'));
    expect(severityRank('warning')).toBeGreaterThan(severityRank('info'));
  });

  it('normalises types into families', () => {
    expect(typeFamily('bigserial')).toBe('bigint');
    expect(typeFamily('BIGINT UNSIGNED')).toBe('bigint');
    expect(typeFamily('int4')).toBe('int');
    expect(typeFamily('integer')).toBe('int');
    expect(typeFamily('varchar(255)')).toBe('string');
    expect(typeFamily('character varying(32)')).toBe('string');
    expect(typeFamily('uuid')).toBe('uuid');
    expect(typeFamily('numeric(10,2)')).toBe('decimal');
    expect(typeFamily('double precision')).toBe('float');
    expect(typeFamily('Float')).toBe('float');
    expect(typeFamily('tinyint(1)')).toBe('boolean');
    expect(typeFamily('timestamptz')).toBe('datetime');
    expect(typeFamily('')).toBeUndefined();
    expect(typeFamily('geometry')).toBeUndefined();
    // Go `int` is 32 or 64 bits depending on the platform: unknown on purpose.
    expect(typeFamily('int', ['gorm'])).toBeUndefined();
  });
});

describe('realistic fixtures', () => {
  it('Rails storefront (schema.rb)', () => {
    const findings = lintSchema(modelOf(fixture('rails')));
    expect(keys(findings)).toEqual([
      'fk-not-indexed orders.user_id',
      'join-table-without-unique categories_products',
      'money-float orders.total_amount',
      'polymorphic-association comments.commentable_type',
      'redundant-index line_items.order_id',
      'set-null-on-required comments.user_id',
    ]);
    // Every finding points at the dump, with 0-based lines.
    for (const f of findings) expect(f.ref?.file).toBe('db/schema.rb');
    expect(findings.find((f) => f.rule === 'money-float')?.ref?.line).toBe(21);
  });

  it('Prisma SaaS', () => {
    const findings = lintSchema(modelOf(fixture('prisma')));
    expect(keys(findings)).toEqual([
      'duplicate-index apikey.hashedKey',
      'duplicate-index apikey.id',
      'fk-not-indexed project.organizationId',
      'money-float invoice.amount',
    ]);
  });

  it('Django shop: no index findings (Django indexes ForeignKeys itself)', () => {
    const findings = lintSchema(modelOf(fixture('django')));
    expect(keys(findings)).toEqual(['money-float shop_product.price', 'set-null-on-required shop_order.customer_id']);
    expect(findings.find((f) => f.rule === 'set-null-on-required')?.severity).toBe('error');
  });

  it('PostgreSQL DDL with one example of most rules', () => {
    const findings = lintSchema(modelOf(fixture('sql')));
    expect(keys(findings)).toEqual([
      'enum-default-invalid orders.status',
      'fk-not-indexed orders.coupon_code',
      'fk-to-non-unique orders.coupon_code',
      'fk-type-mismatch user.account_id',
      'no-primary-key event_log',
      'not-null-fk-cycle members.team_id',
      'not-null-fk-cycle teams.owner_id',
      'redundant-index orders.account_id',
      'reserved-word user',
      'reserved-word user.order',
      'set-null-on-required orders.account_id',
    ]);
    const sorted = findings.map((f) => f.ref?.line ?? -1);
    expect(sorted).toEqual([...sorted].sort((a, b) => a - b));
  });
});

describe('rules', () => {
  it('honours severity overrides and "off"', () => {
    const sql = 'CREATE TABLE log (msg text);\nCREATE TABLE t (id int PRIMARY KEY, price real);';
    expect(lintSql(sql).map((f) => [f.rule, f.severity])).toEqual([
      ['no-primary-key', 'warning'],
      ['money-float', 'warning'],
    ]);
    expect(lintSql(sql, { 'no-primary-key': 'off', 'money-float': 'error' }).map((f) => [f.rule, f.severity])).toEqual([['money-float', 'error']]);
  });

  it('only reports isolated tables when enabled', () => {
    const sql = 'CREATE TABLE a (id int PRIMARY KEY);\nCREATE TABLE b (id int PRIMARY KEY, a_id int REFERENCES a (id));\nCREATE TABLE c (id int PRIMARY KEY);';
    expect(lintSql(sql).some((f) => f.rule === 'isolated-table')).toBe(false);
    expect(keys(lintSql(sql, { 'isolated-table': 'info' }).filter((f) => f.rule === 'isolated-table'))).toEqual(['isolated-table c']);
  });

  it('names, references and conventions', () => {
    const sql = [
      'CREATE TABLE teams (id bigint PRIMARY KEY, created_at timestamptz NOT NULL);',
      'CREATE TABLE owners (id bigint PRIMARY KEY, created_at timestamptz NOT NULL);',
      'CREATE TABLE projects (id bigint PRIMARY KEY, team_id bigint NOT NULL REFERENCES teams (id), owner_id bigint NOT NULL, "ownerName" text, not_archived boolean NOT NULL, created_at timestamptz NOT NULL);',
      'CREATE INDEX projects_team_id_idx ON projects (team_id);',
      'CREATE TABLE tasks (id bigint PRIMARY KEY, project_id bigint NOT NULL REFERENCES projects (id), assignee_id bigint REFERENCES people (id), inserted_at timestamptz NOT NULL);',
      'CREATE INDEX tasks_project_id_idx ON tasks (project_id);',
      'CREATE INDEX tasks_assignee_id_idx ON tasks (assignee_id);',
    ].join('\n');
    expect(keys(lintSql(sql))).toEqual([
      'external-reference tasks.assignee_id',
      'inconsistent-timestamps tasks.inserted_at',
      'missing-foreign-key projects.owner_id',
      'mixed-naming projects.ownerName',
      'negative-boolean projects.not_archived',
    ]);
  });

  it('reports very wide tables', () => {
    const cols = Array.from({ length: 61 }, (_, i) => `c${i} int`).join(', ');
    expect(keys(lintSql(`CREATE TABLE wide (id int PRIMARY KEY, ${cols});`))).toEqual(['wide-table wide']);
    const narrow = Array.from({ length: 50 }, (_, i) => `c${i} int`).join(', ');
    expect(lintSql(`CREATE TABLE narrow (id int PRIMARY KEY, ${narrow});`)).toEqual([]);
  });

  it('reports only narrowing integer foreign keys, never widening', () => {
    const sql = [
      'CREATE TABLE small (id integer PRIMARY KEY);',
      'CREATE TABLE big (id bigint PRIMARY KEY);',
      'CREATE TABLE refs (id bigint PRIMARY KEY, small_id bigint NOT NULL REFERENCES small (id), big_id integer NOT NULL REFERENCES big (id), code_id varchar(36) REFERENCES codes (id));',
      'CREATE TABLE codes (id uuid PRIMARY KEY);',
      'CREATE INDEX refs_small ON refs (small_id);',
      'CREATE INDEX refs_big ON refs (big_id);',
      'CREATE INDEX refs_code ON refs (code_id);',
    ].join('\n');
    expect(keys(lintSql(sql).filter((f) => f.rule === 'fk-type-mismatch'))).toEqual(['fk-type-mismatch refs.big_id', 'fk-type-mismatch refs.code_id']);
  });

  it('does not compare partial or non-B-tree indexes', () => {
    const sql = [
      'CREATE TABLE docs (id bigint PRIMARY KEY, owner text NOT NULL, tags text[], deleted_at timestamptz);',
      'CREATE INDEX docs_owner_live ON docs (owner) WHERE deleted_at IS NULL;',
      'CREATE INDEX docs_owner_deleted ON docs (owner, deleted_at);',
      'CREATE INDEX docs_tags ON docs USING gin (tags);',
      'CREATE INDEX docs_tags_btree ON docs (tags, owner);',
    ].join('\n');
    expect(lintSql(sql)).toEqual([]);
  });

  it('reports a non-unique index duplicating a unique one', () => {
    const sql = 'CREATE TABLE u (id bigint PRIMARY KEY, email text NOT NULL);\nCREATE UNIQUE INDEX u_email_key ON u (email);\nCREATE INDEX u_email_idx ON u (email);\nCREATE INDEX u_id_idx ON u (id);';
    expect(keys(lintSql(sql))).toEqual(['duplicate-index u.email', 'duplicate-index u.id']);
  });
});

describe('precision guards', () => {
  it('ignores relations guessed from column names', () => {
    // No declared foreign key: comments.post_id is only an inferred relation.
    const sql = 'CREATE TABLE posts (id bigint PRIMARY KEY);\nCREATE TABLE comments (id bigint PRIMARY KEY, post_id integer NOT NULL);';
    const model = modelOf({ 'db/schema.sql': sql });
    expect(model.relations.some((r) => r.kind === 'inferred')).toBe(true);
    expect(lintSchema(model)).toEqual([]);
  });

  it('skips index rules on MySQL, where InnoDB indexes foreign keys itself', () => {
    const sql = 'CREATE TABLE a (id bigint PRIMARY KEY);\nCREATE TABLE b (id bigint PRIMARY KEY, a_id bigint NOT NULL, FOREIGN KEY (a_id) REFERENCES a (id));';
    expect(keys(lintSchema(modelOf({ 'db/schema.sql': sql })))).toEqual(['fk-not-indexed b.a_id']);
    const innodb = sql.replace(/\);/g, ') ENGINE=InnoDB;');
    expect(lintSchema(modelOf({ 'db/schema.sql': innodb }))).toEqual([]);
    const compose = { 'db/schema.sql': sql, 'docker-compose.yml': 'services:\n  db:\n    image: mysql:8\n' };
    expect(lintSchema(modelOf(compose))).toEqual([]);
  });

  it('does not report keys of tables only seen through ALTER TABLE', () => {
    const sql = 'ALTER TABLE legacy ADD COLUMN note text;\nCREATE TABLE b (id bigint PRIMARY KEY);';
    const model = modelOf({ 'db/migrate.sql': sql });
    expect(model.entities.find((e) => e.id === 'legacy')?.partial).toBe(true);
    expect(lintSchema(model)).toEqual([]);
  });

  it('does not treat Rails model associations as enforced foreign keys', () => {
    const files = {
      'db/schema.rb': [
        'ActiveRecord::Schema[7.1].define(version: 1) do',
        '  create_table "emojis", force: :cascade do |t|',
        '    t.string "shortcode", null: false',
        '    t.index ["shortcode"], name: "index_emojis_on_shortcode", unique: true',
        '  end',
        'end',
      ].join('\n'),
      'app/models/emoji.rb': 'class Emoji < ApplicationRecord\n  has_one :local, class_name: "Emoji", primary_key: :shortcode, foreign_key: :shortcode\nend\n',
    };
    expect(lintSchema(modelOf(files))).toEqual([]);
  });

  it('ignores polymorphic-looking pairs whose id is not a key (OAuth client_type + client_id)', () => {
    const sql = 'CREATE TABLE oauth_clients (id bigint PRIMARY KEY, client_id varchar(64) NOT NULL, client_type varchar(16) NOT NULL);';
    expect(lintSql(sql)).toEqual([]);
  });

  it('strips undefined fields and keeps hints', () => {
    const [f] = lintSql('CREATE TABLE t (id int PRIMARY KEY, price float);');
    expect(Object.values(f).every((v) => v !== undefined)).toBe(true);
    expect(f).toMatchObject({ rule: 'money-float', severity: 'warning', entityId: 't', column: 'price', ref: { file: 'db/schema.sql', line: 0 } });
    expect(f.hint).toMatch(/decimal|numeric/i);
  });
});
