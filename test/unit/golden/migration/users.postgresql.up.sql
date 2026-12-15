-- DBNext migration (up), PostgreSQL
-- From: main
-- To:   Working tree
-- Changes: 2 tables added, 1 table removed, 2 tables changed, 3 columns added, 3 columns removed, 4 columns changed, 1 relation added, 1 relation changed, 1 enum changed.
-- Generated from a schema diff, not from your migration history: review before running. DBNext never runs it.
--
-- Warnings:
--  * Foreign key posts(author_id) -> users(id) has no declared name: dropped as posts_author_id_fkey, the PostgreSQL default. Check the actual name.
--  * old_logs -> logs looks like a table rename (3 columns in common): the rename is suggested in a comment and DROP TABLE old_logs is left commented out.
--  * posts.title: type text -> varchar(50) may fail or lose data for existing values.
--  * posts.body is dropped: its data is lost.
--  * users.fullname -> users.full_name looks like a column rename: the rename is suggested in a comment and DROP COLUMN fullname is left commented out.
--  * users.age becomes NOT NULL: this fails while the column holds NULLs.
--  * users.legacy is dropped: its data is lost.

-- PostgreSQL adds enum values outside the transaction (a new value cannot be used by the transaction that adds it).

ALTER TYPE user_status ADD VALUE IF NOT EXISTS 'banned' AFTER 'inactive';

BEGIN;

-- ── Drop foreign keys ──

-- posts(author_id) -> users(id)
ALTER TABLE posts DROP CONSTRAINT posts_author_id_fkey;

-- ── Drop indexes and unique constraints ──

DROP INDEX posts_title_idx;

-- ── New tables ──

CREATE TABLE IF NOT EXISTS logs (
  id integer NOT NULL PRIMARY KEY,
  message text,
  level integer,
  at timestamp
);

CREATE TABLE tags (
  id integer NOT NULL PRIMARY KEY,
  name text NOT NULL UNIQUE
);

-- Probable rename: old_logs -> logs (3 of 4 columns in common). DBNext cannot tell a rename from drop + create.
-- To keep the data, run this instead of CREATE TABLE logs above and the DROP TABLE old_logs below:
--   ALTER TABLE old_logs RENAME TO logs;

-- ── Changed tables ──

-- posts
ALTER TABLE posts ADD COLUMN editor_id integer;
-- WARNING: may destroy data: type text -> varchar(50) can fail or truncate existing values.
ALTER TABLE posts ALTER COLUMN title TYPE varchar(50) USING title::varchar(50);
-- WARNING: destroys data (column body).
ALTER TABLE posts DROP COLUMN body;

-- users
-- Probable rename: users.fullname -> full_name (same type). DBNext cannot tell a rename from drop + add.
-- To keep the data, run this instead of the ADD COLUMN full_name and DROP COLUMN fullname below:
--   ALTER TABLE users RENAME COLUMN fullname TO full_name;
ALTER TABLE users ADD COLUMN full_name text;
ALTER TABLE users ADD COLUMN created_at timestamp DEFAULT now();
ALTER TABLE users ALTER COLUMN email TYPE varchar(255) USING email::varchar(255);
ALTER TABLE users ALTER COLUMN status SET DEFAULT 'inactive';
-- Fill existing NULLs first if needed:
--   UPDATE users SET age = 0 WHERE age IS NULL;
ALTER TABLE users ALTER COLUMN age TYPE bigint USING age::bigint;
ALTER TABLE users ALTER COLUMN age SET DEFAULT 0;
ALTER TABLE users ALTER COLUMN age SET NOT NULL;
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

COMMIT;
