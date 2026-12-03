import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';

const mocks = vi.hoisted(() => ({ handle: vi.fn(), appWindows: vi.fn((): unknown[] => []) }));

vi.mock('electron', () => ({ ipcMain: { handle: mocks.handle } }));
vi.mock('../windows', () => ({ appWindows: mocks.appWindows }));
vi.mock('../logger', () => ({ createMainLogger: () => ({ warn: vi.fn() }) }));

import { recordAmbientGlowChoice, registerAmbientGlowAnalytics } from './ambientGlowAnalytics';

const signedIn = (preset: 'hosted' | 'local' | 'custom', status = 'signed-in') =>
  ({ status, environment: { preset } }) as unknown as ReturnType<
    Parameters<typeof recordAmbientGlowChoice>[0]['getState']
  >;

function setup(state = signedIn('hosted'), post = vi.fn(async () => ({}))) {
  const warn = vi.fn();
  const deps = { getState: () => state, getApiClient: () => ({ post }), warn };
  return { deps, post, warn };
}

describe('recordAmbientGlowChoice', () => {
  it('posts the choice to the hosted server', async () => {
    const { deps, post } = setup();
    await recordAmbientGlowChoice(deps, { enabled: false, source: 'prompt' });
    expect(post).toHaveBeenCalledWith('/api/analytics/log-event', {
      type: 'desktop_ambient_glow_choice',
      metadata: { enabled: false, source: 'prompt' },
    });
  });

  it.each([
    ['the Local Dev server', signedIn('local')],
    ['a custom server', signedIn('custom')],
    ['a signed-out window', signedIn('hosted', 'signed-out')],
  ])('records nothing on %s', async (_label, state) => {
    const { deps, post } = setup(state);
    await recordAmbientGlowChoice(deps, { enabled: true, source: 'settings' });
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    [{ enabled: 'no', source: 'prompt' }],
    [{ enabled: true, source: 'elsewhere' }],
    [{ enabled: true, source: 'prompt', userId: 'someone' }],
    [null],
  ])('drops a malformed choice %j', async input => {
    const { deps, post } = setup();
    await recordAmbientGlowChoice(deps, input);
    expect(post).not.toHaveBeenCalled();
  });

  it('logs a failed send instead of throwing', async () => {
    const { deps, warn } = setup(
      signedIn('hosted'),
      vi.fn(async () => {
        throw new Error('offline');
      })
    );
    await expect(recordAmbientGlowChoice(deps, { enabled: true, source: 'prompt_dismissed' })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('offline'));
  });
});

describe('registerAmbientGlowAnalytics', () => {
  it('records a choice only when it comes from one of the app windows', async () => {
    const post = vi.fn(async () => ({}));
    const auth = {
      getState: () => signedIn('hosted'),
      getApiClient: () => ({ post }),
    };
    registerAmbientGlowAnalytics(auth as never);
    const [channel, handler] = mocks.handle.mock.calls[0] as [
      string,
      (event: { sender: object }, choice: unknown) => Promise<void> | undefined,
    ];
    expect(channel).toBe(IPC_CHANNELS.appearanceRecordAmbientGlowChoice);
    const choice = { enabled: false, source: 'prompt' };
    const sender = {};

    mocks.appWindows.mockReturnValue([]);
    await handler({ sender }, choice);
    expect(post).not.toHaveBeenCalled();

    mocks.appWindows.mockReturnValue([{ webContents: sender }]);
    await handler({ sender }, choice);
    expect(post).toHaveBeenCalledWith('/api/analytics/log-event', {
      type: 'desktop_ambient_glow_choice',
      metadata: { enabled: false, source: 'prompt' },
    });
  });
});
