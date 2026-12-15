/**
 * Fixture schemas for the code generator tests, built from REAL parser output (parseFile + buildModel),
 * exactly like a workspace scan, so the generators see what users will see.
 */

import type { EngineHint, FileResult, SchemaModel, SourceFile } from '../../../src/core/model';
import { buildModel } from '../../../src/core/resolve';
import { parseFile } from '../../../src/core/scan';
import { registry } from '../../../src/parsers';

/** Parses `files` with every registered parser and resolves them into one model. */
export function modelFrom(files: SourceFile[], workspaceName = 'fixture'): SchemaModel {
  const results: FileResult[] = [];
  const engineHints: { file: string; hint: EngineHint }[] = [];
  for (const file of files) {
    const outcome = parseFile(file, registry);
    if (outcome.errors.length) throw new Error(`${file.path}: ${outcome.errors.join('; ')}`);
    results.push(...outcome.results);
    for (const hint of outcome.hints) engineHints.push({ file: file.path, hint });
  }
  return buildModel({
    workspaceName,
    results,
    engineHints,
    inferRelations: true,
    now: new Date('2026-01-01T00:00:00Z'),
    stats: { filesFound: files.length, filesRead: files.length, filesParsed: files.length, durationMs: 0, truncated: false },
  });
}

/**
 * PostgreSQL DDL: enums (one with values that are not identifiers), a composite primary key, a
 * composite foreign key, two self references, two relations between the same pair of tables, a pure
 * join table, an array column, reserved words (`class`, `type`) as column names.
 */
export const SQL_SCHEMA = `
CREATE TYPE order_status AS ENUM ('pending', 'paid', 'shipped', 'cancelled');
CREATE TYPE member_role AS ENUM ('admin', 'member', 'read-only');

CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  display_name TEXT,
  role member_role NOT NULL DEFAULT 'member',
  manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE warehouses (
  region CHAR(2) NOT NULL,
  code VARCHAR(10) NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (region, code)
);

CREATE TABLE orders (
  id BIGSERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  approved_by_id INTEGER REFERENCES users(id),
  status order_status NOT NULL DEFAULT 'pending',
  total NUMERIC(10,2) NOT NULL,
  warehouse_region CHAR(2),
  warehouse_code VARCHAR(10),
  placed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  notes JSONB,
  CONSTRAINT orders_warehouse_fk FOREIGN KEY (warehouse_region, warehouse_code) REFERENCES warehouses (region, code)
);
CREATE INDEX orders_status_placed_idx ON orders (status, placed_at);

CREATE TABLE categories (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id INTEGER REFERENCES categories(id)
);

CREATE TABLE products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sku VARCHAR(32) NOT NULL UNIQUE,
  name TEXT NOT NULL,
  class VARCHAR(20),
  type TEXT,
  tags TEXT[],
  price NUMERIC(10,2)
);

CREATE TABLE product_categories (
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (product_id, category_id)
);

CREATE TABLE order_items (
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products(id),
  quantity INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (order_id, product_id)
);

CREATE VIEW recent_orders AS SELECT * FROM orders;
`;

/** Rails `db/schema.rb`: implicit `id` keys, timestamps, `t.references`, a has_and_belongs_to_many join table. */
export const RAILS_SCHEMA = `
ActiveRecord::Schema[7.1].define(version: 2024_05_01_000000) do
  enable_extension "plpgsql"

  create_table "authors", force: :cascade do |t|
    t.string "name", null: false
    t.string "email", limit: 120
    t.integer "status", default: 0, null: false
    t.timestamps
  end

  create_table "books", force: :cascade do |t|
    t.string "title", null: false
    t.text "summary"
    t.decimal "price", precision: 8, scale: 2
    t.bigint "author_id", null: false
    t.date "published_on"
    t.boolean "in_print", default: true
    t.datetime "created_at", null: false
    t.datetime "updated_at", null: false
    t.index ["author_id"], name: "index_books_on_author_id"
    t.index ["title", "author_id"], name: "index_books_on_title_and_author_id", unique: true
  end

  create_table "books_genres", id: false, force: :cascade do |t|
    t.bigint "book_id", null: false
    t.bigint "genre_id", null: false
    t.index ["book_id", "genre_id"], name: "index_books_genres_on_book_id_and_genre_id", unique: true
  end

  create_table "genres", force: :cascade do |t|
    t.string "name", null: false
  end

  create_table "reviews", force: :cascade do |t|
    t.references "book", null: false, foreign_key: true
    t.integer "rating", null: false
    t.text "body"
    t.timestamps
  end

  add_foreign_key "books", "authors", on_delete: :cascade
  add_foreign_key "books_genres", "books"
  add_foreign_key "books_genres", "genres"
end
`;

/** Prisma: a named self relation, an implicit many-to-many and an explicit one through a join model. */
export const PRISMA_SCHEMA = `
datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

enum Role {
  USER
  ADMIN
}

model User {
  id          Int      @id @default(autoincrement())
  email       String   @unique
  name        String?  @db.VarChar(100)
  role        Role     @default(USER)
  invitedById Int?     @map("invited_by_id")
  invitedBy   User?    @relation("Invites", fields: [invitedById], references: [id])
  invitees    User[]   @relation("Invites")
  posts       Post[]
  createdAt   DateTime @default(now()) @map("created_at")

  @@map("users")
}

model Post {
  id         Int           @id @default(autoincrement())
  title      String
  published  Boolean       @default(false)
  authorId   Int
  author     User          @relation(fields: [authorId], references: [id], onDelete: Cascade)
  categories Category[]
  tags       TagsOnPosts[]

  @@index([authorId])
}

model Category {
  id    Int    @id @default(autoincrement())
  name  String @unique
  posts Post[]
}

model Tag {
  id    Int           @id @default(autoincrement())
  label String
  posts TagsOnPosts[]
}

model TagsOnPosts {
  postId     Int
  tagId      Int
  assignedAt DateTime @default(now())
  post       Post     @relation(fields: [postId], references: [id])
  tag        Tag      @relation(fields: [tagId], references: [id])

  @@id([postId, tagId])
}
`;

export const sqlModel = (): SchemaModel => modelFrom([{ path: 'db/schema.sql', text: SQL_SCHEMA }], 'shop');
export const railsModel = (): SchemaModel => modelFrom([{ path: 'db/schema.rb', text: RAILS_SCHEMA }], 'library');
export const prismaModel = (): SchemaModel => modelFrom([{ path: 'prisma/schema.prisma', text: PRISMA_SCHEMA }], 'blog');
