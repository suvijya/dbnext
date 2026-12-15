// Build script for DBNext.
// Produces three bundles:
//   dist/extension.js      – extension host (Node, desktop VS Code)
//   dist/web/extension.js  – extension host (browser, vscode.dev / github.dev)
//   dist/webview/main.js   – ER diagram UI running inside the webview (+ main.css)
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const shared = {
  bundle: true,
  minify: production,
  sourcemap: production ? false : 'linked',
  legalComments: 'none',
  logLevel: 'info',
  define: { 'process.env.NODE_ENV': JSON.stringify(production ? 'production' : 'development') },
};

// Desktop-only live database drivers (pg, mysql2) must never reach the browser bundle: swap in a stub.
const liveDbStub = {
  name: 'live-db-stub',
  setup(build) {
    build.onResolve({ filter: /[\\/]liveDb$/ }, () => ({ path: new URL('./src/extension/liveDbWeb.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1') }));
  },
};

// The MCP server integration starts a local Node process: the browser bundle gets a stub that explains why it is unavailable.
const mcpStub = {
  name: 'mcp-stub',
  setup(build) {
    build.onResolve({ filter: /[\\/]mcpIntegration$/ }, () => ({ path: new URL('./src/extension/mcpIntegrationWeb.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1') }));
  },
};

// Git and local processes need a Node extension host (desktop, or a remote window even in a browser): the browser bundle answers "no".
const hostEnvStub = {
  name: 'host-env-stub',
  setup(build) {
    build.onResolve({ filter: /[\\/]hostEnv$/ }, () => ({ path: new URL('./src/extension/hostEnvWeb.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1') }));
  },
};

const builds = [
  {
    ...shared,
    entryPoints: ['src/extension/extension.ts'],
    outfile: 'dist/extension.js',
    platform: 'node',
    format: 'cjs',
    target: 'node16',
    external: ['vscode', 'pg-native'],
  },
  {
    ...shared,
    entryPoints: ['src/extension/extension.ts'],
    outfile: 'dist/web/extension.js',
    platform: 'browser',
    format: 'cjs',
    target: 'es2022',
    external: ['vscode'],
    mainFields: ['browser', 'module', 'main'],
    plugins: [liveDbStub, mcpStub, hostEnvStub],
  },
  {
    ...shared,
    entryPoints: ['src/webview/main.ts'],
    outfile: 'dist/webview/main.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    loader: { '.css': 'css' },
  },
];

// CLI (Node): dist/cli.js, run through the package.json "bin" entry. Never loaded by the extension.
builds.push({
  ...shared,
  entryPoints: ['src/cli/cli.ts'],
  outfile: 'dist/cli.js',
  platform: 'node',
  format: 'cjs',
  target: 'node16',
  banner: { js: '#!/usr/bin/env node' },
});

if (watch) {
  const contexts = await Promise.all(builds.map((b) => esbuild.context(b)));
  await Promise.all(contexts.map((c) => c.watch()));
  console.log('[dbnext] watching for changes…');
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
