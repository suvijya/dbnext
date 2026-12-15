-- DBNext migration (up), MySQL
-- From: main
-- To:   Working tree
-- Changes: 2 tables added, 1 table removed, 2 tables changed, 3 columns added, 3 columns removed, 4 columns changed, 1 relation added, 1 relation changed, 1 enum changed.
-- Generated from a schema diff, not from your migration history: review before running. DBNext never runs it.
-- MySQL commits every DDL statement on its own: if one fails, the statements before it stay applied.
--
-- Warnings:
--  * Foreign key posts(author_id) -> users(id) has no declared name: dropped as posts_ibfk_1, the MySQL default. Check the actual name.
--  * old_logs -> logs looks like a table rename (3 columns in common): the rename is suggested in a comment and DROP TABLE old_logs is left commented out.
--  * posts.title: type text -> varchar(50) may fail or lose data for existing values.
--  * posts.title is part of a key, index or foreign key: MySQL may require dropping those before its type can change.
--  * posts.body is dropped: its data is lost.
--  * users.fullname -> users.full_name looks like a column rename: the rename is suggested in a comment and DROP COLUMN fullname is left commented out.
--  * users.age becomes NOT NULL: this fails while the column holds NULLs.
--  * users.legacy is dropped: its data is lost.

-- ── Drop foreign keys ──

-- posts(author_id) -> users(id)
ALTER TABLE posts DROP FOREIGN KEY posts_ibfk_1;

-- ── Drop indexes and unique constraints ──

DROP INDEX posts_title_idx ON posts;

-- ── New tables ──

CREATE TABLE IF NOT EXISTS logs (
  id int NOT NULL PRIMARY KEY,
  message text,
  level int,
  at datetime
);

CREATE TABLE tags (
  id int NOT NULL PRIMARY KEY,
  name varchar(255) NOT NULL UNIQUE
);

-- Probable rename: old_logs -> logs (3 of 4 columns in common). DBNext cannot tell a rename from drop + create.
-- To keep the data, run this instead of CREATE TABLE logs above and the DROP TABLE old_logs below:
--   RENAME TABLE old_logs TO logs;

-- ── Changed tables ──

-- posts
ALTER TABLE posts ADD COLUMN editor_id int;
-- WARNING: may destroy data: type text -> varchar(50) can fail or truncate existing values.
ALTER TABLE posts MODIFY COLUMN title varchar(50);
-- WARNING: destroys data (column body).
ALTER TABLE posts DROP COLUMN body;

-- users
-- Probable rename: users.fullname -> full_name (same type). DBNext cannot tell a rename from drop + add.
-- To keep the data, run this instead of the ADD COLUMN full_name and DROP COLUMN fullname below:
--   ALTER TABLE users RENAME COLUMN fullname TO full_name;
ALTER TABLE users ADD COLUMN full_name text;
ALTER TABLE users ADD COLUMN created_at datetime DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE users MODIFY COLUMN email varchar(255) NOT NULL;
ALTER TABLE users MODIFY COLUMN status enum('active','inactive','banned') NOT NULL DEFAULT 'inactive';
-- Fill existing NULLs first if needed:
--   UPDATE users SET age = 0 WHERE age IS NULL;
ALTER TABLE users MODIFY COLUMN age bigint NOT NULL DEFAULT 0;
-- WARNING: destroys data. Left commented out because fullname was probably renamed to full_name (see above):
-- ALTER TABLE users DROP COLUMN fullname;
-- WARNING: destroys data (column legacy).
ALTER TABLE users DROP COLUMN legacy;

-- ── New indexes and unique constraints ──

CREATE INDEX posts_author_idx ON posts (author_id);

ALTER TABLE users ADD UNIQUE (email);

-- ── New foreign keys ──

ALTER TABLE posts ADD FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE CASCADE;

ALTER TABLE posts ADD FOREIGN KEY (editor_id) REFERENCES users (id);

-- ── Dropped tables ──

-- WARNING: destroys data. Left commented out because old_logs was probably renamed to logs (see above):
-- DROP TABLE old_logs;
