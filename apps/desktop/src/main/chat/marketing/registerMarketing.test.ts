import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';
import type { MarketingState } from '@shared/marketing';
import { MARKETING_OFF_MESSAGE } from './MarketingRunner';
import { registerMarketing, type MarketingIpcRunner } from './registerMarketing';

type Handler = (event: IpcMainInvokeEvent, raw?: unknown) => Promise<unknown>;

const PRODUCT = 'a1b2c3d4e5f6';
const PRODUCTION = 'a'.repeat(24);
const OFF_STATE: MarketingState = { experimentEnabled: false, products: [], activeRun: null };

function setup(enabled: boolean) {
  const handlers = new Map<string, Handler>();
  let experimentEnabled = enabled;
  const runner = {
    state: vi.fn(async () => ({ ...OFF_STATE, experimentEnabled })),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    setProductEnabled: vi.fn(async () => OFF_STATE),
    startSetup: vi.fn(async () => ({ sessionId: 's1' })),
    commandsFor: vi.fn(async () => ({ start: 'pnpm dev', seed: 'pnpm seed:demo', toolchain: [] })),
    approveCommands: vi.fn(async () => OFF_STATE),
    openBrandFile: vi.fn(async () => ({ ok: true as const })),
    makePosts: vi.fn(async () => ({ ok: true as const })),
    redo: vi.fn(async () => ({ ok: true as const })),
    decide: vi.fn(async () => ({ ok: true as const })),
  } satisfies MarketingIpcRunner;
  const store = {
    current: () => ({ experimentEnabled, products: {} }),
    setExperiment: vi.fn(async (next: boolean) => {
      experimentEnabled = next;
      return { experimentEnabled, products: {} };
    }),
  };
  registerMarketing({
    ipc: { handle: (channel: string, handler: Handler) => void handlers.set(channel, handler) },
    runner,
    store,
  });
  const invoke = (channel: string, raw?: unknown) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`No handler for ${channel}`);
    return handler({} as IpcMainInvokeEvent, raw);
  };
  return { invoke, runner, store };
}

const RESULT_ACTIONS: [string, unknown, keyof MarketingIpcRunner][] = [
  [IPC_CHANNELS.marketingOpenBrandFile, { productId: PRODUCT }, 'openBrandFile'],
  [IPC_CHANNELS.marketingMakePosts, { productId: PRODUCT }, 'makePosts'],
  [IPC_CHANNELS.marketingRedo, { productionId: PRODUCTION, note: 'faster hook' }, 'redo'],
  [IPC_CHANNELS.marketingDecide, { productionId: PRODUCTION, decision: 'approve' }, 'decide'],
];
const VALUE_ACTIONS: [string, unknown, keyof MarketingIpcRunner][] = [
  [IPC_CHANNELS.marketingSetProduct, { productId: PRODUCT, enabled: true }, 'setProductEnabled'],
  [IPC_CHANNELS.marketingStartSetup, { productId: PRODUCT }, 'startSetup'],
  [IPC_CHANNELS.marketingCommands, { productId: PRODUCT }, 'commandsFor'],
  [IPC_CHANNELS.marketingApproveCommands, { productId: PRODUCT, hash: 'f'.repeat(64) }, 'approveCommands'],
];

describe('registerMarketing', () => {
  it('answers off for every action while the experiment is off', async () => {
    const { invoke, runner } = setup(false);

    for (const [channel, request, method] of RESULT_ACTIONS) {
      expect(await invoke(channel, request)).toEqual({ ok: false, message: MARKETING_OFF_MESSAGE });
      expect(runner[method]).not.toHaveBeenCalled();
    }
    for (const [channel, request, method] of VALUE_ACTIONS) {
      await expect(invoke(channel, request)).rejects.toThrow(MARKETING_OFF_MESSAGE);
      expect(runner[method]).not.toHaveBeenCalled();
    }
    expect(await invoke(IPC_CHANNELS.marketingState)).toEqual(OFF_STATE);
  });

  it('passes each parsed request to the runner while the experiment is on', async () => {
    const { invoke, runner } = setup(true);

    for (const [channel, request, method] of [...RESULT_ACTIONS, ...VALUE_ACTIONS]) {
      await invoke(channel, request);
      expect(runner[method]).toHaveBeenCalledOnce();
    }
    expect(runner.redo).toHaveBeenCalledWith(PRODUCTION, 'faster hook');
    expect(runner.setProductEnabled).toHaveBeenCalledWith(PRODUCT, true);
    expect(runner.approveCommands).toHaveBeenCalledWith(PRODUCT, 'f'.repeat(64));
  });

  it('refuses a request that does not match its schema', async () => {
    const { invoke, runner } = setup(true);

    await expect(invoke(IPC_CHANNELS.marketingMakePosts, { productId: '../etc' })).rejects.toThrow();
    await expect(invoke(IPC_CHANNELS.marketingApproveCommands, { productId: PRODUCT })).rejects.toThrow();
    await expect(invoke(IPC_CHANNELS.marketingRedo, { productionId: PRODUCTION, note: '' })).rejects.toThrow();
    await expect(
      invoke(IPC_CHANNELS.marketingDecide, { productionId: PRODUCTION, decision: 'approve', extra: 1 })
    ).rejects.toThrow();
    expect(runner.makePosts).not.toHaveBeenCalled();
    expect(runner.approveCommands).not.toHaveBeenCalled();
    expect(runner.redo).not.toHaveBeenCalled();
    expect(runner.decide).not.toHaveBeenCalled();
  });

  it('turning the experiment off stops the runner', async () => {
    const { invoke, runner, store } = setup(true);

    const state = await invoke(IPC_CHANNELS.marketingSetExperiment, { enabled: false });

    expect(store.setExperiment).toHaveBeenCalledWith(false);
    expect(runner.stop).toHaveBeenCalledOnce();
    expect(runner.start).not.toHaveBeenCalled();
    expect(state).toEqual(OFF_STATE);
  });

  it('turning the experiment on starts the runner', async () => {
    const { invoke, runner } = setup(false);

    await invoke(IPC_CHANNELS.marketingSetExperiment, { enabled: true });

    expect(runner.start).toHaveBeenCalledOnce();
    expect(runner.stop).not.toHaveBeenCalled();
  });
});
