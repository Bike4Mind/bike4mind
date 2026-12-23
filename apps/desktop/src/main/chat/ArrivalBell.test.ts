import { describe, expect, it } from 'vitest';
import { ArrivalBell } from './ArrivalBell';

describe('ArrivalBell', () => {
  it('latches a ring until it is re-armed', () => {
    const bell = new ArrivalBell();
    const before = bell.signal('a');
    bell.ring('a');

    expect(before.aborted).toBe(true);
    expect(bell.signal('a').aborted).toBe(true);

    bell.rearm('a');
    expect(bell.signal('a').aborted).toBe(false);
    expect(before.aborted).toBe(true);
  });

  it('keeps sessions apart', () => {
    const bell = new ArrivalBell();
    bell.ring('a');

    expect(bell.signal('b').aborted).toBe(false);
  });

  it('starts a forgotten session unrung', () => {
    const bell = new ArrivalBell();
    bell.ring('a');
    bell.forget('a');

    expect(bell.signal('a').aborted).toBe(false);
  });
});
