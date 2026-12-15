import { describe, expect, it } from 'vitest';
import type { FileResult, RawEntity, SchemaModel } from '../../../src/core/model';
import { buildModel } from '../../../src/core/resolve';
import { globToRegExp, includePatterns, parseFile } from '../../../src/core/scan';
import { registry } from '../../../src/parsers';
import { coredataParser } from '../../../src/parsers/coredata';

const PATH = 'App/Model.xcdatamodeld/Model.xcdatamodel/contents';
const parse = (text: string, path = PATH) => coredataParser.parse({ path, text });
const entity = (r: { entities: RawEntity[] }, name: string) => r.entities.find((e) => e.name === name)!;
const cols = (e: { columns: { name: string }[] }) => e.columns.map((c) => c.name);
const col = (e: { columns: { name: string }[] }, name: string) => e.columns.find((c) => c.name === name)! as RawEntity['columns'][number];

function model(files: Record<string, string>): SchemaModel {
  const results: FileResult[] = [];
  for (const [path, text] of Object.entries(files)) results.push(...parseFile({ path, text }, registry).results);
  return buildModel({
    workspaceName: 't', results, engineHints: [], warnings: [], inferRelations: false, now: new Date(0),
    stats: { filesFound: 1, filesRead: 1, filesParsed: 1, durationMs: 0, truncated: false },
  });
}

const MODEL = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0" lastSavedToolsVersion="22522" systemVersion="23C71" minimumToolsVersion="Automatic" sourceLanguage="Swift" userDefinedModelVersionIdentifier="">
    <entity name="Author" representedClassName="Author" syncable="YES" codeGenerationType="class">
        <attribute name="id" optional="YES" attributeType="UUID" usesScalarValueType="NO"/>
        <attribute name="name" attributeType="String" defaultValueString="Anonymous"/>
        <attribute name="age" optional="YES" attributeType="Integer 16" defaultValueString="0" usesScalarValueType="YES"/>
        <attribute name="cache" optional="YES" attributeType="String" transient="YES"/>
        <attribute name="initials" optional="YES" attributeType="String" derived="YES" derivationExpression="name"/>
        <relationship name="books" optional="YES" toMany="YES" deletionRule="Cascade" destinationEntity="Book" inverseName="author" inverseEntity="Book"/>
        <relationship name="profile" optional="YES" maxCount="1" deletionRule="Cascade" destinationEntity="Profile" inverseName="author" inverseEntity="Profile"/>
        <fetchIndex name="byNameIndex">
            <fetchIndexElement property="name" type="Binary" order="ascending"/>
        </fetchIndex>
        <uniquenessConstraints>
            <uniquenessConstraint>
                <constraint value="id"/>
            </uniquenessConstraint>
        </uniquenessConstraints>
    </entity>
    <!-- <entity name="Ghost" representedClassName="Ghost"/> -->
    <entity name="Book" representedClassName=".Book" parentEntity="Item" syncable="YES">
        <attribute name="isbn" attributeType="String"/>
        <attribute name="tags" optional="YES" attributeType="Transformable" valueTransformerName="NSSecureUnarchiveFromData" customClassName="[String]"/>
        <relationship name="author" maxCount="1" deletionRule="Nullify" destinationEntity="Author" inverseName="books" inverseEntity="Author"/>
        <relationship name="genres" optional="YES" toMany="YES" deletionRule="Nullify" destinationEntity="Genre" inverseName="books" inverseEntity="Genre"/>
        <uniquenessConstraints>
            <uniquenessConstraint>
                <constraint value="isbn"/>
                <constraint value="title"/>
            </uniquenessConstraint>
        </uniquenessConstraints>
    </entity>
    <entity name="Genre" representedClassName="Genre" syncable="YES">
        <attribute name="title" attributeType="String"/>
        <relationship name="books" optional="YES" toMany="YES" deletionRule="Nullify" destinationEntity="Book" inverseName="genres" inverseEntity="Book"/>
        <relationship name="parent" optional="YES" maxCount="1" deletionRule="Nullify" destinationEntity="Genre" inverseName="children" inverseEntity="Genre"/>
        <relationship name="children" optional="YES" toMany="YES" deletionRule="Cascade" destinationEntity="Genre" inverseName="parent" inverseEntity="Genre"/>
    </entity>
    <entity name="Item" representedClassName="Item" isAbstract="YES" syncable="YES">
        <attribute name="createdAt" attributeType="Date" usesScalarValueType="NO"/>
        <attribute name="title" optional="YES" attributeType="String"/>
    </entity>
    <entity name="Profile" representedClassName="MyApp.Profile" syncable="YES">
        <attribute name="bio" optional="YES" attributeType="String"/>
        <relationship name="author" maxCount="1" deletionRule="Nullify" destinationEntity="Author" inverseName="profile" inverseEntity="Author"/>
    </entity>
    <entity name="Note" representedClassName="Note" syncable="YES">
        <attribute name="text" attributeType="String"/>
        <relationship name="attachments" optional="YES" toMany="YES" deletionRule="Cascade" destinationEntity="Attachment"/>
        <relationship name="owner" optional="YES" maxCount="1" deletionRule="Nullify" destinationEntity="Author"/>
    </entity>
    <entity name="Attachment" representedClassName="Attachment" syncable="YES">
        <attribute name="data" optional="YES" attributeType="Binary" allowsExternalBinaryDataStorage="YES"/>
    </entity>
    <elements>
        <element name="Author" positionX="-63" positionY="-18" width="128" height="74"/>
    </elements>
</model>
`;

describe('coredataParser.detect and file selection', () => {
  it('claims Core Data model contents only', () => {
    expect(coredataParser.detect({ path: PATH, text: MODEL })).toBe(true);
    expect(coredataParser.detect({ path: PATH, text: '<?xml version="1.0"?><plist><dict/></plist>' })).toBe(false);
    expect(coredataParser.extensions).toEqual(['']);
  });

  it('is searched for `.xcdatamodel/contents` files and nothing else without an extension', () => {
    const include = globToRegExp(includePatterns(registry));
    expect(include.test(PATH)).toBe(true);
    expect(include.test('MyApp/Resources/Store.xcdatamodeld/Store 2.xcdatamodel/contents')).toBe(true);
    expect(include.test('docs/contents')).toBe(false);
    expect(include.test('Makefile')).toBe(false);
    expect(parseFile({ path: 'docs/contents', text: MODEL }, registry).results).toEqual([]);
    expect(parseFile({ path: PATH, text: MODEL }, registry).results.map((r) => r.kind)).toEqual(['coredata']);
  });
});

describe('coredataParser – entities and attributes', () => {
  const r = parse(MODEL);

  it('uses entity names as table and model names', () => {
    expect(r.entities.map((e) => e.name)).toEqual(['Author', 'Book', 'Genre', 'Item', 'Profile', 'Note', 'Attachment']);
    expect(entity(r, 'Author')).toMatchObject({ modelName: 'Author', nameCertainty: 2, engine: 'sqlite', kind: 'table' });
    expect(r.engines).toEqual([expect.objectContaining({ engine: 'sqlite' })]);
  });

  it('reads attribute types, optionality, defaults and derived attributes; skips transient ones', () => {
    const a = entity(r, 'Author');
    expect(cols(a)).toEqual(['id', 'name', 'age', 'initials']);
    expect(col(a, 'id')).toMatchObject({ type: 'UUID', nullable: true, unique: true });
    expect(col(a, 'name')).toMatchObject({ type: 'String', nullable: false, default: 'Anonymous' });
    expect(col(a, 'age')).toMatchObject({ type: 'Integer 16', default: '0' });
    expect(col(a, 'initials')).toMatchObject({ generated: true });
    expect(col(entity(r, 'Book'), 'tags')).toMatchObject({ type: 'Transformable([String])' });
  });

  it('reads fetch indexes and uniqueness constraints', () => {
    expect(entity(r, 'Author').indexes!.map((i) => [i.name ?? null, i.columns, i.unique])).toEqual([
      ['byNameIndex', ['name'], false],
      [null, ['id'], true],
    ]);
    expect(entity(r, 'Book').indexes!.map((i) => [i.columns, i.unique])).toEqual([[['isbn', 'title'], true]]);
  });

  it('stores sub-entities in their parent table and notes abstract entities and class names', () => {
    expect(entity(r, 'Book')).toMatchObject({ extends: ['Item'], sharedTable: true });
    expect(entity(r, 'Item').comment).toBe('Abstract entity. Sub-entities Book are stored in this table.');
    expect(entity(r, 'Item').abstract).toBeUndefined();
    expect(entity(r, 'Profile').comment).toBeUndefined(); // `MyApp.Profile` is the same class
    expect(entity(r, 'Book').comment).toBeUndefined(); // `.Book` (current module) too
  });

  it('ignores commented-out entities', () => {
    expect(r.entities.some((e) => e.name === 'Ghost')).toBe(false);
  });
});

describe('coredataParser – relationships', () => {
  const r = parse(MODEL);
  const rel = (from: string, column?: string) =>
    r.relations.filter((x) => x.from.model === from && (column === undefined || x.fromColumns[0] === column));

  it('keeps a to-one relationship as a column named after it', () => {
    expect(col(entity(r, 'Book'), 'author')).toMatchObject({ type: 'Author', nullable: false });
    expect(col(entity(r, 'Genre'), 'parent')).toMatchObject({ type: 'Genre', nullable: true });
    expect(cols(entity(r, 'Genre'))).not.toContain('children');
  });

  it('emits a relationship and its inverse once, with ON DELETE from the parent side', () => {
    expect(r.relations.filter((x) => [x.from.model, x.to.model].sort().join() === 'Author,Book')).toHaveLength(1);
    expect(rel('Book', 'author')[0]).toMatchObject({ to: { model: 'Author' }, cardinality: 'many-to-one', optional: false, onDelete: 'CASCADE' });
    expect(rel('Genre', 'parent')[0]).toMatchObject({ to: { model: 'Genre' }, cardinality: 'many-to-one', onDelete: 'CASCADE' });
    expect(rel('Author')).toEqual([]);
  });

  it('puts one-to-one keys on one side only (the side the other cascades to)', () => {
    expect(rel('Profile', 'author')[0]).toMatchObject({ to: { model: 'Author' }, cardinality: 'one-to-one' });
    expect(cols(entity(r, 'Author'))).not.toContain('profile');
  });

  it('turns to-many pairs into many-to-many relations', () => {
    const mm = r.relations.filter((x) => x.cardinality === 'many-to-many');
    expect(mm).toEqual([expect.objectContaining({ from: { model: 'Book' }, to: { model: 'Genre' } })]);
  });

  it('handles relationships without an inverse', () => {
    expect(rel('Note', 'owner')[0]).toMatchObject({ to: { model: 'Author' }, cardinality: 'many-to-one' });
    expect(rel('Note').find((x) => x.to.model === 'Attachment')).toMatchObject({ cardinality: 'one-to-many', fromColumns: [], toColumns: [] });
  });
});

describe('coredataParser – robustness', () => {
  it('returns nothing for empty or unrelated XML and never throws on truncated models', () => {
    expect(parse('').entities).toEqual([]);
    expect(parse('<model></model>').entities).toEqual([]);
    for (let i = 0; i < MODEL.length; i += 97) expect(() => parse(MODEL.slice(0, i))).not.toThrow();
    const half = parse(MODEL.slice(0, MODEL.indexOf('<entity name="Genre"')));
    expect(half.entities.map((e) => e.name)).toEqual(['Author', 'Book']);
  });

  it('accepts true/false booleans as well as YES/NO', () => {
    const r = parse('<model><entity name="A"><attribute name="x" optional="true" attributeType="String"/><attribute name="y" optional="NO" attributeType="String"/></entity></model>');
    expect(r.entities[0].columns.map((c) => c.nullable)).toEqual([true, false]);
  });
});

describe('Core Data end to end', () => {
  it('resolves inheritance, inverses and many-to-many through the model builder', () => {
    const m = model({ [PATH]: MODEL });
    const names = m.entities.filter((e) => !e.external).map((e) => e.name).sort();
    expect(names).toEqual(['Attachment', 'Author', 'Genre', 'Item', 'Note', 'Profile']); // Book lives in Item
    const item = m.entities.find((e) => e.name === 'Item')!;
    expect(item.columns.map((c) => c.name)).toEqual(expect.arrayContaining(['createdAt', 'title', 'isbn', 'tags', 'author']));
    const author = m.entities.find((e) => e.name === 'Author')!;
    const genre = m.entities.find((e) => e.name === 'Genre')!;
    expect(m.relations).toContainEqual(expect.objectContaining({ from: item.id, fromColumns: ['author'], to: author.id, onDelete: 'CASCADE' }));
    expect(m.relations).toContainEqual(expect.objectContaining({ from: item.id, to: genre.id, cardinality: 'many-to-many' }));
    expect(m.entities.some((e) => e.external)).toBe(false);
    expect(m.engines.map((e) => e.id)).toEqual(['sqlite']);
  });
});

describe('Core Data model versions (.xcdatamodeld)', () => {
  const BUNDLE = 'App/Model.xcdatamodeld';
  const plist = (name: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>_XCCurrentVersionName</key>\n\t<string>${name}</string>\n</dict>\n</plist>\n`;
  const V1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0">
    <entity name="Note" representedClassName="Note" syncable="YES">
        <attribute name="title" optional="YES" attributeType="String"/>
        <attribute name="body" optional="YES" attributeType="String"/>
        <attribute name="legacyFlag" optional="YES" attributeType="Boolean" usesScalarValueType="YES"/>
    </entity>
    <entity name="OldThing" representedClassName="OldThing" syncable="YES">
        <attribute name="x" optional="YES" attributeType="String"/>
    </entity>
</model>
`;
  const V2 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0">
    <entity name="Note" representedClassName="Note" syncable="YES">
        <attribute name="title" attributeType="String" defaultValueString=""/>
        <attribute name="content" optional="YES" attributeType="String"/>
    </entity>
</model>
`;
  const V3 = V2.replace('<attribute name="content"', '<attribute name="pinned" optional="YES" attributeType="Boolean"/>\n        <attribute name="content"');
  const files = (extra: Record<string, string> = {}) => ({
    [`${BUNDLE}/Model.xcdatamodel/contents`]: V1,
    [`${BUNDLE}/Model 2.xcdatamodel/contents`]: V2,
    ...extra,
  });
  const summary = (m: SchemaModel) => m.entities.map((e) => `${e.name}(${e.columns.map((c) => c.name).join(',')})`);

  it('reads the current version from .xccurrentversion', () => {
    const path = `${BUNDLE}/.xccurrentversion`;
    expect(globToRegExp(includePatterns(registry)).test(path)).toBe(true);
    expect(globToRegExp(includePatterns(registry)).test('App/.xccurrentversion')).toBe(false);
    expect(coredataParser.detect({ path, text: plist('Model 2.xcdatamodel') })).toBe(true);
    expect(coredataParser.detect({ path, text: '<plist><dict/></plist>' })).toBe(false);
    const r = parseFile({ path, text: plist('Model 2.xcdatamodel') }, registry).results;
    expect(r.map((x) => [x.kind, x.result.entities.length])).toEqual([['coredata', 0]]);
    expect(r[0].result).toMatchObject({ apple: { coreDataCurrentVersion: 'Model 2' } });
  });

  it('keeps only the current version: removed entities and attributes do not come back (repro cd1)', () => {
    const m = model(files({ [`${BUNDLE}/.xccurrentversion`]: plist('Model 2.xcdatamodel') }));
    expect(summary(m)).toEqual(['Note(title,content)']);
    expect(m.entities[0].columns.find((c) => c.name === 'title')).toMatchObject({ nullable: false, default: '' });
    expect(m.entities[0].files).toEqual([`${BUNDLE}/Model 2.xcdatamodel/contents`]);
    expect(m.warnings).toEqual([]);
  });

  it('honours a current version that is not the newest one', () => {
    const m = model(files({ [`${BUNDLE}/.xccurrentversion`]: plist('Model.xcdatamodel') }));
    expect(summary(m)).toEqual(['Note(title,body,legacyFlag)', 'OldThing(x)']);
  });

  it('falls back to the highest version number, with a warning, when .xccurrentversion is missing', () => {
    const m = model(files({ [`${BUNDLE}/Model 10.xcdatamodel/contents`]: V3, [`${BUNDLE}/Model 3.xcdatamodel/contents`]: V2 }));
    expect(summary(m)).toEqual(['Note(title,pinned,content)']);
    expect(m.warnings).toEqual([expect.objectContaining({ file: `${BUNDLE}/Model 10.xcdatamodel/contents`, message: expect.stringMatching(/4 versions but no \.xccurrentversion.*"Model 10"/) })]);
  });

  it('warns when .xccurrentversion names a version that is not there', () => {
    const m = model(files({ [`${BUNDLE}/.xccurrentversion`]: plist('Model 7.xcdatamodel') }));
    expect(summary(m)).toEqual(['Note(title,content)']);
    expect(m.warnings).toEqual([expect.objectContaining({ file: `${BUNDLE}/.xccurrentversion`, message: expect.stringContaining('"Model 7"') })]);
  });

  it('leaves single-version models and separate bundles alone', () => {
    const m = model({ [`${BUNDLE}/Model.xcdatamodel/contents`]: V1, 'Other/Store.xcdatamodeld/Store.xcdatamodel/contents': V2.replace(/Note/g, 'Entry') });
    expect(summary(m).sort()).toEqual(['Entry(title,content)', 'Note(title,body,legacyFlag)', 'OldThing(x)']);
    expect(m.warnings).toEqual([]);
  });
});
