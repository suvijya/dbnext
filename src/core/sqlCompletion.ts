/**
 * Completion candidates for SQL files, from the scanned model: table names after FROM / JOIN /
 * INTO / UPDATE / TABLE, columns after `table.` and `alias.`, tables after `schema.`, and bare
 * column names of the statement's tables in SELECT / WHERE / ON / SET / ORDER BY… Pure.
 */

import { columnKeys, columnType, entityKindLabel, qualifiedName } from './format';
import type { Column, Entity } from './model';
import { resolveQualifier, statementTables, type SchemaIndex } from './schemaIndex';
import { sourceLabels } from './schemaText';
import { completionContext, sqlIdentifier, type TableRef } from './sqlContext';

export interface SqlCandidate {
  kind: 'table' | 'view' | 'collection' | 'column';
  label: string;
  /** Shown after the label: the table of a column when the statement has several tables. */
  description?: string;
  detail: string;
  insertText: string;
  filterText: string;
  sortText: string;
  entity: Entity;
  column?: Column;
}

const pad = (n: number, width: number) => String(n).padStart(width, '0');

function tableCandidates(entities: readonly Entity[], qualified: boolean): SqlCandidate[] {
  return entities.map((e): SqlCandidate => {
    const name = sqlIdentifier(e.name, e.engine);
    const label = qualified ? qualifiedName(e) : e.name;
    const columns = `${e.columns.length} ${e.kind === 'collection' ? 'field' : 'column'}${e.columns.length === 1 ? '' : 's'}`;
    return {
      kind: e.kind,
      label,
      detail: [entityKindLabel(e), columns, sourceLabels(e)].filter(Boolean).join(' · '),
      insertText: qualified && e.schema ? `${sqlIdentifier(e.schema, e.engine)}.${name}` : name,
      filterText: label,
      sortText: `${e.external ? 1 : 0}${e.schema && qualified ? 1 : 0}${label.toLowerCase()}`,
      entity: e,
    };
  });
}

function columnDetail(c: Column): string {
  const type = columnType(c);
  const nullable = c.nullable && !c.primaryKey;
  return [type ? `${type}${nullable ? '?' : ''}` : '', ...columnKeys(c)].filter(Boolean).join(' ');
}

function columnCandidates(tables: readonly { entity: Entity; ref?: TableRef }[]): SqlCandidate[] {
  const counts = new Map<string, number>();
  for (const { entity } of tables) for (const c of entity.columns) counts.set(c.name.toLowerCase(), (counts.get(c.name.toLowerCase()) ?? 0) + 1);
  const multi = tables.length > 1;
  const out: SqlCandidate[] = [];
  tables.forEach(({ entity, ref }, t) => {
    const qualifier = ref?.alias ?? ref?.parts[ref.parts.length - 1] ?? entity.name;
    entity.columns.forEach((c, i) => {
      const name = sqlIdentifier(c.name, entity.engine);
      // A name several tables share is inserted qualified, so the query stays unambiguous.
      const ambiguous = (counts.get(c.name.toLowerCase()) ?? 0) > 1;
      const candidate: SqlCandidate = {
        kind: 'column',
        label: c.name,
        detail: columnDetail(c),
        insertText: ambiguous ? `${sqlIdentifier(qualifier, entity.engine)}.${name}` : name,
        filterText: c.name,
        sortText: `${pad(t, 3)}${pad(i, 5)}`,
        entity,
        column: c,
      };
      if (multi) candidate.description = qualifiedName(entity);
      out.push(candidate);
    });
  });
  return out;
}

/** Candidates at `offset` of SQL `text`, or undefined when nothing schema-related fits there. */
export function sqlCompletions(index: SchemaIndex, text: string, offset: number): SqlCandidate[] | undefined {
  const { context, refs } = completionContext(text, offset);
  switch (context.kind) {
    case 'table':
      return tableCandidates(index.entities, true);
    case 'member': {
      const e = resolveQualifier(index, refs, context.qualifier, false);
      if (e) return columnCandidates([{ entity: e }]);
      const q = context.qualifier;
      if (q.length === 1 && index.isSchema(q[0])) return tableCandidates(index.tablesInSchema(q[0]), false);
      return undefined;
    }
    case 'column': {
      if (context.table) {
        const e = index.findTable(context.table);
        return e ? columnCandidates([{ entity: e }]) : undefined;
      }
      const tables = statementTables(index, refs);
      return tables.length ? columnCandidates(tables) : undefined;
    }
    default:
      return undefined;
  }
}
