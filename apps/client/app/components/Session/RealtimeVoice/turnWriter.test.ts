import { describe, it, expect, vi } from 'vitest';
import { createTurnWriter } from './turnWriter';
import type { VoiceTurn } from './realtimeTurns';

const turn = (id: string, reply: string): VoiceTurn => ({ id, prompt: 'q', reply });

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** A save whose calls stay pending until the test resolves or rejects them. */
function controlledSave() {
  const pending: Array<{ turn: VoiceTurn; resolve: () => void; reject: (e: unknown) => void }> = [];
  const save = vi.fn(
    (t: VoiceTurn) =>
      new Promise<void>((resolve, reject) => {
        pending.push({ turn: t, resolve, reject });
      })
  );
  return { save, pending };
}

describe('createTurnWriter', () => {
  it('saves a turn straight away', () => {
    const { save } = controlledSave();
    createTurnWriter(save).write(turn('t1', 'a'));
    expect(save).toHaveBeenCalledWith(turn('t1', 'a'));
  });

  it('holds changes to a turn while its write is in flight and sends one follow-up with the latest state', async () => {
    const { save, pending } = controlledSave();
    const writer = createTurnWriter(save);

    writer.write(turn('t1', 'a'));
    writer.write(turn('t1', 'ab'));
    writer.write(turn('t1', 'abc'));
    expect(save).toHaveBeenCalledTimes(1);

    pending[0].resolve();
    await flush();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith(turn('t1', 'abc'));

    pending[1].resolve();
    await writer.settled();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('never has two writes of one turn out at once', async () => {
    let active = 0;
    let peak = 0;
    const writer = createTurnWriter(async () => {
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
    });
    ['a', 'b', 'c', 'd'].forEach(reply => writer.write(turn('t1', reply)));
    await writer.settled();
    expect(peak).toBe(1);
  });

  it('writes different turns in parallel', () => {
    const { save } = controlledSave();
    const writer = createTurnWriter(save);
    writer.write(turn('t1', 'a'));
    writer.write(turn('t2', 'b'));
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('does not let a rejected save block the next write', async () => {
    const { save, pending } = controlledSave();
    const writer = createTurnWriter(save);

    writer.write(turn('t1', 'a'));
    pending[0].reject(new Error('network'));
    await flush();

    writer.write(turn('t1', 'ab'));
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith(turn('t1', 'ab'));
  });

  it('still sends the queued follow-up after the write in flight is rejected', async () => {
    const { save, pending } = controlledSave();
    const writer = createTurnWriter(save);

    writer.write(turn('t1', 'a'));
    writer.write(turn('t1', 'ab'));
    pending[0].reject(new Error('boom'));
    await flush();

    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith(turn('t1', 'ab'));
  });

  describe('settled', () => {
    it('resolves at once when nothing was written', async () => {
      await expect(createTurnWriter(vi.fn()).settled()).resolves.toBeUndefined();
    });

    it('waits for the in-flight write and its follow-up', async () => {
      const { save, pending } = controlledSave();
      const writer = createTurnWriter(save);
      writer.write(turn('t1', 'a'));
      writer.write(turn('t1', 'ab'));

      let done = false;
      void writer.settled().then(() => {
        done = true;
      });

      pending[0].resolve();
      await flush();
      expect(done).toBe(false);

      pending[1].resolve();
      await flush();
      expect(done).toBe(true);
    });

    it('resolves after a rejected save', async () => {
      const writer = createTurnWriter(() => Promise.reject(new Error('x')));
      writer.write(turn('t1', 'a'));
      await expect(writer.settled()).resolves.toBeUndefined();
    });
  });
});
