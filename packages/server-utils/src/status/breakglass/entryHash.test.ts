import { describe, expect, it } from 'vitest';
import { breakGlassEntryHash } from './entryHash';

describe('breakGlassEntryHash', () => {
  it('ignores key order at every depth', () => {
    const a = { id: 'x', components: [{ slug: 'chat', impact: 'degraded' }], nested: { a: 1, b: 2 } };
    const b = { nested: { b: 2, a: 1 }, components: [{ impact: 'degraded', slug: 'chat' }], id: 'x' };
    expect(breakGlassEntryHash(a)).toBe(breakGlassEntryHash(b));
  });

  it('changes when a value or the array order changes', () => {
    expect(breakGlassEntryHash({ list: [1, 2] })).not.toBe(breakGlassEntryHash({ list: [2, 1] }));
    expect(breakGlassEntryHash({ title: 'a' })).not.toBe(breakGlassEntryHash({ title: 'b' }));
  });
});
