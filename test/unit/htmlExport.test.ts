import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { toMermaid } from '../../src/core/export';
import { toDbml } from '../../src/core/exportDiagrams';
import {
  DBNEXT_URL,
  FONT_VARIABLES,
  STANDALONE_SHIM,
  THEME_PALETTES,
  buildInteractiveHtml,
  escapeHtml,
  inlineScript,
  normalizeSourceLinkBase,
  precomputeTextExports,
  sourceLink,
  type InteractiveHtmlInput,
  type StandaloneData,
} from '../../src/core/htmlExport';
import type { SchemaModel } from '../../src/core/model';
import { buildModel } from '../../src/core/resolve';
import { parseFile } from '../../src/core/scan';
import { registry } from '../../src/parsers';

const SQL = `
CREATE TABLE users (id integer PRIMARY KEY, email varchar(255) NOT NULL UNIQUE);
CREATE TABLE orders (id integer PRIMARY KEY, user_id integer NOT NULL REFERENCES users(id), total integer);
CREATE TABLE "order items" (id integer PRIMARY KEY, order_id integer REFERENCES orders(id));
CREATE TABLE "</script><script>alert(1)</script>" (id integer PRIMARY KEY);
`;

function modelOf(sql: string): SchemaModel {
  const model = buildModel({
    workspaceName: 'shop',
    results: parseFile({ path: 'db/schema.sql', text: sql }, registry).results,
    engineHints: [],
    warnings: [],
    inferRelations: false,
    now: new Date(0),
    stats: { filesFound: 1, filesRead: 1, filesParsed: 1, durationMs: 0, truncated: false },
  });
  // Text that must not end the data <script> element or break JavaScript parsing.
  model.entities[0].comment = 'evil <!-- <script> </SCRIPT > \u2028 \u2029 & end';
  return model;
}

const MODEL = modelOf(SQL);
const FAKE_JS = 'window.__bundle = 1;\n//# sourceMappingURL=main.js.map\n';
const FAKE_CSS = '.toolbar { color: red; }\n/*# sourceMappingURL=main.css.map */';

function page(overrides: Partial<InteractiveHtmlInput> = {}): string {
  return buildInteractiveHtml({ model: MODEL, webviewJs: FAKE_JS, webviewCss: FAKE_CSS, title: 'shop – DB Map', generatedAt: '2026-12-15T10:20:30Z', ...overrides });
}

function dataOf(html: string): StandaloneData {
  const m = /<script type="application\/json" id="dbnext-data">([\s\S]*?)<\/script>/.exec(html);
  expect(m).toBeTruthy();
  return JSON.parse(m![1]) as StandaloneData;
}

describe('buildInteractiveHtml', () => {
  it('embeds the model safely and round-trips it', () => {
    const html = page({ notes: { tables: { orders: 'Created at </script> checkout' }, columns: {} } });
    expect(html.match(/<\/script/gi)).toHaveLength(3); // shim, data, bundle: nothing in the data ends an element early
    expect(html).not.toContain('<!--');
    expect(html).not.toMatch(/[\u2028\u2029]/);
    const data = dataOf(html);
    expect(data.model).toEqual(JSON.parse(JSON.stringify(MODEL)));
    expect(data.notes.tables.orders).toBe('Created at </script> checkout');
    expect(data.stateKey).toBe('shop');
  });

  it('runs the shim before the bundle and drops source map comments', () => {
    const html = page();
    const shim = html.indexOf('window.acquireVsCodeApi = function');
    const dataBlock = html.indexOf('id="dbnext-data"');
    const bundle = html.indexOf('window.__bundle = 1;');
    expect(shim).toBeGreaterThan(0);
    expect(shim).toBeLessThan(bundle);
    expect(dataBlock).toBeLessThan(bundle);
    expect(html.indexOf('<div id="app">')).toBeLessThan(bundle);
    expect(html).not.toContain('sourceMappingURL');
    expect(html).toContain('<html lang="en" class="dbnext-standalone">');
    expect(html).toContain('.toolbar { color: red; }');
  });

  it('keeps inlined JavaScript behaviour while escaping </script and <!--', () => {
    const js = 'window.out = ["</script><!--", "</SCRIPT >", /<\\/script/i.source, `x</Script>${1 + 1}`];';
    const safe = inlineScript(js);
    expect(safe).not.toMatch(/<\/script|<!--/i);
    const run = (code: string) => {
      const ctx: { window: { out?: unknown } } = { window: {} };
      runInNewContext(code, ctx);
      return ctx.window.out;
    };
    expect(run(safe)).toEqual(run(js));
  });

  it('escapes the title and shows the header summary', () => {
    const html = page({ title: '<img src=x onerror=alert(1)> & co' });
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('<title>&lt;img src=x onerror=alert(1)&gt; &amp; co</title>');
    expect(html).toContain('4 tables · 2 relations');
    expect(html).toContain('<time datetime="2026-12-15T10:20:30.000Z">2026-12-15 10:20 UTC</time>');
    expect(html).toContain(`<a class="sa-link" href="${DBNEXT_URL}"`);
    expect(escapeHtml(`"'<>&`)).toBe('&quot;&#39;&lt;&gt;&amp;');
  });

  it('makes no network requests: strict CSP, inline favicon, no external URLs', () => {
    // The real webview bundle, so a new asset URL in the webview would fail here too.
    const built = buildSync({ entryPoints: ['src/webview/main.ts'], bundle: true, write: false, outdir: 'out', platform: 'browser', format: 'iife', loader: { '.css': 'css' }, logLevel: 'silent' });
    const js = built.outputFiles.find((f) => f.path.endsWith('.js'))!.text;
    const css = built.outputFiles.find((f) => f.path.endsWith('.css'))!.text;
    const base = 'https://github.com/acme/shop/blob/main';
    const html = page({ webviewJs: js, webviewCss: css, sourceLinkBase: base });
    expect(html).toContain(`content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:`);
    expect(html).toMatch(/<link rel="icon" href="data:image\/svg\+xml,/);
    expect(html).not.toMatch(/<script[^>]*\ssrc=|<link[^>]*rel="stylesheet"|@import|url\(\s*['"]?(?:https?:)?\/\//i);
    const urls = [...new Set(html.match(/https?:\/\/[^\s"'<>`)\\]+/g) ?? [])];
    const unexpected = urls.filter((u) => !u.startsWith('http://www.w3.org/') && u !== DBNEXT_URL && u !== base);
    expect(unexpected).toEqual([]);
  });

  it('stores only a valid source link base', () => {
    expect(dataOf(page({ sourceLinkBase: 'https://github.com/acme/shop/blob/main/' })).sourceLinkBase).toBe('https://github.com/acme/shop/blob/main');
    expect(dataOf(page({ sourceLinkBase: 'javascript:alert(1)' })).sourceLinkBase).toBeUndefined();
    expect(dataOf(page()).sourceLinkBase).toBeUndefined();
  });

  it('precomputes Mermaid / DBML / PlantUML for the schema and each saved view', () => {
    const views = [
      { name: 'Orders', entities: ['users', 'orders', 'missing'] },
      { name: 'Same', entities: ['orders', 'users'] },
      { name: 'All', entities: MODEL.entities.map((e) => e.id) },
      { name: 'Gone', entities: ['missing'] },
    ];
    const exports = precomputeTextExports(MODEL, views);
    expect(exports).toHaveLength(2);
    expect(exports[0].ids).toBeUndefined();
    expect(exports[0].mermaid).toBe(toMermaid(MODEL));
    expect(exports[0].dbml).toBe(toDbml(MODEL));
    expect(exports[0].plantuml).toContain('@startuml');
    expect(exports[1].ids).toEqual(['orders', 'users']);
    expect(exports[1].mermaid).toBe(toMermaid(MODEL, { entityIds: ['orders', 'users'] }));
    expect(dataOf(page({ views })).exports).toHaveLength(2);
  });
});

describe('source links', () => {
  it('accepts only plain http(s) bases', () => {
    expect(normalizeSourceLinkBase(' https://github.com/o/r/blob/main// ')).toBe('https://github.com/o/r/blob/main');
    expect(normalizeSourceLinkBase('http://git.local/o/r/src/branch/main')).toBe('http://git.local/o/r/src/branch/main');
    for (const bad of ['', 'github.com/o/r', 'javascript:alert(1)', 'ftp://x/y', 'https://x/y?ref=1', 'https://x/y#frag', 'https://x/a b', 'https://x/"a', 'https://', 42, undefined]) {
      expect(normalizeSourceLinkBase(bad)).toBeUndefined();
    }
  });

  it('encodes path segments and refuses traversal', () => {
    expect(sourceLink('https://h/o/r/blob/main', 'db/my migrations/001#init.sql', 11)).toBe('https://h/o/r/blob/main/db/my%20migrations/001%23init.sql#L12');
    expect(sourceLink('https://h', '../secret', 0)).toBeUndefined();
    expect(sourceLink('https://h', 'a//b', 0)).toBeUndefined();
  });
});

describe('standalone theme', () => {
  it('defines a light and a dark value for every VS Code variable the webview uses', () => {
    const dir = 'src/webview';
    const used = new Set<string>();
    for (const f of readdirSync(dir).filter((n) => /\.(ts|css)$/.test(n))) {
      for (const m of readFileSync(join(dir, f), 'utf8').matchAll(/--vscode-[A-Za-z0-9-]+/g)) used.add(m[0]);
    }
    expect(used.size).toBeGreaterThan(30);
    expect(Object.keys(THEME_PALETTES.light).sort()).toEqual(Object.keys(THEME_PALETTES.dark).sort());
    const missing = [...used].filter((v) => !(v in FONT_VARIABLES) && !(v in THEME_PALETTES.dark)).sort();
    expect(missing).toEqual([]);
  });
});

// ── The shim, run against a minimal fake DOM ──────────────────────────────────────────────────

interface FakeElement {
  tagName: string;
  href?: string;
  target?: string;
  download?: string;
  rel?: string;
  hidden: boolean;
  textContent: string;
  value?: string;
  style: Record<string, string>;
  attrs: Record<string, string>;
  classes: Set<string>;
  classList: { add(...c: string[]): void; remove(...c: string[]): void; contains(c: string): boolean };
  setAttribute(k: string, v: string): void;
  addEventListener(): void;
  click(): void;
  select(): void;
}

function fakeShim(options: { hash?: string; data: StandaloneData; storage?: 'ok' | 'throws'; light?: boolean }) {
  const clicks: { href?: string; target?: string; download?: string; rel?: string }[] = [];
  const copied: string[] = [];
  const timers: (() => void)[] = [];
  const store = new Map<string, string>();
  const element = (tag: string): FakeElement => {
    const classes = new Set<string>();
    const node: FakeElement = {
      tagName: tag.toUpperCase(),
      hidden: true,
      textContent: '',
      style: {},
      attrs: {},
      classes,
      classList: { add: (...c) => c.forEach((x) => classes.add(x)), remove: (...c) => c.forEach((x) => classes.delete(x)), contains: (c) => classes.has(c) },
      setAttribute(k, v) {
        node.attrs[k] = v;
      },
      addEventListener() {},
      click() {
        clicks.push({ href: node.href, target: node.target, download: node.download, rel: node.rel });
      },
      select() {},
    };
    return node;
  };
  const html = element('html');
  const body = Object.assign(element('body'), { appendChild() {}, removeChild() {} });
  const toast = element('div');
  const dataNode = { textContent: JSON.stringify(options.data) };
  const events = new EventTarget();
  const storage = {
    getItem(k: string) {
      if (options.storage === 'throws') throw new Error('SecurityError');
      return store.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      if (options.storage === 'throws') throw new Error('SecurityError');
      store.set(k, v);
    },
  };
  const win: Record<string, unknown> = {
    addEventListener: events.addEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    localStorage: storage,
    matchMedia: () => ({ matches: !!options.light, addEventListener() {} }),
  };
  const context = {
    window: win,
    document: {
      documentElement: html,
      body,
      getElementById: (id: string) => (id === 'dbnext-data' ? dataNode : id === 'dbnext-toast' ? toast : null),
      createElement: element,
      execCommand: () => false,
    },
    location: { hash: options.hash ?? '' },
    navigator: { clipboard: { writeText: async (t: string) => void copied.push(t) } },
    setTimeout: (fn: () => void) => timers.push(fn),
    clearTimeout() {},
    MessageEvent,
    Blob,
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
    atob,
  };
  runInNewContext(STANDALONE_SHIM, context);
  const delivered: unknown[] = [];
  events.addEventListener('message', (e) => delivered.push((e as MessageEvent).data)); // the webview bundle's listener
  const api = (win.acquireVsCodeApi as () => { postMessage(m: unknown): void; getState(): unknown; setState(s: unknown): void })();
  const flush = () => timers.splice(0).forEach((fn) => fn());
  return { api, delivered, clicks, copied, toast, html, body, store, flush, events };
}

function standaloneData(overrides: Partial<StandaloneData> = {}): StandaloneData {
  return dataOf(page({ views: [{ name: 'Orders', entities: ['orders', 'users'] }], notes: { tables: { orders: 'n' }, columns: {} }, ...overrides }));
}

describe('standalone shim', () => {
  it('answers ready with status and model, focusing the #table deep link', () => {
    const data = standaloneData();
    const s = fakeShim({ data, hash: '#table=ORDERS&theme=light' });
    expect(s.html.classes.has('vscode-light')).toBe(true);
    expect(s.body.classes.has('vscode-light')).toBe(true);
    s.api.postMessage({ type: 'ready' });
    expect(s.delivered).toEqual([]); // asynchronous, like VS Code
    s.flush();
    expect(s.delivered).toEqual([
      { type: 'status', status: 'ready' },
      { type: 'model', model: data.model, layout: {}, notes: data.notes, views: data.views, focus: 'orders' },
    ]);
  });

  it('follows the system theme and ignores unknown deep links', () => {
    const s = fakeShim({ data: standaloneData(), hash: '#nope', light: false });
    expect(s.html.classes.has('vscode-dark')).toBe(true);
    s.api.postMessage({ type: 'ready' });
    s.flush();
    expect((s.delivered[1] as { focus?: string }).focus).toBeUndefined();
  });

  it('drops message events it did not dispatch (a framing page)', () => {
    const s = fakeShim({ data: standaloneData() });
    s.events.dispatchEvent(new MessageEvent('message', { data: { type: 'focus', entityId: 'users' } }));
    expect(s.delivered).toEqual([]);
  });

  it('opens source links, or shows the path without a base', () => {
    const linked = fakeShim({ data: standaloneData({ sourceLinkBase: 'https://github.com/o/r/blob/main' }) });
    linked.api.postMessage({ type: 'openSource', ref: { file: 'db/my schema.sql', line: 4 } });
    expect(linked.clicks).toEqual([{ href: 'https://github.com/o/r/blob/main/db/my%20schema.sql#L5', target: '_blank', rel: 'noopener noreferrer', download: undefined }]);
    linked.api.postMessage({ type: 'openSource', ref: { file: '../etc/passwd', line: 0 } });
    expect(linked.clicks).toHaveLength(1);
    expect(linked.toast.textContent).toBe('Defined in ../etc/passwd:1');

    const plain = fakeShim({ data: standaloneData() });
    plain.api.postMessage({ type: 'openSource', ref: { file: 'db/schema.sql', line: 2 } });
    expect(plain.clicks).toEqual([]);
    expect(plain.toast.textContent).toBe('Defined in db/schema.sql:3');
    expect(plain.toast.hidden).toBe(false);
  });

  it('copies the precomputed text for the schema, a saved view, or the whole schema for other subsets', async () => {
    const data = standaloneData();
    const s = fakeShim({ data });
    s.api.postMessage({ type: 'copyMermaid' });
    s.api.postMessage({ type: 'copyText', format: 'dbml', entityIds: ['users', 'orders'] });
    s.api.postMessage({ type: 'copyText', format: 'plantuml', entityIds: ['orders'] });
    s.api.postMessage({ type: 'copyText', format: 'nope' });
    await Promise.resolve();
    await Promise.resolve();
    expect(s.copied).toEqual([data.exports[0].mermaid, data.exports[1].dbml, data.exports[0].plantuml]);
    expect(s.toast.textContent).toBe('Copied PlantUML for all 4 tables: this page can copy only the whole schema or a saved view.');
  });

  it('downloads SVG and PNG exports and ignores host-only messages', () => {
    const s = fakeShim({ data: standaloneData() });
    s.api.postMessage({ type: 'exportSvg', svg: '<svg/>' });
    s.api.postMessage({ type: 'savePng', data: 'iVBORw0KGgo=' });
    for (const type of ['rescan', 'exportMarkdown', 'exportHtml', 'showLog', 'copyDiffMarkdown', 'saveNotes', 'saveViews', 'saveLayout']) s.api.postMessage({ type });
    expect(s.clicks.map((c) => c.download)).toEqual(['dbmap.svg', 'dbmap.png']);
    expect(s.delivered).toEqual([]);
  });

  it('keeps UI state per workspace, and in memory when storage is blocked', () => {
    const s = fakeShim({ data: standaloneData() });
    expect(s.api.getState()).toBeUndefined();
    s.api.setState({ sidePanelOpen: false });
    expect(JSON.parse(s.store.get('dbnext.state:shop')!)).toEqual({ sidePanelOpen: false });
    const blocked = fakeShim({ data: standaloneData(), storage: 'throws' });
    expect(blocked.api.getState()).toBeUndefined();
    blocked.api.setState({ a: 1 });
    expect(blocked.api.getState()).toEqual({ a: 1 });
  });
});
