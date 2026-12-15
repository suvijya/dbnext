-- DBNext migration (up), SQLite
-- From: main
-- To:   Working tree
-- Changes: 2 tables added, 1 table removed, 2 tables changed, 3 columns added, 3 columns removed, 4 columns changed, 1 relation added, 1 relation changed, 1 enum changed.
-- Generated from a schema diff, not from your migration history: review before running. DBNext never runs it.
--
-- Warnings:
--  * old_logs -> logs looks like a table rename (3 columns in common): the rename is suggested in a comment and DROP TABLE old_logs is left commented out.
--  * posts: the rebuild drops column body and its data.
--  * users.fullname -> full_name looks like a column rename: the rebuild copies fullname into full_name.
--  * users: the rebuild drops column legacy and its data.

PRAGMA foreign_keys = OFF;
BEGIN TRANSACTION;

-- ── New tables ──

CREATE TABLE IF NOT EXISTS logs (
  id integer NOT NULL PRIMARY KEY,
  message text,
  level integer,
  at datetime
);

CREATE TABLE tags (
  id integer NOT NULL PRIMARY KEY,
  name text NOT NULL UNIQUE
);

-- Probable rename: old_logs -> logs (3 of 4 columns in common). DBNext cannot tell a rename from drop + create.
-- To keep the data, run this instead of CREATE TABLE logs above and the DROP TABLE old_logs below:
--   ALTER TABLE old_logs RENAME TO logs;

-- ── Changed tables ──

-- posts: rebuilt (column types, columns), as documented at https://www.sqlite.org/lang_altertable.html#otheralter
CREATE TABLE new_posts (
  id integer NOT NULL PRIMARY KEY,
  author_id integer NOT NULL,
  title varchar(50),
  editor_id integer,
  FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE CASCADE,
  FOREIGN KEY (editor_id) REFERENCES users (id)
);
INSERT INTO new_posts (id, author_id, title)
  SELECT id, author_id, title FROM posts;
-- WARNING: destroys data (columns not copied: body).
DROP TABLE posts;
ALTER TABLE new_posts RENAME TO posts;
CREATE INDEX posts_author_idx ON posts (author_id);

-- users: rebuilt (column types, nullability, defaults, enum values, unique constraints, columns), as documented at https://www.sqlite.org/lang_altertable.html#otheralter
CREATE TABLE new_users (
  id integer NOT NULL PRIMARY KEY AUTOINCREMENT,
  email varchar(255) NOT NULL UNIQUE,
  full_name text,
  status text NOT NULL DEFAULT 'inactive' CHECK (status IN ('active', 'inactive', 'banned')),
  age integer NOT NULL DEFAULT 0,
  created_at datetime DEFAULT CURRENT_TIMESTAMP
);
-- Copies fullname into full_name (probable rename).
INSERT INTO new_users (id, email, full_name, status, age)
  SELECT id, email, fullname, status, COALESCE(age, 0) FROM users;
-- WARNING: destroys data (columns not copied: legacy).
DROP TABLE users;
ALTER TABLE new_users RENAME TO users;

-- ── Dropped tables ──

-- WARNING: destroys data. Left commented out because old_logs was probably renamed to logs (see above):
-- DROP TABLE old_logs;

PRAGMA foreign_key_check;
COMMIT;
PRAGMA foreign_keys = ON;
