import { describe, expect, it } from 'vitest';
import { mcpClientConfig, shellQuote } from '../../src/core/mcpConfig';

const win = { cliPath: 'C:\\Users\\me\\.vscode\\extensions\\suvijya.dbnext-0.2.1\\dist\\cli.js', folder: 'C:\\code\\shop', posix: false };
const mac = { cliPath: '/Users/me/.vscode/extensions/suvijya.dbnext-0.2.1/dist/cli.js', folder: '/Users/me/code/shop', posix: true };

describe('MCP client config snippets', () => {
  it('builds the Claude Code command with quoted paths', () => {
    expect(mcpClientConfig('claude', win)).toBe(`claude mcp add dbnext -- node "${win.cliPath}" mcp "C:\\code\\shop"`);
    expect(mcpClientConfig('claude', mac)).toBe(`claude mcp add dbnext -- node "${mac.cliPath}" mcp "/Users/me/code/shop"`);
  });

  it('builds the generic mcpServers block', () => {
    expect(JSON.parse(mcpClientConfig('json', win))).toEqual({ mcpServers: { dbnext: { command: 'node', args: [win.cliPath, 'mcp', win.folder] } } });
  });

  it('builds the .vscode/mcp.json servers block with a folder variable', () => {
    expect(JSON.parse(mcpClientConfig('vscode', { ...mac, folderVariable: '${workspaceFolder}' }))).toEqual({
      servers: { dbnext: { type: 'stdio', command: 'node', args: [mac.cliPath, 'mcp', '${workspaceFolder}'] } },
    });
    expect(JSON.parse(mcpClientConfig('vscode', mac)).servers.dbnext.args[2]).toBe(mac.folder);
  });

  it('single-quotes POSIX paths that a shell would expand inside double quotes', () => {
    expect(shellQuote('/a b/c', true)).toBe('"/a b/c"');
    expect(shellQuote('/home/$USER/x', true)).toBe("'/home/$USER/x'");
    expect(shellQuote("/it's/$x", true)).toBe("'/it'\\''s/$x'");
    expect(shellQuote('C:\\a b', false)).toBe('"C:\\a b"');
  });
});
