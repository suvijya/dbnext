import { describe, expect, it } from 'vitest';
import { relationsByEntity } from '../../src/core/format';
import type { Column, Entity, Relation } from '../../src/core/model';
import { emptyNotes, withColumnNote, withTableNote } from '../../src/core/notes';
import { codeLensTitle, columnCard, commandUri, escapeMarkdown, tableCard, tableEntries, type CardOptions } from '../../src/core/schemaText';

const col = (name: string, type: string, extra: Partial<Column> = {}): Column => ({ name, type, nullable: true, primaryKey: false, unique: false, ...extra });

function entity(id: string, columns: Column[], extra: Partial<Entity> = {}): Entity {
  return {
    id,
    name: id,
    kind: 'table',
    modelNames: [],
    columns,
    indexes: [],
    sources: ['sql'],
    files: ['db/schema.sql'],
    source: { file: 'db/schema.sql', line: 4 },
    ...extra,
  };
}

const rel = (from: string, fromColumns: string[], to: string, extra: Partial<Relation> = {}): Relation => ({
  id: `${from}>${to}`,
  from,
  fromColumns,
  to,
  toColumns: ['id'],
  cardinality: 'many-to-one',
  kind: 'foreign-key',
  optional: false,
  sources: ['sql'],
  ...extra,
});

const users = entity(
  'users',
  [
    col('id', 'serial', { primaryKey: true, nullable: false }),
    col('email', 'varchar(255)', { unique: true, nullable: false, comment: 'Login *name*' }),
    col('org_id', 'int', { references: { entity: 'orgs', column: 'id' } }),
    col('tags', 'text', { isArray: true }),
  ],
  { comment: 'People who log in', engine: 'postgresql', sources: ['prisma', 'sql'] },
);
const orgs = entity('orgs', [col('id', 'int', { primaryKey: true })]);
const posts = entity('posts', [col('author_id', 'int')]);
const tags = entity('tags', [col('id', 'int')], { schema: 'meta' });
const relations = [rel('users', ['org_id'], 'orgs'), rel('posts', ['author_id'], 'users'), rel('users', [], 'meta.tags', { cardinality: 'many-to-many', to: 'tags', throughName: 'user_tags' })];
const entities = [users, orgs, posts, tags];

function options(extra: Partial<CardOptions> = {}): CardOptions {
  return {
    relations: relationsByEntity(relations),
    nameOf: (id) => {
      const e = entities.find((x) => x.id === id);
      return e ? (e.schema ? `${e.schema}.${e.name}` : e.name) : id;
    },
    ...extra,
  };
}

describe('codeLensTitle', () => {
  it('summarises columns and relations in both directions', () => {
    const rels = relationsByEntity(relations);
    expect(codeLensTitle(users, rels.get('users'))).toBe('users · 4 columns · 2 out · 1 in');
    expect(codeLensTitle(orgs, rels.get('orgs'))).toBe('orgs · 1 column · 0 out · 1 in');
    expect(codeLensTitle(tags, undefined)).toBe('meta.tags · 1 column · no relations');
    expect(codeLensTitle(entity('events', [], { kind: 'collection' }), undefined)).toBe('events · 0 fields · no relations');
  });
});

describe('markdown helpers', () => {
  it('escapes Markdown, HTML and icon syntax and flattens newlines', () => {
    expect(escapeMarkdown('a*b_c [x](y) <b> $(alert) |\n next')).toBe('a\\*b\\_c \\[x\\]\\(y\\) \\<b\\> \\$\\(alert\\) \\| next');
  });

  it('builds command links whose arguments cannot break out of the link', () => {
    const uri = commandUri('dbnext.revealInMap', ['we)ird (id)']);
    expect(uri.startsWith('command:dbnext.revealInMap?')).toBe(true);
    expect(uri).not.toMatch(/[()\s]/);
    expect(JSON.parse(decodeURIComponent(uri.slice(uri.indexOf('?') + 1)))).toEqual(['we)ird (id)']);
  });
});

describe('tableCard', () => {
  it('shows header, comment, columns with types and keys, relations and links', () => {
    const md = tableCard(users, options({ links: true }));
    const lines = md.split('\n');
    expect(lines[0]).toBe('**users** · table · PostgreSQL · Prisma, SQL');
    expect(md).toContain('People who log in');
    expect(md).toContain('| Column | Type | Key |');
    expect(md).toContain('| id | serial | PK |');
    expect(md).toContain('| email | varchar\\(255\\) | UK |');
    expect(md).toContain('| org\\_id | int? | FK → orgs\\.id |');
    expect(md).toContain('| tags | text\\[\\]? |  |');
    expect(md).toContain('**Out:** → orgs (org\\_id) · ↔ meta\\.tags via user\\_tags');
    expect(md).toContain('**In:** ← posts (author\\_id)');
    expect(md).toContain(`[Show in DB Map](${commandUri('dbnext.revealInMap', ['users'])})`);
    expect(md).toContain(`[Go to definition](${commandUri('dbnext.openSource', [{ file: 'db/schema.sql', line: 4 }])})`);
    expect(md).toContain('`db/schema.sql:5`');
  });

  it('leaves the command links out when not asked for (completion documentation)', () => {
    const md = tableCard(users, options());
    expect(md).not.toContain('command:');
    expect(md).toContain('`db/schema.sql:5`');
  });

  it('includes the user note, escaped', () => {
    const notes = withTableNote(emptyNotes(), 'users', 'Owned by **team** [x](command:evil)');
    const md = tableCard(users, options({ notes }));
    expect(md).toContain('*Note:* Owned by \\*\\*team\\*\\* \\[x\\]\\(command:evil\\)');
  });

  it('caps long column and relation lists', () => {
    const wide = entity('wide', Array.from({ length: 30 }, (_, i) => col(`c${i}`, 'int')));
    const md = tableCard(wide, options({ maxColumns: 5 }));
    expect(md.match(/^\| c\d+ /gm)).toHaveLength(5);
    expect(md).toContain('… 25 more columns');
    const many = Array.from({ length: 9 }, (_, i) => rel(`t${i}`, ['wide_id'], 'wide'));
    const md2 = tableCard(wide, { ...options(), relations: relationsByEntity(many), maxRelations: 3 });
    expect(md2).toContain('· +6 more');
  });

  it('describes external tables and tables without columns', () => {
    expect(tableCard(entity('auth_user', [], { external: true, source: undefined }), options({ links: true }))).toContain('not defined in the workspace');
    expect(tableCard(entity('empty', []), options())).toContain('No columns found.');
  });
});

describe('columnCard', () => {
  it('shows type, keys, nullability, reference, comment, note and the table', () => {
    const notes = withColumnNote(emptyNotes(), 'users', 'org_id', 'Billing owner');
    const md = columnCard(users, users.columns[2], options({ notes, links: true }));
    expect(md.split('\n')[0]).toBe('**users\\.org\\_id** · `int` · FK · nullable');
    expect(md).toContain('References **orgs\\.id**');
    expect(md).toContain('*Note:* Billing owner');
    expect(md).toContain('table **users** · 4 columns · 3 relations');
    expect(md).toContain('command:dbnext.revealInMap');
  });

  it('marks inferred references, defaults and generated values', () => {
    const c = col('owner_id', 'int', { default: '`now()`', generated: true, references: { entity: 'users', inferred: true } });
    const md = columnCard(posts, c, options());
    expect(md).toContain('Default: `\'now()\'`');
    expect(md).toContain('Generated by the database / ORM');
    expect(md).toContain('References **users** (inferred from the column name)');
    expect(md).not.toContain('Login'); // the comment of another column
  });

  it('uses the column definition for Go to definition when known', () => {
    const c = col('email', 'text', { source: { file: 'models/user.py', line: 9 } });
    expect(columnCard(users, c, options({ links: true }))).toContain('`models/user.py:10`');
  });
});

describe('tableEntries', () => {
  it('lists tables sorted with technology and file, then columns with types and keys', () => {
    const { tables, columns } = tableEntries(entities);
    expect(tables.map((t) => t.label)).toEqual(['$(table) meta.tags', '$(table) orgs', '$(table) posts', '$(table) users']);
    expect(tables.find((t) => t.entityId === 'users')).toMatchObject({ description: 'Prisma, SQL · db/schema.sql:5', source: { file: 'db/schema.sql', line: 4 } });
    expect(columns.find((c) => c.column === 'id' && c.entityId === 'users')).toMatchObject({ label: '$(key) users.id', description: 'serial · PK' });
    expect(columns.find((c) => c.column === 'org_id')).toMatchObject({ label: '$(references) users.org_id', description: 'int · FK' });
  });

  it('marks external tables, neutralises icon syntax in names and caps columns', () => {
    const ext = entity('auth_user', [], { external: true, source: undefined });
    const weird = entity('$(alert)', [col('a', 'int'), col('b', 'int')]);
    const { tables, columns } = tableEntries([ext, weird], 1);
    expect(tables[0]).toMatchObject({ label: '$(table) $​(alert)' });
    expect(tables[1]).toMatchObject({ label: '$(link-external) auth_user', description: 'SQL · not defined in the workspace' });
    expect(tables[1].source).toBeUndefined();
    expect(columns).toHaveLength(1);
  });
});
