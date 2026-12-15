/** Schemas shared by the seed generator tests, parsed by the real parsers. */
import type { SchemaModel } from '../../src/core/model';
import { buildModel } from '../../src/core/resolve';
import { parseFile } from '../../src/core/scan';
import { registry } from '../../src/parsers';

export function modelOf(files: Record<string, string>): SchemaModel {
  const results = [];
  for (const [path, text] of Object.entries(files)) results.push(...parseFile({ path, text }, registry).results);
  return buildModel({
    workspaceName: 'fixture',
    results,
    engineHints: [],
    warnings: [],
    inferRelations: true,
    now: new Date(0),
    stats: { filesFound: 1, filesRead: 1, filesParsed: 1, durationMs: 0, truncated: false },
  });
}

export const RAILS = `ActiveRecord::Schema[7.1].define(version: 2024_05_01_120000) do
  enable_extension "plpgsql"

  create_enum "post_status", ["draft", "published", "archived"]

  create_table "accounts", force: :cascade do |t|
    t.string "name", null: false
    t.string "plan", default: "free", null: false
    t.timestamps
  end

  create_table "users", force: :cascade do |t|
    t.references "account", null: false, foreign_key: true
    t.string "email", null: false
    t.string "first_name"
    t.string "last_name"
    t.string "encrypted_password", default: "", null: false
    t.boolean "admin", default: false, null: false
    t.date "birth_date"
    t.inet "last_sign_in_ip"
    t.datetime "deleted_at"
    t.timestamps
    t.index ["email"], name: "index_users_on_email", unique: true
  end

  create_table "categories", force: :cascade do |t|
    t.string "name", limit: 40, null: false
    t.string "slug", null: false
    t.bigint "parent_id"
    t.index ["slug"], unique: true
  end

  create_table "posts", force: :cascade do |t|
    t.bigint "author_id", null: false
    t.bigint "category_id"
    t.string "title", null: false
    t.string "slug", null: false
    t.text "body"
    t.enum "status", enum_type: "post_status", default: "draft", null: false
    t.integer "comments_count", default: 0, null: false
    t.decimal "price", precision: 8, scale: 2
    t.jsonb "metadata", default: {}
    t.datetime "published_at"
    t.timestamps
    t.index ["slug"], unique: true
  end

  create_table "comments", force: :cascade do |t|
    t.references "post", null: false, foreign_key: true
    t.references "user", null: false, foreign_key: true
    t.text "body", null: false
    t.integer "rating"
    t.timestamps
  end

  create_table "tags", force: :cascade do |t|
    t.string "name", null: false
    t.string "color", limit: 7
    t.index ["name"], unique: true
  end

  create_table "posts_tags", id: false, force: :cascade do |t|
    t.bigint "post_id", null: false
    t.bigint "tag_id", null: false
    t.index ["post_id", "tag_id"], unique: true
  end

  add_foreign_key "categories", "categories", column: "parent_id"
  add_foreign_key "posts", "users", column: "author_id"
  add_foreign_key "posts", "categories"
  add_foreign_key "posts_tags", "posts"
  add_foreign_key "posts_tags", "tags"
end
`;

export const PRISMA = `datasource db {
  provider = "sqlite"
  url      = "file:dev.db"
}

enum Role {
  USER
  ADMIN
  MODERATOR
}

model User {
  id        Int      @id @default(autoincrement())
  email     String   @unique
  name      String?
  role      Role     @default(USER)
  profile   Profile?
  posts     Post[]
  orders    Order[]
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
}

model Profile {
  id        String  @id @default(uuid())
  bio       String?
  avatarUrl String? @map("avatar_url")
  user      User    @relation(fields: [userId], references: [id])
  userId    Int     @unique
}

model Post {
  id         Int                 @id @default(autoincrement())
  title      String
  content    String?
  published  Boolean             @default(false)
  author     User                @relation(fields: [authorId], references: [id])
  authorId   Int
  categories CategoriesOnPosts[]
}

model Category {
  id    Int                 @id @default(autoincrement())
  name  String              @unique
  posts CategoriesOnPosts[]
}

model CategoriesOnPosts {
  post       Post     @relation(fields: [postId], references: [id])
  postId     Int
  category   Category @relation(fields: [categoryId], references: [id])
  categoryId Int
  assignedAt DateTime @default(now())
  @@id([postId, categoryId])
}

model Order {
  id         String    @id @default(cuid())
  user       User      @relation(fields: [userId], references: [id])
  userId     Int
  totalCents Int       @map("total_cents")
  quantity   Int
  status     String    @default("pending")
  phone      String?
  shippedAt  DateTime?
  @@map("orders")
}
`;

/** Hand-written DDL with the hard cases: a nullable cycle, a NOT NULL cycle, composite keys, a shared primary key. */
export const CYCLES_SQL = `
CREATE TYPE mood AS ENUM ('happy', 'it''s fine', 'grumpy');

CREATE TABLE departments (
  id integer PRIMARY KEY,
  name varchar(60) NOT NULL UNIQUE,
  manager_id integer REFERENCES employees(id)
);

CREATE TABLE employees (
  id serial PRIMARY KEY,
  department_id integer NOT NULL REFERENCES departments(id),
  mentor_id integer REFERENCES employees(id),
  email varchar(120) NOT NULL UNIQUE,
  first_name varchar(40) NOT NULL,
  last_name varchar(40) NOT NULL,
  current_mood mood NOT NULL DEFAULT 'happy',
  salary numeric(10,2),
  full_name text GENERATED ALWAYS AS (first_name || ' ' || last_name) STORED,
  hired_on date NOT NULL,
  "order" integer,
  is_active boolean NOT NULL DEFAULT true
);

CREATE TABLE employee_badges (
  employee_id integer PRIMARY KEY REFERENCES employees(id),
  badge_code varchar(12) NOT NULL UNIQUE
);

CREATE TABLE authors (id integer PRIMARY KEY, name text NOT NULL, featured_book_id integer NOT NULL REFERENCES books(id));
CREATE TABLE books (id integer PRIMARY KEY, author_id integer NOT NULL REFERENCES authors(id), title varchar(200) NOT NULL, isbn char(13) UNIQUE);

CREATE TABLE warehouses (id integer PRIMARY KEY, code char(3) NOT NULL UNIQUE, city varchar(40) NOT NULL);
CREATE TABLE bins (
  warehouse_id integer NOT NULL REFERENCES warehouses(id),
  bin_no integer NOT NULL,
  label varchar(10),
  PRIMARY KEY (warehouse_id, bin_no)
);
CREATE TABLE stock_items (
  id integer PRIMARY KEY,
  warehouse_id integer NOT NULL,
  bin_no integer NOT NULL,
  book_id integer NOT NULL REFERENCES books(id),
  quantity integer NOT NULL,
  FOREIGN KEY (warehouse_id, bin_no) REFERENCES bins(warehouse_id, bin_no)
);
CREATE TABLE tags (id integer PRIMARY KEY, name varchar(30) NOT NULL UNIQUE);
CREATE TABLE book_tags (
  book_id integer NOT NULL REFERENCES books(id),
  tag_id integer NOT NULL REFERENCES tags(id),
  PRIMARY KEY (book_id, tag_id)
);
CREATE VIEW active_employees AS SELECT * FROM employees WHERE is_active;
`;
