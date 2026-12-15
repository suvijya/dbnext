import * as vscode from 'vscode';
import { CODEGEN_TARGETS, type CodegenTarget } from '../core/codegen';
import type { SchemaModel } from '../core/model';

/**
 * `DBNext: Generate Code from Schema…`: picks a target technology and opens the generated code in
 * a new untitled editor. Never writes files and needs no file system access, so it works in the web
 * build and in untrusted workspaces. `entityIds` restricts the output (visible tables of the map).
 */
export async function generateCodeCommand(model: SchemaModel | undefined, entityIds?: readonly string[]): Promise<void> {
  if (!model?.entities.length) {
    void vscode.window.showInformationMessage('DBNext: no database schema has been found in this workspace yet.');
    return;
  }
  const known = new Set(model.entities.map((e) => e.id));
  const ids = entityIds?.filter((id) => known.has(id));
  const subset = ids?.length && ids.length < model.entities.length ? ids : undefined;
  const items = CODEGEN_TARGETS.map((target) => ({ label: target.label, description: target.fileName, detail: target.description, target }));
  const n = subset?.length ?? model.entities.length;
  const pick = await vscode.window.showQuickPick(items, {
    title: `DBNext: generate code for ${n} ${n === 1 ? 'entity' : 'entities'}${subset ? ' (visible tables)' : ''}`,
    placeHolder: 'Target technology (the generated code maps the same tables and columns)',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!pick) return;
  await openGenerated(pick.target, model, subset);
}

async function openGenerated(target: CodegenTarget, model: SchemaModel, entityIds: readonly string[] | undefined): Promise<void> {
  try {
    const content = target.generate(model, entityIds ? { entityIds } : {});
    // Without the language's extension (e.g. Prisma) an unknown id would fail: fall back to plain text.
    const languages = await vscode.languages.getLanguages();
    const language = languages.includes(target.language) ? target.language : 'plaintext';
    const doc = await vscode.workspace.openTextDocument({ language, content });
    await vscode.window.showTextDocument(doc, { preview: false });
  } catch (e) {
    void vscode.window.showErrorMessage(`DBNext: could not generate ${target.label} code (${e instanceof Error ? e.message : String(e)}).`);
  }
}
