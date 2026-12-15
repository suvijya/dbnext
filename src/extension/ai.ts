/**
 * Wires DBNext into VS Code's AI chat: the `@dbnext` chat participant and the language model
 * tools. Both APIs are newer than DBNext's minimum VS Code version, so they are feature-detected
 * (see lmApi.ts); when they are missing, or registration fails, nothing is registered and the
 * rest of the extension is unaffected. Works in the web build and in untrusted workspaces: it
 * only reads the in-memory schema model.
 */

import * as vscode from 'vscode';
import { sanitizeRuleLevels, type RuleId, type RuleLevel } from '../core/lint';
import type { SchemaModel, SourceRef } from '../core/model';
import type { Notes } from '../core/notes';
import type { MapStatus } from '../core/protocol';
import { PARTICIPANT_ID, chatFollowups, createChatHandler, type ChatEnv } from './chatParticipant';
import { chatApi, toolApi } from './lmApi';
import { registerSchemaTools } from './lmTools';

export interface AiHost {
  schema(): SchemaModel | undefined;
  status(): MapStatus;
  notes(): Notes | undefined;
  /** Maps a model path (workspace-relative) to a URI, like the controller's `resolveFile`. */
  resolveFile(file: string): vscode.Uri | undefined;
  readonly extensionUri: vscode.Uri;
  error(message: string, error?: unknown): void;
}

/** `dbnext.lint.rules`, read when a tool or `/lint` runs so setting changes apply at once (as in Schema Doctor). */
function lintRules(): Partial<Record<RuleId, RuleLevel>> {
  return sanitizeRuleLevels(vscode.workspace.getConfiguration('dbnext.lint').get('rules'));
}

/** Registers the chat participant and the tools when this VS Code supports them. */
export function registerChatFeatures(host: AiHost): vscode.Disposable {
  const disposables: vscode.Disposable[] = [];
  const chat = chatApi(vscode);
  if (chat) {
    const env: ChatEnv = {
      schema: () => host.schema(),
      status: () => host.status(),
      notes: () => host.notes(),
      lintRules,
      location: (ref: SourceRef) => {
        const uri = host.resolveFile(ref.file);
        return uri ? new vscode.Location(uri, new vscode.Position(Math.max(0, Math.floor(ref.line) || 0), 0)) : undefined;
      },
      userMessage: (text) => chat.userMessage(text),
      assistantMessage: (text) => chat.assistantMessage(text),
    };
    try {
      const participant = chat.createChatParticipant(PARTICIPANT_ID, createChatHandler(env));
      participant.iconPath = vscode.Uri.joinPath(host.extensionUri, 'media', 'icon.png');
      participant.followupProvider = { provideFollowups: (result) => chatFollowups(result, host.schema()) };
      disposables.push(participant);
    } catch (e) {
      host.error('Could not register the @dbnext chat participant', e);
    }
  }
  const tools = toolApi(vscode);
  if (tools) {
    disposables.push(...registerSchemaTools(tools, { schema: () => host.schema(), status: () => host.status(), notes: () => host.notes(), lintRules }, (name, e) => host.error(`Could not register the language model tool ${name}`, e)));
  }
  return new vscode.Disposable(() => {
    for (const d of disposables.splice(0)) d.dispose();
  });
}
