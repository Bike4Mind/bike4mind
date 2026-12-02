import { describe, expect, it } from 'vitest';
import { mergeContributedToolSideEffects } from './mergeContributedToolSideEffects';

describe('mergeContributedToolSideEffects', () => {
  it('merges valid maps from several packages', () => {
    const { merged, rejected } = mergeContributedToolSideEffects([{ fx_a: 'local' }, { fx_b: 'none', fx_a: 'local' }]);
    expect(merged).toEqual({ fx_a: 'local', fx_b: 'none' });
    expect(rejected).toEqual([]);
  });

  it('leaves an invalid value unclassified instead of throwing', () => {
    const { merged, rejected } = mergeContributedToolSideEffects([{ fx_a: 'safe', fx_b: 'local' }]);
    expect(merged).toEqual({ fx_b: 'local' });
    expect(rejected).toEqual([{ name: 'fx_a', reason: expect.stringMatching(/invalid value/) }]);
  });

  it('leaves a name two packages classify differently unclassified, whatever the order', () => {
    for (const order of [
      [{ fx_a: 'none' }, { fx_a: 'external' }, { fx_a: 'none' }],
      [{ fx_a: 'external' }, { fx_a: 'none' }],
    ]) {
      const { merged, rejected } = mergeContributedToolSideEffects(order);
      expect(Object.hasOwn(merged, 'fx_a')).toBe(false);
      expect(rejected.some(r => r.name === 'fx_a')).toBe(true);
    }
  });

  it('leaves a name unclassified when another package gives it an invalid value, whatever the order', () => {
    for (const order of [
      [{ fx_a: 'local' }, { fx_a: 'extrenal' }],
      [{ fx_a: 'extrenal' }, { fx_a: 'local' }],
    ]) {
      const { merged, rejected } = mergeContributedToolSideEffects(order);
      expect(Object.hasOwn(merged, 'fx_a')).toBe(false);
      expect(rejected).toEqual([{ name: 'fx_a', reason: expect.stringMatching(/invalid value/) }]);
    }
  });

  it('rejects a conflict with core and a prototype-polluting key', () => {
    const polluted = JSON.parse('{"__proto__": "none"}') as Record<string, string>;
    const { merged, rejected } = mergeContributedToolSideEffects([{ web_search: 'external' }, polluted]);
    expect(merged).toEqual({});
    expect(rejected.map(r => r.name)).toEqual(['web_search', '__proto__']);
  });
});
