/*
 * Regression checks for the schema history / query modes / export interplay in the DB Map webview.
 * Each `?check=<name>` drives one scenario in the harness and writes `{ check, pass, failures }` to
 * #report. Bundled and run by history-regressions.ps1 (run `npm run build` first).
 *
 *   race      deferred render of a commit must not land after "Now" (200 tables, quick scrub)
 *   colmode   column mode changed while a commit is shown: no overlapping cards, there or on return
 *   direction direction changed while a commit is shown survives "Back to now"
 *   pending   notes / views / lint that arrive after a deferred model are not replaced by its replay
 *   doctor    no Schema Doctor badges or Health section on a past commit
 *   impact    delete impact on a past commit ignores the ghosts of removed relations
 *   exports   live-only exports are off on a past commit; SVG has no ghosts or screen-only badges
 *   badges    Doctor and path badges sit in different corners; SVG export strips both
 *   diffkey   H does nothing while the diff view is open
 */

import { diffSchemas } from '../../src/core/diff';
import { changeCounts, compactModel, type HistorySnapshot } from '../../src/core/historyTypes';
import type { Column, Entity, Relation, SchemaModel } from '../../src/core/model';

// Headless Edge with a virtual time budget does not advance requestAnimationFrame / animations.
window.requestAnimationFrame = (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 16);
window.setInterval(() => {
  for (const a of document.getAnimations()) if (a.playState === 'running') a.finish();
}, 100);

type Msg = { type: string; [k: string]: unknown };
const w = window as unknown as { __send: (m: unknown) => void; __posted: Msg[]; __state?: { positions?: Record<string, { x: number; y: number }> }; __diff: () => unknown };
const check = new URLSearchParams(location.search).get('check') ?? '';
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s);
const $$ = <T extends Element = HTMLElement>(s: string) => Array.from(document.querySelectorAll<T>(s));

const col = (name: string, type = 'int', o: Partial<Column> = {}): Column => ({ name, type, nullable: false, primaryKey: false, unique: false, ...o });
const pk = () => col('id', 'int', { primaryKey: true });
const ent = (id: string, columns: Column[]): Entity => ({ id, name: id, kind: 'table', modelNames: [], columns, indexes: [], sources: ['sql'], files: ['db/schema.sql'] });
const rel = (from: string, column: string, to: string, o: Partial<Relation> = {}): Relation => ({
  id: `${from}.${column}`, from, fromColumns: [column], to, toColumns: ['id'], cardinality: 'many-to-one', kind: 'foreign-key', optional: false, sources: ['sql'], ...o,
});
const model = (entities: Entity[], relations: Relation[]): SchemaModel => ({
  version: 1, generatedAt: new Date().toISOString(), workspaceName: 'acme', entities, relations, enums: [], engines: [],
  sources: [{ kind: 'sql', label: 'SQL', files: 1, entities: entities.length }], warnings: [],
  stats: { filesFound: 1, filesRead: 1, filesParsed: 1, durationMs: 1, truncated: false },
});
/** `n` tables in a binary tree (t1 → t0, t2 → t0, t3 → t1 …), each with `cols` text columns. */
const tree = (n: number, cols = 8) => {
  const es: Entity[] = [];
  const rs: Relation[] = [];
  for (let i = 0; i < n; i++) es.push(ent(`t${i}`, [pk(), ...Array.from({ length: cols }, (_, j) => col(`c${j}`, 'text')), col(`p${i}`)]));
  for (let i = 1; i < n; i++) rs.push(rel(`t${i}`, `p${i}`, `t${Math.floor((i - 1) / 2)}`));
  return { es, rs };
};

const users = ent('users', [pk(), col('email', 'text'), col('name', 'text'), col('locale', 'text')]);
const usersOld = ent('users', [pk(), col('email', 'text')]);
const orders = ent('orders', [pk(), col('user_id'), col('total', 'numeric')]);
const items = ent('order_items', [pk(), col('order_id'), col('qty')]);
const sessions = ent('sessions', [pk(), col('user_id'), col('token', 'text')]);
const rOrders = rel('orders', 'user_id', 'users', { onDelete: 'CASCADE' });
const rItems = rel('order_items', 'order_id', 'orders', { onDelete: 'CASCADE' });
const rSessions = rel('sessions', 'user_id', 'users', { onDelete: 'CASCADE' });
const live = model([users, orders, items], [rOrders, rItems]);
const shopHistory = [
  { hash: 'aaaaaaa1', message: 'init', model: model([usersOld, sessions], [rSessions]) },
  { hash: 'bbbbbbb2', message: 'orders, drop sessions', model: model([usersOld, orders], [rOrders]) },
];
const lint = [
  { rule: 'missing-index', severity: 'warning', message: 'users.locale has no index', entityId: 'users', column: 'locale' },
  { rule: 'no-primary-key', severity: 'error', message: 'orders problem', entityId: 'orders' },
];

const node = (id: string) => $$('.node').find((n) => n.getAttribute('data-id') === id);
const click = (id: string) => {
  const g = node(id)!;
  const r = g.getBoundingClientRect();
  const o = { clientX: r.x + 20, clientY: r.y + 10, button: 0, pointerId: 1, bubbles: true };
  g.dispatchEvent(new PointerEvent('pointerdown', o));
  $('svg.diagram')!.dispatchEvent(new PointerEvent('pointerup', o));
};
const key = (k: string, target: EventTarget = window) => target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const btn = (text: string) => $$<HTMLButtonElement>('button').find((b) => b.textContent!.trim() === text);
const menuItem = (label: string) => $$<HTMLButtonElement>('.tb-menu-item').find((b) => b.textContent!.trim().startsWith(label))!;
const last = (type: string) => [...w.__posted].reverse().find((m) => m.type === type);
const overlaps = () => {
  const rects = $$('.node .card-bg').map((r) => r.getBoundingClientRect());
  let n = 0;
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
    const a = rects[i];
    const b = rects[j];
    if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) n++;
  }
  return n;
};

/** Streams `commits` (oldest first) like the extension host and opens the timeline. */
async function history(commits: { hash: string; message: string; model: SchemaModel }[], now: SchemaModel): Promise<void> {
  const send = (event: unknown) => w.__send({ type: 'history', event });
  const t = Date.now();
  const snaps: HistorySnapshot[] = commits
    .map((c, i) => {
      const diff = diffSchemas(i ? commits[i - 1].model : model([], []), c.model);
      return { index: commits.length - 1 - i, commit: { hash: c.hash, message: c.message, parents: [], authorName: 'x', authorDate: t - (commits.length - i) * 86_400_000 }, model: compactModel(c.model), diff, counts: changeCounts(diff) };
    })
    .reverse();
  send({ kind: 'availability', available: true });
  await tick(30);
  $<HTMLButtonElement>('.tm-toolbar-btn')!.click();
  send({ kind: 'start', repo: 'acme', branch: 'main', maxCommits: 30 });
  send({ kind: 'progress', walked: 0, found: 0, uncommitted: changeCounts(diffSchemas(commits[commits.length - 1].model, now)) });
  for (const s of snaps) {
    send({ kind: 'snapshot', snapshot: s });
    await tick(20);
  }
  send({ kind: 'end', status: 'done', walked: 10, found: snaps.length, complete: true });
  await tick(100);
}
const pick = (hash: string) => $<HTMLButtonElement>(`.tm-mark[data-hash="${hash}"]`)!.click();
const viewing = () => !$('.tm-banner')!.hidden;

async function run(): Promise<{ failures: string[]; details: Record<string, unknown> }> {
  const failures: string[] = [];
  const details: Record<string, unknown> = {};
  const expect = (ok: boolean, what: string) => {
    if (!ok) failures.push(what);
  };

  if (check === 'race') {
    const { es, rs } = tree(200, 2);
    const now = model([...es, ent('new_now', [pk()])], rs);
    const at = (n: number) => model([...es.slice(0, n), ent('old_t', [pk()])], rs.filter((r) => Number(r.from.slice(1)) < n));
    w.__send({ type: 'model', model: now, layout: {} });
    await tick(500);
    await history([{ hash: 'old00001', message: 'old', model: at(150) }, { hash: 'mid00002', message: 'mid', model: at(170) }], now);
    await tick(300);
    const before = Object.keys(w.__state?.positions ?? {}).length;
    pick('old00001');
    await tick(200);
    // Hold → in the timeline: commit, then Now 30 ms later.
    const marker = $<HTMLButtonElement>('.tm-mark[aria-selected="true"]')!;
    marker.focus();
    key('ArrowRight', marker);
    await tick(30);
    key('ArrowRight', document.activeElement!);
    await tick(1500);
    const drawn = $$('.node').map((n) => n.getAttribute('data-id'));
    Object.assign(details, { drawn: drawn.length, positionsBefore: before, positions: Object.keys(w.__state?.positions ?? {}).length });
    expect(!viewing(), 'back on Now');
    expect(drawn.length === 201 && drawn.includes('new_now') && !drawn.includes('old_t'), 'the live model is drawn');
    expect(Object.keys(w.__state?.positions ?? {}).length === before && !w.__state?.positions?.old_t, 'saved positions are the live ones');
  } else if (check === 'colmode' || check === 'direction') {
    const { es, rs } = tree(12);
    const now = model(es, rs);
    w.__send({ type: 'model', model: now, layout: {} });
    await tick(200);
    const select = $<HTMLSelectElement>('select[aria-label="Column display mode"]')!;
    select.value = 'none';
    select.dispatchEvent(new Event('change'));
    await tick(200);
    await history([{ hash: 'c0000001', message: 'old', model: model(es.slice(0, 11), rs.slice(0, 10)) }], now);
    pick('c0000001');
    await tick(300);
    if (check === 'direction') btn('Left→Right')!.click();
    else {
      select.value = 'all';
      select.dispatchEvent(new Event('change'));
    }
    await tick(400);
    key('0');
    await tick(300);
    details.overlapsInHistory = overlaps();
    expect(overlaps() === 0, 'no overlapping cards on the commit');
    btn('Back to now')!.click();
    await tick(400);
    key('0');
    await tick(300);
    const p = () => JSON.stringify(['t1', 't2', 't5'].map((id) => w.__state?.positions?.[id]));
    const returned = p();
    details.overlapsAfterReturn = overlaps();
    expect(overlaps() === 0, 'no overlapping cards after "Back to now"');
    if (check === 'direction') expect(!!btn('Top→Bottom'), 'direction is still Top→Bottom');
    btn('Re-layout')!.click(); // a fresh layout with the same settings
    await tick(400);
    expect(returned === p(), '"Back to now" gives the same layout as Re-layout');
  } else if (check === 'pending') {
    const notes1 = { tables: { users: 'old note' }, columns: {} };
    w.__send({ type: 'model', model: live, layout: {}, notes: notes1, views: [], lint });
    await tick(200);
    await history(shopHistory, live);
    pick('bbbbbbb2');
    await tick(300);
    // A rescan while the commit is shown, then notes / views / findings that arrive after it.
    w.__send({ type: 'model', model: live, layout: {}, notes: notes1, views: [], lint });
    w.__send({ type: 'notes', notes: { tables: { users: 'old note', orders: 'added later' }, columns: {} } });
    w.__send({ type: 'views', views: [{ name: 'later', entities: ['users', 'orders'] }] });
    w.__send({ type: 'lint', findings: [lint[1]] });
    await tick(200);
    btn('Back to now')!.click();
    await tick(400);
    click('users');
    await tick(200);
    const ta = $<HTMLTextAreaElement>('.side-note')!;
    ta.value = 'edited';
    ta.dispatchEvent(new Event('change'));
    const saved = last('saveNotes')?.notes as { tables: Record<string, string> } | undefined;
    btn('Views')!.click();
    const views = $$('.tb-menu-item').map((b) => b.textContent!.trim());
    Object.assign(details, { saved, views });
    expect(saved?.tables.orders === 'added later' && saved?.tables.users === 'edited', 'the later note survives');
    expect(views.some((v) => v.startsWith('later')), 'the later view survives');
    expect(JSON.stringify($$('.card-health').map((b) => b.closest('.node')!.getAttribute('data-id'))) === '["orders"]', 'the later findings survive');
  } else if (check === 'doctor') {
    w.__send({ type: 'model', model: live, layout: {}, lint });
    await tick(200);
    await history(shopHistory, live);
    pick('bbbbbbb2');
    await tick(300);
    click('users');
    await tick(100);
    w.__send({ type: 'lint', findings: lint }); // settings changed while the commit is shown
    await tick(100);
    details.badges = $$('.card-health').length;
    expect($$('.card-health').length === 0, 'no Doctor badges on the commit');
    expect(!$('.side-health'), 'no Health section on the commit');
    btn('Back to now')!.click();
    await tick(300);
    expect($$('.card-health').length === 2, 'badges back on Now');
  } else if (check === 'impact') {
    w.__send({ type: 'model', model: live, layout: {} });
    await tick(200);
    await history(shopHistory, live);
    pick('bbbbbbb2'); // sessions (and its relation to users) were dropped here: drawn as ghosts
    await tick(300);
    click('users');
    key('i');
    await tick(300);
    const on = $$('.node.qm-on').map((n) => n.getAttribute('data-id'));
    details.on = on;
    expect(JSON.stringify(on.sort()) === '["orders","users"]', 'impact reaches only tables of the commit');
    click('sessions'); // a ghost: not a table of this commit
    await tick(100);
    expect($('.side-title')!.textContent === 'Delete impact: users', 'clicking a ghost keeps the impact root');
  } else if (check === 'exports') {
    w.__send({ type: 'model', model: live, layout: {}, lint });
    await tick(200);
    await history(shopHistory, live);
    pick('bbbbbbb2');
    await tick(300);
    btn('Export')!.click();
    const off = $$<HTMLButtonElement>('.tb-menu-item:disabled').map((b) => b.textContent!.trim());
    details.off = off;
    expect(off.length === 6 && !menuItem('Save SVG').disabled && !menuItem('Save PNG').disabled, 'only SVG / PNG stay on');
    expect(!$('.tb-menu-note')!.hidden, 'the menu says why');
    const n = w.__posted.length;
    menuItem('Copy Mermaid').click();
    expect(w.__posted.length === n, 'a live-only export posts nothing');
    btn('Export')!.click();
    menuItem('Save SVG').click();
    const svgText = String(last('exportSvg')?.svg ?? '');
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const ids = Array.from(doc.querySelectorAll('.node')).map((g) => g.getAttribute('data-id'));
    details.svgNodes = ids;
    expect(JSON.stringify(ids.sort()) === '["orders","users"]', 'SVG draws the commit without ghosts');
    expect(!doc.querySelector('.hist-badge, .hist-col-bar, .card-health, .qm-badge, [class*="hist-"]'), 'SVG has no screen-only overlays');
    btn('Back to now')!.click();
    await tick(300);
    expect($$<HTMLButtonElement>('.tb-menu-item:disabled').length === 0 && $('.tb-menu-note')!.hidden === true, 'exports back on Now');
  } else if (check === 'badges') {
    w.__send({ type: 'model', model: live, layout: {}, lint });
    await tick(200);
    key('0');
    await tick(300);
    key('p');
    click('users');
    click('order_items');
    await tick(300);
    const a = node('users')!.querySelector('.card-health')!.getBoundingClientRect();
    const b = node('users')!.querySelector('.qm-badge')!.getBoundingClientRect();
    expect(a.right < b.left || b.right < a.left || a.bottom < b.top || b.bottom < a.top, 'Doctor and path badges do not overlap');
    btn('Export')!.click();
    menuItem('Save SVG').click();
    const doc = new DOMParser().parseFromString(String(last('exportSvg')?.svg ?? ''), 'image/svg+xml');
    expect(!doc.querySelector('.card-health, .qm-badge, [class*="qm-"]'), 'SVG has no Doctor / path badges');
  } else if (check === 'diffkey') {
    w.__send({ type: 'model', model: live, layout: {} });
    await tick(200);
    w.__send({ type: 'history', event: { kind: 'availability', available: true } });
    w.__send({ type: 'diff', base: 'v1', head: 'Working tree', diff: w.__diff() });
    await tick(100);
    const focused = $<HTMLButtonElement>('.diff-view button')!;
    focused.focus();
    key('h', focused);
    await tick(100);
    expect($('.tm-strip')!.hidden === true, 'H does not open the timeline behind the diff view');
    expect(document.activeElement === focused, 'focus stays in the diff view');
    key('Escape', focused);
    await tick(100);
    expect(!!$('.diff-view')!.hidden, 'Esc closes the diff view');
  } else {
    failures.push(`unknown check "${check}"`);
  }
  return { failures, details };
}

(async () => {
  let out: Record<string, unknown>;
  try {
    const { failures, details } = await run();
    out = { check, pass: failures.length === 0, failures, ...details };
  } catch (e) {
    out = { check, pass: false, failures: [String((e as Error)?.stack ?? e)] };
  }
  const pre = document.createElement('pre');
  pre.id = 'report';
  pre.textContent = JSON.stringify(out);
  pre.style.cssText = 'position:fixed;left:0;bottom:0;margin:0;font:11px monospace;color:#0f0;background:#000;z-index:99;white-space:pre-wrap;max-width:100%';
  document.body.appendChild(pre);
})();
