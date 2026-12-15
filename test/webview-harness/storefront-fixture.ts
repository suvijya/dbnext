/*
 * Marketplace screenshots on a realistic schema: the fictional storefront in ./storefront (20 tables
 * of PostgreSQL migrations) is parsed, resolved and linted in the page with the real DBNext core,
 * like the extension host does, then one view is scripted. Bundled by storefront-shots.ps1 into
 * .tmp/storefront-fixture.js (the .sql files are inlined as text) and loaded with ?script=...
 *
 *   &shot=doctor | path | impact | history   (what to show)
 */

import { diffSchemas } from '../../src/core/diff';
import { changeCounts, compactModel, type HistorySnapshot } from '../../src/core/historyTypes';
import { lintSchema } from '../../src/core/lint';
import type { EngineHint, FileResult, SchemaModel } from '../../src/core/model';
import { buildModel } from '../../src/core/resolve';
import { parseFile } from '../../src/core/scan';
import { registry } from '../../src/parsers';
import m1 from './storefront/db/migrations/0001_customers.sql';
import m2 from './storefront/db/migrations/0002_catalog.sql';
import m3 from './storefront/db/migrations/0003_orders.sql';
import m4 from './storefront/db/migrations/0004_fulfilment.sql';

type Send = (m: unknown) => void;
const w = window as unknown as { __send: Send; __posted: { type: string }[] };
const q = new URLSearchParams(location.search);
const shot = q.get('shot') ?? 'doctor';
const theme = q.get('theme') ?? 'dark';

// Headless Edge with a virtual time budget renders one frame at the end: drive animation frames with
// timers and finish CSS animations so the screenshot shows the settled state.
window.requestAnimationFrame = (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 16);
window.setInterval(() => {
  for (const a of document.getAnimations()) if (a.playState === 'running') a.finish();
}, 100);

// Theme colours the harness does not define (VS Code Dark+ / Light+ values).
const extra: Record<string, Record<string, string>> = {
  dark: {
    '--vscode-charts-green': '#89d185', '--vscode-charts-red': '#f14c4c', '--vscode-charts-orange': '#d18616',
    '--vscode-charts-blue': '#3794ff', '--vscode-charts-yellow': '#cca700', '--vscode-charts-purple': '#b180d7',
    '--vscode-gitDecoration-addedResourceForeground': '#81b88b', '--vscode-gitDecoration-modifiedResourceForeground': '#e2c08d',
    '--vscode-gitDecoration-deletedResourceForeground': '#c74e39', '--vscode-button-background': '#0e639c',
    '--vscode-button-foreground': '#ffffff', '--vscode-button-hoverBackground': '#1177bb', '--vscode-editorWidget-border': '#454545',
    '--vscode-sideBar-background': '#252526', '--vscode-button-secondaryBackground': '#3a3d41',
    '--vscode-button-secondaryForeground': '#cccccc', '--vscode-textCodeBlock-background': '#2b2b2b',
    '--vscode-editorError-foreground': '#f14c4c', '--vscode-editorWarning-foreground': '#cca700', '--vscode-editorInfo-foreground': '#3794ff',
  },
  light: {
    '--vscode-charts-green': '#388a34', '--vscode-charts-red': '#e51400', '--vscode-charts-orange': '#d18616',
    '--vscode-charts-blue': '#1a85ff', '--vscode-charts-yellow': '#bf8803', '--vscode-charts-purple': '#652d90',
    '--vscode-gitDecoration-addedResourceForeground': '#587c0c', '--vscode-gitDecoration-modifiedResourceForeground': '#895503',
    '--vscode-gitDecoration-deletedResourceForeground': '#ad0707', '--vscode-button-background': '#007acc',
    '--vscode-button-foreground': '#ffffff', '--vscode-button-hoverBackground': '#0062a3', '--vscode-editorWidget-border': '#c8c8c8',
    '--vscode-sideBar-background': '#f3f3f3', '--vscode-button-secondaryBackground': '#e5e5e5',
    '--vscode-button-secondaryForeground': '#3b3b3b', '--vscode-textCodeBlock-background': '#f0f0f0',
    '--vscode-editorError-foreground': '#e51400', '--vscode-editorWarning-foreground': '#bf8803', '--vscode-editorInfo-foreground': '#1a85ff',
  },
};
for (const [k, v] of Object.entries(extra[theme] ?? {})) document.documentElement.style.setProperty(k, v);

// ── the scan, as the extension host runs it ──
const DIR = 'db/migrations';
const FILES = { [`${DIR}/0001_customers.sql`]: m1, [`${DIR}/0002_catalog.sql`]: m2, [`${DIR}/0003_orders.sql`]: m3, [`${DIR}/0004_fulfilment.sql`]: m4 };

function scan(files: Record<string, string>): SchemaModel {
  const results: FileResult[] = [];
  const engineHints: { file: string; hint: EngineHint }[] = [];
  for (const [path, text] of Object.entries(files)) {
    const o = parseFile({ path, text }, registry);
    results.push(...o.results);
    for (const hint of o.hints) engineHints.push({ file: path, hint });
  }
  const n = Object.keys(files).length;
  return buildModel({
    workspaceName: 'storefront', results, engineHints, inferRelations: true, now: new Date(),
    stats: { filesFound: n, filesRead: n, filesParsed: n, durationMs: 12, truncated: false },
  });
}

/** The SQL without the statements that create or index these tables. */
function without(sql: string, ...tables: string[]): string {
  const hit = (s: string) => tables.some((t) => new RegExp(`\\b(TABLE|ON)\\s+${t}\\b`).test(s));
  return sql.split(/;\s*\n/).filter((s) => s.trim() && !hit(s)).map((s) => `${s};\n`).join('');
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const $ = <T extends Element>(s: string) => document.querySelector<T>(s);
const $$ = <T extends Element>(s: string) => Array.from(document.querySelectorAll<T>(s));
const node = (id: string) => $$<SVGGElement>('.node').find((n) => n.getAttribute('data-id') === id);
const key = (k: string) => window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
function click(id: string, opts: PointerEventInit = {}): void {
  const g = node(id);
  if (!g) throw new Error(`no card ${id}`);
  const r = g.getBoundingClientRect();
  const o = { clientX: r.x + 20, clientY: r.y + 10, button: 0, pointerId: 1, bubbles: true, ...opts };
  g.dispatchEvent(new PointerEvent('pointerdown', o));
  $('svg.diagram')?.dispatchEvent(new PointerEvent('pointerup', o));
}

/** Zooms and pans so these cards fill the map area (with a margin), below `top` and above `bottom` px of overlays. */
function frame(ids: string[], margin = 40, maxScale = 1.25, top = 0, bottom = 0): void {
  const svg = $<SVGSVGElement>('svg.diagram');
  if (!svg) return;
  const r = svg.getBoundingClientRect();
  const area = { left: r.left, top: r.top + top, width: r.width, height: r.height - top - bottom };
  const rects = ids.map((id) => node(id)?.getBoundingClientRect()).filter((r): r is DOMRect => !!r);
  if (!rects.length) return;
  const box = (rs: DOMRect[]) => {
    const x0 = Math.min(...rs.map((r) => r.left)), y0 = Math.min(...rs.map((r) => r.top));
    const x1 = Math.max(...rs.map((r) => r.right)), y1 = Math.max(...rs.map((r) => r.bottom));
    return { x0, y0, x1, y1 };
  };
  const b = box(rects);
  const scaleNow = Number(/scale\(([\d.]+)/.exec($('svg.diagram > g')?.getAttribute('transform') ?? '')?.[1] ?? 1);
  const factor = Math.min((area.width - margin * 2) / (b.x1 - b.x0), (area.height - margin * 2) / (b.y1 - b.y0), maxScale / scaleNow);  const wheel = (init: WheelEventInit) => svg.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init }));
  wheel({ ctrlKey: true, deltaY: -Math.log(factor) / 0.0015, clientX: (b.x0 + b.x1) / 2, clientY: (b.y0 + b.y1) / 2 });
  const c = box(ids.map((id) => node(id)?.getBoundingClientRect()).filter((r): r is DOMRect => !!r));
  wheel({ deltaX: (c.x0 + c.x1) / 2 - (area.left + area.width / 2), deltaY: (c.y0 + c.y1) / 2 - (area.top + area.height / 2) });
}

// ── the history: the same migrations as they grew, oldest first ──
const ordersV1 = without(m3, 'coupons', 'order_coupons').replace(/^\s*currency\s.*\n/m, '  gift_message         text,\n');
const wishlists = `CREATE TABLE wishlists (\n  id bigserial PRIMARY KEY,\n  customer_id bigint NOT NULL REFERENCES customers (id) ON DELETE CASCADE,\n  variant_id bigint NOT NULL REFERENCES product_variants (id) ON DELETE CASCADE\n);\n`;
const f = (n: number) => `${DIR}/000${n}.sql`;
const day = 86_400_000;
const commits: { hash: string; message: string; author: string; ago: number; files: Record<string, string> }[] = [
  { hash: 'a1f3c9e20b7d', message: 'Initial schema: customers and addresses', author: 'Maya Chen', ago: 170, files: { [f(1)]: m1 } },
  { hash: 'b2e8d41f9a03', message: 'Product catalog: categories, products, variants, tags', author: 'Sam Ortiz', ago: 142, files: { [f(1)]: m1, [f(2)]: without(m2, 'warehouses', 'stock_levels') } },
  { hash: 'c3d07a5be611', message: 'Warehouses, stock levels and wishlists', author: 'Maya Chen', ago: 118, files: { [f(1)]: m1, [f(2)]: m2, [f(5)]: wishlists } },
  { hash: 'd4c19e7f0a52', message: 'Checkout: carts and orders', author: 'Priya Nair', ago: 83, files: { [f(1)]: m1, [f(2)]: m2, [f(3)]: ordersV1, [f(5)]: wishlists } },
  { hash: 'e5b4a3c2d1f0', message: 'Add coupons, drop wishlists', author: 'Sam Ortiz', ago: 47, files: { [f(1)]: m1, [f(2)]: m2, [f(3)]: m3 } },
  { hash: 'f6a2b8c0d913', message: 'Payments, refunds and shipments', author: 'Priya Nair', ago: 19, files: { [f(1)]: m1, [f(2)]: m2, [f(3)]: m3, [f(4)]: without(m4, 'reviews', 'audit_events') } },
  { hash: '9e7d6c5b4a32', message: 'Product reviews and audit events', author: 'Maya Chen', ago: 4, files: FILES },
];

(async () => {
  const live = scan(FILES);
  const findings = lintSchema(live);
  const now = Date.now();
  // The harness drew its own two-table model first; this replaces it.
  w.__send({ type: 'model', model: live, layout: {}, lint: findings });
  await tick(200);
  $<HTMLButtonElement>('.tb-btn[aria-label="Fit to view"]')?.click();
  await tick(300);

  if (shot === 'doctor') {
    click('order_items');
    await tick(300);
    frame(['order_items', 'product_variants', 'reviews', 'orders', 'customers']);
  } else if (shot === 'path') {
    key('p');
    await tick(50);
    click('categories');
    click('orders');
    await tick(400);
    frame(['categories', 'products', 'product_variants', 'order_items', 'orders']);
    // Scroll the side panel down to the generated SQL.
    const body = $<HTMLElement>('.side-body');
    const chain = $<HTMLElement>('.qm-chain');
    if (body && chain) body.scrollTop = chain.offsetTop - 70;
  } else if (shot === 'impact') {
    click('customers');
    await tick(50);
    key('i');
    await tick(400);
    frame(['customers', 'orders', 'addresses', 'carts', 'cart_items', 'reviews', 'audit_events'], 24);
  } else if (shot === 'history') {
    const models = commits.map((c) => scan(c.files));
    const empty = scan({});
    const snapshots: HistorySnapshot[] = commits
      .map((c, i) => {
        const diff = diffSchemas(i ? models[i - 1] : empty, models[i]);
        return {
          index: commits.length - 1 - i,
          commit: { hash: c.hash, message: c.message, parents: i ? [commits[i - 1].hash] : [], authorName: c.author, authorDate: now - c.ago * day - 3_600_000 * (i + 2) },
          model: compactModel(models[i]),
          diff,
          counts: changeCounts(diff),
        };
      })
      .reverse(); // newest first, as the host streams them
    const send = (event: unknown) => w.__send({ type: 'history', event });
    send({ kind: 'availability', available: true });
    await tick(50);
    $<HTMLButtonElement>('.tm-toolbar-btn')?.click();
    send({ kind: 'start', repo: 'storefront', branch: 'main', maxCommits: 30 });
    send({ kind: 'progress', walked: 0, found: 0, uncommitted: changeCounts(diffSchemas(models[models.length - 1], live)) });
    for (const s of snapshots) {
      send({ kind: 'snapshot', snapshot: s });
      await tick(30);
    }
    send({ kind: 'end', status: 'done', walked: 64, found: snapshots.length, complete: true });
    await tick(300);
    const marker = $<HTMLButtonElement>(`.tm-mark[data-hash="${q.get('commit') ?? 'e5b4a3c2d1f0'}"]`);
    marker?.click();
    marker?.dispatchEvent(new PointerEvent('pointerleave'));
    await tick(1000);
    const strip = $('.tm-strip')?.getBoundingClientRect();
    const svgBox = $('svg.diagram')?.getBoundingClientRect();
    const covered = strip && svgBox ? Math.max(0, svgBox.bottom - strip.top) : 0;
    frame(['coupons', 'order_coupons', 'orders', 'customers', 'wishlists', 'carts', 'cart_items'], 24, 1.25, 60, covered);
  }

  const report = document.createElement('pre');
  report.id = 'report';
  report.hidden = true;
  document.body.appendChild(report);
  for (;;) {
    report.textContent = JSON.stringify({
      tables: live.entities.length,
      relations: live.relations.length,
      findings: findings.map((x) => `${x.severity} ${x.rule} ${x.entityId}`),
      nodes: $$('.node').length,
      transform: $('svg.diagram > g')?.getAttribute('transform'),
      side: $('.side-title')?.textContent,    });
    await tick(250);
  }
})();
