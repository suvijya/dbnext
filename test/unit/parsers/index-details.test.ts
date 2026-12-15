/**
 * Parser details the Schema Doctor relies on: partial / non-B-tree indexes, composite Rails keys,
 * parenthesised Ecto index calls and Laravel `increments` key types.
 */
import { describe, expect, it } from 'vitest';
import type { FileResult, SourceKind } from '../../../src/core/model';
import type { SchemaParser } from '../../../src/core/parser';
import { resolveSchema } from '../../../src/core/resolve';
import { ectoParser } from '../../../src/parsers/ecto';
import { laravelParser } from '../../../src/parsers/laravel';
import { railsParser } from '../../../src/parsers/rails';
import { sqlParser } from '../../../src/parsers/sql';

function resolve(parser: SchemaParser, kind: SourceKind, files: Record<string, string>) {
  const results: FileResult[] = Object.entries(files).map(([path, text]) => ({ file: path, kind, result: parser.parse({ path, text }) }));
  return resolveSchema(results);
}

describe('index predicates and methods', () => {
  it('SQL: CREATE INDEX … USING / WHERE', () => {
    const r = resolve(sqlParser, 'sql', {
      'schema.sql': [
        'CREATE TABLE docs (id int PRIMARY KEY, owner text, tags text[], deleted_at timestamptz);',
        'CREATE INDEX docs_owner_live ON docs (owner) WHERE deleted_at IS NULL;',
        'CREATE INDEX docs_owner ON docs (owner);',
        'CREATE INDEX docs_tags ON docs USING gin (tags);',
        'CREATE INDEX docs_owner_bt ON docs USING btree (owner, id);',
      ].join('\n'),
    });
    const ix = r.entities[0].indexes.map((i) => ({ name: i.name, where: i.where, using: i.using }));
    expect(ix).toEqual([
      { name: 'docs_owner_live', where: 'deleted_at IS NULL', using: undefined },
      { name: 'docs_owner', where: undefined, using: undefined },
      { name: 'docs_tags', where: undefined, using: 'gin' },
      { name: 'docs_owner_bt', where: undefined, using: undefined },
    ]);
  });

  it('Rails: t.index / add_index with where: and using:', () => {
    const r = resolve(railsParser, 'rails', {
      'db/schema.rb': [
        'ActiveRecord::Schema[7.1].define(version: 1) do',
        '  create_table "accounts", force: :cascade do |t|',
        '    t.string "url"',
        '    t.jsonb "data"',
        '    t.index ["url"], name: "index_accounts_on_url", opclass: :text_pattern_ops, where: "(url IS NOT NULL)"',
        '    t.index ["url"], name: "index_accounts_on_url_plain"',
        '  end',
        '  add_index "accounts", ["data"], name: "index_accounts_on_data", using: :gin',
        'end',
      ].join('\n'),
    });
    const ix = r.entities[0].indexes.map((i) => [i.name, i.where ?? null, i.using ?? null]);
    expect(ix).toEqual([
      ['index_accounts_on_url', '(url IS NOT NULL)', null],
      ['index_accounts_on_url_plain', null, null],
      ['index_accounts_on_data', null, 'gin'],
    ]);
  });
});

describe('Rails composite primary keys', () => {
  it('uses the primary_key: columns instead of an implicit id', () => {
    const r = resolve(railsParser, 'rails', {
      'db/schema.rb': [
        'ActiveRecord::Schema[7.1].define(version: 1) do',
        '  create_table "accounts_tags", primary_key: ["tag_id", "account_id"], force: :cascade do |t|',
        '    t.bigint "account_id", null: false',
        '    t.bigint "tag_id", null: false',
        '  end',
        '  create_table "tags", force: :cascade do |t|',
        '    t.string "name"',
        '  end',
        'end',
      ].join('\n'),
    });
    const join = r.entities.find((e) => e.name === 'accounts_tags')!;
    expect(join.columns.map((c) => [c.name, c.primaryKey, c.nullable])).toEqual([
      ['account_id', true, false],
      ['tag_id', true, false],
    ]);
    expect(r.entities.find((e) => e.name === 'tags')!.columns[0]).toMatchObject({ name: 'id', primaryKey: true });
  });
});

describe('Ecto parenthesised index calls', () => {
  it('reads create_if_not_exists(unique_index(…)) and create(index(…))', () => {
    const r = resolve(ectoParser, 'ecto', {
      'priv/repo/migrations/20170308191944_add_members.exs': [
        'defmodule App.Repo.Migrations.AddMembers do',
        '  use Ecto.Migration',
        '  def change do',
        '    create_if_not_exists table(:members) do',
        '      add(:team_id, references(:teams))',
        '      add(:user_id, references(:users))',
        '    end',
        '    create_if_not_exists(unique_index(:members, [:team_id, :user_id]))',
        '    create(index(:members, [:user_id], where: "user_id IS NOT NULL"))',
        '  end',
        'end',
      ].join('\n'),
    });
    const members = r.entities.find((e) => e.name === 'members')!;
    expect(members.indexes.map((i) => [i.columns.join(','), i.unique, i.where ?? null])).toEqual([
      ['team_id,user_id', true, null],
      ['user_id', false, 'user_id IS NOT NULL'],
    ]);
  });
});

describe('Laravel increments', () => {
  it('maps increments() to an integer key and bigIncrements() to bigint', () => {
    const r = resolve(laravelParser, 'laravel', {
      'database/migrations/2014_10_12_000000_create_tables.php': [
        '<?php',
        'use Illuminate\\Database\\Migrations\\Migration;',
        'use Illuminate\\Database\\Schema\\Blueprint;',
        'use Illuminate\\Support\\Facades\\Schema;',
        'return new class extends Migration {',
        '  public function up() {',
        "    Schema::create('users', function (Blueprint $table) { $table->increments('id'); });",
        "    Schema::create('posts', function (Blueprint $table) { $table->bigIncrements('id'); });",
        "    Schema::create('tags', function (Blueprint $table) { $table->smallIncrements('id'); });",
        '  }',
        '};',
      ].join('\n'),
    });
    const type = (name: string) => r.entities.find((e) => e.name === name)!.columns[0].type;
    expect([type('users'), type('posts'), type('tags')]).toEqual(['integer', 'bigint', 'smallint']);
  });
});
