import { describe, expect, it } from 'vitest';
import type { FileResult, RawEntity, SchemaModel } from '../../../src/core/model';
import { buildModel } from '../../../src/core/resolve';
import { parseFile } from '../../../src/core/scan';
import { registry } from '../../../src/parsers';
import { swiftdataParser } from '../../../src/parsers/swiftdata';

const parse = (text: string, path = 'App/Models.swift') => swiftdataParser.parse({ path, text });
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

const MODELS = `import Foundation
import SwiftData

/// A person using the app.
@Model
final class User {
    #Unique<User>([\\.email], [\\.firstName, \\.lastName])
    #Index<User>([\\.lastName])

    @Attribute(.unique) var email: String
    var firstName: String
    var lastName: String? = nil
    /// Age in years.
    var age = 0
    var joined: Date = Date.now
    var tags: [String] = []
    var settings: [String: String] = [:]
    var status: Status = .active
    var address: Address?
    @Attribute(.externalStorage) var avatar: Data?
    @Attribute(.ephemeral) var cachedScore: Int = 0
    @Transient var isSelected = false
    private(set) var createdAt: Date

    @Relationship(deleteRule: .cascade, inverse: \\Post.author)
    var posts: [Post] = []

    var profile: Profile?

    var fullName: String {
        "\\(firstName) \\(lastName ?? "")"
    }

    var nickname: String = "" {
        didSet { print("renamed") }
    }

    static let preview = User(email: "a@b.c")
    lazy var formatter = DateFormatter()

    init(email: String, firstName: String = "", createdAt: Date = .now) {
        self.email = email
        self.firstName = firstName
        self.createdAt = createdAt
    }

    func rename(_ s: String) { firstName = s }
}

enum Status: String, Codable, CaseIterable {
    case active, suspended
    case deleted = "gone"
}

struct Address: Codable {
    var city: String
}

@Model
final class Post {
    var title: String
    var body: String = """
    multi { line ( text
    """
    var author: User?
    var tags: [Tag] = []
    init(title: String) { self.title = title }
}

@Model
final class Tag {
    @Attribute(.unique) var name: String
    @Relationship(inverse: \\Post.tags) var posts: [Post] = []
    init(name: String) { self.name = name }
}

@Model
final class Profile {
    var bio: String = ""
    var user: User?
    init() {}
}
`;

describe('swiftdataParser.detect', () => {
  it('claims files with @Model classes that import SwiftData', () => {
    expect(swiftdataParser.detect({ path: 'Models.swift', text: MODELS })).toBe(true);
  });

  it('does not claim SwiftUI views, plain classes or Core Data classes', () => {
    expect(swiftdataParser.detect({ path: 'ContentView.swift', text: 'import SwiftUI\nimport SwiftData\nstruct ContentView: View { @Query var users: [User]\n var body: some View { Text("x") } }' })).toBe(false);
    expect(swiftdataParser.detect({ path: 'User.swift', text: 'import Foundation\nfinal class User { var name = "" }' })).toBe(false);
    expect(swiftdataParser.detect({ path: 'Item.swift', text: 'import CoreData\n@objc(Item) public class Item: NSManagedObject { @NSManaged var name: String? }' })).toBe(false);
  });
});

describe('swiftdataParser – models and attributes', () => {
  const r = parse(MODELS);

  it('emits one table per @Model class named after the class', () => {
    expect(r.entities.map((e) => e.name)).toEqual(['User', 'Post', 'Tag', 'Profile']);
    expect(entity(r, 'User')).toMatchObject({ modelName: 'User', nameCertainty: 2, engine: 'sqlite', comment: 'A person using the app.' });
    expect(r.engines).toEqual([expect.objectContaining({ engine: 'sqlite' })]);
  });

  it('reads stored properties; skips computed, static, lazy, @Transient and .ephemeral ones', () => {
    expect(cols(entity(r, 'User'))).toEqual([
      'email', 'firstName', 'lastName', 'age', 'joined', 'tags', 'settings', 'status', 'address', 'avatar', 'createdAt', 'profile', 'nickname',
    ]);
  });

  it('maps optionals to nullable columns, infers types from initializers and keeps literal defaults', () => {
    const u = entity(r, 'User');
    expect(col(u, 'firstName')).toMatchObject({ type: 'String', nullable: false });
    expect(col(u, 'lastName')).toMatchObject({ type: 'String', nullable: true });
    expect(col(u, 'age')).toMatchObject({ type: 'Int', nullable: false, default: '0', comment: 'Age in years.' });
    expect(col(u, 'joined')).toMatchObject({ type: 'Date' });
    expect(col(u, 'tags')).toMatchObject({ type: 'String', isArray: true });
    expect(col(u, 'settings')).toMatchObject({ type: '[String:String]' });
    expect(col(u, 'status')).toMatchObject({ type: 'Status', default: '.active' });
    expect(col(u, 'address')).toMatchObject({ type: 'Address', nullable: true }); // Codable struct: a value
    expect(col(u, 'nickname')).toMatchObject({ type: 'String', default: '' });
  });

  it('reads @Attribute(.unique) and the #Unique / #Index macros', () => {
    const u = entity(r, 'User');
    expect(col(u, 'email').unique).toBe(true);
    expect(u.indexes!.map((i) => [i.columns, i.unique])).toEqual([
      [['email'], true],
      [['firstName', 'lastName'], true],
      [['lastName'], false],
    ]);
    expect(col(entity(r, 'Tag'), 'name').unique).toBe(true);
  });

  it('emits Swift enums of the file', () => {
    expect(r.enums).toEqual([expect.objectContaining({ name: 'Status', values: ['active', 'suspended', 'deleted'] })]);
  });
});

describe('swiftdataParser – relationships', () => {
  const r = parse(MODELS);
  const rels = (from: string) => r.relations.filter((x) => x.from.model === from);

  it('keeps to-one relationships as columns and links them, with ON DELETE from the inverse deleteRule', () => {
    expect(col(entity(r, 'Post'), 'author')).toMatchObject({ type: 'User', nullable: true });
    expect(rels('Post').find((x) => x.to.model === 'User')).toMatchObject({ fromColumns: ['author'], cardinality: 'many-to-one', onDelete: 'CASCADE' });
  });

  it('describes to-many sides through the inverse key path', () => {
    expect(rels('User').find((x) => x.to.model === 'Post')).toMatchObject({ cardinality: 'one-to-many', toColumns: ['author'], onDelete: 'CASCADE' });
    expect(cols(entity(r, 'User'))).not.toContain('posts');
  });

  it('turns arrays on both sides into one many-to-many relation', () => {
    const mm = r.relations.filter((x) => x.cardinality === 'many-to-many');
    expect(mm).toEqual([expect.objectContaining({ from: { model: 'Post' }, to: { model: 'Tag' } })]);
  });

  it('keeps one-to-one keys on one side only', () => {
    expect(rels('User').find((x) => x.to.model === 'Profile')).toMatchObject({ fromColumns: ['profile'], cardinality: 'one-to-one' });
    expect(cols(entity(r, 'Profile'))).toEqual(['bio']);
    expect(rels('Profile')).toEqual([]);
  });

  it('marks relations to types of other files as speculative, but not explicit @Relationship ones', () => {
    const text = `import SwiftData

@Model
final class Trip {
    var name: String
    var destination: Destination?
    var stops: [Stop] = []
    @Relationship(deleteRule: .cascade) var bookings: [Booking]? = []
    init(name: String) { self.name = name }
}
`;
    const t = parse(text);
    expect(cols(t.entities[0])).toEqual(['name', 'destination']);
    const byTarget = new Map(t.relations.map((x) => [x.to.model, x]));
    expect(byTarget.get('Destination')).toMatchObject({ fromColumns: ['destination'], speculative: true });
    expect(byTarget.get('Stop')).toMatchObject({ cardinality: 'one-to-many', speculative: true });
    expect(byTarget.get('Booking')).toMatchObject({ cardinality: 'one-to-many', onDelete: 'CASCADE' });
    expect(byTarget.get('Booking')!.speculative).toBeUndefined();
  });
});

describe('swiftdataParser – edge cases', () => {
  it('handles attributes, comments and strings that look like declarations', () => {
    const text = `import SwiftData

// @Model final class Ghost {}
@Model public final class Note: Identifiable {
    /* var hidden: String */
    var text: String = "var fake: Int = 0 } {"
    var raw: String = #"quote " inside"#
    @Attribute(.unique, originalName: "note_id")
    public var noteID: UUID = UUID()
    var meta: (Int, String)?
    var handler: (() -> Void)?

    public init() {}
}
`;
    const r = parse(text);
    expect(r.entities.map((e) => e.name)).toEqual(['Note']);
    expect(cols(r.entities[0])).toEqual(['text', 'raw', 'noteID', 'meta', 'handler']);
    expect(col(r.entities[0], 'noteID')).toMatchObject({ type: 'UUID', unique: true });
    expect(r.relations).toEqual([]);
  });

  it('stores @Model subclasses in the table of their model base class', () => {
    const r = parse('import SwiftData\n@Model class Animal { var name = "" }\n@available(iOS 26, *)\n@Model final class Dog: Animal { var breed = "" }\n');
    expect(entity(r, 'Dog')).toMatchObject({ extends: ['Animal'], sharedTable: true });
  });

  it('never throws on half-typed files', () => {
    for (let i = 0; i < MODELS.length; i += 37) expect(() => parse(MODELS.slice(0, i))).not.toThrow();
  });
});

describe('SwiftData end to end', () => {
  it('links models across files and drops relations to value types of other files', () => {
    const m = model({
      'App/Models/User.swift': `import Foundation
import SwiftData

@Model
final class User {
    @Attribute(.unique) var email: String
    var address: Address?
    @Relationship(deleteRule: .cascade, inverse: \\Post.author)
    var posts: [Post] = []
    var team: Team?
    init(email: String) { self.email = email }
}
`,
      'App/Models/Post.swift': `import Foundation
import SwiftData

@Model
final class Post {
    var title: String
    var author: User?
    init(title: String) { self.title = title }
}
`,
      'App/Models/Team.swift': `import SwiftData

@Model
final class Team {
    var name: String
    var members: [User] = []
    init(name: String) { self.name = name }
}
`,
      'App/Models/Address.swift': `import Foundation

struct Address: Codable, Hashable {
    var street: String
    var city: String
}
`,
    });
    expect(m.entities.map((e) => e.name).sort()).toEqual(['Post', 'Team', 'User']);
    const id = (n: string) => m.entities.find((e) => e.name === n)!.id;
    const pairs = m.relations.map((r) => [r.from, r.fromColumns.join(), r.to, r.cardinality, r.onDelete ?? null]);
    expect(pairs).toContainEqual([id('Post'), 'author', id('User'), 'many-to-one', 'CASCADE']);
    expect(pairs).toContainEqual([id('User'), 'team', id('Team'), 'many-to-one', null]);
    expect(m.relations).toHaveLength(2); // Team.members merges into User.team; Address is a value
    expect(m.entities.find((e) => e.name === 'User')!.columns.map((c) => c.name)).toEqual(['email', 'address', 'team']);
    expect(m.engines.map((e) => e.id)).toEqual(['sqlite']);
  });
});

/** Relations of a model as comparable tuples: [from, fromColumns, to, cardinality, onDelete]. */
function relTuples(m: SchemaModel): (string | null)[][] {
  const name = (id: string) => m.entities.find((e) => e.id === id)?.name ?? id;
  return m.relations.map((r) => [name(r.from), r.fromColumns.join(','), name(r.to), r.cardinality, r.onDelete ?? null]);
}
const columnsOf = (m: SchemaModel, n: string) => m.entities.find((e) => e.name === n)!.columns.map((c) => c.name);

describe('SwiftData schema versions (VersionedSchema)', () => {
  const V1 = `enum SchemaV1: VersionedSchema {
    static var versionIdentifier = Schema.Version(1, 0, 0)
    static var models: [any PersistentModel.Type] { [Trip.self, Note.self] }

    @Model
    final class Trip {
        var name: String
        var legacyNotes: String?
        init(name: String) { self.name = name }
    }

    @Model
    final class Note {
        var text: String = ""
        init() {}
    }
}
`;
  const V2 = `enum SchemaV2: VersionedSchema {
    static var versionIdentifier = Schema.Version(2, 0, 0)
    static var models: [any PersistentModel.Type] { [Trip.self] }

    @Model
    final class Trip {
        @Attribute(.unique) var name: String
        var startDate: Date
        init(name: String, startDate: Date) { self.name = name; self.startDate = startDate }
    }
}
`;

  it('keeps only the version a top-level typealias points to (one file)', () => {
    const r = parse(`import SwiftData\n\n${V1}\n${V2}\ntypealias Trip = SchemaV2.Trip\n`);
    expect(r.entities.map((e) => e.name)).toEqual(['Trip']); // SchemaV1.Note was removed in V2
    expect(cols(r.entities[0])).toEqual(['name', 'startDate']);
    expect(col(r.entities[0], 'name').unique).toBe(true);
  });

  it('else keeps the highest versionIdentifier, whatever the declaration order', () => {
    const r = parse(`import SwiftData\n\n${V2}\n${V1}\n`);
    expect(r.entities.map((e) => e.name)).toEqual(['Trip']);
    expect(cols(r.entities[0])).toEqual(['name', 'startDate']);
  });

  it('else keeps the last declared version', () => {
    const r = parse(`import SwiftData\n\n${V1.replace(/.*versionIdentifier.*\n/, '')}\n${V2.replace(/.*versionIdentifier.*\n/, '')}\n`);
    expect(cols(entity(r, 'Trip'))).toEqual(['name', 'startDate']);
  });

  it('keeps models of an older schema that a typealias or a models list names', () => {
    const v2 = V2.replace('[Trip.self]', '[Trip.self, SchemaV1.Note.self]');
    expect(parse(`import SwiftData\n${V1}\n${v2}`).entities.map((e) => e.name)).toEqual(['Note', 'Trip']);
    expect(parse(`import SwiftData\n${V1}\n${V2}\ntypealias Note = SchemaV1.Note\n`).entities.map((e) => e.name)).toEqual(['Note', 'Trip']);
  });

  it('prefers a top-level @Model class over frozen copies in VersionedSchema enums', () => {
    const r = parse(`import SwiftData\n${V1}\n@Model final class Trip {\n    var name: String\n    var rating: Int = 0\n    init(name: String) { self.name = name }\n}\n`);
    expect(r.entities.map((e) => e.name)).toEqual(['Trip']);
    expect(cols(r.entities[0])).toEqual(['name', 'rating']);
  });

  it('does not mix relations of two versions of the same models', () => {
    const r = parse(`import SwiftData
enum SchemaV1: VersionedSchema {
    static var versionIdentifier = Schema.Version(1, 0, 0)
    @Model final class Trip { var name = ""; var stops: [Stop] = []; init() {} }
    @Model final class Stop { var city = ""; var trip: Trip?; init() {} }
}
enum SchemaV2: VersionedSchema {
    static var versionIdentifier = Schema.Version(2, 0, 0)
    @Model final class Trip { var name = ""; @Relationship(deleteRule: .cascade, inverse: \\Stop.trip) var stops: [Stop] = []; init() {} }
    @Model final class Stop { var city = ""; var trip: Trip?; init() {} }
}
`);
    expect(r.entities.map((e) => e.name)).toEqual(['Trip', 'Stop']);
    expect(r.relations.map((x) => [x.from.model, x.cardinality, x.onDelete ?? null])).toEqual([
      ['Trip', 'one-to-many', 'CASCADE'],
      ['Stop', 'many-to-one', 'CASCADE'],
    ]);
  });

  it('applies the same rule across files: one file per version (repro swift3)', () => {
    const m = model({
      'App/Schema/SchemaV1.swift': `import Foundation\nimport SwiftData\n\n${V1}`,
      'App/Schema/SchemaV2.swift': `import Foundation\nimport SwiftData\n\n${V2}\ntypealias Trip = SchemaV2.Trip\n`,
    });
    expect(m.entities.map((e) => e.name)).toEqual(['Trip']);
    const trip = m.entities[0];
    expect(trip.columns.map((c) => [c.name, c.unique])).toEqual([['name', true], ['startDate', false]]);
    expect(trip.files).toEqual(['App/Schema/SchemaV2.swift']);
  });

  it('reads version identifiers of schema files without models (extension pattern)', () => {
    const m = model({
      'App/Schema/Versions.swift': `import SwiftData
enum SchemaV1: VersionedSchema {
    static var versionIdentifier: Schema.Version { Schema.Version(1, 0, 0) }
    static var models: [any PersistentModel.Type] { [Trip.self] }
}
enum SchemaV2: VersionedSchema {
    static let versionIdentifier: Schema.Version = .init(2, 0, 0)
    static var models: [any PersistentModel.Type] { [Trip.self] }
}
`,
      // File names sort the wrong way round on purpose: the version identifiers decide.
      'App/Models/A_TripV2.swift': 'import SwiftData\nextension SchemaV2 {\n    @Model final class Trip { var name = ""; var rating = 0; init() {} }\n}\n',
      'App/Models/B_TripV1.swift': 'import SwiftData\nextension SchemaV1 {\n    @Model final class Trip { var name = ""; init() {} }\n}\n',
    });
    expect(m.entities.map((e) => e.name)).toEqual(['Trip']);
    expect(m.entities[0].columns.map((c) => c.name)).toEqual(['name', 'rating']);
    expect(m.entities[0].files).toEqual(['App/Models/A_TripV2.swift']);
  });
});

describe('SwiftData relationships across files', () => {
  const author = 'import SwiftData\n\n@Model final class Author {\n    var name: String\n    var books: [Book] = []\n    init(name: String) { self.name = name }\n}\n';
  const book = 'import SwiftData\n\n@Model final class Book {\n    var title: String\n    var authors: [Author] = []\n    init(title: String) { self.title = title }\n}\n';

  it('pairs a many-to-many whose sides are in two files like in one file (repros swift5 / swift5b)', () => {
    const split = model({ 'App/Author.swift': author, 'App/Book.swift': book });
    const single = model({ 'App/All.swift': author + book.replace('import SwiftData\n', '') });
    expect(relTuples(split)).toEqual([['Author', '', 'Book', 'many-to-many', null]]);
    expect(relTuples(split)).toEqual(relTuples(single));
  });

  it('pairs an explicit inverse with the property of the other file (repro swift4)', () => {
    const files = {
      'App/User.swift': `import SwiftData

@Model final class User {
    var name: String
    @Relationship(deleteRule: .cascade, inverse: \\Profile.user) var profile: Profile?
    @Relationship(deleteRule: .cascade, inverse: \\Post.author) var posts: [Post] = []
    @Relationship(inverse: \\Tag.users) var tags: [Tag] = []
    init(name: String) { self.name = name }
}
`,
      'App/Others.swift': `import SwiftData

@Model final class Profile {
    var bio: String
    var user: User?
    init(bio: String) { self.bio = bio }
}

@Model final class Post {
    var title: String
    var author: User?
    init(title: String) { self.title = title }
}

@Model final class Tag {
    var label: String
    var users: [User] = []
    init(label: String) { self.label = label }
}
`,
    };
    const m = model(files);
    expect(relTuples(m).sort()).toEqual([
      ['Post', 'author', 'User', 'many-to-one', 'CASCADE'],
      ['Profile', 'user', 'User', 'one-to-one', 'CASCADE'],
      ['Tag', '', 'User', 'many-to-many', null],
    ]);
    expect(columnsOf(m, 'User')).toEqual(['name']);
    const single = model({ 'App/All.swift': files['App/Others.swift'] + files['App/User.swift'].replace('import SwiftData\n', '') });
    expect(relTuples(single).sort()).toEqual(relTuples(m).sort());
  });

  it('keeps the key of a one-to-one on one side only (repro swift1)', () => {
    const files = {
      'App/Models/Trip.swift': 'import SwiftData\n\n@Model final class Trip {\n    var name: String\n    var livingAccommodation: LivingAccommodation?\n    init(name: String) { self.name = name }\n}\n',
      'App/Models/Living.swift': 'import SwiftData\n\n@Model final class LivingAccommodation {\n    var address: String\n    var trip: Trip?\n    init(address: String) { self.address = address }\n}\n',
    };
    const m = model(files);
    expect(relTuples(m)).toEqual([['LivingAccommodation', 'trip', 'Trip', 'one-to-one', null]]);
    expect(columnsOf(m, 'Trip')).toEqual(['name']);
    expect(columnsOf(m, 'LivingAccommodation')).toEqual(['address', 'trip']);
  });

  it('moves the key to the required side, even when that side names the inverse', () => {
    const m = model({
      'App/A_User.swift': 'import SwiftData\n\n@Model final class User {\n    var name: String\n    @Relationship(inverse: \\Card.owner) var card: Card\n    var age: Int = 0\n    init() { name = ""; card = Card() }\n}\n',
      'App/B_Card.swift': 'import SwiftData\n\n@Model final class Card {\n    var number: String = ""\n    var owner: User?\n    init() {}\n}\n',
    });
    expect(relTuples(m)).toEqual([['User', 'card', 'Card', 'one-to-one', null]]);
    expect(columnsOf(m, 'User')).toEqual(['name', 'card', 'age']); // in declaration order
    expect(columnsOf(m, 'Card')).toEqual(['number']);
  });

  it('pairs a to-many with the only to-one pointing back, with ON DELETE from the parent', () => {
    const m = model({
      'App/Folder.swift': 'import SwiftData\n\n@Model final class Folder {\n    var name = ""\n    @Relationship(deleteRule: .cascade) var notes: [Note] = []\n    init() {}\n}\n',
      'App/Note.swift': 'import SwiftData\n\n@Model final class Note {\n    var text = ""\n    var folder: Folder?\n    init() {}\n}\n',
    });
    expect(relTuples(m)).toEqual([['Note', 'folder', 'Folder', 'many-to-one', 'CASCADE']]);
  });

  it('leaves ambiguous pairs alone', () => {
    const m = model({
      'App/Person.swift': 'import SwiftData\n\n@Model final class Person {\n    var name = ""\n    var home: City?\n    var work: City?\n    init() {}\n}\n',
      'App/City.swift': 'import SwiftData\n\n@Model final class City {\n    var name = ""\n    var people: [Person] = []\n    init() {}\n}\n',
    });
    expect(relTuples(m).sort()).toEqual([
      ['Person', 'home', 'City', 'many-to-one', null],
      ['Person', 'work', 'City', 'many-to-one', null],
    ]);
  });
});

describe('SwiftData enums and inferred types', () => {
  it('emits only enums that stored properties use: never CodingKeys, error enums or @ModelActor types (repros swift1 / swift2)', () => {
    const m = model({
      'App/A.swift': 'import SwiftData\n\n@Model final class Author: Codable {\n    var name: String\n    var kind: Kind = .person\n    enum Kind: String, Codable { case person, company }\n    enum CodingKeys: CodingKey { case name, kind }\n    required init(from decoder: Decoder) throws { name = "" }\n}\n',
      'App/B.swift': 'import SwiftData\n\n@Model final class Book: Codable {\n    var title: String\n    enum CodingKeys: CodingKey { case title }\n    enum LoadError: Error { case missing }\n    required init(from decoder: Decoder) throws { title = "" }\n}\n',
      'App/DataHandler.swift': 'import SwiftData\n\n@ModelActor\nactor DataHandler {\n    enum ImportError: Error { case badFormat }\n}\n',
    });
    expect(m.enums.map((e) => [e.name, e.values])).toEqual([['Kind', ['person', 'company']]]);
    expect(m.entities.map((e) => e.name).sort()).toEqual(['Author', 'Book']);
    expect(swiftdataParser.detect({ path: 'DataHandler.swift', text: 'import SwiftData\n@ModelActor\nactor DataHandler {}\n' })).toBe(false);
  });

  it('infers types of unannotated properties from simple initializers (repro swift6)', () => {
    const r = parse(`import SwiftData
@Model final class Folder {
    var name = ""
    var items = [Item]()
    var tags = [String]()
    var counts = [String: Int]()
    var more = Array<Item>()
    var created = Date.now
    var id = UUID()
    var done = false
    var score = 0.5
    var size = 0
    var other = .init()
    init() {}
}
@Model final class Item {
    var title = ""
    var folder: Folder?
    init() {}
}
`);
    const f = entity(r, 'Folder');
    expect(f.columns.map((c) => [c.name, c.type, !!c.isArray])).toEqual([
      ['name', 'String', false],
      ['tags', 'String', true],
      ['counts', '[String:Int]', false],
      ['created', 'Date', false],
      ['id', 'UUID', false],
      ['done', 'Bool', false],
      ['score', 'Double', false],
      ['size', 'Int', false],
      ['other', '', false],
    ]);
    expect(r.relations.find((x) => x.from.model === 'Folder' && x.navigation === 'items')).toMatchObject({ to: { model: 'Item' }, cardinality: 'one-to-many', toColumns: ['folder'] });
    expect(r.relations.find((x) => x.navigation === 'more')).toMatchObject({ to: { model: 'Item' } });
  });
});
