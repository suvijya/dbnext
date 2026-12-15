/* Join path / delete impact modes on a 12-table shop schema. Load with
   ?script=querymodes.js&mode=path|path3|alt|impact|ctrl|keys|select[&theme=light|hc]  (see shot.ps1). */
(function () {
  const q = new URLSearchParams(location.search);
  const MODE = q.get('mode') || 'path';
  const R = window.__report;
  const { col, ent, rel, model } = window.__build;
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));
  // Headless Edge with a virtual time budget never runs animation frames: animated pans / fits would stall.
  window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);

  if (q.get('theme') === 'light') {
    const light = {
      '--vscode-foreground': '#3b3b3b', '--vscode-editor-foreground': '#3b3b3b',
      '--vscode-editor-background': '#ffffff', '--vscode-editorWidget-background': '#f8f8f8',
      '--vscode-panel-border': '#e5e5e5', '--vscode-focusBorder': '#005fb8',
      '--vscode-descriptionForeground': '#6f6f6f', '--vscode-input-background': '#ffffff',
      '--vscode-input-foreground': '#3b3b3b', '--vscode-list-hoverBackground': '#f2f2f2',
      '--vscode-textLink-foreground': '#005fb8', '--vscode-sideBar-background': '#f8f8f8',
      '--vscode-charts-red': '#e51400', '--vscode-charts-orange': '#d18616', '--vscode-charts-purple': '#652d90',
      '--vscode-button-background': '#005fb8', '--vscode-button-foreground': '#ffffff',
      '--vscode-button-secondaryBackground': '#e5e5e5', '--vscode-button-secondaryForeground': '#3b3b3b',
    };
    for (const k in light) document.documentElement.style.setProperty(k, light[k]);
    document.documentElement.classList.remove('vscode-dark');
    document.documentElement.classList.add('vscode-light');
  } else {
    const dark = {
      '--vscode-sideBar-background': '#252526', '--vscode-charts-red': '#f14c4c', '--vscode-charts-orange': '#d18616',
      '--vscode-charts-purple': '#b180d7', '--vscode-button-background': '#0e639c', '--vscode-button-foreground': '#ffffff',
      '--vscode-button-secondaryBackground': '#3a3d41', '--vscode-button-secondaryForeground': '#cccccc',
      '--vscode-textCodeBlock-background': '#2b2b2b',
    };
    for (const k in dark) if (!document.documentElement.style.getPropertyValue(k)) document.documentElement.style.setProperty(k, dark[k]);
  }

  const pk = () => col('id', { primaryKey: true });
  const fk = (name, entity, o) => col(name, Object.assign({ references: { entity, column: 'id' } }, o || {}));
  const shop = model(
    [
      ent('users', { columns: [pk(), col('email', { type: 'text' }), col('name', { type: 'text' }), col('created_at', { type: 'timestamp' })] }),
      ent('addresses', { columns: [pk(), fk('user_id', 'users'), col('city', { type: 'text' })] }),
      ent('orders', { columns: [pk(), fk('user_id', 'users'), fk('billing_address_id', 'addresses', { nullable: true }), fk('shipping_address_id', 'addresses', { nullable: true }), col('status', { type: 'text' }), col('total', { type: 'numeric' })] }),
      ent('order_items', { columns: [pk(), fk('order_id', 'orders'), fk('product_id', 'products'), col('quantity')] }),
      ent('products', { columns: [pk(), col('name', { type: 'text' }), col('sku', { type: 'text' }), fk('category_id', 'categories', { nullable: true })] }),
      ent('categories', { columns: [pk(), col('name', { type: 'text' }), fk('parent_id', 'categories', { nullable: true })] }),
      ent('product_tags', { joinTable: true, columns: [fk('product_id', 'products', { primaryKey: true }), fk('tag_id', 'tags', { primaryKey: true })] }),
      ent('tags', { columns: [pk(), col('label', { type: 'text' })] }),
      ent('reviews', { columns: [pk(), fk('user_id', 'users'), col('product_id', { references: { entity: 'products', column: 'id', inferred: true } }), col('rating')] }),
      ent('payments', { columns: [pk(), fk('order_id', 'orders'), col('amount', { type: 'numeric' })] }),
      ent('shipments', { columns: [pk(), col('order_id'), col('tracking_code', { type: 'text' })] }),
      ent('audit_logs', { columns: [pk(), fk('actor_id', 'users', { nullable: true }), col('action', { type: 'text' })] }),
    ],
    [
      rel(1, 'addresses', 'users', { fromColumns: ['user_id'], onDelete: 'CASCADE' }),
      rel(2, 'orders', 'users', { fromColumns: ['user_id'], onDelete: 'RESTRICT' }),
      rel(3, 'orders', 'addresses', { fromColumns: ['billing_address_id'], optional: true, onDelete: 'SET NULL' }),
      rel(4, 'orders', 'addresses', { fromColumns: ['shipping_address_id'], optional: true, onDelete: 'SET NULL' }),
      rel(5, 'order_items', 'orders', { fromColumns: ['order_id'], onDelete: 'CASCADE' }),
      rel(6, 'order_items', 'products', { fromColumns: ['product_id'], onDelete: 'RESTRICT' }),
      rel(7, 'products', 'categories', { fromColumns: ['category_id'], optional: true, onDelete: 'SET NULL' }),
      rel(8, 'categories', 'categories', { fromColumns: ['parent_id'], optional: true, onDelete: 'CASCADE' }),
      rel(9, 'product_tags', 'products', { fromColumns: ['product_id'], onDelete: 'CASCADE' }),
      rel(10, 'product_tags', 'tags', { fromColumns: ['tag_id'], onDelete: 'CASCADE' }),
      rel(11, 'products', 'tags', { cardinality: 'many-to-many', through: 'product_tags', throughName: 'product_tags', optional: true }),
      rel(12, 'reviews', 'users', { fromColumns: ['user_id'], onDelete: 'CASCADE' }),
      rel(13, 'reviews', 'products', { fromColumns: ['product_id'], kind: 'inferred' }),
      rel(14, 'payments', 'orders', { fromColumns: ['order_id'], onDelete: 'NO ACTION' }),
      rel(15, 'shipments', 'orders', { fromColumns: ['order_id'], kind: 'orm' }),
      rel(16, 'audit_logs', 'users', { fromColumns: ['actor_id'], optional: true, onDelete: 'SET NULL' }),
    ],
  );
  shop.engines = [{ id: 'postgresql', label: 'PostgreSQL', category: 'relational', evidence: [] }];

  const node = (id) => $$('.node').find((n) => n.getAttribute('data-id') === id);
  const click = (id, opts) => {
    const g = node(id);
    const r = g.getBoundingClientRect();
    const o = Object.assign({ clientX: r.x + 20, clientY: r.y + 10, button: 0, pointerId: 1, bubbles: true }, opts || {});
    g.dispatchEvent(new PointerEvent('pointerdown', o));
    $('svg.diagram').dispatchEvent(new PointerEvent('pointerup', o));
  };
  const key = (k) => window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
  const state = () => ({
    mode: Array.from($('svg.diagram').classList).filter((c) => c.startsWith('qm-')),
    on: $$('.node.qm-on').map((n) => n.getAttribute('data-id')),
    edges: $$('.edge.qm-edge').length,
    badges: $$('.qm-badge').map((b) => b.textContent),
    title: $('.side-title').textContent,
    selected: $$('.node.selected').map((n) => n.getAttribute('data-id')),
  });

  (async () => {
    try {
      window.__send({ type: 'model', model: shop, layout: {} });
      await tick(100);
      key('0');
      await tick(400);
      if (MODE === 'path' || MODE === 'alt' || MODE === 'keys') {
        key('p');
        await tick(50);
        click('orders');
        click('categories');
        await tick(400);
        if (MODE === 'alt') {
          $$('.qm-alt input')[1].click();
          await tick(300);
        }
        R(state());
        R({ sqlHead: ($('.qm-sql') || {}).textContent.split('\n').slice(0, 3) });
        if (MODE === 'keys') {
          const open = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Open in Editor');
          open.click();
          R({ posted: window.__posted.filter((m) => m.type === 'openSql').map((m) => m.sql.length > 50) });
          key('Escape');
          await tick(50);
          R({ afterEsc: state() });
          click('users');
          key('i');
          await tick(400);
          R({ impact: state() });
          key('Escape');
          await tick(50);
          R({ afterEsc2: state() });
        }
      } else if (MODE === 'path3') {
        key('p');
        click('users');
        click('categories');
        click('tags');
        await tick(400);
        R(state());
      } else if (MODE === 'ctrl') {
        click('users');
        await tick(50);
        click('products', { ctrlKey: true });
        await tick(400);
        R(state());
      } else if (MODE === 'select') {
        click('orders');
        await tick(300);
        R(state());
      } else if (MODE === 'impact') {
        click('users');
        await tick(50);
        key('i');
        await tick(400);
        R(state());
      }
    } catch (e) {
      R({ error: String((e && e.stack) || e) });
    }
  })();
})();
