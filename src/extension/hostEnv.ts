/**
 * Where this bundle runs. A Node.js extension host (desktop VS Code, and remote windows such as SSH,
 * WSL, dev containers, Codespaces or tunnels, even when their UI is a browser) can run git and local
 * processes; the browser extension host (vscode.dev, github.dev) cannot. Gate such features on this,
 * not on `env.uiKind`, which only describes the UI. The web bundle swaps this module for
 * hostEnvWeb.ts (see esbuild.mjs).
 */
export function nodeExtensionHost(): boolean {
  return true;
}
