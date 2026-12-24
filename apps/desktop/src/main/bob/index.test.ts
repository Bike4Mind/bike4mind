import { expect, it, vi } from 'vitest';
import type { AuthState } from '@shared/auth';
import { IPC_CHANNELS } from '@shared/ipc';
import type { AuthService } from '../auth';
import { registerBob } from './index';

const electron = vi.hoisted(() => ({
  handle: vi.fn<(channel: string, handler: unknown) => void>(),
  fromPartition: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: electron.handle },
  session: { fromPartition: electron.fromPartition },
}));
vi.mock('../auth', () => ({ onAuthStateChanged: vi.fn() }));
vi.mock('../account/billingPayer', () => ({ currentBillingPayer: vi.fn() }));
vi.mock('../chat/browser/cookies/chromeCookieSource', () => ({ listChromeProfiles: vi.fn(async () => []) }));
vi.mock('../windows', () => ({ appWindows: vi.fn(() => []) }));

const signedOut: AuthState = {
  status: 'signed-out',
  environment: { preset: 'local', url: 'https://example.test', label: 'Test' },
  hostedAvailable: false,
  storage: 'unavailable',
  busy: 'idle',
};

it('registers ordinary Bob IPC and leaves the disabled cookie partition unopened through quit', async () => {
  const auth = { getState: () => signedOut } as AuthService;
  const bob = registerBob(auth);
  const channels = electron.handle.mock.calls.map(([channel]) => channel);

  expect(channels).toContain(IPC_CHANNELS.bobStart);
  expect(channels.filter(channel => channel.startsWith('bob:cookies-'))).toEqual([]);
  await bob.clearCookiesOnQuit();
  expect(electron.fromPartition).not.toHaveBeenCalled();
});
