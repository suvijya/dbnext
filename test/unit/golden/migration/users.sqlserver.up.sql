-- DBNext migration (up), SQL Server
-- From: main
-- To:   Working tree
-- Changes: 2 tables added, 1 table removed, 2 tables changed, 3 columns added, 3 columns removed, 4 columns changed, 1 relation added, 1 relation changed, 1 enum changed.
-- Generated from a schema diff, not from your migration history: review before running. DBNext never runs it.
--
-- Warnings:
--  * old_logs -> logs looks like a table rename (3 columns in common): the rename is suggested in a comment and DROP TABLE old_logs is left commented out.
--  * posts.title: type text -> varchar(50) may fail or lose data for existing values.
--  * posts.title is part of a key, index or foreign key: SQL Server may require dropping those before its type can change.
--  * posts.body is dropped: its data is lost.
--  * users.fullname -> users.full_name looks like a column rename: the rename is suggested in a comment and DROP COLUMN fullname is left commented out.
--  * users.age becomes NOT NULL: this fails while the column holds NULLs.
--  * users.legacy is dropped: its data is lost.

SET XACT_ABORT ON;
BEGIN TRANSACTION;
DECLARE @dbnext_name sysname, @dbnext_sql nvarchar(max);

-- ── Drop foreign keys ──

-- posts(author_id) -> users(id): name looked up in sys.foreign_keys
SET @dbnext_name = (SELECT TOP 1 fk.name FROM sys.foreign_keys fk JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id WHERE fk.parent_object_id = OBJECT_ID('posts') AND fk.referenced_object_id = OBJECT_ID('users') AND fkc.parent_column_id = COLUMNPROPERTY(OBJECT_ID('posts'), 'author_id', 'ColumnId'));
IF @dbnext_name IS NOT NULL
BEGIN
  SET @dbnext_sql = 'ALTER TABLE posts DROP CONSTRAINT ' + QUOTENAME(@dbnext_name);
  EXEC sp_executesql @dbnext_sql;
END;

-- ── Drop indexes and unique constraints ──

DROP INDEX posts_title_idx ON posts;

-- ── New tables ──

IF OBJECT_ID('logs', N'U') IS NULL
CREATE TABLE logs (
  id int NOT NULL PRIMARY KEY,
  message nvarchar(max),
  level int,
  at datetime2
);

CREATE TABLE tags (
  id int NOT NULL PRIMARY KEY,
  name nvarchar(450) NOT NULL UNIQUE
);

-- Probable rename: old_logs -> logs (3 of 4 columns in common). DBNext cannot tell a rename from drop + create.
-- To keep the data, run this instead of CREATE TABLE logs above and the DROP TABLE old_logs below:
--   EXEC sp_rename 'old_logs', 'logs';

-- ── Changed tables ──

-- posts
ALTER TABLE posts ADD editor_id int;
-- WARNING: may destroy data: type text -> varchar(50) can fail or truncate existing values.
ALTER TABLE posts ALTER COLUMN title nvarchar(50) NULL;
-- WARNING: destroys data (column body).
ALTER TABLE posts DROP COLUMN body;

-- users
-- Probable rename: users.fullname -> full_name (same type). DBNext cannot tell a rename from drop + add.
-- To keep the data, run this instead of the ADD COLUMN full_name and DROP COLUMN fullname below:
--   EXEC sp_rename 'users.fullname', 'full_name', 'COLUMN';
ALTER TABLE users ADD full_name nvarchar(max);
ALTER TABLE users ADD created_at datetime2 DEFAULT SYSDATETIME();
ALTER TABLE users ALTER COLUMN email nvarchar(255) NOT NULL;
SET @dbnext_name = (SELECT TOP 1 name FROM sys.default_constraints WHERE parent_object_id = OBJECT_ID('users') AND parent_column_id = COLUMNPROPERTY(OBJECT_ID('users'), 'status', 'ColumnId'));
IF @dbnext_name IS NOT NULL
BEGIN
  SET @dbnext_sql = 'ALTER TABLE users DROP CONSTRAINT ' + QUOTENAME(@dbnext_name);
  EXEC sp_executesql @dbnext_sql;
END;
SET @dbnext_name = (SELECT TOP 1 name FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID('users') AND parent_column_id = COLUMNPROPERTY(OBJECT_ID('users'), 'status', 'ColumnId'));
IF @dbnext_name IS NOT NULL
BEGIN
  SET @dbnext_sql = 'ALTER TABLE users DROP CONSTRAINT ' + QUOTENAME(@dbnext_name);
  EXEC sp_executesql @dbnext_sql;
END;
ALTER TABLE users ADD DEFAULT 'inactive' FOR status;
ALTER TABLE users ADD CHECK (status IN ('active', 'inactive', 'banned'));
-- Fill existing NULLs first if needed:
--   UPDATE users SET age = 0 WHERE age IS NULL;
ALTER TABLE users ALTER COLUMN age bigint NOT NULL;
ALTER TABLE users ADD DEFAULT 0 FOR age;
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

COMMIT TRANSACTION;
