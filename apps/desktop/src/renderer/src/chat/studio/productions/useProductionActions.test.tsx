// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProductionActionResponse } from '@bike4mind/common';
import type { ProductionActionCall, ProductionsResult } from '@shared/productions';
import { MAX_ACTION_CALLS, useProductionActions, type ProductionActions } from './useProductionEditing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = 'c'.repeat(24);
const MUSIC = { kind: 'change_music' } as const;

const action = vi.fn<(request: ProductionActionCall) => Promise<ProductionsResult<ProductionActionResponse>>>();
const afterCall = vi.fn(async () => undefined);
let root: Root | null = null;

const answer = (status: 'done' | 'pending'): ProductionsResult<ProductionActionResponse> => ({
  ok: true,
  value: { status },
});

function renderActions() {
  const result: { current: ProductionActions | null } = { current: null };
  function Harness() {
    result.current = useProductionActions({ action }, ID, afterCall);
    return null;
  }
  root = createRoot(document.createElement('div'));
  act(() => root?.render(<Harness />));
  return () => {
    if (!result.current) throw new Error('not rendered');
    return result.current;
  };
}

const runToEnd = (run: () => Promise<void>) =>
  act(async () => {
    const done = run();
    await vi.runAllTimersAsync();
    await done;
  });

const runIds = () => action.mock.calls.map(([request]) => request.runId);

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.useRealTimers();
});

describe('useProductionActions', () => {
  it('keeps the run id of an action that ran out of calls, so the next click resumes it', async () => {
    action.mockResolvedValue(answer('pending'));
    const current = renderActions();
    await runToEnd(() => current().run(MUSIC));
    expect(action).toHaveBeenCalledTimes(MAX_ACTION_CALLS);
    expect(afterCall).toHaveBeenCalledTimes(MAX_ACTION_CALLS);
    expect(current().running).toBeNull();
    expect(current().outcome?.kind).toBe('pending');

    action.mockResolvedValue(answer('done'));
    await runToEnd(() => current().run(MUSIC));
    expect(new Set(runIds()).size).toBe(1);
    expect(current().outcome?.kind).toBe('done');

    await runToEnd(() => current().run(MUSIC));
    expect(runIds().at(-1)).not.toBe(runIds()[0]);
  });

  it('holds the lock while running and ignores a second click', async () => {
    action.mockResolvedValue(answer('done'));
    const current = renderActions();
    let done!: Promise<void>;
    act(() => {
      done = current().run(MUSIC);
    });
    expect(current().running).toEqual(MUSIC);
    await act(async () => {
      await current().run({ kind: 'add_sound_effects' });
      await done;
    });
    expect(action).toHaveBeenCalledTimes(1);
    expect(current().running).toBeNull();
  });

  it('keeps the run id through a failed call, so running it again picks up its jobs', async () => {
    action.mockResolvedValueOnce({ ok: false, error: { kind: 'failed', message: 'Running the action failed.' } });
    const current = renderActions();
    await runToEnd(() => current().run(MUSIC));
    expect(current().outcome).toMatchObject({ kind: 'error' });

    action.mockResolvedValue(answer('done'));
    await runToEnd(() => current().run(MUSIC));
    expect(new Set(runIds()).size).toBe(1);
  });

  it('gives each item its own run', async () => {
    action.mockResolvedValue(answer('pending'));
    const current = renderActions();
    await runToEnd(() => current().run({ kind: 'animate_shot', shotId: 'shot-1' }));
    await runToEnd(() => current().run({ kind: 'animate_shot', shotId: 'shot-2' }));
    expect(new Set(runIds()).size).toBe(2);
  });
});
