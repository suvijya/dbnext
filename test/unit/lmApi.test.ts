import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import { SCHEMA_TOOL_NAMES, runSchemaTool } from '../../src/core/aiTools';
import { CODEGEN_TARGET_IDS } from '../../src/core/codegen';
import type { RuleId, RuleLevel } from '../../src/core/lint';
import { PARTICIPANT_ID } from '../../src/extension/chatParticipant';
import { chatApi, languageModelErrorCode, toolApi, type ChatRequestHandlerLike, type LanguageModelToolLike } from '../../src/extension/lmApi';
import { registerSchemaTools, schemaTool } from '../../src/extension/lmTools';
import { modelOf, shopModel } from './aiFixtures';

const shop = shopModel();

class FakeTextPart {
  constructor(readonly value: string) {}
}
class FakeToolResult {
  constructor(readonly content: unknown[]) {}
}

const noToken = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as unknown as vscode.CancellationToken;
const cancelled = { ...noToken, isCancellationRequested: true } as unknown as vscode.CancellationToken;

describe('feature detection', () => {
  it('reports nothing on VS Code versions without the chat and tool APIs', () => {
    for (const ns of [undefined, null, 42, {}, { chat: {} }, { chat: { createChatParticipant: () => undefined } }, { lm: { selectChatModels() {} } }]) {
      expect(chatApi(ns)).toBeUndefined();
      expect(toolApi(ns)).toBeUndefined();
    }
    // 1.90-1.94: chat participants and language models, but no tools.
    const older = { chat: { createChatParticipant: () => ({}) }, LanguageModelChatMessage: { User: () => ({}), Assistant: () => ({}) }, lm: {} };
    expect(chatApi(older)).toBeDefined();
    expect(toolApi(older)).toBeUndefined();
  });

  it('calls the real API objects with their own `this`', () => {
    const created: unknown[] = [];
    const ns = {
      chat: {
        marker: 'chat',
        createChatParticipant(this: { marker: string }, id: string, handler: unknown) {
          created.push([this.marker, id, handler]);
          return { id, dispose() {} };
        },
      },
      LanguageModelChatMessage: {
        User: (content: string) => ({ role: 1, name: undefined, content }),
        Assistant: (content: string) => ({ role: 2, name: undefined, content }),
      },
    };
    const api = chatApi(ns)!;
    const handler: ChatRequestHandlerLike = () => undefined;
    expect(api.createChatParticipant('dbnext.chat', handler).id).toBe('dbnext.chat');
    expect(created).toEqual([['chat', 'dbnext.chat', handler]]);
    expect(api.userMessage('hi')).toEqual({ role: 1, name: undefined, content: 'hi' });
    expect(api.assistantMessage('yo')).toEqual({ role: 2, name: undefined, content: 'yo' });
  });

  it('builds tool results from the runtime classes', () => {
    const registered: [string, LanguageModelToolLike][] = [];
    const ns = {
      lm: { registerTool: (name: string, tool: LanguageModelToolLike) => (registered.push([name, tool]), { dispose() {} }) },
      LanguageModelToolResult: FakeToolResult,
      LanguageModelTextPart: FakeTextPart,
    };
    const api = toolApi(ns)!;
    const result = api.textResult('hello');
    expect(result).toBeInstanceOf(FakeToolResult);
    expect(result.content).toEqual([new FakeTextPart('hello')]);
    const tool: LanguageModelToolLike = { invoke: () => undefined };
    api.registerTool('x', tool);
    expect(registered).toEqual([['x', tool]]);
  });

  it('reads language model error codes structurally', () => {
    expect(languageModelErrorCode(Object.assign(new Error('x'), { code: 'Blocked' }))).toBe('Blocked');
    expect(languageModelErrorCode(new Error('x'))).toBeUndefined();
    expect(languageModelErrorCode({ code: 'Blocked' })).toBeUndefined();
  });
});

describe('language model tools', () => {
  const env = { schema: () => shop, status: () => 'ready' as const, notes: () => undefined };
  const api = { textResult: (text: string) => new FakeToolResult([new FakeTextPart(text)]) };

  it('returns the core tool output as a text part', async () => {
    const tool = schemaTool('dbnext_describeTable', api, env);
    const input = { tables: ['orders'] };
    const result = (await tool.invoke({ input, toolInvocationToken: undefined }, noToken)) as FakeToolResult;
    expect(result.content).toEqual([new FakeTextPart(runSchemaTool('dbnext_describeTable', shop, input))]);
    expect(await tool.prepareInvocation?.({ input }, noToken)).toEqual({ invocationMessage: 'Describing orders' });
    expect(await tool.invoke({ input, toolInvocationToken: undefined }, cancelled)).toBeUndefined();
  });

  it('passes the configured Schema Doctor rule levels to dbnext_lintSchema', async () => {
    const m = modelOf({ 'db/schema.sql': 'CREATE TABLE logs (message text);' });
    const run = async (rules?: Partial<Record<RuleId, RuleLevel>>) => {
      const tool = schemaTool('dbnext_lintSchema', api, { ...env, schema: () => m, lintRules: () => rules });
      return ((await tool.invoke({ input: {}, toolInvocationToken: undefined }, noToken)) as FakeToolResult).content[0] as FakeTextPart;
    };
    expect(await run()).toEqual(new FakeTextPart(runSchemaTool('dbnext_lintSchema', m, {})));
    expect((await run()).value).toContain('no-primary-key');
    expect((await run({ 'no-primary-key': 'off' })).value).toBe('Schema Doctor: no problems.');
  });

  it('registers every tool and keeps going when one fails', () => {
    const names: string[] = [];
    const errors: string[] = [];
    const disposables = registerSchemaTools(
      {
        textResult: api.textResult,
        registerTool: (name) => {
          if (name === 'dbnext_searchSchema') throw new Error('not declared');
          names.push(name);
          return { dispose() {} };
        },
      },
      env,
      (name) => errors.push(name),
    );
    expect(names).toEqual(SCHEMA_TOOL_NAMES.filter((n) => n !== 'dbnext_searchSchema'));
    expect(names).toHaveLength(9);
    expect(errors).toEqual(['dbnext_searchSchema']);
    expect(disposables).toHaveLength(9);
  });
});

describe('package.json contributions', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));

  it('keeps the supported VS Code range: the chat APIs are feature-detected', () => {
    expect(pkg.engines.vscode).toBe('^1.80.0');
    expect(pkg.devDependencies['@types/vscode']).toBe('1.80.0');
  });

  it('declares the @dbnext participant and its commands', () => {
    const [participant] = pkg.contributes.chatParticipants;
    expect(participant).toMatchObject({ id: PARTICIPANT_ID, name: 'dbnext', fullName: 'DBNext', isSticky: false });
    expect(participant.description).toBeTruthy();
    expect(participant.commands.map((c: { name: string }) => c.name)).toEqual(['sql', 'explain', 'diagram', 'find', 'impact', 'lint']);
    for (const c of participant.commands) expect(c.description).toBeTruthy();
  });

  it('declares every language model tool with a schema the code accepts', () => {
    const tools = pkg.contributes.languageModelTools as {
      name: string;
      displayName: string;
      toolReferenceName: string;
      canBeReferencedInPrompt: boolean;
      userDescription: string;
      modelDescription: string;
      inputSchema: { type: string; properties: Record<string, unknown>; required?: string[] };
    }[];
    expect(tools.map((t) => t.name)).toEqual([...SCHEMA_TOOL_NAMES]);
    const target = tools.find((t) => t.name === 'dbnext_generateCode')!.inputSchema.properties.target as { enum: string[] };
    expect(target.enum).toEqual([...CODEGEN_TARGET_IDS]);
    expect(new Set(tools.map((t) => t.toolReferenceName)).size).toBe(tools.length);
    for (const t of tools) {
      expect(t.name).toMatch(/^[\w-]+$/);
      expect(t.toolReferenceName).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
      expect(t.canBeReferencedInPrompt).toBe(true);
      expect(t.displayName && t.userDescription).toBeTruthy();
      expect(t.modelDescription.length).toBeGreaterThan(150);
      expect(t.inputSchema.type).toBe('object');
      for (const r of t.inputSchema.required ?? []) expect(Object.keys(t.inputSchema.properties)).toContain(r);
    }
  });
});
