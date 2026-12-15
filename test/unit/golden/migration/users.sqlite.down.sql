-- DBNext migration (down: rollback of the up script), SQLite
-- From: Working tree
-- To:   main
-- Changes: 1 table added, 2 tables removed, 2 tables changed, 3 columns added, 3 columns removed, 4 columns changed, 1 relation removed, 1 relation changed, 1 enum changed.
-- Generated from a schema diff, not from your migration history: review before running. DBNext never runs it.
--
-- Warnings:
--  * logs -> old_logs looks like a table rename (3 columns in common): the rename is suggested in a comment and DROP TABLE logs is left commented out.
--  * posts: the rebuild drops column editor_id and its data.
--  * users.full_name -> fullname looks like a column rename: the rebuild copies full_name into fullname.
--  * users: the rebuild drops column created_at and its data.
--  * tags is dropped with its data.

PRAGMA foreign_keys = OFF;
BEGIN TRANSACTION;

-- ── New tables ──

CREATE TABLE IF NOT EXISTS old_logs (
  id integer NOT NULL PRIMARY KEY,
  message text,
  level integer
);

-- Probable rename: logs -> old_logs (3 of 4 columns in common). DBNext cannot tell a rename from drop + create.
-- To keep the data, run this instead of CREATE TABLE old_logs above and the DROP TABLE logs below:
--   ALTER TABLE logs RENAME TO old_logs;

-- ── Changed tables ──

-- posts: rebuilt (column types, columns), as documented at https://www.sqlite.org/lang_altertable.html#otheralter
-- Triggers on posts are dropped with it and views using it may need recreating: DBNext does not model them.
CREATE TABLE new_posts (
  id integer NOT NULL PRIMARY KEY,
  author_id integer NOT NULL,
  title text,
  body text,
  FOREIGN KEY (author_id) REFERENCES users (id)
);
INSERT INTO new_posts (id, author_id, title)
  SELECT id, author_id, title FROM posts;
-- WARNING: destroys data (columns not copied: editor_id).
DROP TABLE posts;
ALTER TABLE new_posts RENAME TO posts;
CREATE INDEX posts_title_idx ON posts (title);

-- users: rebuilt (column types, nullability, defaults, enum values, unique constraints, columns), as documented at https://www.sqlite.org/lang_altertable.html#otheralter
-- Triggers on users are dropped with it and views using it may need recreating: DBNext does not model them.
CREATE TABLE new_users (
  id integer NOT NULL PRIMARY KEY AUTOINCREMENT,
  email varchar(100) NOT NULL,
  fullname text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  legacy integer,
  age integer
);
-- Copies full_name into fullname (probable rename).
INSERT INTO new_users (id, email, fullname, status, age)
  SELECT id, email, full_name, status, age FROM users;
-- WARNING: destroys data (columns not copied: created_at).
DROP TABLE users;
ALTER TABLE new_users RENAME TO users;

-- ── Dropped tables ──

-- WARNING: destroys data (table tags).
DROP TABLE tags;

-- WARNING: destroys data. Left commented out because logs was probably renamed to old_logs (see above):
-- DROP TABLE logs;

-- ── Check foreign keys ──

-- Lists the rows whose foreign keys no longer match, then rolls everything back if there are any.
PRAGMA foreign_key_check;
CREATE TEMP TABLE dbnext_fk_check (violations INTEGER);
CREATE TEMP TRIGGER dbnext_fk_check_abort BEFORE INSERT ON dbnext_fk_check WHEN NEW.violations > 0
BEGIN
  SELECT RAISE(ROLLBACK, 'DBNext migration rolled back: foreign key violations (see PRAGMA foreign_key_check)');
END;
INSERT INTO dbnext_fk_check SELECT COUNT(*) FROM pragma_foreign_key_check;
DROP TABLE dbnext_fk_check;

COMMIT;
PRAGMA foreign_keys = ON;
