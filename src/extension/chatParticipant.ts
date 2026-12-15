/**
 * The `@dbnext` chat participant: questions about the workspace's database schema in VS Code's
 * AI chat (GitHub Copilot Chat or any chat model provider).
 *
 *  - free-form questions and `/sql` are answered by the chat model the user selected
 *    (`request.model`), grounded in a compact schema context (see core/aiContext.ts);
 *    `/sql` also gets the exact join chains between the tables of the request (joinPath.ts);
 *  - `/explain <table>` shows where and how the table was found, then asks the model to explain it;
 *  - `/diagram`, `/find`, `/impact <table>` (what deleting a row affects) and `/lint [table]`
 *    (Schema Doctor findings) are answered locally, without any model call.
 *
 * DBNext never sends anything over the network itself: the only model calls go through VS Code's
 * language model API, initiated by the user's chat request. Only `import type` from 'vscode':
 * the runtime pieces come in through {@link ChatEnv}, which keeps the handler unit-testable.
 */

import type * as vscode from 'vscode';
import { buildSchemaContext, centralEntities, joinPathsContext, neighbourMap, selectEntities, sqlDialect } from '../core/aiContext';
import { contextBudget, contextPrompt, fenceFor, recentHistory, systemPrompt, type HistoryTurn, type PromptMode } from '../core/aiPrompts';
import { entityFacts } from '../core/aiTools';
import { toMermaid } from '../core/export';
import { entityKindLabel, provenanceSummary, qualifiedName, summaryText } from '../core/format';
import { IMPACT_EFFECT_LABELS, impactOf } from '../core/joinPath';
import type { RuleId, RuleLevel } from '../core/lint';
import { lintSummary } from '../core/lintReport';
import type { Entity, SchemaModel, SourceRef } from '../core/model';
import type { Notes } from '../core/notes';
import type { MapStatus } from '../core/protocol';
import { columnBrief, entityName, findEntity, impactEdgeText, lintFindings, relationById, searchSchema, suggestEntities, type SchemaMatch } from '../core/schemaQuery';
import {
  languageModelErrorCode,
  type ChatContextLike,
  type ChatFollowupLike,
  type ChatRequestHandlerLike,
  type ChatRequestLike,
  type ChatResponseStreamLike,
  type ChatResultLike,
  type LanguageModelChatLike,
  type LanguageModelChatMessageLike,
} from './lmApi';

/** Must match `contributes.chatParticipants[].id` in package.json. */
export const PARTICIPANT_ID = 'dbnext.chat';

/** Largest diagram `/diagram` draws (bigger ones are unreadable in a chat reply). */
export const MAX_DIAGRAM_TABLES = 25;

/** Dependent tables `/impact` lists and findings `/lint` lists before "… more". */
export const MAX_IMPACT_TABLES = 40;
export const MAX_LINT_FINDINGS = 30;

/** What the handler needs from the extension. */
export interface ChatEnv {
  schema(): SchemaModel | undefined;
  status(): MapStatus;
  notes(): Notes | undefined;
  /** Location of a model source line, or `undefined` when the file is not in the workspace. */
  location(ref: SourceRef): vscode.Location | undefined;
  userMessage(text: string): LanguageModelChatMessageLike;
  assistantMessage(text: string): LanguageModelChatMessageLike;
  /** Schema Doctor rule levels (`dbnext.lint.rules`) for `/lint`; the defaults when absent. */
  lintRules?(): Partial<Record<RuleId, RuleLevel>> | undefined;
}

/** Stored in `ChatResult.metadata`, read back by {@link chatFollowups}. */
interface ResultInfo {
  command: string;
  /** Entity ids the reply was about, most relevant first. */
  entities: string[];
}

function result(command: string, entities: readonly string[], errorMessage?: string): ChatResultLike {
  const metadata: ResultInfo = { command, entities: [...entities] };
  return errorMessage ? { errorDetails: { message: errorMessage }, metadata: { ...metadata } } : { metadata: { ...metadata } };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Markdown helpers
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Inline code that the text cannot close early. Every repository-controlled name goes through
 * here, and a name may contain backticks (Prisma `@@map("a``[Sign in](https://…)``")`): with a
 * fixed fence the span would end inside the name and the rest would render as a live link. The
 * fence is one backtick longer than the longest run in the text, padded with a space when the text
 * starts or ends with a backtick (CommonMark strips one space on each side).
 */
function code(text: string): string {
  const t = text.replace(/[\r\n]+/g, ' ');
  let longest = 0;
  for (const m of t.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const fence = '`'.repeat(longest + 1);
  const pad = t.startsWith('`') || t.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${t}${pad}${fence}`;
}

/** A fenced code block its content cannot close, whatever backticks the schema names contain. */
function codeBlock(text: string, language: string): string {
  const fence = fenceFor(text);
  return `${fence}${language}\n${text}\n${fence}\n`;
}

/**
 * Plain text from the repository (comments, details, summaries naming tables) with Markdown syntax
 * neutralised: no emphasis, code, links or images, and no autolinks (`:` and `@` are escaped and
 * `www.` broken, so `https://…` or `www.…` in a name stays text). Escaped punctuation renders as
 * itself, so the reader sees the original text.
 */
function plain(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`*_{}[\]<>#|~!:@]/g, (ch) => (ch === '<' ? '&lt;' : `\\${ch}`))
    .replace(/\b(www)\./gi, '$1\\.');
}

function showInMap(entityId: string): vscode.Command {
  return { command: 'dbnext.revealInMap', title: 'Show in DB Map', arguments: [entityId] };
}

function nameOf(model: SchemaModel, id: string): string {
  return entityName(model, id);
}

/** ` · file:line` link to a source location, when the file is in the workspace. */
function sourceLink(env: ChatEnv, stream: ChatResponseStreamLike, ref: SourceRef | undefined): void {
  const loc = ref ? env.location(ref) : undefined;
  if (!ref || !loc) return;
  stream.markdown(' · ');
  stream.anchor(loc, `${ref.file}:${ref.line + 1}`);
}

/** The most connected entities that are defined in the workspace (no external placeholders). */
function topDefined(model: SchemaModel, n: number): string[] {
  const external = new Set(model.entities.filter((e) => e.external).map((e) => e.id));
  return centralEntities(model).filter((id) => !external.has(id)).slice(0, n);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Handler
// ─────────────────────────────────────────────────────────────────────────────────────────────

export function createChatHandler(env: ChatEnv): ChatRequestHandlerLike {
  return (request, context, stream, token) => handleChatRequest(env, request, context, stream, token);
}

export async function handleChatRequest(
  env: ChatEnv,
  request: ChatRequestLike,
  context: ChatContextLike,
  stream: ChatResponseStreamLike,
  token: vscode.CancellationToken,
): Promise<ChatResultLike> {
  const command = request.command ?? '';
  const model = env.schema();
  if (!model?.entities.length) return noSchema(env.status(), stream, command);
  switch (command) {
    case 'find':
      return find(env, model, request.prompt.trim(), stream);
    case 'diagram':
      return diagram(env, model, request.prompt.trim(), stream);
    case 'impact':
      return impact(env, model, request.prompt.trim(), stream);
    case 'lint':
      return lint(env, model, request.prompt.trim(), stream);
    case 'explain':
      return explain(env, model, request, context, stream, token);
    case 'sql':
      return ask(env, model, 'sql', request, context, stream, token);
    default:
      return ask(env, model, 'ask', request, context, stream, token);
  }
}

function noSchema(status: MapStatus, stream: ChatResponseStreamLike, command: string): ChatResultLike {
  if (status === 'scanning') {
    stream.markdown('DBNext is still scanning this workspace for database schemas. Ask again in a moment.');
  } else if (status === 'error') {
    stream.markdown('DBNext could not scan this workspace, so no schema is available. The scan log has the details.');
    stream.button({ command: 'dbnext.showLog', title: 'Show Scan Log' });
  } else {
    stream.markdown(
      'DBNext has not found a database schema in this workspace yet. It reads SQL DDL and migrations, DBML, Prisma, TypeORM, ' +
        'Drizzle, Sequelize, Mongoose, Django, SQLAlchemy, Rails, Laravel, Doctrine, GORM, JPA / Hibernate, EF Core, Ecto and more. ' +
        'Open a folder that contains such files, or rescan.',
    );
    stream.button({ command: 'dbnext.rescan', title: 'Rescan Workspace' });
  }
  return result(command, []);
}

// ── /find ──

function find(env: ChatEnv, model: SchemaModel, query: string, stream: ChatResponseStreamLike): ChatResultLike {
  if (!query) {
    stream.markdown('Type what to look for after `/find`, for example `/find email` or `/find order`.');
    return result('find', []);
  }
  const hits = searchSchema(model, query, { notes: env.notes() }).slice(0, 30);
  if (!hits.length) {
    stream.markdown(`No table or column matches ${code(query)}. The schema DBNext found has ${summaryText(model)}.`);
    return result('find', []);
  }
  stream.markdown(`**${hits.length} ${hits.length === 1 ? 'match' : 'matches'} for ${code(query)}**\n\n`);
  for (const h of hits) {
    stream.markdown(`- ${findLine(h, model)}`);
    sourceLink(env, stream, h.ref);
    stream.markdown('\n');
  }
  const ids = [...new Set(hits.flatMap((h) => (h.entity ? [h.entity.id] : [])))];
  if (ids[0]) stream.button(showInMap(ids[0]));
  return result('find', ids.slice(0, 10));
}

/** `` `customers.email` `varchar(255) NOT NULL UNIQUE` ``, `` `customers` table, 4 columns ``, `` `order_status` enum: … ``. */
function findLine(h: SchemaMatch, model: SchemaModel): string {
  if (h.column) return `${code(`${h.table}.${h.name}`)} ${code(columnBrief(model, h.column))}`;
  if (h.entity) {
    const e = h.entity;
    return `${code(h.name)} ${plain(`${entityKindLabel(e)}, ${e.columns.length} ${e.columns.length === 1 ? 'column' : 'columns'}${e.modelNames.length ? `, model ${e.modelNames.join(', ')}` : ''}`)}`;
  }
  if (h.kind === 'enum value') return `${code(h.table ?? '')} enum value ${code(h.name)}`;
  return `${code(h.name)} enum: ${(h.enumDef?.values ?? []).slice(0, 12).map(code).join(', ')}${(h.enumDef?.values.length ?? 0) > 12 ? ', …' : ''}`;
}

// ── /diagram ──

/** Words ignored when a `/diagram` prompt is read as a list of table names. */
const LIST_FILLER = new Set(['and', 'or', 'with', 'the', 'table', 'tables', 'of', 'between', 'to', '&', '+']);

export interface DiagramPick {
  ids: string[];
  /** Shown under the diagram when the selection was cut down. */
  note?: string;
}

/**
 * Entities for `/diagram`: an explicit list of tables (one table brings its neighbours, several
 * bring the join tables between them), a topic (matched tables and their neighbours), or the
 * whole schema when nothing is given. At most {@link MAX_DIAGRAM_TABLES}.
 */
export function diagramEntities(model: SchemaModel, prompt: string, notes?: Notes): DiagramPick {
  const byId = new Map(model.entities.map((e) => [e.id, e]));
  const neighbours = neighbourMap(model.relations);
  const cap = (ids: string[], what: string): DiagramPick =>
    ids.length > MAX_DIAGRAM_TABLES
      ? { ids: ids.slice(0, MAX_DIAGRAM_TABLES), note: `Showing ${MAX_DIAGRAM_TABLES} of ${ids.length} ${what}. Name tables or a narrower topic to see others.` }
      : { ids };

  if (!prompt.trim()) {
    const all = centralEntities(model);
    return cap(all, 'tables (most connected first)');
  }

  const tokens = prompt.split(/[\s,;]+/).filter((t) => t && !LIST_FILLER.has(t.toLowerCase()));
  const whole = findEntity(model, prompt);
  const listed = whole ? [whole] : tokens.map((t) => findEntity(model, t));
  if (listed.length && listed.every((e): e is Entity => !!e)) {
    const ids = [...new Set(listed.map((e) => e.id))];
    if (ids.length === 1) {
      const around = [...(neighbours.get(ids[0]) ?? [])].sort((a, b) => nameOf(model, a).localeCompare(nameOf(model, b), 'en'));
      return cap([ids[0], ...around], 'related tables');
    }
    const chosen = new Set(ids);
    // Join tables (and many-to-many `through` entities) between two listed tables.
    for (const [id, near] of neighbours) {
      if (chosen.has(id) || !byId.get(id)?.joinTable) continue;
      if ([...near].filter((n) => chosen.has(n)).length >= 2) ids.push(id);
    }
    for (const r of model.relations) {
      if (r.through && chosen.has(r.from) && chosen.has(r.to) && byId.has(r.through) && !ids.includes(r.through)) ids.push(r.through);
    }
    return cap(ids, 'tables');
  }

  const selection = selectEntities(model, prompt, notes);
  if (!selection.matched.length) return { ids: [] };
  return cap(selection.ids, 'matching tables and their neighbours');
}

function diagram(env: ChatEnv, model: SchemaModel, prompt: string, stream: ChatResponseStreamLike): ChatResultLike {
  const pick = diagramEntities(model, prompt, env.notes());
  if (!pick.ids.length) {
    stream.markdown(`No table matches ${code(prompt)}. Try ${code(`/find ${prompt}`)} to search columns too.`);
    return result('diagram', []);
  }
  const text = toMermaid(model, { entityIds: pick.ids, maxLength: 20_000 });
  const n = pick.ids.length;
  stream.markdown(`Mermaid ER diagram of ${n} ${n === 1 ? 'table' : 'tables'} (dashed lines are relations inferred from naming):\n\n`);
  stream.markdown(codeBlock(text, 'mermaid'));
  if (pick.note) stream.markdown(`\n_${plain(pick.note)}_\n`);
  stream.button(showInMap(pick.ids[0]));
  return result('diagram', pick.ids);
}

// ── /explain ──

/** The table a prompt names: the whole prompt, else the first word that is a table name (`orders.status` → `orders`). */
export function tableInPrompt(model: SchemaModel, prompt: string): Entity | undefined {
  const whole = findEntity(model, prompt);
  if (whole) return whole;
  for (const t of prompt.split(/[^A-Za-z0-9_.$-]+/)) {
    if (t.length < 2) continue;
    const e = findEntity(model, t) ?? (t.includes('.') ? findEntity(model, t.slice(0, t.lastIndexOf('.'))) : undefined);
    if (e) return e;
  }
  return undefined;
}

async function explain(
  env: ChatEnv,
  model: SchemaModel,
  request: ChatRequestLike,
  context: ChatContextLike,
  stream: ChatResponseStreamLike,
  token: vscode.CancellationToken,
): Promise<ChatResultLike> {
  const prompt = request.prompt.trim();
  if (!prompt) {
    const top = topDefined(model, 5);
    stream.markdown(`Which table should I explain? For example ${code(`/explain ${nameOf(model, top[0] ?? '')}`)}. The most connected tables are ${top.map((id) => code(nameOf(model, id))).join(', ')}.`);
    return result('explain-suggest', top);
  }
  const e = tableInPrompt(model, prompt);
  if (!e) {
    const s = suggestEntities(model, prompt);
    stream.markdown(
      `DBNext found no table, collection or model named ${code(prompt)}.` +
        (s.length ? ` Did you mean ${s.map((x) => code(qualifiedName(x))).join(', ')}?` : ' Try `/find` to search by column name.'),
    );
    return result('explain-suggest', s.map((x) => x.id));
  }

  // Local, certain facts first: where it is defined and how DBNext found it.
  stream.markdown(`### ${code(qualifiedName(e))} (${entityKindLabel(e)})\n\n`);
  const loc = e.source ? env.location(e.source) : undefined;
  if (e.source && loc) {
    stream.reference(loc);
    stream.markdown('Defined in ');
    stream.anchor(loc, `${e.source.file}:${e.source.line + 1}`);
    stream.markdown('. ');
  }
  if (e.provenance) stream.markdown(`How DBNext found it: ${plain(provenanceSummary(e.provenance))}.`);
  stream.markdown('\n\n');

  const notes = env.notes();
  const lm = request.model;
  const facts = entityFacts(e);
  const around = [...(neighbourMap(model.relations).get(e.id) ?? [])].sort();
  const budget = contextBudget(lm?.maxInputTokens);
  const ctx = buildSchemaContext(model, prompt, { focus: [e.id, ...around], maxEntities: around.length + 1, budget, notes });
  const contextText = `${ctx.text}\n-- About ${qualifiedName(e)}:\n${facts.map((f) => `-- ${f}`).join('\n')}`;

  if (!lm) {
    noModel(stream);
    stream.markdown(codeBlock(contextText, 'sql'));
    stream.button(showInMap(e.id));
    return result('explain', [e.id]);
  }
  const dialect = sqlDialect(model, [e.id]);
  const messages = [
    env.userMessage(systemPrompt('explain', dialect, qualifiedName(e))),
    ...historyMessages(env, context),
    env.userMessage(contextPrompt(contextText, findEntity(model, prompt) === e ? `Explain the table ${qualifiedName(e)}.` : prompt)),
  ];
  const error = await streamModel(lm, messages, stream, token);
  if (error) return result('explain', [e.id], error);
  if (!token.isCancellationRequested) stream.button(showInMap(e.id));
  return result('explain', [e.id]);
}

// ── /impact ──

/** The table a command names; otherwise streams why there is none (with suggestions) and returns the result to end with. */
function commandTable(model: SchemaModel, prompt: string, command: string, example: string, stream: ChatResponseStreamLike): Entity | ChatResultLike {
  const e = tableInPrompt(model, prompt);
  if (e) return e;
  if (!prompt) {
    const top = topDefined(model, 5);
    stream.markdown(`Name a table after \`/${command}\`, for example ${code(`/${command} ${nameOf(model, top[0] ?? example)}`)}.`);
    return result(command, top);
  }
  const s = suggestEntities(model, prompt);
  stream.markdown(
    `DBNext found no table, collection or model named ${code(prompt)}.` + (s.length ? ` Did you mean ${s.map((x) => code(qualifiedName(x))).join(', ')}?` : ' Try `/find` to search by column name.'),
  );
  return result(command, s.map((x) => x.id));
}

/** What deleting a row of a table does to the tables referencing it (cascades, blocks, SET NULL), layer by layer. Local. */
function impact(env: ChatEnv, model: SchemaModel, prompt: string, stream: ChatResponseStreamLike): ChatResultLike {
  const e = commandTable(model, prompt, 'impact', 'customers', stream);
  if (!('id' in e)) return e;
  const name = qualifiedName(e);
  const imp = impactOf(model, e.id);
  stream.markdown(`### Deleting a row of ${code(name)}\n\n${plain(imp.summary)}\n\n`);
  let shown = 0;
  imp.layers.forEach((layer, i) => {
    if (shown >= MAX_IMPACT_TABLES) return;
    stream.markdown(`**${i ? `${i + 1} references away` : `Referencing ${code(name)} directly`}**\n\n`);
    for (const n of layer) {
      if (shown++ >= MAX_IMPACT_TABLES) break;
      stream.markdown(`- ${code(nameOf(model, n.id))}: ${IMPACT_EFFECT_LABELS[n.effect]}`);
      for (const via of n.via) {
        stream.markdown(` via ${code(impactEdgeText(model, via))}`);
        sourceLink(env, stream, relationById(model, via.relationId)?.source);
      }
      stream.markdown('\n');
    }
    stream.markdown('\n');
  });
  if (imp.nodes.length > MAX_IMPACT_TABLES) stream.markdown(`_… and ${imp.nodes.length - MAX_IMPACT_TABLES} more dependent tables; the DB Map's impact view shows them all._\n\n`);
  for (const self of imp.selfReferences) stream.markdown(`- Self reference: ${code(impactEdgeText(model, self))}\n`);
  for (const note of imp.notes) stream.markdown(`_${plain(note)}_\n\n`);
  stream.button(showInMap(e.id));
  return result('impact', [e.id, ...imp.nodes.slice(0, 9).map((n) => n.id)]);
}

// ── /lint ──

/** Schema Doctor findings for the whole schema or one table, most severe first, with links to their sources. Local. */
function lint(env: ChatEnv, model: SchemaModel, prompt: string, stream: ChatResponseStreamLike): ChatResultLike {
  let e: Entity | undefined;
  if (prompt) {
    const found = commandTable(model, prompt, 'lint', 'customers', stream);
    if (!('id' in found)) return found;
    e = found;
  }
  const findings = lintFindings(model, { entityId: e?.id, rules: env.lintRules?.() });
  stream.markdown(`**Schema Doctor${e ? ` · ${code(qualifiedName(e))}` : ''}: ${lintSummary(findings)}.**\n\n`);
  for (const f of findings.slice(0, MAX_LINT_FINDINGS)) {
    stream.markdown(`- **${f.severity}** ${code(f.rule)} ${plain(f.message)}`);
    sourceLink(env, stream, f.ref);
    if (f.hint) stream.markdown(`\n  _Fix:_ ${plain(f.hint)}`);
    stream.markdown('\n');
  }
  if (findings.length > MAX_LINT_FINDINGS) {
    stream.markdown(`\n_… and ${findings.length - MAX_LINT_FINDINGS} more._\n`);
    stream.button({ command: 'dbnext.showSchemaProblems', title: 'Show All Schema Problems' });
  }
  const ids = [...new Set(findings.flatMap((f) => (f.entityId ? [f.entityId] : [])))];
  if (e && !ids.includes(e.id)) ids.unshift(e.id);
  if (ids[0]) stream.button(showInMap(ids[0]));
  return result('lint', ids.slice(0, 10));
}

// ── free-form questions and /sql ──

async function ask(
  env: ChatEnv,
  model: SchemaModel,
  mode: Exclude<PromptMode, 'explain'>,
  request: ChatRequestLike,
  context: ChatContextLike,
  stream: ChatResponseStreamLike,
  token: vscode.CancellationToken,
): Promise<ChatResultLike> {
  const prompt = request.prompt.trim();
  if (!prompt) {
    if (mode === 'sql') {
      stream.markdown('Describe the query after `/sql`, for example `/sql customers with more than 3 orders`.');
      return result('sql', []);
    }
    return overview(model, stream);
  }
  const lm = request.model;
  const notes = env.notes();
  stream.progress('Selecting the relevant tables…');
  // For SQL, the exact join chains between the requested tables come first: the tables on them are
  // put into the context and the chains are appended after the relations.
  const joins = mode === 'sql' ? joinPathsContext(model, prompt, notes) : undefined;
  const budget = contextBudget(lm?.maxInputTokens) - (joins?.text ? joins.text.length + 1 : 0);
  const ctx = buildSchemaContext(model, prompt, { budget, notes, locations: mode !== 'sql', focus: joins?.tables });
  const contextText = joins?.text && ctx.text ? `${ctx.text}\n${joins.text}` : ctx.text;

  if (!lm) {
    noModel(stream);
    const ids = (ctx.matched.length ? ctx.matched : ctx.entityIds).slice(0, 12);
    stream.markdown(ctx.matched.length ? 'Tables relevant to your question:\n\n' : 'Nothing matched your question by name; the most connected tables are:\n\n');
    for (const id of ids) {
      const e = model.entities.find((x) => x.id === id);
      if (!e) continue;
      stream.markdown(`- ${code(qualifiedName(e))} (${entityKindLabel(e)}, ${e.columns.length} columns)`);
      const loc = e.source ? env.location(e.source) : undefined;
      if (e.source && loc) {
        stream.markdown(' · ');
        stream.anchor(loc, `${e.source.file}:${e.source.line + 1}`);
      }
      stream.markdown('\n');
    }
    if (ids[0]) stream.button(showInMap(ids[0]));
    return result(mode, ids);
  }
  for (const id of ctx.matched.slice(0, 8)) {
    const e = model.entities.find((x) => x.id === id);
    const loc = e?.source ? env.location(e.source) : undefined;
    if (loc) stream.reference(loc);
  }
  const dialect = sqlDialect(model, ctx.matched.length ? ctx.matched : ctx.entityIds);
  const note = ctx.omitted
    ? `(${ctx.omitted} less relevant tables were left out of this context to save space. If something needed seems missing, say so and suggest the user runs \`/find <name>\`.)`
    : undefined;
  const messages = [
    env.userMessage(systemPrompt(mode, dialect)),
    ...historyMessages(env, context),
    env.userMessage(contextPrompt(contextText, prompt, note)),
  ];
  const error = await streamModel(lm, messages, stream, token);
  if (error) return result(mode, ctx.matched, error);
  if (ctx.matched.length && !token.isCancellationRequested) stream.button(showInMap(ctx.matched[0]));
  return result(mode, ctx.matched.slice(0, 8));
}

function overview(model: SchemaModel, stream: ChatResponseStreamLike): ChatResultLike {
  const top = topDefined(model, 8);
  const engines = model.engines.length ? ` Databases: ${model.engines.map((e) => e.label).join(', ')}.` : '';
  stream.markdown(
    `DBNext found ${summaryText(model)} in this workspace.${engines}\n\n` +
      `The most connected tables are ${top.map((id) => code(nameOf(model, id))).join(', ')}.\n\n` +
      'Ask a question about them, or use `/sql`, `/explain <table>`, `/diagram <tables or topic>`, `/find <text>`, `/impact <table>` or `/lint [table]`.',
  );
  return result('ask', top);
}

function noModel(stream: ChatResponseStreamLike): void {
  stream.markdown(
    '_This version of VS Code does not pass the selected chat model to extensions (VS Code 1.95 or newer is needed), so DBNext can only answer locally._\n\n',
  );
}

// ── language model call ──

function historyMessages(env: ChatEnv, context: ChatContextLike): LanguageModelChatMessageLike[] {
  return recentHistory(historyTurns(context.history)).map((t) => (t.role === 'user' ? env.userMessage(t.text) : env.assistantMessage(t.text)));
}

/**
 * Text of the previous turns with `@dbnext` (`ChatContext.history` only holds this participant's
 * turns): `ChatRequestTurn` has a `prompt`, `ChatResponseTurn` a `response` whose Markdown parts
 * carry `value.value`. Anchors and buttons are dropped.
 */
export function historyTurns(history: readonly unknown[]): HistoryTurn[] {
  const out: HistoryTurn[] = [];
  for (const turn of history) {
    if (!turn || typeof turn !== 'object') continue;
    const t = turn as { prompt?: unknown; command?: unknown; response?: unknown };
    if (typeof t.prompt === 'string') {
      const command = typeof t.command === 'string' && t.command ? `/${t.command} ` : '';
      out.push({ role: 'user', text: `${command}${t.prompt}` });
    } else if (Array.isArray(t.response)) {
      out.push({ role: 'assistant', text: t.response.map(markdownOf).join('') });
    }
  }
  return out;
}

function markdownOf(part: unknown): string {
  if (!part || typeof part !== 'object') return '';
  const value = (part as { value?: unknown }).value;
  if (value && typeof value === 'object' && typeof (value as { value?: unknown }).value === 'string') return (value as { value: string }).value;
  return '';
}

/** Streams the model's answer. Returns an error message for the chat UI, or `undefined` (also when cancelled). */
async function streamModel(
  lm: LanguageModelChatLike,
  messages: LanguageModelChatMessageLike[],
  stream: ChatResponseStreamLike,
  token: vscode.CancellationToken,
): Promise<string | undefined> {
  try {
    const response = await lm.sendRequest(messages, { justification: 'DBNext answers questions about the database schema found in this workspace.' }, token);
    for await (const chunk of response.text) {
      if (token.isCancellationRequested) break;
      stream.markdown(chunk);
    }
    return undefined;
  } catch (e) {
    if (token.isCancellationRequested) return undefined;
    return modelErrorMessage(e);
  }
}

export function modelErrorMessage(error: unknown): string {
  switch (languageModelErrorCode(error)) {
    case 'NoPermissions':
      return 'DBNext is not allowed to use the selected language model. Allow access when VS Code asks, or pick another model.';
    case 'Blocked':
      return 'The language model request was blocked (for example by a quota or rate limit). Try again later.';
    case 'NotFound':
      return 'The selected language model is no longer available. Pick another model in the chat view.';
    default:
      return `The language model request failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Followups
// ─────────────────────────────────────────────────────────────────────────────────────────────

function resultInfo(r: ChatResultLike): ResultInfo | undefined {
  const m = r.metadata;
  if (!m || typeof m.command !== 'string' || !Array.isArray(m.entities)) return undefined;
  return { command: m.command, entities: m.entities.filter((x): x is string => typeof x === 'string') };
}

/** Suggested next questions, from the metadata of the previous reply. */
export function chatFollowups(r: ChatResultLike, model: SchemaModel | undefined): ChatFollowupLike[] {
  const info = resultInfo(r);
  if (!info || !model) return [];
  const names = info.entities.filter((id) => model.entities.some((e) => e.id === id)).map((id) => nameOf(model, id));
  if (!names.length) return [];
  const [first] = names;
  switch (info.command) {
    case 'find':
    case 'diagram':
      return [
        { prompt: first, command: 'explain', label: `Explain ${first}` },
        ...(info.command === 'find' && names.length > 1 ? [{ prompt: names.slice(0, 6).join(', '), command: 'diagram', label: 'Diagram these tables' }] : []),
      ];
    case 'explain':
      return [
        { prompt: first, command: 'diagram', label: `Diagram ${first} and its related tables` },
        { prompt: `${first} rows together with the rows they reference`, command: 'sql', label: `Write a query joining ${first} to its related tables` },
      ];
    case 'explain-suggest':
      return names.slice(0, 3).map((n) => ({ prompt: n, command: 'explain', label: `Explain ${n}` }));
    case 'impact':
      return [
        { prompt: first, command: 'diagram', label: `Diagram ${first} and its related tables` },
        { prompt: first, command: 'lint', label: `Check ${first} for schema problems` },
      ];
    case 'lint':
      return [
        { prompt: first, command: 'explain', label: `Explain ${first}` },
        { prompt: first, command: 'impact', label: `What deleting a row of ${first} affects` },
      ];
    case 'ask':
    case 'sql':
      return [
        { prompt: first, command: 'explain', label: `Explain ${first}` },
        ...(names.length > 1 ? [{ prompt: names.slice(0, 6).join(', '), command: 'diagram', label: 'Diagram the tables involved' }] : []),
      ];
    default:
      return [];
  }
}
