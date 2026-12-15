import { describe, expect, it } from 'vitest';
import { createUsageMatcher, findUsagesInText, usageIncludeGlob, usageTerms, USAGE_FILE_EXTENSIONS } from '../../src/core/usages';

const terms = (name: string, modelNames: string[] = []) => usageTerms({ name, modelNames });
const texts = (name: string, modelNames: string[] = []) => terms(name, modelNames).map((t) => t.text);
const matchesIn = (text: string, name: string, modelNames: string[] = []) =>
  findUsagesInText(text, createUsageMatcher(terms(name, modelNames))).map((m) => m.text);

describe('usageTerms', () => {
  it('covers the table name, model names and their snake / camel / Pascal, singular / plural variants', () => {
    expect(texts('order_items', ['OrderItem'])).toEqual([
      'order_items',
      'OrderItem',
      'order_item',
      'orderItems',
      'orderItem',
      'OrderItems',
    ]);
    expect(texts('users')).toEqual(['users', 'user', 'Users', 'User']);
  });

  it('strips namespaces from model names', () => {
    expect(texts('users', ['App\\Models\\User'])).toContain('User');
    expect(texts('users', ['App\\Models\\User']).some((t) => t.includes('\\'))).toBe(false);
  });

  it('makes lower-case variants case-insensitive and the rest case-sensitive', () => {
    const t = Object.fromEntries(terms('order_items', ['OrderItem']).map((x) => [x.text, x.caseSensitive]));
    expect(t).toMatchObject({ order_items: false, order_item: false, OrderItem: true, orderItems: true });
  });

  it('matches SQL keyword variants lower-case only', () => {
    const t = Object.fromEntries(terms('orders').map((x) => [x.text, x.caseSensitive]));
    expect(t).toMatchObject({ orders: false, order: true });
    expect(Object.fromEntries(terms('users').map((x) => [x.text, x.caseSensitive]))).toMatchObject({ user: true, users: false });
  });

  it('skips variants that are too short but keeps the real names', () => {
    expect(texts('ab')).toEqual(['ab']);
    expect(texts('t1')).toContain('t1');
  });
});

describe('findUsagesInText', () => {
  it('respects identifier boundaries', () => {
    const text = 'username users_count getUser userId user users USERS user.id $user _user user1';
    expect(matchesIn(text, 'users')).toEqual(['user', 'users', 'USERS', 'user', 'user']);
  });

  it('matches lower-case variants in any case and Pascal / camel variants exactly', () => {
    expect(matchesIn('ORDER_ITEMS Order_Items orderItems OrderItem orderitems ORDERITEM', 'order_items', ['OrderItem'])).toEqual([
      'ORDER_ITEMS',
      'Order_Items',
      'orderItems',
      'OrderItem',
    ]);
  });

  it('does not take ORDER BY / GROUP BY or upper-case keywords for usages', () => {
    expect(matchesIn('SELECT * FROM orders ORDER BY id; order by x; const order = 1; Order.find()', 'orders')).toEqual(['orders', 'order', 'Order']);
    expect(matchesIn('GROUP BY a; group by b; const group = g', 'groups')).toEqual(['group']);
    expect(matchesIn('CREATE USER bob; CURRENT_USER; user', 'users')).toEqual(['user']);
  });

  it('applies exact case inside SQL identifier quotes', () => {
    expect(matchesIn('"users" "USERS" `users` [users] \'USERS\' "Users"', 'users')).toEqual(['users', 'users', 'users', 'USERS', 'Users']);
    expect(matchesIn('SELECT * FROM "public"."users"', 'users')).toEqual(['users']);
  });

  it('reports 0-based lines, columns and a trimmed preview', () => {
    const text = 'line zero\n  const u = await db.users.find()\r\nSELECT * FROM users';
    const found = findUsagesInText(text, createUsageMatcher(terms('users')));
    expect(found.map(({ line, character, length }) => [line, character, length])).toEqual([
      [1, 21, 5],
      [2, 14, 5],
    ]);
    expect(found[0].preview).toBe('const u = await db.users.find()');
  });

  it('stops at the limit and handles texts without matches', () => {
    const m = createUsageMatcher(terms('users'));
    expect(findUsagesInText('users '.repeat(100), m, 7)).toHaveLength(7);
    expect(findUsagesInText('nothing here', m)).toEqual([]);
    expect(findUsagesInText('users', m, 0)).toEqual([]);
  });

  it('matches non-ASCII identifier boundaries', () => {
    expect(matchesIn('användare users', 'användare')).toEqual(['användare']);
    expect(matchesIn('xusers éusers users', 'users')).toEqual(['users']);
  });

  it('escapes regular expression characters in names', () => {
    expect(matchesIn('a.b ab a+b', 'a.b')).toEqual(['a.b']);
  });
});

describe('usage files', () => {
  it('searches code files, never .env or data files', () => {
    const glob = usageIncludeGlob();
    expect(glob.startsWith('**/*.{')).toBe(true);
    for (const ext of ['ts', 'py', 'rb', 'sql', 'prisma', 'cs', 'java', 'go']) expect(USAGE_FILE_EXTENSIONS).toContain(ext);
    for (const ext of ['env', 'json', 'csv', 'lock']) expect(USAGE_FILE_EXTENSIONS).not.toContain(ext);
  });
});
