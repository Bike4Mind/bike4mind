import { describe, expect, it, vi } from 'vitest';
import type { TickResult } from '@bike4mind/server-utils/status/tick';
import { runStatusTickScript, type StatusTickScriptDeps } from './statusTick';

const NOW = new Date('2026-12-01T10:00:00.000Z');

const ranResult: TickResult = {
  ran: true,
  probesRun: 4,
  impairmentCount: 0,
  productProbesRun: 0,
  autoDraftIncidentId: null,
  productDraftIncidentIds: [],
  published: true,
  seq: 7,
  rollupsRecomputed: 1,
  warnings: [],
};

function makeDeps(overrides: Partial<StatusTickScriptDeps> = {}) {
  return {
    tickMode: () => 'manual' as const,
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    runTick: vi.fn().mockResolvedValue(ranResult),
    log: vi.fn(),
    error: vi.fn(),
    now: () => NOW,
    ...overrides,
  };
}

describe('runStatusTickScript', () => {
  it('refuses a scheduled stage before connecting or ticking', async () => {
    const deps = makeDeps({ tickMode: () => 'scheduled' });

    expect(await runStatusTickScript(deps)).toBe(1);
    expect(deps.connect).not.toHaveBeenCalled();
    expect(deps.runTick).not.toHaveBeenCalled();
    expect(deps.error).toHaveBeenCalledWith(expect.stringContaining('schedule'));
  });

  it('runs a manual tick, prints the result and exits 0', async () => {
    const deps = makeDeps();

    expect(await runStatusTickScript(deps)).toBe(0);
    expect(deps.runTick).toHaveBeenCalledWith({ trigger: 'manual', now: NOW });
    expect(JSON.parse(deps.log.mock.calls[0][0])).toEqual(ranResult);
    expect(deps.disconnect).toHaveBeenCalledOnce();
  });

  it.each([
    [{ ran: false, reason: 'busy', retryAfterSeconds: 55 }, 'busy (retry in 55s)'],
    [{ ran: false, reason: 'cooldown', retryAfterSeconds: 20 }, 'cooldown (retry in 20s)'],
    [{ ran: false, reason: 'disabled' }, 'disabled'],
  ] as const)('exits 1 with the reason when the tick is skipped (%o)', async (result, message) => {
    const deps = makeDeps({ runTick: vi.fn().mockResolvedValue(result) });

    expect(await runStatusTickScript(deps)).toBe(1);
    expect(deps.error).toHaveBeenCalledWith(`Status tick did not run: ${message}`);
    expect(deps.disconnect).toHaveBeenCalledOnce();
  });

  it('disconnects when the tick throws', async () => {
    const deps = makeDeps({ runTick: vi.fn().mockRejectedValue(new Error('boom')) });

    await expect(runStatusTickScript(deps)).rejects.toThrow('boom');
    expect(deps.disconnect).toHaveBeenCalledOnce();
  });
});
