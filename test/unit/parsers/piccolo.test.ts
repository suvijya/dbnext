import { describe, expect, it } from 'vitest';
import { buildModel } from '../../../src/core/resolve';
import { piccoloParser } from '../../../src/parsers/piccolo';

const parse = (text: string, path = 'music/tables.py') => piccoloParser.parse({ path, text });
const names = (cols: { name: string }[]) => cols.map((c) => c.name);

const TABLES = `
from piccolo.table import Table
from piccolo.columns import (
    Array,
    BigInt,
    Boolean,
    ForeignKey,
    LazyTableReference,
    M2M,
    OnDelete,
    Serial,
    Text,
    Timestamptz,
    UUID,
    Varchar,
)
from piccolo.columns.defaults.timestamptz import TimestamptzNow


class AuditMixin:
    created_at = Timestamptz(default=TimestamptzNow())


class Manager(Table):
    """People who manage bands."""
    name = Varchar(length=50, unique=True)
    mentor = ForeignKey(references="self")


class Band(AuditMixin, Table, tablename="music_band", schema="music", help_text="A band"):
    name = Varchar(length=100, index=True)
    manager = ForeignKey(references=Manager, on_delete=OnDelete.set_null)
    popularity = BigInt(default=0, null=True)
    tags = Array(base_column=Varchar())
    genres = M2M(LazyTableReference("GenreToBand", module_path=__name__))


class Genre(Table):
    id = UUID(primary_key=True)
    name = Varchar(db_column_name="genre_name", help_text="Display name")
    bands = M2M(LazyTableReference("GenreToBand", module_path=__name__))


class GenreToBand(Table):
    band = ForeignKey(Band)
    genre = ForeignKey(Genre, null=False, on_delete=OnDelete.cascade, target_column=Genre.id)
    reason = Text(null=True)


class Concert(Table):
    band = ForeignKey(LazyTableReference(table_class_name="Band", app_name="music"))
    venue = ForeignKey(references="venues.tables.Venue", unique=True)
    sold_out = Boolean()

    @classmethod
    def get_readable(cls):
        return "concert"


class Settings:
    debug = True
`;

describe('piccolo detect', () => {
  it('claims Piccolo table modules and piccolo_conf.py', () => {
    expect(piccoloParser.detect({ path: 'music/tables.py', text: TABLES })).toBe(true);
    const conf = 'from piccolo.conf.apps import AppRegistry\nfrom piccolo.engine.postgres import PostgresEngine\n\nDB = PostgresEngine(config={"database": "music"})\n';
    expect(piccoloParser.detect({ path: 'piccolo_conf.py', text: conf })).toBe(true);
  });

  it('ignores other Python files', () => {
    expect(piccoloParser.detect({ path: 'models.py', text: 'from django.db import models\nclass Band(models.Model):\n    name = models.CharField(max_length=10)\n' })).toBe(false);
    // `Table` of another library
    expect(piccoloParser.detect({ path: 'report.py', text: 'from astropy.table import Table\nclass Report(Table):\n    pass\n' })).toBe(false);
    // mentions piccolo only in a comment / string
    expect(piccoloParser.detect({ path: 'x.py', text: '# piccolo is nice\nclass A(Table):\n    pass\n' })).toBe(false);
  });
});

describe('piccolo auto-migrations', () => {
  const MIGRATION = `from piccolo.apps.migrations.auto import MigrationManager
from piccolo.table import Table


class Manager(Table, tablename="manager"):
    pass


ID = "2020-12-17T18:44:30"


async def forwards():
    manager = MigrationManager(migration_id=ID, app_name="music")
    manager.add_table("Manager", tablename="manager")
    return manager
`;

  it('are not claimed: their Table stubs may name tables dropped or renamed since', () => {
    expect(piccoloParser.detect({ path: 'music/piccolo_migrations/2020-12-17T18-44-30.py', text: MIGRATION })).toBe(false);
    expect(piccoloParser.detect({ path: 'music/piccolo_migrations/helpers.py', text: TABLES })).toBe(false);
    // MigrationManager anywhere else
    expect(piccoloParser.detect({ path: 'music/migrations/0001.py', text: MIGRATION })).toBe(false);
    expect(parse(MIGRATION, 'music/piccolo_migrations/x.py').entities).toEqual([]);
  });
});

describe('piccolo parse', () => {
  const r = parse(TABLES);
  const ent = (model: string) => r.entities.find((e) => e.modelName === model)!;
  const col = (model: string, c: string) => ent(model).columns.find((x) => x.name === c)!;

  it('names tables (snake_case by default) and reads class keyword arguments', () => {
    expect(r.entities.map((e) => [e.modelName, e.name, e.nameCertainty, !!e.abstract])).toEqual([
      ['Manager', 'manager', 0, false],
      ['Band', 'music_band', 2, false],
      ['Genre', 'genre', 0, false],
      ['GenreToBand', 'genre_to_band', 0, false],
      ['Concert', 'concert', 0, false],
      ['AuditMixin', 'audit_mixin', 0, true],
    ]);
    expect(ent('Band')).toMatchObject({ schema: 'music', comment: 'A band' });
    expect(ent('Manager').comment).toBe('People who manage bands.');
  });

  it('adds the implicit Serial id, inherits mixin columns and reads column options', () => {
    expect(names(ent('Band').columns)).toEqual(['id', 'created_at', 'name', 'manager', 'popularity', 'tags']);
    expect(col('Band', 'id')).toMatchObject({ type: 'Serial', primaryKey: true, nullable: false, generated: true });
    expect(col('Band', 'name')).toMatchObject({ type: 'Varchar(100)', nullable: false });
    expect(col('Band', 'popularity')).toMatchObject({ type: 'BigInt', nullable: true, default: '0' });
    expect(col('Band', 'tags')).toMatchObject({ type: 'Varchar', isArray: true });
    expect(col('Band', 'created_at')).toMatchObject({ type: 'Timestamptz', default: 'TimestamptzNow()' });
    expect(ent('Band').indexes).toEqual([expect.objectContaining({ columns: ['name'], unique: false })]);
    expect(col('Manager', 'name')).toMatchObject({ unique: true });
    expect(names(ent('Genre').columns)).toEqual(['id', 'genre_name']);
    expect(col('Genre', 'id')).toMatchObject({ type: 'UUID', primaryKey: true });
    expect(col('Genre', 'genre_name').comment).toBe('Display name');
    expect(names(ent('Concert').columns)).toEqual(['id', 'band', 'venue', 'sold_out']);
  });

  it('reads foreign keys: column named after the attribute, nullable, ON DELETE CASCADE by default', () => {
    expect(col('Band', 'manager')).toMatchObject({ type: 'ForeignKey', nullable: true });
    expect(col('GenreToBand', 'genre').nullable).toBe(false);
    const rel = (model: string, c: string) => r.relations.find((x) => x.from.model === model && x.fromColumns[0] === c)!;
    expect(rel('Band', 'manager')).toMatchObject({ to: { model: 'Manager' }, cardinality: 'many-to-one', onDelete: 'SET NULL', onUpdate: 'CASCADE', optional: true });
    expect(rel('Manager', 'mentor')).toMatchObject({ to: { model: 'Manager' } });
    expect(rel('GenreToBand', 'band')).toMatchObject({ to: { model: 'Band' }, onDelete: 'CASCADE' });
    expect(rel('GenreToBand', 'genre')).toMatchObject({ to: { model: 'Genre' }, toColumns: ['id'], optional: false });
    expect(rel('Concert', 'band').to).toEqual({ model: 'Band' });
    expect(rel('Concert', 'venue')).toMatchObject({ to: { model: 'Venue' }, cardinality: 'one-to-one' });
  });

  it('turns M2M into many-to-many relations through the join table', () => {
    const m2m = r.relations.filter((x) => x.cardinality === 'many-to-many');
    expect(m2m.map((x) => [x.from.model, x.to.model, x.through?.model])).toEqual([
      ['Band', 'Genre', 'GenreToBand'],
      ['Genre', 'Band', 'GenreToBand'],
    ]);
  });

  it('reads the engine from piccolo_conf.py', () => {
    const conf = 'from piccolo.engine.sqlite import SQLiteEngine\n\nDB = SQLiteEngine(path="music.sqlite")\n';
    const res = parse(conf, 'piccolo_conf.py');
    expect(res.entities).toEqual([]);
    expect(res.engines).toEqual([{ engine: 'sqlite', line: 2, detail: 'Piccolo SQLiteEngine' }]);
  });

  it('never throws on malformed input', () => {
    for (let i = 0; i < TABLES.length; i += 41) expect(() => parse(TABLES.slice(0, i))).not.toThrow();
    expect(() => parse('from piccolo.table import Table\nclass A(A, Table):\n    b = ForeignKey(\n')).not.toThrow();
    expect(() => parse('from piccolo.table import Table\nclass A(B):\n    x = M2M()\nclass B(A, Table):\n    pass\n')).not.toThrow();
  });
});

describe('piccolo end-to-end', () => {
  it('resolves tables, keys, foreign keys and the join table', () => {
    const mixins = 'from piccolo.columns import Boolean\n\n\nclass FavouriteMixin:\n    favourite = Boolean(default=False)\n';
    const venues = 'from piccolo.table import Table\nfrom piccolo.columns import Varchar\nfrom music.mixins import FavouriteMixin\n\n\nclass Venue(FavouriteMixin, Table):\n    name = Varchar()\n';
    const model = buildModel({
      workspaceName: 'music',
      stats: { filesFound: 3, filesRead: 3, filesParsed: 3, durationMs: 1, truncated: false },
      results: [
        { file: 'music/tables.py', kind: 'piccolo', result: parse(TABLES) },
        { file: 'music/mixins.py', kind: 'piccolo', result: parse(mixins, 'music/mixins.py') },
        { file: 'venues/tables.py', kind: 'piccolo', result: parse(venues, 'venues/tables.py') },
      ],
    });
    expect(model.entities.filter((e) => !e.external).map((e) => e.id)).toEqual(['concert', 'genre', 'genre_to_band', 'manager', 'venue', 'music.music_band']);
    expect(model.entities.find((e) => e.id === 'venue')!.columns.map((c) => c.name)).toEqual(['favourite', 'id', 'name']);
    const band = model.entities.find((e) => e.id === 'music.music_band')!;
    expect(band.columns.find((c) => c.name === 'manager')!.references).toEqual({ entity: 'manager', column: 'id' });
    // The join table carries an extra column, so it stays a table of its own; M2M still links through it.
    expect(model.entities.find((e) => e.id === 'genre_to_band')!.joinTable).toBeUndefined();
    expect(model.relations.filter((x) => x.cardinality === 'many-to-many')).toEqual([
      expect.objectContaining({ from: 'music.music_band', to: 'genre', through: 'genre_to_band' }),
    ]);
    expect(model.relations.find((x) => x.from === 'concert' && x.fromColumns[0] === 'venue')).toMatchObject({ to: 'venue', cardinality: 'one-to-one' });
    expect(model.relations.find((x) => x.from === 'genre_to_band' && x.fromColumns[0] === 'genre')).toMatchObject({ to: 'genre', toColumns: ['id'], optional: false });
  });
});
