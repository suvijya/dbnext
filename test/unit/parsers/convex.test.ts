import { describe, expect, it } from 'vitest';
import { buildModel } from '../../../src/core/resolve';
import { convexParser } from '../../../src/parsers/convex';

const parse = (text: string, path = 'convex/schema.ts') => convexParser.parse({ path, text });
const names = (cols: { name: string }[]) => cols.map((c) => c.name);

const SCHEMA = `
import { defineSchema, defineTable } from "convex/server";
import { authTables } from "@convex-dev/auth/server";
import { v } from "convex/values";

// Shared by every document that can be soft-deleted.
const softDelete = {
  deletedAt: v.optional(v.number()),
};

const status = v.union(v.literal("active"), v.literal("banned"));

export const profileValidator = v.object({
  bio: v.optional(v.string()),
  avatarId: v.optional(v.id("_storage")),
});

const messages = defineTable({
  body: v.string(),
  author: v.id("users"),
  channel: v.id("channels"),
  // Users mentioned in the message.
  mentions: v.array(v.id("users")),
  reactions: v.optional(v.record(v.string(), v.number())),
})
  .index("by_channel", ["channel"])
  .searchIndex("search_body", { searchField: "body", filterFields: ["channel"] });

export default defineSchema(
  {
    ...authTables,
    /** People using the app. */
    users: defineTable({
      name: v.string(),
      email: v.string(),
      teamId: v.optional(v.id("teams")),
      tags: v.array(v.string()),
      status,
      role: v.union(v.literal("admin"), v.literal("member"), v.null()),
      profile: profileValidator,
      settings: v.object({ theme: v.string(), defaultChannel: v.id("channels") }),
      ...softDelete,
    })
      .index("by_email", ["email"])
      .index("by_team_and_name", ["teamId", "name"]),
    teams: defineTable({ name: v.string(), ownerId: v.id("users"), plan: v.literal("pro") }),
    channels: defineTable(
      v.union(
        v.object({ kind: v.literal("public"), name: v.string() }),
        v.object({ kind: v.literal("direct"), members: v.array(v.id("users")) }),
      ),
    ),
    messages,
    embeddings: defineTable({ vector: v.array(v.float64()), count: v.int64() }).vectorIndex("by_vector", {
      vectorField: "vector",
      dimensions: 1536,
    }),
  },
  { schemaValidation: true },
);
`;

describe('convex detect', () => {
  it('claims convex/schema.ts files that call defineSchema', () => {
    expect(convexParser.detect({ path: 'convex/schema.ts', text: SCHEMA })).toBe(true);
    expect(convexParser.detect({ path: 'src/convex/schema.js', text: SCHEMA })).toBe(true);
  });

  it('ignores other Convex files and other schema.ts files', () => {
    expect(convexParser.detect({ path: 'convex/messages.ts', text: SCHEMA })).toBe(false);
    expect(convexParser.detect({ path: 'convex/foo.ts', text: 'import { query } from "./_generated/server";\nexport const list = query({ handler: () => [] });\n' })).toBe(false);
    const drizzle = "import { pgTable, serial } from 'drizzle-orm/pg-core';\nexport const users = pgTable('users', { id: serial('id') });\n";
    expect(convexParser.detect({ path: 'src/db/schema.ts', text: drizzle })).toBe(false);
    // defineSchema of another library
    expect(convexParser.detect({ path: 'schema.ts', text: "import { defineSchema } from 'other';\ndefineSchema({})\n" })).toBe(false);
  });
});

describe('convex parse', () => {
  const r = parse(SCHEMA);
  const table = (n: string) => r.entities.find((e) => e.name === n)!;

  it('emits one document collection per table with the system fields first', () => {
    expect(r.entities.map((e) => e.name)).toEqual(['users', 'teams', 'channels', 'messages', 'embeddings']);
    for (const e of r.entities) {
      expect(e).toMatchObject({ kind: 'collection', engine: 'convex', nameCertainty: 2 });
      expect(e.columns[0]).toMatchObject({ name: '_id', primaryKey: true, nullable: false, generated: true });
      expect(e.columns[1]).toMatchObject({ name: '_creationTime', type: 'number', nullable: false });
    }
    expect(r.engines).toEqual([{ engine: 'convex', line: expect.any(Number), detail: 'Convex defineSchema' }]);
    expect(table('users').comment).toBe('People using the app.');
  });

  it('reads validators: optional, arrays, objects, variables and spreads', () => {
    const users = table('users');
    expect(names(users.columns)).toEqual(['_id', '_creationTime', 'name', 'email', 'teamId', 'tags', 'status', 'role', 'profile', 'settings', 'deletedAt']);
    const col = (n: string) => users.columns.find((c) => c.name === n)!;
    expect(col('name')).toMatchObject({ type: 'string', nullable: false });
    expect(col('teamId')).toMatchObject({ type: 'Id<"teams">', nullable: true });
    expect(col('tags')).toMatchObject({ type: 'string', isArray: true, nullable: false });
    expect(col('profile')).toMatchObject({ type: 'object', nullable: false });
    expect(col('deletedAt')).toMatchObject({ type: 'number', nullable: true });
    expect(table('embeddings').columns.find((c) => c.name === 'vector')).toMatchObject({ type: 'float64', isArray: true });
    expect(table('embeddings').columns.find((c) => c.name === 'count')).toMatchObject({ type: 'int64' });
    expect(table('teams').columns.find((c) => c.name === 'plan')!.type).toBe('literal("pro")');
    expect(table('messages').columns.find((c) => c.name === 'mentions')!.comment).toBe('Users mentioned in the message.');
    // A field on the same line as its table key does not take the table's comment.
    const oneLine = parse('import { defineSchema, defineTable } from "convex/server";\n// Teams\nexport default defineSchema({\n  // All teams\n  teams: defineTable({ name: v.string() }),\n});\n');
    expect(oneLine.entities[0].comment).toBe('All teams');
    expect(oneLine.entities[0].columns[2].comment).toBeUndefined();
  });

  it('turns literal unions into enums (nullable when v.null() is a member)', () => {
    const users = table('users');
    expect(users.columns.find((c) => c.name === 'status')).toMatchObject({ type: 'string', enumRef: 'users_status', nullable: false });
    expect(users.columns.find((c) => c.name === 'role')).toMatchObject({ enumRef: 'users_role', nullable: true });
    expect(r.enums.map((e) => [e.name, e.values])).toEqual([
      ['users_status', ['active', 'banned']],
      ['users_role', ['admin', 'member']],
      ['channels_kind', ['public', 'direct']],
    ]);
  });

  it('merges the shapes of union tables (fields missing from a shape are nullable)', () => {
    const ch = table('channels');
    expect(names(ch.columns)).toEqual(['_id', '_creationTime', 'kind', 'name', 'members']);
    expect(ch.columns.find((c) => c.name === 'kind')).toMatchObject({ nullable: false, enumRef: 'channels_kind' });
    expect(ch.columns.find((c) => c.name === 'name')).toMatchObject({ type: 'string', nullable: true });
  });

  it('reads v.id references, arrays of ids and ids nested in objects', () => {
    const rel = (from: string, col: string) => r.relations.filter((x) => x.from.name === from && x.fromColumns[0] === col);
    expect(rel('users', 'teamId')).toEqual([expect.objectContaining({ to: { name: 'teams' }, cardinality: 'many-to-one', optional: true, kind: 'orm' })]);
    expect(rel('teams', 'ownerId')[0]).toMatchObject({ to: { name: 'users' }, optional: false });
    expect(rel('messages', 'mentions')[0]).toMatchObject({ to: { name: 'users' }, cardinality: 'many-to-many' });
    expect(rel('channels', 'members')[0]).toMatchObject({ to: { name: 'users' }, cardinality: 'many-to-many' });
    expect(rel('users', 'settings')[0]).toMatchObject({ to: { name: 'channels' }, cardinality: 'many-to-one' });
    expect(rel('users', 'profile')[0]).toMatchObject({ to: { name: '_storage' } });
  });

  it('reads indexes chained on tables and table variables', () => {
    expect(table('users').indexes).toEqual([
      expect.objectContaining({ name: 'by_email', columns: ['email'], unique: false }),
      expect.objectContaining({ name: 'by_team_and_name', columns: ['teamId', 'name'] }),
    ]);
    expect(table('messages').indexes!.map((i) => [i.name, i.columns])).toEqual([
      ['by_channel', ['channel']],
      ['search_body', ['body']],
    ]);
    expect(table('embeddings').indexes!.map((i) => [i.name, i.columns])).toEqual([['by_vector', ['vector']]]);
  });

  it('handles tables in a const object, defineTable(v.object(…)), field variables and `.fields` spreads', () => {
    const text = `
import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';
const base = v.object({ title: v.string(), done: v.boolean() });
const fields = { ...base.fields, listId: v.id('lists') };
const tables = {
  lists: defineTable(v.object({ name: v.string() })),
  tasks: defineTable(fields).index('by_list', ['listId']),
};
const listsTable = tables.lists;
export default defineSchema(tables);
`;
    const res = parse(text);
    expect(res.entities.map((e) => [e.name, names(e.columns).slice(2)])).toEqual([
      ['lists', ['name']],
      ['tasks', ['title', 'done', 'listId']],
    ]);
    expect(res.relations[0]).toMatchObject({ from: { name: 'tasks' }, fromColumns: ['listId'], to: { name: 'lists' } });
  });

  it('keeps tables imported from other files with their system fields and a warning', () => {
    const res = parse("import { defineSchema } from 'convex/server';\nimport { users } from './tables';\nexport default defineSchema({ users });\n");
    expect(res.entities.map((e) => [e.name, names(e.columns)])).toEqual([['users', ['_id', '_creationTime']]]);
    expect(res.warnings?.[0].message).toMatch(/defined outside this file/);
  });

  it('never throws on malformed input', () => {
    for (let i = 0; i < SCHEMA.length; i += 37) expect(() => parse(SCHEMA.slice(0, i))).not.toThrow();
    expect(() => parse('defineSchema({ a: defineTable(a), b: b, ...c, d: defineTable(v.union(')).not.toThrow();
    expect(() => parse('const a = b; const b = a; defineSchema({ a, b: defineTable({ x: a }) })')).not.toThrow();
  });
});

describe('convex end-to-end', () => {
  it('resolves collections, keys and relations', () => {
    const model = buildModel({
      workspaceName: 'chat',
      stats: { filesFound: 1, filesRead: 1, filesParsed: 1, durationMs: 1, truncated: false },
      results: [{ file: 'convex/schema.ts', kind: 'convex', result: parse(SCHEMA) }],
    });
    const ids = model.entities.filter((e) => !e.external).map((e) => e.id);
    expect(ids).toEqual(['doc:channels', 'doc:embeddings', 'doc:messages', 'doc:teams', 'doc:users']);
    expect(model.entities.find((e) => e.id === 'doc:_storage')).toMatchObject({ external: true, kind: 'collection' });
    expect(model.engines.map((e) => [e.id, e.category])).toEqual([['convex', 'document']]);
    const users = model.entities.find((e) => e.id === 'doc:users')!;
    expect(users.engine).toBe('convex');
    expect(users.columns.find((c) => c.name === 'teamId')!.references).toEqual({ entity: 'doc:teams', column: '_id' });
    expect(users.columns.find((c) => c.name === 'status')!.enumRef).toBe('users_status');
    const rel = (from: string, col: string) => model.relations.find((x) => x.from === from && x.fromColumns[0] === col)!;
    expect(rel('doc:messages', 'author')).toMatchObject({ to: 'doc:users', toColumns: ['_id'], cardinality: 'many-to-one', optional: false });
    expect(rel('doc:messages', 'mentions')).toMatchObject({ to: 'doc:users', cardinality: 'many-to-many' });
    expect(model.sources).toEqual([{ kind: 'convex', label: 'Convex', files: 1, entities: 5 }]);
  });

  it('keeps Convex tables apart from SQL tables of the same name', () => {
    const model = buildModel({
      workspaceName: 'migration',
      stats: { filesFound: 2, filesRead: 2, filesParsed: 2, durationMs: 1, truncated: false },
      results: [
        {
          file: 'db/schema.sql',
          kind: 'sql',
          result: { entities: [{ name: 'users', kind: 'table', columns: [], source: { file: 'db/schema.sql', line: 0 } }], relations: [], enums: [] },
        },
        { file: 'convex/schema.ts', kind: 'convex', result: parse(SCHEMA) },
      ],
    });
    expect(model.relations.find((x) => x.fromColumns[0] === 'ownerId')).toMatchObject({ from: 'doc:teams', to: 'doc:users' });
    expect(model.relations.every((x) => x.from.startsWith('doc:'))).toBe(true);
  });
});
