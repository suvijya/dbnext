/**
 * Text shown by the editor features: CodeLens titles, the Markdown hover cards of tables and
 * columns, and the entries of the Go to Table quick pick. Pure functions over the resolved model.
 *
 * Every piece of model text is Markdown-escaped: names, types, comments and notes come from
 * scanned files and `.dbnext/notes.json` and must render literally (no links, no HTML, no icons).
 */

import { columnKeys, columnType, entityKindLabel, qualifiedName, type EntityRelations } from './format';
import { ENGINES, SOURCE_LABELS, type Column, type Entity, type Relation, type SourceRef } from './model';
import { columnNote, tableNote, type Notes } from './notes';

/** Escapes Markdown (and `$(icon)` syntax) so model text renders literally; newlines become spaces. */
export function escapeMarkdown(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').replace(/[\\`*_{}[\]()#+\-.!|<>~$&]/g, '\\$&');
}

/**
 * `command:` link target with JSON arguments, as VS Code expects them in trusted Markdown.
 * Parentheses and quotes are percent-encoded too, so a name such as `a)b` cannot end the link.
 */
export function commandUri(command: string, args: readonly unknown[]): string {
  const query = encodeURIComponent(JSON.stringify(args)).replace(/[()'!*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `command:${command}?${query}`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** `columns`, or `fields` for document collections. */
function columnWord(e: Pick<Entity, 'kind'>): string {
  return e.kind === 'collection' ? 'field' : 'column';
}

/** Technologies an entity was read from: `Prisma, SQL`. */
export function sourceLabels(e: Pick<Entity, 'sources'>): string {
  return e.sources.map((s) => SOURCE_LABELS[s] ?? s).join(', ');
}

/** `users · 12 columns · 3 out · 5 in`, shown above a table definition. */
export function codeLensTitle(e: Entity, rels: EntityRelations | undefined): string {
  const out = rels?.outgoing.length ?? 0;
  const inc = rels?.incoming.length ?? 0;
  const relations = out || inc ? `${out} out · ${inc} in` : 'no relations';
  return `${qualifiedName(e)} · ${plural(e.columns.length, columnWord(e))} · ${relations}`;
}

export interface CardOptions {
  relations: ReadonlyMap<string, EntityRelations>;
  nameOf(id: string): string;
  notes?: Notes;
  /**
   * Adds "Show in DB Map" and "Go to definition" command links. Only for Markdown that is trusted
   * for exactly those commands (hovers); completion documentation leaves them out.
   */
  links?: boolean;
  /** Columns listed before "… N more" (default 20). */
  maxColumns?: number;
  /** Relations listed per direction before "+N more" (default 6). */
  maxRelations?: number;
}

/** Commands the cards link to; the hover's MarkdownString is trusted for these only. */
export const CARD_COMMANDS: readonly string[] = ['dbnext.revealInMap', 'dbnext.openSource'];

function location(ref: SourceRef): string {
  return `\`${`${ref.file}:${ref.line + 1}`.replace(/`/g, "'")}\``;
}

function footer(e: Entity, ref: SourceRef | undefined, o: CardOptions): string {
  const parts: string[] = [];
  if (o.links) {
    parts.push(`[Show in DB Map](${commandUri('dbnext.revealInMap', [e.id])})`);
    if (ref) parts.push(`[Go to definition](${commandUri('dbnext.openSource', [{ file: ref.file, line: ref.line }])})`);
  }
  if (ref) parts.push(location(ref));
  return parts.join(' · ');
}

function header(e: Entity): string {
  const parts = [`**${escapeMarkdown(qualifiedName(e))}**`, entityKindLabel(e)];
  if (e.engine) parts.push(escapeMarkdown(ENGINES[e.engine]?.label ?? e.engine));
  const tech = sourceLabels(e);
  if (tech) parts.push(escapeMarkdown(tech));
  return parts.join(' · ');
}

function noteLine(note: string | undefined): string[] {
  return note ? ['', `*Note:* ${escapeMarkdown(note)}`] : [];
}

function targetOf(c: Column, o: CardOptions): string {
  if (!c.references) return '';
  return `${o.nameOf(c.references.entity)}${c.references.column ? `.${c.references.column}` : ''}`;
}

function relationText(r: Relation, self: string, o: CardOptions): string {
  const cols = (cs: readonly string[]) => (cs.length ? ` (${escapeMarkdown(cs.join(', '))})` : '');
  if (r.cardinality === 'many-to-many') {
    const other = r.from === self ? r.to : r.from;
    return `↔ ${escapeMarkdown(o.nameOf(other))}${r.throughName ? ` via ${escapeMarkdown(r.throughName)}` : ''}`;
  }
  if (r.from === self) return `→ ${escapeMarkdown(o.nameOf(r.to))}${cols(r.fromColumns)}`;
  return `← ${escapeMarkdown(o.nameOf(r.from))}${cols(r.fromColumns)}`;
}

function relationLines(e: Entity, o: CardOptions): string[] {
  const rels = o.relations.get(e.id);
  if (!rels) return [];
  const max = o.maxRelations ?? 6;
  const line = (label: string, list: readonly Relation[]) => {
    if (!list.length) return [];
    const shown = list.slice(0, max).map((r) => relationText(r, e.id, o));
    return [`**${label}:** ${shown.join(' · ')}${list.length > max ? ` · +${list.length - max} more` : ''}`];
  };
  const lines = [...line('Out', rels.outgoing), ...line('In', rels.incoming)];
  return lines.length ? ['', lines.join('  \n')] : [];
}

/** Hover card of a table: header, comment, note, columns with types and keys, relations, links. */
export function tableCard(e: Entity, o: CardOptions): string {
  const lines: string[] = [header(e)];
  if (e.comment) lines.push('', escapeMarkdown(e.comment));
  lines.push(...noteLine(tableNote(o.notes, e.id)));
  if (e.external) {
    lines.push('', 'Referenced by a relation but not defined in the workspace.');
  } else if (e.columns.length) {
    const max = o.maxColumns ?? 20;
    lines.push('', `| ${columnWord(e) === 'field' ? 'Field' : 'Column'} | Type | Key |`, '|:--|:--|:--|');
    for (const c of e.columns.slice(0, max)) {
      const type = columnType(c);
      const nullable = c.nullable && !c.primaryKey;
      const keys = columnKeys(c).join(' ');
      const target = targetOf(c, o);
      const key = [keys, target ? `→ ${escapeMarkdown(target)}` : ''].filter(Boolean).join(' ');
      lines.push(`| ${escapeMarkdown(c.name)} | ${type ? `${escapeMarkdown(type)}${nullable ? '?' : ''}` : ''} | ${key} |`);
    }
    if (e.columns.length > max) lines.push('', `… ${plural(e.columns.length - max, `more ${columnWord(e)}`)}`);
  } else {
    lines.push('', `No ${columnWord(e)}s found.`);
  }
  lines.push(...relationLines(e, o));
  const foot = footer(e, e.source, o);
  if (foot) lines.push('', foot);
  return lines.join('\n');
}

/** Hover card of a column: type and keys, default, reference, comment, note, its table and links. */
export function columnCard(e: Entity, c: Column, o: CardOptions): string {
  const type = columnType(c);
  const nullable = c.nullable && !c.primaryKey;
  const head = [`**${escapeMarkdown(`${qualifiedName(e)}.${c.name}`)}**`];
  if (type) head.push(`\`${type.replace(/`/g, "'")}\``);
  head.push(...columnKeys(c));
  head.push(nullable ? 'nullable' : 'not null');
  const lines = [head.join(' · ')];
  const details: string[] = [];
  if (c.generated) details.push('Generated by the database / ORM');
  if (c.default !== undefined) details.push(`Default: \`${c.default.replace(/`/g, "'").replace(/\s+/g, ' ').slice(0, 120)}\``);
  const target = targetOf(c, o);
  if (target) details.push(`References **${escapeMarkdown(target)}**${c.references?.inferred ? ' (inferred from the column name)' : ''}`);
  if (c.comment) details.push(escapeMarkdown(c.comment));
  if (details.length) lines.push('', details.join('  \n'));
  lines.push(...noteLine(columnNote(o.notes, e.id, c.name)));
  const rels = o.relations.get(e.id);
  const relCount = (rels?.outgoing.length ?? 0) + (rels?.incoming.length ?? 0);
  lines.push('', `${entityKindLabel(e)} **${escapeMarkdown(qualifiedName(e))}** · ${plural(e.columns.length, columnWord(e))} · ${plural(relCount, 'relation')}`);
  const foot = footer(e, c.source ?? e.source, o);
  if (foot) lines.push('', foot);
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Go to Table entries
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface TableEntry {
  entityId: string;
  /** Column name for column entries. */
  column?: string;
  /** Plain searchable name: `auth.users`, `auth.users.email`. */
  name: string;
  /** Label with a codicon prefix, e.g. `$(table) users` or `$(symbol-field) users.email`. */
  label: string;
  description: string;
  /** Where "Go to definition" leads. */
  source?: SourceRef;
}

function entityIcon(e: Entity): string {
  if (e.external) return 'link-external';
  if (e.kind === 'view') return 'eye';
  if (e.kind === 'collection') return 'json';
  return 'table';
}

/** Label text cannot contain `$(` sequences of its own: they would render as icons. */
function plainLabel(text: string): string {
  return text.replace(/\$\(/g, '$​(');
}

/** Quick pick entries: every table (technology and file as description), then every column. */
export function tableEntries(entities: readonly Entity[], maxColumns = 20_000): { tables: TableEntry[]; columns: TableEntry[] } {
  const sorted = [...entities].sort((a, b) => qualifiedName(a).localeCompare(qualifiedName(b)));
  const tables = sorted.map((e): TableEntry => {
    const where = e.external ? 'not defined in the workspace' : e.source ? `${e.source.file}:${e.source.line + 1}` : '';
    const entry: TableEntry = {
      entityId: e.id,
      name: qualifiedName(e),
      label: `$(${entityIcon(e)}) ${plainLabel(qualifiedName(e))}`,
      description: [sourceLabels(e), where].filter(Boolean).join(' · '),
    };
    if (e.source) entry.source = e.source;
    return entry;
  });
  const columns: TableEntry[] = [];
  for (const e of sorted) {
    for (const c of e.columns) {
      if (columns.length >= maxColumns) break;
      const type = columnType(c);
      const entry: TableEntry = {
        entityId: e.id,
        column: c.name,
        name: `${qualifiedName(e)}.${c.name}`,
        label: `$(${c.primaryKey ? 'key' : c.references ? 'references' : 'symbol-field'}) ${plainLabel(`${qualifiedName(e)}.${c.name}`)}`,
        description: [type, ...columnKeys(c)].filter(Boolean).join(' · '),
      };
      const ref = c.source ?? e.source;
      if (ref) entry.source = ref;
      columns.push(entry);
    }
  }
  return { tables, columns };
}
