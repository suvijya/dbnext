/*
 * Schema history fixture for the webview harness: a fake 7-commit history (diffs computed with the
 * real diffSchemas) streamed to the webview like the extension host does, then a scripted view.
 * Bundled by history-shots.ps1 into .tmp/history-fixture.js and loaded with ?script=...
 *
 *   &hist=timeline | snapshot | changed | removed | early | tooltip | play   (what to show)
 */

import { diffSchemas } from '../../src/core/diff';
import { changeCounts, compactModel, type HistorySnapshot } from '../../src/core/historyTypes';
import type { Column, Entity, Relation, SchemaModel } from '../../src/core/model';

type Send = (m: unknown) => void;

// Headless Edge with a virtual time budget renders one frame at the end: requestAnimationFrame and
// CSS animations never advance. Drive frames with timers and finish animations so the screenshot
// shows the settled state.
window.requestAnimationFrame = (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 16);
const settle = () => {
  for (const a of document.getAnimations()) if (a.playState === 'running') a.finish();
};
window.setInterval(settle, 100);
const w = window as unknown as { __send: Send; __posted: { type: string }[] };
const q = new URLSearchParams(location.search);
const view = q.get('hist') ?? 'timeline';
const theme = q.get('theme') ?? 'dark';

// Theme colours the harness does not define (VS Code Dark+ / Light+ values).
const extra: Record<string, Record<string, string>> = {
  dark: {
    '--vscode-charts-green': '#89d185', '--vscode-charts-red': '#f14c4c', '--vscode-charts-orange': '#d18616',
    '--vscode-charts-blue': '#3794ff', '--vscode-charts-yellow': '#cca700', '--vscode-charts-purple': '#b180d7',
    '--vscode-gitDecoration-addedResourceForeground': '#81b88b', '--vscode-gitDecoration-modifiedResourceForeground': '#e2c08d',
    '--vscode-gitDecoration-deletedResourceForeground': '#c74e39', '--vscode-button-background': '#0e639c',
    '--vscode-button-foreground': '#ffffff', '--vscode-button-hoverBackground': '#1177bb', '--vscode-editorWidget-border': '#454545',
  },
  light: {
    '--vscode-charts-green': '#388a34', '--vscode-charts-red': '#e51400', '--vscode-charts-orange': '#d18616',
    '--vscode-charts-blue': '#1a85ff', '--vscode-charts-yellow': '#bf8803', '--vscode-charts-purple': '#652d90',
    '--vscode-gitDecoration-addedResourceForeground': '#587c0c', '--vscode-gitDecoration-modifiedResourceForeground': '#895503',
    '--vscode-gitDecoration-deletedResourceForeground': '#ad0707', '--vscode-button-background': '#007acc',
    '--vscode-button-foreground': '#ffffff', '--vscode-button-hoverBackground': '#0062a3', '--vscode-editorWidget-border': '#c8c8c8',
  },
};
for (const [k, v] of Object.entries(extra[theme] ?? {})) document.documentElement.style.setProperty(k, v);

// ── model builders ──
const col = (name: string, type: string, o: Partial<Column> = {}): Column => ({ name, type, nullable: false, primaryKey: false, unique: false, ...o });
const pk = (type = 'uuid') => col('id', type, { primaryKey: true, generated: true });
const ent = (id: string, columns: Column[]): Entity => ({ id, name: id, kind: 'table', modelNames: [], columns, indexes: [], sources: ['sql'], files: ['db/schema.sql'] });
const rel = (from: string, column: string, to: string, optional = false): Relation => ({
  id: `${from}.${column}`, from, fromColumns: [column], to, toColumns: ['id'], cardinality: 'many-to-one', kind: 'foreign-key', optional, sources: ['sql'],
});
const model = (entities: Entity[], relations: Relation[]): SchemaModel => ({
  version: 1, generatedAt: new Date().toISOString(), workspaceName: 'acme', entities, relations, enums: [], engines: [],
  sources: [{ kind: 'sql', label: 'SQL', files: 1, entities: entities.length }], warnings: [],
  stats: { filesFound: 1, filesRead: 1, filesParsed: 1, durationMs: 1, truncated: false },
});
const fk = (name: string) => col(name, 'uuid');

// ── the story, oldest first ──
const users1 = ent('users', [pk(), col('email', 'varchar(100)', { unique: true }), col('name', 'text'), col('legacy_flag', 'boolean'), col('created_at', 'timestamptz')]);
const accounts = ent('accounts', [pk(), fk('owner_id'), col('plan', 'text'), col('created_at', 'timestamptz')]);
const projects1 = ent('projects', [pk(), fk('account_id'), col('name', 'text'), col('created_at', 'timestamptz')]);
const memberships = ent('memberships', [pk(), fk('user_id'), fk('account_id'), col('role', 'text')]);
const sessions = ent('sessions', [pk(), fk('user_id'), col('token', 'text', { unique: true }), col('expires_at', 'timestamptz')]);
const users2 = ent('users', [pk(), col('email', 'varchar(255)', { unique: true }), col('name', 'text'), col('avatar_url', 'text', { nullable: true }), col('created_at', 'timestamptz')]);
const invoices = ent('invoices', [pk(), fk('account_id'), col('total_cents', 'bigint'), col('status', 'text'), col('issued_at', 'timestamptz')]);
const invoiceLines = ent('invoice_lines', [pk(), fk('invoice_id'), col('description', 'text'), col('amount_cents', 'bigint')]);
const auditLog = ent('audit_log', [pk('bigserial'), fk('actor_id'), col('action', 'text'), col('created_at', 'timestamptz')]);
const projects2 = ent('projects', [...projects1.columns, col('archived_at', 'timestamptz', { nullable: true })]);
const users3 = ent('users', [...users2.columns, col('locale', 'text', { nullable: true })]);

const R = {
  accOwner: rel('accounts', 'owner_id', 'users'),
  projAcc: rel('projects', 'account_id', 'accounts'),
  memUser: rel('memberships', 'user_id', 'users'),
  memAcc: rel('memberships', 'account_id', 'accounts'),
  sesUser: rel('sessions', 'user_id', 'users'),
  invAcc: rel('invoices', 'account_id', 'accounts'),
  lineInv: rel('invoice_lines', 'invoice_id', 'invoices'),
  auditUser: rel('audit_log', 'actor_id', 'users', true),
};

const day = 86_400_000;
const now = Date.now();
const commits: { hash: string; message: string; author: string; ago: number; model: SchemaModel }[] = [
  { hash: 'a1f3c9e20b7d', message: 'Initial schema: users and accounts', author: 'Maya Chen', ago: 160, model: model([users1, accounts], [R.accOwner]) },
  { hash: 'b2e8d41f9a03', message: 'Add projects and memberships', author: 'Sam Ortiz', ago: 131, model: model([users1, accounts, projects1, memberships], [R.accOwner, R.projAcc, R.memUser, R.memAcc]) },
  { hash: 'c3d07a5be611', message: 'Add sessions table', author: 'Maya Chen', ago: 96, model: model([users1, accounts, projects1, memberships, sessions], [R.accOwner, R.projAcc, R.memUser, R.memAcc, R.sesUser]) },
  { hash: 'd4c19e7f0a52', message: 'Users: avatar, wider email, drop legacy flag', author: 'Priya Nair', ago: 64, model: model([users2, accounts, projects1, memberships, sessions], [R.accOwner, R.projAcc, R.memUser, R.memAcc, R.sesUser]) },
  { hash: 'a1b2c3d4e5f6', message: 'Add invoices table', author: 'Sam Ortiz', ago: 21, model: model([users2, accounts, projects1, memberships, sessions, invoices, invoiceLines], [R.accOwner, R.projAcc, R.memUser, R.memAcc, R.sesUser, R.invAcc, R.lineInv]) },
  { hash: 'f6a2b8c0d913', message: 'Drop sessions (moved to Redis)', author: 'Priya Nair', ago: 9, model: model([users2, accounts, projects1, memberships, invoices, invoiceLines], [R.accOwner, R.projAcc, R.memUser, R.memAcc, R.invAcc, R.lineInv]) },
  { hash: '9e7d6c5b4a32', message: 'Add audit log; archive projects', author: 'Maya Chen', ago: 2, model: model([users2, accounts, projects2, memberships, invoices, invoiceLines, auditLog], [R.accOwner, R.projAcc, R.memUser, R.memAcc, R.invAcc, R.lineInv, R.auditUser]) },
];
const head = commits[commits.length - 1].model;
const live = model([users3, accounts, projects2, memberships, invoices, invoiceLines, auditLog], head.relations);
const empty = model([], []);

const snapshots: HistorySnapshot[] = commits
  .map((c, i) => {
    const diff = diffSchemas(i ? commits[i - 1].model : empty, c.model);
    return {
      index: commits.length - 1 - i,
      commit: { hash: c.hash, message: c.message, parents: i ? [commits[i - 1].hash] : [], authorName: c.author, authorDate: now - c.ago * day - 3_600_000 * (i + 2) },
      model: compactModel(c.model),
      diff,
      counts: changeCounts(diff),
    };
  })
  .reverse(); // newest first, as the host streams them

const send = (event: unknown) => w.__send({ type: 'history', event });
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const $ = <T extends Element>(s: string) => document.querySelector<T>(s);

(async () => {
  w.__send({ type: 'model', model: live, layout: {} });
  await tick(150);
  $<HTMLButtonElement>('.tb-btn[aria-label="Fit to view"]')?.click(); // the harness drew its own model first
  await tick(400);
  const probed = w.__posted.some((m) => m.type === 'history');
  send({ kind: 'availability', available: true });
  await tick(50);
  $<HTMLButtonElement>('.tm-toolbar-btn')?.click(); // opens the strip and asks for the history
  send({ kind: 'start', repo: 'acme', branch: 'main', maxCommits: 30 });
  send({ kind: 'progress', walked: 0, found: 0, uncommitted: changeCounts(diffSchemas(head, live)) });
  for (const s of snapshots) {
    send({ kind: 'snapshot', snapshot: s });
    await tick(30);
  }
  send({ kind: 'end', status: 'done', walked: 57, found: snapshots.length, complete: true });
  await tick(200);

  const pick = (hash: string) => {
    const marker = $<HTMLButtonElement>(`.tm-mark[data-hash="${hash}"]`);
    marker?.click();
    marker?.dispatchEvent(new PointerEvent('pointerleave')); // the pointer moves on: no tooltip in the shot
  };
  if (view === 'snapshot') pick('a1b2c3d4e5f6');
  else if (view === 'changed') pick('d4c19e7f0a52');
  else if (view === 'removed') pick('f6a2b8c0d913');
  else if (view === 'early') pick('b2e8d41f9a03');
  else if (view === 'tooltip') {
    const m = $<HTMLElement>('.tm-mark[data-hash="a1b2c3d4e5f6"]');
    m?.dispatchEvent(new PointerEvent('pointerenter'));
  } else if (view === 'play') {
    $<HTMLButtonElement>('.tm-play')?.click();
    await tick(2400);
  }
  const report = document.createElement('pre');
  report.id = 'report';
  report.hidden = true;
  document.body.appendChild(report);
  // Rewritten until the page is captured, so the dump shows the settled state.
  const write = () => {
    report.textContent = JSON.stringify({
      probed,
      markers: document.querySelectorAll('.tm-mark').length,
      nodes: document.querySelectorAll('.node').length,
      added: document.querySelectorAll('.node.hist-added').length,
      changed: document.querySelectorAll('.node.hist-changed').length,
      removed: document.querySelectorAll('.node.hist-removed').length,
      banner: $('.tm-banner')?.textContent ?? '',
      saveLayoutPosts: w.__posted.filter((m) => m.type === 'saveLayout').length,
      world: $('svg.diagram > g')?.getAttribute('transform'),
      rects: Array.from(document.querySelectorAll('.node')).map((n) => {
        const r = n.getBoundingClientRect();
        return `${n.getAttribute('data-id')} ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)} ${getComputedStyle(n).opacity}`;
      }),
    });
  };
  for (;;) {
    write();
    await tick(250);
  }
})();
