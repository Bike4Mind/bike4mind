import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthState } from '@shared/auth';
import { IPC_CHANNELS } from '@shared/ipc';
import type { AuthService } from '../auth';
import { CookieImporter } from '../chat/browser/cookies/CookieImporter';
import type { PermissionService } from '../chat/permissions/PermissionService';
import type { PermissionRuleSet } from '../chat/permissions/rules';
import { registerBob } from './index';

const CAPTURE_ID = '7f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b';

const electron = vi.hoisted(() => ({
  handle: vi.fn<(channel: string, handler: unknown) => void>(),
  fromPartition: vi.fn(),
  showMessageBox: vi.fn(async (_options: unknown) => ({ response: 0 })),
}));
const bob = vi.hoisted(() => ({
  startRun: vi.fn(async (_request: unknown) => undefined),
  startCapture: vi.fn(),
  capture: vi.fn(),
}));
const onAuthStateChanged = vi.hoisted(() => vi.fn<(listener: (state: AuthState) => void) => void>());
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showMessageBox: electron.showMessageBox },
  ipcMain: { handle: electron.handle },
  session: { fromPartition: electron.fromPartition },
}));
vi.mock('../auth', () => ({ onAuthStateChanged }));
vi.mock('../account/billingPayer', () => ({ currentBillingPayer: vi.fn(async () => ({ organization_id: 'org1' })) }));
vi.mock('../chat/browser/cookies/chromeCookieSource', () => ({ listChromeProfiles: vi.fn(async () => []) }));
vi.mock('../windows', () => ({ appWindows: vi.fn(() => []) }));
vi.mock('./BobApiClient', async importOriginal => ({
  ...(await importOriginal<typeof import('./BobApiClient')>()),
  BobApiClient: class {
    startRun = bob.startRun;
    startCapture = bob.startCapture;
    requireSignedInReads = async () => undefined;
  },
}));
vi.mock('./BobSignedInCapture', async importOriginal => ({
  ...(await importOriginal<typeof import('./BobSignedInCapture')>()),
  BobSignedInCapture: class {
    capture = bob.capture;
  },
}));
vi.mock('./BobCaptureUpload', () => ({ uploadBobCapture: vi.fn(async () => CAPTURE_ID) }));

const signedOut: AuthState = {
  status: 'signed-out',
  environment: { preset: 'local', url: 'https://example.test', label: 'Test' },
  hostedAvailable: false,
  storage: 'unavailable',
  busy: 'idle',
};

beforeEach(() => {
  onAuthStateChanged.mockClear();
  electron.handle.mockClear();
  electron.showMessageBox.mockClear();
  bob.startRun.mockClear();
  bob.capture.mockReset();
  bob.capture.mockResolvedValue({ ok: true, bundle: {}, screenshots: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('registers the cookie IPC with the rest and leaves an unused cookie partition unopened through quit', async () => {
  const auth = { getState: () => signedOut } as AuthService;
  const bob = registerBob(auth);
  const channels = electron.handle.mock.calls.map(([channel]) => channel);

  expect(channels).toContain(IPC_CHANNELS.bobStart);
  expect(channels).toEqual(
    expect.arrayContaining([
      IPC_CHANNELS.bobCookiesState,
      IPC_CHANNELS.bobCookiesProfiles,
      IPC_CHANNELS.bobCookiesHosts,
      IPC_CHANNELS.bobCookiesImport,
      IPC_CHANNELS.bobCookiesForget,
      IPC_CHANNELS.bobCookiesClear,
      IPC_CHANNELS.bobCookiesUsesImported,
    ])
  );
  await bob.clearCookiesOnQuit();
  expect(electron.fromPartition).not.toHaveBeenCalled();
});

describe('the signed-in start consent wiring', () => {
  type StartHandler = (event: { sender: EventEmitter }, raw: unknown) => Promise<{ ok: boolean; kind?: string }>;

  function wire(evaluate: PermissionRuleSet['evaluate'] = () => undefined as never) {
    vi.spyOn(CookieImporter.prototype, 'usesImportedCookies').mockReturnValue(true);
    const rulesFor = vi.fn(async () => ({ evaluate }) as unknown as PermissionRuleSet);
    const rememberAllows = vi.fn(async (_rules: readonly string[]) => undefined);
    const permissions = { rulesFor, rememberAllows } as unknown as PermissionService;
    let state: AuthState = { ...signedOut, status: 'signed-in', user: { id: 'user-a' } };
    const auth = { getState: () => state, getSessionBoundApiClient: () => ({}) } as unknown as AuthService;
    registerBob(auth, { permissions: () => permissions });
    const call = electron.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.bobStart);
    const start = call?.[1] as StartHandler;
    const sender = new EventEmitter();
    return {
      rulesFor,
      rememberAllows,
      start: () => start({ sender }, { url: 'mail.example.com', signedIn: true }),
      switchAccount: () => {
        state = { ...state, user: { id: 'user-b' } };
        onAuthStateChanged.mock.lastCall?.[0](state);
      },
      sender,
    };
  }

  const answer = (response: number) => electron.showMessageBox.mockResolvedValueOnce({ response });

  it('allows once without saving a rule', async () => {
    const { start, rulesFor, rememberAllows } = wire();
    answer(0);
    expect(await start()).toMatchObject({ ok: true });
    expect(rulesFor).toHaveBeenCalledWith({ project: null, workingDirectory: null });
    expect(electron.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        buttons: ['Allow once', 'Always allow this site', 'Cancel'],
        defaultId: 2,
        cancelId: 2,
      })
    );
    expect(rememberAllows).not.toHaveBeenCalled();
    expect(bob.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ signedIn: true, captureId: CAPTURE_ID }),
      expect.any(AbortSignal)
    );
  });

  it('saves the site rule on Always allow', async () => {
    const { start, rememberAllows } = wire();
    answer(1);
    expect(await start()).toMatchObject({ ok: true });
    expect(rememberAllows).toHaveBeenCalledWith(['BrowserSite(domain:mail.example.com)']);
  });

  it('refuses on Cancel and captures nothing', async () => {
    const { start, rememberAllows } = wire();
    answer(2);
    expect(await start()).toMatchObject({ ok: false, kind: 'refused' });
    expect(rememberAllows).not.toHaveBeenCalled();
    expect(bob.capture).not.toHaveBeenCalled();
    expect(bob.startRun).not.toHaveBeenCalled();
  });

  it.each(['account switch', 'window closed'])('cancels pending consent after %s', async event => {
    const { start, rememberAllows, sender, switchAccount } = wire();
    const response = Promise.withResolvers<{ response: number }>();
    electron.showMessageBox.mockReturnValueOnce(response.promise);
    const starting = start();
    await vi.waitFor(() => expect(electron.showMessageBox).toHaveBeenCalledOnce());
    if (event === 'account switch') switchAccount();
    else sender.emit('destroyed');
    expect(electron.showMessageBox.mock.lastCall?.[0]).toMatchObject({ signal: { aborted: true } });
    response.resolve({ response: 1 });
    expect(await starting).toMatchObject({ ok: false, kind: 'refused' });
    expect(rememberAllows).not.toHaveBeenCalled();
    expect(bob.capture).not.toHaveBeenCalled();
  });

  it('skips the dialog for a site the user always allowed', async () => {
    const { start } = wire(
      () => ({ decision: 'allow', rule: { text: 'BrowserSite(domain:mail.example.com)' } }) as never
    );
    expect(await start()).toMatchObject({ ok: true });
    expect(electron.showMessageBox).not.toHaveBeenCalled();
  });
});
