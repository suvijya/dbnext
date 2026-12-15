/**
 * Where the webview runs. Inside VS Code it talks to the extension host. In the standalone page
 * written by "Export Interactive HTML" (src/core/htmlExport.ts) a small shim plays the host and marks
 * <html> with `dbnext-standalone` before this bundle loads; there, controls that need VS Code carry
 * the `host-only` class (hidden by the page's CSS) and notes are shown read-only.
 */
export const standalone = document.documentElement.classList.contains('dbnext-standalone');
