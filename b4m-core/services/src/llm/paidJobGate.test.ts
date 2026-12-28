import { describe, expect, it, vi } from 'vitest';
import type { PaidSpendCheck } from '../generationJobs/createJob';
import { createPaidJobGate } from './paidJobGate';

type Input = { prompt: string; checkPaidSpend?: PaidSpendCheck };

describe('createPaidJobGate', () => {
  it('returns the create function and the config unchanged without a check', () => {
    const gate = createPaidJobGate(undefined);
    const createJob = vi.fn(async (_input: Input) => 'made');
    const config = { createJob };
    expect(gate.wrap(createJob)).toBe(createJob);
    expect(gate.wrapConfig(config)).toBe(config);
  });

  it('hands the check to creates of every kind and keeps the rest of the config', async () => {
    const check = vi.fn(async () => undefined);
    const gate = createPaidJobGate(check);
    const createImages = vi.fn(async (_input: Input) => 'images');
    const createJob = vi.fn(async (_input: Input) => 'video');
    const config = gate.wrapConfig({ usableModels: ['m'], createJob });
    await expect(gate.wrap(createImages)({ prompt: 'a' })).resolves.toBe('images');
    await expect(config.createJob({ prompt: 'b' })).resolves.toBe('video');
    expect(config.usableModels).toEqual(['m']);
    expect(createImages).toHaveBeenCalledWith({ prompt: 'a', checkPaidSpend: check });
    expect(createJob).toHaveBeenCalledWith({ prompt: 'b', checkPaidSpend: check });
  });

  it('starts one create at a time across kinds, and a failed one does not block the next', async () => {
    const gate = createPaidJobGate(async () => undefined);
    const order: string[] = [];
    const create = (name: string, fail = false) =>
      gate.wrap(async (_input: Input) => {
        order.push(`${name}:start`);
        await new Promise(resolve => setTimeout(resolve, 1));
        order.push(`${name}:end`);
        if (fail) throw new Error('create failed');
        return name;
      });
    const first = create('image', true)({ prompt: 'a' });
    const second = create('video')({ prompt: 'b' });
    await expect(first).rejects.toThrow('create failed');
    await expect(second).resolves.toBe('video');
    expect(order).toEqual(['image:start', 'image:end', 'video:start', 'video:end']);
  });
});
