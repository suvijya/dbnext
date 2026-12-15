import { describe, expect, it } from 'vitest';
import type { FileResult, RawEntity, SchemaModel } from '../../../src/core/model';
import { buildModel } from '../../../src/core/resolve';
import { parseFile } from '../../../src/core/scan';
import { registry } from '../../../src/parsers';
import { jpaParser } from '../../../src/parsers/jpa';
import { inferKotlinType, roomParser } from '../../../src/parsers/room';

const parse = (path: string, text: string) => roomParser.parse({ path, text });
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

const KOTLIN = `package com.example.app.data

import androidx.room.ColumnInfo
import androidx.room.Embedded
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.ForeignKey.Companion.CASCADE
import androidx.room.Ignore
import androidx.room.Index
import androidx.room.PrimaryKey

enum class Role { ADMIN, MEMBER, GUEST }

data class GeoPoint(val lat: Double, val lng: Double?)

data class Address(
    val street: String?,
    @ColumnInfo(name = "post_code") val postCode: String,
    @Embedded(prefix = "geo_") val geo: GeoPoint?
)

/** A registered user. */
@Entity(
    tableName = "users",
    indices = [
        Index(value = ["email"], unique = true),
        Index("last_name", "first_name"), // composite, positional
    ]
)
data class User(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    @ColumnInfo(name = "first_name") val firstName: String,
    @ColumnInfo(name = "last_name", index = true) val lastName: String?,
    val email: String,
    @ColumnInfo(defaultValue = "0") val age: Int,
    val role: Role = Role.MEMBER,
    @Embedded(prefix = "addr_") val address: Address?,
    @ColumnInfo(name = "created_at") val createdAt: Long,
) {
    @Ignore var selected: Boolean = false
    val fullName: String
        get() = "$firstName $lastName"
}

@Entity(
    tableName = "playlists",
    foreignKeys = [
        ForeignKey(
            entity = User::class,
            parentColumns = ["id"],
            childColumns = ["owner_id"],
            onDelete = CASCADE,
        ),
    ],
)
data class Playlist(
    @PrimaryKey val playlistId: Long,
    @ColumnInfo(name = "owner_id") val ownerId: Long,
    val name: String = "Untitled",
)

@Entity(primaryKeys = ["playlistId", "songId"])
data class PlaylistSongCrossRef(
    val playlistId: Long,
    val songId: Long,
)
`;

describe('roomParser.detect', () => {
  it('claims Kotlin and Java Room entities', () => {
    expect(roomParser.detect({ path: 'User.kt', text: KOTLIN })).toBe(true);
    expect(roomParser.detect({ path: 'Book.java', text: 'import androidx.room.Entity;\n@Entity public class Book { @PrimaryKey public int id; }' })).toBe(true);
    expect(roomParser.detect({ path: 'Old.java', text: 'import android.arch.persistence.room.Entity;\n@Entity class Old {}' })).toBe(true);
  });

  it('does not claim plain Kotlin data classes, JPA entities or Room DAOs without entities', () => {
    expect(roomParser.detect({ path: 'User.kt', text: 'package a\n\ndata class User(val id: Long, val name: String)\n' })).toBe(false);
    expect(roomParser.detect({ path: 'User.kt', text: 'import jakarta.persistence.Entity\n@Entity class User(@Id val id: Long)' })).toBe(false);
    expect(roomParser.detect({ path: 'UserDao.kt', text: 'import androidx.room.Dao\nimport androidx.room.Query\n@Dao interface UserDao { @Query("SELECT * FROM users") fun all(): List<User> }' })).toBe(false);
  });

  it('keeps Room files away from the JPA parser and JPA files away from Room', () => {
    expect(jpaParser.detect({ path: 'User.kt', text: KOTLIN })).toBe(false);
    const jpa = 'import jakarta.persistence.*\n\n@Entity\n@Table(name = "users")\nclass User(@Id val id: Long)\n';
    expect(jpaParser.detect({ path: 'User.kt', text: jpa })).toBe(true);
    expect(roomParser.detect({ path: 'User.kt', text: jpa })).toBe(false);
  });
});

describe('roomParser – Kotlin entities', () => {
  const r = parse('app/src/main/java/com/example/app/data/Entities.kt', KOTLIN);

  it('names tables after tableName or the class name as written (not pluralised)', () => {
    expect(r.entities.filter((e) => !e.abstract).map((e) => e.name)).toEqual(['users', 'playlists', 'PlaylistSongCrossRef']);
    expect(entity(r, 'users')).toMatchObject({ modelName: 'User', nameCertainty: 2, engine: 'sqlite', comment: 'A registered user.' });
    expect(entity(r, 'PlaylistSongCrossRef')).toMatchObject({ modelName: 'PlaylistSongCrossRef', nameCertainty: 2 });
  });

  it('reads columns: @ColumnInfo names, Kotlin nullability, autoGenerate, defaults, enums; skips @Ignore and computed properties', () => {
    const users = entity(r, 'users');
    expect(cols(users)).toEqual([
      'id', 'first_name', 'last_name', 'email', 'age', 'role',
      'addr_street', 'addr_post_code', 'addr_geo_lat', 'addr_geo_lng', 'created_at',
    ]);
    expect(col(users, 'id')).toMatchObject({ type: 'Long', primaryKey: true, generated: true, nullable: false });
    expect(col(users, 'first_name')).toMatchObject({ type: 'String', nullable: false });
    expect(col(users, 'last_name')).toMatchObject({ nullable: true });
    expect(col(users, 'age')).toMatchObject({ type: 'Int', default: '0', nullable: false });
    expect(col(users, 'role')).toMatchObject({ type: 'Role', enumRef: 'Role' });
    expect(r.enums).toEqual([expect.objectContaining({ name: 'Role', values: ['ADMIN', 'MEMBER', 'GUEST'] })]);
  });

  it('flattens @Embedded classes with their (nested) prefixes; columns of a nullable embedded are nullable', () => {
    const users = entity(r, 'users');
    expect(col(users, 'addr_post_code')).toMatchObject({ type: 'String', nullable: true });
    expect(col(users, 'addr_geo_lat')).toMatchObject({ type: 'Double', nullable: true });
  });

  it('reads indices (named / positional, unique) and @ColumnInfo(index = true)', () => {
    const ix = entity(r, 'users').indexes!.map((i) => [i.columns, i.unique]);
    expect(ix).toEqual(expect.arrayContaining([[['email'], true], [['last_name', 'first_name'], false], [['last_name'], false]]));
  });

  it('reads foreignKeys with entity, parent/child columns and onDelete constants', () => {
    const fk = r.relations.find((x) => x.from.model === 'Playlist')!;
    expect(fk).toMatchObject({
      fromColumns: ['owner_id'],
      to: { model: 'User' },
      toColumns: ['id'],
      cardinality: 'many-to-one',
      kind: 'foreign-key',
      onDelete: 'CASCADE',
    });
  });

  it('reads composite primaryKeys', () => {
    const x = entity(r, 'PlaylistSongCrossRef');
    expect(x.columns.filter((c) => c.primaryKey).map((c) => c.name)).toEqual(['playlistId', 'songId']);
  });

  it('gives the SQLite engine hint once', () => {
    expect(r.engines).toHaveLength(1);
    expect(r.engines![0].engine).toBe('sqlite');
  });
});

describe('roomParser – Java entities', () => {
  const JAVA = `package com.example.app;

import androidx.annotation.NonNull;
import androidx.room.*;

import static androidx.room.ForeignKey.SET_NULL;

@Entity(tableName = "books",
        foreignKeys = @ForeignKey(entity = User.class,
                                  parentColumns = "id",
                                  childColumns = "user_id",
                                  onDelete = SET_NULL),
        indices = {@Index("user_id"), @Index(value = {"isbn"}, unique = true)})
public class Book {
    @PrimaryKey(autoGenerate = true)
    public int id;

    @NonNull
    public String title;

    public String isbn;

    @ColumnInfo(name = "user_id")
    public Long userId;

    public long pages;

    public byte[] cover;

    @ColumnInfo(typeAffinity = ColumnInfo.TEXT)
    public java.util.Date published;

    public static final String TAG = "Book";
    public transient int scratch;

    @Ignore
    public Book() {}

    public Book(int id, @NonNull String title) {
        this.id = id;
        this.title = title;
    }

    public String getTitle() { return title; }
}
`;
  const r = parse('Book.java', JAVA);

  it('maps Java nullability: primitives and @NonNull are NOT NULL, references and arrays nullable', () => {
    const b = entity(r, 'books');
    expect(cols(b)).toEqual(['id', 'title', 'isbn', 'user_id', 'pages', 'cover', 'published']);
    expect(col(b, 'id')).toMatchObject({ type: 'int', primaryKey: true, generated: true, nullable: false });
    expect(col(b, 'title')).toMatchObject({ nullable: false });
    expect(col(b, 'isbn')).toMatchObject({ nullable: true });
    expect(col(b, 'user_id')).toMatchObject({ type: 'Long', nullable: true });
    expect(col(b, 'pages')).toMatchObject({ type: 'long', nullable: false });
    expect(col(b, 'cover')).toMatchObject({ type: 'byte[]', nullable: true });
    expect(col(b, 'published')).toMatchObject({ type: 'TEXT' });
  });

  it('reads single-annotation foreignKeys, statically imported actions and array-initializer indices', () => {
    expect(r.relations).toEqual([
      expect.objectContaining({ from: expect.objectContaining({ model: 'Book' }), fromColumns: ['user_id'], to: { model: 'User' }, toColumns: ['id'], onDelete: 'SET NULL' }),
    ]);
    expect(entity(r, 'books').indexes!.map((i) => [i.columns, i.unique])).toEqual([[['user_id'], false], [['isbn'], true]]);
  });
});

describe('roomParser – views, FTS, inheritance and POJO relations', () => {
  const TEXT = `package app

import androidx.room.*

@DatabaseView(viewName = "user_emails", value = "SELECT id, email FROM users")
data class UserEmail(val id: Long, val email: String)

@Fts4(contentEntity = Song::class)
@Entity(tableName = "songs_fts")
data class SongFts(val title: String, val artist: String)

@Entity(tableName = "songs")
data class Song(@PrimaryKey val songId: Long, val title: String, val artist: String)

open class Timestamped {
    @ColumnInfo(name = "updated_at") var updatedAt: Long = 0
}

@Entity
class Note : Timestamped() {
    @PrimaryKey var id: Long = 0
    var text: String = ""
}

data class PlaylistWithSongs(
    @Embedded val playlist: Playlist,
    @Relation(
        parentColumn = "playlistId",
        entityColumn = "songId",
        associateBy = Junction(PlaylistSongCrossRef::class)
    )
    val songs: List<Song>
)

data class UserWithPlaylists(
    @Embedded val user: User,
    @Relation(parentColumn = "id", entityColumn = "owner_id")
    val playlists: List<Playlist>
)
`;
  const r = parse('Schema.kt', TEXT);

  it('emits @DatabaseView classes as views', () => {
    expect(entity(r, 'user_emails')).toMatchObject({ kind: 'view', modelName: 'UserEmail' });
  });

  it('gives FTS tables an implicit rowid and links them to their content entity', () => {
    const fts = entity(r, 'songs_fts');
    expect(col(fts, 'rowid')).toMatchObject({ primaryKey: true, type: 'INTEGER' });
    expect(r.relations).toContainEqual(expect.objectContaining({ from: expect.objectContaining({ model: 'SongFts' }), to: { model: 'Song' }, cardinality: 'one-to-one' }));
  });

  it('emits non-entity base classes with Room columns as abstract bases', () => {
    expect(entity(r, 'Timestamped')).toMatchObject({ abstract: true, columns: [expect.objectContaining({ name: 'updated_at' })] });
    expect(entity(r, 'Note')).toMatchObject({ extends: ['Timestamped'] });
  });

  it('turns @Relation fields of POJOs into relations (Junction → many-to-many)', () => {
    expect(r.relations).toContainEqual(
      expect.objectContaining({ from: { model: 'Playlist' }, to: { model: 'Song' }, cardinality: 'many-to-many', through: { model: 'PlaylistSongCrossRef' } }),
    );
    expect(r.relations).toContainEqual(
      expect.objectContaining({ from: { model: 'User' }, fromColumns: ['id'], to: { model: 'Playlist' }, toColumns: ['owner_id'], cardinality: 'one-to-many' }),
    );
    expect(r.entities.some((e) => e.modelName === 'PlaylistWithSongs' || e.modelName === 'UserWithPlaylists')).toBe(false);
  });
});

describe('roomParser – edge cases', () => {
  it('ignores annotations in comments and strings, and handles nested classes', () => {
    const text = `import androidx.room.*

// @Entity(tableName = "ghost") class Ghost
/* @Entity class Ghost2 */
object Db {
    @Entity(tableName = "inner_items")
    data class Item(
        @PrimaryKey val id: String, // "@Entity" in a comment
        val label: String = "@Entity(tableName = \\"x\\")",
        val tags: List<String>?,
    )
}
`;
    const r = parse('Db.kt', text);
    expect(r.entities.map((e) => e.name)).toEqual(['inner_items']);
    expect(cols(r.entities[0])).toEqual(['id', 'label', 'tags']);
    expect(col(r.entities[0], 'tags')).toMatchObject({ type: 'List<String>', nullable: true });
  });

  it('keeps an @Embedded class of another file as one placeholder column', () => {
    const r = parse('Order.kt', 'import androidx.room.*\n@Entity data class Order(@PrimaryKey val id: Long, @Embedded(prefix = "ship_") val shipping: Address)\n');
    expect(col(r.entities[0], 'shipping')).toMatchObject({ type: 'Address', comment: expect.stringContaining('prefix "ship_"') });
  });

  it('returns partial results for half-typed files without throwing', () => {
    const r = parse('Broken.kt', 'import androidx.room.*\n@Entity(tableName = "a")\ndata class A(@PrimaryKey val id: Long, val name: Str');
    expect(r.entities[0]?.name).toBe('a');
  });
});

describe('roomParser – Kotlin properties without a type', () => {
  const NOTE = `package a

import androidx.room.ColumnInfo
import androidx.room.Embedded
import androidx.room.Entity
import androidx.room.Ignore
import androidx.room.PrimaryKey

enum class Priority { LOW, HIGH }

data class Geo(var lat: Double = 0.0, var lng: Double = 0.0)

@Entity(tableName = "notes")
class Note {
    @PrimaryKey(autoGenerate = true)
    var id = 0L
    var title = ""
    @ColumnInfo(name = "is_done")
    var done = false
    var createdAt = System.currentTimeMillis()
    var updatedAt = Date()
    var seenAt = Instant.now()
    var uuid = UUID.randomUUID().toString()
    var priority = Priority.LOW
    var rating = 4.5f
    var weight = 1.5
    var count = 3
    var big = 3_000_000_000
    var initial = 'x'
    var data = byteArrayOf()
    @Embedded var geo = Geo()
    var mystery = compute()
    var explicit: Int = 0
    val lazyThing by lazy { 1 }
    val typedLazy: Int by lazy { 2 }
    var tags = listOf<String>()
    var cache = mutableMapOf<String, Int>()
    @ColumnInfo(name = "labels") var labels = emptyList<String>()
    @Ignore
    var transientUi = 0
    val computed get() = title.length
}
`;
  const r = parse('Note.kt', NOTE);
  const note = entity(r, 'notes');

  it('keeps them as columns with the type of their initializer', () => {
    expect(note.columns.map((c) => [c.name, c.type])).toEqual([
      ['id', 'Long'],
      ['title', 'String'],
      ['is_done', 'Boolean'],
      ['createdAt', 'Long'],
      ['updatedAt', 'Date'],
      ['seenAt', 'Instant'],
      ['uuid', 'String'],
      ['priority', 'Priority'],
      ['rating', 'Float'],
      ['weight', 'Double'],
      ['count', 'Int'],
      ['big', 'Long'],
      ['initial', 'Char'],
      ['data', 'ByteArray'],
      ['lat', 'Double'],
      ['lng', 'Double'],
      ['mystery', ''],
      ['explicit', 'Int'],
      ['labels', 'List'],
    ]);
    expect(col(note, 'id')).toMatchObject({ primaryKey: true, generated: true, nullable: false });
    expect(col(note, 'title').nullable).toBe(false);
    expect(col(note, 'priority').enumRef).toBe('Priority');
  });

  it('skips delegated, computed, @Ignore and collection-initialised properties', () => {
    for (const n of ['lazyThing', 'typedLazy', 'transientUi', 'computed', 'tags', 'cache']) expect(cols(note)).not.toContain(n);
  });

  it('infers Kotlin literal and constructor types', () => {
    const t = (init: string) => inferKotlinType(init)?.type;
    expect([t('0'), t('-1'), t('0L'), t('0x1F'), t('1u'), t('1uL'), t('0.0'), t('1e3'), t('0f'), t('.5F')]).toEqual(['Int', 'Int', 'Long', 'Int', 'UInt', 'ULong', 'Double', 'Double', 'Float', 'Float']);
    expect([t('""'), t('"""a"""'), t('"a" + b'), t("'c'"), t('true'), t('false')]).toEqual(['String', 'String', 'String', 'Char', 'Boolean', 'Boolean']);
    expect([t('Date()'), t('java.util.Date()'), t('LocalDate.now()'), t('BigDecimal.ZERO'), t('Status.ACTIVE'), t('Instant.now().toEpochMilli()'), t('null')]).toEqual(['Date', 'Date', 'LocalDate', 'BigDecimal', 'Status', '', '']);
    expect(inferKotlinType('listOf()')).toEqual({ type: 'List', collection: true });
    expect(inferKotlinType('HashMap()')).toEqual({ type: 'Map', collection: true });
    expect(inferKotlinType('intArrayOf(1)')).toEqual({ type: 'Array', collection: true });
    expect(inferKotlinType(undefined)).toBeUndefined();
  });
});

describe('roomParser – constants in annotation arguments', () => {
  const USER = `package a

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey

@Entity(tableName = User.TABLE_NAME, indices = [Index(value = [COL_NAME], name = Db.IDX_NAME)])
data class User(
    @PrimaryKey @ColumnInfo(name = COL_ID) val id: Long,
    @ColumnInfo(name = COL_NAME) val name: String,
    @ColumnInfo(name = TABLE_NAME + "_note") val note: String,
) {
    companion object {
        const val TABLE_NAME = "app_users"
    }
}

object Db {
    const val PREFIX = "t_"
    const val SESSIONS = PREFIX + "sessions"
    const val IDX_NAME = "idx_user_name"
}

const val COL_ID = "user_id"
const val COL_NAME: String = "display_name"

@Entity(tableName = Db.SESSIONS, foreignKeys = [ForeignKey(entity = User::class, parentColumns = [COL_ID], childColumns = ["owner"])])
data class Session(@PrimaryKey val token: String, val owner: Long)

@Entity(tableName = Tables.AUDIT)
data class Audit(@PrimaryKey @ColumnInfo(name = Cols.ID) val id: Long)
`;
  const r = parse('User.kt', USER);

  it('resolves const val constants of the file (companion objects, objects, top level, concatenation)', () => {
    expect(r.entities.map((e) => [e.name, e.nameCertainty])).toEqual([
      ['app_users', 2],
      ['t_sessions', 2],
      ['Audit', 0],
    ]);
    expect(cols(entity(r, 'app_users'))).toEqual(['user_id', 'display_name', 'app_users_note']);
    expect(entity(r, 'app_users').indexes).toEqual([expect.objectContaining({ columns: ['display_name'], name: 'idx_user_name' })]);
    expect(r.relations[0]).toMatchObject({ from: { name: 't_sessions' }, fromColumns: ['owner'], to: { model: 'User' }, toColumns: ['user_id'] });
  });

  it('falls back to the class / field name with a warning when the constant is defined elsewhere', () => {
    expect(cols(entity(r, 'Audit'))).toEqual(['id']);
    expect(r.warnings).toEqual([
      { line: 31, message: 'Room: constant Tables.AUDIT is not defined in this file; the table name falls back to the class name "Audit".' },
      { line: 32, message: 'Room: constant Cols.ID is not defined in this file; the column name falls back to the field name "id".' },
    ]);
  });

  it('resolves Java static final String constants', () => {
    const java = parse('Book.java', `package a;
import androidx.room.*;

@Entity(tableName = Book.TABLE)
public class Book {
    public static final String TABLE = "books";
    static final String COL_TITLE = "book_title";
    @PrimaryKey public long id;
    @ColumnInfo(name = COL_TITLE) public String title;
}
`);
    expect(java.entities[0]).toMatchObject({ name: 'books', nameCertainty: 2 });
    expect(cols(java.entities[0])).toEqual(['id', 'book_title']);
    expect(java.warnings).toBeUndefined();
  });

  it('stays fast on cyclic and exponentially growing constant chains', () => {
    const lines = ['import androidx.room.*', 'const val C0 = "ab"', 'const val LOOP_A = LOOP_B', 'const val LOOP_B = LOOP_A'];
    for (let i = 1; i <= 40; i++) lines.push(`const val C${i} = ${Array(30).fill(`C${i - 1}`).join(' + ')}`);
    lines.push('@Entity(tableName = C40) data class A(@PrimaryKey @ColumnInfo(name = LOOP_A) val id: Long)');
    const t0 = Date.now();
    const res = parse('A.kt', lines.join('\n'));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(res.entities[0]).toMatchObject({ name: 'A', nameCertainty: 0 }); // too long to be a name: unresolved
    expect(cols(res.entities[0])).toEqual(['id']);
  });

  it('links a guessed table name to the explicitly named table of the same model', () => {
    const m = model({ 'a/Audit.kt': USER.slice(USER.indexOf('@Entity(tableName = Tables.AUDIT)')).replace(/^/, 'import androidx.room.*\n') });
    expect(m.entities.map((e) => [e.name, e.provenance?.derivation])).toEqual([['Audit', 'guessed']]);
  });
});

describe('Room end to end', () => {
  it('builds the model from entity, database and POJO files', () => {
    const m = model({
      'app/src/main/java/com/example/data/User.kt': `package com.example.data
import androidx.room.*

@Entity(tableName = "users", indices = [Index(value = ["email"], unique = true)])
data class User(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val email: String,
    val name: String?,
)
`,
      'app/src/main/java/com/example/data/Playlist.kt': `package com.example.data
import androidx.room.*

@Entity(
    tableName = "playlists",
    foreignKeys = [ForeignKey(entity = User::class, parentColumns = ["id"], childColumns = ["owner_id"], onDelete = ForeignKey.CASCADE)],
    indices = [Index("owner_id")],
)
data class Playlist(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    @ColumnInfo(name = "owner_id") val ownerId: Long,
    val title: String,
)
`,
      'app/src/main/java/com/example/data/UserWithPlaylists.kt': `package com.example.data
import androidx.room.*

data class UserWithPlaylists(
    @Embedded val user: User,
    @Relation(parentColumn = "id", entityColumn = "owner_id") val playlists: List<Playlist>,
)
`,
      'app/src/main/java/com/example/data/AppDatabase.kt': `package com.example.data
import androidx.room.Database
import androidx.room.RoomDatabase

@Database(entities = [User::class, Playlist::class], version = 3)
abstract class AppDatabase : RoomDatabase() {
    abstract fun userDao(): UserDao
}
`,
    });
    expect(m.entities.map((e) => e.name).sort()).toEqual(['playlists', 'users']);
    const users = m.entities.find((e) => e.name === 'users')!;
    const playlists = m.entities.find((e) => e.name === 'playlists')!;
    expect(users.sources).toEqual(['room']);
    expect(m.relations).toHaveLength(1);
    expect(m.relations[0]).toMatchObject({ from: playlists.id, fromColumns: ['owner_id'], to: users.id, toColumns: ['id'], onDelete: 'CASCADE' });
    expect(m.engines.map((e) => e.id)).toEqual(['sqlite']);
  });
});
