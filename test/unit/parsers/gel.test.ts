import { describe, expect, it } from 'vitest';
import { buildModel } from '../../../src/core/resolve';
import { gelParser } from '../../../src/parsers/gel';

const parse = (text: string, path = 'dbschema/default.gel') => gelParser.parse({ path, text });
const names = (cols: { name: string }[]) => cols.map((c) => c.name);

const DEFAULT = `
using extension auth;

module default {
  scalar type Status extending enum<Active, Banned>;
  scalar type Slug extending str {
    constraint regexp(r'^[a-z0-9-]+$');
  }

  abstract type HasTimestamps {
    required created_at: datetime {
      default := datetime_current();
      readonly := true;
    }
    updated_at: datetime;
  }

  abstract type Owned {
    required owner: User {
      on target delete delete source;
    }
  }

  # A person with an account.
  type User extending HasTimestamps {
    required name: str {
      constraint exclusive;
      annotation description := 'Display name';
    };
    email: str;
    status: Status {
      default := Status.Active;
    }
    multi friends: User;
    team: Team;
    link manager -> User;
    required identity: ext::auth::Identity {
      constraint exclusive;
    };
    multi posts := .<author[is Post];
    property full_name := .name ++ ' (' ++ .email ++ ')';
    nicknames: array<str>;
    multi aliases: str;
    index on (.email);
    index on ((.name, .email));
    index fts::index on (fts::with_options(.name, language := fts::Language.eng));
    constraint exclusive on ((.email, .team));
  }

  type Team extending HasTimestamps {
    required name: str;
    slug: Slug;
    annotation title := 'Teams';
  }

  type Post extending HasTimestamps, Owned {
    required title: str;
    required author: User;
    multi tags: Tag {
      position: int64;
    }
    kind: enum<'draft', 'live'>;
  }

  type Tag {
    required label: str { constraint exclusive; };
  }

  type Admin extending User {
    level: int16 { default := 1; };
  }
}

module billing {
  type Invoice {
    required customer: default::User;
    required total: decimal;
    plan: default::Status;
  }
}
`;

const LEGACY = `
module default {
    abstract type Named {
        required property name -> str;
    }

    type Movie extending Named {
        property year -> int16;
        required link director -> Person {
            on target delete restrict;
        }
        multi link actors -> Person {
            property role -> str;
        }
        link studio extending base_link -> Studio;
        property tags -> array<str>;
    }

    type Person extending Named;

    type Studio {
        required property title -> str {
            constraint exclusive;
        }
    }
};
`;

describe('gel detect', () => {
  it('claims SDL files only', () => {
    expect(gelParser.detect({ path: 'dbschema/default.esdl', text: DEFAULT })).toBe(true);
    expect(gelParser.detect({ path: 'dbschema/default.gel', text: LEGACY })).toBe(true);
    expect(gelParser.detect({ path: 'dbschema/futures.esdl', text: 'using future simple_scoping;\n' })).toBe(false);
    expect(gelParser.extensions).toEqual(['.esdl', '.gel']);
  });
});

describe('gel parse (current syntax)', () => {
  const r = parse(DEFAULT);
  const type = (n: string) => r.entities.find((e) => e.name === n)!;
  const col = (t: string, c: string) => type(t).columns.find((x) => x.name === c)!;

  it('reads types, modules, abstract bases and the implicit id', () => {
    expect(r.entities.map((e) => [e.name, e.schema ?? '', !!e.abstract])).toEqual([
      ['HasTimestamps', '', true],
      ['Owned', '', true],
      ['User', '', false],
      ['Team', '', false],
      ['Post', '', false],
      ['Tag', '', false],
      ['Admin', '', false],
      ['Invoice', 'billing', false],
    ]);
    expect(type('User')).toMatchObject({ kind: 'table', modelName: 'User', nameCertainty: 2, engine: 'gel', extends: ['HasTimestamps'], comment: 'A person with an account.' });
    expect(type('Post').extends).toEqual(['HasTimestamps', 'Owned']);
    expect(type('Team').comment).toBe('Teams');
    expect(type('User').columns[0]).toMatchObject({ name: 'id', type: 'uuid', primaryKey: true, nullable: false, generated: true });
    expect(names(type('HasTimestamps').columns)).toEqual(['created_at', 'updated_at']);
    expect(r.engines).toEqual([{ engine: 'gel', line: expect.any(Number), detail: 'Gel / EdgeDB schema' }]);
  });

  it('reads properties with required, exclusive, defaults, annotations and arrays', () => {
    expect(names(type('User').columns)).toEqual(['id', 'name', 'email', 'status', 'team', 'manager', 'identity', 'nicknames', 'aliases']);
    expect(col('User', 'name')).toMatchObject({ type: 'str', nullable: false, unique: true, comment: 'Display name' });
    expect(col('User', 'email')).toMatchObject({ type: 'str', nullable: true, unique: false });
    expect(col('User', 'status')).toMatchObject({ type: 'Status', default: 'Status.Active' });
    expect(col('User', 'nicknames')).toMatchObject({ type: 'str', isArray: true });
    expect(col('User', 'aliases')).toMatchObject({ type: 'str', isArray: true });
    expect(col('HasTimestamps', 'created_at')).toMatchObject({ type: 'datetime', nullable: false, default: 'datetime_current()' });
    expect(col('Team', 'slug').type).toBe('Slug'); // declared scalar: a property, not a link
    expect(col('Invoice', 'total')).toMatchObject({ type: 'decimal', nullable: false });
  });

  it('turns single links into uuid columns with many-to-one relations', () => {
    expect(col('User', 'team')).toMatchObject({ type: 'uuid', nullable: true });
    const rel = (from: string, c: string) => r.relations.find((x) => x.from.model === from && x.fromColumns[0] === c)!;
    expect(rel('User', 'team')).toMatchObject({ to: { model: 'Team', name: 'Team' }, toColumns: ['id'], cardinality: 'many-to-one', optional: true });
    expect(rel('User', 'manager')).toMatchObject({ to: { model: 'User' }, optional: true });
    expect(rel('User', 'identity')).toMatchObject({ to: { model: 'Identity', schema: 'ext::auth' }, cardinality: 'one-to-one', optional: false });
    expect(rel('Owned', 'owner')).toMatchObject({ from: { model: 'Owned' }, to: { model: 'User' }, onDelete: 'CASCADE', optional: false });
    expect(rel('Invoice', 'customer')).toMatchObject({ from: { model: 'Invoice', name: 'Invoice', schema: 'billing' }, to: { model: 'User', name: 'User' } });
    expect(rel('Invoice', 'customer').to.schema).toBeUndefined();
  });

  it('turns multi links into many-to-many relations through the implicit link table', () => {
    const m2m = r.relations.filter((x) => x.cardinality === 'many-to-many');
    expect(m2m.map((x) => [x.from.model, x.to.model, x.through?.name])).toEqual([
      ['User', 'User', 'User.friends'],
      ['Post', 'Tag', 'Post.tags'],
      ['Admin', 'User', 'Admin.friends'], // inherited from the concrete base User
    ]);
  });

  it('skips computed pointers and backlinks', () => {
    expect(type('User').columns.some((c) => c.name === 'posts' || c.name === 'full_name')).toBe(false);
    expect(r.relations.some((x) => x.navigation === 'posts')).toBe(false);
  });

  it('reads enums (scalar and inline), schema-qualified enum hints and indexes', () => {
    expect(r.enums.map((e) => [e.name, e.values])).toEqual([
      ['Status', ['Active', 'Banned']],
      ['Post_kind', ['draft', 'live']],
    ]);
    expect(col('Post', 'kind')).toMatchObject({ type: 'enum', enumRef: 'Post_kind' });
    expect(col('Invoice', 'plan').type).toBe('Status');
    expect(type('User').indexes!.map((i) => [i.columns, i.unique])).toEqual([
      [['email'], false],
      [['name', 'email'], false],
      [['email', 'team'], true],
    ]);
  });

  it('flattens concrete bases declared in the same file', () => {
    const admin = type('Admin');
    expect(names(admin.columns)).toEqual(['id', 'name', 'email', 'status', 'team', 'manager', 'identity', 'nicknames', 'aliases', 'level']);
    expect(admin.extends).toEqual(['HasTimestamps']);
    expect(r.relations.filter((x) => x.from.model === 'Admin').map((x) => x.navigation)).toEqual(['friends', 'team', 'manager', 'identity']);
  });
});

describe('gel parse (legacy syntax)', () => {
  const r = parse(LEGACY);

  it('reads property / link pointers with arrows', () => {
    const movie = r.entities.find((e) => e.name === 'Movie')!;
    expect(names(movie.columns)).toEqual(['id', 'year', 'director', 'studio', 'tags']);
    expect(movie.columns.find((c) => c.name === 'tags')).toMatchObject({ type: 'str', isArray: true });
    expect(r.entities.find((e) => e.name === 'Person')).toMatchObject({ extends: ['Named'], columns: [expect.objectContaining({ name: 'id' })] });
    expect(r.entities.find((e) => e.name === 'Studio')!.columns[1]).toMatchObject({ name: 'title', unique: true, nullable: false });
    const director = r.relations.find((x) => x.navigation === 'director')!;
    expect(director).toMatchObject({ to: { model: 'Person' }, onDelete: 'RESTRICT', optional: false });
    expect(r.relations.find((x) => x.navigation === 'actors')).toMatchObject({ cardinality: 'many-to-many', through: { name: 'Movie.actors' } });
    expect(r.relations.find((x) => x.navigation === 'studio')).toMatchObject({ to: { model: 'Studio' } });
  });

  it('never throws on malformed input', () => {
    for (let i = 0; i < DEFAULT.length; i += 29) expect(() => parse(DEFAULT.slice(0, i))).not.toThrow();
    expect(() => parse('module { type { required : ; } } } }')).not.toThrow();
    expect(() => parse("type X { a: str { default := 'unterminated")).not.toThrow();
    expect(() => parse('type $$ abc')).not.toThrow();
  });
});

describe('gel end-to-end', () => {
  it('resolves inherited columns, links and link tables', () => {
    const model = buildModel({
      workspaceName: 'app',
      stats: { filesFound: 2, filesRead: 2, filesParsed: 2, durationMs: 1, truncated: false },
      results: [
        { file: 'dbschema/default.gel', kind: 'gel', result: parse(DEFAULT) },
        { file: 'dbschema/movies.esdl', kind: 'gel', result: parse(LEGACY, 'dbschema/movies.esdl') },
      ],
    });
    const ids = model.entities.filter((e) => !e.external).map((e) => e.id);
    expect(ids).toEqual(['admin', 'movie', 'person', 'post', 'studio', 'tag', 'team', 'user', 'billing.invoice']);
    expect(model.entities.find((e) => e.id === 'ext::auth.identity')).toMatchObject({ external: true });
    const post = model.entities.find((e) => e.id === 'post')!;
    expect(names(post.columns)).toEqual(['created_at', 'updated_at', 'owner', 'id', 'title', 'author', 'kind']);
    expect(post.columns.find((c) => c.name === 'owner')!.references).toEqual({ entity: 'user', column: 'id' });
    expect(post.engine).toBe('gel');
    const owner = model.relations.find((x) => x.from === 'post' && x.fromColumns[0] === 'owner')!;
    expect(owner).toMatchObject({ to: 'user', cardinality: 'many-to-one', onDelete: 'CASCADE', optional: false });
    expect(model.relations.find((x) => x.throughName === 'Post.tags')).toMatchObject({ from: 'post', to: 'tag', cardinality: 'many-to-many' });
    expect(model.relations.find((x) => x.from === 'billing.invoice')).toMatchObject({ to: 'user', fromColumns: ['customer'] });
    const user = model.entities.find((e) => e.id === 'user')!;
    expect(user.columns.find((c) => c.name === 'status')!.enumRef).toBe('status');
    expect(model.entities.find((e) => e.id === 'billing.invoice')!.columns.find((c) => c.name === 'plan')!.enumRef).toBe('status');
    expect(model.relations.find((x) => x.from === 'user' && x.fromColumns[0] === 'identity')).toMatchObject({ cardinality: 'one-to-one' });
    expect(model.entities.find((e) => e.id === 'person')!.columns.map((c) => c.name)).toEqual(['name', 'id']);
    expect(model.engines.map((e) => e.id)).toEqual(['gel']);
  });
});
