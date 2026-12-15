-- DBNext migration (down: rollback of the up script), MySQL
-- From: Working tree
-- To:   main
-- Changes: 1 table added, 2 tables removed, 2 tables changed, 3 columns added, 3 columns removed, 4 columns changed, 1 relation removed, 1 relation changed, 1 enum changed.
-- Generated from a schema diff, not from your migration history: review before running. DBNext never runs it.
-- MySQL commits every DDL statement on its own: if one fails, the statements before it stay applied.
--
-- Warnings:
--  * Foreign key posts(author_id) -> users(id) has no declared name: dropped as posts_ibfk_1, the MySQL default. Check the actual name.
--  * Foreign key posts(editor_id) -> users(id) has no declared name: dropped as posts_ibfk_2, the MySQL default. Check the actual name.
--  * Unique constraint on users.email dropped by its default MySQL name email: check the actual name.
--  * logs -> old_logs looks like a table rename (3 columns in common): the rename is suggested in a comment and DROP TABLE logs is left commented out.
--  * posts.editor_id is dropped: its data is lost.
--  * users.full_name -> users.fullname looks like a column rename: the rename is suggested in a comment and DROP COLUMN full_name is left commented out.
--  * users.email: type varchar(255) -> varchar(100) may fail or lose data for existing values.
--  * users.email is part of a key, index or foreign key: MySQL may require dropping those before its type can change.
--  * users.status: enum values banned are removed: rows holding them make the change fail.
--  * users.age: type bigint -> integer may fail or lose data for existing values.
--  * users.created_at is dropped: its data is lost.
--  * tags is dropped with its data.

-- ── Drop foreign keys ──

-- posts(author_id) -> users(id)
ALTER TABLE posts DROP FOREIGN KEY posts_ibfk_1;

-- posts(editor_id) -> users(id)
ALTER TABLE posts DROP FOREIGN KEY posts_ibfk_2;

-- ── Drop indexes and unique constraints ──

DROP INDEX posts_author_idx ON posts;

DROP INDEX email ON users;

-- ── New tables ──

CREATE TABLE IF NOT EXISTS old_logs (
  id int NOT NULL PRIMARY KEY,
  message text,
  level int
);

-- Probable rename: logs -> old_logs (3 of 4 columns in common). DBNext cannot tell a rename from drop + create.
-- To keep the data, run this instead of CREATE TABLE old_logs above and the DROP TABLE logs below:
--   RENAME TABLE logs TO old_logs;

-- ── Changed tables ──

-- posts
ALTER TABLE posts ADD COLUMN body text;
ALTER TABLE posts MODIFY COLUMN title varchar(255);
-- WARNING: destroys data (column editor_id).
ALTER TABLE posts DROP COLUMN editor_id;

-- users
-- Probable rename: users.full_name -> fullname (same type). DBNext cannot tell a rename from drop + add.
-- To keep the data, run this instead of the ADD COLUMN fullname and DROP COLUMN full_name below:
--   ALTER TABLE users RENAME COLUMN full_name TO fullname;
ALTER TABLE users ADD COLUMN fullname text;
ALTER TABLE users ADD COLUMN legacy int;
-- WARNING: may destroy data: type varchar(255) -> varchar(100) can fail or truncate existing values.
ALTER TABLE users MODIFY COLUMN email varchar(100) NOT NULL;
-- WARNING: may destroy data: enum values banned are removed.
ALTER TABLE users MODIFY COLUMN status enum('active','inactive') NOT NULL DEFAULT 'active';
-- WARNING: may destroy data: type bigint -> integer can fail or truncate existing values.
ALTER TABLE users MODIFY COLUMN age int;
-- WARNING: destroys data. Left commented out because full_name was probably renamed to fullname (see above):
-- ALTER TABLE users DROP COLUMN full_name;
-- WARNING: destroys data (column created_at).
ALTER TABLE users DROP COLUMN created_at;

-- ── New indexes and unique constraints ──

CREATE INDEX posts_title_idx ON posts (title);

-- ── New foreign keys ──

ALTER TABLE posts ADD FOREIGN KEY (author_id) REFERENCES users (id);

-- ── Dropped tables ──

-- WARNING: destroys data (table tags).
DROP TABLE tags;

-- WARNING: destroys data. Left commented out because logs was probably renamed to old_logs (see above):
-- DROP TABLE logs;
