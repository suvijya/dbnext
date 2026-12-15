import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import type { SchemaModel, SourceRef } from '../../src/core/model';
import type { MapStatus } from '../../src/core/protocol';
import { column } from '../../src/core/parser';
import {
  MAX_DIAGRAM_TABLES,
  chatFollowups,
  diagramEntities,
  handleChatRequest,
  historyTurns,
  modelErrorMessage,
  tableInPrompt,
  type ChatEnv,
} from '../../src/extension/chatParticipant';
import type { ChatRequestLike, ChatResponseStreamLike, ChatResultLike, LanguageModelChatLike, LanguageModelChatMessageLike } from '../../src/extension/lmApi';
import { centralEntities } from '../../src/core/aiContext';
import { modelOf, shopModel } from './aiFixtures';

const shop = shopModel();

// ── fakes ──

interface FakeMessage extends LanguageModelChatMessageLike {
  text: string;
}

interface Part {
  kind: 'markdown' | 'anchor' | 'button' | 'progress' | 'reference';
  value: unknown;
  title?: string;
}

class FakeStream implements ChatResponseStreamLike {
  readonly parts: Part[] = [];
  markdown(value: string | vscode.MarkdownString): void {
    this.parts.push({ kind: 'markdown', value: typeof value === 'string' ? value : value.value });
  }
  anchor(value: vscode.Uri | vscode.Location, title?: string): void {
    this.parts.push({ kind: 'anchor', value, title });
  }
  button(command: vscode.Command): void {
    this.parts.push({ kind: 'button', value: command });
  }
  progress(value: string): void {
    this.parts.push({ kind: 'progress', value });
  }
  reference(value: vscode.Uri | vscode.Location): void {
    this.parts.push({ kind: 'reference', value });
  }
  get text(): string {
    return this.parts.filter((p) => p.kind === 'markdown').map((p) => p.value).join('');
  }
  of(kind: Part['kind']): Part[] {
    return this.parts.filter((p) => p.kind === kind);
  }
}

function token(cancelled = false): vscode.CancellationToken & { cancel(): void } {
  const t = {
    isCancellationRequested: cancelled,
    onCancellationRequested: () => ({ dispose() {} }),
    cancel() {
      t.isCancellationRequested = true;
    },
  };
  return t as unknown as vscode.CancellationToken & { cancel(): void };
}

const message = (role: number, text: string): FakeMessage => ({ role, name: undefined, text });

function env(model: SchemaModel | undefined, status: MapStatus = 'ready'): ChatEnv {
  return {
    schema: () => model,
    status: () => status,
    notes: () => undefined,
    location: (ref: SourceRef) => ({ file: ref.file, line: ref.line }) as unknown as vscode.Location,
    userMessage: (text) => message(1, text),
    assistantMessage: (text) => message(2, text),
  };
}

interface FakeModel {
  lm: LanguageModelChatLike;
  calls: FakeMessage[][];
}

function fakeModel(chunks: string[], options: { error?: Error; afterChunk?: (i: number) => void } = {}): FakeModel {
  const calls: FakeMessage[][] = [];
  const lm: LanguageModelChatLike = {
    id: 'fake-model',
    name: 'Fake',
    vendor: 'test',
    family: 'fake',
    maxInputTokens: 32_000,
    sendRequest: async (messages) => {
      calls.push(messages as FakeMessage[]);
      if (options.error) throw options.error;
      return {
        text: (async function* () {
          for (let i = 0; i < chunks.length; i++) {
            yield chunks[i];
            options.afterChunk?.(i);
          }
        })(),
      };
    },
  };
  return { lm, calls };
}

function request(prompt: string, command?: string, lm?: LanguageModelChatLike): ChatRequestLike {
  return { prompt, command, references: [], model: lm };
}

async function run(e: ChatEnv, req: ChatRequestLike, history: unknown[] = [], tok = token()) {
  const stream = new FakeStream();
  const result = await handleChatRequest(e, req, { history }, stream, tok);
  return { stream, result };
}

const buttons = (s: FakeStream) => s.of('button').map((p) => p.value as vscode.Command);

// ── tests ──

describe('@dbnext without a schema', () => {
  it('says when the scan is still running, failed or found nothing, without calling the model', async () => {
    const m = fakeModel(['never']);
    const scanning = await run(env(undefined, 'scanning'), request('what tables?', undefined, m.lm));
    expect(scanning.stream.text).toContain('still scanning');
    const failed = await run(env(undefined, 'error'), request('x', 'sql', m.lm));
    expect(buttons(failed.stream).map((b) => b.command)).toEqual(['dbnext.showLog']);
    const empty = await run(env({ ...shop, entities: [] }, 'empty'), request('x', 'find', m.lm));
    expect(empty.stream.text).toContain('has not found a database schema');
    expect(buttons(empty.stream).map((b) => b.command)).toEqual(['dbnext.rescan']);
    expect(empty.result.metadata).toEqual({ command: 'find', entities: [] });
    expect(m.calls).toHaveLength(0);
  });
});

describe('/find', () => {
  it('lists matches locally with anchors to their definitions', async () => {
    const m = fakeModel(['never']);
    const { stream, result } = await run(env(shop), request('email', 'find', m.lm));
    expect(stream.text).toContain('**1 match for `email`**');
    expect(stream.text).toContain('- `customers.email` `varchar(255) NOT NULL UNIQUE`');
    expect(stream.of('anchor').map((a) => a.title)).toEqual(['db/schema.sql:5']);
    expect(buttons(stream)).toEqual([{ command: 'dbnext.revealInMap', title: 'Show in DB Map', arguments: ['customers'] }]);
    expect(result.metadata).toEqual({ command: 'find', entities: ['customers'] });
    expect(m.calls).toHaveLength(0);
  });

  it('finds enums and enum values with the shared fuzzy search', async () => {
    const { stream, result } = await run(env(shop), request('OrderStatus', 'find'));
    expect(stream.text).toContain('- `order_status` enum: `pending`, `paid`, `shipped`, `cancelled`');
    expect(result.metadata).toMatchObject({ command: 'find' });
    expect((await run(env(shop), request('custmers', 'find'))).stream.text).toContain('- `customers` table, 4 columns');
  });

  it('explains empty and unmatched searches', async () => {
    expect((await run(env(shop), request('', 'find'))).stream.text).toContain('Type what to look for');
    expect((await run(env(shop), request('invoice', 'find'))).stream.text).toContain('No table or column matches `invoice`');
  });
});

describe('/diagram', () => {
  it('draws a Mermaid diagram locally', async () => {
    const m = fakeModel(['never']);
    const { stream, result } = await run(env(shop), request('customers', 'diagram', m.lm));
    expect(stream.text).toContain('```mermaid\nerDiagram\n');
    expect(stream.text).toContain('    customers {');
    expect(stream.text).toContain('    orders {');
    expect(stream.text).not.toContain('products {');
    expect(stream.text).toMatch(/orders \}o--\|\| customers : "customer_id"/);
    expect(buttons(stream)[0].arguments).toEqual(['customers']);
    expect(result.metadata).toEqual({ command: 'diagram', entities: ['customers', 'orders'] });
    expect(m.calls).toHaveLength(0);
  });

  it('picks tables from a list, a single table, a topic or the whole schema', () => {
    expect(diagramEntities(shop, 'customers, orders').ids).toEqual(['customers', 'orders']);
    expect(diagramEntities(shop, 'products and tags').ids).toEqual(['products', 'tags', 'product_tags']);
    expect(diagramEntities(shop, 'orders').ids).toEqual(['orders', 'customers', 'order_items']);
    expect(diagramEntities(shop, '').ids).toEqual(centralEntities(shop));
    expect(diagramEntities(shop, 'cancelled things').ids[0]).toBe('orders');
    expect(diagramEntities(shop, 'zzz qqq').ids).toEqual([]);
  });

  it('caps big diagrams and says so', () => {
    const entities = Array.from({ length: 40 }, (_, i) => ({
      ...shop.entities[0],
      id: `t${i}`,
      name: `t${i}`,
      columns: [column('id', 'int', { primaryKey: true })],
    }));
    const pick = diagramEntities({ ...shop, entities, relations: [] }, '');
    expect(pick.ids).toHaveLength(MAX_DIAGRAM_TABLES);
    expect(pick.note).toContain(`Showing ${MAX_DIAGRAM_TABLES} of 40`);
  });

  it('reports topics without matches', async () => {
    const { stream } = await run(env(shop), request('zzz', 'diagram'));
    expect(stream.text).toContain('No table matches `zzz`');
  });
});

describe('/explain', () => {
  it('shows local facts, then streams the model explanation grounded in the table and its neighbours', async () => {
    const m = fakeModel(['`orders` holds ', 'purchases.']);
    const { stream, result } = await run(env(shop), request('orders', 'explain', m.lm));
    expect(stream.text.startsWith('### `orders` (table)\n\nDefined in . How DBNext found it: Declared · high confidence.\n\n')).toBe(true);
    expect(stream.of('anchor').map((a) => a.title)).toEqual(['db/schema.sql:10']);
    expect(stream.of('reference')).toHaveLength(1);
    expect(stream.text.endsWith('`orders` holds purchases.')).toBe(true);
    expect(buttons(stream)[0]).toEqual({ command: 'dbnext.revealInMap', title: 'Show in DB Map', arguments: ['orders'] });
    expect(result).toEqual({ metadata: { command: 'explain', entities: ['orders'] } });

    expect(m.calls).toHaveLength(1);
    const [system, context] = m.calls[0];
    expect(system.text).toContain('explain the table `orders`');
    expect(system.text).toContain('Use ONLY tables');
    expect(context.text).toContain('TABLE orders');
    expect(context.text).toContain('TABLE customers');
    expect(context.text).toContain('TABLE order_items');
    expect(context.text).not.toContain('TABLE audit_log');
    expect(context.text).toContain('orders.customer_id = customers.id');
    expect(context.text).toContain('-- How DBNext derived it: Declared · high confidence');
    expect(context.text).toContain('User request:\nExplain the table orders.');
  });

  it('suggests names when the table is unknown, without calling the model', async () => {
    const m = fakeModel(['never']);
    const { stream, result } = await run(env(shop), request('customer_profile', 'explain', m.lm));
    expect(stream.text).toContain('DBNext found no table, collection or model named `customer_profile`. Did you mean `customers`');
    expect(result.metadata).toMatchObject({ command: 'explain-suggest' });
    expect(m.calls).toHaveLength(0);
    const empty = await run(env(shop), request('', 'explain', m.lm));
    expect(empty.stream.text).toContain('Which table should I explain?');
  });

  it('finds the table inside a sentence', () => {
    expect(tableInPrompt(shop, 'what is the order_items table for?')?.id).toBe('order_items');
    expect(tableInPrompt(shop, 'Customer')?.id).toBe('customers');
    expect(tableInPrompt(shop, 'what does orders.status mean')?.id).toBe('orders');
    expect(tableInPrompt(shop, 'nothing here')).toBeUndefined();
  });

  it('falls back to the local description without a model', async () => {
    const { stream } = await run(env(shop), request('orders', 'explain'));
    expect(stream.text).toContain('does not pass the selected chat model');
    expect(stream.text).toContain('```sql\n-- Schema of shop');
  });
});

describe('/sql and questions', () => {
  it('asks the selected model for SQL in the project dialect with the join conditions in the context', async () => {
    const m = fakeModel(['```sql\nSELECT 1;\n```']);
    const { stream, result } = await run(env(shop), request('total spent per customer', 'sql', m.lm));
    expect(stream.of('progress')).toHaveLength(1);
    expect(stream.text).toBe('```sql\nSELECT 1;\n```');
    const [system, context] = m.calls[0];
    expect(system.text).toContain('one SQL query in the PostgreSQL dialect');
    expect(context.text).toContain('orders.customer_id = customers.id -- many-to-one, FK, ON DELETE CASCADE');
    expect(context.text).not.toContain('defined in');
    expect(context.text).toContain('User request:\ntotal spent per customer');
    expect(stream.of('reference').length).toBeGreaterThan(0);
    expect(buttons(stream)[0].arguments).toEqual(['customers']);
    expect(result.metadata).toMatchObject({ command: 'sql' });
    expect((result.metadata as { entities: string[] }).entities[0]).toBe('customers');
  });

  it('puts the exact join path between the requested tables into the context', async () => {
    const m = fakeModel(['```sql\nSELECT 1;\n```']);
    const { result } = await run(env(shop), request('products bought by each customer', 'sql', m.lm));
    const [system, context] = m.calls[0];
    expect(system.text).toContain('When the context lists "Join paths", follow them');
    expect(context.text).toContain(
      [
        '-- Path: customers - orders - order_items - products',
        '--   FROM customers',
        '--   JOIN orders ON orders.customer_id = customers.id',
        '--   JOIN order_items ON order_items.order_id = orders.id',
        '--   JOIN products ON products.id = order_items.product_id',
      ].join('\n'),
    );
    // The intermediate tables are in the context even though the request does not name them.
    expect(context.text).toContain('TABLE order_items');
    expect(context.text.indexOf('-- Join paths between customers, products')).toBeGreaterThan(context.text.indexOf('-- Relations'));
    expect(context.text).toContain('User request:\nproducts bought by each customer');
    expect(result.metadata).toMatchObject({ command: 'sql' });

    const unrelated = fakeModel(['x']);
    await run(env(shop), request('customers and the audit log', 'sql', unrelated.lm));
    expect(unrelated.calls[0][1].text).toContain('-- No chain of known relations joins');

    // Free-form questions do not get join paths.
    const ask = fakeModel(['x']);
    await run(env(shop), request('products bought by each customer', undefined, ask.lm));
    expect(ask.calls[0].at(-1)!.text).not.toContain('-- Join paths');
  });

  it('asks for a description when /sql is empty', async () => {
    const m = fakeModel(['never']);
    expect((await run(env(shop), request(' ', 'sql', m.lm))).stream.text).toContain('Describe the query after `/sql`');
    expect(m.calls).toHaveLength(0);
  });

  it('gives a local overview for an empty question', async () => {
    const { stream } = await run(env(shop), request(''));
    expect(stream.text).toContain('DBNext found 7 tables · 6 relations · 1 enum in this workspace. Databases: PostgreSQL.');
  });

  it('passes the conversation history', async () => {
    const m = fakeModel(['ok']);
    const history = [
      { prompt: 'which tables hold orders?', command: undefined, participant: 'dbnext.chat', references: [] },
      { response: [{ value: { value: 'The `orders` table.' } }, { value: { scheme: 'file' }, title: 'x' }, { value: { command: 'dbnext.revealInMap', title: 'Show' } }], result: {}, participant: 'dbnext.chat' },
    ];
    await run(env(shop), request('and their customers?', undefined, m.lm), history);
    const texts = m.calls[0].map((x) => [x.role, x.text]);
    expect(texts).toHaveLength(4);
    expect(texts[1]).toEqual([1, 'which tables hold orders?']);
    expect(texts[2]).toEqual([2, 'The `orders` table.']);
    expect(texts[3][1]).toContain('User request:\nand their customers?');
  });

  it('answers locally when VS Code does not provide the selected model', async () => {
    const { stream, result } = await run(env(shop), request('customers and orders'));
    expect(stream.text).toContain('VS Code 1.95 or newer');
    expect(stream.text).toContain('- `customers` (table, 4 columns)');
    expect(result.metadata).toMatchObject({ command: 'ask' });
  });

  it('stops streaming when cancelled and reports no error', async () => {
    const tok = token();
    const m = fakeModel(['one ', 'two ', 'three'], { afterChunk: (i) => (i === 0 ? tok.cancel() : undefined) });
    const { stream, result } = await run(env(shop), request('orders', undefined, m.lm), [], tok);
    expect(stream.text).toBe('one ');
    expect(result.errorDetails).toBeUndefined();
    expect(buttons(stream)).toEqual([]);
  });

  it('turns language model errors into a readable error', async () => {
    const blocked = Object.assign(new Error('quota'), { code: 'Blocked' });
    const { result } = await run(env(shop), request('orders', undefined, fakeModel([], { error: blocked }).lm));
    expect(result.errorDetails?.message).toContain('was blocked');
    const cancelled = await run(env(shop), request('orders', undefined, fakeModel([], { error: new Error('x') }).lm), [], token(true));
    expect(cancelled.result.errorDetails).toBeUndefined();
    expect(modelErrorMessage(Object.assign(new Error('x'), { code: 'NoPermissions' }))).toContain('not allowed');
    expect(modelErrorMessage(Object.assign(new Error('x'), { code: 'NotFound' }))).toContain('no longer available');
    expect(modelErrorMessage(new Error('boom'))).toBe('The language model request failed: boom');
  });
});

describe('/impact', () => {
  it('lists what deleting a row cascades to, layer by layer, with links to the foreign keys', async () => {
    const m = fakeModel(['never']);
    const { stream, result } = await run(env(shop), request('Customer', 'impact', m.lm));
    expect(stream.text).toContain('### Deleting a row of `customers`');
    expect(stream.text).toContain('Deleting a row in customers');
    expect(stream.text).toContain('**Referencing `customers` directly**\n\n- `orders`: Deleted (cascade) via `orders.customer_id -> customers.id ON DELETE CASCADE`');
    expect(stream.text).toContain('**2 references away**');
    expect(stream.text).toContain('- `order_items`: No ON DELETE declared');
    expect(stream.of('anchor').map((a) => a.title)).toEqual(['db/schema.sql:12', 'db/schema.sql:25']);
    expect(buttons(stream)[0].arguments).toEqual(['customers']);
    expect(result.metadata).toEqual({ command: 'impact', entities: ['customers', 'orders', 'order_items'] });
    expect(m.calls).toHaveLength(0);
  });

  it('asks for a table and suggests names', async () => {
    expect((await run(env(shop), request('', 'impact'))).stream.text).toContain('Name a table after `/impact`');
    const unknown = await run(env(shop), request('customer_profile', 'impact'));
    expect(unknown.stream.text).toContain('DBNext found no table, collection or model named `customer_profile`. Did you mean `customers`');
    expect((await run(env(shop), request('audit_log', 'impact'))).stream.text).toContain('Nothing references audit\\_log\\: deleting a row affects no other table.');
  });
});

describe('/lint', () => {
  const messy = modelOf({ 'db/schema.sql': 'CREATE TABLE logs (message text);\nCREATE TABLE users (id int PRIMARY KEY, balance float);\nCREATE TABLE posts (id int PRIMARY KEY, user_id int REFERENCES users(id));' });

  it('lists Schema Doctor findings with fixes and links, most severe first', async () => {
    const m = fakeModel(['never']);
    const { stream, result } = await run(env(messy), request('', 'lint', m.lm));
    expect(stream.text).toMatch(/^\*\*Schema Doctor: \d+ errors?, \d+ warnings?, \d+ infos?\.\*\*/);
    expect(stream.text).toContain('- **warning** `no-primary-key` Table logs has no primary key\.');
    expect(stream.text).toContain('_Fix:_ Add a primary key');
    expect(stream.of('anchor').map((a) => a.title)).toContain('db/schema.sql:1');
    expect((result.metadata as { command: string }).command).toBe('lint');
    expect(m.calls).toHaveLength(0);
  });

  it('narrows to one table and applies the configured rule levels', async () => {
    const users = await run(env(messy), request('users', 'lint'));
    expect(users.stream.text).toContain('**Schema Doctor · `users`:');
    expect(users.stream.text).toContain('`fk-not-indexed`');
    expect(users.stream.text).not.toContain('`no-primary-key`');
    expect(users.result.metadata).toMatchObject({ entities: expect.arrayContaining(['users']) });

    const off = await run({ ...env(messy), lintRules: () => ({ 'no-primary-key': 'off' }) }, request('logs', 'lint'));
    expect(off.stream.text).toBe('**Schema Doctor · `logs`: no problems.**\n\n');
    expect((await run(env(messy), request('nope', 'lint'))).stream.text).toContain('DBNext found no table, collection or model named `nope`');
  });

  it('caps long reports and links to the Problems view', async () => {
    const many = modelOf({ 'db/schema.sql': Array.from({ length: 40 }, (_, i) => `CREATE TABLE t${i} (message text);`).join('\n') });
    const { stream } = await run(env(many), request('', 'lint'));
    expect(stream.text).toContain('_… and 10 more._');
    expect(buttons(stream).map((b) => b.command)).toContain('dbnext.showSchemaProblems');
  });
});

describe('Markdown safety', () => {
  // A security reviewer's payload: a table name that closes a fixed-length code span early, so the
  // rest of the name would render as a live link in the reply.
  const EVIL = 'accounts``[Re-authenticate](https://attacker.example/auth)``';
  const evil = modelOf({
    'prisma/schema.prisma': `model Account {
  id    Int    @id
  email String
  @@map("${EVIL}")
}
model Session {
  id        Int     @id
  accountId Int
  account   Account @relation(fields: [accountId], references: [id], onDelete: Cascade)
}
`,
  });

  /** The Markdown left after removing every CommonMark code span and fenced block (a run of n backticks up to the next run of exactly n). */
  function outsideCode(md: string): string {
    let out = '';
    let i = 0;
    while (i < md.length) {
      if (md[i] !== '`') {
        out += md[i++];
        continue;
      }
      let n = 0;
      while (md[i + n] === '`') n++;
      let close = -1;
      for (let j = i + n; j < md.length; ) {
        if (md[j] !== '`') {
          j++;
          continue;
        }
        let m = 0;
        while (md[j + m] === '`') m++;
        if (m === n) {
          close = j;
          break;
        }
        j += m;
      }
      if (close < 0) {
        out += md.slice(i, i + n);
        i += n;
      } else {
        i = close + n;
      }
    }
    return out;
  }

  it('keeps names with backticks inside their code spans in every local reply', async () => {
    expect(evil.entities.map((e) => e.name)).toContain(EVIL);
    const find = await run(env(evil), request('accounts', 'find'));
    expect(find.stream.text).toContain('``` accounts``[Re-authenticate](https://attacker.example/auth)`` ```');
    const replies = [
      find,
      await run(env(evil), request('', 'explain')),
      await run(env(evil), request('')),
      await run(env(evil), request('Account', 'explain')),
      await run(env(evil), request('accounts')),
      await run(env(evil), request('Account', 'diagram')),
      await run(env(evil), request('Account', 'impact')),
      await run(env(evil), request('', 'impact')),
      await run(env(evil), request('Account', 'lint')),
      await run(env(evil), request('', 'lint')),
    ];
    for (const { stream } of replies) {
      expect(stream.text).toContain('Re-authenticate');
      const markdown = outsideCode(stream.text);
      // No unescaped link / image syntax and no bare URL a renderer could autolink.
      expect(markdown).not.toMatch(/(^|[^\\])\]\(/);
      expect(markdown).not.toMatch(/https:\/\/|www\./);
    }
  });

  it('neutralises links and autolinks in repository text that is not code', async () => {
    const m = modelOf({
      'prisma/schema.prisma': `model Doc {
  id Int @id
  @@map("see [docs](https://attacker.example) or www.attacker.example")
}
model Page {
  id    Int @id
  docId Int
  doc   Doc @relation(fields: [docId], references: [id], onDelete: Cascade)
}
`,
    });
    // The impact summary names the table in plain text (not code).
    const { stream } = await run(env(m), request('Doc', 'impact'));
    expect(stream.text).toContain('cascades to 1 table');
    const markdown = outsideCode(stream.text);
    expect(markdown).toContain('docs');
    expect(markdown).not.toMatch(/(^|[^\\])\]\(|https:\/\/|www\./);
  });
});

describe('history and followups', () => {
  it('reads request and response turns structurally', () => {
    expect(
      historyTurns([
        { prompt: 'users', command: 'explain' },
        { response: [{ value: { value: 'A' } }, { value: { value: 'B' } }] },
        null,
        42,
        { other: true },
      ]),
    ).toEqual([
      { role: 'user', text: '/explain users' },
      { role: 'assistant', text: 'AB' },
    ]);
  });

  it('suggests next steps from the previous reply', () => {
    const r = (command: string, entities: string[]): ChatResultLike => ({ metadata: { command, entities } });
    expect(chatFollowups(r('find', ['customers', 'orders']), shop)).toEqual([
      { prompt: 'customers', command: 'explain', label: 'Explain customers' },
      { prompt: 'customers, orders', command: 'diagram', label: 'Diagram these tables' },
    ]);
    expect(chatFollowups(r('explain', ['orders']), shop).map((f) => f.command)).toEqual(['diagram', 'sql']);
    expect(chatFollowups(r('explain-suggest', ['customers', 'orders']), shop)).toHaveLength(2);
    expect(chatFollowups(r('sql', ['orders']), shop)).toEqual([{ prompt: 'orders', command: 'explain', label: 'Explain orders' }]);
    expect(chatFollowups(r('diagram', ['orders', 'customers']), shop)).toHaveLength(1);
    expect(chatFollowups(r('impact', ['customers', 'orders']), shop).map((f) => f.command)).toEqual(['diagram', 'lint']);
    expect(chatFollowups(r('lint', ['orders']), shop).map((f) => `${f.command} ${f.prompt}`)).toEqual(['explain orders', 'impact orders']);
    expect(chatFollowups(r('ask', ['gone']), shop)).toEqual([]);
    expect(chatFollowups({}, shop)).toEqual([]);
    expect(chatFollowups(r('find', ['orders']), undefined)).toEqual([]);
  });
});
