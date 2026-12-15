/**
 * Minimal structural declarations of the VS Code Chat and Language Model APIs DBNext uses, plus
 * runtime feature detection.
 *
 * DBNext is built against @types/vscode 1.80 and supports VS Code 1.80+, but chat participants
 * (1.90+), `ChatRequest.model` (1.95+) and language model tools (1.95+) are newer. Instead of
 * raising the engine version, the APIs are looked up at runtime on the real `vscode` namespace
 * object and described here with the narrow shapes DBNext needs (matching the stable
 * `vscode.d.ts` declarations), so nothing untyped leaks into the rest of the code. On older
 * VS Code the getters return `undefined` and the chat features silently stay off.
 *
 * Only `import type` from 'vscode': the namespace object is passed in, which keeps this module
 * (and the handlers built on it) testable without VS Code.
 */

import type * as vscode from 'vscode';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Language models
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** `vscode.LanguageModelChatMessage` (opaque to DBNext: built by {@link ChatApi.userMessage}). */
export interface LanguageModelChatMessageLike {
  readonly role: number;
  readonly name: string | undefined;
}

/** `vscode.LanguageModelChatResponse`: only the text stream is used. */
export interface LanguageModelChatResponseLike {
  readonly text: AsyncIterable<string>;
}

/** `vscode.LanguageModelChat`: the chat model the user selected in the chat view. */
export interface LanguageModelChatLike {
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  readonly family: string;
  readonly maxInputTokens: number;
  sendRequest(
    messages: LanguageModelChatMessageLike[],
    options?: { readonly justification?: string },
    token?: vscode.CancellationToken,
  ): Thenable<LanguageModelChatResponseLike>;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Chat participants
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** `vscode.ChatPromptReference` (#file and similar references attached to the request). */
export interface ChatPromptReferenceLike {
  readonly id: string;
  readonly value: unknown;
  readonly modelDescription?: string;
}

/** `vscode.ChatRequest`. */
export interface ChatRequestLike {
  readonly prompt: string;
  readonly command: string | undefined;
  readonly references: readonly ChatPromptReferenceLike[];
  /** The chat model selected in the chat view. Missing before VS Code 1.95. */
  readonly model?: LanguageModelChatLike;
}

/** `vscode.ChatResult`. */
export interface ChatResultLike {
  errorDetails?: { message: string };
  readonly metadata?: { readonly [key: string]: unknown };
}

/** `vscode.ChatContext`: history items are `ChatRequestTurn` / `ChatResponseTurn`, told apart structurally. */
export interface ChatContextLike {
  readonly history: readonly unknown[];
}

/** `vscode.ChatResponseStream` (the subset DBNext uses). */
export interface ChatResponseStreamLike {
  markdown(value: string | vscode.MarkdownString): void;
  anchor(value: vscode.Uri | vscode.Location, title?: string): void;
  button(command: vscode.Command): void;
  progress(value: string): void;
  reference(value: vscode.Uri | vscode.Location, iconPath?: vscode.Uri | vscode.ThemeIcon): void;
}

/** `vscode.ChatRequestHandler`. */
export type ChatRequestHandlerLike = (
  request: ChatRequestLike,
  context: ChatContextLike,
  stream: ChatResponseStreamLike,
  token: vscode.CancellationToken,
) => vscode.ProviderResult<ChatResultLike | void>;

/** `vscode.ChatFollowup`. */
export interface ChatFollowupLike {
  prompt: string;
  label?: string;
  command?: string;
}

/** `vscode.ChatFollowupProvider`. */
export interface ChatFollowupProviderLike {
  provideFollowups(result: ChatResultLike, context: ChatContextLike, token: vscode.CancellationToken): vscode.ProviderResult<ChatFollowupLike[]>;
}

/** `vscode.ChatParticipant`. */
export interface ChatParticipantLike {
  readonly id: string;
  iconPath?: vscode.Uri | vscode.ThemeIcon;
  followupProvider?: ChatFollowupProviderLike;
  dispose(): void;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Language model tools
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** `vscode.LanguageModelToolInvocationOptions<T>`: the input comes from a model and is validated by the tool. */
export interface LanguageModelToolInvocationOptionsLike {
  readonly input: unknown;
  readonly toolInvocationToken: unknown;
}

/** `vscode.LanguageModelToolInvocationPrepareOptions<T>`. */
export interface LanguageModelToolInvocationPrepareOptionsLike {
  readonly input: unknown;
}

/** `vscode.PreparedToolInvocation`. No confirmation: every DBNext tool is read-only and local. */
export interface PreparedToolInvocationLike {
  invocationMessage?: string;
}

/** `vscode.LanguageModelToolResult` (opaque to DBNext: built by {@link ToolApi.textResult}). */
export interface LanguageModelToolResultLike {
  readonly content: readonly unknown[];
}

/** `vscode.LanguageModelTool<T>`. */
export interface LanguageModelToolLike {
  invoke(options: LanguageModelToolInvocationOptionsLike, token: vscode.CancellationToken): vscode.ProviderResult<LanguageModelToolResultLike>;
  prepareInvocation?(options: LanguageModelToolInvocationPrepareOptionsLike, token: vscode.CancellationToken): vscode.ProviderResult<PreparedToolInvocationLike>;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Feature detection
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Shape of the optional parts of the `vscode` namespace, all unknown until checked. */
interface OptionalApi {
  readonly chat?: { readonly createChatParticipant?: unknown };
  readonly lm?: { readonly registerTool?: unknown };
  readonly LanguageModelChatMessage?: { readonly User?: unknown; readonly Assistant?: unknown };
  readonly LanguageModelToolResult?: unknown;
  readonly LanguageModelTextPart?: unknown;
}

export interface ChatApi {
  createChatParticipant(id: string, handler: ChatRequestHandlerLike): ChatParticipantLike;
  userMessage(text: string): LanguageModelChatMessageLike;
  assistantMessage(text: string): LanguageModelChatMessageLike;
}

export interface ToolApi {
  registerTool(name: string, tool: LanguageModelToolLike): vscode.Disposable;
  textResult(text: string): LanguageModelToolResultLike;
}

function optional(ns: unknown): OptionalApi | undefined {
  return ns && typeof ns === 'object' ? (ns as OptionalApi) : undefined;
}

/**
 * The chat participant API (`vscode.chat.createChatParticipant`, VS Code 1.90+) and the message
 * factories, or `undefined` when this VS Code does not have them.
 */
export function chatApi(ns: unknown): ChatApi | undefined {
  const api = optional(ns);
  const chat = api?.chat;
  const create = chat?.createChatParticipant;
  const message = api?.LanguageModelChatMessage;
  const user = message?.User;
  const assistant = message?.Assistant;
  if (typeof create !== 'function' || typeof user !== 'function' || typeof assistant !== 'function') return undefined;
  return {
    createChatParticipant: (id, handler) => create.call(chat, id, handler) as ChatParticipantLike,
    userMessage: (text) => user.call(message, text) as LanguageModelChatMessageLike,
    assistantMessage: (text) => assistant.call(message, text) as LanguageModelChatMessageLike,
  };
}

/**
 * The language model tool API (`vscode.lm.registerTool` and the result classes, VS Code 1.95+),
 * or `undefined` when this VS Code does not have it.
 */
export function toolApi(ns: unknown): ToolApi | undefined {
  const api = optional(ns);
  const lm = api?.lm;
  const register = lm?.registerTool;
  const Result = api?.LanguageModelToolResult;
  const TextPart = api?.LanguageModelTextPart;
  if (typeof register !== 'function' || typeof Result !== 'function' || typeof TextPart !== 'function') return undefined;
  const ResultClass = Result as new (content: unknown[]) => LanguageModelToolResultLike;
  const TextPartClass = TextPart as new (value: string) => unknown;
  return {
    registerTool: (name, tool) => register.call(lm, name, tool) as vscode.Disposable,
    textResult: (text) => new ResultClass([new TextPartClass(text)]),
  };
}

/** `LanguageModelError.code` values (`NoPermissions`, `Blocked`, `NotFound`…), read structurally. */
export function languageModelErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code ? code : undefined;
}
