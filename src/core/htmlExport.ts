/**
 * "Export Interactive HTML": one self-contained page with the full DB Map (pan / zoom / search /
 * filters / focus mode / side panel / minimap) that works offline in any browser, from `file://`, on
 * GitHub Pages or attached to a wiki page or pull request.
 *
 * The page inlines the same webview bundle VS Code runs (dist/webview/main.js + main.css). That bundle
 * talks to VS Code through `acquireVsCodeApi()`, so the page defines a small shim before it runs that
 * plays the extension host: it answers `ready` with the `status` and `model` messages, keeps the UI
 * state in localStorage, opens "Go to definition" as a link to the repository when a source link base
 * is given, copies the Mermaid / DBML / PlantUML text precomputed here, and downloads SVG / PNG
 * exports. Everything that needs VS Code (rescan, scan log, Markdown export, editing notes, saving
 * views) is hidden or read-only (the `dbnext-standalone` class on <html>, see src/webview/host.ts).
 *
 * Copy Mermaid / DBML / PlantUML: the exporters are not part of the webview bundle, so their text is
 * computed at export time for the whole schema and for every saved view. A copy request for exactly
 * one of those sets uses its text; any other subset (filters, focus mode) copies the whole schema and
 * says so.
 *
 * No network: no external assets or fonts, an inline favicon (so browsers do not request
 * /favicon.ico) and a strict Content-Security-Policy (`default-src 'none'`). The only URLs are the
 * "Made with DBNext" link and, when configured, links to the source files.
 *
 * Pure: no Node or VS Code APIs; the caller reads the bundle files.
 */

import { toMermaid } from './export';
import { toDbml, toPlantUml } from './exportDiagrams';
import { summaryText } from './format';
import type { SchemaModel } from './model';
import { sanitizeNotes, type Notes } from './notes';
import { sanitizeLayout, type Layout } from './protocol';
import { sanitizeViews, type SavedView } from './views';

export const DBNEXT_URL = 'https://github.com/suvijya/dbnext';

/** Saved views whose subset texts are precomputed (bounds the page size). */
const MAX_VIEW_EXPORTS = 30;

export interface InteractiveHtmlInput {
  model: SchemaModel;
  /** User notes, shown read-only in the side panel. */
  notes?: Notes;
  /** Saved views, selectable from the toolbar. */
  views?: readonly SavedView[];
  /** Manual node positions to start from (the map as the user arranged it). */
  layout?: Layout;
  /** Text of dist/webview/main.js. */
  webviewJs: string;
  /** Text of dist/webview/main.css. */
  webviewCss: string;
  /** Page and header title. */
  title: string;
  /** When the page was generated (shown in the header). */
  generatedAt: Date | string;
  /**
   * Repository URL that file paths are relative to, for example
   * `https://github.com/org/repo/blob/main`. "Go to definition" then opens `${base}/${file}#L${line + 1}`;
   * without it the page shows the path. Ignored unless it is a plain http(s) URL (see normalizeSourceLinkBase).
   */
  sourceLinkBase?: string;
}

/** Text exports of the whole schema (no `ids`) or of one saved view's entities. */
export interface StandaloneTextExports {
  ids?: string[];
  mermaid: string;
  dbml: string;
  plantuml: string;
}

/** The JSON embedded in the page (`<script type="application/json" id="dbnext-data">`). */
export interface StandaloneData {
  version: 1;
  model: SchemaModel;
  notes: Notes;
  views: SavedView[];
  layout: Layout;
  /** localStorage key suffix for the UI state (workspace name). */
  stateKey: string;
  sourceLinkBase?: string;
  /** Whole schema first, then one entry per saved view. */
  exports: StandaloneTextExports[];
}

/**
 * A usable source link base: an absolute http(s) URL without query, fragment, quotes, spaces or
 * angle brackets, trailing slashes removed. Anything else gives undefined.
 */
export function normalizeSourceLinkBase(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim().replace(/\/+$/, '');
  if (v.length > 2000 || !/^https?:\/\/[^/?#\s]+/i.test(v) || /[\s"'<>`\\?#]/.test(v)) return undefined;
  return v;
}

/** `${base}/${file}#L${line + 1}` with each path segment URL-encoded; undefined for `.`, `..` or empty segments. */
export function sourceLink(base: string, file: string, line: number): string | undefined {
  const segments = file.split('/');
  if (!file || segments.some((s) => s === '' || s === '.' || s === '..')) return undefined;
  return `${base}/${segments.map(encodeURIComponent).join('/')}#L${Math.max(0, Math.floor(line) || 0) + 1}`;
}

// ── Escaping ─────────────────────────────────────────────────────────────────────────────────────

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/**
 * JSON that is safe inside a <script> element: `<`, `>` and `&` only occur inside JSON strings, where
 * \u escapes mean the same, so `</script` and `<!--` can never appear. U+2028 / U+2029 are escaped
 * too (line terminators in older JavaScript parsers).
 */
export function scriptSafeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Bundled JavaScript made safe to inline in a <script> element. esbuild only emits `</script` and
 * `<!--` inside string, template or regular expression literals (or comments); `\x3C` means `<` in all
 * of them, so behaviour is unchanged while the HTML parser can no longer end or confuse the element.
 * The source map comment is dropped: the page has no map to load.
 */
export function inlineScript(js: string): string {
  return js
    .replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/, '\n')
    .replace(/<\/(script)/gi, '\\x3C/$1')
    .replace(/<!--/g, '\\x3C!--');
}

/** Stylesheet text safe inside a <style> element (no `</style`, no source map comment). */
export function inlineStyle(css: string): string {
  return css.replace(/\/\*# sourceMappingURL=[^*]*\*\/\s*$/, '').replace(/<\/(style)/gi, '\\3C/$1');
}

// ── Theme ────────────────────────────────────────────────────────────────────────────────────────

/** Theme-independent VS Code variables. */
export const FONT_VARIABLES: Readonly<Record<string, string>> = {
  '--vscode-font-family': '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Ubuntu, "Helvetica Neue", Arial, sans-serif',
  '--vscode-font-size': '13px',
  '--vscode-editor-font-family': 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
};

/**
 * Stand-ins for every `--vscode-*` colour the webview uses (VS Code's Dark Modern / Light Modern
 * values), so the page looks native outside VS Code. A unit test checks the list against main.css.
 */
export const THEME_PALETTES: Readonly<Record<'dark' | 'light', Readonly<Record<string, string>>>> = {
  dark: {
    '--vscode-foreground': '#cccccc',
    '--vscode-descriptionForeground': '#9d9d9d',
    '--vscode-focusBorder': '#0078d4',
    '--vscode-editor-background': '#1f1f1f',
    '--vscode-editor-foreground': '#cccccc',
    '--vscode-editorWidget-background': '#252526',
    '--vscode-editorWidget-border': '#454545',
    '--vscode-editorWarning-foreground': '#cca700',
    '--vscode-sideBar-background': '#181818',
    '--vscode-panel-border': '#3c3c3c',
    '--vscode-badge-background': '#616161',
    '--vscode-badge-foreground': '#f8f8f8',
    '--vscode-button-background': '#0078d4',
    '--vscode-button-foreground': '#ffffff',
    '--vscode-button-hoverBackground': '#026ec1',
    '--vscode-button-border': 'rgba(255, 255, 255, 0.07)',
    '--vscode-button-secondaryBackground': '#313131',
    '--vscode-button-secondaryForeground': '#cccccc',
    '--vscode-button-secondaryHoverBackground': '#3c3c3c',
    '--vscode-charts-foreground': '#cccccc',
    '--vscode-charts-blue': '#3794ff',
    '--vscode-charts-green': '#89d185',
    '--vscode-charts-orange': '#d18616',
    '--vscode-charts-purple': '#b180d7',
    '--vscode-charts-red': '#f14c4c',
    '--vscode-charts-yellow': '#cca700',
    '--vscode-dropdown-background': '#313131',
    '--vscode-dropdown-foreground': '#cccccc',
    '--vscode-input-background': '#313131',
    '--vscode-textCodeBlock-background': '#2b2b2b',
    '--vscode-editorError-foreground': '#f85149',
    '--vscode-editorInfo-foreground': '#3794ff',
    '--vscode-editorHoverWidget-background': '#202020',
    '--vscode-editorHoverWidget-border': '#454545',
    '--vscode-editorHoverWidget-foreground': '#cccccc',
    '--vscode-gitDecoration-addedResourceForeground': '#81b88b',
    '--vscode-gitDecoration-deletedResourceForeground': '#c74e39',
    '--vscode-gitDecoration-modifiedResourceForeground': '#e2c08d',
    '--vscode-toolbar-activeBackground': 'rgba(99, 102, 103, 0.31)',
    '--vscode-input-border': '#3c3c3c',
    '--vscode-input-foreground': '#cccccc',
    '--vscode-input-placeholderForeground': '#989898',
    '--vscode-list-hoverBackground': '#2a2d2e',
    '--vscode-textLink-foreground': '#4daafc',
    '--vscode-textLink-activeForeground': '#4daafc',
    '--vscode-toolbar-hoverBackground': 'rgba(90, 93, 94, 0.31)',
  },
  light: {
    '--vscode-foreground': '#3b3b3b',
    '--vscode-descriptionForeground': '#6f6f6f',
    '--vscode-focusBorder': '#005fb8',
    '--vscode-editor-background': '#ffffff',
    '--vscode-editor-foreground': '#3b3b3b',
    '--vscode-editorWidget-background': '#f8f8f8',
    '--vscode-editorWidget-border': '#c8c8c8',
    '--vscode-editorWarning-foreground': '#bf8803',
    '--vscode-sideBar-background': '#f8f8f8',
    '--vscode-panel-border': '#d4d4d4',
    '--vscode-badge-background': '#e2e2e2',
    '--vscode-badge-foreground': '#3b3b3b',
    '--vscode-button-background': '#005fb8',
    '--vscode-button-foreground': '#ffffff',
    '--vscode-button-hoverBackground': '#0258a8',
    '--vscode-button-border': 'rgba(0, 0, 0, 0.1)',
    '--vscode-button-secondaryBackground': '#e5e5e5',
    '--vscode-button-secondaryForeground': '#3b3b3b',
    '--vscode-button-secondaryHoverBackground': '#cccccc',
    '--vscode-charts-foreground': '#616161',
    '--vscode-charts-blue': '#1a85ff',
    '--vscode-charts-green': '#388a34',
    '--vscode-charts-orange': '#d18616',
    '--vscode-charts-purple': '#652d90',
    '--vscode-charts-red': '#e51400',
    '--vscode-charts-yellow': '#bf8803',
    '--vscode-dropdown-background': '#ffffff',
    '--vscode-dropdown-foreground': '#3b3b3b',
    '--vscode-input-background': '#ffffff',
    '--vscode-textCodeBlock-background': '#f3f3f3',
    '--vscode-editorError-foreground': '#e51400',
    '--vscode-editorInfo-foreground': '#1a85ff',
    '--vscode-editorHoverWidget-background': '#f8f8f8',
    '--vscode-editorHoverWidget-border': '#c8c8c8',
    '--vscode-editorHoverWidget-foreground': '#3b3b3b',
    '--vscode-gitDecoration-addedResourceForeground': '#587c0c',
    '--vscode-gitDecoration-deletedResourceForeground': '#ad0707',
    '--vscode-gitDecoration-modifiedResourceForeground': '#895503',
    '--vscode-toolbar-activeBackground': 'rgba(166, 166, 166, 0.31)',
    '--vscode-input-border': '#cecece',
    '--vscode-input-foreground': '#3b3b3b',
    '--vscode-input-placeholderForeground': '#767676',
    '--vscode-list-hoverBackground': '#f0f0f0',
    '--vscode-textLink-foreground': '#005fb8',
    '--vscode-textLink-activeForeground': '#005fb8',
    '--vscode-toolbar-hoverBackground': 'rgba(184, 184, 184, 0.31)',
  },
};

function declarations(vars: Readonly<Record<string, string>>, indent: string): string {
  return Object.entries(vars)
    .map(([k, v]) => `${indent}${k}: ${v};`)
    .join('\n');
}

/**
 * Variables live on <html> (where VS Code puts them, so main.css's `:root` aliases resolve). The
 * `vscode-light` / `vscode-dark` class the shim sets wins; without it the system preference does.
 */
function themeCss(): string {
  const dark = declarations(THEME_PALETTES.dark, '  ');
  const light = declarations(THEME_PALETTES.light, '  ');
  return [
    `:root {\n${declarations(FONT_VARIABLES, '  ')}\n}`,
    `:root, :root.vscode-dark {\n  color-scheme: dark;\n${dark}\n}`,
    `@media (prefers-color-scheme: light) {\n  :root:not(.vscode-dark) {\n    color-scheme: light;\n${declarations(THEME_PALETTES.light, '    ')}\n  }\n}`,
    `:root.vscode-light {\n  color-scheme: light;\n${light}\n}`,
  ].join('\n');
}

/** The page's own chrome: header, toast, read-only notes, hidden VS Code-only controls. */
const CHROME_CSS = `
html.dbnext-standalone #app { top: 38px; }
.sa-header {
  position: fixed; top: 0; left: 0; right: 0; height: 38px; z-index: 10;
  display: flex; align-items: center; gap: 10px; padding: 0 12px;
  background: var(--vscode-sideBar-background, var(--vscode-editor-background));
  border-bottom: 1px solid var(--dbn-card-border);
  color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: 13px;
}
.sa-logo { display: inline-flex; flex: none; color: var(--vscode-charts-blue); }
.sa-title { margin: 0; font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 0 1 auto; min-width: 0; }
.sa-meta { color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 0 1 auto; min-width: 0; }
.sa-spacer { flex: 1 1 auto; }
.sa-btn {
  display: inline-flex; align-items: center; justify-content: center; flex: none; width: 26px; height: 26px; padding: 0;
  border: 1px solid transparent; border-radius: 5px; background: transparent; color: var(--vscode-foreground); cursor: pointer;
}
.sa-btn:hover { background: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground)); }
.sa-btn:focus-visible, .sa-link:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
.sa-link { flex: none; color: var(--vscode-textLink-foreground); text-decoration: none; white-space: nowrap; }
.sa-link:hover { text-decoration: underline; color: var(--vscode-textLink-activeForeground, var(--vscode-textLink-foreground)); }
.sa-toast {
  position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); z-index: 20; max-width: min(560px, calc(100vw - 32px));
  padding: 8px 14px; border-radius: 6px; overflow-wrap: anywhere;
  background: var(--vscode-editorWidget-background); color: var(--vscode-foreground);
  border: 1px solid var(--vscode-editorWidget-border, var(--dbn-card-border)); box-shadow: var(--dbn-shadow);
  font-family: var(--vscode-font-family); font-size: 13px;
}
.dbnext-standalone .host-only,
.dbnext-standalone .side-note-hint,
.dbnext-standalone .note-toggle,
.dbnext-standalone .warn-row .link-btn { display: none !important; }
.side-note-text {
  margin: 4px 0 8px; padding: 6px 8px; white-space: pre-wrap; overflow-wrap: anywhere;
  background: var(--vscode-editorWidget-background); border-left: 2px solid var(--vscode-textLink-foreground); border-radius: 0 4px 4px 0;
}
.side-note-text.is-empty { display: none; }
.dbnext-standalone .side-section:has(+ .side-note-hint + .side-note-text.is-empty) { display: none; }
@media (max-width: 640px) { .sa-meta { display: none; } }
`;

// ── Shim ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * Plays the extension host for the webview bundle (see the module comment). Plain ES2017 so it runs
 * as is; no template literals or `${` (it lives in a TypeScript template string). Only messages it
 * dispatches itself reach the webview: if the page is framed, the parent cannot post HostMessages.
 */
export const STANDALONE_SHIM = `(function () {
  'use strict';
  var root = document.documentElement;
  var body = document.body;
  var data = null;
  function getData() {
    if (!data) {
      var node = document.getElementById('dbnext-data');
      data = JSON.parse((node && node.textContent) || '{}');
    }
    return data;
  }

  // localStorage throws on some file:// pages and in private modes: fall back to memory.
  function load(key) {
    try { var raw = window.localStorage.getItem(key); return raw === null ? undefined : JSON.parse(raw); } catch (e) { return undefined; }
  }
  function store(key, value) {
    try { window.localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* memory only */ }
  }

  // #table=<entity id or name>&theme=light|dark
  function hashParams() {
    var out = Object.create(null);
    var h = String(location.hash || '').replace(/^#/, '');
    if (!h) return out;
    if (h.indexOf('=') < 0) { out.table = decode(h); return out; }
    h.split('&').forEach(function (part) {
      var i = part.indexOf('=');
      if (i > 0) out[decode(part.slice(0, i))] = decode(part.slice(i + 1));
    });
    return out;
  }
  function decode(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }
  function resolveEntity(value) {
    if (!value) return undefined;
    var entities = (getData().model || {}).entities || [];
    var v = String(value), lower = v.toLowerCase(), i, e;
    for (i = 0; i < entities.length; i++) if (entities[i].id === v) return v;
    for (i = 0; i < entities.length; i++) if (entities[i].id.toLowerCase() === lower) return entities[i].id;
    for (i = 0; i < entities.length; i++) {
      e = entities[i];
      if (((e.schema ? e.schema + '.' : '') + e.name).toLowerCase() === lower) return e.id;
    }
    for (i = 0; i < entities.length; i++) if (String(entities[i].name).toLowerCase() === lower) return entities[i].id;
    return undefined;
  }

  // Theme: VS Code's body classes, from the hash, the saved choice or the system preference.
  var THEME_KEY = 'dbnext.theme';
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  var initial = hashParams().theme;
  var chosen = initial === 'light' || initial === 'dark' ? initial : load(THEME_KEY);
  function themeKind() {
    return chosen === 'light' || chosen === 'dark' ? chosen : media && media.matches ? 'light' : 'dark';
  }
  function applyTheme() {
    var kind = themeKind();
    [root, body].forEach(function (n) {
      n.classList.remove('vscode-light', 'vscode-dark');
      n.classList.add('vscode-' + kind);
    });
    body.setAttribute('data-vscode-theme-kind', 'vscode-' + kind);
    var btn = document.getElementById('dbnext-theme-toggle');
    if (btn) {
      var label = kind === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme';
      btn.setAttribute('title', label);
      btn.setAttribute('aria-label', label);
    }
  }
  applyTheme();
  if (media) {
    var onSystemTheme = function () { if (chosen !== 'light' && chosen !== 'dark') applyTheme(); };
    if (media.addEventListener) media.addEventListener('change', onSystemTheme);
    else if (media.addListener) media.addListener(onSystemTheme);
  }
  var themeBtn = document.getElementById('dbnext-theme-toggle');
  if (themeBtn) themeBtn.addEventListener('click', function () {
    chosen = themeKind() === 'dark' ? 'light' : 'dark';
    store(THEME_KEY, chosen);
    applyTheme();
  });

  // Host -> webview messages. Foreign message events (a framing page) are stopped before the bundle sees them.
  var delivering = false;
  window.addEventListener('message', function (event) { if (!delivering) event.stopImmediatePropagation(); }, true);
  function deliver(message) {
    delivering = true;
    try { window.dispatchEvent(new MessageEvent('message', { data: message })); } finally { delivering = false; }
  }
  function modelMessage() {
    var d = getData();
    var message = { type: 'model', model: d.model, layout: d.layout || {}, notes: d.notes, views: d.views || [] };
    var focus = resolveEntity(hashParams().table);
    if (focus) message.focus = focus;
    return message;
  }
  window.addEventListener('hashchange', function () {
    var p = hashParams();
    if (p.theme === 'light' || p.theme === 'dark') { chosen = p.theme; applyTheme(); }
    var id = resolveEntity(p.table);
    if (id) deliver({ type: 'focus', entityId: id });
  });

  var toastTimer = 0;
  function toast(text) {
    var node = document.getElementById('dbnext-toast');
    if (!node) return;
    node.textContent = text;
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { node.hidden = true; }, 4000);
  }
  function clickLink(href, setup) {
    var a = document.createElement('a');
    a.href = href;
    setup(a);
    a.style.display = 'none';
    body.appendChild(a);
    a.click();
    body.removeChild(a);
  }
  function download(name, blob) {
    var url = URL.createObjectURL(blob);
    clickLink(url, function (a) { a.download = name; });
    setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
    toast('Downloaded ' + name + '.');
  }
  function base64Blob(b64, type) {
    var bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: type });
  }
  function copy(text, done, fileName) {
    var fallback = function () {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      body.removeChild(ta);
      if (ok) toast(done);
      else download(fileName, new Blob([text], { type: 'text/plain' }));
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { toast(done); }, fallback);
    else fallback();
  }
  var FORMATS = { mermaid: ['Mermaid', 'dbmap.mmd'], dbml: ['DBML', 'dbmap.dbml'], plantuml: ['PlantUML', 'dbmap.puml'] };
  function sameSet(a, b) {
    if (!a || a.length !== b.length) return false;
    var seen = Object.create(null);
    a.forEach(function (x) { seen[x] = true; });
    return b.every(function (x) { return seen[x] === true; });
  }
  function copyExport(format, entityIds) {
    var f = FORMATS[format];
    var list = getData().exports || [];
    if (!f || !list.length) return;
    var subset = Array.isArray(entityIds) && entityIds.length ? entityIds : null;
    var pick = list[0], matched = !subset;
    if (subset) for (var i = 1; i < list.length; i++) if (sameSet(list[i].ids, subset)) { pick = list[i]; matched = true; break; }
    var n = pick.ids ? pick.ids.length : ((getData().model || {}).entities || []).length;
    var text = 'Copied ' + f[0] + ' for ' + n + (n === 1 ? ' table.' : ' tables.');
    if (!matched) text = 'Copied ' + f[0] + ' for all ' + n + ' tables: this page can copy only the whole schema or a saved view.';
    copy(pick[format], text, f[1]);
  }
  function openSource(ref) {
    if (!ref || typeof ref.file !== 'string' || typeof ref.line !== 'number') return;
    var line = Math.max(0, Math.floor(ref.line) || 0) + 1;
    var base = getData().sourceLinkBase;
    var segments = ref.file.split('/');
    var safe = segments.every(function (s) { return s !== '' && s !== '.' && s !== '..'; });
    if (base && safe) {
      clickLink(base + '/' + segments.map(encodeURIComponent).join('/') + '#L' + line, function (a) {
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      });
    } else {
      toast('Defined in ' + ref.file + ':' + line);
    }
  }

  // Webview -> host messages (WebviewMessage in src/core/protocol.ts).
  function handle(m) {
    if (!m || typeof m !== 'object') return;
    switch (m.type) {
      case 'ready':
        setTimeout(function () {
          deliver({ type: 'status', status: 'ready' });
          deliver(modelMessage());
        }, 0);
        break;
      case 'openSource': openSource(m.ref); break;
      case 'copyMermaid': copyExport('mermaid', m.entityIds); break;
      case 'copyText': copyExport(m.format, m.entityIds); break;
      case 'exportSvg': if (typeof m.svg === 'string') download('dbmap.svg', new Blob([m.svg], { type: 'image/svg+xml' })); break;
      case 'savePng': if (typeof m.data === 'string') download('dbmap.png', base64Blob(m.data, 'image/png')); break;
      case 'openSql': if (typeof m.sql === 'string') copy(m.sql, 'Copied the SQL query.', 'query.sql'); break;
      default:
        // rescan, exportMarkdown, exportHtml, generateCode, showLog, saveNotes, saveViews: nothing to do
        // without VS Code; their controls are hidden here (host-only) and notes are read-only.
        // copyDiffMarkdown, copyDiffMigration, history: the diff view and the timeline only open from VS Code.
        // saveLayout: not stored. Moved tables keep their place through the UI state (setState), except
        // the ones the exported layout places: that layout applies again on reload.
        break;
    }
  }

  var memory;
  function stateKey() { return 'dbnext.state:' + (getData().stateKey || 'default'); }
  var api = {
    postMessage: handle,
    getState: function () { return memory !== undefined ? memory : load(stateKey()); },
    setState: function (state) { memory = state; store(stateKey(), state); }
  };
  window.acquireVsCodeApi = function () { return api; };
})();`;

// ── Page ─────────────────────────────────────────────────────────────────────────────────────────

const LOGO_PATHS =
  '<ellipse cx="7.5" cy="5.5" rx="5" ry="2"/><path d="M2.5 5.5v10c0 1.1 2.24 2 5 2s5-.9 5-2v-10"/><path d="M2.5 10.5c0 1.1 2.24 2 5 2s5-.9 5-2"/>' +
  '<path d="M12.5 10.5h4a2 2 0 0 1 2 2V15"/><rect x="15" y="15" width="7" height="6.5" rx="1.2"/><path d="M15 17.6h7"/>';

/** Inline favicon: without one, browsers request /favicon.ico from the page's host. */
const FAVICON = `data:image/svg+xml,${`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%234F8EF7' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'>${LOGO_PATHS.replace(/"/g, "'")}</svg>`
  .replace(/</g, '%3C')
  .replace(/>/g, '%3E')}`;

const THEME_ICON =
  '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 2a6 6 0 0 1 0 12z" fill="currentColor"/></svg>';

const CSP = ["default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", 'img-src data: blob:', "base-uri 'none'", "form-action 'none'"].join('; ');

function textExports(model: SchemaModel, ids?: string[]): StandaloneTextExports {
  const options = { entityIds: ids };
  return { ...(ids ? { ids } : {}), mermaid: toMermaid(model, options), dbml: toDbml(model, options), plantuml: toPlantUml(model, options) };
}

/** Whole schema, then each distinct saved-view subset (entities that still exist). */
export function precomputeTextExports(model: SchemaModel, views: readonly SavedView[]): StandaloneTextExports[] {
  const known = new Set(model.entities.map((e) => e.id));
  const out = [textExports(model)];
  const seen = new Set<string>();
  for (const view of views) {
    if (out.length > MAX_VIEW_EXPORTS) break;
    const ids = [...new Set(view.entities.filter((id) => known.has(id)))].sort();
    const key = ids.join('\0');
    if (!ids.length || ids.length === known.size || seen.has(key)) continue;
    seen.add(key);
    out.push(textExports(model, ids));
  }
  return out;
}

function dateParts(value: Date | string): { iso: string; text: string } | undefined {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return undefined;
  const iso = d.toISOString();
  return { iso, text: `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` };
}

/** The complete standalone HTML document. */
export function buildInteractiveHtml(input: InteractiveHtmlInput): string {
  const { model } = input;
  const views = sanitizeViews(input.views ?? []);
  const sourceLinkBase = normalizeSourceLinkBase(input.sourceLinkBase);
  const data: StandaloneData = {
    version: 1,
    model,
    notes: sanitizeNotes(input.notes),
    views,
    layout: sanitizeLayout(input.layout) ?? {},
    stateKey: model.workspaceName || input.title,
    ...(sourceLinkBase ? { sourceLinkBase } : {}),
    exports: precomputeTextExports(model, views),
  };
  const title = input.title.trim() || 'DB Map';
  const date = dateParts(input.generatedAt);
  const meta = escapeHtml(summaryText(model)) + (date ? ` · Generated <time datetime="${date.iso}">${date.text}</time>` : '');

  return `<!DOCTYPE html>
<html lang="en" class="dbnext-standalone">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<meta name="generator" content="DBNext">
<title>${escapeHtml(title)}</title>
<link rel="icon" href="${FAVICON}">
<style id="dbnext-style-theme">
${themeCss()}
</style>
<style id="dbnext-style-webview">
${inlineStyle(input.webviewCss)}
</style>
<style id="dbnext-style-page">${CHROME_CSS}</style>
</head>
<body>
<header class="sa-header">
<span class="sa-logo" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${LOGO_PATHS}</svg></span>
<h1 class="sa-title">${escapeHtml(title)}</h1>
<span class="sa-meta">${meta}</span>
<span class="sa-spacer"></span>
<button type="button" class="sa-btn" id="dbnext-theme-toggle" title="Switch theme" aria-label="Switch theme">${THEME_ICON}</button>
<a class="sa-link" href="${DBNEXT_URL}" target="_blank" rel="noopener noreferrer">Made with DBNext</a>
</header>
<script>
${STANDALONE_SHIM}
</script>
<div id="app"></div>
<div id="dbnext-toast" class="sa-toast" role="status" aria-live="polite" hidden></div>
<script type="application/json" id="dbnext-data">${scriptSafeJson(data)}</script>
<script>
${inlineScript(input.webviewJs)}
</script>
</body>
</html>
`;
}
