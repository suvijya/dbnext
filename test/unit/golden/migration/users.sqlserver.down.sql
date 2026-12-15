-- DBNext migration (down: rollback of the up script), SQL Server
-- From: Working tree
-- To:   main
-- Changes: 1 table added, 2 tables removed, 2 tables changed, 3 columns added, 3 columns removed, 4 columns changed, 1 relation removed, 1 relation changed, 1 enum changed.
-- Generated from a schema diff, not from your migration history: review before running. DBNext never runs it.
--
-- Warnings:
--  * logs -> old_logs looks like a table rename (3 columns in common): the rename is suggested in a comment and DROP TABLE logs is left commented out.
--  * posts.editor_id is dropped: its data is lost.
--  * users.full_name -> users.fullname looks like a column rename: the rename is suggested in a comment and DROP COLUMN full_name is left commented out.
--  * users.email: type varchar(255) -> varchar(100) may fail or lose data for existing values.
--  * users.email is part of a key, index or foreign key: SQL Server may require dropping those before its type can change.
--  * users.status: enum values banned are removed: rows holding them make the change fail.
--  * users.age: type bigint -> integer may fail or lose data for existing values.
--  * users.created_at is dropped: its data is lost.
--  * tags is dropped with its data.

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

-- posts(editor_id) -> users(id): name looked up in sys.foreign_keys
SET @dbnext_name = (SELECT TOP 1 fk.name FROM sys.foreign_keys fk JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id WHERE fk.parent_object_id = OBJECT_ID('posts') AND fk.referenced_object_id = OBJECT_ID('users') AND fkc.parent_column_id = COLUMNPROPERTY(OBJECT_ID('posts'), 'editor_id', 'ColumnId'));
IF @dbnext_name IS NOT NULL
BEGIN
  SET @dbnext_sql = 'ALTER TABLE posts DROP CONSTRAINT ' + QUOTENAME(@dbnext_name);
  EXEC sp_executesql @dbnext_sql;
END;

-- ── Drop indexes and unique constraints ──

DROP INDEX posts_author_idx ON posts;

SET @dbnext_name = (SELECT TOP 1 kc.name FROM sys.key_constraints kc JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id WHERE kc.type = 'UQ' AND kc.parent_object_id = OBJECT_ID('users') AND ic.column_id = COLUMNPROPERTY(OBJECT_ID('users'), 'email', 'ColumnId'));
IF @dbnext_name IS NOT NULL
BEGIN
  SET @dbnext_sql = 'ALTER TABLE users DROP CONSTRAINT ' + QUOTENAME(@dbnext_name);
  EXEC sp_executesql @dbnext_sql;
END;

-- ── New tables ──

IF OBJECT_ID('old_logs', N'U') IS NULL
CREATE TABLE old_logs (
  id int NOT NULL PRIMARY KEY,
  message nvarchar(max),
  level int
);

-- Probable rename: logs -> old_logs (3 of 4 columns in common). DBNext cannot tell a rename from drop + create.
-- To keep the data, run this instead of CREATE TABLE old_logs above and the DROP TABLE logs below:
--   EXEC sp_rename 'logs', 'old_logs';

-- ── Changed tables ──

-- posts
ALTER TABLE posts ADD body nvarchar(max);
ALTER TABLE posts ALTER COLUMN title nvarchar(450) NULL;
-- WARNING: destroys data (column editor_id).
ALTER TABLE posts DROP COLUMN editor_id;

-- users
-- Probable rename: users.full_name -> fullname (same type). DBNext cannot tell a rename from drop + add.
-- To keep the data, run this instead of the ADD COLUMN fullname and DROP COLUMN full_name below:
--   EXEC sp_rename 'users.full_name', 'fullname', 'COLUMN';
ALTER TABLE users ADD fullname nvarchar(max);
ALTER TABLE users ADD legacy int;
-- WARNING: may destroy data: type varchar(255) -> varchar(100) can fail or truncate existing values.
ALTER TABLE users ALTER COLUMN email nvarchar(100) NOT NULL;
-- WARNING: may destroy data: enum values banned are removed.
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
ALTER TABLE users ADD DEFAULT 'active' FOR status;
ALTER TABLE users ADD CHECK (status IN ('active', 'inactive'));
-- WARNING: may destroy data: type bigint -> integer can fail or truncate existing values.
SET @dbnext_name = (SELECT TOP 1 name FROM sys.default_constraints WHERE parent_object_id = OBJECT_ID('users') AND parent_column_id = COLUMNPROPERTY(OBJECT_ID('users'), 'age', 'ColumnId'));
IF @dbnext_name IS NOT NULL
BEGIN
  SET @dbnext_sql = 'ALTER TABLE users DROP CONSTRAINT ' + QUOTENAME(@dbnext_name);
  EXEC sp_executesql @dbnext_sql;
END;
ALTER TABLE users ALTER COLUMN age int NULL;
-- WARNING: destroys data. Left commented out because full_name was probably renamed to fullname (see above):
-- ALTER TABLE users DROP COLUMN full_name;
-- WARNING: destroys data (column created_at).
SET @dbnext_name = (SELECT TOP 1 name FROM sys.default_constraints WHERE parent_object_id = OBJECT_ID('users') AND parent_column_id = COLUMNPROPERTY(OBJECT_ID('users'), 'created_at', 'ColumnId'));
IF @dbnext_name IS NOT NULL
BEGIN
  SET @dbnext_sql = 'ALTER TABLE users DROP CONSTRAINT ' + QUOTENAME(@dbnext_name);
  EXEC sp_executesql @dbnext_sql;
END;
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

COMMIT TRANSACTION;
