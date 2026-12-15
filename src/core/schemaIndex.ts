/**
 * Fast lookups over a resolved SchemaModel for the editor features (CodeLens, hover, go to
 * definition, completion, Go to Table): tables by (qualified) name, relations per table, where
 * each table is declared inside a given file, and the resolution of SQL identifiers such as
 * `users`, `u.email` or `auth.users` to tables and columns.
 *
 * Built once per model (the model object is immutable once published). Pure; no VS Code APIs.
 */

import { qualifiedName, relationsByEntity, type EntityRelations } from './format';
import type { Column, Entity, SchemaModel } from './model';
import type { IdentifierAt, SqlToken, TableRef } from './sqlContext';

/** Where a table is declared in one file. */
export interface DefinitionSite {
  entity: Entity;
  /** 0-based line; undefined when the file is only known to contribute to the table. */
  line?: number;
}

/** A table, or one of its columns, that an identifier in the editor refers to. */
export interface ResolvedIdentifier {
  entity: Entity;
  column?: Column;
}

/** Schemas that are the default namespace of their engine (entities in them carry no `schema`). */
const DEFAULT_SCHEMAS = new Set(['public', 'dbo', 'main']);

const lower = (s: string) => s.toLowerCase();

/** Column by name: exact spelling first, then case-insensitive (SQL folds unquoted names). */
export function findColumn(e: Entity, name: string): Column | undefined {
  return e.columns.find((c) => c.name === name) ?? e.columns.find((c) => lower(c.name) === lower(name));
}

export class SchemaIndex {
  readonly relations: Map<string, EntityRelations>;
  private readonly byId = new Map<string, Entity>();
  private readonly byName = new Map<string, Entity[]>();
  private readonly byQualified = new Map<string, Entity>();
  private readonly bySchema = new Map<string, Entity[]>();
  private sites: Map<string, DefinitionSite[]> | undefined;

  constructor(readonly model: SchemaModel) {
    this.relations = relationsByEntity(model.relations);
    for (const e of model.entities) {
      this.byId.set(e.id, e);
      const key = lower(e.name);
      const list = this.byName.get(key);
      if (list) list.push(e);
      else this.byName.set(key, [e]);
      if (e.schema) {
        this.byQualified.set(lower(qualifiedName(e)), e);
        const s = this.bySchema.get(lower(e.schema));
        if (s) s.push(e);
        else this.bySchema.set(lower(e.schema), [e]);
      }
    }
  }

  get entities(): readonly Entity[] {
    return this.model.entities;
  }

  entity(id: string): Entity | undefined {
    return this.byId.get(id);
  }

  /** Display name of an entity id (qualified), or the id itself. */
  nameOf(id: string): string {
    const e = this.byId.get(id);
    return e ? qualifiedName(e) : id;
  }

  /** Whether some table is called `name` (any case, any schema). Cheap pre-check for hovers. */
  hasTableName(name: string): boolean {
    return this.byName.has(lower(name));
  }

  isSchema(name: string): boolean {
    return this.bySchema.has(lower(name)) || DEFAULT_SCHEMAS.has(lower(name));
  }

  /** Tables of a schema; the default schema (`public`, `dbo`, `main`) lists the tables without one. */
  tablesInSchema(schema: string): Entity[] {
    const s = lower(schema);
    const list = this.bySchema.get(s) ?? [];
    return DEFAULT_SCHEMAS.has(s) ? [...this.model.entities.filter((e) => !e.schema), ...list] : list;
  }

  /**
   * The table named by `parts` (`['users']`, `['auth', 'users']`, `['db', 'auth', 'users']`).
   * Case-insensitive like SQL; with several candidates the exact spelling wins, then the table in
   * the default schema. An unknown qualifier (a MySQL database name) falls back to the bare name.
   */
  findTable(parts: readonly string[]): Entity | undefined {
    if (!parts.length) return undefined;
    const name = parts[parts.length - 1];
    if (parts.length >= 2) {
      const schema = parts[parts.length - 2];
      const q = this.byQualified.get(lower(`${schema}.${name}`));
      if (q) return q;
      if (DEFAULT_SCHEMAS.has(lower(schema))) return this.pick(name, true);
      if (this.bySchema.has(lower(schema))) return undefined;
    }
    return this.pick(name, false);
  }

  private pick(name: string, defaultSchemaOnly: boolean): Entity | undefined {
    let list = this.byName.get(lower(name)) ?? [];
    if (defaultSchemaOnly) list = list.filter((e) => !e.schema);
    if (list.length <= 1) return list[0];
    return (
      list.find((e) => e.name === name && !e.schema) ??
      list.find((e) => !e.schema) ??
      list.find((e) => e.name === name) ??
      list[0]
    );
  }

  /**
   * Tables declared in `file` (a model path, as in `SourceRef.file`), one site per table: its
   * primary definition when it is in this file, otherwise the first declaration recorded in its
   * provenance, otherwise no line (the file contributes but the line is unknown).
   */
  sitesInFile(file: string): DefinitionSite[] {
    if (!this.sites) this.sites = this.buildSites();
    return this.sites.get(file) ?? [];
  }

  private buildSites(): Map<string, DefinitionSite[]> {
    const out = new Map<string, DefinitionSite[]>();
    for (const e of this.model.entities) {
      if (e.external) continue;
      const lines = new Map<string, number>();
      if (e.source) lines.set(e.source.file, e.source.line);
      for (const r of e.provenance?.refs ?? []) {
        if (r.file === e.source?.file) continue;
        const known = lines.get(r.file);
        if (known === undefined || r.line < known) lines.set(r.file, r.line);
      }
      for (const f of e.files) if (!lines.has(f)) lines.set(f, -1);
      for (const [f, line] of lines) {
        const site: DefinitionSite = line >= 0 ? { entity: e, line } : { entity: e };
        const list = out.get(f);
        if (list) list.push(site);
        else out.set(f, [site]);
      }
    }
    for (const list of out.values()) list.sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity));
    return out;
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// SQL identifier resolution
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** `ref` names `q` (`users` matches `auth.users`; `auth.users` must match both parts). */
function refNames(ref: TableRef, q: readonly string[]): boolean {
  if (q.length > ref.parts.length) return false;
  for (let i = 1; i <= q.length; i++) {
    if (lower(ref.parts[ref.parts.length - i]) !== lower(q[q.length - i])) return false;
  }
  return true;
}

/** The table reference whose parenthesis directly encloses `offset`: `REFERENCES orgs (id)`, `INSERT INTO users (name)`. */
function enclosingRef(tokens: readonly SqlToken[], refs: readonly TableRef[], offset: number): TableRef | undefined {
  let depth = 0;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t.start >= offset) continue;
    if (t.kind !== 'punct') continue;
    if (t.text === ')') depth++;
    else if (t.text === '(') {
      if (depth > 0) {
        depth--;
        continue;
      }
      const prev = tokens[i - 1];
      return prev ? refs.find((r) => r.end === prev.end) : undefined;
    }
  }
  return undefined;
}

/**
 * The table a qualifier such as `u` (alias), `users` or `auth.users` stands for in a statement.
 * `strict`: only aliases and tables the statement references (no lookup of arbitrary names).
 */
export function resolveQualifier(index: SchemaIndex, refs: readonly TableRef[], q: readonly string[], strict: boolean): Entity | undefined {
  if (!q.length) return undefined;
  if (q.length === 1) {
    const byAlias = refs.find((r) => r.alias !== undefined && lower(r.alias) === lower(q[0]));
    if (byAlias) return index.findTable(byAlias.parts);
  }
  const byRef = refs.find((r) => refNames(r, q));
  if (byRef) return index.findTable(byRef.parts);
  return strict ? undefined : index.findTable(q);
}

/**
 * Resolves the identifier at the cursor to a table or column.
 *
 * `strict` is used for SQL embedded in string literals of other languages: only names that the
 * statement introduces with FROM / JOIN / INTO / UPDATE / TABLE / REFERENCES (and their aliases
 * and `alias.column` / `table.column`) resolve, so ordinary strings never show schema hovers.
 * In SQL files (`strict` false) bare column names of the statement's tables and any known table
 * name resolve too.
 */
export function resolveIdentifier(
  index: SchemaIndex,
  tokens: readonly SqlToken[],
  refs: readonly TableRef[],
  ident: IdentifierAt,
  strict: boolean,
): ResolvedIdentifier | undefined {
  const { parts, index: k, start, end } = ident;
  const table = (p: readonly string[]) => {
    const e = index.findTable(p);
    return e ? { entity: e } : undefined;
  };

  const named = refs.find((r) => start >= r.start && end <= r.end);
  if (named) return table(named.parts);
  const aliased = refs.find((r) => r.aliasStart === start);
  if (aliased) return table(aliased.parts);

  const qualifier = (q: readonly string[]) => resolveQualifier(index, refs, q, strict);

  if (parts.length > 1) {
    if (k < parts.length - 1) {
      const e = qualifier(parts.slice(0, k + 1));
      return e ? { entity: e } : undefined;
    }
    const e = qualifier(parts.slice(0, -1));
    const column = e && findColumn(e, parts[k]);
    if (e && column) return { entity: e, column };
    // `auth.users` outside a FROM clause (SQL files only).
    if (!strict && index.isSchema(parts[parts.length - 2])) return table(parts);
    return undefined;
  }

  if (strict) return undefined;
  const word = parts[0];
  const around = enclosingRef(tokens, refs, start);
  const ordered = around ? [around, ...refs.filter((r) => r !== around)] : refs;
  for (const r of ordered) {
    const e = index.findTable(r.parts);
    const column = e && findColumn(e, word);
    if (e && column) return { entity: e, column };
  }
  const byAlias = refs.find((r) => r.alias !== undefined && lower(r.alias) === lower(word));
  if (byAlias) return table(byAlias.parts);
  return table([word]);
}

/** The distinct tables a statement references, in order of appearance. */
export function statementTables(index: SchemaIndex, refs: readonly TableRef[]): { entity: Entity; ref: TableRef }[] {
  const seen = new Set<string>();
  const out: { entity: Entity; ref: TableRef }[] = [];
  for (const ref of refs) {
    const e = index.findTable(ref.parts);
    if (!e || seen.has(e.id)) continue;
    seen.add(e.id);
    out.push({ entity: e, ref });
  }
  return out;
}
