import { describe, expect, it } from 'vitest';
import type { Column, Entity } from '../../src/core/model';
import { tableEntries } from '../../src/core/schemaText';
import { createEntrySearch, entryKey } from '../../src/extension/tableSearch';

const col = (name: string): Column => ({ name, type: 'int', nullable: true, primaryKey: false, unique: false });
const entity = (id: string, columns: string[], schema?: string): Entity => ({
  id,
  name: schema ? id.slice(schema.length + 1) : id,
  ...(schema ? { schema } : {}),
  kind: 'table',
  modelNames: [],
  columns: columns.map(col),
  indexes: [],
  sources: ['sql'],
  files: [],
});

const { tables, columns } = tableEntries([
  entity('users', ['id', 'email', 'org_id']),
  entity('user_roles', ['user_id', 'role_id']),
  entity('email_logs', ['id', 'sent_at']),
  entity('auth.sessions', ['id', 'user_id'], 'auth'),
]);
const rank = createEntrySearch([...tables, ...columns]);
const names = (q: string, limit?: number) => rank(q, limit).map((e) => e.name);

describe('Go to Table search', () => {
  it('ranks exact and prefix table matches first, then columns', () => {
    expect(names('users')[0]).toBe('users');
    expect(names('user').slice(0, 2)).toEqual(['users', 'user_roles']);
    expect(names('email')[0]).toBe('email_logs');
    expect(names('email')).toContain('users.email');
  });

  it('matches subsequences (fuzzy) across table and column names', () => {
    expect(names('usem')).toContain('users.email');
    expect(names('ases')).toContain('auth.sessions');
    expect(names('zzz')).toEqual([]);
  });

  it('finds columns by qualified name and respects the limit', () => {
    expect(names('auth.sessions.user')[0]).toBe('auth.sessions.user_id');
    expect(names('i', 2)).toHaveLength(2);
    expect(names('  ')).toEqual([]);
  });

  it('keys entries by table and column', () => {
    expect(entryKey({ entityId: 'users' })).not.toBe(entryKey({ entityId: 'users', column: 'id' }));
    expect(new Set([...tables, ...columns].map(entryKey)).size).toBe(tables.length + columns.length);
  });
});
