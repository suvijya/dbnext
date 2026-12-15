/**
 * VS Code's MCP server registration (src/extension/mcpIntegration.ts) against a fake `vscode`
 * module: opt-in through `dbnext.mcp.registerInVSCode`, live reaction to the setting, and failures
 * reported instead of swallowed.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => import('./vscodeFake'));

import type * as vscode from 'vscode';
import { registerMcpIntegration } from '../../src/extension/mcpIntegration';
import * as fake from './vscodeFake';

interface Provider {
  onDidChangeMcpServerDefinitions?: (listener: () => void) => { dispose(): void };
  provideMcpServerDefinitions(token: unknown): fake.McpStdioServerDefinition[];
}

const context = { extensionUri: fake.Uri.file('/ext'), extension: { packageJSON: { version: '9.9.9' } } } as unknown as vscode.ExtensionContext;

/** Installs the MCP API in the fake and records what is registered. */
function installMcpApi() {
  const registered: { id: string; provider: Provider }[] = [];
  fake.lm.registerMcpServerDefinitionProvider = (id, provider) => {
    registered.push({ id, provider: provider as Provider });
    return new fake.Disposable(() => {});
  };
  return registered;
}

const disposeAll = (ds: { dispose(): void }[]) => ds.forEach((d) => d.dispose());

beforeEach(() => {
  fake.reset();
  fake.setFolders(['/work/shop']);
});

describe('MCP server definition provider', () => {
  it('lists no server unless dbnext.mcp.registerInVSCode is on: the language model tools already serve agent mode', () => {
    const registered = installMcpApi();
    const ds = registerMcpIntegration(context);
    expect(registered.map((r) => r.id)).toEqual(['dbnext.mcpServers']);
    expect(registered[0].provider.provideMcpServerDefinitions({})).toEqual([]);
    disposeAll(ds);
  });

  it('follows the setting as it changes', () => {
    const registered = installMcpApi();
    const ds = registerMcpIntegration(context);
    const provider = registered[0].provider;
    let changes = 0;
    provider.onDidChangeMcpServerDefinitions?.(() => changes++);

    fake.setSetting('dbnext.mcp.registerInVSCode', true);
    expect(changes).toBe(1);
    const [server] = provider.provideMcpServerDefinitions({});
    expect(server.label).toBe('DBNext');
    expect(server.args).toEqual(['/ext/dist/cli.js', 'mcp', '/work/shop']);
    expect(server.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' });
    expect(server.version).toBe('9.9.9');

    fake.setSetting('dbnext.statusBar', false); // unrelated
    expect(changes).toBe(1);

    fake.setSetting('dbnext.mcp.registerInVSCode', false);
    expect(changes).toBe(2);
    expect(provider.provideMcpServerDefinitions({})).toEqual([]);
    disposeAll(ds);
  });

  it('logs a registration failure and keeps the copy command', () => {
    fake.lm.registerMcpServerDefinitionProvider = () => {
      throw new Error('unknown provider shape');
    };
    const errors: string[] = [];
    const ds = registerMcpIntegration(context, { error: (message, e) => errors.push(`${message}: ${(e as Error).message}`) });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/Could not register the DBNext MCP server.*unknown provider shape/);
    expect(fake.state.commands.has('dbnext.copyMcpConfig')).toBe(true);
    disposeAll(ds);
  });

  it('falls back to the console when no log is given', () => {
    fake.lm.registerMcpServerDefinitionProvider = () => {
      throw new Error('boom');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      disposeAll(registerMcpIntegration(context));
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('registers only the copy command on VS Code versions without the MCP API', () => {
    const ds = registerMcpIntegration(context);
    expect(ds).toHaveLength(1);
    expect(fake.state.commands.has('dbnext.copyMcpConfig')).toBe(true);
    disposeAll(ds);
  });

  it('declares the setting off by default', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
    const setting = pkg.contributes.configuration.properties['dbnext.mcp.registerInVSCode'];
    expect(setting.type).toBe('boolean');
    expect(setting.default).toBe(false);
    expect(setting.markdownDescription).toMatch(/Copy MCP Server Config/);
    expect(pkg.contributes.mcpServerDefinitionProviders.map((p: { id: string }) => p.id)).toEqual(['dbnext.mcpServers']);
  });
});

describe('command palette when clauses', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
  const palette = new Map<string, string>(pkg.contributes.menus.commandPalette.map((m: { command: string; when: string }) => [m.command, m.when]));
  const extensionSource = ['controller.ts', 'gitRef.ts'].map((f) => readFileSync(join(__dirname, '..', '..', 'src', 'extension', f), 'utf8')).join('\n');

  it('gate git features on the extension host and workspace trust, not on the UI being a browser', () => {
    for (const command of ['dbnext.showHistory', 'dbnext.compareWithRef']) expect(palette.get(command)).toBe('dbnext.gitAvailable && isWorkspaceTrusted');
  });

  it('keep the diff commands after any comparison, including a live database one', () => {
    for (const command of ['dbnext.copyDiffMarkdown', 'dbnext.generateMigrationSql']) {
      expect(palette.get(command)).toBe('dbnext.hasSchemaDiff || dbnext.gitAvailable && isWorkspaceTrusted');
    }
  });

  it('show Node-host-only commands only there', () => {
    expect(palette.get('dbnext.copyMcpConfig')).toBe('dbnext.nodeHost');
    expect(palette.get('dbnext.diffWithLiveDatabase')).toBe('config.dbnext.liveDatabase.enabled && dbnext.nodeHost');
  });

  it('use no isWeb, and only context keys the extension sets', () => {
    for (const when of palette.values()) {
      expect(when).not.toMatch(/isWeb/);
      for (const key of when.match(/(?<!config\.)\bdbnext\.[A-Za-z]+\b/g) ?? []) expect(extensionSource).toContain(`'${key}'`);
    }
  });
});
