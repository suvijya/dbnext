import { describe, expect, it } from 'vitest';
import { buildModel } from '../../../src/core/resolve';
import { ponyParser } from '../../../src/parsers/pony';

const parse = (text: string, path = 'app/models.py') => ponyParser.parse({ path, text });
const names = (cols: { name: string }[]) => cols.map((c) => c.name);

const MODELS = `
from datetime import datetime
from decimal import Decimal
from pony.orm import *

db = Database()


class Person(db.Entity):
    """Somebody who owns cars."""
    _table_ = "people"
    id = PrimaryKey(int, auto=True)
    name = Required(str, 100, unique=True)
    nickname = Optional(str)
    age = Optional(int, index="idx_person_age")
    cars = Set("Car")
    passport = Optional("Passport")
    friends = Set("Person", reverse="friends")
    courses = Set("Course")
    composite_key(name, age)


class Car(db.Entity):
    make = Required(str)
    price = Optional(Decimal, nullable=True)
    owner = Required(Person, column="owner_id")
    previous_owner = Optional(Person, reverse="sold")


class Passport(db.Entity):
    number = PrimaryKey(str)
    person = Required(Person)
    issued = Required(datetime, sql_default="CURRENT_TIMESTAMP")


class Course(db.Entity):
    _table_ = ("school", "courses")
    title = Required(str)
    semester = Required(int)
    students = Set(Person, table="enrollments")
    PrimaryKey(title, semester)


class Student(Person):
    gpa = Required(float)
    mentor = Optional("Teacher")


class Teacher(Person):
    degree = Required(str)
    mentees = Set(Student)


db.bind(provider="postgres", user="app", host="localhost", database="app")
db.generate_mapping(create_tables=True)
`;

describe('pony detect', () => {
  it('claims Pony entity modules', () => {
    expect(ponyParser.detect({ path: 'app/models.py', text: MODELS })).toBe(true);
    expect(ponyParser.detect({ path: 'm.py', text: 'from pony import orm\ndb = orm.Database()\nclass A(db.Entity):\n    x = orm.Required(int)\n' })).toBe(true);
  });

  it('ignores other Python files', () => {
    expect(ponyParser.detect({ path: 'm.py', text: 'from peewee import Model, CharField\nclass User(Model):\n    name = CharField()\n' })).toBe(false);
    expect(ponyParser.detect({ path: 'm.py', text: 'from my.lib import Entity\nclass Pony(Entity):\n    pass\n' })).toBe(false);
  });
});

describe('pony parse', () => {
  const r = parse(MODELS);
  const ent = (model: string) => r.entities.find((e) => e.modelName === model)!;
  const col = (model: string, c: string) => ent(model).columns.find((x) => x.name === c)!;
  const rel = (model: string, nav: string) => r.relations.find((x) => x.from.model === model && x.navigation === nav);

  it('names tables after the class unless _table_ says otherwise', () => {
    expect(r.entities.map((e) => [e.modelName, e.name, e.schema, e.nameCertainty])).toEqual([
      ['Person', 'people', undefined, 2],
      ['Car', 'Car', undefined, 0],
      ['Passport', 'Passport', undefined, 0],
      ['Course', 'courses', 'school', 2],
      ['Student', 'people', undefined, 2],
      ['Teacher', 'people', undefined, 2],
    ]);
    expect(ent('Person').comment).toBe('Somebody who owns cars.');
  });

  it('reads attributes, keys and Pony nullability rules', () => {
    expect(names(ent('Person').columns)).toEqual(['id', 'name', 'nickname', 'age', 'classtype']);
    expect(col('Person', 'id')).toMatchObject({ type: 'int', primaryKey: true, generated: true, nullable: false });
    expect(col('Person', 'name')).toMatchObject({ type: 'str(100)', unique: true, nullable: false });
    expect(col('Person', 'nickname').nullable).toBe(false); // Optional(str) stores '' instead of NULL
    expect(col('Person', 'age').nullable).toBe(true);
    expect(col('Person', 'classtype')).toMatchObject({ type: 'str', nullable: false });
    expect(ent('Person').indexes).toEqual([
      expect.objectContaining({ name: 'idx_person_age', columns: ['age'], unique: false }),
      expect.objectContaining({ columns: ['name', 'age'], unique: true }),
    ]);
    expect(col('Car', 'price')).toMatchObject({ type: 'Decimal', nullable: true });
    expect(names(ent('Car').columns)).toEqual(['id', 'make', 'price', 'owner_id', 'previous_owner']);
    expect(col('Passport', 'number')).toMatchObject({ primaryKey: true, nullable: false, type: 'str' });
    expect(col('Passport', 'issued').default).toBe('CURRENT_TIMESTAMP');
    expect(names(ent('Course').columns)).toEqual(['title', 'semester']);
    expect(ent('Course').columns.every((c) => c.primaryKey)).toBe(true);
  });

  it('pairs both sides of relationships and places foreign keys like Pony', () => {
    expect(rel('Car', 'owner')).toMatchObject({ fromColumns: ['owner_id'], to: { model: 'Person' }, cardinality: 'many-to-one', optional: false });
    expect(col('Car', 'owner_id')).toMatchObject({ type: 'int', nullable: false });
    expect(rel('Person', 'cars')).toBeUndefined(); // the Car side holds the foreign key
    // one-to-one: the Required side holds the column
    expect(rel('Passport', 'person')).toMatchObject({ fromColumns: ['person'], cardinality: 'one-to-one' });
    expect(rel('Person', 'passport')).toBeUndefined();
    // reverse missing in the file: a plain many-to-one on this side
    expect(rel('Car', 'previous_owner')).toMatchObject({ fromColumns: ['previous_owner'], optional: true, cardinality: 'many-to-one' });
  });

  it('reads many-to-many sets with Pony join table names', () => {
    const m2m = r.relations.filter((x) => x.cardinality === 'many-to-many');
    expect(m2m.map((x) => [x.from.model, x.to.model, x.through?.name])).toEqual([
      ['Person', 'Person', 'Person_friends'],
      ['Course', 'Person', 'enrollments'],
    ]);
    // Set ↔ Optional is one-to-many: the Optional side holds the foreign key.
    expect(rel('Student', 'mentor')).toMatchObject({ fromColumns: ['mentor'], to: { model: 'Teacher' }, cardinality: 'many-to-one' });
    expect(rel('Teacher', 'mentees')).toBeUndefined();
    expect(rel('Person', 'courses')).toBeUndefined(); // emitted once, from the side sorting first
  });

  it('stores subclasses in the root table (nullable columns, classtype discriminator)', () => {
    expect(ent('Student')).toMatchObject({ extends: ['Person'], sharedTable: true });
    expect(names(ent('Student').columns)).toEqual(['gpa', 'mentor']);
    expect(col('Student', 'gpa').nullable).toBe(true);
  });

  it('reads the engine from db.bind / Database', () => {
    expect(r.engines).toEqual([{ engine: 'postgresql', line: expect.any(Number), detail: 'Pony ORM provider "postgres"' }]);
    expect(parse("from pony.orm import Database\ndb = Database('sqlite', 'app.sqlite', create_db=True)\n").engines?.[0].engine).toBe('sqlite');
  });

  it('names the join table after both entities in alphabetical order', () => {
    const text = 'from pony.orm import *\ndb = Database()\nclass Tag(db.Entity):\n    products = Set("Product")\nclass Product(db.Entity):\n    tags = Set(Tag)\n';
    expect(parse(text).relations.map((x) => [x.from.model, x.to.model, x.through?.name])).toEqual([['Product', 'Tag', 'Product_Tag']]);
  });

  it('pairs one-to-one Optional sides by entity name order', () => {
    const text = 'from pony.orm import *\ndb = Database()\nclass Wife(db.Entity):\n    husband = Optional("Husband")\nclass Husband(db.Entity):\n    wife = Optional(Wife)\n';
    const res = parse(text);
    expect(res.relations.map((x) => [x.from.model, x.fromColumns[0], x.cardinality])).toEqual([['Husband', 'wife', 'one-to-one']]);
  });

  it('never throws on malformed input', () => {
    for (let i = 0; i < MODELS.length; i += 43) expect(() => parse(MODELS.slice(0, i))).not.toThrow();
    expect(() => parse('from pony.orm import *\nclass A(A):\n    x = Set(\n')).not.toThrow();
    expect(() => parse('from pony.orm import *\nclass A(db.Entity):\n    PrimaryKey(\n    b = Required("A", reverse="b")\n')).not.toThrow();
  });
});

describe('pony end-to-end', () => {
  it('resolves tables, single-table inheritance, keys and relations', () => {
    const model = buildModel({
      workspaceName: 'pony',
      stats: { filesFound: 1, filesRead: 1, filesParsed: 1, durationMs: 1, truncated: false },
      results: [{ file: 'app/models.py', kind: 'pony', result: parse(MODELS) }],
    });
    expect(model.entities.filter((e) => !e.external).map((e) => e.id)).toEqual(['car', 'passport', 'people', 'school.courses']);
    const people = model.entities.find((e) => e.id === 'people')!;
    expect(people.modelNames).toEqual(['Person', 'Student', 'Teacher']);
    expect(names(people.columns)).toEqual(['id', 'name', 'nickname', 'age', 'classtype', 'gpa', 'mentor', 'degree']);
    expect(people.engine).toBe('postgresql');
    const car = model.entities.find((e) => e.id === 'car')!;
    expect(car.columns.find((c) => c.name === 'owner_id')!.references).toEqual({ entity: 'people', column: 'id' });
    expect(model.relations.find((x) => x.from === 'passport')).toMatchObject({ to: 'people', fromColumns: ['person'], cardinality: 'one-to-one' });
    expect(model.relations.find((x) => x.throughName === 'enrollments')).toMatchObject({ from: 'school.courses', to: 'people', cardinality: 'many-to-many' });
    expect(model.relations.find((x) => x.from === 'people' && x.fromColumns[0] === 'mentor')).toMatchObject({ to: 'people', optional: true });
  });
});
