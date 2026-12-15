import { describe, expect, it } from 'vitest';
import { mcpClientConfig, shellQuote } from '../../src/core/mcpConfig';

const win = { cliPath: 'C:\\Users\\me\\.vscode\\extensions\\suvijya.dbnext-0.2.1\\dist\\cli.js', folder: 'C:\\code\\shop', posix: false };
const mac = { cliPath: '/Users/me/.vscode/extensions/suvijya.dbnext-0.2.1/dist/cli.js', folder: '/Users/me/code/shop', posix: true };

describe('MCP client config snippets', () => {
  it('builds the Claude Code command with quoted paths', () => {
    expect(mcpClientConfig('claude', win)).toBe(`claude mcp add dbnext -- node '${win.cliPath}' mcp 'C:\\code\\shop'`);
    expect(mcpClientConfig('claude', mac)).toBe(`claude mcp add dbnext -- node "${mac.cliPath}" mcp "/Users/me/code/shop"`);
  });

  it('builds the generic mcpServers block', () => {
    expect(JSON.parse(mcpClientConfig('json', win) as string)).toEqual({ mcpServers: { dbnext: { command: 'node', args: [win.cliPath, 'mcp', win.folder] } } });
  });

  it('builds the .vscode/mcp.json servers block with a folder variable', () => {
    expect(JSON.parse(mcpClientConfig('vscode', { ...mac, folderVariable: '${workspaceFolder}' }) as string)).toEqual({
      servers: { dbnext: { type: 'stdio', command: 'node', args: [mac.cliPath, 'mcp', '${workspaceFolder}'] } },
    });
    expect(JSON.parse(mcpClientConfig('vscode', mac) as string).servers.dbnext.args[2]).toBe(mac.folder);
  });

  it('single-quotes POSIX paths that a shell would expand inside double quotes', () => {
    expect(shellQuote('/a b/c', true)).toBe('"/a b/c"');
    expect(shellQuote('/home/$USER/x', true)).toBe("'/home/$USER/x'");
    expect(shellQuote("/it's/$x", true)).toBe("'/it'\\''s/$x'");
    for (const special of ['$(id)', '`id`', 'a\\b', 'say "hi"', 'wow!']) {
      const quoted = shellQuote(`/src/${special}`, true) as string;
      expect(quoted.startsWith("'") && quoted.endsWith("'"), special).toBe(true);
    }
  });

  it('writes PowerShell single-quoted paths on Windows: no $(…), $var or backtick expansion', () => {
    expect(shellQuote('C:\\a b', false)).toBe("'C:\\a b'");
    expect(shellQuote('C:\\src\\$(Write-Output INJECTED)', false)).toBe("'C:\\src\\$(Write-Output INJECTED)'");
    expect(shellQuote('C:\\src\\$env:USERNAME `whoami`', false)).toBe("'C:\\src\\$env:USERNAME `whoami`'");
    // ' and the typographic single quotes PowerShell also accepts are doubled inside '…'.
    expect(shellQuote("C:\\it's", false)).toBe("'C:\\it''s'");
    expect(shellQuote('C:\\a\u2019;calc;\u2018b', false)).toBe("'C:\\a\u2019\u2019;calc;\u2018\u2018b'");
    expect(mcpClientConfig('claude', { ...win, folder: 'C:\\src\\$(Write-Output INJECTED)' })).toBe(
      `claude mcp add dbnext -- node '${win.cliPath}' mcp 'C:\\src\\$(Write-Output INJECTED)'`,
    );
  });

  it('refuses paths that cannot be pasted safely: no command, the JSON config instead', () => {
    // cmd.exe would expand %VAR% and run & | ^ even in a command meant for PowerShell.
    for (const folder of ['C:\\src\\100%USERNAME%', 'C:\\R&D\\app', 'C:\\a^b', 'C:\\a\nb', 'C:\\a\rcalc']) {
      expect(shellQuote(folder, false), JSON.stringify(folder)).toBeUndefined();
      expect(mcpClientConfig('claude', { ...win, folder })).toBeUndefined();
      expect(JSON.parse(mcpClientConfig('json', { ...win, folder }) as string).mcpServers.dbnext.args[2]).toBe(folder);
    }
    expect(mcpClientConfig('claude', { ...win, cliPath: 'C:\\Users\\R&D\\cli.js' })).toBeUndefined();
    // A line feed would run the line as soon as it is pasted; ESC could rewrite the terminal.
    for (const folder of ['/home/me/a\nrm -rf ~', '/home/me/\u001b]52;c;eA==\u0007', '/home/me/a\u009bb']) {
      expect(shellQuote(folder, true)).toBeUndefined();
      expect(mcpClientConfig('claude', { ...mac, folder })).toBeUndefined();
    }
    // % and & are harmless in POSIX shells inside quotes.
    expect(shellQuote('/src/100%/R&D', true)).toBe('"/src/100%/R&D"');
  });

  it('JSON-escapes every path in the JSON variants', () => {
    for (const folder of ['C:\\src\\"quoted"', '/home/me/it\'s "x" \\ $(id)', '/a\nb\u001b[2K', '/emoji/\u{1f600}']) {
      const json = mcpClientConfig('json', { ...mac, folder }) as string;
      expect(JSON.parse(json).mcpServers.dbnext.args).toEqual([mac.cliPath, 'mcp', folder]);
      expect(json).not.toMatch(/[\u0000-\u001f](?<!\n)/);
      const vscode = mcpClientConfig('vscode', { ...mac, folder }) as string;
      expect(JSON.parse(vscode).servers.dbnext.args[2]).toBe(folder);
    }
  });
});
