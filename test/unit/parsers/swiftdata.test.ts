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
