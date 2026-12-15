/**
 * Language model tools (VS Code 1.95+): lets agent mode and `#`-references in any chat read the
 * schema DBNext found. The tools only read the in-memory model (no files, no network), so they
 * need no confirmation. Names, descriptions and input schemas are declared in package.json
 * (`contributes.languageModelTools`); the logic lives in core/aiTools.ts.
 */

import type * as vscode from 'vscode';
import { SCHEMA_TOOL_NAMES, runSchemaTool, toolInvocationMessage, type SchemaToolName } from '../core/aiTools';
import type { RuleId, RuleLevel } from '../core/lint';
import type { SchemaModel } from '../core/model';
import type { Notes } from '../core/notes';
import type { MapStatus } from '../core/protocol';
import type { LanguageModelToolLike, ToolApi } from './lmApi';

export interface ToolEnv {
  schema(): SchemaModel | undefined;
  status(): MapStatus;
  notes(): Notes | undefined;
  /** Schema Doctor rule levels (`dbnext.lint.rules`) for `dbnext_lintSchema`; the defaults when absent. */
  lintRules?(): Partial<Record<RuleId, RuleLevel>> | undefined;
}

/** The tool object registered for `name`. */
export function schemaTool(name: SchemaToolName, api: Pick<ToolApi, 'textResult'>, env: ToolEnv): LanguageModelToolLike {
  return {
    prepareInvocation: (options) => ({ invocationMessage: toolInvocationMessage(name, options.input) }),
    invoke: (options, token) => {
      if (token.isCancellationRequested) return undefined;
      return api.textResult(runSchemaTool(name, env.schema(), options.input, { notes: env.notes(), status: env.status(), lintRules: env.lintRules?.() }));
    },
  };
}

/**
 * Registers every DBNext tool; the caller disposes the returned registrations. A tool that fails
 * to register is reported and skipped, so the others still work.
 */
export function registerSchemaTools(api: ToolApi, env: ToolEnv, onError: (name: string, error: unknown) => void = () => undefined): vscode.Disposable[] {
  const out: vscode.Disposable[] = [];
  for (const name of SCHEMA_TOOL_NAMES) {
    try {
      out.push(api.registerTool(name, schemaTool(name, api, env)));
    } catch (e) {
      onError(name, e);
    }
  }
  return out;
}
