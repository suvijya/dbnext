import { describe, expect, it } from 'vitest';
import { RenderGate } from '../../../src/webview/renderGate';

function gate(): { gate: RenderGate; flush: () => void } {
  let queue: (() => void)[] = [];
  const g = new RenderGate((run) => queue.push(run));
  return {
    gate: g,
    flush: () => {
      const q = queue;
      queue = [];
      for (const run of q) run();
    },
  };
}

describe('RenderGate', () => {
  it('runs immediate renders at once and deferred ones when the deferral fires', () => {
    const { gate: g, flush } = gate();
    const log: string[] = [];
    g.run(() => log.push('now'), false);
    g.run(() => log.push('later'), true);
    expect(log).toEqual(['now']);
    flush();
    expect(log).toEqual(['now', 'later']);
  });

  it('drops a deferred render superseded by an immediate one (history commit, then "Now")', () => {
    const { gate: g, flush } = gate();
    const log: string[] = [];
    g.run(() => log.push('commit'), true);
    g.run(() => log.push('now'), false);
    flush();
    expect(log).toEqual(['now']);
  });

  it('runs only the newest of several deferred renders', () => {
    const { gate: g, flush } = gate();
    const log: string[] = [];
    g.run(() => log.push('a'), true);
    g.run(() => log.push('b'), true);
    g.run(() => log.push('c'), true);
    flush();
    expect(log).toEqual(['c']);
  });

  it('lets a render start another one while it runs', () => {
    const { gate: g, flush } = gate();
    const log: string[] = [];
    g.run(() => {
      log.push('outer');
      g.run(() => log.push('inner'), false);
      log.push('outer done');
    }, true);
    flush();
    expect(log).toEqual(['outer', 'inner', 'outer done']);
  });
});
